import { expect, test } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { createServer, type Server } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import middleware, { config } from "../../middleware.ts";
import { GET as preview } from "../../api/preview.ts";
import { GET as authStatus } from "../../api/auth/status.ts";
import { GET as startSignIn } from "../../api/auth/github/start.ts";

const configFile = JSON.parse(await readFile("vercel.json", "utf8")) as {
  rewrites: readonly { source: string; destination: string }[];
  headers: readonly { headers: readonly { key: string; value: string }[] }[];
};
const routes = new Map(configFile.rewrites.map((rewrite) => [rewrite.source, rewrite.destination]));
const assets: Record<string, string> = {
  ".css": "text/css", ".html": "text/html", ".js": "application/javascript",
  ".svg": "image/svg+xml", ".ttf": "font/ttf",
};
const api = new Map([
  ["/api/preview", preview], ["/api/auth/status", authStatus], ["/api/auth/github/start", startSignIn],
]);

let server: Server;
let origin: string;
const environmentKeys = ["VERCEL_ENV", "OVERVIEW_GITHUB_CALLBACK_URL", "OVERVIEW_GITHUB_CLIENT_ID", "OVERVIEW_SESSION_SECRET"];
const savedEnvironment = new Map<string, string | undefined>();

test.beforeAll(async () => {
  for (const key of environmentKeys) {
    savedEnvironment.set(key, process.env[key]);
    delete process.env[key];
  }
  process.env.VERCEL_ENV = "preview";
  server = createServer(async (incoming, outgoing) => {
    try {
      const request = new Request(new URL(incoming.url ?? "/", origin));
      const { pathname } = new URL(request.url);
      const matched = config.matcher.some((matcher) => matcher === pathname ||
        (matcher.endsWith("/:path*") && pathname.startsWith(matcher.slice(0, -6))));
      const guard = matched ? await middleware(request) : null;
      const handler = api.get(pathname);
      if (guard && !guard.headers.has("x-middleware-next") || handler) {
        const response = guard && !guard.headers.has("x-middleware-next") ? guard : handler!(request);
        outgoing.writeHead(response.status, Object.fromEntries(response.headers));
        outgoing.end(Buffer.from(await response.arrayBuffer()));
        return;
      }

      const asset = routes.get(pathname) ?? pathname;
      const body = await readFile(join("public", asset));
      const headers = Object.fromEntries((configFile.headers[0]?.headers ?? []).map(({ key, value }) => [key, value]));
      outgoing.writeHead(200, { ...headers, "content-type": assets[extname(asset)] ?? "application/octet-stream" });
      outgoing.end(body);
    } catch {
      outgoing.writeHead(404);
      outgoing.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Preview server did not start.");
  origin = `http://127.0.0.1:${address.port}`;
});

test.afterAll(async () => {
  for (const [key, value] of savedEnvironment) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
});

async function capture(page: import("@playwright/test").Page, filename: string): Promise<void> {
  const directory = process.env.OVERVIEW_SCREENSHOTS_DIR;
  if (!directory) return;
  await mkdir(directory, { recursive: true });
  await page.screenshot({ path: join(directory, filename), animations: "disabled", quality: 85 });
}

test("hosted sign-in loads public assets and offers a way into the preview", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const style = page.waitForResponse((response) => response.url().endsWith("/web/workspace/workspace.css"));
  await page.goto(origin + "/login");
  expect((await style).status()).toEqual(200);
  await expect(page.locator("body")).toHaveCSS("display", "flex");
  await expect(page.getByRole("heading", { name: /Sign in to OverView/ })).toBeVisible();
  await expect(page.getByRole("alert")).toContainText("GitHub sign-in is unavailable on this preview");
  await expect(page.getByRole("link", { name: "Continue with GitHub" })).toBeHidden();
  await expect(page.getByRole("link", { name: "Explore the public preview" })).toBeVisible();
  const audit = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  expect(audit.violations).toEqual([]);
  await capture(page, "10-hosted-sign-in.jpg");
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole("link", { name: "Explore the public preview" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await capture(page, "11-hosted-sign-in-mobile.jpg");

  await page.getByRole("link", { name: "Explore the public preview" }).click();
  await expect(page.getByRole("heading", { name: "Engineering overview" })).toBeVisible();
  await expect(page.locator("main")).toHaveAttribute("aria-busy", "false");
  await expect(page.locator(".preview-notice")).toBeVisible();
});

test("the preview root renders real evidence and lets readers drill into it", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 950 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(origin);
  await expect(page).toHaveURL(/\/preview#view=overview$/);
  await expect(page.locator("main")).toHaveAttribute("aria-busy", "false");
  await expect(page.getByRole("heading", { name: "Engineering overview" })).toBeVisible();
  await expect(page.locator("canvas").first()).toBeVisible();
  await capture(page, "12-public-preview.jpg");
  await page.locator(".metric-strip").getByRole("button", { name: /Merged pull requests/ }).click();
  await expect(page.getByRole("dialog").getByRole("table")).toBeVisible();
  await expect(page.getByRole("dialog").getByRole("link").first()).toHaveAttribute("href", /^https:\/\/github\.com\/Steve-XYZ\/OverView\/pull\//i);
});
