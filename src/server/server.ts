import { askLocalModel } from "../intelligence/interpret.ts";
import { analyticsQuery, buildAnalytics } from "../intelligence/analytics.ts";
import { collectFacts } from "../store/facts.ts";
import { readExtension } from "../store/intelligence.ts";
/**
 * The local dashboard server.
 *
 * Binds to the loopback interface and serves two things: a JSON summary and the
 * static page that renders it. There is no auth because there is no network
 * surface — moving this to a hosted dashboard means putting a real server in front
 * of `buildSummary`, not rewriting it.
 */

import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { OverviewConfig } from "../config/config.ts";
import type { Db } from "../store/db.ts";
import { currentTimeZone } from "../domain/time.ts";
import { buildDashboardSummary } from "../metrics/summary.ts";
import { createWindow, parseRangeWindow, parseWindowDays, RANGE_ERROR } from "../metrics/window.ts";

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".ico": "image/x-icon",
};

export interface ServeOptions {
  readonly port?: number;
  readonly host?: string;
}

export interface RunningServer {
  readonly url: string;
  readonly port: number;
  close(): Promise<void>;
}

/**
 * Locate the compiled output directory.
 *
 * The static root is `dist`, not `dist/web`: the dashboard's entry module imports
 * compiled code from sibling directories (`dist/report/text.js`), so anything the
 * browser can reach through an import has to be reachable over HTTP too. The page
 * itself lives at `dist/web/index.html` and is served at `/`.
 */
export const INDEX_PATH = "web/workspace/index.html";
const ENTRY_PATH = "web/workspace/workspace.js";

export function resolveWebRoot(): string | null {
  const here = fileURLToPath(new URL(".", import.meta.url));
  const candidates = [
    resolve(here, ".."), // dist/server -> dist
    resolve(here, "../../dist"), // src/server -> dist
  ];
  // Probe for the compiled entry, not just the page: running from source, the
  // sibling `src/web` holds an index.html next to app.ts, which the browser cannot use.
  return (
    candidates.find(
      (candidate) =>
        existsSync(join(candidate, INDEX_PATH)) && existsSync(join(candidate, ENTRY_PATH)),
    ) ?? null
  );
}

