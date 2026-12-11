import { showApprovals } from "../approvals.ts";
import { localDayKey } from "../../domain/time.ts";
import { activityIds, palettes, type Analytics, type Observation, type View } from "../../intelligence/analytics.ts";
import type { Coverage } from "../../intelligence/evidence.ts";
import { displayMetric, evidenceCsv, renderReport, reportTypes, type ReportType } from "../../intelligence/reports.ts";
import { activityNames, chart, clearCharts, cumulativeFlow, deliveryTrend, distribution, flowMap, hourChart, projectStream, repositoryMap, scatter, waterfall } from "./charts.ts";

const paths = {
  overview: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
  delivery: "M3 18h18M4 14l5-6 4 4 7-8M16 4h4v4",
  portfolio: "M3 6h6l2 2h10v11H3zM3 12h18",
  agents: "M4 6h16v13H4zM9 3h6m-3 0v3M8 11h1m6 0h1M9 15h6M2 10v5m20-5v5",
  codebase: "M8 6 2 12l6 6m8-12 6 6-6 6m-2-15-4 18",
  reports: "M5 3h10l4 4v14H5zM14 3v5h5M8 12h8m-8 4h8",
  wrapped: "M12 2v20M2 12h20M5 5l14 14m0-14L5 19",
  sources: "M3 7c0-3 18-3 18 0s-18 3-18 0m0 0v10c0 3 18 3 18 0V7M3 12c0 3 18 3 18 0",
};
const views: Record<View, { title: string; description: string }> = {
  overview: { title: "Engineering overview", description: "Track development, reviews, and completed work across your repositories." },
  delivery: { title: "Delivery intelligence", description: "Follow pull requests through review, CI, and production delivery." },
  portfolio: { title: "Project portfolio", description: "See where work lands, how projects compare, and which repositories carry the backlog." },
  agents: { title: "Agent intelligence", description: "Explore coding sessions, usage, and explicitly linked delivery outcomes." },
  codebase: { title: "Codebase intelligence", description: "Inspect code churn, module hotspots, dependency evidence, and test results." },
  reports: { title: "Engineering reports", description: "Generate engineering updates from the same evidence that drives your workspace." },
  wrapped: { title: "Engineering year in review", description: "Explore a year of engineering activity and revisit the work behind it." },
  sources: { title: "Sources & coverage", description: "See what was collected, where it came from, and which records are available." },
};
const navNames: Record<View, string> = { overview: "Overview", delivery: "Delivery", portfolio: "Portfolio", agents: "AI agents",
  codebase: "Codebase", reports: "Reports", wrapped: "Year in review", sources: "Sources" };

type Child = Node | string | null | undefined;
function node<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", ...children: Child[]): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className) element.className = className;
  for (const child of children) if (child !== null && child !== undefined) element.append(child);
  return element;
}
const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const sum = (values: readonly number[]) => values.reduce((count, value) => count + value, 0);
const dateText = (value: number, zone = "UTC") => new Intl.DateTimeFormat("en", { timeZone: zone, month: "short", day: "numeric" }).format(value);
const longDate = (value: number, zone = "UTC") => new Intl.DateTimeFormat("en", { timeZone: zone, dateStyle: "medium", timeStyle: "short" }).format(value);
const formatInt = new Intl.NumberFormat("en");
const text = (value: unknown) => value === null || value === undefined ? "—" : String(value);
let params = new URLSearchParams();
let current: Analytics | undefined;
let active: View = "overview";
let controller: AbortController | undefined;
let dialogController: AbortController | undefined;
let reportType: ReportType = "weekly";
let distributionId = "mergeTime";
const dialog = byId<HTMLDialogElement>("details");
const publicPreview = location.pathname.replace(/\/$/, "") === "/preview";
const workspacePath = publicPreview ? "/preview" : "/";
const intelligenceEndpoint = publicPreview ? "/api/preview" : "/api/intelligence";
const defaultDays = publicPreview ? "90" : "30";
const savedViewsKey = publicPreview ? "overview-preview-saved-views" : "overview-saved-views";
const activityColors = ["var(--mint)", "var(--cyan)", "var(--peach)", "var(--rose)"];
const periodFormat = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const monthFormat = new Intl.DateTimeFormat("en", { month: "short", timeZone: "UTC" });
const monthYearFormat = new Intl.DateTimeFormat("en", { month: "short", year: "numeric", timeZone: "UTC" });
const periodDate = (day: string) => new Date(`${day}T00:00:00Z`);

function periodLabel(from: string, through: string): string {
  return periodFormat.formatRange(periodDate(from), periodDate(through));
}

function workspaceToday(): string {
  const capture = publicPreview && current?.sync.lastRunAt ? Date.parse(current.sync.lastRunAt) : Date.now();
  return localDayKey(capture, current?.window.timeZone);
}

