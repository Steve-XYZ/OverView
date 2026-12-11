import { collectDaily } from "../src/hosted/daily.ts";
import { randomState, requiredSecret, SESSION_SECRET_ENV } from "../src/hosted/auth.ts";
import { client, exchange, runConnected, seal, type Provider } from "../src/hosted/connections.ts";
import { database, neonStore } from "../src/hosted/neonStore.ts";
import { currentUser, json } from "../src/hosted/routes.ts";

export const maxDuration = 300;
export function GET(request: Request) {
  if (new URL(request.url).searchParams.has("daily")) return collectDaily(request);
  return route(request);
}

export function POST(request: Request) { return route(request); }
export function DELETE(request: Request) { return route(request); }

async function route(request: Request) {
  const url = new URL(request.url);
  const callback = url.origin + "/api/connections";
  const back = (error = false) => Response.redirect(url.origin + "/account" + (error ? "?approval=failed" : ""), 303);
  const state = url.searchParams.get("state");
  try {
    const user = await currentUser(request, { store: neonStore(), sessionSecret: requiredSecret(SESSION_SECRET_ENV) });
    if (!user) return json(401, { error: "Sign in first." });
    const sql = database();
    const id = user.id;
    if (request.method === "GET" && state) {
      const [pending] = await sql`UPDATE overview_connections SET pending_state=null
        WHERE user_id=${id} AND pending_state=${state} AND pending_until>now() RETURNING pending_provider`;
      const code = url.searchParams.get("code");
      if (!pending || !code) return back(true);
      const provider: Provider = pending.pending_provider;
      const grant = await exchange(provider, { grant_type: "authorization_code", code, redirect_uri: callback });
      if (provider === "github") {
        const profile = await fetch("https://api.github.com/user", {
          signal: AbortSignal.timeout(10000), headers: { authorization: "Bearer " + grant.access, "user-agent": "overview" },
        });
        if (!profile.ok || (await profile.json()).id !== user.githubUserId) return back(true);
      }
      const encrypted = seal(id, provider, grant);
      const saved = await sql`UPDATE overview_connections SET
        github=CASE WHEN ${provider}='github' THEN ${encrypted} ELSE github END,
        linear=CASE WHEN ${provider}='linear' THEN ${encrypted} ELSE linear END
        WHERE user_id=${id} AND (running_until IS NULL OR running_until<now()) RETURNING user_id`;
      if (!saved.length) return back(true);
      if (await runConnected(id) === "synced") return Response.redirect(url.origin + "/", 303);
      return back();
    }
    if (request.method === "GET") {
      const [status] = await sql`SELECT github IS NOT NULL AS github, linear IS NOT NULL AS linear,
        last_success, failed, running_until>now() AS running FROM overview_connections WHERE user_id=${id}`;
      let configured = true;
      try { client("github"); client("linear"); requiredSecret("CRON_SECRET"); } catch { configured = false; }
      return json(200, { configured, ...status });
    }
    if (request.headers.get("origin") !== url.origin) return json(403, {});
    if (request.method === "POST" && url.searchParams.get("retry") === "1") {
      return json(200, { status: await runConnected(id, true) });
    }
    const provider = url.searchParams.get("provider");
    if (provider !== "github" && provider !== "linear") return json(400, {});
    if (request.method === "DELETE") {
      await sql`UPDATE overview_connections SET pending_state=null,
        github=CASE WHEN ${provider}='github' THEN null ELSE github END,
        linear=CASE WHEN ${provider}='linear' THEN null ELSE linear END WHERE user_id=${id}`;
      return json(200, {});
    }
    const { id: clientId, base } = client(provider);
    const nonce = randomState();
    await sql`INSERT INTO overview_connections (user_id,pending_provider,pending_state,pending_until)
      VALUES (${id},${provider},${nonce},now()+interval '10 minutes')
      ON CONFLICT (user_id) DO UPDATE SET pending_provider=excluded.pending_provider,
        pending_state=excluded.pending_state,pending_until=excluded.pending_until`;
    const target = new URL(base + "/authorize");
    target.search = new URLSearchParams({ client_id: clientId, redirect_uri: callback, state: nonce,
      ...(provider === "linear" ? { response_type: "code", scope: "read" } : {}) }).toString();
    return json(200, { url: target.href });
  } catch {
    return state ? back(true) : json(500, { error: "Connections unavailable." });
  }
}
