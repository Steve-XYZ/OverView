import { analyticsQuery, buildAnalytics } from "../intelligence/analytics.ts";
/**
 * Hosted request handling. The `api/` files are wiring; the decisions live here so
 * they can be exercised against any `HostedStore`, including a fake.
 *
 * Every route derives its user from a credential it verifies itself — a session
 * cookie or a collector token — and then passes that user id to the store. No route
 * accepts a user id from the request.
 */

import {
  bearerToken,
  clearOauthStateCookie,
  clearSessionCookie,
  createOauthStateCookie,
  createSessionCookie,
  createCollectorToken,
  hashCollectorToken,
  loginAllowed,
  randomState,
  readOauthStateCookie,
  readSession,
  safeEqual,
} from "./auth.ts";
import { authorizeUrl, exchangeCodeForIdentity, type FetchLike } from "./github.ts";
import type { HostedStore, HostedUser } from "./store.ts";
import {
  decodePublicationBody,
  isLedgerPublication,
  isPublicationEnvelope,
  MAX_PUBLICATION_BYTES,
  type WindowKey,
} from "../publish/publish.ts";
import { GITHUB_CALLBACK_PATH } from "./deployment.ts";
import { localDayKey } from "../domain/time.ts";
import { summarizeWithTrend } from "../metrics/summary.ts";
import {
  createRangeWindow,
  createWindow,
  historyRange,
  parseRangeWindow,
  RANGE_ERROR,
} from "../metrics/window.ts";

const MAX_TOKEN_NAME = 60;
const HOSTED_WINDOWS = new Set([7, 30, 90]);
const DEFAULT_TOKEN_NAME = "collector";

export interface SessionDeps {
  readonly store: HostedStore;
  readonly sessionSecret: string;
  readonly now?: number | undefined;
}

export interface OauthDeps extends SessionDeps {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly callbackUrl?: string;
  readonly allowedLogins?: string | undefined;
  readonly fetchImpl?: FetchLike | undefined;
}

export interface PublishDeps {
  readonly store: HostedStore;
}

export function handleAuthStart(request: Request, clientId: string, redirectUri = callbackUrl(request)): Response {
  const state = randomState();
  return new Response(null, {
    status: 303,
    headers: {
      location: authorizeUrl(clientId, redirectUri, state),
      "set-cookie": createOauthStateCookie(state),
      "cache-control": "no-store",
    },
  });
}

export async function handleAuthCallback(request: Request, deps: OauthDeps): Promise<Response> {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const expectedState = readOauthStateCookie(request);

  // The state cookie is single-use whatever happens next.
  if (state === null || expectedState === null || !safeEqual(state, expectedState)) {
    return signInFailure(request, "state");
  }

  if (url.searchParams.get("error") === "access_denied") return signInFailure(request, "cancelled");
  if (!code) return signInFailure(request, "github");

  let identity: { readonly id: number; readonly login: string };
  try {
    identity = await exchangeCodeForIdentity(
      {
        clientId: deps.clientId,
        clientSecret: deps.clientSecret,
        code,
        redirectUri: deps.callbackUrl ?? callbackUrl(request),
      },
      deps.fetchImpl ?? fetch,
    );
  } catch {
    return signInFailure(request, "github");
  }

  if (!loginAllowed(identity.login, deps.allowedLogins)) return signInFailure(request, "not_allowed");

  const user = await deps.store.upsertUser(identity.id, identity.login);
  const headers = new Headers({ location: "/", "cache-control": "no-store" });
  headers.append("set-cookie", await createSessionCookie(user.id, deps.sessionSecret, deps.now ?? Date.now()));
  headers.append("set-cookie", clearOauthStateCookie());
  return new Response(null, { status: 303, headers });
}

export function handleLogout(request: Request): Response {
  return new Response(null, {
    status: 303,
    headers: {
      location: new URL("/login", request.url).toString(),
      "set-cookie": clearSessionCookie(),
      "cache-control": "no-store",
    },
  });
}

