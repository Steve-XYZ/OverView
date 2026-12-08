import { ALLOWED_LOGINS_ENV } from "../../../src/hosted/auth.ts";
import { signInConfiguration } from "../../../src/hosted/deployment.ts";
import { neonStore } from "../../../src/hosted/neonStore.ts";
import { handleAuthCallback, signInFailure } from "../../../src/hosted/routes.ts";

export async function GET(request: Request): Promise<Response> {
  const configuration = signInConfiguration(request);
  if (!configuration.ok) return signInFailure(request, configuration.reason);
  try {
    return await handleAuthCallback(request, {
      store: neonStore(),
      sessionSecret: configuration.sessionSecret,
      clientId: configuration.clientId,
      clientSecret: configuration.clientSecret,
      callbackUrl: configuration.callbackUrl,
      allowedLogins: process.env[ALLOWED_LOGINS_ENV],
    });
  } catch {
    return signInFailure(request, "account");
  }
}