function svg(view: View): SVGSVGElement {
  const graphic = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  graphic.setAttribute("viewBox", "0 0 24 24");
  graphic.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(graphic.namespaceURI, "path");
  path.setAttribute("d", paths[view]);
  graphic.append(path);
  return graphic;
}
function button(label: string, action: () => void, className = "action"): HTMLButtonElement {
  const control = node("button", className, label);
  control.type = "button";
  control.addEventListener("click", action);
  return control;
}
function safeLink(label: string, href: string | null): Child {
  if (!href) return label;
  try {
    const url = new URL(href);
    if (url.protocol !== "https:") return label;
    const link = node("a", "", label);
    link.href = url.toString();
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    return link;
  } catch { return label; }
}
function navigate(changes: Record<string, string | null>): void {
  const query = new URLSearchParams(params);
  for (const [key, value] of Object.entries(changes)) {
    if (value === null) query.delete(key);
    else query.set(key, value);
  }
  location.hash = query.toString();
}
function panel(title: string, subtitle: string, ...children: Child[]): HTMLElement {
  const heading = node("h2", "", title);
  const head = node("div", "panel-head", node("div", "", heading, subtitle ? node("p", "", subtitle) : null));
  return node("section", "panel", head, node("div", "panel-body", ...children));
}
function empty(title: string, detail: string): HTMLElement {
  return node("div", "no-data", node("strong", "", title), node("span", "", detail));
}
function table(headers: string[], rows: Child[][], caption?: string, options: {
  numeric?: readonly number[]; stackOnMobile?: boolean; scrollLabel?: string;
} = {}): HTMLElement {
  const { numeric = [], stackOnMobile = false } = options;
  const header = node("tr", "", ...headers.map((name, index) => {
    const cell = node("th", numeric.includes(index) ? "number" : "", name);
    cell.scope = "col";
    return cell;
  }));
  const bodyRows = rows.map((cells) => node("tr", "", ...cells.map((cell, index) => {
    if (stackOnMobile && index === 0) {
      const heading = node("th", "row-heading", cell);
      heading.scope = "row";
      return heading;
    }
    const isNumber = numeric.includes(index);
    const label = stackOnMobile ? node("span", "mobile-column-label", headers[index]) : null;
    label?.setAttribute("aria-hidden", "true");
    return node("td", isNumber ? "number" : "", label, cell);
  })));
  const element = node("table", "", caption ? node("caption", "", caption) : null, node("thead", "", header),
    node("tbody", "", ...bodyRows));
  if (stackOnMobile) {
    // Preserve table navigation in browsers that drop native roles when table elements use grid.
    element.setAttribute("role", "table");
    for (const group of element.querySelectorAll("thead, tbody")) group.setAttribute("role", "rowgroup");
    for (const row of element.rows) row.setAttribute("role", "row");
    for (const cell of element.querySelectorAll("th, td")) cell.setAttribute("role",
      cell.matches("[scope=row]") ? "rowheader" : cell.matches("th") ? "columnheader" : "cell");
  }
  const wrapper = node("div", "table-wrap", element);
  if (options.scrollLabel) {
    wrapper.tabIndex = 0;
    wrapper.setAttribute("role", "region");
    wrapper.setAttribute("aria-label", options.scrollLabel);
  }
  return wrapper;
}
function picker(label: string, entries: readonly { key: string; label: string }[], selected: string | null, change: (key: string) => void,
  id?: string): HTMLLabelElement {
  const select = node("select");
  select.setAttribute("aria-label", label);
  if (id) select.id = id;
  for (const entry of entries) {
    const option = node("option", "", entry.label);
    option.value = entry.key;
    select.append(option);
  }
  select.value = selected ?? "";
  if (select.selectedIndex < 0) select.selectedIndex = 0;
  select.addEventListener("change", () => change(select.value));
  return node("label", "filter-field filter-select", label, select);
}
function setDialog(title: string, ...children: Child[]): void {
  byId("dialog-title").textContent = title;
  byId("dialog-body").replaceChildren(...children.filter((child): child is Node | string => child !== null && child !== undefined));
  if (!dialog.open) dialog.showModal();
}
function download(name: string, data: string, mime: string): void {
  const anchor = node("a");
  const url = URL.createObjectURL(new Blob([data], { type: mime }));
  anchor.download = name;
  anchor.href = url;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function repoLabel(data: Analytics, key: string | null): string {
  return key === null ? "—" : data.repositories.find((repo) => repo.key === key)?.label ?? key;
}
function evidenceTable(data: Analytics, rows: readonly Observation[]): HTMLElement {
  const records = table(["Date", "Evidence", "Repository", "Source", "Value", "Linked records"],
    rows.map((entry) => [node("time", "", longDate(entry.at, data.window.timeZone)),
      safeLink(entry.label, entry.url), repoLabel(data, entry.repository), entry.source, displayMetric(entry.value, data.evidence.metric?.unit ?? "count"),
      entry.links?.join(", ") ?? "—"]), undefined, { numeric: [4], scrollLabel: "Evidence records" });
  records.classList.add("evidence-table");
  return records;
}
function pageControls(page: number, count: number, size: number, select: (page: number) => void): HTMLElement {
  const previous = button("Previous", () => select(page - 1));
  const next = button("Next", () => select(page + 1));
  previous.disabled = page === 0;
  next.disabled = (page + 1) * size >= count;
  return node("div", "pagination", node("span", "result-count", count <= size ?
    `${formatInt.format(count)} ${count === 1 ? "record" : "records"}` :
    `${formatInt.format(page * size + 1)}–${formatInt.format(Math.min(count, (page + 1) * size))} of ${formatInt.format(count)}`),
  count > size ? node("div", "pagination-actions", previous, next) : null);
}
function evidenceBody(data: Analytics, select: (page: number) => void): Child[] {
  const evidence = data.evidence;
  return [
    evidence.metric ? node("p", "muted", evidence.metric.definition) : null,
    evidence.rows.length ? evidenceTable(data, evidence.rows) : empty("No records in this selection", "Expand the range or check source coverage."),
    evidence.rows.length ? node("div", "evidence-footer", pageControls(evidence.page, evidence.total, 40, select),
      button("Export this page as CSV", () => download("overview-evidence.csv", evidenceCsv(evidence.rows), "text/csv;charset=utf-8"))) : null,
  ];
}
async function inspect(options: Record<string, string>, page = 0): Promise<void> {
  if (byId("content").inert || new URLSearchParams(location.hash.slice(1)).toString() !== params.toString()) return;
  const request = new URLSearchParams(params);
  if (active !== "agents") for (const key of ["harness", "model"]) request.delete(key);
  for (const key of ["metric", "day", "kind", "hour", "weekday", "session", "page", "module"]) request.delete(key);
  for (const [key, value] of Object.entries(options)) request.set(key, value);
  request.set("page", String(page));
  dialogController?.abort();
  const abort = new AbortController();
  dialogController = abort;
  setDialog("Evidence", node("p", "muted", "Reading evidence…"));
  try {
    const response = await fetch(`${intelligenceEndpoint}?${request}`, { signal: abort.signal });
    if (!response.ok) throw new Error("Evidence could not be read.");
    const data = await response.json() as Analytics;
    if (abort.signal.aborted) return;
    setDialog(data.evidence.metric?.title ?? (options.day ? `Activity on ${options.day}` : "Evidence records"),
      ...evidenceBody(data, (selected) => { void inspect(options, selected); }));
  } catch (error) {
    if (!abort.signal.aborted) setDialog("Evidence unavailable", node("p", "muted", error instanceof Error ? error.message : "Could not read records."));
  }
}

function cards(data: Analytics, ids: readonly string[]): HTMLElement {
  const strip = node("div", "metric-strip");
  for (const [index, id] of ids.entries()) {
    const value = data.values[id];
    const metric = data.catalog.find((item) => item.id === id);
    if (!value || !metric) continue;
    const control = button("", () => { void inspect({ metric: id }); }, "metric");
    const prior = value.previous;
    const delta = value.value !== null && prior !== null && prior > 0 && metric.unit !== "percent"
      ? (value.value - prior) / prior * 100 : null;
    const state = value.value === null ? "Unavailable" : metric.evidence === "estimated" ? "Estimated" :
      value.quality === "complete" ? "Complete coverage" : metric.evidence === "inferred" ? "Inferred" : "Observed";
    const arrow = node("span", "metric-arrow");
    arrow.setAttribute("aria-hidden", "true");
    control.append(node("span", "metric-name", metric.title), node("strong", "metric-value", displayMetric(value.value, metric.unit)),
      node("span", "metric-meta", node("i", "metric-dot"), state,
        delta !== null ? node("span", "change", `${delta >= 0 ? "+" : ""}${Math.round(delta)}% vs prior`) :
          prior !== null ? node("span", "", `Prior ${displayMetric(prior, metric.unit)}`) : null),
      arrow);
    control.style.setProperty("--series", activityColors[index % 4] ?? "var(--mint)");
    control.dataset.available = String(value.value !== null);
    control.title = metric.definition;
    strip.append(control);
  }
  return strip;
}
function catalogTable(data: Analytics, ids: readonly string[]): HTMLElement {
  const metrics = table(["Metric", "Current", "Prior", "Samples", "Coverage"], ids.flatMap((id) => {
    const metric = data.catalog.find((entry) => entry.id === id);
    const value = data.values[id];
    if (!metric || !value) return [];
    return [[button(metric.title, () => { void inspect({ metric: id }); }, "metric-link"),
      value.value === null ? node("span", "missing-value", "—") : displayMetric(value.value, metric.unit),
      displayMetric(value.previous, metric.unit),
      formatInt.format(value.count), coveragePill(value.quality)]];
  }), undefined, { numeric: [1, 2, 3], stackOnMobile: true });
  metrics.classList.add("metric-table");
  return metrics;
}
function dailyLegend(): HTMLElement {
  return node("div", "legend", ...activityNames.map((name, index) => {
    const mark = node("i");
    mark.style.setProperty("--series", activityColors[index] ?? "var(--mint)");
    return node("span", "", mark, name);
  }));
}
function dailyTable(data: Analytics): void {
  setDialog("Daily engineering activity", table(["Day", ...activityNames], data.daily.map((day) =>
    [button(day.day, () => { void inspect({ day: day.day }); }, "plain"), ...day.counts.map((count, index) => count > 0 || day.sourceKnown[index] ? text(count) : "—")])));
}
function calendar(data: Analytics): HTMLElement {
  const grid = node("div", "calendar");
  grid.setAttribute("role", "group");
  grid.setAttribute("aria-label", "Activity calendar");
  const start = periodDate(data.daily[0]?.day ?? data.window.startDayKey);
  const leadingDays = (start.getUTCDay() + 6) % 7;
  const weeks = Math.ceil((data.daily.length + leadingDays) / 7);
  const months = new Set<number>();
  const max = Math.max(1, ...data.daily.map((day) => sum(day.counts)));
  for (const [index, day] of data.daily.entries()) {
    const column = Math.floor((leadingDays + index) / 7) + 1;
    const row = (leadingDays + index) % 7 + 2;
    if ((index === 0 || day.day.endsWith("-01")) && !months.has(column)) {
      months.add(column);
      const month = node("span", "calendar-month", monthFormat.format(periodDate(day.day)));
      month.style.gridColumn = String(column);
      month.setAttribute("aria-hidden", "true");
      grid.append(month);
    }
    const count = sum(day.counts);
    const cell = button("", () => { void inspect({ day: day.day }); }, "day");
    const accessible = `${day.day}, ${!day.known ? "no coverage" : `${count} observed events`}`;
    cell.title = accessible;
    cell.setAttribute("aria-label", accessible);
    cell.dataset.level = !day.known ? "?" : String(count === 0 ? 0 : Math.max(1, Math.ceil(4 * Math.sqrt(count / max))));
    cell.style.gridColumn = String(column);
    cell.style.gridRow = String(row);
    grid.append(cell);
  }
  const weekdays = node("div", "calendar-weekdays", ...["", "Mon", "", "Wed", "", "Fri", "", ""].map((label) => node("span", "", label)));
  weekdays.setAttribute("aria-hidden", "true");
  const key = node("div", "calendar-key", node("span", "", "Less"), ...["0", "1", "2", "3", "4"].map((level) => {
    const tile = node("i", "day");
    tile.dataset.level = level;
    tile.setAttribute("aria-hidden", "true");
    return tile;
  }), node("span", "", "More"));
  const unknown = node("i", "day");
  unknown.dataset.level = "?";
  unknown.setAttribute("aria-hidden", "true");
  const figure = node("div", "calendar-figure",
    node("div", "calendar-plot", weekdays, node("div", "calendar-scroll", grid)),
    node("div", "calendar-meta", node("span", "", periodLabel(data.window.startDayKey, data.window.endDayKey)),
      node("div", "calendar-legend", key, node("span", "calendar-key", unknown, "No coverage"))));
  figure.style.setProperty("--weeks", String(Math.max(weeks, 1)));
  return figure;
}
function stream(data: Analytics): HTMLElement {
  if (!data.recent.length) return empty("No recorded activity", "Add a repository and sync it, or select a wider window.");
  return node("div", "stream-list", ...data.recent.slice(0, 8).map((entry) => {
    const mark = node("span", "stream-icon");
    mark.dataset.activity = entry.metric;
    mark.style.setProperty("--series", activityColors[entry.index] ?? "var(--mint)");
    mark.setAttribute("aria-hidden", "true");
    return node("div", "stream-entry", mark, node("div", "", node("b", "", safeLink(entry.label, entry.url)),
      node("small", "", `${activityNames[entry.index]} · ${repoLabel(data, entry.repository)}`)),
    node("time", "", dateText(entry.at, data.window.timeZone)));
  }));
}

function overview(data: Analytics): Child[] {
  const trend = node("div", "chart");
  const hours = node("div", "chart small");
  const chartAvailable = data.daily.some((day) => day.known);
  if (chartAvailable) deliveryTrend(trend, data, (day) => { void inspect({ day }); });
  if (data.hour.length) hourChart(hours, data, (weekday, hour) => { void inspect({ weekday, hour: String(hour) }); });
  const changes = activityIds.flatMap((id) => {
    const metric = data.catalog.find((entry) => entry.id === id);
    const value = data.values[id];
    if (!metric || value?.value == null || value.previous == null ||
      Math.abs(value.value - value.previous) < Math.max(3, value.previous * 0.3)) return [];
    return [button(`${metric.title} ${value.value > value.previous ? "rose" : "fell"} from ${value.previous} to ${value.value}`,
      () => { void inspect({ metric: id }); }, "plain")];
  });
  return [
    cards(data, activityIds),
    node("div", "freshness", node("span", "live-dot"), node("span", "",
      data.sync.lastRunAt ? `Last collection ${longDate(Date.parse(data.sync.lastRunAt), data.window.timeZone)}`
        : "Collection freshness unavailable"), button("Source coverage", () => navigate({ view: "sources" }), "plain"),
      button("Weekly recap", () => {
        reportType = "weekly";
        navigate({ view: "reports", days: "7", from: null, to: null, page: null, day: null, metric: null });
      }, "plain")),
    node("div", "split", panel("Activity trend", "Observed engineering events by local calendar day",
      dailyLegend(), chartAvailable ? trend : empty("Activity trend unavailable", "Sync a configured repository to start collecting Git and GitHub records."),
      button("Daily data", () => dailyTable(data), "plain")),
    panel("Recent work", "Latest activity with source evidence", stream(data),
      button("Browse evidence", () => { void inspect({}); }, "plain"))),
    node("div", "split", panel("Activity calendar", "Select a day to inspect its source records", calendar(data)),
      panel("Hour of week", `Local time · ${data.window.timeZone}`,
        data.hour.length ? hours : empty("No observed activity in this range", "Hourly patterns appear after collection."),
        data.hour.length ? button("Hourly data", () => setDialog("Hourly activity", table(["Weekday", "Hour", "Observed"], data.hour.map((entry) => {
          const [weekday = "", hour = ""] = entry.key.split(":");
          return [weekday, button(hour, () => { void inspect({ weekday, hour }); }, "plain"), text(entry.value)];
        }))), "plain") : null)),
    changes.length || data.spikes.length ? panel("Significant changes", "Period changes and unusually active days among observed records",
      changes.length ? node("div", "row-actions", ...changes) : null,
      data.spikes.length ? table(["Day", "Observed events"], data.spikes.map((spike) => [
        button(spike.day, () => { void inspect({ day: spike.day }); }, "plain"), text(spike.observed),
      ])) : null) : null,
    panel("Repository activity", "Compare observed volume and filter to a repository", repositoryTable(data)),
    params.has("metric") ? panel("Report evidence", "Records linked from the selected metric", ...evidenceBody(data,
      (page) => navigate({ page: String(page) }))) : null,
  ];
}
function repositoryTable(data: Analytics): HTMLElement {
  return data.repositories.length ? table(["Repository", ...activityNames],
    [...data.repositories].sort((a, b) => sum(b.counts) - sum(a.counts)).map((repo) => [
      button(repo.label, () => navigate({ repository: repo.key, page: null }), "plain"),
      ...repo.counts.map((value) => value === 0 ? "—" : text(value)),
    ]), undefined, { numeric: [1, 2, 3, 4], scrollLabel: "Repository comparison" }) :
    empty("No repositories discovered", "Run overview repo add <path> and overview sync.");
}

function delivery(data: Analytics): Child[] {
  const dora = ["deploymentFrequency", "changeLead", "changeFail", "recovery", "rework"];
  const lifecycle = ["mergeTime", "firstReview", "reviewRounds", "wip", "backlog", "issueCycle", "linearActiveCycle", "githubIssueCycle", "openIssueAge", "reopened"];
  const ci = ["ciRuns", "ciFailure", "ciQueue", "ciDuration", "releases"];
  const choices = ["mergeTime", "firstReview", "backlog", "issueCycle", "ciQueue", "ciDuration", "changeLead", "recovery"];
  const selected = data.values[distributionId];
  const graph = node("div", "chart tall");
  if (selected?.histogram.length) distribution(graph, data, distributionId, () => { void inspect({ metric: distributionId }); });
  const flow = node("div", "chart tall");
  if (data.pullSamples) cumulativeFlow(flow, data, () => { void inspect({ metric: "wip" }); });
  const milestones = [...data.milestones, ...data.releases].sort((a, b) => b.at - a.at);
  const measure = picker("Measure", choices.map((key) => ({ key, label: data.catalog.find((item) => item.id === key)?.title ?? key })),
    distributionId, (key) => { distributionId = key; render(data); }, "cycle-measure");
  const flowKey = node("div", "legend", ...["Closed", "In progress"].map((label, index) => {
    const swatch = node("i");
    swatch.style.setProperty("--series", activityColors[index]!);
    return node("span", "", swatch, label);
  }));
  const cycle = panel("Cycle time distribution", "Elapsed time for observed events",
    selected?.histogram.length ? graph : empty("No duration samples", "Duration requires both endpoints from the source."),
    selected?.histogram.length ? node("div", "row-actions", ...(["p50", "p75", "p90"] as const).map((key) =>
      node("span", "tag", `${key.toUpperCase()} ${displayMetric(selected[key], "hours")}`))) : null);
  cycle.firstElementChild!.append(measure);
  const cumulative = panel("Cumulative pull request flow", "Observed PR cohort by close state",
    data.pullSamples ? flow : empty("No PR lifecycle evidence", "Sync GitHub delivery data to reconstruct this flow."),
    data.pullSamples ? button("Flow data", () => setDialog("Cumulative pull request flow",
      node("p", "muted", "Reopen history can be incomplete."), table(["Day", "Opened", "Closed", "In progress"], data.cumulative.map((entry) =>
        [entry.day, text(entry.opened), text(entry.closed), text(entry.wip)]), undefined, { numeric: [1, 2, 3] })), "plain") : null);
  if (data.pullSamples) cumulative.firstElementChild!.append(flowKey);
  return [
    cards(data, ["merges", "mergeTime", "firstReview", "wip"]),
    node("div", selected?.histogram.length && data.pullSamples ? "split even chart-pair" : "split even", cycle, cumulative),
    panel("Pull requests & issues", "Lifecycle and backlog evidence", catalogTable(data, lifecycle)),
    node("div", "split even",
      panel("DORA metrics", "Production deployments and linked incident evidence", catalogTable(data, dora)),
      panel("Continuous integration", "Completed workflow attempts and change delivery", catalogTable(data, ci))),
    panel("Release & milestone timeline", "Events recorded by integrations", milestones.length ? table(["Date", "Evidence", "Type"], milestones.map((entry) =>
      [dateText(entry.at, data.window.timeZone), safeLink(entry.label, entry.url), entry.kind])) :
      empty("No releases or milestones in view", "Enable GitHub delivery collection and sync the repository.")),
  ];
}

function portfolio(data: Analytics): Child[] {
  const graph = node("div", "chart tall");
  const repositories = data.repositories.filter((item) => sum(item.counts) > 0);
  const onlyRepository = repositories.length === 1 ? repositories[0] : undefined;
  if (repositories.length > 1) repositoryMap(graph, data, (repository) => navigate({ repository, page: null }));
  const river = node("div", "chart");
  const links = node("div", "chart");
  if (data.projectSeries.length) projectStream(river, data, (project) => navigate({ project, repository: null, page: null }));
  if (data.flows.length) flowMap(links, data);
  const work = table(["Project", "Type", "Activity", "Last activity", "Open PRs"], data.projects.map((project) => [
    button(project.name, () => navigate({ project: project.id, repository: null, page: null }), "metric-link"),
    project.category === "open-source" ? "Open source" : project.category.charAt(0).toUpperCase() + project.category.slice(1),
    sum(project.counts) ? text(sum(project.counts)) : "—", project.lastActivity ? dateText(project.lastActivity, data.window.timeZone) : "—",
    project.wip ? text(project.wip) : "—",
  ]), undefined, { numeric: [2, 4], stackOnMobile: true });
  work.classList.add("project-table");
  return [
    node("div", "split", panel(onlyRepository ? "Repository activity" : "Repository treemap", onlyRepository ? "Observed events in this selection" : "Tile area represents observed engineering events",
      onlyRepository ? node("div", "repository-summary",
        button(onlyRepository.label, () => navigate({ repository: onlyRepository.key, page: null }), "metric-link"),
        node("dl", "repository-breakdown", ...activityNames.map((name, index) => node("div", "",
          node("dt", "", name), node("dd", "", onlyRepository.counts[index] ? formatInt.format(onlyRepository.counts[index]) : "—"))))) :
        repositories.length ? graph : empty("No project activity recorded", "Projects appear when configured repositories contribute evidence.")),
    panel("Work by project", "Filter the workspace to a project", data.projects.length ? work :
      empty("No projects configured", "Add repositories or define multi-repository projects in your config."))),
    panel(data.projectSeries.length > 1 ? "Project activity stream" : "Project activity", "Recorded events by day",
      data.projectSeries.length ? river : empty("No project activity in this range", "Select a project with observed development history."),
      data.projectSeries.length ? button("Stream data", () => setDialog("Daily project activity",
        table(["Day", ...data.projectSeries.map((entry) => entry.name)], data.daily.map((entry, index) =>
          [entry.day, ...data.projectSeries.map((project) => project.days[index] ? text(project.days[index]) : "—")]))), "plain") : null),
    panel("Project maintenance", "Latest observed activity or tracked branch head and current PR backlog",
      data.projects.length ? table(["Project", "Days since activity", "Open PRs"], [...data.projects].sort((a, b) =>
        (b.idleDays ?? -1) - (a.idleDays ?? -1)).map((project) =>
        [button(project.name, () => navigate({ project: project.id, repository: null }), "plain"),
          text(project.idleDays), project.wip ? text(project.wip) : "—"]), undefined, { numeric: [1, 2], scrollLabel: "Project maintenance" }) :
        empty("No project maintenance evidence", "Add and sync projects to see their latest observed activity.")),
    onlyRepository && data.repositories.length === 1 ? null :
      panel("Repository comparison", "Repository evidence in the selected window", repositoryTable(data)),
    panel("Delivery connections", "Explicit issue links from commit subjects, PR titles, branches, and squash merges",
      data.flows.length ? node("div", "split even", links, table(["From", "To", "Links"], data.flows.map((entry) =>
        [entry.source, entry.target, text(entry.value)]))) :
        empty("No linked activity in this range", "Connect issues through commit subjects or PR titles, and provide deployment SHAs."),
      data.recent.some((entry) => entry.links?.length) ? stream({ ...data, recent: data.recent.filter((entry) => entry.links?.length) }) : null,
      button("Browse merged work", () => { void inspect({ metric: "merges" }); }, "plain")),
  ];
}

function agents(data: Analytics): Child[] {
  const totals = cards(data, ["sessions", "turns", "estimatedUsd", "outcomes"]);
  if (publicPreview && data.sessionCount === 0 && !data.models.length) return [totals,
    panel("Agent telemetry", "", empty("Agent telemetry is unavailable in this preview",
      "This snapshot contains public GitHub evidence. Agent sessions are collected from your local coding tools."),
      button("View source coverage", () => navigate({ view: "sources" }), "action"))];
  const efficiency = node("div", "chart tall");
  const points = data.models.flatMap((model) => model.pairedCost === null || model.pairedSeconds === null ? [] : [{
    name: `${model.model} · ${model.harness}`, value: [model.pairedCost, model.pairedSeconds, model.pairedSamples] as [number, number, number],
    key: JSON.stringify([model.harness, model.model]),
  }]);
  if (points.length) scatter(efficiency, "API-equivalent cost versus provider response latency. Bubble size represents observed samples.",
    ["Median USD per response", "Median seconds"], points, (key) => {
      const [harness, model] = JSON.parse(key) as [string, string];
      navigate({ harness, model, page: null });
    }, true);
  const session = data.session;
  const execution = node("div", "chart tall");
  if (data.trace.length) waterfall(execution, data);
  const trace = session !== null ? table(["Recorded time", "Event", "Model or tool", "Elapsed", "Outcome"], data.trace.map((event) => [
    longDate(event.at, data.window.timeZone), event.label,
    "model" in event.text ? text(event.text.model) : "category" in event.text ? text(event.text.category) : "—",
    "duration" in event.numbers && event.numbers.duration !== undefined ? displayMetric(event.numbers.duration / 3_600_000, "hours") : "—",
    "outcome" in event.text ? text(event.text.outcome) : "—",
  ])) : null;
  return [
    totals,
    session ? panel("Session trace", `${session.text.harness ?? session.source} · ${longDate(session.at, data.window.timeZone)} · ${repoLabel(data, session.repository)}`,
      button("Clear session", () => navigate({ session: null, page: null })), data.trace.length ? execution : null, trace,
      pageControls(data.evidence.page, data.traceCount, 200, (page) => navigate({ page: String(page) }))) : null,
    panel("Model efficiency", "Observed API-equivalent cost and latency · comparable samples depend on task mix",
      points.length ? efficiency : empty("Cost and latency pairs unavailable", "Collect model timings and pricing evidence to compare these dimensions.")),
    panel("Sessions", "Select a session to inspect the recorded execution trace",
      data.sessions.length ? table(["Started", "Harness", "Model", "Repository", "Machine", "Duration"],
        data.sessions.map((entry) => [
          button(longDate(entry.at, data.window.timeZone), () => navigate({ session: entry.id, page: null }), "plain"),
          entry.text.harness ?? entry.source, text(entry.text.model), repoLabel(data, entry.repository), text(entry.text.machine),
          entry.numbers.finishedAt !== undefined ? displayMetric((entry.numbers.finishedAt - entry.at) / 3_600_000, "hours") : "—",
        ])) : empty("No session evidence in this window", "Enable a local agent collector in overview.config.json and run overview sync."),
      data.sessionCount ? pageControls(data.evidence.page, data.sessionCount, 40, (page) => navigate({ session: null, page: String(page) })) : null),
    panel("Model and harness comparison", "Samples overlap across models in multi-model sessions. Cost and latency reflect observed evidence.",
      data.models.length ? table(["Model", "Harness", "Responses", "API cost samples", "Latency samples", "Tool failures", "Interventions", "Linked merges"],
        data.models.map((model) => [
          button(model.model, () => navigate({ model: model.model, harness: model.harness, page: null }), "plain"),
          model.harness, text(model.count), `${displayMetric(model.medianCost, "usd")} · n=${model.costSamples}`,
          `${model.medianSeconds === null ? "—" : model.medianSeconds.toFixed(1) + " s"} · n=${model.latencySamples}`,
          model.tools ? `${model.failedTools}/${model.tools}` : "—", model.interventions ? text(model.interventions) : "—",
          model.outcomes ? text(model.outcomes) : "—",
        ])) : empty("No comparable responses", "Model comparisons appear after local usage records are collected.")),
    panel("Usage & autonomy", "Observed token accounting, tool outcomes, and interventions",
      catalogTable(data, ["input", "output", "cached", "reasoning", "modelLatency", "sessionDuration", "peakConcurrency", "toolFailure", "interventions", "compactions", "actualUsd", "costOutcome"])),
    data.machines.length ? panel("Machine activity", "Sessions grouped by pseudonymous machine ID",
      table(["Machine", "Observed sessions"], data.machines.map((entry) => [entry.machine.slice(0, 12), text(entry.sessions)]))) : null,
    data.quota.length ? panel("Observed subscription usage", "Provider snapshots", table(["Provider", "Window", "Used", "Reset"],
      data.quota.map((entry) => [entry.source, text(entry.text.category), displayMetric(entry.numbers.usedPercent ?? null, "percent"),
        entry.numbers.resetAt ? longDate(entry.numbers.resetAt, data.window.timeZone) : "—"]))) : null,
  ];
}

function inspectModule(module: string, repository: string | null): void {
  void inspect({ kind: "file", module, ...(repository === null ? {} : { repository }) });
}
function moduleTable(data: Analytics, modules: Analytics["code"]["hotspots"]): HTMLElement {
  return table(["Module", "Repository", "Changes", "Churn", "Code lines", "scc complexity", "Max cyclomatic", "Functions ≥15"], modules.map((entry) => [
    button(entry.module, () => inspectModule(entry.module, entry.repository), "metric-link"), repoLabel(data, entry.repository),
    text(entry.changes), text(entry.churn), text(entry.lines), text(entry.complexity), text(entry.cyclomatic), text(entry.complexFunctions),
  ]), undefined, { numeric: [2, 3, 4, 5, 6, 7], scrollLabel: "Frequently changed modules" });
}
function codebase(data: Analytics): Child[] {
  const hotspot = node("div", "chart tall");
  const languages = node("div", "chart tall");
  const graph = node("div", "chart tall");
  const exact = data.code.hotspots.some((module) => module.cyclomatic !== null);
  const points = data.code.hotspots.flatMap((module) => {
    const value = exact ? module.cyclomatic : module.complexity;
    return value === null ? [] : [{ name: module.module, key: JSON.stringify([module.module, module.repository]),
      value: [module.changes, value, module.lines ?? 1] as [number, number, number] }];
  });
  if (points.length) scatter(hotspot, "Changes versus module complexity", ["Observed changes", exact ? "Max cyclomatic" : "scc complexity"], points,
    (key) => { const [name, repository] = JSON.parse(key) as [string, string | null]; inspectModule(name, repository); });
  if (data.code.languages.length) chart(languages, "Code lines by repository and language", {
    color: palettes,
    series: [{ type: "treemap", roam: false, nodeClick: false, breadcrumb: { show: false }, left: 0, right: 0, top: 0, bottom: 0,
      label: { color: "#15241e", fontWeight: 700 }, data: data.code.languages.map((entry, index) => ({
        name: `${entry.text.language ?? entry.label} · ${repoLabel(data, entry.repository)}`, value: entry.numbers.lines ?? 0,
        itemStyle: { color: palettes[index % palettes.length]! },
      })) }],
  }, () => { void inspect({ metric: "size" }); });
  const edges = data.code.edges.filter((event) => event.text.from && event.text.target);
  if (edges.length) {
    const nodes = [...new Set(edges.flatMap((entry) => [entry.text.from!, entry.text.target!]))];
    chart(graph, "Module dependency graph", { series: [{ type: "graph", layout: "circular", roam: true,
      label: { show: true }, symbolSize: 11, edgeSymbol: ["none", "arrow"], edgeSymbolSize: 5, data: nodes.map((name) => ({ name })),
      links: edges.map((entry) => ({ source: entry.text.from!, target: entry.text.target! })) }] });
  }
  const history = node("div", "chart");
  if (data.code.history.length > 1) {
    const grouped = Map.groupBy(data.code.history, (item) => item.repository);
    chart(history, "Timestamped source line inventory by repository", {
      xAxis: { type: "time" }, yAxis: { type: "value", minInterval: 1 },
      series: [...grouped].slice(0, 12).map(([key, points]) => ({
        type: "line", name: repoLabel(data, key), data: points.map((point) => [point.at, point.lines]), symbolSize: 6,
      })),
    }, () => { void inspect({ metric: "size" }); });
  }
  return [
    cards(data, ["churn", "size", "testCoverage", "testReliability"]),
    node("div", "split even", panel("Complexity vs. change", exact ? "Git module changes and highest function complexity measured by Lizard" : "Git module changes and the latest scc complexity signal",
      points.length ? hotspot : empty("Complexity measurements unavailable", "Enable codebase collection and install scc on the collector.")),
    panel("Language distribution", "Most recent source inventory at the end of the selected period",
      data.code.languages.length ? languages : empty("No language inventory", "Sync a repository with codebase collection enabled."))),
    data.code.history.length > 1 ? panel("Codebase evolution", "Source inventory snapshots; lines are grouped by repository",
      history, button("Inventory data", () => setDialog("Codebase evolution", table(["Collected", "Repository", "Code lines"],
        data.code.history.slice(-200).map((item) => [longDate(item.at, data.window.timeZone), repoLabel(data, item.repository), text(item.lines)]))), "plain")) : null,
    panel("Frequently changed modules", "Module changes, line churn, and available inventory measurements",
      data.code.hotspots.length ? moduleTable(data, data.code.hotspots.slice(0, 12)) :
        empty("No module evidence", "Enable codebase collection to analyze Git history."),
      data.code.hotspots.length > 12 ? node("details", "data-disclosure",
        node("summary", "", `Show ${formatInt.format(data.code.hotspots.length - 12)} more modules`),
        moduleTable(data, data.code.hotspots.slice(12))) : null),
    node("div", "split even", panel("Dependency topology", "Module edges provided by an imported analyzer",
      edges.length ? graph : empty("No dependency edges imported", "Import dependency edges from your architecture or build tooling."),
      edges.length ? table(["From", "To"], edges.map((entry) => [text(entry.text.from), text(entry.text.target)])) : null),
    panel("Dependency health", "Advisories and imported package inventory",
      catalogTable(data, ["vulnerabilities"]), data.code.dependencies.length ?
        table(["Dependency", "Repository", "Version", "Status"], data.code.dependencies.map((entry) =>
          [entry.label, repoLabel(data, entry.repository), text(entry.text.target), text(entry.text.outcome)])) : null)),
  ];
}

function reports(data: Analytics): Child[] {
  const preview = renderReport(data, reportType, params, location.origin, workspacePath);
  const input = node("input");
  input.type = "search";
  input.required = true;
  input.maxLength = 300;
  input.placeholder = "How many PRs merged?";
  const answer = node("div");
  answer.setAttribute("aria-live", "polite");
  const form = node("form", "query-box report-query", node("label", "", "Question", input));
  const ask = node("button", "action", "Find metric");
  ask.type = "submit";
  form.append(ask);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const question = input.value.toLowerCase();
    const phrases: [RegExp, string][] = [
      [/lead time|commit.*deploy/, "changeLead"], [/deploy.*fail|change fail/, "changeFail"],
      [/recover|restore/, "recovery"], [/rework/, "rework"], [/deploy|production/, "deploymentFrequency"],
      [/review.*time|review.*turnaround|first review/, "firstReview"], [/merge.*time|cycle time|time to merge/, "mergeTime"],
      [/open.*(?:pr|pull)|backlog/, "wip"], [/pull request|\bprs?\b|merged/, "merges"],
      [/review/, "reviews"], [/incident/, "recovery"], [/cost|spend/, /actual|bill/.test(question) ? "actualUsd" : "estimatedUsd"],
      [/token/, /output/.test(question) ? "output" : /cache/.test(question) ? "cached" : "input"],
      [/agent|session/, "sessions"], [/test.*coverage/, "testCoverage"], [/test/, "testReliability"],
      [/reopen/, "reopened"], [/ticket|issue/, "issues"], [/release/, "releases"], [/commit/, "commits"],
      [/ci.*fail|workflow.*fail/, "ciFailure"], [/\bci\b|workflow/, "ciRuns"],
    ];
    const id = phrases.find(([pattern]) => pattern.test(question))?.[1];
    const metric = data.catalog.find((entry) => entry.id === id);
    const result = id ? data.values[id] : undefined;
    if (!metric || !result) {
      answer.replaceChildren(node("p", "muted", "No metric matched. Try a question about PRs, CI, deployment frequency, tokens, or source coverage."));
      return;
    }
    answer.replaceChildren(node("div", "summary-band", node("div", "", node("strong", "", metric.title),
      node("p", "muted", metric.definition)), node("span", "", displayMetric(result.value, metric.unit)),
      button("Inspect evidence", () => { void inspect({ metric: metric.id }); })));
  });
  const exportStatus = node("p", "report-export-status");
  exportStatus.setAttribute("role", "status");
  const exportActions = node("div", "report-actions",
    button("Download Markdown", () => download(`overview-${reportType}.md`, preview, "text/markdown;charset=utf-8"), "action primary"),
    button("Download JSON", () => download(`overview-${reportType}.json`,
      JSON.stringify({ window: data.window, type: reportType, metrics: Object.fromEntries(reportTypes[reportType].metrics
        .map((id) => [id, data.values[id]])) }, null, 2), "application/json")),
    button("Copy Markdown", async () => {
      try {
        await navigator.clipboard.writeText(preview);
        exportStatus.textContent = "Markdown copied.";
      } catch {
        exportStatus.textContent = "Clipboard unavailable. Download Markdown to copy the report.";
      }
    }));
  exportActions.setAttribute("role", "group");
  exportActions.setAttribute("aria-label", "Export report");
  if (data.localAnalysis) form.append(button("Ask local model", () => {
    if (!input.reportValidity()) return;
    answer.replaceChildren(node("p", "muted", "Running local analysis…"));
    void fetch(`/api/interpret?${params}`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ question: input.value }) }).then(async (response) => {
      const result = await response.json() as { answer?: string; error?: string };
      if (!response.ok || !result.answer) throw new Error(result.error ?? "Local analysis failed.");
      answer.replaceChildren(node("p", "muted", "Ollama · AI-assisted interpretation"), node("pre", "report-preview", result.answer));
    }).catch((error: unknown) => answer.replaceChildren(node("p", "status error", error instanceof Error ? error.message : "Local analysis failed.")));
  }));
  const type = picker("Report type", Object.entries(reportTypes).map(([key, value]) => ({ key, label: value.name })), reportType, (key) => {
    reportType = key as ReportType;
    const days = { daily: "1", weekly: "7", monthly: "30", project: "30", agents: "30", performance: "90", annual: "365" }[reportType];
    if (!params.has("from") && params.get("days") !== days) navigate({ days });
    else render(data);
  }, "report-type");
  const metrics = catalogTable(data, reportTypes[reportType].metrics);
  const builder = panel("Report builder", "", node("div", "report-toolbar", type, exportActions), exportStatus, metrics,
    node("details", "data-disclosure", node("summary", "", "Markdown preview"), node("pre", "report-preview", preview)));
  builder.classList.add("report-builder");
  return [builder, panel("Query your metrics", "Resolves common engineering questions against the selected window", form, answer)];
}

