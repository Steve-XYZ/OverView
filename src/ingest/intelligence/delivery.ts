import type { PullRequestRecord } from "../../domain/types.ts";
import { MS_PER_DAY } from "../../domain/time.ts";
import { num, record, str, timestamp, type Coverage, type Evidence } from "../../intelligence/evidence.ts";
import { opaque } from "../../intelligence/redaction.ts";
import type { Db } from "../../store/db.ts";
import { storeEvidence } from "../../store/intelligence.ts";
import { runOrThrow } from "../exec.ts";

type Read = (endpoint: string) => Promise<unknown[]>;
// GitHub permits reruns for 30 days. Allow another 35 days for a run to leave the queue.
const rerunLookback = (30 + 35) * MS_PER_DAY;
export const githubPages: Read = async (endpoint) => {
  const select = 'if type == "array" then .[] elif .workflow_runs then .workflow_runs[] elif .jobs then .jobs[] else . end | @base64';
  const raw = await runOrThrow("gh", ["api", "--paginate", "--jq", select, endpoint], { timeoutMs: 80_000 });
  return raw.trim().split("\n").filter(Boolean).map((line) =>
    JSON.parse(Buffer.from(line, "base64").toString("utf8")) as unknown);
};
function url(value: unknown): string | null {
  const link = str(value);
  return link !== undefined && /^https:\/\/github\.com\//i.test(link) ? link : null;
}

