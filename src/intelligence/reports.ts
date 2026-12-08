import type { Analytics, Metric, Observation } from "./analytics.ts";

export const reportTypes = {
  daily: { name: "Daily standup", metrics: ["commits", "merges", "reviews", "issues", "wip"] },
  weekly: { name: "Weekly engineering review", metrics: ["commits", "merges", "issues", "mergeTime", "firstReview", "ciFailure"] },
  monthly: { name: "Monthly impact report", metrics: ["merges", "issues", "releases", "deploymentFrequency", "changeLead", "changeFail"] },
  project: { name: "Project status report", metrics: ["commits", "merges", "wip", "backlog", "releases", "deploymentFrequency"] },
  agents: { name: "Agent performance report", metrics: ["sessions", "turns", "estimatedUsd", "actualUsd", "toolFailure", "outcomes", "costOutcome"] },
  performance: { name: "Engineering performance review", metrics: ["merges", "reviews", "issues", "mergeTime", "deploymentFrequency", "recovery"] },
  annual: { name: "Engineering year in review", metrics: ["commits", "merges", "reviews", "issues", "releases", "sessions"] },
} as const;
export type ReportType = keyof typeof reportTypes;
export function displayMetric(value: number | null, unit: Metric["unit"]): string {
  if (value === null) return "—";
  if (unit === "usd") return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: value > 0 && value < 0.01 ? 5 : 2 }).format(value);
  const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: unit === "count" ? 1 : 2 });
  if (unit === "hours") {
    if (value < 1 / 60) return `${number.format(value * 3600)} s`;
    if (value < 1) return `${number.format(value * 60)} min`;
    if (value >= 48) return `${number.format(value / 24)} d`;
    return `${number.format(value)} h`;
  }
  return number.format(value) + (unit === "percent" ? "%" : unit === "per day" ? " / day" : "");
}

export function evidenceQuery(data: Analytics, metric: string, params = new URLSearchParams(), pathname = "/"): string {
  const query = new URLSearchParams(params);
  query.delete("kind");
  for (const key of ["day", "page", "hour", "weekday", "session", "days"]) query.delete(key);
  query.set("view", "overview");
  query.set("from", data.window.startDayKey);
  query.set("to", data.window.endDayKey);
  query.set("metric", metric);
  return `${pathname}#${query.toString()}`;
}

export function renderReport(data: Analytics, type: ReportType, context = new URLSearchParams(), base = "", pathname = "/"): string {
  const report = reportTypes[type];
  const start = data.window.startDayKey;
  const end = data.window.endDayKey;
  const lines = [`# ${report.name}`, "", `${start} to ${end} (${data.window.timeZone})`, "",
    `Comparison window: ${data.previous.startDayKey} to ${data.previous.endDayKey}.`, "", "## Findings", ""];
  for (const id of report.metrics) {
    const definition = data.catalog.find((entry) => entry.id === id);
    const value = data.values[id];
    if (definition === undefined || value === undefined) continue;
    const label = displayMetric(value.value, definition.unit);
    const comparison = value.value !== null && value.previous !== null
      ? ` Previous period: ${displayMetric(value.previous, definition.unit)}.` : "";
    lines.push(`- [${definition.title}](${base}${evidenceQuery(data, id, context, pathname)}) — ${value.value === null ? "Unavailable" : label}.` +
      ` ${value.count} evidence records. ${value.quality} source coverage.${comparison}`);
  }
  lines.push("", "## Recent completed work", "");
  const recent = data.recent.filter((entry) => entry.metric === "merges" || entry.metric === "issues");
  if (recent.length === 0) lines.push("No completed work was recorded in this selection.");
  for (const entry of recent.slice(0, 8)) {
    lines.push(`- ${escapeMarkdown(entry.label)} — [${escapeMarkdown(entry.id)}](${base + evidenceQuery(data, entry.metric, context, pathname)})`);
  }
  return lines.join("\n") + "\n";
}
function escapeMarkdown(text: string): string {
  return text.replace(/[\r\n]+/g, " ").replace(/[\\[\]*_`<>]/g, "\\$&");
}

export function evidenceCsv(rows: readonly Observation[]): string {
  const quote = (value: string | number | null): string => {
    let text = String(value ?? "");
    if (typeof value === "string" && /^[\s]*[=+@-]|^[\t\r\n]/.test(value)) text = "'" + text;
    return '"' + text.replaceAll('"', '""') + '"';
  };
  return [["ID", "Recorded event time", "Repository", "Evidence", "Source", "URL", "Value"],
    ...rows.map((entry) => [entry.id, new Date(entry.at).toISOString(), entry.repository,
      entry.label, entry.source, entry.url, entry.value])].map((row) => row.map(quote).join(",")).join("\r\n");
}