function wrapped(data: Analytics): Child[] {
  const today = workspaceToday();
  const recentYears = Array.from({ length: 8 }, (_, index) => Number(today.slice(0, 4)) - index);
  const year = Number(data.window.endDayKey.slice(0, 4));
  const firstYear = Number(data.window.startDayKey.slice(0, 4));
  const years = [...new Set([...recentYears, year])].sort((a, b) => b - a);
  const monthLabel = (month: string) => (firstYear === year ? monthFormat : monthYearFormat).format(periodDate(`${month}-01`));
  const review = picker("Calendar year", years.map((entry) => ({ key: String(entry), label: String(entry) })), String(year), (selected) => {
    navigate({ from: selected + "-01-01", to: selected === today.slice(0, 4) ? today : selected + "-12-31", days: null });
  }, "calendar-year");
  const months = Map.groupBy(data.daily, (day) => day.day.slice(0, 7));
  const monthsChart = node("div", "chart tall");
  const monthly = [...months].map(([month, days]) => ({
    month, counts: activityNames.map((_, index) => {
      const total = days.reduce((count, day) => count + (day.counts[index] ?? 0), 0);
      return total > 0 || days.every((day) => day.known && day.sourceKnown[index]) ? total : null;
    }),
    start: days[0]?.day ?? month + "-01", end: days.at(-1)?.day ?? month + "-01",
  }));
  const hasActivityCoverage = monthly.some((month) => month.counts.some((count) => count !== null));
  const openMonth = (month: (typeof monthly)[number]) => navigate({ view: "overview", from: month.start, to: month.end, days: null });
  if (hasActivityCoverage) chart(monthsChart, "Observed activity by month", {
    xAxis: { type: "category", data: monthly.map((entry) => entry.month), axisLabel: { formatter: monthLabel } },
    yAxis: { type: "value", minInterval: 1 },
    series: activityNames.map((name, index) => ({ type: "bar", stack: "year", name, barMaxWidth: 36,
      data: monthly.map((entry) => entry.counts[index] ?? null) })),
  }, (point) => {
    const month = monthly.find((item) => item.month === point.name);
    if (month) openMonth(month);
  });
  return [
    node("section", "panel annual-summary", node("div", "annual-header",
      node("div", "annual-heading", node("h2", "annual-year", firstYear === year ? String(year) : `${firstYear}–${year}`),
        node("p", "muted", "Engineering activity")),
      node("div", "annual-actions", review, button("Export annual report", () =>
        download(`overview-${year}.md`, renderReport(data, "annual", params, location.origin, workspacePath), "text/markdown;charset=utf-8"), "action primary"))),
      cards(data, activityIds)),
    panel("Activity by month", "Select a month to explore its records", hasActivityCoverage ? dailyLegend() : null,
      hasActivityCoverage ? monthsChart : empty("No activity coverage for this period", "Select a year covered by your collectors."),
      hasActivityCoverage ? node("details", "data-disclosure", node("summary", "", "Monthly data"),
        table(["Month", ...activityNames], monthly.map((month) => [button(monthLabel(month.month), () => openMonth(month), "metric-link"),
          ...month.counts.map(text)]), undefined, { numeric: [1, 2, 3, 4], scrollLabel: "Monthly activity values" })) : null),
    panel("Yearly activity calendar", "Open any day to inspect evidence", calendar(data)),
    panel("Recent completed work", "Pull requests and issues in the selected year",
      stream({ ...data, recent: data.recent.filter((entry) => entry.metric === "issues" || entry.metric === "merges") })),
  ];
}

