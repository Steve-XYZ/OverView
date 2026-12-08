import { next } from "@vercel/functions";
import { readSession, requiredSecret, SESSION_SECRET_ENV } from "./src/hosted/auth.ts";
import { isPreviewDeployment } from "./src/hosted/deployment.ts";

// Static browser assets carry no account data and must also load before sign-in.
export const config = {
  matcher: [
    "/",
    "/preview",
    "/account",
    "/account.html",
    "/classic",
    "/web/index.html",
    "/api/intelligence",
    "/api/account",
    "/api/summary",
    "/api/tokens",
  ],
};

export default async function middleware(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const preview = isPreviewDeployment();
  if (url.pathname === "/preview" || url.pathname === "/preview/") {
    return preview ? next() : new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
  }

  let authenticated = false;
  try {
    authenticated = (await readSession(request, requiredSecret(SESSION_SECRET_ENV))) !== null;
  } catch {
    authenticated = false;
  }
  if (authenticated) return next();

  if (url.pathname.startsWith("/api/")) {
    return Response.json({ error: "Authentication required." }, {
      status: 401,
      headers: { "cache-control": "no-store" },
    });
  }
  const destination = preview && url.pathname === "/" ? "/preview#view=overview" : "/login";
  return new Response(null, {
    status: 303,
    headers: { location: new URL(destination, request.url).toString(), "cache-control": "no-store" },
  });
}
