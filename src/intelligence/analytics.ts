import type { LedgerFacts } from "../domain/facts.ts";
import { addDaysToDayKey, localDayKey, startOfLocalDayMs } from "../domain/time.ts";
import { createRangeWindow, type MetricWindow } from "../metrics/window.ts";
import { emptyExtension, nativeReplacesT3Turn, type Coverage, type Evidence, type Project } from "./evidence.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
export type View = "overview" | "delivery" | "portfolio" | "agents" | "codebase" | "reports" | "wrapped" | "sources";
type Unit = "count" | "hours" | "percent" | "usd" | "tokens" | "lines" | "per day";
type Method = "count" | "sum" | "median" | "rate" | "average" | "frequency";
export interface Observation {
  readonly id: string;
  readonly at: number;
  readonly repository: string | null;
  readonly label: string;
  readonly source: string;
  readonly url: string | null;
  readonly value: number;
  readonly total?: number;
  readonly links?: readonly string[];
}
export interface Metric {
  readonly id: string;
  readonly title: string;
  readonly unit: Unit;
  readonly method: Method;
  readonly definition: string;
  readonly coverage: Coverage["kind"] | null;
  readonly evidence: "observed" | "inferred" | "estimated";
}
const metric = (id: string, title: string, unit: Unit, method: Method, coverage: Metric["coverage"],
  definition: string, evidence: Metric["evidence"] = "observed"): Metric =>
  ({ id, title, unit, method, coverage, definition, evidence });

export const catalog = [
  metric("commits", "Authored commits", "count", "count", "commits", "Distinct non-merge Git SHAs authored by the configured identity on a tracked default branch."),
  metric("merges", "Merged pull requests", "count", "count", "merges", "Viewer-authored pull requests merged during the period."),
  metric("reviews", "Submitted reviews", "count", "count", "reviews", "Review submissions by the configured GitHub identity during the period."),
  metric("issues", "Completed Linear issues", "count", "count", "linearDone", "Assigned Linear issues whose recorded completion falls in the period."),
  metric("mergeTime", "Time to merge", "hours", "median", "merges", "Elapsed time from PR creation to merge, for PRs merged during the period."),
  metric("firstReview", "First review turnaround", "hours", "median", null, "Time from ready-for-review (or creation for PRs opened ready) to first submitted, non-author review. Dismissed reviews and known bots are excluded."),
  metric("reviewRounds", "Review rounds / PR", "count", "average", null, "Mean number of distinct reviewed head SHAs for authored PRs with a complete review query and at least one qualifying review."),
  metric("wip", "Open pull requests", "count", "count", null, "Authored PRs in progress at period end, where creation and closing bounds are available. Historical reopen gaps may be incomplete.", "inferred"),
  metric("backlog", "Open PR age", "hours", "median", null, "Age at period end of the pull requests in the open-PR cohort.", "inferred"),
  metric("githubIssueCycle", "GitHub issue completion time", "hours", "median", null, "Elapsed creation-to-close time for GitHub issues whose latest close is in the range."),
  metric("openIssueAge", "Open issue age", "hours", "median", null, "Age of observed open GitHub issues at period end. Historical open intervals are reconstructed from creation and latest close.", "inferred"),
  metric("peakConcurrency", "Peak concurrent agents", "count", "average", null, "Maximum overlap of observed agent session intervals, including possible idle gaps. Requires completed session bounds.", "inferred"),
  metric("linearActiveCycle", "Linear active cycle time", "hours", "median", null, "Time from the first observed transition to Started until completion, for completed Linear issues with transition history."),
  metric("issueCycle", "Linear completion time", "hours", "median", null, "Elapsed time from reported creation to completion for completed assigned Linear issues."),
  metric("reopened", "Issue reopens", "count", "count", "reopen", "Recorded reopen transitions from the source timeline."),
  metric("ciRuns", "CI attempts", "count", "count", "ci", "Completed GitHub Actions workflow attempts. Reruns are separate attempts when the API returns their history."),
  metric("ciFailure", "CI failure rate", "percent", "rate", null, "Attempts ending in failure, timeout, startup failure, or action required divided by attempts with those conclusions or success."),
  metric("ciQueue", "CI queue time", "hours", "median", null, "Elapsed creation-to-start time for first GitHub Actions attempts with a recorded start."),
  metric("ciDuration", "CI execution time", "hours", "median", null, "Elapsed first-job start to last-job completion for Actions, or elapsed start to completion when an integration records both endpoints."),
  metric("releases", "Published releases", "count", "count", "release", "GitHub releases with a publication timestamp, including prereleases."),
  metric("deploymentFrequency", "Deployment frequency", "per day", "frequency", "deployment", "Confirmed production deployments or production changes requiring intervention per selected calendar day."),
  metric("changeLead", "Change lead time", "hours", "median", null, "Time from Git commit to first observed production deployment of that repository and SHA. Requires explicit SHA and commit time evidence."),
  metric("recovery", "Failed deployment recovery", "hours", "median", null, "Time from production impairment to confirmed recovery for resolved incidents linked to a production deployment during the selected period by incident start."),
  metric("changeFail", "Change fail rate", "percent", "rate", null, "Production changes confirmed to require intervention divided by production changes with an explicit success or intervention outcome. Unknowns are excluded."),
  metric("rework", "Deployment rework rate", "percent", "rate", null, "Production changes explicitly tagged as remediation divided by production changes with a known planned/remediation classification."),
  metric("sessions", "Agent sessions", "count", "count", "session", "Distinct provider sessions starting during the period."),
  metric("turns", "Agent responses", "count", "count", "turn", "Responses or usage increments with provider evidence. A usage increment can represent tools or a partial response."),
  metric("input", "Input tokens", "tokens", "sum", null, "Provider-reported total input tokens, including cached input where the provider includes it or records it separately."),
  metric("output", "Output tokens", "tokens", "sum", null, "Provider-reported output tokens."),
  metric("cached", "Cached input", "tokens", "sum", null, "Provider-reported cached input tokens, excluding cache writes."),
  metric("reasoning", "Reasoning tokens", "tokens", "sum", null, "Provider-reported reasoning tokens, shown separately from output."),
  metric("actualUsd", "Observed spend", "usd", "sum", null, "Explicit billed USD only, where an authorized source provides actual expenditure."),
  metric("estimatedUsd", "API-equivalent cost", "usd", "sum", null, "Provider-estimated cost or configured API tariff applied to observed usage. Subscription charges are excluded.", "estimated"),
  metric("modelLatency", "Model latency", "hours", "median", null, "Elapsed time between provider-reported response start and completion."),
  metric("sessionDuration", "Session duration", "hours", "median", null, "Elapsed provider-observed session interval. This may include idle gaps.", "inferred"),
  metric("toolFailure", "Tool failure rate", "percent", "rate", null, "Explicit failures divided by tool executions with known success or failure."),
  metric("interventions", "Human interventions", "count", "count", null, "Recorded approval and user-input events. Provider logs may omit some interventions."),
  metric("compactions", "Context compactions", "count", "count", null, "Explicit context compaction events."),
  metric("outcomes", "Linked delivery outcomes", "count", "count", null, "Distinct repository-scoped merged pull requests with an explicit session attribution and a match in the ledger."),
  metric("costOutcome", "Estimated cost / linked outcome", "usd", "rate", null, "Estimated USD reported for agent responses in the selected window, divided by distinct explicitly linked merges in that window. Requires a cost observation for every in-window response in the scope.", "estimated"),
  metric("churn", "Authored code churn", "lines", "sum", null, "Added plus deleted lines in authored non-merge commits, after configured exclusions."),
  metric("size", "Tracked source lines", "lines", "sum", null, "Most recent language inventory per repository at period end, summing code lines from the configured analyzer."),
  metric("testCoverage", "Line coverage", "percent", "rate", null, "Covered executable lines divided by measured executable lines in the latest supplied report per repository."),
  metric("testReliability", "Test pass rate", "percent", "rate", null, "Passed executions divided by passed plus failed test executions, excluding skips."),
  metric("vulnerabilities", "Reported advisories", "count", "sum", null, "Findings in the latest imported vulnerability scan per repository. Scopes and package managers depend on the scanner."),
] as const;