export async function handleIntelligence(request: Request, deps: SessionDeps): Promise<Response> {
  const user = await currentUser(request, deps);
  if (user === null) return json(401, { error: "Authentication required." });
  const ledger = await deps.store.getLedgerHead(user.id);
  if (ledger === null) return json(404, { error: "Publish your first fact ledger from a local collector." });
  const params = new URL(request.url).searchParams;
  const now = deps.now ?? Date.now();
  const query = analyticsQuery(params, now, ledger.collector.timeZone);
  if (query === null) return json(400, { error: RANGE_ERROR });
  const fromMs = Math.max(query.readFrom, ledger.historyFromMs);
  const toMs = query.window.toMs;
  const range = { fromMs, toMs, fromDay: localDayKey(fromMs, ledger.collector.timeZone), toDay: query.window.endDayKey };
  const [records, intelligence] = await Promise.all([
    deps.store.readLedgerRecords(user.id, range),
    deps.store.readIntelligence?.(user.id, range),
  ]);
  return json(200, buildAnalytics({
    collector: ledger.collector, ...records, ...(intelligence ? { intelligence } : {}),
  }, query, params, true, ledger.historyFromMs));
}

export async function handleDeleteAccount(request: Request, deps: SessionDeps): Promise<Response> {
  const user = await currentUser(request, deps);
  if (user === null) return json(401, { error: "Authentication required." });
  if (request.headers.get("origin") !== new URL(request.url).origin ||
      request.headers.get("x-overview-confirm") !== "delete-account") {
    return json(403, { error: "Account deletion requires confirmation from the account page." });
  }
  if (!deps.store.deleteAccount) return json(503, { error: "Account deletion is unavailable." });
  await deps.store.deleteAccount(user.id);
  return new Response(null, { status: 204, headers: { "set-cookie": clearSessionCookie(), "cache-control": "no-store" } });
}

export async function handleSummary(request: Request, deps: SessionDeps): Promise<Response> {
  const user = await currentUser(request, deps);
  if (user === null) return json(401, { error: "Authentication required." });

  const url = new URL(request.url);
  const requested = Number(url.searchParams.get("days") ?? 30);
  const days = HOSTED_WINDOWS.has(requested) ? requested : 30;
  const from = url.searchParams.get("from");
  const to = url.searchParams.get("to");
  const isRange = from !== null || to !== null;
  const requestedSource = url.searchParams.get("source");
  if (requestedSource !== null && requestedSource !== "ledger" && requestedSource !== "snapshot") {
    return json(400, { error: "source must be ledger or snapshot." });
  }
  const account = { githubLogin: user.githubLogin };

  if (isRange && requestedSource === "snapshot") {
    return json(400, { error: "Stored snapshots cover 7, 30 and 90 days only." });
  }

  if (requestedSource !== "snapshot") {
    const ledger = await deps.store.getLedgerHead(user.id);
    if (ledger !== null) {
      const now = deps.now ?? Date.now();
      const zone = ledger.collector.timeZone;
      const requestedWindow = isRange ? parseRangeWindow(from, to, now, zone) : createWindow(days, now, zone);
      if (requestedWindow === null) return json(400, { error: RANGE_ERROR });
      // Before the history start a record may predate today's redaction rules.
      const history = localDayKey(ledger.historyFromMs, zone);
      if (requestedWindow.endDayKey < history) {
        return json(400, { error: `Published history starts on ${history}; choose a range that reaches it.` });
      }
      const shortened = requestedWindow.startDayKey < history;
      const window = shortened
        ? createRangeWindow(history, requestedWindow.endDayKey, now, zone)
        : requestedWindow;
      const records = await deps.store.readLedgerRecords(user.id, historyRange(window, now, ledger.historyFromMs));
      const summary = summarizeWithTrend({ collector: ledger.collector, ...records }, window, history);
      return json(200, {
        ...summary,
        warnings: shortened
          ? [
              `Published history starts on ${history}, so the range starts there. ` +
                "Publishing a longer sync.sinceDays reaches further back.",
              ...summary.warnings,
            ]
          : summary.warnings,
        publishedAt: ledger.publishedAt,
        account,
        source: "ledger",
      });
    }
    if (requestedSource === "ledger") {
      return json(404, { error: "No normalized facts have been published yet." });
    }
  }

  const current = await deps.store.getSnapshot(user.id);
  if (current === null) return json(404, { error: "Nothing has been published yet." });
  if (isRange) {
    return json(409, {
      error: "A custom range is computed from published facts. Run `overview publish` with a current collector.",
    });
  }
  return json(200, {
    ...current.snapshots[String(days) as WindowKey],
    publishedAt: current.publishedAt,
    account,
    source: "snapshot",
  });
}

