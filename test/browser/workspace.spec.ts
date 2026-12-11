import { expect, test } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { defaultConfig } from "../../src/config/config.ts";
import { startServer, type RunningServer } from "../../src/server/server.ts";
import { storeEvidence } from "../../src/store/intelligence.ts";
import type { Db } from "../../src/store/db.ts";
import type { Evidence } from "../../src/intelligence/evidence.ts";
import { upsertRepository, upsertCommits, upsertPullRequests, upsertReviews, upsertLinearIssues } from "../../src/store/writes.ts";
import { commit, pullRequest, review, linearIssue, IDENTITY, seedDatabase, REPOSITORY } from "../helpers/seed.ts";

let db: Db;
let server: RunningServer;
let sessionId: string;
const snapshots = process.env.OVERVIEW_SCREENSHOTS_DIR;
const day = 86_400_000;
const hour = 3_600_000;
const now = Date.now();
const fixtureNames = [
  "Improve webhook retry and backoff",
  "Stream source freshness in the console",
  "Add query pagination to the event API",
  "Reconcile billing ledger and usage entries",
  "Share triage filters across workspaces",
  "Document the v2 authentication flow",
  "Reduce CI test startup time",
  "Keep deployment logs searchable",
];
const repos = ["github:northstar/relay", "github:northstar/console", "github:studio/field-notes", "github:open-tools/tracekit"];
const iso = (at: number) => new Date(at).toISOString();

