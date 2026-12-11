import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { requiredSecret } from "./auth.ts";
import { collectHosted } from "./collect.ts";
import { database, neonStore } from "./neonStore.ts";

export type Provider = "github" | "linear";
interface Grant {
  access: string;
  refresh?: string;
  expires?: number;
}

function key() {
  const bytes = Buffer.from(requiredSecret("OVERVIEW_CONNECTION_KEY"), "base64");
  if (bytes.length !== 32) throw new Error("Invalid connection key");
  return bytes;
}

export function client(provider: Provider) {
  key();
  const prefix = provider === "github" ? "OVERVIEW_GITHUB_APP" : "OVERVIEW_LINEAR";
  const id = requiredSecret(prefix + "_CLIENT_ID");
  const secret = requiredSecret(prefix + "_CLIENT_SECRET");
  const base = provider === "github" ? "https://github.com/login/oauth" : "https://linear.app/oauth";
  return { id, secret, base };
}

export function seal(user: string, provider: Provider, grant: Grant) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  cipher.setAAD(Buffer.from(user + ":" + provider));
  const body = Buffer.concat([cipher.update(JSON.stringify(grant)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
}

export function unseal(user: string, provider: Provider, value: string): Grant {
  const data = Buffer.from(value, "base64");
  const cipher = createDecipheriv("aes-256-gcm", key(), data.subarray(0, 12));
  cipher.setAAD(Buffer.from(user + ":" + provider));
  cipher.setAuthTag(data.subarray(12, 28));
  return JSON.parse(Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString());
}

export async function exchange(provider: Provider, params: Record<string, string>): Promise<Grant> {
  const { id, secret, base } = client(provider);
  const url = provider === "github" ? base + "/access_token" : "https://api.linear.app/oauth/token";
  const response = await fetch(url, {
    method: "POST", signal: AbortSignal.timeout(15000), headers: { accept: "application/json" },
    body: new URLSearchParams({ client_id: id, client_secret: secret, ...params }),
  });
  if (!response.ok) throw new Error("Approval failed");
  const result = await response.json();
  if (typeof result.access_token !== "string" || !result.access_token) throw new Error("Missing grant");
  return {
    access: result.access_token, refresh: result.refresh_token ?? params.refresh_token,
    ...(result.expires_in ? { expires: Date.now() + Number(result.expires_in) * 1000 } : {}),
  };
}

async function token(user: string, provider: Provider, value: string) {
  const grant = unseal(user, provider, value);
  if (!grant.expires || grant.expires > Date.now() + 300000) return grant.access;
  if (!grant.refresh) throw new Error("Reconnect required");
  const next = await exchange(provider, { grant_type: "refresh_token", refresh_token: grant.refresh });
  const sql = database();
  const encrypted = seal(user, provider, next);
  const updated = provider === "github"
    ? await sql`UPDATE overview_connections SET github=${encrypted} WHERE user_id=${user} AND github=${value} RETURNING user_id`
    : await sql`UPDATE overview_connections SET linear=${encrypted} WHERE user_id=${user} AND linear=${value} RETURNING user_id`;
  if (!updated.length) throw new Error("Connection changed");
  return next.access;
}

// Claim both grants together so a callback and cron cannot rotate the same refresh token.
export async function runConnected(userId: string, retryOnly = false) {
  const sql = database();
  const [row] = await sql`
    UPDATE overview_connections SET running_until=now()+interval '6 minutes', failed=true
    WHERE user_id=${userId} AND github IS NOT NULL AND linear IS NOT NULL
      AND (failed OR NOT ${retryOnly}::boolean)
      AND (running_until IS NULL OR running_until < now())
    RETURNING github, linear`;
  if (!row) return "skipped";
  try {
    const store = neonStore();
    const user = await store.findUser(userId);
    if (!user) throw new Error("Account unavailable");
    const github = await token(userId, "github", row.github);
    const linear = await token(userId, "linear", row.linear);
    const publication = await collectHosted(user, github, linear);
    await store.putLedger(userId, "hosted", publication);
    await sql`UPDATE overview_connections SET last_success=now(), failed=false, running_until=null WHERE user_id=${userId}`;
    return "synced";
  } catch {
    await sql`UPDATE overview_connections SET running_until=null WHERE user_id=${userId}`;
    return "failed";
  }
}
