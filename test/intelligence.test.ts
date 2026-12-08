import { strict as assert } from "node:assert";
import { chmod, mkdtemp, mkdir, realpath, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { defaultConfig } from "../src/config/config.ts";
import type { LedgerFacts } from "../src/domain/facts.ts";
import { MS_PER_DAY } from "../src/domain/time.ts";
import { analyticsQuery, buildAnalytics } from "../src/intelligence/analytics.ts";
import { isEvidence, type Evidence } from "../src/intelligence/evidence.ts";
import { askLocalModel } from "../src/intelligence/interpret.ts";
import { opaque, publishExtension } from "../src/intelligence/redaction.ts";
import { renderReport, evidenceCsv } from "../src/intelligence/reports.ts";
import { resolveExecutable, runOrThrow } from "../src/ingest/exec.ts";
import { collectAgents, geminiRecord } from "../src/ingest/intelligence/agents.ts";
import { collectCodebase } from "../src/ingest/intelligence/codebase.ts";
import { collectLinearHistory } from "../src/ingest/intelligence/linear.ts";
import { collectDependencies } from "../src/ingest/intelligence/dependencies.ts";
import { collectDelivery } from "../src/ingest/intelligence/delivery.ts";
import { importEvidence, importLcov } from "../src/ingest/intelligence/import.ts";
import { buildLedgerPublication, buildPublication, decodePublicationBody, isLedgerPublication, publishToHost, MAX_PUBLICATION_BYTES } from "../src/publish/publish.ts";
import { MIGRATIONS } from "../src/store/schema.ts";
import { openDatabase } from "../src/store/db.ts";
import { readExtension, storeEvidence } from "../src/store/intelligence.ts";
import { commit, IDENTITY, linearIssue, REPOSITORY, seedDatabase, writeAll } from "./helpers/seed.ts";

const now = Date.parse("2026-09-30T19:00:00Z");
const base = Date.parse("2026-09-29T00:00:00Z");
const hour = 3_600_000;
const repo = "github:acme/service";
const core = { repository: repo, source: "import" as const, label: "", url: null, text: {}, numbers: {} };
const event = <K extends Evidence["kind"]>(value: Partial<Evidence<K>> & { kind: K; id: string }): Evidence<K> =>
  ({ ...core, at: base, ...value }) as Evidence<K>;

function build(events: readonly Evidence[], params = new URLSearchParams("days=7"), hosted = false) {
  const ledger: LedgerFacts = {
    collector: { timeZone: "UTC", identity: { githubLogin: "dev", gitEmails: [], gitEmailsConfigured: true },
      linearSyncStatus: "unknown", sync: { lastRunAt: null, status: null, since: null, warnings: [] } },
    commits: [], reviews: [], repositoryDays: [], linearIssues: [], pullRequestLinks: [], commitLinks: [],
    repositories: [{ key: repo, slug: "acme/service", localPath: null, defaultRef: null, headSha: null, headCommittedAt: null, lastSyncedAt: null }],
    pullRequests: [1, 2, 3, 4].map((number) => ({
      repositoryKey: repo, authorLogin: "dev", number, title: `Feature ${number}`, state: "MERGED", authoredByViewer: true,
      createdAtMs: base - hour * number, mergedAtMs: base, updatedAtMs: base,
      additions: 7, deletions: 3, changedFiles: 1, mergeCommitSha: null, sourceUrl: null, recordedAt: new Date(now).toISOString(),
    })),
    intelligence: { events, coverage: [], projects: [] },
  };
  return buildAnalytics(ledger, analyticsQuery(params, now, "UTC")!, params, hosted);
}

test("reconciles DORA cohorts without treating unknown outcomes as successful", () => {
  const deployment = (id: string, text: Evidence<"deployment">["text"], at = base, label = "Deployment") =>
    event({ kind: "deployment", id, at, text: { environment: "production", ...text }, numbers: { committedAt: base - hour }, label });
  const data = build([
    deployment("d1", { sha: "a", outcome: "intervention" }, base, "planned"),
    deployment("d2", { sha: "b", outcome: "success" }, base + hour, "remediation"),
    deployment("d3", { sha: "b" }, base + hour * 2),
    deployment("pre", { outcome: "failed-before-release" }),
    deployment("staging", { environment: "staging", outcome: "success" }),
    event({ kind: "incident", id: "i1", at: base + hour, text: { deployment: "d1" }, numbers: { resolvedAt: base + hour * 3 } }),
    event({ kind: "remediation", id: "r1", text: { deployment: "d2", incident: "i1" } }),
  ], new URLSearchParams("days=7&metric=changeLead"));
  assert.equal(data.values.deploymentFrequency?.value, 3 / 7);
  assert.equal(data.values.changeLead?.value, 1.5);
  assert.equal(data.values.changeFail?.value, 50);
  assert.equal(data.values.recovery?.value, 2);
  assert.equal(data.values.rework?.value, 50);
  assert.equal(data.evidence.total, 2);
  assert.equal(data.values.mergeTime?.p90, 3.7);
  assert.equal(data.values.testCoverage?.value, null);
});

test("uses paired comparisons and explicit delivery links for agent metrics", () => {
  const data = build([
    event({ kind: "session", id: "s", numbers: { finishedAt: base + 200 }, text: { harness: "opencode", model: "model" } }),
    event({ kind: "session", id: "s2", at: base + 10, numbers: { finishedAt: base + 100 }, text: { harness: "opencode" } }),
    event({ kind: "turn", id: "t1", text: { session: "s", model: "model" }, numbers: { estimatedUsd: 0.02, duration: 500, input: 200 } }),
    event({ kind: "turn", id: "t2", text: { session: "s", model: "model" }, numbers: { duration: 1000 } }),
    event({ kind: "turn", id: "t3", text: { session: "s", model: "model" }, numbers: { estimatedUsd: 0.01 } }),
    event({ kind: "tool", id: "tool", text: { session: "s", outcome: "failed" } }),
    event({ kind: "attribution", id: "a", text: { session: "s", target: repo + "#1", outcome: "verified" } }),
    event({ kind: "attribution", id: "b", text: { session: "s", target: repo + "#2", outcome: "inferred" } }),
  ]);
  assert.equal(data.models[0]?.pairedSamples, 1);
  assert.equal(data.models[0]?.pairedCost, 0.02);
  assert.equal(data.models[0]?.pairedSeconds, 0.5);
  assert.equal(data.values.actualUsd?.value, null);
  assert.equal(data.values.estimatedUsd?.value, 0.03);
  assert.equal(data.values.peakConcurrency?.value, 2);
  assert.equal(data.values.costOutcome?.value, null);
  assert.equal(data.values.outcomes?.value, 1);
  assert.equal(data.values.toolFailure?.value, 100);
  assert.match(renderReport(data, "agents"), /API-equivalent cost.*metric=estimatedUsd/);
});

test("matches date ranges by civil day across DST and rejects invalid ranges", () => {
  const stamp = Date.parse("2026-03-08T18:00:00Z");
  const query = analyticsQuery(new URLSearchParams("days=7"), stamp, "America/New_York")!;
  assert.equal(query.window.days, 7);
  assert.equal(query.previous.days, 7);
  assert.equal(query.previous.endDayKey, "2026-03-01");
  assert.equal(analyticsQuery(new URLSearchParams("from=2026-02-30&to=2026-03-05"), stamp, "UTC"), null);
});

test("uses all days in a supported range and exposes consistently paginated evidence at volume", () => {
  const events = Array.from({ length: 60_000 }, (_, index) => event({
    kind: "turn", id: String(index), at: base + index,
    text: { model: "model" }, numbers: { input: 1, output: 2 },
  }));
  const data = build(events, new URLSearchParams("days=365&metric=input&page=10"));
  assert.equal(data.values.input?.value, 60_000);
  assert.equal(data.evidence.total, 60_000);
  assert.equal(data.evidence.rows.length, 40);
  assert.equal(data.evidence.rows[0]?.id, "59599");
});

test("validates quarantine boundaries and leaves the ledger intact on malformed import", async () => {
  const dir = await mkdtemp(join(tmpdir(), "overview-import-"));
  const db = openDatabase(":memory:");
  try {
    const path = join(dir, "events.jsonl");
    const fixture = event({ kind: "test", id: "smoke", numbers: { passed: 30, failed: 2 } });
    await writeFile(path, `${JSON.stringify(fixture)}\nnot-json\n`);
    await assert.rejects(importEvidence(db, path), /line 2/);
    assert.equal(readExtension(db, 0, now).events.length, 0);
    await writeFile(path, JSON.stringify(fixture) + "\n");
    assert.equal(await importEvidence(db, path), 1);
    assert.equal(await importEvidence(db, path), 1);
    assert.equal(readExtension(db, 0, now).events.length, 1);
    assert.equal(isEvidence({ ...fixture, numbers: { command: 123 } }), false);
    assert.equal(isEvidence(event({ kind: "quota", id: "quota", numbers: { resetAt: 1e99 } })), false);
    assert.match(evidenceCsv([{ id: "=2+2", at: base, repository: null, label: "\r=3+3", source: "import", value: 1, url: null }]), /"'=2\+2"/);
  } finally { db.close(); await rm(dir, { recursive: true, force: true }); }
});

test("publishes only opted-in extension fields and aliases detected repositories in snapshots and facts", () => {
  const seeded = seedDatabase();
  try {
    const r = seeded.db.prepare("SELECT key, local_path, slug FROM repository").get()!;
    const repository = String(r.key);
    const path = String(r.local_path);
    const slug = String(r.slug);
    writeAll(seeded, { commits: [commit({ sha: "sha-private", subject: "do not send commit", authoredAt: new Date(base - hour).toISOString(),
      committedAt: new Date(base - hour).toISOString(), syncRunId: seeded.syncRunId })] });
    const config = { ...defaultConfig(), identity: IDENTITY, repositories: [{ path, alias: "safe-alias" }],
      intelligence: { publish: ["agents", "delivery"] as const } };
    storeEvidence(seeded.db, [
      event({ kind: "session", id: "private-native-id", repository, label: "raw prompt", text: { model: "/home/private-model", machine: "private-host", harness: "codex" } }),
      event({ kind: "turn", id: "private-turn", repository, text: { session: "private-native-id", provider: "secret-provider" }, numbers: { input: 100 } }),
      event({ kind: "deployment", id: "deploy", repository, text: { environment: "production", sha: "sha-private" } }),
      event({ kind: "session", id: "foreign", repository: "/absolute/private/path" }),
    ]);
    const publication = buildLedgerPublication(seeded.db, config, now);
    const serialized = JSON.stringify(publication);
    assert.equal(isLedgerPublication(JSON.parse(serialized)), true);
    for (const secret of [slug, path, "do not send commit", "raw prompt", "private-native-id", "private-turn", "/home/private-model",
      "private-host", "secret-provider", "/absolute/private/path"]) assert.ok(!serialized.includes(secret), secret);
    assert.ok(serialized.includes("safe-alias"));
    assert.ok(!JSON.stringify(buildPublication(seeded.db, config, now)).includes(slug));
    assert.equal(publication.facts.intelligence?.events.find((entry) => entry.kind === "deployment")?.numbers.committedAt,
      base - hour);
    const off = buildLedgerPublication(seeded.db, defaultConfig(), now);
    assert.equal(off.facts.intelligence, undefined);
    assert.equal(isLedgerPublication(off), true);
  } finally { seeded.db.close(); }
});

test("reads sanitized native records from Codex, Claude Code, OpenCode, and T3 Code", async () => {
  const dir = await mkdtemp(join(tmpdir(), "overview-harness-"));
  const db = openDatabase(":memory:");
  const ts = new Date(base).toISOString();
  try {
    const codex = join(dir, "codex");
    const claude = join(dir, "claude");
    await mkdir(codex);
    await mkdir(claude);
    const log = (entries: unknown[]) => entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
    await writeFile(join(codex, "session.jsonl"), log([
      { timestamp: ts, type: "session_meta", payload: { id: "codex-1", cwd: "/private", instructions: "SECRET" } },
      { timestamp: ts, type: "turn_context", payload: { model: "gpt-5", cwd: "/private" } },
      { timestamp: ts, type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 100, cached_input_tokens: 5, output_tokens: 25 } } } },
      { timestamp: ts, type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 100, cached_input_tokens: 5, output_tokens: 25 } } } },
    ]));
    await writeFile(join(claude, "session.jsonl"), log([{ timestamp: ts, type: "assistant", sessionId: "claude-1",
      cwd: "/private", message: { id: "m1", model: "claude-4", usage: { input_tokens: 9, output_tokens: 12, cache_read_input_tokens: 20 },
        content: [{ type: "tool_use", id: "c1", name: "Bash", input: { command: "SECRET" } }] } }]));
    const open = join(dir, "opencode.db");
    const native = new DatabaseSync(open);
    native.exec(`CREATE TABLE session(id, parent_id, directory, time_created, time_updated);
      CREATE TABLE message(id, session_id, data, time_created, time_updated);
      CREATE TABLE part(id, session_id, data, time_created, time_updated);`);
    native.prepare("INSERT INTO session VALUES (?, NULL, ?, ?, ?)").run("oc1", "/private", base, base + 200);
    native.prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?)").run("m1", "oc1", JSON.stringify({
      role: "assistant", modelID: "gemini-3", providerID: "google", cost: 0.03,
      time: { created: base, completed: base + 200 }, tokens: { input: 120, output: 30, cache: { read: 9 } },
    }), base, base + 200);
    native.close();
    const t3 = join(dir, "statev2.sqlite");
    const t3db = new DatabaseSync(t3);
    t3db.exec(`CREATE TABLE orchestration_events(sequence INTEGER PRIMARY KEY, stream_id, event_id, event_type,
      payload_json, occurred_at, metadata_json, application_event_version, aggregate_kind);`);
    const put = t3db.prepare("INSERT INTO orchestration_events VALUES (NULL, ?, ?, ?, ?, ?, ?, 2, 'thread')");
    put.run("t3-1", "te1", "thread.created", JSON.stringify({ worktreePath: "/private", title: "SECRET" }), ts, "{}");
    put.run("t3-1", "te2", "provider-turn.updated", JSON.stringify({ id: "turn-1", model: "gpt-5",
      startedAt: ts, completedAt: new Date(base + 200).toISOString(), turnTokenUsage: { inputTokens: 140, outputTokens: 21 } }), ts, '{"driver":"codex"}');
    put.run("t3-1", "te3", "provider-turn.updated", JSON.stringify({ id: "duplicate", model: "gpt-5",
      nativeThreadRef: { id: "codex-1" }, completedAt: ts, turnTokenUsage: { inputTokens: 100, outputTokens: 25 } }), ts, '{"driver":"codex"}');
    t3db.close();
    const config = { ...defaultConfig(), intelligence: { agents: { codex, claude, opencode: open, t3 }, publish: ["agents"] as const } };
    assert.deepEqual(await collectAgents(db, { ...config, intelligence: { agents: { t3 } } }), []);
    const t3Snapshot = readExtension(db, 0, now);
    assert.equal(t3Snapshot.events.filter((item) => item.kind === "turn").length, 2);
    // A collector upgraded from the old format still has the duplicate without the reference.
    db.exec(`UPDATE intelligence_event SET record = json_remove(record, '$.text.nativeSession') WHERE source = 't3' AND kind = 'turn'`);
    assert.deepEqual(await collectAgents(db, config), []);
    assert.deepEqual(await collectAgents(db, config), []);
    const records = readExtension(db, 0, now).events;
    assert.equal(records.filter((item) => item.kind === "session").length, 4);
    const turns = records.filter((item) => item.kind === "turn");
    assert.equal(turns.length, 4);
    assert.equal(turns.find((turn) => turn.source === "claude")?.numbers.input, 29);
    assert.equal(turns.find((turn) => turn.source === "opencode")?.numbers.estimatedUsd, 0.03);
    assert.deepEqual(turns.filter((turn) => turn.source === "t3").map((turn) => turn.numbers.input), [140]);
    const redact = (extension: ReturnType<typeof readExtension>) => publishExtension(extension, config,
      (key) => ({ key, redacted: false }), new Set());
    const publishedT3 = redact(t3Snapshot).events;
    const publishedNative = redact(readExtension(db, 0, now)).events.filter((item) => item.source === "codex");
    const mirror = build([...publishedT3, ...publishedNative], new URLSearchParams("days=7"), true);
    assert.equal(mirror.values.turns?.value, 2);
    assert.doesNotMatch(JSON.stringify(publishedT3), /codex-1|nativeThreadRef/);
    assert.ok(!JSON.stringify(records).includes("SECRET"));
    assert.ok(!JSON.stringify(records).includes("/private"));
  } finally { db.close(); await rm(dir, { recursive: true, force: true }); }
});