test.beforeAll(async () => {
  const seeded = seedDatabase({ ...REPOSITORY, key: repos[0]! });
  db = seeded.db;
  const syncRunId = seeded.syncRunId;
  const events: Evidence[] = [];
  for (const [index, key] of repos.entries()) {
    const slug = key.slice(7);
    const repositoryId = upsertRepository(db, { ...REPOSITORY, key, slug, localPath: `/fixtures/${slug}`,
      headSha: "f".repeat(40), headCommittedAt: iso(now - 2 * day) });
    const merges = Array.from({ length: 18 - index * 3 }, (_, i) => {
      const number = index * 100 + i + 1;
      const at = now - ((i * 7 + index * 3) % 24 + 1) * day - (i % 5) * hour;
      const duration = (i % 7 + 1) * hour * (i % 3 + 1);
      const title = (i % 4 === 2 ? `ENG-${100 + number} ` : "") + fixtureNames[(i + index) % fixtureNames.length];
      const id = `pull-${number}`;
      const pending = i % 9 === 8;
      events.push({ id, repository: key, kind: "pull", source: "github", at: at - duration, label: title, url: null,
        text: { state: pending ? "OPEN" : "MERGED" }, numbers: { ...(pending ? {} : { closedAt: at }),
          readyAt: at - duration, firstReviewAt: at - duration / 2, reviewRounds: i % 3 + 1 } });
      return pullRequest({ id, number, title, createdAt: iso(at - duration), ...(pending ? {} : { mergedAt: iso(at) }),
        mergeCommitSha: `public-fixture-sha-${number}`, repo: key, syncRunId });
    });
    upsertPullRequests(db, repositoryId, merges);
    upsertReviews(db, repositoryId, merges.slice(0, 8).map((pull, i) => review({
      id: "r-" + pull.number, prId: pull.provenance.sourceId, repo: key, number: pull.number,
      submittedAt: iso(now - (i * 3 + index + 1) * day), syncRunId,
    })));
    upsertCommits(db, repositoryId, Array.from({ length: 55 - index * 6 }, (_, i) => commit({
      sha: i < merges.length ? `public-fixture-sha-${merges[i]!.number}` : `public-fixture-commit-${index}-${i}`,
      authoredAt: iso(now - ((i * 3 + i % 6 + index * 2) % 31 + 1) * day - ((i * 5 + index) % 24) * hour),
      repo: key, syncRunId, additions: (i * 17) % 210, deletions: (i * 29) % 92,
      subject: fixtureNames[(i * 3 + index) % fixtureNames.length]!,
    })));
    upsertLinearIssues(db, merges.filter((pull) => pull.title.startsWith("ENG-")).map((pull) => linearIssue({
      id: "ticket-" + pull.number, identifier: `ENG-${pull.number + 100}`, title: pull.title.split(" ").slice(1).join(" "),
      completedAt: pull.mergedAt, createdAt: iso(Date.parse(pull.createdAt) - day), syncRunId,
    })));
    const add = (entry: Pick<Evidence, "id" | "kind" | "at" | "label"> & Partial<Pick<Evidence, "text" | "numbers" | "source">>) =>
      events.push({ source: "import", text: {}, numbers: {}, url: null, ...entry, repository: key } as Evidence);
    for (let i = 1; i <= 10; i++) {
      const at = now - (i * 2 + index) * day;
      const id = `deploy-${index}-${i}`;
      add({ id, kind: "deployment", at, label: i === 3 ? "remediation" : "planned",
        text: { environment: "production", sha: `public-fixture-sha-${merges[i % merges.length]!.number}`,
          outcome: i === 2 ? "intervention" : "success" }, numbers: { committedAt: at - (i + 1) * hour } });
      if (i === 2) add({ id: `incident-${index}`, kind: "incident", at: at + hour, label: "Restored service",
        text: { deployment: id }, numbers: { resolvedAt: at + (index + 2) * hour } });
      add({ id: `ci-${index}-${i}`, kind: "ci", at: at - hour, source: "github", label: "Build and integration tests",
        text: { conclusion: i % 8 === 0 ? "failure" : "success" }, numbers: { attempt: 1, startedAt: at - hour + 31_000 * (i % 5 + 1), finishedAt: at - hour + i * 96_000 } });
    }
    add({ id: `release-${index}`, kind: "release", at: now - (2 + index) * day, label: `v2.${index}.0` });
    add({ id: `milestone-${index}`, kind: "milestone", at: now - (5 + index) * day, label: "Interface stability", text: { state: "closed" } });
    for (let i = 0; i < 16; i++) {
      const harness = ["codex", "claude", "opencode", "t3"][index] ?? "codex";
      const model = ["gpt-5.4", "claude-4", "gemini-3", "gpt-5.4-mini"][index] ?? "gpt-5.4";
      const id = `session-${index}-${i}`;
      if (index === 0 && i === 0) sessionId = id;
      const at = now - (i + index + 1) * day - 3 * hour;
      add({ id, kind: "session", at, label: "Agent session", text: { harness, model, machine: `fixture-machine-${index % 2 + 1}` },
        numbers: { finishedAt: at + 175_000 + i * 3250, contextLimit: 128_000 } });
      for (let turn = 0; turn < 3 + i % 3; turn++) {
        add({ id: `${id}:turn:${turn}`, kind: "turn", at: at + 10_000 + turn * 25_000, label: "Assistant response",
          text: { session: id, model, provider: index === 1 ? "anthropic" : index === 2 ? "google" : "openai" },
          numbers: { input: 4200 * (turn + 1), output: 175 * (turn + 2), cached: 1200 * turn, reasoning: 500 * (turn + 1),
            duration: 3700 * (index + 1) + 1333 * turn, estimatedUsd: (0.002 + index * 0.0007) * (turn + 1) } });
        add({ id: `${id}:tool:${turn}`, kind: "tool", at: at + 17_000 + turn * 25_000, label: "Run tests",
          text: { session: id, category: "test", outcome: turn === 3 ? "failed" : "success" }, numbers: { duration: 1700 + turn * 1800 } });
      }
      if (i % 2 === 0) add({ id: `${id}:link`, kind: "attribution", at: at + 200_000, label: "Linked pull request",
        text: { session: id, target: `${key}#${merges[i % merges.length]!.number}`, outcome: "verified" } });
      add({ id: `${id}:human`, kind: "intervention", at: at + 38_000, label: "Approval",
        text: { session: id, category: "approval", outcome: "success" } });
    }
    const snapshot = now - day;
    for (const [i, language] of ["TypeScript", "SQL", "CSS", "Python"].entries()) {
      add({ id: `size-${index}-${i}`, kind: "size", at: snapshot, label: language,
        text: { language }, numbers: { lines: Math.round((8000 - index * 970) / (i + 1)), files: 12 - i } });
    }
    const modules = ["src/api", "src/queue", "src/telemetry", "src/persistence", "src/auth", "src/reporting"];
    for (const [i, module] of modules.entries()) {
      add({ id: `file-${index}-${i}`, kind: "file", at: now - (index + i + 1) * day, label: module,
        text: { module }, numbers: { changes: (i * 7 + index * 3) % 42 + 3, additions: i * 75 + 32, deletions: i * 11 + 12,
          lines: 500 - i * 65, complexity: 10 + (i * 29 + index * 8) % 85 } });
      if (i > 0 && index === 0) add({ id: `edge-${i}`, kind: "edge", at: snapshot, label: "Import dependency",
        text: { from: modules[i - 1]!, target: module } });
    }
    add({ id: `coverage-${index}`, kind: "coverage", at: snapshot, label: "LCOV line coverage", numbers: { covered: 592 + index * 17, total: 705 } });
    add({ id: `test-${index}`, kind: "test", at: snapshot, label: "Integration test suite", numbers: { passed: 211, failed: index, skipped: 3 } });
    add({ id: `dependency-${index}`, kind: "dependency", at: snapshot, label: "typescript", text: { outcome: "current" } });
  }
  storeEvidence(db, events, repos.flatMap((repository) =>
    (["commits", "merges", "reviews", "ci", "release"] as const).map((kind) => ({
      source: kind === "commits" ? "git" : "github", kind, repository, from: now - 400 * day, through: now + day, status: "complete",
    }))));
  server = await startServer(db, {
    ...defaultConfig(), identity: IDENTITY,
    intelligence: { projects: [
      { id: "northstar", name: "Northstar", category: "professional", repositories: repos.slice(0, 2) },
      { id: "field-notes", name: "Field Notes", category: "personal", repositories: [repos[2]!] },
      { id: "tracekit", name: "TraceKit", category: "open-source", repositories: [repos[3]!] },
    ] },
  }, { port: 0 });
});