export const activityIds = ["commits", "merges", "reviews", "issues"] as const;
const metricMap = new Map(catalog.map((entry) => [entry.id, entry]));
export const palettes = ["#79d7b4", "#8e9ff4", "#efb773", "#e585a8", "#78c7e5", "#cf9cfa"];

export interface AnalyticsQuery {
  readonly window: MetricWindow;
  readonly previous: MetricWindow;
  readonly repository: string | null;
  readonly project: string | null;
  readonly harness: string | null;
  readonly model: string | null;
  readonly readFrom: number;
}

export function analyticsQuery(params: URLSearchParams, now: number, zone: string): AnalyticsQuery | null {
  const today = localDayKey(now, zone);
  const rawDays = Number(params.get("days") ?? 30);
  const days = Number.isInteger(rawDays) && rawDays >= 1 && rawDays <= 366 ? rawDays : 30;
  const yearToDate = params.get("view") === "wrapped" && !params.has("days");
  const from = params.get("from") ?? (yearToDate ? `${today.slice(0, 4)}-01-01` : addDaysToDayKey(today, -(days - 1)));
  const to = params.get("to") ?? today;
  if (params.has("from") !== params.has("to")) return null;
  try {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) ||
      from < "1970-01-01" || from > to || to > today || to > addDaysToDayKey(from, 365)) return null;
    const window = createRangeWindow(from, to, now, zone);
    const previousEnd = addDaysToDayKey(from, -1);
    const priorStart = addDaysToDayKey(from, -window.days);
    // Match elapsed wall-clock time on the comparison's final day when today is partial.
    const previousNow = to === today
      ? Math.min(startOfLocalDayMs(from, zone) - 1,
        startOfLocalDayMs(previousEnd, zone) + now - startOfLocalDayMs(today, zone))
      : startOfLocalDayMs(from, zone) - 1;
    return { window, previous: createRangeWindow(priorStart, previousEnd, previousNow, zone),
      readFrom: startOfLocalDayMs(priorStart, zone), repository: params.get("repository"),
      project: params.get("project"), harness: params.get("harness"), model: params.get("model") };
  } catch {
    return null;
  }
}

function eventRow(event: Evidence, value = 1, total?: number): Observation {
  return { id: event.id, at: event.at, repository: event.repository, label: event.label,
    source: event.source, url: event.url, value, ...(total === undefined ? {} : { total }) };
}
function row(id: string, at: number, repository: string | null, label: string, source: string,
  url: string | null, value = 1, links?: readonly string[]): Observation {
  return { id, at, repository, label, source, url, value, ...(links?.length ? { links } : {}) };
}
function hours(end: number | undefined, start: number | undefined): number | null {
  return end !== undefined && start !== undefined && end >= start ? (end - start) / HOUR : null;
}
function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const index = (sorted.length - 1) * p;
  const lower = Math.floor(index);
  return sorted[lower]! + (sorted[Math.ceil(index)]! - sorted[lower]!) * (index - lower);
}
export interface MetricValue {
  readonly value: number | null;
  readonly previous: number | null;
  readonly count: number;
  readonly quality: "complete" | "partial" | "unavailable";
  readonly p50: number | null;
  readonly p75: number | null;
  readonly p90: number | null;
  readonly histogram: readonly { start: number; end: number; count: number }[];
}

