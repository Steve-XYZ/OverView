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

test("public source filters stay aligned, including when the toolbar wraps", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`${origin}/preview#view=sources&from=2026-01-01&to=2026-12-08`);
  await expect(page.locator("main")).toHaveAttribute("aria-busy", "false");
  await expect(page.getByRole("heading", { name: "Sources & coverage" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Public repository snapshot" })).toBeVisible();
  await expect(page.getByLabel("From", { exact: true })).toHaveValue("2026-01-01");
  await expect(page.getByLabel("Through", { exact: true })).toHaveValue("2026-12-08");
  await page.evaluate(() => document.fonts.ready);
  await capture(page, "13-public-sources.jpg");

  for (const width of [1728, 1440, 1280, 1024, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 1000 });
    const layout = await page.getByRole("form", { name: "Analytical filters" }).evaluate((form) => {
      const bounds = (selector: string) => {
        const { bottom, height, left } = form.querySelector(selector)!.getBoundingClientRect();
        return { bottom: Math.round(bottom), height: Math.round(height), left: Math.round(left) };
      };
      return {
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        period: bounds(".segmented"), project: bounds("[data-filter=project]"), repository: bounds("[data-filter=repository]"),
        from: bounds("[data-filter=from]"), through: bounds("[data-filter=through]"), apply: bounds("[data-filter=apply]"),
      };
    });
    expect(layout.overflow, `${width}px page overflow`).toBeLessThanOrEqual(0);
    for (const control of [layout.period, layout.project, layout.repository, layout.from, layout.through, layout.apply]) {
      expect(control.height, `${width}px control height`).toBe(40);
    }
    expect(layout.project.bottom).toEqual(layout.repository.bottom);
    expect(layout.from.bottom).toEqual(layout.through.bottom);
    if (width >= 390) expect(layout.apply.bottom).toEqual(layout.through.bottom);
    else expect(layout.apply.bottom).toBeGreaterThan(layout.through.bottom);
    if (width >= 1280) {
      expect(layout.period.bottom).toEqual(layout.project.bottom);
      expect(layout.project.bottom).toEqual(layout.from.bottom);
    } else if (width === 1024 || width === 768) {
      expect(layout.period.left).toEqual(layout.from.left);
      expect(layout.project.left).toEqual(layout.through.left);
      expect(layout.repository.left).toEqual(layout.apply.left);
      if (width === 1024) await capture(page, "16-public-sources-laptop.jpg");
    }
  }

  await page.setViewportSize({ width: 390, height: 920 });
  const navigation = page.getByRole("navigation", { name: "Analytical views" });
  const selectedView = navigation.getByRole("link", { name: "Sources" });
  await expect(selectedView).toBeInViewport({ ratio: 1 });
  await expect(navigation).toHaveAttribute("data-more-before", "");
  await capture(page, "14-public-sources-mobile.jpg");
  const filters = page.getByRole("group", { name: "Filter sources by coverage" });
  const complete = filters.getByRole("button", { name: /^Complete/ });
  const coverage = page.locator(".coverage-list");
  const all = await coverage.locator("tbody tr").count();
  await complete.click();
  await expect(complete).toHaveAttribute("aria-pressed", "true");
  await expect(coverage.locator("[data-coverage]:not([data-coverage=complete])")).toHaveCount(0);
  expect(await coverage.locator("tbody tr").count()).toBeLessThan(all);
  await filters.getByRole("button", { name: /^All / }).click();
  await expect(coverage.locator("tbody tr")).toHaveCount(all);

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByRole("button", { name: "Switch color theme" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.evaluate(() => window.scrollTo(0, 0));
  const audit = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  expect(audit.violations.map((entry) => ({ id: entry.id, nodes: entry.nodes.map((node) => node.target) }))).toEqual([]);
  await capture(page, "15-public-sources-light.jpg");

  await page.getByLabel("From", { exact: true }).fill("2026-09-01");
  await page.getByRole("button", { name: "Apply dates" }).click();
  await expect(page).toHaveURL(/from=2026-09-01/);
  await expect(page.locator("main")).toHaveAttribute("aria-busy", "false");
  await expect(page.getByRole("button", { name: "Apply dates" })).toBeFocused();
});

test("the report builder aligns its controls and keeps all metric fields readable on phones", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`${origin}/preview#view=reports&from=2026-01-01&to=2026-12-08`);
  await expect(page.locator("main")).toHaveAttribute("aria-busy", "false");
  const builder = page.locator(".report-builder");
  const type = builder.getByRole("combobox", { name: "Report type" });
  const markdown = builder.getByRole("button", { name: "Download Markdown" });
  const json = builder.getByRole("button", { name: "Download JSON" });
  const copy = builder.getByRole("button", { name: "Copy Markdown" });
  const metrics = builder.getByRole("table");
  await expect(type).toHaveValue("weekly");
  await expect(metrics.getByRole("rowheader", { name: "Time to merge" })).toBeVisible();
  await page.evaluate(() => document.fonts.ready);

  for (const width of [2048, 1440, 1024, 768, 640, 540, 390, 320]) {
    await page.setViewportSize({ width, height: 1000 });
    const layout = await builder.evaluate((panel) => {
      const bounds = (element: Element) => {
        const { top, bottom, left, right, height } = element.getBoundingClientRect();
        return { top, bottom, left, right, height };
      };
      const row = panel.querySelector("tbody tr")!;
      const table = panel.querySelector(".metric-table")!;
      return {
        select: bounds(panel.querySelector("select")!), table: bounds(table), row: bounds(row),
        metric: bounds(row.querySelector("button")!),
        actions: [...panel.querySelectorAll(".report-actions button")].map(bounds),
        values: [...row.querySelectorAll("td.number")].map(bounds),
        headers: [...panel.querySelectorAll("thead th.number")].map(bounds),
        tableOverflow: table.scrollWidth - table.clientWidth,
        pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });
    expect(layout.pageOverflow, `${width}px page overflow`).toBeLessThanOrEqual(0);
    expect(layout.tableOverflow, `${width}px metrics overflow`).toBeLessThanOrEqual(0);
    for (const action of layout.actions) {
      expect(action.height).toBe(layout.select.height);
      expect(layout.table.top - action.bottom).toBeGreaterThanOrEqual(14);
      if (width >= 1024) expect(action.bottom).toBe(layout.select.bottom);
    }
    if (width >= 640) {
      expect(layout.values.map((value) => value.right)).toEqual(layout.headers.map((header) => header.right));
    }
    if (width <= 390) {
      await expect(metrics.locator(".mobile-column-label").first()).toBeVisible();
      expect(layout.values.every((value) => value.left >= layout.row.left && value.right <= layout.row.right)).toBe(true);
      expect(layout.values).toHaveLength(3);
      expect(new Set(layout.values.map((value) => value.top)).size).toBe(1);
      expect(layout.metric.left).toBe(layout.values[0]?.left);
    }
    if (width === 1440) await capture(page, "17-public-report.jpg");
  }

  await page.setViewportSize({ width: 390, height: 1100 });
  const mobileAudit = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  expect(mobileAudit.violations.map((entry) => ({ id: entry.id, nodes: entry.nodes.map((node) => node.target) }))).toEqual([]);
  await capture(page, "18-public-report-mobile.jpg");
  const timeToMerge = metrics.getByRole("button", { name: "Time to merge" });
  await timeToMerge.click();
  await expect(page.getByRole("dialog").getByRole("table")).toBeVisible();
  await page.keyboard.press("Escape");

  await page.setViewportSize({ width: 1440, height: 1000 });
  const summary = builder.locator("summary");
  const preview = builder.locator(".report-preview");
  await summary.click();
  await expect(preview).toContainText("# Weekly engineering review");
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  await copy.click();
  await expect(builder.getByRole("status")).toHaveText("Markdown copied.");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain("# Weekly engineering review");

  await type.focus();
  await type.selectOption("monthly");
  await expect(type).toHaveValue("monthly");
  await expect(type).toBeFocused();
  for (const [button, filename] of [[markdown, "overview-monthly.md"], [json, "overview-monthly.json"]] as const) {
    const download = page.waitForEvent("download");
    await button.click();
    expect((await download).suggestedFilename()).toEqual(filename);
  }

  await page.getByRole("button", { name: "Switch color theme" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.evaluate(() => window.scrollTo(0, 0));
  const audit = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  expect(audit.violations.map((entry) => ({ id: entry.id, nodes: entry.nodes.map((node) => node.target) }))).toEqual([]);
  await capture(page, "19-public-report-light.jpg");
});

test("the annual review aligns its controls and preserves monthly evidence and exports", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`${origin}/preview#view=wrapped&from=2026-01-01&to=2026-12-08`);
  await expect(page.locator("main")).toHaveAttribute("aria-busy", "false");
  const annual = page.locator(".annual-summary");
  const year = annual.getByRole("combobox", { name: "Calendar year" });
  const exportButton = annual.getByRole("button", { name: "Export annual report" });
  await expect(year).toHaveValue("2026");

  for (const width of [1728, 1440, 1024, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 1080 });
    const geometry = await annual.evaluate((panel) => {
      const select = panel.querySelector("select")!.getBoundingClientRect();
      const exportControl = panel.querySelector(".annual-actions .action")!.getBoundingClientRect();
      return {
        selectBottom: select.bottom, exportBottom: exportControl.bottom, selectHeight: select.height, exportHeight: exportControl.height,
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        values: [...panel.querySelectorAll(".metric-value")].map((value) => Math.round(value.getBoundingClientRect().top)),
      };
    });
    expect(geometry.overflow).toBe(0);
    expect(geometry.exportBottom).toBe(geometry.selectBottom);
    expect(geometry.exportHeight).toBe(geometry.selectHeight);
    expect(geometry.values).toHaveLength(4);
    expect(new Set(geometry.values).size).toBe(width > 790 ? 1 : 2);
    if (width === 1440) await capture(page, "20-public-annual.jpg");
    if (width === 390) await capture(page, "21-public-annual-mobile.jpg");
  }

  const download = page.waitForEvent("download");
  await exportButton.click();
  expect((await download).suggestedFilename()).toBe("overview-2026.md");
  const monthly = page.locator("details").filter({ hasText: "Monthly data" });
  await monthly.locator("summary").click();
  const october = monthly.getByRole("row").filter({ has: page.getByRole("button", { name: "Oct", exact: true }) });
  await expect(october.getByRole("cell").last()).toHaveText("—");
  await october.getByRole("button").click();
  await expect(page).toHaveURL(/view=overview.*from=2026-10-01.*to=2026-10-31/);
  await expect(page.locator("main")).toHaveAttribute("aria-busy", "false");

  await page.getByRole("link", { name: "Year in review" }).click();
  await expect(year).toHaveValue("2026");
  await year.focus();
  await year.selectOption("2025");
  await expect(page).toHaveURL(/view=wrapped.*from=2025-01-01.*to=2025-12-31/);
  await expect(page.locator("main")).toHaveAttribute("aria-busy", "false");
  await expect(year).toBeFocused();
});

