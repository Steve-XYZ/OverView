import type { LinearIssueRecord } from "../../domain/types.ts";
import { timestamp, type Evidence } from "../../intelligence/evidence.ts";
import type { Db } from "../../store/db.ts";
import { storeEvidence } from "../../store/intelligence.ts";
import { linearGraphql, type FetchImpl } from "../linear/linearApi.ts";

const historyQuery = `
query OverviewIssueHistory($id: String!, $cursor: String) {
  issue(id: $id) {
    history(first: 50, after: $cursor) {
      nodes { id createdAt fromState { type } toState { type } }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;
interface History {
  issue: {
    history: {
      nodes: { id: string; createdAt: string; fromState: { type: string } | null; toState: { type: string } | null }[];
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
    };
  } | null;
}

export async function collectLinearHistory(db: Db, issues: readonly LinearIssueRecord[], apiKey: string,
  fetchImpl?: FetchImpl): Promise<number> {
  const remote = { apiKey, ...(fetchImpl === undefined ? {} : { fetchImpl }) };
  let failures = 0;
  const old = new Map(db.prepare("SELECT id, record FROM intelligence_event WHERE source='linear' AND kind='issue'")
    .all().map((entry) => [entry.id, JSON.parse(String(entry.record)) as Evidence<"issue">]));
  for (const issue of issues) {
    const id = issue.provenance.sourceId;
    const date = timestamp(issue.createdAt);
    const updatedAt = timestamp(issue.updatedAt);
    const closedAt = timestamp(issue.completedAt);
    if (date === undefined || updatedAt === undefined || old.get(id)?.numbers.updatedAt === updatedAt) continue;
    const events: Evidence[] = [];
    const common = { source: "linear" as const, repository: null, url: issue.provenance.sourceUrl, label: issue.identifier };
    const seen = new Set<string>();
    let cursor: string | null = null;
    let startedAt: number | undefined;
    try {
      for (let page = 0; ; page++) {
        if (page > 500) throw new Error("Linear history pagination limit exceeded.");
        const response: History = await linearGraphql(historyQuery, { id, cursor }, remote);
        const history: NonNullable<History["issue"]>["history"] | undefined = response.issue?.history;
        if (!history) throw new Error("Linear issue history unavailable.");
        for (const entry of history.nodes) {
          const date = timestamp(entry.createdAt);
          if (date === undefined || !entry.toState || (entry.fromState?.type === entry.toState.type)) continue;
          if (entry.toState.type === "started") startedAt = Math.min(startedAt ?? date, date);
          if (entry.fromState?.type === "completed" && ["started", "unstarted", "backlog", "triage"].includes(entry.toState.type)) {
            events.push({ ...common, id: entry.id, kind: "reopen", at: date, label: `Reopened ${issue.identifier}`,
              text: { issue: issue.identifier }, numbers: {} });
          }
        }
        cursor = history.pageInfo.endCursor;
        if (!history.pageInfo.hasNextPage) break;
        if (cursor === null || seen.has(cursor)) throw new Error("Linear history cursor is invalid.");
        seen.add(cursor);
      }
      events.push({ ...common, id, at: date, kind: "issue", text: { state: issue.stateType },
        numbers: { openedAt: date, updatedAt, ...(closedAt === undefined ? {} : { closedAt }),
          ...(startedAt === undefined ? {} : { startedAt }) } });
      storeEvidence(db, events);
    } catch {
      failures++;
    }
  }
  const through = Date.now();
  storeEvidence(db, [], (["issue", "reopen"] as const).map((kind) => ({
    source: "linear", kind, repository: null, from: null, through, status: failures > 0 ? "failed" : "partial",
  })));
  return failures;
}