function reduce(metric: Metric, entries: readonly Observation[], days: number): number | null {
  if (metric.method === "count") return entries.length;
  if (metric.method === "frequency") return entries.length / days;
  if (entries.length === 0) return null;
  if (metric.method === "median") return percentile(entries.map((entry) => entry.value).sort((a, b) => a - b), 0.5);
  const sum = entries.reduce((acc, entry) => acc + entry.value, 0);
  if (metric.method === "average") return sum / entries.length;
  if (metric.method === "rate") {
    const total = entries.reduce((acc, entry) => acc + (entry.total ?? 0), 0);
    return total === 0 ? null : sum / total * (metric.unit === "percent" ? 100 : 1);
  }
  return sum;
}

function latest<K extends "size" | "coverage" | "dependency" | "dependencyScan" | "vulnerability" | "edge" | "advisoryScan">(rows: readonly Evidence<K>[], at: number): Evidence<K>[] {
  const seen = new Map<string | null, number>();
  for (const event of rows) {
    if (event.at <= at && event.at > (seen.get(event.repository) ?? -1)) seen.set(event.repository, event.at);
  }
  return rows.filter((event) => seen.get(event.repository) === event.at);
}
function latestDependencies<K extends "dependency" | "edge">(rows: readonly Evidence<K>[], at: number,
  scans: ReadonlyMap<string | null, Evidence<"dependencyScan">>): Evidence<K>[] {
  return [...Map.groupBy(rows, (row) => row.source).values()].flatMap((sourceRows) => latest(sourceRows, at))
    .filter((row) => {
      const scan = row.source === "github" ? scans.get(row.repository) : undefined;
      const snapshot = "snapshot" in row.text ? row.text.snapshot : undefined;
      return !scan || row.at > scan.at || (row.at === scan.at && snapshot === scan.text.snapshot);
    });
}
const qualityOf = (entries: readonly Coverage[], window: MetricWindow, scope: readonly string[], historyFrom: number | null) =>
  entries.length > 0 && (historyFrom === null || window.fromMs >= historyFrom) &&
  (scope.length === 0 ? [null] : scope).every((repo) => entries.some((entry) =>
    (entry.repository === repo || (repo === null && entry.repository === null)) &&
    entry.status === "complete" && entry.from !== null && entry.from <= window.fromMs &&
    entry.through >= window.toMs));

function projectsFor(facts: LedgerFacts): Project[] {
  const extension = facts.intelligence ?? emptyExtension;
  const explicit = [...extension.projects];
  const taken = new Set(explicit.flatMap((project) => [...project.repositories]));
  for (const repository of facts.repositories) {
    if (!taken.has(repository.key)) explicit.push({
      id: repository.key, name: repository.slug ?? repository.localPath?.split(/[/\\]/).at(-1) ?? repository.key,
      category: "unclassified", repositories: [repository.key],
    });
  }
  return explicit;
}