export async function collectDelivery(db: Db, repository: string, slug: string, pulls: readonly PullRequestRecord[],
  viewer: string, since: number, read: Read = githubPages): Promise<readonly string[]> {
  if (!/^[a-z\d-]+\/[a-z\d_.-]+$/i.test(slug) || /\/(?:\.|\.\.)$/.test(slug)) return ["Invalid GitHub repository slug."];
  const prefix = `repos/${slug}`;
  const observedThrough = Date.now();
  const warnings: string[] = [];
  async function scan(kind: Coverage["kind"], task: () => Promise<{ events: Evidence[]; complete: boolean }>) {
    try {
      const { events, complete } = await task();
      storeEvidence(db, events, [{ source: "github", kind, repository, from: since, through: observedThrough,
        status: complete ? "complete" : "partial" }]);
    } catch {
      storeEvidence(db, [], [{ source: "github", kind, repository, from: null, through: observedThrough, status: "failed" }]);
      warnings.push(`GitHub ${kind} collection failed for ${slug}. Check repository permissions and rate limits.`);
    }
  }
  const common = { source: "github" as const, repository };
  await scan("ci", async () => {
    const events: Evidence[] = [];
    const previous = new Map(db.prepare("SELECT id, record FROM intelligence_event WHERE source='github' AND kind='ci' AND repository=?")
      .all(repository).map((entry) => [entry.id, JSON.parse(String(entry.record)) as Evidence<"ci">]));
    const seen = new Set<number>();
    async function window(from: number, to: number): Promise<boolean> {
      const filter = encodeURIComponent(`${new Date(from).toISOString()}..${new Date(to).toISOString()}`);
      const runs = await read(`${prefix}/actions/runs?created=${filter}&per_page=100`);
      if (runs.length >= 1000 && to - from > MS_PER_DAY) {
        const middle = Math.floor((from + to) / 2);
        const left = await window(from, middle);
        const right = await window(middle + 1, to);
        return left && right;
      }
      let complete = runs.length < 1000;
      for (const value of runs) {
        const run = record(value);
        const runId = num(run.id);
        const opened = timestamp(run.created_at);
        const attempt = num(run.run_attempt);
        if (runId === undefined || opened === undefined || attempt === undefined || !Number.isInteger(attempt) || attempt < 1 || attempt > 100) {
          complete = false;
          continue;
        }
        if (seen.has(runId)) continue;
        seen.add(runId);
        if (opened < since && (attempt === 1 || (timestamp(run.updated_at) ?? observedThrough) < since)) continue;
        const versions = [run];
        for (let n = 1; n < attempt; n++) {
          if (n === 1 && opened < since) continue;
          const known = previous.get(`${slug}:run:${runId}:${n}`);
          const correctlyDated = known && (n === 1 || known.at === known.numbers.startedAt);
          if (correctlyDated && (known.at < since || (known.numbers.finishedAt !== undefined && known.numbers.executionStartedAt !== undefined))) continue;
          try {
            const version = record((await read(`${prefix}/actions/runs/${runId}/attempts/${n}`))[0]);
            if (version.run_attempt === n) versions.push(version);
            else complete = false;
          } catch { complete = false; }
        }
        for (const version of versions) {
          const sequence = num(version.run_attempt);
          const conclusion = str(version.conclusion);
          const start = timestamp(version.run_started_at);
          if (sequence === undefined || version.status !== "completed" || !conclusion) continue;
          const at = sequence === 1 ? opened : start;
          if (at === undefined) { complete = false; continue; }
          if (at < since || at > observedThrough) continue;
          const id = `${slug}:run:${runId}:${sequence}`;
          const cached = previous.get(id);
          let finishedAt = cached?.numbers.finishedAt;
          let executionStartedAt = cached?.numbers.executionStartedAt;
          try {
            if (finishedAt === undefined || executionStartedAt === undefined) {
              const jobs = (await read(`${prefix}/actions/runs/${runId}/attempts/${sequence}/jobs?per_page=100`)).map(record);
              const active = jobs.filter((job) => job.conclusion !== "skipped");
              const starts = active.map((job) => timestamp(job.started_at));
              const finishes = active.map((job) => timestamp(job.completed_at));
              if (active.length && starts.every((t) => t !== undefined) && finishes.every((t) => t !== undefined)) {
                executionStartedAt = Math.min(...starts);
                finishedAt = Math.max(...finishes);
              }
            }
          } catch { /* Job metadata requires separate permission on some repositories. */ }
          events.push({ ...common, id, kind: "ci", at,
            label: str(version.name)?.slice(0, 512) ?? "Workflow attempt", url: url(version.html_url),
            text: { conclusion }, numbers: { attempt: sequence, ...(start === undefined ? {} : { startedAt: start }),
              ...(executionStartedAt === undefined ? {} : { executionStartedAt }), ...(finishedAt === undefined ? {} : { finishedAt }) } });
        }
      }
      return complete;
    }
    const complete = await window(Math.max(0, since - rerunLookback), observedThrough);
    if (!complete) warnings.push(`GitHub returned incomplete workflow attempt history for ${slug}.`);
    return { events, complete };
  });
  await scan("release", async () => {
    const events: Evidence<"release">[] = [];
    for (const value of await read(`${prefix}/releases?per_page=100`)) {
      const release = record(value);
      const at = timestamp(release.published_at);
      if (at === undefined || at < since || release.draft === true || num(release.id) === undefined) continue;
      const tag = str(release.tag_name);
      let sha: string | undefined;
      if (tag) {
        try {
          const tagged = record((await read(`${prefix}/commits/${encodeURIComponent(tag)}`))[0]);
          sha = typeof tagged.sha === "string" && /^[a-f0-9]{40}$/i.test(tagged.sha) ? tagged.sha : undefined;
        } catch { /* Release metadata is still useful when its tag cannot be resolved. */ }
      }
      events.push({ ...common, id: `${slug}:release:${release.id}`, kind: "release", at,
        label: (str(release.name) ?? tag ?? "Release").slice(0, 512), url: url(release.html_url),
        numbers: {}, text: sha === undefined ? {} : { sha } });
    }
    return { events, complete: true };
  });
  await scan("deployment", async () => {
    const events: Evidence[] = [];
    const known = new Map(db.prepare(`SELECT id, record FROM intelligence_event
      WHERE source='github' AND kind='deployment' AND repository=?`).all(repository)
      .map((entry) => [String(entry.id), JSON.parse(String(entry.record)) as Evidence<"deployment">]));
    const cacheKey = `deployment-history:${repository}`;
    const cursor = db.prepare("SELECT state FROM intelligence_cursor WHERE source='github' AND file=?").get(cacheKey);
    const olderSuccesses = record(JSON.parse(String(cursor?.state ?? "{}")));
    const retained = new Map<string, number>();
    let statusFailures = false;
    const deployments = await read(`${prefix}/deployments?per_page=100`);
    for (const value of deployments) {
      const deployment = record(value);
      const deploymentId = num(deployment.id);
      if (deploymentId === undefined || deployment.production_environment !== true) continue;
      const id = `${slug}:deployment:${deploymentId}`;
      const existing = known.get(id);
      let success = existing?.at ?? timestamp(olderSuccesses[id]);
      if (success === undefined) {
        let statuses: unknown[];
        try {
          statuses = await read(`${prefix}/deployments/${deploymentId}/statuses?per_page=100`);
        } catch {
          statusFailures = true;
          continue;
        }
        for (const value of statuses) {
          const status = record(value);
          const at = timestamp(status.created_at);
          if (status.state === "success" && at !== undefined && (success === undefined || at < success)) success = at;
        }
      }
      if (success === undefined || success > observedThrough) continue;
      if (success < since) {
        if (!existing) retained.set(id, success);
        continue;
      }
      const sha = str(deployment.sha);
      let committedAt = existing?.numbers.committedAt;
      if (committedAt === undefined && sha && /^[a-f\d]{40}$/i.test(sha)) {
        try {
          const commit = record(record((await read(`${prefix}/commits/${sha}`))[0]).commit);
          committedAt = timestamp(record(commit.committer).date);
        } catch { /* The deployment itself remains verifiable without a commit timestamp. */ }
      }
      events.push({ ...common, id, kind: "deployment", at: success,
        label: "Production deployment", url: `https://github.com/${slug}/deployments`,
        text: { environment: "production", ...(sha === undefined ? {} : { sha }) },
        numbers: committedAt === undefined ? {} : { committedAt } });
    }
    if (statusFailures) warnings.push(`Some GitHub deployment status histories could not be read for ${slug}.`);
    db.prepare(`INSERT INTO intelligence_cursor (source, file, position, fingerprint, state) VALUES ('github', ?, 0, '', ?)
      ON CONFLICT(source, file) DO UPDATE SET state=excluded.state`).run(cacheKey, JSON.stringify(Object.fromEntries(retained)));
    return { events, complete: false };
  });
  await scan("pull", async () => {
    const authored = pulls.filter((entry) => entry.authorLogin?.toLowerCase() === viewer.toLowerCase());
    const existing = new Map(db.prepare("SELECT id, record FROM intelligence_event WHERE kind='pull' AND repository=?")
      .all(repository).map((entry) => [entry.id, JSON.parse(String(entry.record)) as Evidence<"pull">]));
    const events: Evidence<"pull">[] = [];
    let complete = true;
    for (const pr of authored) {
      const id = `${repository}#${pr.number}`;
      const previous = existing.get(id);
      if (previous?.numbers.updatedAt === Date.parse(pr.updatedAt) && previous.text.state === pr.state) continue;
      const at = Date.parse(pr.createdAt);
      const closedAt = timestamp(pr.mergedAt ?? pr.closedAt);
      const commonPr = { ...common, id, kind: "pull" as const, at, label: pr.title.slice(0, 512) || `PR #${pr.number}`, url: pr.provenance.sourceUrl };
      const numbers: Evidence<"pull">["numbers"] = { ...(closedAt === undefined ? {} : { closedAt }) };
      try {
        const endpoint = `${prefix}/pulls/${pr.number}`;
        const timeline = await read(`${prefix}/issues/${pr.number}/timeline?per_page=100`);
        const ready = timeline.map(record).filter((item) => item.event === "ready_for_review")
          .map((item) => timestamp(item.created_at)).filter((value): value is number => value !== undefined).sort((a, b) => a - b)[0];
        const readyAt = ready ?? (pr.isDraft ? undefined : at);
        const review = (await read(`${endpoint}/reviews?per_page=100`)).map(record)
          .filter((item) => ["APPROVED", "CHANGES_REQUESTED", "COMMENTED"].includes(String(item.state)) &&
            record(item.user).type !== "Bot" && typeof record(item.user).login === "string" &&
            String(record(item.user).login).toLowerCase() !== viewer.toLowerCase());
        const firstReviewAt = readyAt === undefined ? undefined : review.map((entry) => timestamp(entry.submitted_at))
          .filter((stamp): stamp is number => stamp !== undefined && stamp >= readyAt).sort((a, b) => a - b)[0];
        const rounds = new Set(review.flatMap((entry) => typeof entry.commit_id === "string" ? [entry.commit_id] : []));
        events.push({ ...commonPr, text: { state: pr.state }, numbers: { ...numbers, updatedAt: Date.parse(pr.updatedAt),
          ...(readyAt === undefined ? {} : { readyAt }), ...(firstReviewAt === undefined ? {} : { firstReviewAt }),
          ...(rounds.size === 0 ? {} : { reviewRounds: rounds.size }) } });
      } catch {
        complete = false;
        events.push({ ...commonPr, text: { state: pr.state }, numbers: { ...numbers, ...previous?.numbers,
          ...(closedAt === undefined ? {} : { closedAt }) } });
      }
    }
    return { events, complete };
  });
  await scan("issue", async () => {
    const events: Evidence[] = [];
    const issues = await read(`${prefix}/issues?state=all&since=${encodeURIComponent(new Date(since).toISOString())}&per_page=100`);
    for (const item of issues) {
      const issue = record(item);
      const at = timestamp(issue.created_at);
      const number = num(issue.number);
      if (issue.pull_request !== undefined || at === undefined || number === undefined) continue;
      const id = `${repository}:issue:${number}`;
      const closed = timestamp(issue.closed_at);
      events.push({ ...common, id, kind: "issue", at, label: str(issue.title)?.slice(0, 512) ?? `Issue #${number}`,
        url: url(issue.html_url), text: { state: issue.state === "closed" ? "closed" : "open" }, numbers: { number, openedAt: at, ...(closed === undefined ? {} : { closedAt: closed }) } });
      if (issue.state_reason === "reopened" || closed !== undefined) {
        try {
          const history = await read(`${prefix}/issues/${number}/events?per_page=100`);
          for (const change of history.map(record)) {
            const changedAt = timestamp(change.created_at);
            if (change.event !== "reopened" || changedAt === undefined || num(change.id) === undefined) continue;
            events.push({ ...common, id: opaque(`${id}:${change.id}`), kind: "reopen", at: changedAt, label: `Reopened issue #${number}`,
              url: url(issue.html_url), text: { issue: id }, numbers: {} });
          }
        } catch { /* Coverage for reopen transitions is partial. */ }
      }
    }
    return { events, complete: false };
  });
  await scan("milestone", async () => ({
    events: (await read(`${prefix}/milestones?state=all&per_page=100`)).flatMap((value): Evidence<"milestone">[] => {
      const milestone = record(value);
      const at = timestamp(milestone.closed_at ?? milestone.due_on ?? milestone.created_at);
      const dueAt = timestamp(milestone.due_on);
      const closedAt = timestamp(milestone.closed_at);
      if (at === undefined || num(milestone.number) === undefined) return [];
      return [{ ...common, id: `${slug}:milestone:${milestone.number}`, kind: "milestone", at,
        url: url(milestone.html_url), label: str(milestone.title)?.slice(0, 512) ?? "Milestone",
        text: { state: str(milestone.state) ?? "unknown" },
        numbers: { ...(dueAt === undefined ? {} : { dueAt }), ...(closedAt === undefined ? {} : { closedAt }) } }];
    }), complete: true,
  }));
  return warnings;
}
