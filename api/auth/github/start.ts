import { signInConfiguration } from "../../../src/hosted/deployment.ts";
import { handleAuthStart, signInFailure } from "../../../src/hosted/routes.ts";

export function GET(request: Request): Response {
  const configuration = signInConfiguration(request);
  return configuration.ok
    ? handleAuthStart(request, configuration.clientId, configuration.callbackUrl)
    : signInFailure(request, configuration.reason);
}
