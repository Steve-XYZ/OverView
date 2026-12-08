import { createHash } from "node:crypto";
import type { OverviewConfig } from "../config/config.ts";
import { emptyExtension, type Evidence, type EvidenceKind, type Extension } from "./evidence.ts";

const group = {
  ci: "delivery", release: "delivery", deployment: "delivery", incident: "delivery", remediation: "delivery",
  pull: "delivery", issue: "delivery", reopen: "delivery", milestone: "delivery",
  session: "agents", turn: "agents", tool: "agents", intervention: "agents", compaction: "agents",
  skill: "agents", quota: "agents", attribution: "agents", file: "codebase", size: "codebase",
  coverage: "codebase", test: "codebase", dependency: "codebase", dependencyScan: "codebase", advisoryScan: "codebase", vulnerability: "codebase", edge: "codebase",
} as const satisfies Record<EvidenceKind, string>;
export function opaque(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 40);
}
const allowed = new Set([
  "conclusion", "environment", "classification", "outcome", "state", "harness", "model", "provider",
  "machine", "session", "nativeSession", "parent", "language", "pullRequest",
]);
const knownLabels = new Set(["planned", "remediation"]);
const vocabulary = {
  outcome: ["success", "failed", "verified", "intervention", "failed-before-release"],
  environment: ["production", "staging"],
  classification: ["planned", "remediation"],
  state: ["OPEN", "CLOSED", "MERGED", "open", "closed", "unknown", "started", "completed", "canceled", "unstarted", "backlog", "triage"],
  conclusion: ["success", "failure", "timed_out", "startup_failure", "action_required", "cancelled", "neutral", "skipped", "stale"],
  harness: ["codex", "claude", "opencode", "t3", "gemini"],
  provider: ["openai", "anthropic", "google", "amazon-bedrock", "opencode", "codex", "claude", "claudeCode"],
} as const;

export function publishExtension(extension: Extension, config: OverviewConfig,
  resolve: (key: string) => { key: string; redacted: boolean }, repositories: ReadonlySet<string>): Extension {
  const enabled = config.intelligence?.publish ?? [];
  if (enabled.length === 0) return emptyExtension;
  const events: Evidence[] = [];
  const translate = (key: string | null) => key === null || !repositories.has(key) ? null : resolve(key).key;
  const translateTarget = (target: string) => {
    const separator = target.lastIndexOf("#");
    const repository = target.slice(0, separator);
    const number = target.slice(separator + 1);
    return separator < 0 || !repositories.has(repository) || !/^[1-9]\d{0,8}$/.test(number)
      ? null : `${resolve(repository).key}#${number}`;
  };
  for (const event of extension.events) {
    const category = event.kind === "test" && "session" in event.text ? "agents" : group[event.kind];
    if (!enabled.includes(category)) continue;
    const repository = translate(event.repository);
    if (event.repository !== null && repository === null) continue;
    // New collectors publish a narrow numeric projection, even for detailed repositories.
    const text = Object.fromEntries(Object.entries(event.text).flatMap(([key, value]) => {
      if (value === undefined) return [];
      if (["deployment", "incident", "issue"].includes(key)) return [[key, opaque(value)]];
      if ((key === "target" && event.kind === "attribution") || (key === "pullRequest" && (event.kind === "deployment" || event.kind === "release"))) {
        const target = translateTarget(value);
        return target === null ? [] : [[key, target]];
      }
      if (key === "snapshot" && (event.kind === "advisoryScan" || event.kind === "vulnerability")) return [[key, opaque(value)]];
      if (!allowed.has(key)) return [];
      if (["session", "nativeSession", "parent", "machine"].includes(key)) return [[key, opaque(value)]];
      if (key === "model") return [[key, /^(?:gpt-[0-9]|o[134](?:-|$)|claude-[234]|gemini-[123])[a-z0-9.-]{0,65}$/i.test(value)
        ? value : `custom-${opaque(value).slice(0, 10)}`]];
      if (key === "language") return event.source === "codebase" && /^[a-zA-Z0-9+.# -]{1,40}$/.test(value) ? [[key, value]] : [];
      const tags = vocabulary[key as keyof typeof vocabulary] as readonly string[] | undefined;
      return tags?.includes(value) ? [[key, value]] : [];
    }));
    // Module graphs, package identifiers and file paths remain on the collector.
    if (["edge", "dependency", "dependencyScan"].includes(event.kind)) continue;
    if (event.kind === "file") text.module = `Module ${opaque(event.text.module ?? event.id).slice(0, 8)}`;
    // Hash SHAs into a separate deployment identity, keeping the lead-time join numeric.
    if (event.kind === "deployment" && event.text.sha) text.sha = opaque(event.text.sha);
    events.push({
      ...event, id: opaque(event.id), repository,
      label: knownLabels.has(event.label) ? event.label : event.kind,
      url: null, text,
    } as Evidence);
  }
  return {
    events, coverage: extension.coverage.filter((entry) => {
      if (entry.repository !== null && !repositories.has(entry.repository)) return false;
      if (entry.kind in group) return enabled.includes(group[entry.kind as EvidenceKind]);
      return enabled.includes("delivery");
    }).map((entry) => ({ ...entry, repository: translate(entry.repository) })),
    projects: enabled.includes("projects") ? extension.projects.map((project) => ({
      ...project, repositories: project.repositories.filter((key) => repositories.has(key)).map((key) => resolve(key).key),
    })) : [],
  };
}
