import { isPreviewDeployment } from "../src/hosted/deployment.ts";
import { previewCapturedAt, previewFacts } from "../src/hosted/preview-facts.ts";
import { json } from "../src/hosted/routes.ts";
import { analyticsQuery, buildAnalytics } from "../src/intelligence/analytics.ts";
import { RANGE_ERROR } from "../src/metrics/window.ts";

export function GET(request: Request): Response {
  if (!isPreviewDeployment()) return json(404, { error: "This workspace preview is unavailable." });

  // Serve a fixed public dataset. Neither a session nor an account store is used here.
  const params = new URL(request.url).searchParams;
  if (!params.has("days") && params.get("view") !== "wrapped") params.set("days", "90");
  const query = analyticsQuery(params, previewCapturedAt, previewFacts.collector.timeZone);
  if (!query) return json(400, { error: RANGE_ERROR });
  return json(200, buildAnalytics(previewFacts, query, params));
}