test("OpenCode replays the legacy mixed cursor and advances messages and parts independently", async () => {
  const dir = await mkdtemp(join(tmpdir(), "overview-opencode-cursors-"));
  const path = join(dir, "opencode.db");
  const db = openDatabase(":memory:");
  const provider = new DatabaseSync(path);
  try {
    provider.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE session_v2(id, parent_id, directory, time_created, time_updated);
      CREATE TABLE session_message(id, session_id, type, time_created, time_updated, data);
      CREATE TABLE session_part(message_id, ordinal, session_id, type, time_created, time_updated, data);`);
    provider.prepare("INSERT INTO session_v2 VALUES ('active', NULL, '/private', ?, ?)").run(base, base + 900);
    const message = provider.prepare("INSERT INTO session_message VALUES (?, 'active', 'assistant', ?, ?, ?)");
    const part = provider.prepare("INSERT INTO session_part VALUES (?, 0, 'active', 'tool', ?, ?, ?)");
    const tool = JSON.stringify({ tool: "read", state: { status: "completed" } });
    message.run("legacy-missed-message", base + 100, base + 100, '{"tokens":{"input":100}}');
    part.run("older-part", base + 900, base + 900, tool);
    const key = opaque(provider.location() ?? path);
    db.prepare("INSERT INTO intelligence_cursor VALUES ('opencode', ?, ?, '', '{}')").run(key, base + 900);
    const config = { ...defaultConfig(), intelligence: { agents: { opencode: path } } };
    assert.deepEqual(await collectAgents(db, config), []);
    const position = db.prepare("SELECT position FROM intelligence_cursor WHERE source='opencode' AND file=?");
    assert.equal(position.get(`${key}:messages`)?.position, base + 100);
    assert.equal(position.get(`${key}:parts`)?.position, base + 900);

    message.run("late-message", base + 400, base + 400, '{"tokens":{"input":33}}');
    part.run("newer-part", base + 1000, base + 1000, tool);
    assert.deepEqual(await collectAgents(db, config), []);
    assert.deepEqual(await collectAgents(db, config), []);
    const records = readExtension(db, base, now).events;
    assert.deepEqual(records.filter((item) => item.kind === "turn").sort((a, b) => a.at - b.at).map((item) => item.numbers.input), [100, 33]);
    assert.equal(records.filter((item) => item.kind === "tool").length, 2);
    assert.equal(position.get(`${key}:messages`)?.position, base + 400);
    assert.equal(position.get(`${key}:parts`)?.position, base + 1000);
  } finally { provider.close(); db.close(); await rm(dir, { recursive: true, force: true }); }
});

test("GitHub REST delivery adapter keeps a CI rerun but requires confirmed production success", async () => {
  const db = openDatabase(":memory:");
  try {
    const date = new Date(base).toISOString();
    const fake = async (url: string): Promise<unknown[]> => {
      if (url.includes("/jobs?")) return [{ started_at: date, completed_at: new Date(base + hour).toISOString(), conclusion: "success" }];
      if (url.includes("attempts/1")) return [{ id: 9, created_at: date, run_started_at: date, run_attempt: 1, status: "completed", conclusion: "failure" }];
      if (url.includes("actions/runs")) return [{ id: 9, created_at: date, run_started_at: date, run_attempt: 2, status: "completed", conclusion: "success" }];
      if (url.endsWith("statuses?per_page=100")) return [{ state: "success", created_at: date }];
      if (url.includes("/deployments?")) return [{ id: 2, production_environment: false, created_at: date }, { id: 3, production_environment: true, created_at: date }];
      if (url.includes("/releases?")) return [{ id: 17, published_at: date, name: "v1" }];
      return [];
    };
    assert.deepEqual(await collectDelivery(db, repo, "acme/service", [], "dev", base, fake), []);
    const events = readExtension(db, 0, now).events;
    assert.equal(events.filter((entry) => entry.kind === "ci").length, 2);
    assert.equal(build(events).values.ciDuration?.value, 1);
    assert.equal(events.filter((entry) => entry.kind === "deployment").length, 1);
    assert.equal(events.filter((entry) => entry.kind === "release").length, 1);
  } finally { db.close(); }
});

test("delivery collection reaches older runs and deployments whose attempts or first success fall inside the window", async () => {
  const db = openDatabase(":memory:");
  const iso = (at: number) => new Date(at).toISOString();
  const older = iso(base - 32 * MS_PER_DAY);
  const recent = iso(base + hour);
  const later = iso(base + 2 * hour);
  const requests: string[] = [];
  let pendingStatusAvailable = false;
  const read = async (endpoint: string): Promise<unknown[]> => {
    requests.push(endpoint);
    if (endpoint.includes("/jobs?")) return [{ started_at: recent, completed_at: later, conclusion: "success" }];
    if (endpoint.endsWith("/actions/runs/90/attempts/1")) {
      return [{ run_started_at: older, run_attempt: 1, status: "completed", conclusion: "failure" }];
    }
    if (endpoint.endsWith("/actions/runs/90/attempts/2")) {
      return [{ run_started_at: recent, run_attempt: 2, status: "completed", conclusion: "failure" }];
    }
    if (endpoint.includes("/actions/runs?")) {
      const created = new URL(`https://api.github.com/${endpoint}`).searchParams.get("created");
      assert.ok(created);
      const from = Date.parse(created.split("..")[0]!);
      const rows = [{ id: 91, created_at: iso(base), run_started_at: recent, run_attempt: 1, status: "completed", conclusion: "success" }];
      return from <= Date.parse(older)
        ? [...rows, { id: 90, created_at: older, updated_at: later, run_started_at: later, run_attempt: 3, status: "completed", conclusion: "success" }]
        : rows;
    }
    if (endpoint.includes("/deployments?")) return [51, 52, 53].map((id) => ({ id, production_environment: true, created_at: older }));
    if (endpoint.includes("/deployments/51/statuses")) return [{ state: "success", created_at: recent }];
    if (endpoint.includes("/deployments/52/statuses")) return [recent, older].map((created_at) => ({ state: "success", created_at }));
    if (endpoint.includes("/deployments/53/statuses")) {
      if (!pendingStatusAvailable) throw new Error("Status request failed");
      return [{ state: "success", created_at: recent }];
    }
    return [];
  };
  try {
    storeEvidence(db, [event({ kind: "ci", source: "github", id: "acme/service:run:90:2", at: Date.parse(older),
      text: { conclusion: "failure" }, numbers: { attempt: 2, executionStartedAt: base + hour, finishedAt: base + hour * 2 } })]);
    assert.match((await collectDelivery(db, repo, "acme/service", [], "dev", base, read)).join(" "), /status histories could not be read/);
    const events = readExtension(db, base, now).events;
    assert.deepEqual(events.filter((entry) => entry.kind === "ci").map((entry) => [entry.id, entry.at]).sort(), [
      ["acme/service:run:90:2", base + hour], ["acme/service:run:90:3", base + 2 * hour], ["acme/service:run:91:1", base],
    ]);
    assert.equal(build(events).values.ciQueue?.value, 1);
    assert.deepEqual(events.filter((entry) => entry.kind === "deployment").map((entry) => [entry.id, entry.at]), [["acme/service:deployment:51", base + hour]]);
    assert.ok(!requests.some((url) => url.includes("/actions/runs/90/attempts/1")));

    requests.length = 0;
    pendingStatusAvailable = true;
    await collectDelivery(db, repo, "acme/service", [], "dev", base, read);
    assert.ok(!requests.some((url) => url.includes("/deployments/51/statuses") || url.includes("/deployments/52/statuses")));
    assert.ok(requests.some((url) => url.includes("/deployments/53/statuses")));
    await collectDelivery(db, repo, "acme/service", [], "dev", Date.parse(older), read);
    const extended = readExtension(db, 0, now).events;
    assert.equal(extended.find((entry) => entry.id === "acme/service:deployment:52")?.at, Date.parse(older));
    assert.equal(extended.find((entry) => entry.id === "acme/service:deployment:53")?.at, base + hour);
  } finally { db.close(); }
});