test("annual navigation uses the public snapshot date when the browser is in a later year", async ({ page }) => {
  await page.clock.setFixedTime(new Date("2027-01-03T17:00:00Z"));
  await page.goto(`${origin}/preview#view=overview&days=30`);
  await expect(page.locator("main")).toHaveAttribute("aria-busy", "false");
  const response = page.waitForResponse((entry) => entry.url().includes("/api/preview?") && entry.url().includes("view=wrapped"));
  await page.getByRole("link", { name: "Year in review" }).click();
  expect((await response).status()).toBe(200);
  await expect(page.getByRole("combobox", { name: "Calendar year" })).toHaveValue("2026");
  await expect(page.getByLabel("From", { exact: true })).toHaveValue("2026-01-01");
  await expect(page.getByLabel("Through", { exact: true })).toHaveValue("2026-12-08");
});

test("a pending filter change cannot open evidence from the stale workspace", async ({ page }) => {
  await page.goto(`${origin}/preview#view=overview&days=30`);
  await expect(page.locator("main")).toHaveAttribute("aria-busy", "false");
  const requests: string[] = [];
  page.on("request", (request) => requests.push(request.url()));
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/preview?**", async (route) => {
    if (new URL(route.request().url()).searchParams.get("days") === "7") await pending;
    await route.continue();
  });
  try {
    await page.getByRole("button", { name: "7 days", exact: true }).click();
    await expect(page.locator("#content")).toHaveAttribute("inert", "");
    await page.locator("#content .metric").first().dispatchEvent("click");
    await expect(page.getByRole("dialog")).toBeHidden();
    expect(requests.some((url) => new URL(url).searchParams.has("metric"))).toBe(false);
  } finally { release(); }
  await expect(page.locator("main")).toHaveAttribute("aria-busy", "false");
  await expect(page.locator("#content")).not.toHaveAttribute("inert", "");
});

