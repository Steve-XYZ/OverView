import type { CommitFact, LedgerFacts, RepositoryDayFact } from "../domain/facts.ts";
import { linkCommit, linkPullRequest } from "../domain/linear.ts";
import { collectFromGithub } from "../ingest/github/collect.ts";
import { collectFromLinear } from "../ingest/linear/collect.ts";
import { summarize } from "../metrics/summary.ts";
import { createWindow } from "../metrics/window.ts";
import { ledgerPublicationId, type LedgerPublication } from "../publish/publish.ts";
import type { HostedUser } from "./store.ts";

interface Viewer {
  viewer: {
    databaseId: number;
    id: string;
    login: string;
    contributionsCollection: {
      commitContributionsByRepository: { repository: { nameWithOwner: string } }[];
    };
  };
}

interface CommitHistory {
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
    nodes: {
      oid: string; committedDate: string; authoredDate: string; messageHeadline: string;
      additions: number; deletions: number; changedFilesIfAvailable: number | null;
      parents: { totalCount: number };
    }[];
}

interface History {
  repository: { defaultBranchRef: { target: { history: CommitHistory } } | null };
}

// Only repeat read-only provider queries. OAuth exchanges can consume one-time codes.
export async function readProvider(send: typeof fetch, url: Parameters<typeof fetch>[0], init?: RequestInit) {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await send(url, { ...init, signal: AbortSignal.timeout(20000) });
      if (attempt === 2 || ![429, 502, 503, 504].includes(response.status)) return response;
      const delay = Number(response.headers.get("retry-after"));
      if (!Number.isFinite(delay) || delay > 5) return response;
      await response.body?.cancel();
      await new Promise(resolve => setTimeout(resolve, Math.max(delay * 1000, 500 * (attempt + 1))));
    } catch (error) {
      if (attempt === 2 || !(error instanceof TypeError || error instanceof DOMException)) throw error;
      await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)));
    }
  }
}