const coverageStates = {
  complete: "Complete", partial: "Partial", failed: "Failed", unavailable: "Unavailable",
} as const;
const sourceNames: Readonly<Record<Coverage["source"], string>> = {
  git: "Git", github: "GitHub", linear: "Linear", codex: "Codex", claude: "Claude Code",
  opencode: "OpenCode", t3: "T3 Code", gemini: "Gemini CLI", import: "Import", codebase: "Codebase",
};
const evidenceNames: Readonly<Partial<Record<Coverage["kind"], string>>> = {
  ci: "CI attempts", commits: "Commits", deployment: "Deployments", dependency: "Dependencies",
  file: "File activity", issue: "Issues", linearDone: "Completed Linear issues", merges: "PR merges",
  milestone: "Milestones", pull: "Pull request lifecycle", release: "Releases", reviews: "Reviews",
  size: "Source inventory", vulnerability: "Vulnerabilities", session: "Sessions", turn: "Agent responses",
};

function coveragePill(status: keyof typeof coverageStates): HTMLElement {
  const pill = node("span", "coverage-pill", coverageStates[status]);
  pill.dataset.coverage = status;
  return pill;
}

function coverageTable(data: Analytics): HTMLElement {
  const list = node("div", "coverage-list");
  const filters = node("div", "coverage-controls");
  filters.setAttribute("role", "group");
  filters.setAttribute("aria-label", "Filter sources by coverage");
  const choices = ["all", ...Object.keys(coverageStates)] as ("all" | Coverage["status"])[];
  const controls = new Map<(typeof choices)[number], HTMLButtonElement>();
  function show(status: (typeof choices)[number]): void {
    for (const [key, control] of controls) control.setAttribute("aria-pressed", String(key === status));
    const rows = status === "all" ? data.coverage : data.coverage.filter((entry) => entry.status === status);
    const formatDate = (stamp: number) => {
      const time = node("time", "coverage-date", longDate(stamp, data.window.timeZone));
      time.dateTime = new Date(stamp).toISOString();
      return time;
    };
    const records = table(["Source", "Evidence", "Coverage", "Repository", "From", "Through"], rows.map((entry) => [
      node("span", "coverage-source", sourceNames[entry.source]), evidenceNames[entry.kind] ?? entry.kind,
      coveragePill(entry.status), repoLabel(data, entry.repository),
      entry.from === null ? "—" : formatDate(entry.from), formatDate(entry.through),
    ]));
    records.tabIndex = 0;
    records.setAttribute("role", "region");
    records.setAttribute("aria-label", "Collector coverage records");
    list.replaceChildren(records);
  }
  for (const status of choices) {
    const count = status === "all" ? data.coverage.length : data.coverage.filter((entry) => entry.status === status).length;
    if (!count) continue;
    const control = button(status === "all" ? "All" : coverageStates[status], () => show(status), "coverage-filter");
    control.append(node("span", "coverage-count", String(count)));
    controls.set(status, control);
    filters.append(control);
  }
  show("all");
  return node("div", "", filters, list);
}