export async function handleTokens(request: Request, deps: SessionDeps): Promise<Response> {
  const user = await currentUser(request, deps);
  if (user === null) return json(401, { error: "Authentication required." });

  if (request.method === "GET") {
    return json(200, { githubLogin: user.githubLogin, tokens: await deps.store.listTokens(user.id) });
  }

  if (request.method === "POST") {
    const name = await requestedTokenName(request);
    if (name === null) return json(400, { error: `A token name must be 1 to ${MAX_TOKEN_NAME} characters.` });
    const created = await createCollectorToken();
    const record = await deps.store.createToken(user.id, name, created.hash, created.prefix);
    // The only response that will ever contain the plaintext.
    return json(201, { token: created.token, record });
  }

  if (request.method === "DELETE") {
    const id = new URL(request.url).searchParams.get("id");
    if (id === null || id.length === 0) return json(400, { error: "A token id is required." });
    const deleted = await deps.store.deleteToken(user.id, id);
    return deleted ? json(200, { deleted: true }) : json(404, { error: "No such token." });
  }

  return json(405, { error: "Use GET, POST or DELETE." }, { Allow: "GET, POST, DELETE" });
}

export async function handlePublish(request: Request, deps: PublishDeps): Promise<Response> {
  const presented = bearerToken(request);
  if (presented === null) return json(401, { error: "Unauthorized." });
  // The credential identifies both the account and which collector is publishing;
  // authority to remove a stored fact is scoped to the latter.
  const collector = await deps.store.findCollectorByTokenHash(await hashCollectorToken(presented));
  if (collector === null) return json(401, { error: "Unauthorized." });
  const user = collector.user;

  const declaredLength = Number(request.headers.get("content-length") ?? 0);
  if (declaredLength > MAX_PUBLICATION_BYTES) return json(413, { error: "Publication is too large." });
  const raw = await request.text();
  if (Buffer.byteLength(raw) > MAX_PUBLICATION_BYTES) {
    return json(413, { error: "Publication is too large." });
  }
  let body: unknown;
  try {
    body = await decodePublicationBody(raw);
  } catch {
    return json(400, { error: "Publication must be valid bounded JSON." });
  }
  // Version 2 carries normalized facts and the snapshots derived from them; version 1
  // is snapshots alone, and is still accepted so an older collector keeps working.
  if (isLedgerPublication(body)) {
    return json(200, await deps.store.putLedger(user.id, collector.collectorId, body, true));
  }
  if (isPublicationEnvelope(body)) return json(200, await deps.store.putSnapshot(user.id, body, collector.collectorId));
  return json(400, { error: "Publication does not match schema version 1 or 2." });
}

/**
 * A cookie that survives verification still has to name an account that exists, so a
 * deleted user cannot keep reading with a signature that remains valid.
 */
export async function currentUser(request: Request, deps: SessionDeps): Promise<HostedUser | null> {
  const session = await readSession(request, deps.sessionSecret, deps.now ?? Date.now());
  if (session === null) return null;
  return deps.store.findUser(session.userId);
}

async function requestedTokenName(request: Request): Promise<string | null> {
  const raw = await request.text();
  if (raw.trim().length === 0) return DEFAULT_TOKEN_NAME;
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const supplied = (body as Record<string, unknown>)["name"];
  if (supplied === undefined || supplied === null) return DEFAULT_TOKEN_NAME;
  if (typeof supplied !== "string") return null;
  const name = supplied.trim();
  if (name.length === 0) return DEFAULT_TOKEN_NAME;
  return name.length > MAX_TOKEN_NAME ? null : name;
}

function callbackUrl(request: Request): string {
  return new URL(GITHUB_CALLBACK_PATH, request.url).toString();
}

export function signInFailure(request: Request, reason: string): Response {
  return new Response(null, {
    status: 303,
    headers: {
      location: new URL(`/login?error=${reason}`, request.url).toString(),
      "set-cookie": clearOauthStateCookie(),
      "cache-control": "no-store",
    },
  });
}

export function json(status: number, body: unknown, headers: HeadersInit = {}): Response {
  return Response.json(body, {
    status,
    headers: { "cache-control": "no-store", ...Object.fromEntries(new Headers(headers)) },
  });
}