test("local model request receives aggregate definitions without evidence rows", async () => {
  const data = build([]);
  const answer = await askLocalModel("local-model", "How many merges?", data, async (url, init) => {
    if (url === "http://127.0.0.1:11434/api/show") return Response.json({ capabilities: ["completion"] });
    assert.equal(url, "http://127.0.0.1:11434/api/chat");
    assert.doesNotMatch(String(init?.body), /Feature 1|github:acme\/service/);
    return Response.json({ message: { content: "Four PRs merged [merges]." } });
  });
  assert.match(answer, /Four PRs/);
});


test("migrates a pre-intelligence SQLite database in place and preserves prior rows", async () => {
  const dir = await mkdtemp(join(tmpdir(), "overview-migration-"));
  try {
    const path = join(dir, "ledger.db");
    const old = new DatabaseSync(path);
    old.exec("CREATE TABLE schema_migration(name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
    for (const migration of MIGRATIONS.slice(0, 2)) {
      old.exec(migration.sql);
      old.prepare("INSERT INTO schema_migration VALUES (?, ?)").run(migration.name, "2026-01-01");
    }
    old.exec("INSERT INTO repository (key, slug) VALUES ('github:acme/service', 'acme/service')");
    old.close();
    if (process.platform !== "win32") await chmod(path, 0o644);
    const db = openDatabase(path);
    try {
      assert.equal(db.prepare("SELECT slug FROM repository").get()?.slug, "acme/service");
      if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600);
      storeEvidence(db, [event({ kind: "session", id: "new" })]);
      assert.equal(readExtension(db, 0, now).events.length, 1);
      assert.equal(db.prepare("SELECT count(*) AS n FROM schema_migration").get()?.n, MIGRATIONS.length);
    } finally { db.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("collects only actual Linear reopen transitions and keeps the source cursor idempotent", async () => {
  const db = openDatabase(":memory:");
  try {
    const issue = linearIssue({ id: "stable", identifier: "APP-42", completedAt: new Date(base + 4 * hour).toISOString(), syncRunId: 1 });
    let calls = 0;
    const fixture = async () => {
      calls++;
      return Response.json({ data: { issue: { history: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [
          { id: "start", createdAt: new Date(base).toISOString(), fromState: { type: "unstarted" }, toState: { type: "started" } },
          { id: "reopened", createdAt: new Date(base + hour).toISOString(), fromState: { type: "completed" }, toState: { type: "started" } },
          { id: "different-state", createdAt: new Date(base + 3 * hour).toISOString(), fromState: { type: "started" }, toState: { type: "completed" } },
        ],
      } } } });
    };
    assert.equal(await collectLinearHistory(db, [issue], "fixture", fixture), 0);
    assert.equal(await collectLinearHistory(db, [issue], "fixture", fixture), 0);
    assert.equal(calls, 1);
    const data = build(readExtension(db, base, now).events);
    assert.equal(data.values.reopened?.value, 1);
    assert.equal(data.values.linearActiveCycle?.value, 4);
  } finally { db.close(); }
});

test("deduplicates repeated LCOV file lines and uses measured lines as the denominator", async () => {
  const dir = await mkdtemp(join(tmpdir(), "overview-lcov-"));
  const db = openDatabase(":memory:");
  try {
    const path = join(dir, "lcov.info");
    await writeFile(path, "SF:src/foo.ts\nDA:1,1\nDA:2,0\nend_of_record\nSF:src/foo.ts\nDA:1,0\nDA:2,1\nDA:3,0\nend_of_record");
    assert.equal(await importLcov(db, path, repo, base), 3);
    const data = build(readExtension(db, 0, now).events);
    assert.ok(Math.abs((data.values.testCoverage?.value ?? 0) - 200 / 3) < 1e-9);
  } finally { db.close(); await rm(dir, { recursive: true, force: true }); }
});


test("collects an SPDX dependency graph and distinguishes a verified empty advisory scan", async () => {
  const db = openDatabase(":memory:");
  try {
    const read = async (url: string) => url.includes("/sbom") ? [{ sbom: {
      packages: [
        { SPDXID: "SPDXRef-a", name: "service", versionInfo: "4.1" },
        { SPDXID: "SPDXRef-b", name: "dependency", versionInfo: "1.7" },
      ],
      relationships: [{ SPDXID: "edge", spdxElementId: "SPDXRef-a", relatedSpdxElement: "SPDXRef-b", relationshipType: "DEPENDS_ON" }],
    } }] : [];
    assert.deepEqual(await collectDependencies(db, repo, "acme/service", read), []);
    const now = Date.now();
    const intelligence = readExtension(db, now - hour, now);
    assert.equal(intelligence.events.filter((entry) => entry.kind === "dependency").length, 2);
    assert.equal(intelligence.events.find((entry) => entry.kind === "edge")?.text.target, "dependency");
    assert.equal(intelligence.events.find((entry) => entry.kind === "advisoryScan")?.numbers.count, 0);
    assert.equal(intelligence.coverage.find((entry) => entry.kind === "vulnerability")?.status, "complete");
  } finally { db.close(); }
});

test("an empty SPDX snapshot clears GitHub inventory and edges while preserving prior history and imported edges", async (context) => {
  const db = openDatabase(":memory:");
  let observedAt = base - MS_PER_DAY;
  context.mock.method(Date, "now", () => observedAt);
  const graph = {
    packages: [{ SPDXID: "a", name: "service" }, { SPDXID: "b", name: "library" }],
    relationships: [{ spdxElementId: "a", relatedSpdxElement: "b", relationshipType: "DEPENDS_ON" }],
  };
  try {
    storeEvidence(db, [event({ kind: "edge", id: "imported-edge", at: base - MS_PER_DAY * 2, text: { from: "api", target: "database" } })]);
    assert.deepEqual(await collectDependencies(db, repo, "acme/service", async (url) => url.endsWith("/sbom") ? [{ sbom: graph }] : []), []);
    observedAt += 1;
    const problem = await collectDependencies(db, repo, "acme/service", async (url) => {
      if (url.endsWith("/sbom")) throw new Error("temporarily unavailable");
      return [];
    });
    assert.equal(problem.length, 1);
    assert.equal(build(readExtension(db, base, now).events).code.edges.length, 2);

    observedAt = base;
    const renamed = { ...graph, packages: graph.packages.map(({ SPDXID, name }) => ({ SPDXID: `${SPDXID}-new`, name })),
      relationships: [{ spdxElementId: "a-new", relatedSpdxElement: "b-new", relationshipType: "DEPENDS_ON" }] };
    assert.deepEqual(await collectDependencies(db, repo, "acme/service", async (url) => url.endsWith("/sbom") ? [{ sbom: renamed }] : []), []);
    assert.equal(build(readExtension(db, base, now).events).code.dependencies.length, 2);
    observedAt += hour;
    assert.deepEqual(await collectDependencies(db, repo, "acme/service", async (url) => url.endsWith("/sbom") ? [{ sbom: graph }] : []), []);
    assert.deepEqual(await collectDependencies(db, repo, "acme/service", async (url) =>
      url.endsWith("/sbom") ? [{ sbom: { packages: [], relationships: [] } }] : []), []);
    const current = build(readExtension(db, base + hour, now).events);
    assert.deepEqual(current.code.dependencies, []);
    assert.deepEqual(current.code.edges.map((edge) => edge.id), ["imported-edge"]);
    const historical = build(readExtension(db, base - MS_PER_DAY, base - 1).events,
      new URLSearchParams("from=2026-09-28&to=2026-09-28"));
    assert.equal(historical.code.dependencies.length, 2);
    assert.ok(historical.code.edges.some((edge) => edge.text.target === "library"));
    assert.equal(build(readExtension(db, base, base + 1).events).code.dependencies.length, 2);
  } finally { db.close(); }
});

test("an empty Dependabot refresh supersedes open advisories recorded at the same time", async (context) => {
  const db = openDatabase(":memory:");
  context.mock.method(Date, "now", () => base);
  const graph = [{ sbom: { packages: [] } }];
  const alert = { number: 1, dependency: { package: { name: "private-package" } }, security_advisory: { ghsa_id: "ghsa-test" } };
  try {
    await collectDependencies(db, repo, "acme/service", async (url) => url.endsWith("/sbom") ? graph : [alert]);
    assert.equal(build(readExtension(db, base, now).events).values.vulnerabilities?.value, 1);
    await collectDependencies(db, repo, "acme/service", async (url) => url.endsWith("/sbom") ? graph : []);
    const result = readExtension(db, base, now);
    assert.equal(build(result.events).values.vulnerabilities?.value, 0);
    const config = { ...defaultConfig(), intelligence: { publish: ["codebase"] as const } };
    const publicRows = publishExtension(result, config, (key) => ({ key, redacted: false }), new Set([repo])).events;
    assert.equal(build(publicRows, new URLSearchParams("days=7"), true).values.vulnerabilities?.value, 0);
    assert.doesNotMatch(JSON.stringify(publicRows), /private-package|ghsa-test/);
  } finally { db.close(); }
});

test("module churn refreshes an entire UTC bucket when the sync starts mid-day", async (context) => {
  context.mock.method(Date, "now", () => now);
  const checkout = await mkdtemp(join(tmpdir(), "overview-module-churn-"));
  const db = openDatabase(":memory:");
  try {
    await runOrThrow("git", ["init", "-q"], { cwd: checkout });
    await mkdir(join(checkout, "src"));
    const module = join(checkout, "src", "main.ts");
    for (const [index, time] of [base + 9 * hour, base + 15 * hour].entries()) {
      const date = new Date(time).toISOString();
      await writeFile(module, index === 0 ? "const morning = 1;\n" : "const morning = 1;\nconst afternoon = 2;\n");
      await runOrThrow("git", ["add", "src/main.ts"], { cwd: checkout });
      await runOrThrow("git", ["-c", "user.name=OverView", "-c", "user.email=overview@example.test",
        "-c", "commit.gpgsign=false", "commit", "-qm", `Commit ${index + 1}`], {
        cwd: checkout, env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
      });
    }
    const headSha = (await runOrThrow("git", ["rev-parse", "HEAD"], { cwd: checkout })).trim();
    const repository = { ...REPOSITORY, key: repo, localPath: checkout, headSha };
    for (const earliest of [base, base + 12 * hour]) {
      await collectCodebase(db, { path: checkout }, repository, defaultConfig(), earliest);
      const buckets = readExtension(db, base, now).events.filter((event) => event.kind === "file" && event.numbers.changes !== undefined);
      assert.equal(buckets.length, 1);
      assert.equal(buckets[0]?.at, base);
      assert.deepEqual(buckets[0]?.numbers, { changes: 2, additions: 2, deletions: 0 });
    }
    storeEvidence(db, [event({ kind: "file", source: "codebase", id: "inventory", text: { module: "src/main.ts" }, numbers: { lines: 2 } })]);
    await collectCodebase(db, { path: checkout }, repository, { ...defaultConfig(), excludePaths: ["src/main.ts"] }, base + 12 * hour);
    const remaining = readExtension(db, base, now).events.filter((entry) => entry.kind === "file");
    assert.ok(remaining.every((entry) => entry.numbers.changes === undefined));
    assert.ok(remaining.some((entry) => entry.id === "inventory"));
  } finally { db.close(); await rm(checkout, { recursive: true, force: true }); }
});

test("projects Gemini CLI usage without retaining conversation or tool arguments", () => {
  const state = {};
  const scope = () => repo;
  geminiRecord({ sessionId: "native", projectHash: "local", startTime: new Date(base).toISOString(), directories: ["/hidden"] }, state, scope);
  const data = geminiRecord({ id: "message", timestamp: new Date(base + hour).toISOString(), type: "gemini",
    model: "gemini-3", content: "raw prompt", tokens: { input: 10, output: 12, cached: 4, thoughts: 3 },
    toolCalls: [{ id: "run", name: "shell", status: "success", args: "raw command" }],
  }, state, scope);
  assert.equal(data[0]?.kind, "turn");
  const usage = data.find((entry) => entry.kind === "turn")?.numbers;
  assert.deepEqual(usage, { input: 10, output: 12, cached: 4, reasoning: 3 });
  assert.equal(data.find((entry) => entry.kind === "tool")?.text.outcome, "success");
  assert.doesNotMatch(JSON.stringify(data), /raw prompt|raw command|\/hidden/);
});


test("compresses large publications without changing ledger content or trust boundaries", async () => {
  const seeded = seedDatabase();
  try {
    const repository = String(seeded.db.prepare("SELECT key FROM repository").get()?.key);
    const records = Array.from({ length: 14_000 }, (_, index) => event({
      kind: "turn", id: String(index), at: base + index, repository,
      text: { session: "s", model: "gpt-5", provider: "openai" }, numbers: { input: 100, output: 20, cached: 10, reasoning: 5 },
    }));
    storeEvidence(seeded.db, records);
    const publication = buildLedgerPublication(seeded.db, { ...defaultConfig(), intelligence: { publish: ["agents"] } }, now);
    assert.ok(Buffer.byteLength(JSON.stringify(publication)) > MAX_PUBLICATION_BYTES);
    let called = false;
    await publishToHost("https://overview.example/api/publish", "x".repeat(64), publication, async (_url, request) => {
      called = true;
      const body = String(request?.body);
      assert.ok(Buffer.byteLength(body) < MAX_PUBLICATION_BYTES);
      assert.equal(JSON.parse(body).encoding, "overview-gzip-base64");
      const decoded = await decodePublicationBody(body);
      assert.equal(isLedgerPublication(decoded), true);
      assert.deepEqual(decoded, publication);
      return Response.json({ publishedAt: new Date(now).toISOString(), alreadyCurrent: false });
    });
    assert.ok(called);
    await assert.rejects(decodePublicationBody('{"encoding":"overview-gzip-base64","data":"bad+"}'));
  } finally { seeded.db.close(); }
});


test("resolves collector tools outside a checkout from absolute PATH entries", async () => {
  const root = await mkdtemp(join(tmpdir(), "overview-executable-"));
  try {
    const checkout = join(root, "checkout");
    const tools = join(root, "installed");
    await mkdir(checkout);
    await mkdir(tools);
    const name = process.platform === "win32" ? "scan.exe" : "scan";
    const filename = join(tools, name);
    await writeFile(join(checkout, name), "", { mode: 0o700 });
    await writeFile(filename, "", { mode: 0o700 });
    assert.equal(resolveExecutable("scan", { PATH: [".", checkout, tools].join(delimiter) }, checkout).path, await realpath(filename));
    assert.throws(() => resolveExecutable("scan", { PATH: [".", checkout].join(delimiter) }, checkout), /absolute PATH/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("uses a validated executable with the invocation name of a PATH shim", { skip: process.platform === "win32" }, async () => {
  const root = await mkdtemp(join(tmpdir(), "overview-command-shim-"));
  const checkout = join(root, "checkout");
  const installed = join(root, "installed");
  try {
    await mkdir(checkout);
    await mkdir(installed);
    const shim = join(installed, "gh");
    await symlink(process.execPath, shim);
    const env = { PATH: installed };
    const invocationPath = join(await realpath(installed), "gh");
    assert.deepEqual(resolveExecutable("gh", env, checkout), { path: await realpath(process.execPath), invocation: invocationPath });
    const invocation = await runOrThrow("gh", ["-p", "process.argv0"], { cwd: checkout, env });
    assert.equal(invocation.trim(), invocationPath);
    const wrapper = join(installed, "wrapper");
    const scriptShim = join(installed, "github-cli");
    await writeFile(wrapper, '#!/bin/sh\nprintf "%s\\n" "$0"\n', { mode: 0o700 });
    await symlink(wrapper, scriptShim);
    assert.equal((await runOrThrow("github-cli", [], { cwd: checkout, env })).trim(), join(await realpath(installed), "github-cli"));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("merges endpoints of overlapping complete coverage and separates disjoint intervals", () => {
  const db = openDatabase(":memory:");
  try {
    const add = (from: number, through: number) => storeEvidence(db, [], [{ source: "github", kind: "ci", repository: repo,
      from, through, status: "complete" }]);
    add(10, 30);
    add(5, 25);
    assert.deepEqual(readExtension(db, 0, now).coverage.map(({ from, through }) => [from, through]), [[5, 30]]);
    add(1, 4);
    assert.deepEqual(readExtension(db, 0, now).coverage.map(({ from, through }) => [from, through]), [[1, 4]]);
  } finally { db.close(); }
});

test("rejects oversized LCOV input before loading its records", async () => {
  const dir = await mkdtemp(join(tmpdir(), "overview-lcov-limit-"));
  const db = openDatabase(":memory:");
  try {
    const path = join(dir, "lcov.info");
    await writeFile(path, "");
    await truncate(path, 64 * 1024 * 1024 + 1);
    await assert.rejects(importLcov(db, path, repo, now), /exceeds 64 MiB/);
    assert.equal(readExtension(db, 0, now).events.length, 0);
  } finally { db.close(); await rm(dir, { recursive: true, force: true }); }
});