function sources(data: Analytics): Child[] {
  const overview = node("section", "source-overview",
    node("div", "snapshot-summary", svg("sources"), node("div", "",
      node("h2", "", publicPreview ? "Public repository snapshot" : data.hosted ? "Hosted mirror" : "Local collector"),
      node("p", "muted", publicPreview ? "Read-only evidence from Steve-XYZ/OverView." : "Coverage reflects the latest available collection."))),
    node("dl", "snapshot-meta",
      node("div", "", node("dt", "", "Last collection"),
        node("dd", "", data.sync.lastRunAt ? longDate(Date.parse(data.sync.lastRunAt), data.window.timeZone) : "Unavailable")),
      node("div", "", node("dt", "", "Time zone"), node("dd", "", data.window.timeZone)),
      data.historyFrom !== null ? node("div", "", node("dt", "", "Publication starts"),
        node("dd", "", dateText(data.historyFrom, data.window.timeZone))) : null),
    publicPreview ? node("div", "snapshot-link", safeLink("View repository", "https://github.com/Steve-XYZ/OverView")) : null);
  return [
    overview,
    panel("Collector coverage", "",
      data.coverage.length ? coverageTable(data) :
        empty("No source coverage recorded", data.hosted ? "Publish coverage from a current collector." : "Run overview sync to inspect collector coverage.")),
    data.sync.warnings.length ? panel("Collection messages", "Latest recorded diagnostics",
      node("ul", "diagnostics", ...data.sync.warnings.map((warning) => node("li", "", warning)))) : null,
    panel("Evidence explorer", "Inspect source records by integration type",
      picker("Event kind", [{ key: "", label: "Engineering activity" }, ...["all", "ci", "deployment", "incident", "release", "issue", "reopen", "test",
        "dependency", "vulnerability", "session", "turn", "tool", "intervention", "file", "size", "edge"].map((key) => ({
          key, label: evidenceNames[key as Coverage["kind"]] ?? key.replace(/^./, (letter) => letter.toUpperCase()),
        }))], params.get("kind"), (key) => navigate({ kind: key || null, page: null }), "evidence-kind"),
      ...evidenceBody(data, (page) => navigate({ page: String(page) }))),
  ];
}