test.afterAll(async () => {
  await server?.close();
  db?.close();
});

const views = {
  overview: "Engineering overview", delivery: "Delivery intelligence", portfolio: "Project portfolio",
  agents: "Agent intelligence", codebase: "Codebase intelligence", reports: "Engineering reports",
  wrapped: "Engineering year in review", sources: "Sources & coverage",
};
for (const [index, [view, heading]] of Object.entries(views).entries()) {
  test(`renders ${view} with usable responsive layout`, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.setViewportSize({ width: 1440, height: 1110 });
    await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
    await page.goto(`${server.url}#view=${view}${view === "wrapped" ? "&days=365" : ""}${view === "agents" ? "&session=" + sessionId : ""}`);
    await expect(page.getByRole("heading", { name: heading, exact: true })).toBeVisible();
    await expect(page.locator("main")).toHaveAttribute("aria-busy", "false");
    await expect(page.locator("#content")).not.toBeEmpty();
    if (["overview", "delivery", "portfolio", "agents", "codebase", "wrapped"].includes(view)) await expect(page.locator("canvas").first()).toBeVisible();
    const accessibility = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    expect(accessibility.violations.map((entry) => ({ id: entry.id, nodes: entry.nodes.map((node) => node.target) }))).toEqual([]);
    if (snapshots) {
      await mkdir(snapshots, { recursive: true });
      await page.screenshot({ path: join(snapshots, `${String(index + 1).padStart(2, "0")}-${view}.jpg`), quality: 85, animations: "disabled" });
    }
    for (const width of [1024, 390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      await expect(page.getByRole("heading", { name: heading, exact: true })).toBeVisible();
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await expect.poll(() => page.locator(".chart canvas").evaluateAll((canvases) => canvases.every((canvas) => {
        const bounds = canvas.getBoundingClientRect();
        const plot = canvas.closest(".chart")!.getBoundingClientRect();
        return bounds.right <= plot.right + 1;
      }))).toBe(true);
    }
    expect(errors).toEqual([]);
  });
}