export async function startServer(
  db: Db,
  config: OverviewConfig,
  options: ServeOptions = {},
): Promise<RunningServer> {
  const port = options.port ?? config.server.port;
  const host = options.host ?? config.server.host;
  const webRoot = resolveWebRoot();
  const loopback = ["127.0.0.1", "::1", "localhost"].includes(host);
  const accessToken = process.env.OVERVIEW_LOCAL_ACCESS_TOKEN;
  if (!loopback && (!accessToken || accessToken.length < 24)) {
    throw new Error("Non-loopback binding requires OVERVIEW_LOCAL_ACCESS_TOKEN with at least 24 characters.");
  }

  const server = createServer((request, response) => {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    response.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    const site = request.headers["sec-fetch-site"];
    if (loopback && !/^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(request.headers.host ?? "") ||
      (site !== undefined && !["same-origin", "none"].includes(site))) {
      sendJson(response, 403, { error: "Request origin is outside this workspace." });
      return;
    }
    if (!loopback) {
      const expected = Buffer.from("Basic " + Buffer.from(`overview:${accessToken}`).toString("base64"));
      const sent = Buffer.from(request.headers.authorization ?? "");
      if (sent.length !== expected.length || !timingSafeEqual(sent, expected)) {
        response.setHeader("WWW-Authenticate", 'Basic realm="OverView"');
        sendJson(response, 401, { error: "This workspace requires an access token." });
        return;
      }
    }
    handle(request, response, db, config, webRoot).catch((error: unknown) => {
      console.error("Local workspace request failed", error);
      sendJson(response, 500, { error: "The local workspace could not process this request." });
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(port, host, () => {
      server.removeListener("error", rejectListen);
      resolveListen();
    });
  });

  const address = server.address();
  const boundPort = typeof address === "object" && address !== null ? address.port : port;

  return {
    url: `http://${host.includes(":") ? `[${host}]` : host}:${boundPort}/`,
    port: boundPort,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

async function handle(
  request: IncomingMessage,
  response: ServerResponse,
  db: Db,
  config: OverviewConfig,
  webRoot: string | null,
): Promise<void> {
  const url = new URL(request.url ?? "/", "http://localhost");
  const interpret = request.method === "POST" && url.pathname === "/api/interpret";
  if (request.method !== "GET" && request.method !== "HEAD" && !interpret) {
    sendJson(response, 405, { error: "Only GET is supported." });
    return;
  }

  if (url.pathname === "/api/health") {
    sendJson(response, 200, { ok: true, webAssets: webRoot !== null });
    return;
  }

  if (url.pathname === "/api/intelligence" || interpret) {
    const query = analyticsQuery(url.searchParams, Date.now(), currentTimeZone());
    if (query === null) {
      sendJson(response, 400, { error: RANGE_ERROR });
      return;
    }
    const range = { fromMs: query.readFrom, toMs: query.window.toMs };
    const facts = collectFacts(db, range, config.identity, query.window.timeZone);
    const intelligence = readExtension(db, range.fromMs, range.toMs, config.intelligence?.projects);
    const analytics = buildAnalytics({ ...facts, intelligence }, query, url.searchParams);
    if (interpret) {
      const host = request.headers.host;
      if (host === undefined || request.headers.origin !== `http://${host}` ||
        !request.headers["content-type"]?.startsWith("application/json")) {
        sendJson(response, 403, { error: "Analysis requests must come from the local workspace." });
        return;
      }
      if (!config.intelligence?.localModel) {
        sendJson(response, 404, { error: "Configure intelligence.localModel to enable local analysis." });
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of request as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > 2048) {
          sendJson(response, 413, { error: "The question is too large." });
          return;
        }
        chunks.push(chunk);
      }
      let question: unknown;
      try { question = (JSON.parse(Buffer.concat(chunks).toString("utf8")) as { question?: unknown }).question; }
      catch { /* Invalid JSON is handled by the validation below. */ }
      if (typeof question !== "string" || !question.trim() || question.length > 300) {
        sendJson(response, 400, { error: "Enter a question of 1 to 300 characters." });
        return;
      }
      try {
        sendJson(response, 200, { answer: await askLocalModel(config.intelligence.localModel, question, analytics) });
      } catch (error) {
        sendJson(response, 502, { error: error instanceof Error ? error.message : "Ollama is unavailable on this machine." });
      }
      return;
    }
    sendJson(response, 200, { ...analytics, localAnalysis: config.intelligence?.localModel !== undefined });
    return;
  }

  if (url.pathname === "/api/summary") {
    const now = Date.now();
    const from = url.searchParams.get("from");
    const to = url.searchParams.get("to");
    const window =
      from === null && to === null
        ? createWindow(parseWindowDays(url.searchParams.get("days") ?? undefined), now)
        : parseRangeWindow(from, to, now, currentTimeZone());
    if (window === null) {
      sendJson(response, 400, { error: RANGE_ERROR });
      return;
    }
    sendJson(response, 200, buildDashboardSummary(db, window, config.identity, now));
    return;
  }

  if (webRoot === null) {
    sendText(
      response,
      503,
      "The dashboard assets are not built yet. Run `pnpm build`, then reload.",
    );
    return;
  }

  await sendStatic(response, webRoot, url.pathname);
}

async function sendStatic(
  response: ServerResponse,
  webRoot: string,
  pathname: string,
): Promise<void> {
  const relative = pathname === "/" ? INDEX_PATH : pathname === "/classic" ? "web/index.html" : normalize(pathname).replace(/^(\.\.[/\\])+/, "");
  if (!/^(?:\/?web\/(?:assets\/[^/]+|workspace\/(?:index\.html|workspace\.(?:js|css))|index\.html|app\.js|styles\.css)|\/?report\/text\.js|\/?domain\/time\.js|\/?icon\.svg)$/.test(relative)) {
    sendText(response, 404, "Not found");
    return;
  }
  const filePath = resolve(webRoot, `.${relative.startsWith("/") ? relative : `/${relative}`}`);

  // Refuse anything that resolved outside the asset directory.
  if (!filePath.startsWith(`${resolve(webRoot)}${sep}`)) {
    sendText(response, 403, "Forbidden");
    return;
  }
  if (!existsSync(filePath)) {
    sendText(response, 404, "Not found");
    return;
  }

  const body = await readFile(filePath);
  response.writeHead(200, {
    "content-type": CONTENT_TYPES[extname(filePath)] ?? "application/octet-stream",
    "cache-control": "no-cache",
  });
  response.end(body);
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(payload);
}

function sendText(response: ServerResponse, status: number, body: string): void {
  response.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
  response.end(body);
}
