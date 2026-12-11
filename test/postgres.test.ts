import { strict as assert } from "node:assert";
import { after, before, beforeEach, describe, it } from "node:test";
import type { LedgerFacts } from "../src/domain/facts.ts";
import { currentTimeZone, localDayKey, MS_PER_DAY } from "../src/domain/time.ts";
import { createSessionCookie } from "../src/hosted/auth.ts";
import { handleDeleteAccount, handleIntelligence, handleSummary } from "../src/hosted/routes.ts";
import type { HostedUser } from "../src/hosted/store.ts";
import { summarizeWithTrend, type ActivitySummary } from "../src/metrics/summary.ts";
import { createWindow, historyRange } from "../src/metrics/window.ts";
import { buildLedgerPublication, redactFacts, type LedgerPublication } from "../src/publish/publish.ts";
import { storeEvidence } from "../src/store/intelligence.ts";
import { collectFacts } from "../src/store/facts.ts";
import { LEDGER_CONFIG, NOW, SECRETS, seedLedgerDatabase } from "./helpers/ledgerFixture.ts";
import { cookieHeader } from "./helpers/hostedStore.ts";
import { postgresStore } from "./helpers/postgres.ts";

const url = process.env["OVERVIEW_TEST_DATABASE_URL"];
const secret = "postgres-test-session-secret-at-least-32-characters";