test("module drill-down keeps the repository when paths appear in multiple repositories", async ({ page }) => {
  await page.goto(`${server.url}#view=codebase`);
  await expect(page.locator("main")).toHaveAttribute("aria-busy", "false");
  const panel = page.locator("section").filter({ has: page.getByRole("heading", { name: "Frequently changed modules" }) });
  await panel.locator("summary").click();
  const target = panel.getByRole("row").filter({ hasText: "northstar/relay" }).filter({ hasText: "src/api" });
  const requested = page.waitForRequest((request) => new URL(request.url()).searchParams.get("module") === "src/api");
  await target.getByRole("button", { name: "src/api", exact: true }).click();
  expect(new URL((await requested).url()).searchParams.get("repository")).toBe("github:northstar/relay");
  await expect(page.getByRole("dialog").getByRole("table")).toBeVisible();
});

test("drills into evidence, saves a filter, queries metrics, and exports a report", async ({ page }) => {
  await page.goto(server.url);
  await expect(page.locator("main")).toHaveAttribute("aria-busy", "false");
  await page.locator(".metric-strip").getByRole("button", { name: /Merged pull requests/ }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(page.getByRole("dialog").getByRole("table")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toBeHidden();
  await page.getByLabel("Project", { exact: true }).selectOption("northstar");
  await expect(page).toHaveURL(/project=northstar/);
  await page.getByRole("button", { name: "Saved views" }).click();
  await page.getByLabel("View name").fill("Northstar only");
  await page.getByRole("button", { name: "Save current view" }).click();
  await expect(page.getByRole("button", { name: "Northstar only" })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("link", { name: "Reports", exact: true }).click();
  await expect(page.locator("main")).toHaveAttribute("aria-busy", "false");
  await page.getByLabel("Question").fill("How many PRs merged?");
  await page.getByRole("button", { name: "Find metric" }).click();
  await expect(page.getByRole("button", { name: "Inspect evidence" })).toBeVisible();
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download Markdown" }).click();
  expect((await download).suggestedFilename()).toBe("overview-weekly.md");
  await page.getByRole("button", { name: "Switch color theme" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  if (snapshots) {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("link", { name: "Overview", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Engineering overview", exact: true })).toBeVisible();
    await expect(page.locator("main")).toHaveAttribute("aria-busy", "false");
    const accessibility = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    expect(accessibility.violations.map((entry) => entry.id)).toEqual([]);
    await page.screenshot({ path: join(snapshots, "09-mobile-light.jpg"), quality: 85, animations: "disabled" });
  }
});

test("an empty hosted workspace offers both approvals without a machine token", async ({ page }) => {
  await page.route("**/api/intelligence**", route => route.fulfill({ status: 404, json: { error: "No activity" } }));
  await page.route("**/api/connections**", route => route.fulfill({ json: { configured: true } }));
  await page.goto(server.url);
  await expect(page.getByRole("button", { name: "Approve GitHub" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Approve Linear" })).toBeVisible();
  await expect(page.getByText(/refresh daily/)).toBeVisible();
});

test("weekly recap opens a seven-day engineering report", async ({ page }) => {
  await page.goto(server.url);
  await page.getByRole("button", { name: "Weekly recap" }).click();
  await expect(page).toHaveURL(/days=7(?:&|$)/);
  await expect(page.locator("#report-type")).toHaveValue("weekly");
  await expect(page.getByRole("button", { name: "Copy Markdown" })).toBeVisible();
});
