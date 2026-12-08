/** The allowlisted extension to the engineering ledger. Units are part of the schema. */
export const evidenceFields = {
  ci: { text: ["conclusion"], numbers: ["startedAt", "executionStartedAt", "finishedAt", "attempt"] },
  release: { text: ["sha", "pullRequest"], numbers: [] },
  deployment: { text: ["environment", "sha", "outcome", "classification", "pullRequest"], numbers: ["committedAt"] },
  incident: { text: ["deployment"], numbers: ["resolvedAt"] },
  remediation: { text: ["incident", "deployment"], numbers: [] },
  pull: { text: ["state"], numbers: ["closedAt", "firstReviewAt", "reviewRounds", "readyAt", "updatedAt"] },
  issue: { text: ["state"], numbers: ["openedAt", "closedAt", "startedAt", "number", "updatedAt"] },
  reopen: { text: ["issue"], numbers: [] },
  milestone: { text: ["state"], numbers: ["dueAt", "closedAt"] },
  session: { text: ["harness", "model", "machine", "parent", "task"], numbers: ["finishedAt", "contextLimit"] },
  turn: { text: ["session", "nativeSession", "model", "provider"], numbers: ["input", "output", "cached", "reasoning", "duration", "actualUsd", "estimatedUsd", "contextLimit"] },
  tool: { text: ["session", "category", "outcome"], numbers: ["duration", "retries"] },
  intervention: { text: ["session", "category", "outcome"], numbers: [] },
  compaction: { text: ["session"], numbers: [] },
  skill: { text: ["session", "category"], numbers: [] },
  quota: { text: ["session", "category"], numbers: ["usedPercent", "resetAt"] },
  attribution: { text: ["session", "target", "outcome"], numbers: [] },
  file: { text: ["module", "language"], numbers: ["additions", "deletions", "changes", "lines", "complexity", "cyclomatic", "complexFunctions"] },
  size: { text: ["language"], numbers: ["lines", "files"] },
  coverage: { text: ["category"], numbers: ["covered", "total"] },
  test: { text: ["category", "outcome", "session"], numbers: ["passed", "failed", "skipped", "duration"] },
  dependency: { text: ["category", "target", "outcome", "snapshot"], numbers: [] },
  dependencyScan: { text: ["snapshot"], numbers: [] },
  advisoryScan: { text: ["snapshot"], numbers: ["count"] },
  vulnerability: { text: ["category", "target", "outcome", "snapshot"], numbers: [] },
  edge: { text: ["from", "target", "category", "snapshot"], numbers: [] },
} as const;

export type EvidenceKind = keyof typeof evidenceFields;
export const sources = ["github", "linear", "git", "codex", "claude", "opencode", "t3", "gemini", "import", "codebase"] as const;
export type EvidenceSource = (typeof sources)[number];
type Fields<K extends EvidenceKind, T extends "text" | "numbers", V> =
  Readonly<Partial<Record<(typeof evidenceFields)[K][T][number], V>>>;
export type Evidence<K extends EvidenceKind = EvidenceKind> = {
  readonly [P in K]: {
    readonly id: string;
    readonly kind: P;
    readonly source: EvidenceSource;
    readonly repository: string | null;
    readonly at: number;
    readonly label: string;
    readonly url: string | null;
    readonly text: Fields<P, "text", string>;
    readonly numbers: Fields<P, "numbers", number>;
  }
}[K];

export interface Coverage {
  readonly source: EvidenceSource;
  readonly kind: EvidenceKind | "commits" | "reviews" | "merges" | "linearDone";
  readonly repository: string | null;
  readonly from: number | null;
  readonly through: number;
  readonly status: "complete" | "partial" | "failed" | "unavailable";
}

export interface Project {
  readonly id: string;
  readonly name: string;
  readonly category: "personal" | "professional" | "open-source" | "unclassified";
  readonly repositories: readonly string[];
}

export interface Extension {
  readonly events: readonly Evidence[];
  readonly coverage: readonly Coverage[];
  readonly projects: readonly Project[];
}