describe("production SQL on PostgreSQL", { skip: url === undefined, timeout: 120_000 }, () => {
  const database = postgresStore(url ?? "", `overview_test_${crypto.randomUUID().replaceAll("-", "")}`);
  const store = database.store;
  let ada: HostedUser;
  let grace: HostedUser;
  let publication: LedgerPublication;
  const dashboards = new Map<string, ActivitySummary>();

  before(async () => {
    await database.create();
    await store.upsertUser(1, "ada");
    const seeded = seedLedgerDatabase();
    try {
      publication = buildLedgerPublication(seeded.db, LEDGER_CONFIG, NOW);
      const zone = currentTimeZone();
      const history = localDayKey(publication.coverage.fromMs, zone);
      for (const days of [7, 30, 90]) {
        const window = createWindow(days, NOW, zone);
        const facts = collectFacts(seeded.db, historyRange(window, NOW, publication.coverage.fromMs), LEDGER_CONFIG.identity, zone);
        dashboards.set(String(days), summarizeWithTrend(redactFacts(facts, LEDGER_CONFIG), window, history));
      }
    }
    finally { seeded.db.close(); }
  });
  after(async () => { await database.drop(); });
  beforeEach(async () => {
    // Cascades exercise the real foreign keys and keep each test independent.
    await database.execute("DELETE FROM overview_user");
    ada = await store.upsertUser(1, "ada");
    grace = await store.upsertUser(2, "grace");
  });

  it("round-trips accounts and tokens without crossing account boundaries", async () => {
    assert.equal((await store.upsertUser(1, "ada-renamed")).id, ada.id);
    assert.equal((await store.findUser(ada.id))?.githubLogin, "ada-renamed");
    assert.equal(await store.findUser("missing"), null);
    const token = await store.createToken(ada.id, "Laptop, 'quoted'\n\\backslash", "hash-ada", "ovp_ada");
    assert.equal(token.lastUsedAt, null);
    assert.deepEqual(await store.listTokens(grace.id), []);
    assert.equal(await store.deleteToken(grace.id, token.id), false);
    assert.equal(await store.findCollectorByTokenHash("missing"), null);
    assert.equal((await store.findCollectorByTokenHash("hash-ada"))?.collectorId, token.id);
    const [used] = await store.listTokens(ada.id);
    assert.equal(used?.name, token.name);
    assert.ok(used?.lastUsedAt);
    assert.equal(await store.deleteToken(ada.id, token.id), true);
    assert.equal(await store.findCollectorByTokenHash("hash-ada"), null);
  });

  it("requires both hosted grants at publication time and preserves history on disconnect", async () => {
    await database.execute(`INSERT INTO overview_connections (user_id,github,linear,running_until)
      VALUES ('${ada.id}', 'test-github', 'test-linear', now()+interval '6 minutes')`);
    await store.putLedger(ada.id, "hosted", publication);
    await database.execute(`UPDATE overview_connections SET linear=null WHERE user_id='${ada.id}'`);
    await assert.rejects(store.putLedger(ada.id, "hosted", publication), /division by zero/);
    await assert.rejects(store.putLedger(grace.id, "hosted", publication), /division by zero/);
    assert.ok(await store.getLedgerHead(ada.id));
    assert.equal(await store.getLedgerHead(grace.id), null);
  });

  it("reconciles all 7/30/90-day SQL-backed responses with the local oracle", async () => {
    await store.putLedger(ada.id, "laptop", publication);
    const cookie = cookieHeader(await createSessionCookie(ada.id, secret, NOW));
    for (const days of ["7", "30", "90"] as const) {
      const response = await handleSummary(new Request(`https://overview.example/api/summary?days=${days}`, {
        headers: { cookie },
      }), { store, sessionSecret: secret, now: NOW });
      assert.equal(response.status, 200);
      const summary = await response.json() as ActivitySummary;
      const { generatedAt: _generatedAt, publishedAt: _publishedAt, account: _account, source: _source,
        shipped: _shipped, trend: _trend, ...actual } = summary;
      const { generatedAt: _expectedAt, publishedAt: _expectedPublished, account: _expectedAccount, source: _expectedSource, ...expected } = publication.snapshots[days];
      assert.deepEqual(actual, expected, `${days}-day SQL summary differs`);
      const dashboard = dashboards.get(days);
      assert.ok(dashboard);
      assert.deepEqual(summary.shipped, dashboard.shipped, `${days}-day SQL timeline differs`);
      assert.deepEqual(summary.trend, dashboard.trend, `${days}-day SQL trend differs`);
      for (const value of SECRETS) assert.equal(JSON.stringify(summary).includes(value), false);
    }
    assert.equal(await store.getLedgerHead(grace.id), null);
    assert.equal(await store.getSnapshot(grace.id), null);
    assert.ok(Object.values(await records(grace.id)).every((value) => value.length === 0));
  });

  it("reconciles private extension evidence and deletes it with the owning collector or account", async () => {
    const token = await store.createToken(ada.id, "Workspace", "extension-test", "ovp_");
    const seeded = seedLedgerDatabase();
    let extended: LedgerPublication;
    try {
      storeEvidence(seeded.db, [{
        source: "codex", kind: "session", id: "s1", repository: null, at: NOW - 3_600_000,
        label: "private", url: null, numbers: { finishedAt: NOW - 300 }, text: { harness: "codex" },
      }, {
        source: "codex", kind: "turn", id: "t1", repository: null, at: NOW - 5_000,
        label: "private", url: null, numbers: { input: 199, estimatedUsd: 0.012 }, text: { session: "s1", model: "gpt-5" },
      }]);
      extended = buildLedgerPublication(seeded.db, { ...LEDGER_CONFIG, intelligence: { publish: ["agents"] } }, NOW);
    } finally { seeded.db.close(); }
    await store.putLedger(ada.id, token.id, extended, true);
    assert.equal((await store.readIntelligence!(ada.id, extended.coverage)).events.length, 2);
    assert.equal((await store.readIntelligence!(grace.id, extended.coverage)).events.length, 0);
    const cookie = cookieHeader(await createSessionCookie(ada.id, secret, NOW));
    const address = "https://overview.example";
    const response = await handleIntelligence(new Request(`${address}/api/intelligence?metric=input`, {
      headers: { cookie },
    }), { store, sessionSecret: secret, now: NOW });
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.values.input.value, 199);
    assert.equal(data.values.actualUsd.value, null);
    assert.ok(!JSON.stringify(data).includes("private"));
    await store.deleteToken(ada.id, token.id);
    assert.equal((await store.readIntelligence!(ada.id, extended.coverage)).events.length, 0);
    await assert.rejects(store.putLedger(ada.id, token.id, extended, true), /division by zero/);
    const fresh = await store.createToken(ada.id, "Workspace", "delete-extension", "ovp_");
    await store.putLedger(ada.id, fresh.id, extended, true);
    const deps = { store, sessionSecret: secret, now: NOW };
    const deleteRequest = (origin: string) => new Request(`${address}/api/account`, {
      method: "DELETE", headers: { origin, cookie, "x-overview-confirm": "delete-account" },
    });
    assert.equal((await handleDeleteAccount(deleteRequest("https://elsewhere.example"), deps)).status, 403);
    assert.equal((await handleDeleteAccount(deleteRequest(address), deps)).status, 204);
    assert.equal(await store.findUser(ada.id), null);
    assert.equal((await store.readIntelligence!(ada.id, extended.coverage)).events.length, 0);
    assert.equal((await store.findUser(grace.id))?.id, grace.id);
  });

  it("finds a T3 turn's older native session from another collector of the same account", async () => {
    const native = changed({ ...publication.facts, intelligence: { coverage: [], projects: [], events: [{
      source: "codex", kind: "session", id: "opaque-native", repository: null, at: NOW - 100 * MS_PER_DAY,
      label: "session", url: null, text: { harness: "codex" }, numbers: { finishedAt: NOW - 99 * MS_PER_DAY },
    }] } });
    const fallback = changed({ ...publication.facts, intelligence: { coverage: [], projects: [], events: [{
      source: "t3", kind: "turn", id: "opaque-fallback", repository: null, at: NOW - 1000,
      label: "turn", url: null, text: { session: "opaque-wrapper", nativeSession: "opaque-native" }, numbers: { input: 35 },
    }] } });
    await store.putLedger(ada.id, "native", native);
    await store.putLedger(ada.id, "wrapper", fallback);
    await store.putLedger(grace.id, "wrapper", fallback);
    const range = { ...publication.coverage, fromMs: NOW - 7 * MS_PER_DAY };
    assert.deepEqual((await store.readIntelligence!(ada.id, range)).events.map((event) => event.id).sort(), ["opaque-fallback", "opaque-native"]);
    assert.deepEqual((await store.readIntelligence!(grace.id, range)).events.map((event) => event.id), ["opaque-fallback"]);

    const adaCookie = cookieHeader(await createSessionCookie(ada.id, secret, NOW));
    const headOnly = await handleIntelligence(new Request("https://overview.example/api/intelligence?metric=input", {
      headers: { cookie: adaCookie },
    }), { store, sessionSecret: secret, now: NOW });
    assert.equal(headOnly.status, 200);
    assert.equal((await headOnly.json()).evidence.rows[0]?.source, "t3");

    await store.putLedger(ada.id, "native-turns", changed({ ...publication.facts, intelligence: { coverage: [], projects: [], events: [{
      source: "codex", kind: "turn", id: "opaque-native-turn", repository: null, at: NOW - 1000,
      label: "turn", url: null, text: { session: "opaque-native" }, numbers: { input: 35 },
    }] } }));
    for (const [user, source] of [[ada, "codex"], [grace, "t3"]] as const) {
      const cookie = cookieHeader(await createSessionCookie(user.id, secret, NOW));
      const response = await handleIntelligence(new Request("https://overview.example/api/intelligence?metric=input", {
        headers: { cookie },
      }), { store, sessionSecret: secret, now: NOW });
      assert.equal(response.status, 200);
      const evidence = (await response.json()).evidence;
      assert.equal(evidence.total, 1);
      assert.equal(evidence.rows[0]?.source, source);
    }
  });

  it("keeps publication timestamps steady on repeated ledger and snapshot writes", async () => {
    const first = await store.putLedger(ada.id, "laptop", publication);
    assert.equal(first.alreadyCurrent, false);
    assert.deepEqual(await store.putLedger(ada.id, "laptop", publication), { ...first, alreadyCurrent: true });
    const snapshot = { schemaVersion: 1 as const, publicationId: "snapshot-one", snapshots: publication.snapshots };
    const saved = await store.putSnapshot(grace.id, snapshot);
    assert.deepEqual(await store.putSnapshot(grace.id, snapshot), { ...saved, alreadyCurrent: true });
    assert.deepEqual((await store.getSnapshot(grace.id))?.snapshots, publication.snapshots);
  });

  it("corrects records inside coverage and retains older history", async () => {
    const [commit] = publication.facts.commits;
    assert.ok(commit);
    const old = { ...commit, sha: "old-history", authoredAtMs: publication.coverage.fromMs - 1 };
    await store.putLedger(ada.id, "laptop", changed({ ...publication.facts, commits: [...publication.facts.commits, old] }));
    await store.putLedger(ada.id, "laptop", changed({
      ...publication.facts, repositoryDays: [], commits: [], pullRequests: [], reviews: [], linearIssues: [],
      pullRequestLinks: [], commitLinks: [],
    }));
    const remaining = await records(ada.id);
    assert.deepEqual(remaining.commits.map((entry) => entry.sha), ["old-history"]);
    for (const key of ["repositoryDays", "pullRequests", "reviews", "linearIssues", "pullRequestLinks", "commitLinks"] as const) {
      assert.deepEqual(remaining[key], [], `${key} was not reconciled`);
    }
  });

  it("preserves another collector's facts when a shared repository is dropped", async () => {
    await store.putLedger(ada.id, "desktop", publication);
    const [first] = publication.facts.commits;
    assert.ok(first);
    // Laptop claims one of desktop's records, then drops all its repositories.
    await store.putLedger(ada.id, "laptop", changed({ ...publication.facts, commits: [first] }));
    const empty = changed({ ...publication.facts, repositories: [], repositoryDays: [], commits: [],
      pullRequests: [], reviews: [], linearIssues: [], pullRequestLinks: [], commitLinks: [] });
    await store.putLedger(ada.id, "laptop", empty);
    const remaining = await records(ada.id);
    assert.equal(remaining.commits.length, publication.facts.commits.length - 1);
    assert.ok(remaining.repositories.some((entry) => entry.key === first.repositoryKey));
    assert.equal(remaining.commits.some((entry) => entry.sha === first.sha), false);
    // An unchanged desktop publication must still reclaim and restore its record.
    assert.equal((await store.putLedger(ada.id, "desktop", publication)).alreadyCurrent, true);
    assert.equal((await records(ada.id)).commits.length, publication.facts.commits.length);
  });

  it("revokes collector diagnostics and credentials while retaining published history", async () => {
    const token = await store.createToken(ada.id, "laptop", "hash", "ovp_test");
    await store.putLedger(ada.id, token.id, publication);
    assert.equal(await store.deleteToken(ada.id, token.id), true);
    assert.equal(await store.getLedgerHead(ada.id), null);
    assert.equal(await store.findCollectorByTokenHash("hash"), null);
    assert.equal((await records(ada.id)).commits.length, publication.facts.commits.length);
  });

  it("rolls back the entire publication when a late SQL statement fails", async () => {
    await store.putLedger(ada.id, "laptop", publication);
    const before = await records(ada.id);
    const head = await store.getLedgerHead(ada.id);
    const snapshot = await store.getSnapshot(ada.id);
    const [link] = publication.facts.commitLinks;
    assert.ok(link);
    // A duplicate key in the last fact table fails after preceding upserts/deletes.
    const invalid = changed({ ...publication.facts, commits: [], commitLinks: [link, link] });
    await assert.rejects(store.putLedger(ada.id, "laptop", invalid), /cannot affect row a second time/);
    assert.deepEqual(await records(ada.id), before);
    assert.deepEqual(await store.getLedgerHead(ada.id), head);
    assert.deepEqual(await store.getSnapshot(ada.id), snapshot);
  });

  function changed(facts: LedgerFacts): LedgerPublication {
    return { ...publication, facts, publicationId: crypto.randomUUID() };
  }
  function records(userId: string) {
    return store.readLedgerRecords(userId, {
      fromMs: 0, toMs: NOW, fromDay: "1970-01-01", toDay: publication.coverage.toDay,
    });
  }
});
