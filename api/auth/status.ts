import { isPreviewDeployment, signInConfiguration } from "../../src/hosted/deployment.ts";
import { json } from "../../src/hosted/routes.ts";

export function GET(request: Request): Response {
  const configuration = signInConfiguration(request);
  return json(200, {
    preview: isPreviewDeployment(),
    signInAvailable: configuration.ok,
    reason: configuration.ok ? null : configuration.reason,
  });
}