export const emptyExtension: Extension = { events: [], coverage: [], projects: [] };

const tokenFields = ["input", "output", "cached", "reasoning"] as const;

export function nativeReplacesT3Turn(native: Evidence<"turn">, fallback: Evidence<"turn">): boolean {
  return fallback.source === "t3" && (native.source === "codex" || native.source === "claude" || native.source === "opencode") &&
    fallback.text.nativeSession !== undefined && native.text.session === fallback.text.nativeSession && native.at === fallback.at &&
    tokenFields.some((field) => fallback.numbers[field] !== undefined) &&
    Object.entries(fallback.numbers).every(([field, value]) => native.numbers[field as keyof Evidence<"turn">["numbers"]] === value);
}

export function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}
export function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
export function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}
export function timestamp(value: unknown): number | undefined {
  const parsed = typeof value === "string" ? Date.parse(value) : value;
  return isTime(parsed) ? parsed : undefined;
}
function isTime(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15;
}
export function isKind(value: unknown): value is EvidenceKind {
  return typeof value === "string" && Object.hasOwn(evidenceFields, value);
}
function isSource(value: unknown): value is EvidenceSource {
  return sources.some((source) => source === value);
}
function validString(value: unknown, max = 512): value is string {
  return typeof value === "string" && value.length <= max && !value.includes("\0");
}
function validKeys(value: unknown, keys: readonly string[], check: (entry: unknown) => boolean): boolean {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.entries(value).every(([key, entry]) => keys.includes(key) && check(entry));
}
export function isEvidence(value: unknown): value is Evidence {
  const row = record(value);
  const kind = row.kind;
  return isKind(kind) && isSource(row.source) && isTime(row.at) && validString(row.id, 220) &&
    row.id.length > 0 && (row.repository === null || validString(row.repository, 1024)) &&
    validString(row.label) && (row.url === null ||
      (validString(row.url, 1024) && /^https:\/\//i.test(row.url))) &&
    validKeys(row.text, evidenceFields[kind].text, validString) &&
    validKeys(row.numbers, evidenceFields[kind].numbers, (v) => num(v) !== undefined) &&
    Object.entries(record(row.numbers)).every(([key, v]) =>
      /At$/.test(key) ? isTime(v) : typeof v === "number" && v <= Number.MAX_SAFE_INTEGER) &&
    Object.keys(row).every((key) => ["id", "kind", "source", "repository", "at", "label", "url", "text", "numbers"].includes(key));
}
function isCoverage(value: unknown): value is Coverage {
  const row = record(value);
  return isSource(row.source) && (isKind(row.kind) || ["commits", "reviews", "merges", "linearDone"].includes(String(row.kind))) &&
    (row.repository === null || validString(row.repository, 1024)) &&
    isTime(row.through) && (row.from === null || (isTime(row.from) && row.from <= row.through)) &&
    ["complete", "partial", "failed", "unavailable"].includes(String(row.status)) &&
    Object.keys(row).every((key) => ["source", "kind", "repository", "from", "through", "status"].includes(key));
}
export function isProject(value: unknown): value is Project {
  const row = record(value);
  return validString(row.id, 80) && /^[a-z\d][a-z\d-]*$/.test(row.id) &&
    validString(row.name, 160) && row.name.length > 0 &&
    ["personal", "professional", "open-source", "unclassified"].includes(String(row.category)) &&
    Array.isArray(row.repositories) && row.repositories.length <= 2000 &&
    row.repositories.every((key: unknown) => validString(key, 1024)) &&
    Object.keys(row).every((key) => ["id", "name", "category", "repositories"].includes(key));
}
export function isExtension(value: unknown): value is Extension {
  const row = record(value);
  return Array.isArray(row.events) && row.events.length <= 200_000 && row.events.every(isEvidence) &&
    Array.isArray(row.coverage) && row.coverage.length <= 20_000 && row.coverage.every(isCoverage) &&
    Array.isArray(row.projects) && row.projects.length <= 2000 && row.projects.every(isProject) &&
    Object.keys(row).every((key) => ["events", "coverage", "projects"].includes(key));
}
