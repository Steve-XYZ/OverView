import { strict as assert } from "node:assert";
import { it } from "node:test";
import { collectHosted, readProvider } from "../src/hosted/collect.ts";
import { seal, unseal } from "../src/hosted/connections.ts";
import { GET as daily } from "../api/daily.ts";
import { GET as connections } from "../api/connections.ts";

const user = { id: "one", githubUserId: 42, githubLogin: "test" };
const date = "2026-03-03T10:00:00Z";
const pageInfo = { hasNextPage: false, endCursor: null };
const repository = { nameWithOwner: "Team/App" };

it("collects and links both approved providers without publishing raw titles", async () => {
  const mock: typeof fetch = async (url, init) => {
    const { query, variables } = JSON.parse(String(init?.body));
    const data = (body: unknown) => Response.json({ data: body });
    if (String(url).includes("linear.app")) {
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer linear-test");
      return data({ viewer: { assignedIssues: { pageInfo, nodes: [{
        id: "issue", identifier: "APP-7", title: "sensitive", createdAt: date, updatedAt: date,
        completedAt: date, state: { name: "Done", type: "completed" },
      }] } } });
    }
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer github-test");
    if (query.includes("contributionsCollection")) return data({ viewer: {
      id: "viewer", databaseId: 42, login: "test",
      contributionsCollection: { commitContributionsByRepository: [{ repository }] },
    } });
    if (query.includes("history(")) return data({ repository: { defaultBranchRef: { target: { history: {
      pageInfo, nodes: [{ oid: "a".repeat(40), authoredDate: date, committedDate: date, parents: { totalCount: 1 },
        messageHeadline: "APP-7 sensitive", additions: 2, deletions: 1, changedFilesIfAvailable: 1 }],
    } } } } });
    assert.doesNotMatch(variables.q, /repo:/);
    return data({ search: { issueCount: 1, pageInfo, nodes: [{
      repository, id: "pr", number: 7, createdAt: date, title: "APP-7 sensitive", author: { login: "test" },
      reviews: { nodes: [{ id: "review", state: "COMMENTED", submittedAt: date, author: { login: "test" } }] },
    }] } });
  };
  const publication = await collectHosted(user, "github-test", "linear-test", Date.parse(date) + 1000, mock);
  const { facts } = publication;
  assert.equal(facts.repositories[0]?.key, "github:team/app");
  assert.deepEqual(facts.intelligence?.projects[0]?.repositories, ["github:team/app"]);
  assert.deepEqual(facts.intelligence?.coverage.map(c => c.kind), ["commits", "merges", "reviews", "linearDone"]);
  assert.equal(facts.reviews.length, 1);
  assert.equal(facts.pullRequests.length, 1);
  assert.equal(facts.commitLinks[0]?.issueIdentifier, "APP-7");
  assert.equal(facts.pullRequestLinks[0]?.issueIdentifier, "APP-7");
  assert.doesNotMatch(JSON.stringify(publication), /sensitive|github-test|linear-test/);
  await assert.rejects(collectHosted({ ...user, githubUserId: 43 }, "github-test", "linear-test", Date.now(), mock), /mismatch/);
});

it("binds saved grants to their account and provider", () => {
  process.env.OVERVIEW_CONNECTION_KEY = Buffer.alloc(32, 1).toString("base64");
  const grant = { access: "access-example", refresh: "refresh-example" };
  const value = seal("one", "github", grant);
  assert.deepEqual(unseal("one", "github", value), grant);
  assert.throws(() => unseal("two", "github", value));
  assert.throws(() => unseal("one", "linear", value));
});

it("rejects anonymous scheduling and connection requests before accessing storage", async () => {
  process.env.CRON_SECRET = "test";
  process.env.OVERVIEW_SESSION_SECRET = "test";
  assert.equal((await daily(new Request("https://example.org/api/daily"))).status, 401);
  assert.equal((await connections(new Request("https://example.org/api/connections"))).status, 401);
});

it("schedules the authenticated collection endpoint once daily at 06:00 UTC", async () => {
  const { readFile } = await import("node:fs/promises");
  const config = JSON.parse(await readFile(new URL("../vercel.json", import.meta.url), "utf8"));
  assert.deepEqual(config.crons, [{ path: "/api/daily", schedule: "0 6 * * *" }]);
});

it("retries a transient read and respects provider throttling and rejected grants", async () => {
  let calls = 0;
  const response = await readProvider(async () => new Response(null, { status: ++calls === 1 ? 503 : 200 }), "https://example.org");
  assert.equal(response.status, 200);
  assert.equal(calls, 2);
  for (const status of [401, 429]) {
    const result = await readProvider(async () => {
      calls++;
      return new Response(null, { status, headers: { "Retry-After": "120" } });
    }, "https://example.org");
    assert.equal(result.status, status);
  }
  assert.equal(calls, 4);
});