export function buildAnalytics(facts: LedgerFacts, query: AnalyticsQuery, params: URLSearchParams, hosted = false,
  historyFrom: number | null = null) {
  const extension = facts.intelligence ?? emptyExtension;
  const projects = projectsFor(facts);
  const project = projects.find((group) => group.id === query.project);
  const repositoryKeys = facts.repositories.map((repo) => repo.key);
  const scope = query.repository !== null ? [query.repository] :
    query.project !== null ? (project?.repositories ?? []) : repositoryKeys;
  const scopeSet = new Set(scope);
  const includes = (repository: string | null) => repository === null
    ? query.repository === null && query.project === null
    : scopeSet.has(repository);
  const sessionsById = new Map(extension.events.filter((event) => event.kind === "session").map((event) => [event.id, event]));
  const linkedTurns = new Set(extension.events.flatMap((event) => event.kind === "turn" && event.source === "t3" && event.text.nativeSession
    ? [`${event.text.nativeSession}:${event.at}`] : []));
  const nativeTurns = Map.groupBy(extension.events.filter((event): event is Evidence<"turn"> => event.kind === "turn" && event.source !== "t3" &&
    linkedTurns.has(`${event.text.session}:${event.at}`)), (event) => `${event.text.session}:${event.at}`);
  const hasAgentFilter = query.harness !== null || query.model !== null;
  const events = extension.events.filter((event) => {
    if (event.kind === "turn" && event.source === "t3" && event.text.nativeSession) {
      if (nativeTurns.get(`${event.text.nativeSession}:${event.at}`)?.some((turn) => nativeReplacesT3Turn(turn, event))) return false;
    }
    const sessionId = "session" in event.text ? event.text.session : undefined;
    const session = event.kind === "session" ? event : sessionId ? sessionsById.get(sessionId) : undefined;
    if (!includes(event.repository ?? session?.repository ?? null)) return false;
    if (!hasAgentFilter || (session === undefined && sessionId === undefined)) return true;
    const model = "model" in event.text ? event.text.model : undefined;
    return (query.harness === null || session?.text.harness === query.harness) &&
      (query.model === null || (model ?? session?.text.model) === query.model);
  });
  const byKind = Map.groupBy(events, (event) => event.kind);
  const of = <K extends Evidence["kind"]>(kind: K) => (byKind.get(kind) ?? []) as Evidence<K>[];
  const cover = extension.coverage.filter((entry) => includes(entry.repository));
  const all = new Map<string, Observation[]>();
  function add(id: string, observation: Observation, ...measurement: [] | [number | null | undefined]): void {
    const value = measurement.length === 0 ? observation.value : measurement[0];
    if (value === null || value === undefined) return;
    let list = all.get(id);
    if (list === undefined) all.set(id, list = []);
    list.push({ ...observation, value });
  }
  const prLinks = Map.groupBy(facts.pullRequestLinks, (link) => `${link.repositoryKey}#${link.pullRequestNumber}`);
  const commitLinks = Map.groupBy(facts.commitLinks, (link) => link.sha);
  const mergeLinks = new Map<string, readonly string[]>();
  const prById = new Map<string, Observation>();
  for (const pr of facts.pullRequests) {
    if (!includes(pr.repositoryKey) || !pr.authoredByViewer || pr.mergedAtMs === null) continue;
    const id = `${pr.repositoryKey}#${pr.number}`;
    const links = (prLinks.get(id) ?? []).map((link) => link.issueIdentifier);
    const observation = row(id, pr.mergedAtMs, pr.repositoryKey, pr.title || `Pull request #${pr.number}`, "github", pr.sourceUrl, 1, links);
    prById.set(id, observation);
    if (pr.mergeCommitSha) mergeLinks.set(pr.mergeCommitSha, links);
    add("merges", observation);
    add("mergeTime", observation, hours(pr.mergedAtMs, pr.createdAtMs));
  }
  for (const commit of facts.commits) {
    if (!includes(commit.repositoryKey)) continue;
    const links = [...new Set([...(commitLinks.get(commit.sha) ?? []).map((link) => link.issueIdentifier), ...(mergeLinks.get(commit.sha) ?? [])])];
    const observation = row(commit.sha, commit.authoredAtMs, commit.repositoryKey, commit.subject || "Authored commit", "git", commit.sourceUrl, 1, links);
    add("commits", observation);
    add("churn", observation, commit.additions + commit.deletions);
  }
  for (const review of facts.reviews) {
    if (includes(review.repositoryKey)) add("reviews", row(review.sourceId, review.submittedAtMs, review.repositoryKey,
      `${review.state.toLowerCase().replaceAll("_", " ")} · #${review.pullRequestNumber}`, "github", review.sourceUrl));
  }
  const scopedIssues = new Set([...prLinks.values()].flat().filter((link) => includes(link.repositoryKey)).map((link) => link.issueIdentifier));
  for (const issue of facts.linearIssues) {
    if (issue.completedAtMs === null || (!includes(null) && !scopedIssues.has(issue.identifier))) continue;
    const observation = row(issue.identifier, issue.completedAtMs, null, issue.title || issue.identifier, "linear", issue.sourceUrl);
    add("issues", observation);
    add("issueCycle", observation, hours(issue.completedAtMs, issue.createdAtMs));
  }
  for (const pull of of("pull")) {
    const at = pull.numbers.closedAt ?? pull.at;
    const obs = { ...eventRow(pull), at };
    add("firstReview", obs, hours(pull.numbers.firstReviewAt, pull.numbers.readyAt));
    add("reviewRounds", obs, pull.numbers.reviewRounds);
  }
  for (const issue of of("issue")) {
    const at = issue.numbers.closedAt;
    if (at !== undefined && issue.source === "github") add("githubIssueCycle", { ...eventRow(issue), at }, hours(at, issue.numbers.openedAt ?? issue.at));
    if (at !== undefined && issue.source === "linear") add("linearActiveCycle", { ...eventRow(issue), at }, hours(at, issue.numbers.startedAt));
  }
  for (const event of of("reopen")) add("reopened", eventRow(event));
  for (const ci of of("ci")) {
    const conclusion = ci.text.conclusion;
    if (conclusion === undefined) continue;
    add("ciRuns", eventRow(ci));
    const bad = ["failure", "timed_out", "startup_failure", "action_required"].includes(conclusion);
    if (bad || conclusion === "success") add("ciFailure", eventRow(ci, Number(bad), 1));
    if (ci.numbers.attempt === 1) add("ciQueue", eventRow(ci), hours(ci.numbers.startedAt, ci.at));
    add("ciDuration", eventRow(ci), hours(ci.numbers.finishedAt, ci.numbers.executionStartedAt ?? ci.numbers.startedAt));
  }
  for (const release of of("release")) add("releases", eventRow(release));
  const deploymentMap = new Map<string, Evidence<"deployment">>();
  for (const dep of of("deployment")) {
    const previous = deploymentMap.get(dep.id);
    if (!previous) deploymentMap.set(dep.id, dep);
    else {
      const richer = dep.source === "import" ? dep : previous;
      const other = richer === dep ? previous : dep;
      deploymentMap.set(dep.id, { ...other, ...richer,
        text: { ...other.text, ...richer.text }, numbers: { ...other.numbers, ...richer.numbers } });
    }
  }
  const deployments = [...deploymentMap.values()].filter((dep) => dep.text.environment === "production");
  const byDeployment = new Map(deployments.map((dep) => [dep.id, dep]));
  const incidentIds = new Set(of("incident").map((event) => event.text.deployment));
  const reworkIds = new Set(of("remediation").map((event) => event.text.deployment));
  const firstDeployment = new Map<string, Evidence<"deployment">>();
  for (const dep of deployments) {
    const obs = eventRow(dep);
    const outcome = dep.text.outcome;
    if (outcome === "failed-before-release") continue;
    add("deploymentFrequency", obs);
    if (outcome === "success" || outcome === "intervention" || incidentIds.has(dep.id)) {
      add("changeFail", eventRow(dep, Number(outcome === "intervention" || incidentIds.has(dep.id)), 1));
    }
    if (dep.text.sha) {
      const key = `${dep.repository ?? ""}:${dep.text.sha}`;
      const previous = firstDeployment.get(key);
      if (!previous || dep.at < previous.at) firstDeployment.set(key, dep);
    }
    const classification = dep.text.classification ?? dep.label;
    if (reworkIds.has(dep.id) || ["planned", "remediation"].includes(classification)) {
      add("rework", eventRow(dep, Number(reworkIds.has(dep.id) || classification === "remediation"), 1));
    }
  }
  const committed = new Map(facts.commits.map((commit) => [`${commit.repositoryKey}:${commit.sha}`, commit.committedAtMs]));
  for (const dep of firstDeployment.values()) add("changeLead", eventRow(dep),
    hours(dep.at, dep.numbers.committedAt ?? committed.get(`${dep.repository}:${dep.text.sha ?? ""}`)));
  for (const event of of("incident")) {
    if (byDeployment.has(event.text.deployment ?? "")) add("recovery", eventRow(event), hours(event.numbers.resolvedAt, event.at));
  }
  for (const session of of("session")) {
    add("sessions", eventRow(session));
    add("sessionDuration", eventRow(session), hours(session.numbers.finishedAt, session.at));
  }
  for (const turn of of("turn")) {
    add("turns", eventRow(turn));
    for (const key of ["input", "output", "cached", "reasoning", "actualUsd", "estimatedUsd"] as const) {
      add(key, eventRow(turn), turn.numbers[key]);
    }
    if (turn.numbers.duration !== undefined) add("modelLatency", eventRow(turn), turn.numbers.duration / HOUR);
  }
  for (const tool of of("tool")) {
    if (tool.text.outcome === "failed" || tool.text.outcome === "success") {
      add("toolFailure", eventRow(tool, Number(tool.text.outcome === "failed"), 1));
    }
  }
  for (const [kind, key] of [["compaction", "compactions"], ["intervention", "interventions"]] as const) {
    for (const event of of(kind)) add(key, eventRow(event));
  }
  const outcomes = new Set<string>();
  for (const link of of("attribution")) {
    const id = link.text.target ?? "";
    const pr = prById.get(id);
    if (pr && link.text.outcome === "verified" && !outcomes.has(id)) {
      outcomes.add(id);
      add("outcomes", { ...pr, links: [link.text.session ?? link.id] });
    }
  }
  for (const test of of("test")) {
    if (test.numbers.passed !== undefined && test.numbers.failed !== undefined) {
      add("testReliability", eventRow(test, test.numbers.passed, test.numbers.passed + test.numbers.failed));
    }
  }

  function slice(window: MetricWindow): Map<string, Observation[]> {
    const inside = (at: number) => at >= window.fromMs && at <= window.toMs;
    const cohorts = new Map([...all].map(([key, rows]) => [key, rows.filter((entry) => inside(entry.at))]));
    const open = of("pull").filter((pull) => pull.at <= window.toMs &&
      (pull.numbers.closedAt !== undefined ? pull.numbers.closedAt > window.toMs : pull.text.state === "OPEN"));
    const openIssues = of("issue").filter((issue) => issue.source === "github" && issue.at <= window.toMs &&
      (issue.numbers.closedAt !== undefined ? issue.numbers.closedAt > window.toMs : issue.text.state === "open"));
    cohorts.set("openIssueAge", openIssues.map((issue) => eventRow(issue, (window.toMs - issue.at) / HOUR)));
    const spans = of("session").filter((entry) => entry.numbers.finishedAt !== undefined &&
      entry.numbers.finishedAt > Math.max(entry.at, window.fromMs) && entry.at < window.toMs);
    const markers = spans.flatMap((entry) => [
      { at: Math.max(window.fromMs, entry.at), step: 1 },
      { at: Math.min(window.toMs, entry.numbers.finishedAt!), step: -1 },
    ]).sort((a, b) => a.at - b.at || a.step - b.step);
    let running = 0;
    let peak = 0;
    let peakAt = window.fromMs;
    for (const marker of markers) {
      running += marker.step;
      if (running > peak) { peak = running; peakAt = marker.at; }
    }
    if (peak > 0) cohorts.set("peakConcurrency", [row("peak-concurrency", peakAt, null,
      "Peak overlap of observed session intervals", "agent telemetry", null, peak,
      spans.filter((entry) => entry.at <= peakAt && entry.numbers.finishedAt! > peakAt).map((entry) => entry.id))]);
    cohorts.set("wip", open.map((pull) => eventRow(pull)));
    cohorts.set("backlog", open.map((pull) => eventRow(pull, (window.toMs - pull.at) / HOUR)));
    cohorts.set("size", latest(of("size"), window.toMs).flatMap((entry) =>
      entry.numbers.lines === undefined ? [] : [eventRow(entry, entry.numbers.lines)]));
    cohorts.set("testCoverage", latest(of("coverage"), window.toMs).flatMap((entry) =>
      entry.numbers.covered === undefined || entry.numbers.total === undefined ? [] :
        [eventRow(entry, entry.numbers.covered, entry.numbers.total)]));
    const scanKey = (entry: Evidence) => JSON.stringify([entry.repository, entry.source]);
    const scans = new Map([...Map.groupBy(of("advisoryScan"), (entry) => entry.source).values()]
      .flatMap((group) => latest(group, window.toMs)).map((entry) => [scanKey(entry), entry]));
    const advisories = [...Map.groupBy(of("vulnerability"), (entry) => entry.source).values()]
      .flatMap((group) => latest(group, window.toMs)).filter((entry) => {
        const scan = scans.get(scanKey(entry));
        return !scan || entry.at > scan.at || (entry.at === scan.at && entry.text.snapshot === scan.text.snapshot);
      });
    cohorts.set("vulnerabilities", [
      ...advisories.map((entry) => eventRow(entry)),
      ...[...scans.values()].filter((entry) => entry.numbers.count === 0).map((entry) => eventRow(entry, 0)),
    ]);
    const costs = cohorts.get("estimatedUsd") ?? [];
    const delivered = cohorts.get("outcomes") ?? [];
    if (costs.length > 0 && costs.length === cohorts.get("turns")?.length && delivered.length > 0) {
      cohorts.set("costOutcome", [...costs.map((entry) => ({ ...entry, total: 0 })),
        ...delivered.map((entry) => ({ ...entry, value: 0, total: 1 }))]);
    }
    return cohorts;
  }

  const current = slice(query.window);
  const previous = slice(query.previous);
  const points = new Map<string, number[]>();
  const byHour = new Map<string, number>();
  const byRepo = new Map<string, number[]>();
  const datesByRepo = new Map<string, Map<string, number>>();
  const lastByRepo = new Map<string, number>();
  const activitySource = new Map(cover.map((entry) => [`${entry.kind}:${entry.repository ?? ""}`, entry]));
  const formatter = new Intl.DateTimeFormat("en-US", { timeZone: query.window.timeZone, hourCycle: "h23", hour: "numeric", weekday: "short" });
  const activity = activityIds.flatMap((id, index) => (current.get(id) ?? []).map((entry) => ({ ...entry, metric: id, index })));
  for (const entry of activity) {
    const day = localDayKey(entry.at, query.window.timeZone);
    let daily = points.get(day);
    if (!daily) points.set(day, daily = [0, 0, 0, 0]);
    daily[entry.index] = (daily[entry.index] ?? 0) + 1;
    const parts = formatter.formatToParts(entry.at);
    const key = [parts.find((p) => p.type === "weekday")?.value, parts.find((p) => p.type === "hour")?.value].join(":");
    byHour.set(key, (byHour.get(key) ?? 0) + 1);
    if (entry.repository !== null) {
      let totals = byRepo.get(entry.repository);
      if (!totals) byRepo.set(entry.repository, totals = [0, 0, 0, 0]);
      totals[entry.index] = (totals[entry.index] ?? 0) + 1;
      let dates = datesByRepo.get(entry.repository);
      if (!dates) datesByRepo.set(entry.repository, dates = new Map());
      dates.set(day, (dates.get(day) ?? 0) + 1);
      lastByRepo.set(entry.repository, Math.max(lastByRepo.get(entry.repository) ?? 0, entry.at));
    }
  }
  const values: Record<string, MetricValue> = {};
  const complete = (metric: Metric, window: MetricWindow) => {
    const category = metric.coverage;
    if (category === null || hasAgentFilter) return false;
    const entries = cover.filter((entry) => entry.kind === category);
    // Agent logs, Linear assignment and external event feeds can be incomplete
    // even if a collector finished reading every available record.
    if (["session", "turn", "linearDone", "deployment", "reopen"].includes(category)) return false;
    return qualityOf(entries, window, scope, historyFrom);
  };
  for (const definition of catalog) {
    const entries = current.get(definition.id) ?? [];
    const prior = previous.get(definition.id) ?? [];
    const covered = complete(definition, query.window);
    const coversPrior = complete(definition, query.previous);
    const samples = definition.unit === "hours" ? entries.map((entry) => entry.value).sort((a, b) => a - b) : [];
    const histogram = Array.from({ length: samples.length ? 12 : 0 }, (_, i) => {
      const step = (samples.at(-1) || 1) / 12;
      return { start: step * i, end: step * (i + 1), count: 0 };
    });
    for (const sample of samples) {
      const bucket = histogram[Math.min(11, Math.floor(sample / (histogram[0]?.end || 1)))];
      if (bucket) bucket.count++;
    }
    values[definition.id] = {
      value: entries.length || covered ? reduce(definition, entries, query.window.days) : null,
      previous: prior.length || coversPrior ? reduce(definition, prior, query.previous.days) : null,
      count: entries.length, quality: covered ? "complete" : entries.length ? "partial" : "unavailable",
      p50: percentile(samples, 0.5), p75: percentile(samples, 0.75), p90: percentile(samples, 0.9), histogram,
    };
  }

  const viewMetric = params.get("metric") ?? "activity";
  const eventKind = params.get("kind");
  const day = params.get("day");
  const moduleName = params.get("module");
  const selectedHour = params.get("hour");
  const selectedWeekday = params.get("weekday");
  const sessionId = params.get("session");
  const page = Math.max(0, Math.min(10_000, Number.parseInt(params.get("page") ?? "0", 10) || 0));
  const inWindow = (at: number) => at >= query.window.fromMs && at <= query.window.toMs;
  const filtered = (eventKind === "all" || eventKind !== null
    ? events.filter((event) => (eventKind === "all" || event.kind === eventKind) && inWindow(event.at) &&
      (moduleName === null || (event.kind === "file" && event.text.module === moduleName))).map((event) => eventRow(event))
    : viewMetric === "activity" ? activity : current.get(viewMetric) ?? [])
    .filter((entry) => {
      if (day !== null && localDayKey(entry.at, query.window.timeZone) !== day) return false;
      if (selectedHour === null && selectedWeekday === null) return true;
      const parts = formatter.formatToParts(entry.at);
      return (selectedHour === null || Number(parts.find((p) => p.type === "hour")?.value) === Number(selectedHour)) &&
        (selectedWeekday === null || parts.find((p) => p.type === "weekday")?.value === selectedWeekday);
    }).sort((a, b) => b.at - a.at || a.id.localeCompare(b.id));
  const agentSessions = of("session").filter((event) => inWindow(event.at)).sort((a, b) => b.at - a.at);
  const session = sessionId === null ? null : of("session").find((event) => event.id === sessionId) ?? null;
  const trace = session === null ? [] : events.filter((event) =>
    ("session" in event.text && event.text.session === session.id) ||
    (event.kind === "session" && event.text.parent === session.id))
    .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  const modelGroups = Map.groupBy(of("turn").filter((event) => inWindow(event.at)), (turn) => {
    const harness = sessionsById.get(turn.text.session ?? "")?.text.harness ?? turn.source;
    return JSON.stringify([harness, turn.text.model ?? "Unreported model"]);
  });
  const toolsPerSession = Map.groupBy(of("tool").filter((event) => inWindow(event.at) &&
    ["success", "failed"].includes(event.text.outcome ?? "")), (event) => event.text.session);
  const interventionsPerSession = Map.groupBy(of("intervention").filter((event) => inWindow(event.at)), (event) => event.text.session);
  const linksPerSession = Map.groupBy(of("attribution").filter((event) => event.text.outcome === "verified" &&
    prById.has(event.text.target ?? "")), (event) => event.text.session);
  const models = [...modelGroups].map(([key, turns]) => {
    const [harness, model] = JSON.parse(key) as [string, string];
    const cost = turns.flatMap((event) => event.numbers.estimatedUsd === undefined ? [] : [event.numbers.estimatedUsd]);
    const latency = turns.flatMap((event) => event.numbers.duration === undefined ? [] : [event.numbers.duration / 1000]);
    const ids = new Set(turns.map((turn) => turn.text.session).filter(Boolean));
    const tools = [...ids].flatMap((id) => toolsPerSession.get(id) ?? []);
    const links = [...ids].flatMap((id) => linksPerSession.get(id) ?? []);
    const paired = turns.filter((event) => event.numbers.estimatedUsd !== undefined && event.numbers.duration !== undefined);
    return { harness, model, pairedSamples: paired.length,
      pairedCost: percentile(paired.map((event) => event.numbers.estimatedUsd!).sort((a, b) => a - b), 0.5),
      pairedSeconds: percentile(paired.map((event) => event.numbers.duration! / 1000).sort((a, b) => a - b), 0.5),
      count: turns.length, sessions: ids.size, costSamples: cost.length, latencySamples: latency.length,
      medianCost: percentile(cost.sort((a, b) => a - b), 0.5), medianSeconds: percentile(latency.sort((a, b) => a - b), 0.5),
      tools: tools.length, failedTools: tools.filter((tool) => tool.text.outcome === "failed").length,
      interventions: [...ids].reduce((total, id) => total + (interventionsPerSession.get(id)?.length ?? 0), 0),
      outcomes: new Set(links.map((event) => event.text.target)).size };
  }).sort((a, b) => b.count - a.count).slice(0, 40);
  const dayRows = query.window.dayKeys.map((day) => {
    const dayStart = startOfLocalDayMs(day, query.window.timeZone);
    const dayEnd = Math.min(query.window.toMs, startOfLocalDayMs(addDaysToDayKey(day, 1), query.window.timeZone) - 1);
    const known = activityIds.slice(0, 3).map((kind) => scope.length > 0 && scope.every((repo) => {
      const entry = activitySource.get(`${kind}:${repo}`);
      return entry?.status === "complete" && entry.from !== null && entry.from <= dayStart && entry.through >= dayEnd;
    }));
    return { day, counts: points.get(day) ?? [0, 0, 0, 0],
      sourceKnown: known, known: points.has(day) || known.some(Boolean) && (historyFrom === null || dayStart >= historyFrom) };
  });
  const repoLabels = new Map(facts.repositories.map((repo) => [repo.key, repo.slug ?? repo.localPath?.split(/[/\\]/).at(-1) ?? repo.key]));
  const portfolio = projects.map((group) => ({
    ...group, counts: group.repositories.reduce((counts, repo) => counts.map((count, index) => count + (byRepo.get(repo)?.[index] ?? 0)), [0, 0, 0, 0]),
    lastActivity: Math.max(0, ...group.repositories.map((repo) => {
      const head = Date.parse(facts.repositories.find((entry) => entry.key === repo)?.headCommittedAt ?? "");
      return Math.max(lastByRepo.get(repo) ?? 0, head <= query.window.toMs ? head : 0);
    })) || null,
    wip: (current.get("wip") ?? []).filter((pull) => pull.repository !== null && group.repositories.includes(pull.repository)).length,
  }));
  const projectSeries = portfolio.filter((project) => sumCounts(project.counts) > 0)
    .sort((a, b) => sumCounts(b.counts) - sumCounts(a.counts)).slice(0, 10).map((project) => {
      const days = new Map<string, number>();
      for (const repo of project.repositories) for (const [day, count] of datesByRepo.get(repo) ?? []) {
        days.set(day, (days.get(day) ?? 0) + count);
      }
      return { id: project.id, name: project.name, days: dayRows.map((day) => days.get(day.day) ?? 0) };
    });
  const flows = new Map<string, number>();
  const addFlow = (from: string, target: string, amount: number) => {
    if (amount <= 0) return;
    const key = JSON.stringify([from, target]);
    flows.set(key, (flows.get(key) ?? 0) + amount);
  };
  const linkedPrs = (current.get("merges") ?? []).filter((entry) => entry.links?.length);
  addFlow("Tracked issues", "Linked PR merges", linkedPrs.length);
  addFlow("Tracked issues", "Linked commits", (current.get("commits") ?? []).filter((entry) => entry.links?.length).length);
  const mergeSha = new Map(facts.pullRequests.flatMap((entry) => entry.mergeCommitSha && entry.mergedAtMs !== null && entry.authoredByViewer
    ? [[`${entry.repositoryKey}:${entry.mergeCommitSha}`, `${entry.repositoryKey}#${entry.number}`] as const] : []));
  const linkedPrKeys = new Set(linkedPrs.map((entry) => entry.id));
  for (const deployment of deployments.filter((entry) => inWindow(entry.at))) {
    const merge = deployment.text.pullRequest ?? mergeSha.get(`${deployment.repository}:${deployment.text.sha ?? ""}`);
    if (merge && deployment.text.outcome !== "failed-before-release") addFlow(
      linkedPrKeys.has(merge) ? "Linked PR merges" : "Other PR merges", "Production deployments", 1);
  }
  for (const release of of("release").filter((entry) => inWindow(entry.at))) {
    const merge = release.text.pullRequest ?? mergeSha.get(`${release.repository}:${release.text.sha ?? ""}`);
    if (merge) addFlow(linkedPrKeys.has(merge) ? "Linked PR merges" : "Other PR merges", "Tagged releases", 1);
  }
  const closeDeltas = of("pull").flatMap((entry) => [
    [entry.at, 1] as const, ...(entry.numbers.closedAt === undefined ? [] : [[entry.numbers.closedAt, -1] as const]),
  ]).sort((left, right) => left[0] - right[0]);
  let deltaIndex = 0, opened = 0, closed = 0;
  const cumulative = dayRows.map((entry) => {
    const end = startOfLocalDayMs(addDaysToDayKey(entry.day, 1), query.window.timeZone);
    while (deltaIndex < closeDeltas.length && closeDeltas[deltaIndex]![0] < end && closeDeltas[deltaIndex]![0] <= query.window.toMs) {
      const [, delta] = closeDeltas[deltaIndex++]!;
      if (delta > 0) opened++;
      else closed++;
    }
    return { day: entry.day, opened, closed, wip: opened - closed };
  });
  const machineCounts = new Map<string, number>();
  for (const agent of agentSessions) {
    if (agent.text.machine) machineCounts.set(agent.text.machine, (machineCounts.get(agent.text.machine) ?? 0) + 1);
  }
  const sizes = of("size").filter((entry) => inWindow(entry.at) && entry.numbers.lines !== undefined);
  const inventorySeries = [...Map.groupBy(sizes, (entry) => JSON.stringify([entry.repository, entry.at])).values()].map((entries) => ({
    repository: entries[0]!.repository, at: entries[0]!.at,
    lines: entries.reduce((total, entry) => total + (entry.numbers.lines ?? 0), 0),
  })).sort((a, b) => a.at - b.at);
  const observedDays = dayRows.slice(0, -1).filter((entry) => entry.known);
  const observedCounts = observedDays.map((entry) => sumCounts(entry.counts)).sort((a, b) => a - b);
  const center = percentile(observedCounts, 0.5) ?? 0;
  const deviation = percentile(observedCounts.map((count) => Math.abs(center - count)).sort((a, b) => a - b), 0.5) ?? 0;
  const threshold = center + Math.max(5, 4 * deviation);
  const spikes = observedDays.length >= 14 ? observedDays.flatMap((entry) =>
    sumCounts(entry.counts) >= threshold ? [{ day: entry.day, observed: sumCounts(entry.counts) }] : [])
    .sort((a, b) => b.observed - a.observed).slice(0, 4) : [];
  const files = of("file").filter((entry) => inWindow(entry.at));
  const hotspots = [...Map.groupBy(files, (entry) => JSON.stringify([entry.repository, entry.text.module ?? entry.label])).values()].map((entries) => {
    const newest = entries.filter((entry) => entry.numbers.complexity !== undefined).sort((a, b) => b.at - a.at)[0] ?? entries[0]!;
    return { repository: newest.repository, module: newest.text.module ?? newest.label, complexity: newest.numbers.complexity ?? null,
      cyclomatic: newest.numbers.cyclomatic ?? null, complexFunctions: newest.numbers.complexFunctions ?? null,
      lines: newest.numbers.lines ?? null, changes: entries.reduce((total, entry) => total + (entry.numbers.changes ?? 0), 0),
      churn: entries.reduce((total, entry) => total + (entry.numbers.additions ?? 0) + (entry.numbers.deletions ?? 0), 0) };
  }).sort((a, b) => b.changes - a.changes || b.churn - a.churn);
  const dependencyScans = new Map(latest(of("dependencyScan").filter((scan) => scan.source === "github"), query.window.toMs)
    .map((scan) => [scan.repository, scan]));
  return {
    hosted, localAnalysis: false as boolean, window: query.window, previous: query.previous, sync: facts.collector.sync, historyFrom,
    catalog, values, coverage: cover, repositories: [...repoLabels].map(([key, label]) => ({ key, label, counts: byRepo.get(key) ?? [0, 0, 0, 0] })),
    projects: portfolio.map((entry) => ({
      ...entry, idleDays: entry.lastActivity === null ? null : Math.floor((query.window.toMs - entry.lastActivity) / DAY),
    })), projectSeries, spikes, cumulative, pullSamples: of("pull").length,
    flows: [...flows].map(([key, value]) => {
      const [source, target] = JSON.parse(key) as [string, string];
      return { source, target, value };
    }),
    machines: [...machineCounts].map(([machine, sessions]) => ({ machine, sessions })),
    daily: dayRows, hour: [...byHour].map(([key, value]) => ({ key, value })),
    evidence: { metric: metricMap.get(viewMetric) ?? null, total: filtered.length, page, rows: filtered.slice(page * 40, page * 40 + 40) },
    recent: activity.sort((a, b) => b.at - a.at || a.id.localeCompare(b.id)).slice(0, 12),
    sessions: agentSessions.slice(page * 40, page * 40 + 40), sessionCount: agentSessions.length, session,
    trace: trace.slice(page * 200, page * 200 + 200), traceCount: trace.length, models,
    code: { history: inventorySeries, hotspots: hotspots.slice(0, 100), languages: latest(of("size"), query.window.toMs),
      dependencies: latestDependencies(of("dependency"), query.window.toMs, dependencyScans).slice(0, 100),
      edges: latestDependencies(of("edge"), query.window.toMs, dependencyScans).slice(0, 150) },
    milestones: of("milestone").filter((event) => inWindow(event.at)).sort((a, b) => b.at - a.at).slice(0, 30),
    releases: of("release").filter((event) => inWindow(event.at)).sort((a, b) => b.at - a.at).slice(0, 30),
    quota: of("quota").filter((event) => inWindow(event.at)).sort((a, b) => b.at - a.at).slice(0, 6),
  };
}
const sumCounts = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);
export type Analytics = ReturnType<typeof buildAnalytics>;
