import { strict as assert } from "node:assert";
import { test } from "node:test";
import middleware from "../middleware.ts";
import { GET as preview } from "../api/preview.ts";
import { GET as status } from "../api/auth/status.ts";
import { GET as start } from "../api/auth/github/start.ts";
import { createSessionCookie } from "../src/hosted/auth.ts";
import { signInConfiguration } from "../src/hosted/deployment.ts";
import { previewFacts } from "../src/hosted/preview-facts.ts";
import { isExtension } from "../src/intelligence/evidence.ts";

const origin = "https://overview-preview.example";
const callbackUrl = origin + "/api/auth/github/callback";
const sessionSecret = "test-secret-at-least-thirty-two-characters";
const configured = {
  VERCEL_ENV: "preview",
  OVERVIEW_GITHUB_CLIENT_ID: "test-client-id",
  OVERVIEW_GITHUB_CLIENT_SECRET: "test-client-secret",
  OVERVIEW_GITHUB_CALLBACK_URL: callbackUrl,
  OVERVIEW_SESSION_SECRET: sessionSecret,
  DATABASE_URL: "postgresql://test.example/preview",
};

test("preview OAuth requires an explicitly registered callback on the same host", () => {
  const request = new Request(origin + "/api/auth/github/start");
  assert.deepEqual(signInConfiguration(request, { VERCEL_ENV: "preview" }), { ok: false, reason: "preview_auth" });
  assert.deepEqual(signInConfiguration(request, {
    ...configured, OVERVIEW_GITHUB_CALLBACK_URL: "https://overview.example/api/auth/github/callback",
  }), { ok: false, reason: "callback_origin" });
  assert.deepEqual(signInConfiguration(request, {
    ...configured, OVERVIEW_GITHUB_CALLBACK_URL: callbackUrl + "?ref=preview",
  }), { ok: false, reason: "configuration" });
  const result = signInConfiguration(request, configured);
  assert.equal(result.ok && result.callbackUrl, callbackUrl);
  const legacyProduction = signInConfiguration(request, {
    ...configured, VERCEL_ENV: "production", OVERVIEW_GITHUB_CALLBACK_URL: undefined,
  });
  assert.equal(legacyProduction.ok && legacyProduction.callbackUrl, callbackUrl);
});

test("PR previews open public evidence without granting access to the private workspace", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2026-12-08T16:00:00Z"));
  const saved = Object.fromEntries(Object.keys(configured).map((key) => [key, process.env[key]]));
  try {
    for (const key of Object.keys(configured)) delete process.env[key];
    process.env.VERCEL_ENV = "preview";

    const root = await middleware(new Request(origin));
    assert.equal(root.headers.get("location"), origin + "/preview#view=overview");
    assert.equal((await middleware(new Request(origin + "/preview"))).headers.get("x-middleware-next"), "1");
    assert.equal((await middleware(new Request(origin + "/api/intelligence"))).status, 401);
    assert.equal((await middleware(new Request(origin + "/api/tokens"))).status, 401);
    assert.equal((await middleware(new Request(origin + "/account"))).headers.get("location"), origin + "/login");
    assert.equal(start(new Request(origin + "/api/auth/github/start")).headers.get("location"),
      origin + "/login?error=preview_auth");
    assert.deepEqual(await status(new Request(origin + "/api/auth/status")).json(), {
      preview: true, signInAvailable: false, reason: "preview_auth",
    });

    assert.equal(preview(new Request(origin + "/api/preview?from=1999-01-01")).status, 400);
    const response = preview(new Request(origin + "/api/preview?metric=merges"));
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.ok(data.values.merges.value > 0);
    assert.equal(data.evidence.rows[0].url.startsWith("https://github.com/Steve-XYZ/OverView/"), true);
    assert.equal(data.values.sessions.value, null);
    assert.equal(data.localAnalysis, false);

    Object.assign(process.env, configured);
    const authorized = start(new Request(origin + "/api/auth/github/start"));
    assert.equal(new URL(authorized.headers.get("location")!).searchParams.get("redirect_uri"), callbackUrl);
    const statusBody = await status(new Request(origin + "/api/auth/status")).text();
    assert.doesNotMatch(statusBody, /test-client|test-secret|postgresql/);
    const session = (await createSessionCookie("account", sessionSecret)).split(";")[0]!;
    assert.equal((await middleware(new Request(origin, { headers: { cookie: session } })))
      .headers.get("x-middleware-next"), "1");

    process.env.VERCEL_ENV = "production";
    assert.equal((await middleware(new Request(origin))).headers.get("location"), origin + "/login");
    assert.equal((await middleware(new Request(origin + "/preview"))).status, 404);
    assert.equal(preview(new Request(origin + "/api/preview")).status, 404);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("public preview data contains only sanitized public repository evidence", () => {
  assert.ok(isExtension(previewFacts.intelligence));
  assert.deepEqual(previewFacts.collector.identity.gitEmails, []);
  assert.deepEqual(previewFacts.collector.sync.warnings, []);
  assert.equal(previewFacts.repositories.length, 1);
  assert.equal(previewFacts.repositories[0]?.localPath, null);
  assert.deepEqual(previewFacts.linearIssues, []);
  assert.ok(previewFacts.intelligence.events.every((event) =>
    ["git", "github", "codebase"].includes(event.source) &&
    event.repository === "github:steve-xyz/overview" &&
    (event.url === null || /^https:\/\/github\.com\/Steve-XYZ\/OverView\//i.test(event.url))));
});