test("secondary views keep related charts and evidence within their sections", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 1000 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(`${origin}/preview#view=delivery&from=2026-01-01&to=2026-12-08`);
  await expect(page.locator("main")).toHaveAttribute("aria-busy", "false");
  const plots = page.locator(".chart-pair .chart");
  await expect(plots).toHaveCount(2);
  expect(await plots.evaluateAll((nodes) => new Set(nodes.map((plot) => plot.getBoundingClientRect().top)).size)).toBe(1);
  const measure = page.getByLabel("Measure");
  await measure.focus();
  await measure.selectOption("ciDuration");
  await expect(measure).toBeFocused();

  await page.getByRole("link", { name: "Codebase" }).click();
  await expect(page.locator("main")).toHaveAttribute("aria-busy", "false");
  const hotspots = page.locator("section").filter({ has: page.getByRole("heading", { name: "Frequently changed modules" }) });
  const tables = hotspots.getByRole("table");
  await expect(tables).toHaveCount(1);
  await expect(tables.first().locator("tbody tr")).toHaveCount(12);
  await hotspots.locator("summary").click();
  await expect(tables).toHaveCount(2);
  expect(await tables.last().locator("tbody tr").count()).toBeGreaterThan(0);

  await page.setViewportSize({ width: 390, height: 1000 });
  await page.getByRole("link", { name: "Delivery" }).click();
  await expect(page.locator("main")).toHaveAttribute("aria-busy", "false");
  const comparison = page.locator("section").filter({ has: page.getByRole("heading", { name: "DORA metrics" }) }).getByRole("table");
  await expect(comparison.getByRole("rowheader").first()).toBeVisible();
  await expect(comparison.locator(".mobile-column-label").first()).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);

  await page.getByRole("link", { name: "Portfolio", exact: true }).click();
  await expect(page.locator("main")).toHaveAttribute("aria-busy", "false");
  const projects = page.locator(".project-table");
  await expect(projects.locator(".mobile-column-label").getByText("Open PRs", { exact: true })).toBeVisible();
  expect(await projects.evaluate((panel) => panel.scrollWidth - panel.clientWidth)).toBe(0);
  await expect(page.getByRole("heading", { name: "Repository comparison" })).toHaveCount(0);

  await page.getByRole("link", { name: "Sources", exact: true }).click();
  await expect(page.locator("main")).toHaveAttribute("aria-busy", "false");
  const evidence = page.getByRole("region", { name: "Evidence records" });
  await expect(evidence).toHaveAttribute("tabindex", "0");
  expect(await evidence.evaluate((panel) => panel.scrollHeight)).toBeGreaterThan((await evidence.boundingBox())!.height);
  await expect(page.getByRole("button", { name: "Export this page as CSV" })).toBeVisible();
});