export async function collectHosted(user: HostedUser, github: string, linear: string,
  now = Date.now(), send = fetch): Promise<LedgerPublication> {
  const window = createWindow(90, now, "UTC");
  const recordedAt = new Date(now).toISOString();
  const since = new Date(window.fromMs).toISOString();
  const coverage = { fromMs: window.fromMs, toMs: window.toMs, fromDay: window.startDayKey, toDay: window.endDayKey };
  async function request<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const response = await readProvider(send, "https://api.github.com/graphql", {
      method: "POST",
      headers: { authorization: `Bearer ${github}`, "content-type": "application/json", "user-agent": "overview" },
      body: JSON.stringify({ query, variables }),
    });
    if (!response.ok) throw new Error("GitHub request failed");
    const result = await response.json() as { data?: T; errors?: unknown[] };
    if (!result.data || result.errors?.length) throw new Error("Incomplete GitHub data");
    return result.data;
  }

  const { viewer } = await request<Viewer>(`query($since: DateTime!) {
    viewer { databaseId id login contributionsCollection(from: $since) {
      commitContributionsByRepository(maxRepositories: 100) { repository { nameWithOwner } }
    } }
  }`, { since });
  if (viewer.databaseId !== user.githubUserId) throw new Error("GitHub account mismatch");
  const [prs, issues] = await Promise.all([
    collectFromGithub(null, { login: viewer.login, sinceDay: coverage.fromDay, syncRunId: 0 }, request),
    collectFromLinear({ apiKey: `Bearer ${linear}`, syncRunId: 0,
      fetchImpl: (url, init) => readProvider(send, url, init) }),
  ]);
  const linearIssues = issues.issues.filter(i => i.completedAt && Date.parse(i.completedAt) >= window.fromMs)
    .map(i => ({
      sourceId: i.provenance.sourceId, identifier: i.identifier, title: "", teamKey: i.teamKey,
      stateName: i.stateName, stateType: i.stateType, createdAtMs: Date.parse(i.createdAt),
      updatedAtMs: Date.parse(i.updatedAt), completedAtMs: Date.parse(i.completedAt!), sourceUrl: null, recordedAt,
    }));
  const known = new Set(linearIssues.map(i => i.identifier));
  const commits = new Map<string, CommitFact>();
  const days = new Map<string, RepositoryDayFact>();
  const keys = new Set(prs.pullRequests.map(p => p.repositoryKey));
  const contributions = viewer.contributionsCollection.commitContributionsByRepository;
  for (const { repository } of contributions) {
    const [owner, name] = repository.nameWithOwner.split("/");
    const repositoryKey = "github:" + repository.nameWithOwner.toLowerCase();
    keys.add(repositoryKey);
    let cursor: string | null = null;
    do {
      const page: History = await request<History>(`query($owner:String!, $name:String!, $author:ID!, $since:GitTimestamp!, $cursor:String) {
        repository(owner:$owner, name:$name) { defaultBranchRef { target { ... on Commit {
          history(author:{id:$author}, since:$since, first:100, after:$cursor) {
            pageInfo { hasNextPage endCursor }
            nodes { oid authoredDate committedDate messageHeadline additions deletions changedFilesIfAvailable parents { totalCount } }
          }
        } } } }
      }`, { owner, name, author: viewer.id, since, cursor });
      const history: CommitHistory | undefined = page.repository.defaultBranchRef?.target.history;
      if (!history) break;
      for (const c of history.nodes) {
        if (c.parents.totalCount > 1 || commits.has(c.oid)) continue;
        const day = new Date(c.authoredDate).toISOString().slice(0, 10);
        const count = (days.get(repositoryKey + day)?.commitsMatched ?? 0) + 1;
        days.set(repositoryKey + day, { day, repositoryKey, commitsObserved: count, commitsMatched: count, authorEmails: [] });
        commits.set(c.oid, { repositoryKey, sha: c.oid, subject: c.messageHeadline,
          authoredAtMs: Date.parse(c.authoredDate), committedAtMs: Date.parse(c.committedDate),
          additions: c.additions, deletions: c.deletions, filesChanged: c.changedFilesIfAvailable ?? 0,
          excludedAdditions: 0, excludedDeletions: 0, sourceUrl: null, recordedAt });
      }
      cursor = history.pageInfo.hasNextPage ? history.pageInfo.endCursor : null;
    } while (cursor);
  }
  const facts: LedgerFacts = {
    intelligence: {
      events: [],
      projects: [...keys].map(key => ({
        id: key, name: key.slice(7), category: "unclassified", repositories: [key],
      })),
      coverage: [
        ...[...keys].flatMap(repository => (["commits", "merges", "reviews"] as const).map(kind => ({
          source: "github" as const, kind, repository, from: window.fromMs, through: now, status: "partial" as const,
        }))),
        { source: "linear", kind: "linearDone", repository: null, from: window.fromMs, through: now, status: "partial" },
      ],
    },
    collector: {
      timeZone: "UTC", identity: { githubLogin: viewer.login, gitEmails: [], gitEmailsConfigured: true },
      sync: { lastRunAt: recordedAt, since, status: "ok", warnings: [...prs.warnings,
        "Hosted commit counts cover your GitHub contributions only. Line counts include generated files.",
        ...(contributions.length >= 100 ? ["Commit discovery is limited to 100 repositories."] : [])] },
      linearSyncStatus: "synced",
    },
    repositories: [...keys].map(key => ({ key, slug: key.slice(7), localPath: null,
      defaultRef: null, headSha: null, headCommittedAt: null, lastSyncedAt: recordedAt })),
    repositoryDays: [...days.values()], linearIssues,
    commits: [...commits.values()].map(c => ({ ...c, subject: "" })),
    commitLinks: [...commits.values()].flatMap(c => linkCommit(c.subject, known).map(l => ({
      repositoryKey: c.repositoryKey, sha: c.sha, issueIdentifier: l.identifier, via: "commit_subject" as const,
    }))),
    pullRequests: prs.pullRequests.map(p => ({
      repositoryKey: p.repositoryKey, number: p.number, title: "", state: p.state,
      authoredByViewer: p.authorLogin?.toLowerCase() === viewer.login.toLowerCase(),
      createdAtMs: Date.parse(p.createdAt), updatedAtMs: Date.parse(p.updatedAt),
      mergedAtMs: p.mergedAt ? Date.parse(p.mergedAt) : null, additions: p.additions, deletions: p.deletions,
      changedFiles: p.changedFiles, mergeCommitSha: p.mergeCommitSha, sourceUrl: null, recordedAt,
    })),
    pullRequestLinks: prs.pullRequests.flatMap(p => linkPullRequest(p.title, p.headRef, known).map(l => ({
      repositoryKey: p.repositoryKey, pullRequestNumber: p.number, issueIdentifier: l.identifier, via: l.via,
    }))),
    reviews: prs.reviews.map(r => ({ sourceId: r.provenance.sourceId, repositoryKey: r.repositoryKey,
      pullRequestNumber: r.pullRequestNumber, state: r.state, submittedAtMs: Date.parse(r.submittedAt), sourceUrl: null, recordedAt })),
  };
  const summary = (days: number) => summarize(facts, createWindow(days, now, "UTC"));
  return { schemaVersion: 2, generatedAt: recordedAt, publicationId: ledgerPublicationId(coverage, facts),
    coverage, facts, snapshots: { "7": summary(7), "30": summary(30), "90": summary(90) } };
}