const renderView: Record<View, (data: Analytics) => Child[]> = { overview, delivery, portfolio, agents, codebase, reports, wrapped, sources };
function renderHeading(data?: Analytics): void {
  const view = views[active];
  const heading = data && active === "portfolio" && params.has("project")
    ? data.projects.find((entry) => entry.id === params.get("project"))?.name ?? view.title : view.title;
  byId("heading").replaceChildren(node("div", "page-head", node("div", "", node("h1", "", heading), node("p", "", view.description)),
    data ? node("div", "range-meta",
      node("b", "", periodLabel(data.window.startDayKey, data.window.endDayKey)),
      node("span", "", "Prior · ", periodLabel(data.previous.startDayKey, data.previous.endDayKey))) : null));
}
function revealSelectedView(): void {
  const navigation = byId("navigation");
  const selected = navigation.querySelector<HTMLElement>("[aria-current=page]");
  if (selected && navigation.scrollWidth > navigation.clientWidth) {
    navigation.scrollLeft = Math.max(0, selected.offsetLeft - (navigation.clientWidth - selected.offsetWidth) / 2);
  }
  updateNavigationEdges(navigation);
}
function updateNavigationEdges(navigation: HTMLElement): void {
  navigation.toggleAttribute("data-more-before", navigation.scrollLeft > 1);
  navigation.toggleAttribute("data-more-after", navigation.scrollWidth - navigation.clientWidth - navigation.scrollLeft > 1);
}
function renderNavigation(): void {
  const navigation = byId("navigation");
  navigation.replaceChildren();
  for (const [index, [key, label]] of Object.entries(navNames).entries()) {
    if (index === 0 || index === 5) navigation.append(node("div", "nav-group", index === 0 ? "Intelligence" : "Workspace"));
    const view = key as View;
    const link = node("a", "nav-link", svg(view), label);
    const query = new URLSearchParams(params);
    query.set("view", view);
    for (const field of ["page", "session", "metric", "day", "kind", "hour", "weekday"]) query.delete(field);
    if (view === "wrapped" && active !== "wrapped") {
      for (const field of ["from", "to", "days"]) query.delete(field);
    }
    link.href = `#${query}`;
    if (active === view) link.setAttribute("aria-current", "page");
    navigation.append(link);
  }
  revealSelectedView();
  const notice = byId<HTMLAnchorElement>("preview-mode");
  notice.hidden = !publicPreview;
  if (publicPreview) {
    const scope = new URLSearchParams(params);
    scope.set("view", "sources");
    for (const key of ["kind", "metric", "page", "session"]) scope.delete(key);
    notice.href = `#${scope}`;
  }
  byId("breadcrumb").textContent = navNames[active];
  document.title = `OverView · ${navNames[active]}`;
}
function renderFilters(data?: Analytics): void {
  const filters = byId<HTMLFormElement>("filters");
  const focused = filters.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.filter : undefined;
  const ranges = [["7", "7 days"], ["30", "30 days"], ["90", "90 days"], ["365", "1 year"]] as const;
  const selectedPreset = params.get("days") ?? (active === "wrapped" ? null : defaultDays);
  const segmented = node("div", "segmented", ...ranges.map(([days, label]) => {
    const control = button(label, () => navigate({ days, from: null, to: null, page: null, day: null }), "");
    control.dataset.filter = `days-${days}`;
    control.setAttribute("aria-pressed", String(!params.has("from") && selectedPreset === days));
    return control;
  }));
  segmented.setAttribute("role", "group");
  segmented.setAttribute("aria-label", "Date presets");
  const presets = node("div", "filter-field filter-period", node("span", "filter-label", "Period"), segmented);
  const selections = node("div", "filter-scope");
  const dimensions = node("div", "filter-dimensions");
  const any = (label: string) => ({ key: "", label });
  const field = (label: string, key: string, entries: readonly { key: string; label: string }[], update: (value: string | null) => void) => {
    const control = picker(label, entries, params.get(key), (value) => update(value || null));
    control.className = "filter-field filter-select";
    const select = control.querySelector("select")!;
    select.dataset.filter = key;
    select.disabled = !data;
    return control;
  };
  selections.append(
    field("Project", "project", [any("All projects"), ...(data?.projects ?? []).map((entry) => ({ key: entry.id, label: entry.name }))],
      (project) => navigate({ project, repository: null, page: null })),
    field("Repository", "repository", [any("All repositories"), ...(data?.repositories ?? []).map((entry) => ({ key: entry.key, label: entry.label }))],
      (repository) => navigate({ repository, page: null })),
  );
  if (active === "agents") {
    const choices = (key: "harness" | "model") => [...new Set([
      ...(data?.models ?? []).map((entry) => entry[key]), ...(params.get(key) ? [params.get(key)!] : []),
    ])].map((value) => ({ key: value, label: value }));
    dimensions.append(
      field("Harness", "harness", [any("All harnesses"), ...choices("harness")], (harness) =>
        navigate({ harness, model: null, session: null, page: null })),
      field("Model", "model", [any("All models"), ...choices("model")], (model) =>
        navigate({ model, session: null, page: null })),
    );
  }

  const from = node("input");
  const to = node("input");
  from.type = to.type = "date";
  from.dataset.filter = "from";
  to.dataset.filter = "through";
  if (publicPreview) from.max = to.max = workspaceToday();
  from.required = to.required = true;
  from.value = data?.window.startDayKey ?? params.get("from") ?? "";
  to.value = data?.window.endDayKey ?? params.get("to") ?? "";
  const apply = node("button", "action filter-apply", "Apply dates");
  apply.type = "submit";
  apply.dataset.filter = "apply";
  const range = node("div", "filter-range", node("label", "filter-field", "From", from),
    node("label", "filter-field", "Through", to), apply);

  filters.replaceChildren(node("div", "filter-primary", presets, selections, range),
    ...(dimensions.childElementCount ? [dimensions] : []));
  filters.onsubmit = (event) => {
    event.preventDefault();
    navigate({ from: from.value, to: to.value, days: null, page: null, day: null });
  };
  if (focused) {
    for (const control of filters.querySelectorAll<HTMLElement>("[data-filter]")) {
      if (control.dataset.filter === focused) control.focus({ preventScroll: true });
    }
  }
}
function focusedPanelSelect(): string {
  return document.activeElement instanceof HTMLSelectElement && byId("content").contains(document.activeElement) ? document.activeElement.id : "";
}
function render(data: Analytics, focusId = focusedPanelSelect()): void {
  current = data;
  clearCharts();
  renderHeading(data);
  renderFilters(data);
  byId("account").hidden = !data.hosted;
  byId("classic").hidden = publicPreview;
  byId("private-sign-in").hidden = !publicPreview;
  byId("mode").textContent = publicPreview ? "Public GitHub data" : data.hosted ? "Hosted mirror" : "Local workspace";
  byId("footer-note").textContent = `${data.window.timeZone} · ${publicPreview ? "Public preview evidence" : data.hosted ? "Published evidence" : "Local ledger"}`;
  const content = byId("content");
  content.inert = false;
  content.replaceChildren();
  if (data.historyFrom !== null && data.window.fromMs < data.historyFrom) {
    content.append(node("div", "summary-band", "This window starts before the available publication history.",
      button("Review coverage", () => navigate({ view: "sources" }), "plain")));
  }
  if (data.repositories.length === 0 && !data.sessionCount) {
    content.append(node("div", "summary-band", node("div", "", node("strong", "", "Connect your engineering data"),
      node("p", "muted", data.hosted ? "Publish a ledger from your configured collector." : "Run overview init --repo <path>, then overview sync.")),
    button("Sources", () => navigate({ view: "sources" }), "plain")));
  }
  for (const child of renderView[active](data)) if (child) content.append(child);
  if (focusId) document.getElementById(focusId)?.focus({ preventScroll: true });
}
async function load(): Promise<void> {
  const previousView = active;
  params = new URLSearchParams(location.hash.slice(1));
  const raw = params.get("view") ?? "overview";
  active = Object.hasOwn(views, raw) ? raw as View : "overview";
  renderNavigation();
  renderHeading(current);
  controller?.abort();
  const abort = new AbortController();
  controller = abort;
  const main = byId("workspace-main");
  main.setAttribute("aria-busy", "true");
  const status = byId("status");
  status.className = "status";
  const content = byId("content");
  const focusId = previousView === active ? focusedPanelSelect() : "";
  content.inert = true;
  if (dialog.open) dialog.close();
  if (!current || previousView !== active) {
    clearCharts();
    content.replaceChildren();
    renderFilters(current);
  }
  status.textContent = "Reading engineering evidence…";
  try {
    const query = new URLSearchParams(params);
    if (active !== "agents") for (const key of ["harness", "model", "session"]) query.delete(key);
    const response = await fetch(`${intelligenceEndpoint}?${query}`, { signal: abort.signal });
    const data = await response.json() as Analytics | { error: string };
    if (abort.signal.aborted) return;
    if (!response.ok || "error" in data) {
      const message = "error" in data ? data.error : "The evidence ledger could not be read.";
      if (response.status === 401) {
        location.assign("/login");
        return;
      }
      if (response.status === 404 && !publicPreview) {
        byId("account").hidden = false;
        byId("mode").textContent = "Hosted mirror";
        const approvals = node("div", "hosted-approvals");
        content.replaceChildren(panel("Connect your activity", "GitHub and Linear · Daily collection", approvals));
        void showApprovals(approvals);
        status.textContent = "";
        return;
      }
      throw new Error(message);
    }
    status.textContent = "";
    render(data, document.activeElement === document.body || focusedPanelSelect() === focusId ? focusId : "");
  } catch (error) {
    if (abort.signal.aborted) return;
    clearCharts();
    content.replaceChildren();
    status.className = "status error";
    status.textContent = error instanceof Error ? error.message : "Could not read the evidence ledger.";
  } finally {
    if (!abort.signal.aborted) {
      content.inert = false;
      main.setAttribute("aria-busy", "false");
    }
  }
}
function savedViews(): void {
  let views: { title: string; hash: string }[] = [];
  try { views = JSON.parse(localStorage.getItem(savedViewsKey) ?? "[]") as typeof views; } catch { /* Ignore unreadable preferences. */ }
  const save = () => localStorage.setItem(savedViewsKey, JSON.stringify(views.slice(0, 30)));
  const name = node("input");
  name.maxLength = 80;
  name.placeholder = navNames[active];
  const list = views.length ? table(["Saved view", "Action"], views.map((view, index) => [
    button(view.title, () => { dialog.close(); location.hash = view.hash; }, "plain"),
    button("Remove", () => { views.splice(index, 1); save(); savedViews(); }, "plain"),
  ])) : node("p", "muted", "Save the current date range, view, and filters to this browser.");
  setDialog("Saved views", list, node("div", "query-box", node("label", "", "View name", name),
    button("Save current view", () => {
      views.unshift({ title: name.value.trim() || navNames[active], hash: location.hash.slice(1) || "view=overview" });
      save();
      savedViews();
    }, "action primary")));
}
function definitions(): void {
  setDialog("Metric catalog", node("div", "definitions-list", ...(current?.catalog ?? []).map((metric) =>
    node("section", "definition", node("h3", "", metric.title, " ", node("span", "tag", metric.evidence)),
      node("p", "", metric.definition)))));
}
const root = document.documentElement;
try {
  root.dataset.theme = localStorage.getItem("overview-workspace-theme") ??
    (matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark");
} catch { root.dataset.theme = "dark"; }
byId("theme").addEventListener("click", () => {
  root.dataset.theme = root.dataset.theme === "dark" ? "light" : "dark";
  try { localStorage.setItem("overview-workspace-theme", root.dataset.theme); } catch { /* Session theme still applies. */ }
  if (current && !byId("content").inert) render(current);
});
byId("saved").addEventListener("click", savedViews);
byId("definitions").addEventListener("click", definitions);
byId("close-details").addEventListener("click", () => dialog.close());
dialog.addEventListener("close", () => dialogController?.abort());
document.querySelector(".skip")?.addEventListener("click", (event) => { event.preventDefault(); byId("workspace-main").focus(); });
window.addEventListener("hashchange", () => { void load(); });
const navigation = byId("navigation");
navigation.addEventListener("scroll", () => updateNavigationEdges(navigation), { passive: true });
new ResizeObserver(revealSelectedView).observe(navigation);
void load();
