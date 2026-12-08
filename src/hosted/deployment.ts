import { GITHUB_CLIENT_ID_ENV, GITHUB_CLIENT_SECRET_ENV, SESSION_SECRET_ENV } from "./auth.ts";

export const GITHUB_CALLBACK_URL_ENV = "OVERVIEW_GITHUB_CALLBACK_URL";
export const GITHUB_CALLBACK_PATH = "/api/auth/github/callback";

export function isPreviewDeployment(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.VERCEL_ENV === "preview";
}

export type SignInConfiguration =
  | { readonly ok: true; readonly clientId: string; readonly clientSecret: string; readonly sessionSecret: string; readonly callbackUrl: string }
  | { readonly ok: false; readonly reason: "configuration" | "preview_auth" | "callback_origin" };

export function signInConfiguration(request: Request, env: NodeJS.ProcessEnv = process.env): SignInConfiguration {
  const preview = isPreviewDeployment(env);
  const clientId = env[GITHUB_CLIENT_ID_ENV]?.trim();
  const clientSecret = env[GITHUB_CLIENT_SECRET_ENV];
  const sessionSecret = env[SESSION_SECRET_ENV];
  const registered = env[GITHUB_CALLBACK_URL_ENV]?.trim();
  if (preview && (!registered || !clientId || !clientSecret || !sessionSecret || !env.DATABASE_URL)) {
    return { ok: false, reason: "preview_auth" };
  }
  if (!clientId || !clientSecret || !sessionSecret || sessionSecret.length < 32 || !env.DATABASE_URL?.trim()) {
    return { ok: false, reason: "configuration" };
  }
  try {
    const expected = new URL(GITHUB_CALLBACK_PATH, request.url);
    const callback = registered ? new URL(registered) : expected;
    if (callback.protocol !== "https:" || callback.username || callback.password ||
        callback.pathname !== GITHUB_CALLBACK_PATH || callback.search || callback.hash) {
      return { ok: false, reason: "configuration" };
    }
    // OAuth state is a host-only cookie. Start and callback must use the same origin.
    if (callback.origin !== expected.origin) return { ok: false, reason: "callback_origin" };
    return { ok: true, clientId, clientSecret, sessionSecret, callbackUrl: callback.toString() };
  } catch {
    return { ok: false, reason: "configuration" };
  }
}
