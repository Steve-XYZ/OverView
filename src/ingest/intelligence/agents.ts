import { existsSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { join, relative, isAbsolute } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { boundedLines } from "./lines.ts";
import type { OverviewConfig } from "../../config/config.ts";
import { nativeReplacesT3Turn, num, record, str, timestamp, type Evidence, type EvidenceSource } from "../../intelligence/evidence.ts";
import { opaque } from "../../intelligence/redaction.ts";
import { transaction, type Db } from "../../store/db.ts";
import { storeEvidence } from "../../store/intelligence.ts";

type Harness = Extract<EvidenceSource, "codex" | "claude" | "opencode" | "t3" | "gemini">;
type TurnNumbers = Evidence<"turn">["numbers"];
type Scope = (directory: unknown) => string | null;
const machine = opaque(hostname()).slice(0, 12);
const idFor = (source: Harness, id: string) => opaque(`${source}:${id}`);
const tags = (value: unknown): string | undefined =>
  typeof value === "string" && /^[\w./:@+ -]{1,100}$/.test(value) ? value : undefined;
const short = (kind: string) => kind.replaceAll("_", " ");
function compact<T extends object>(value: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as { [K in keyof T]?: Exclude<T[K], undefined> };
}
function elapsed(start: unknown, end: unknown): number | undefined {
  const from = timestamp(start);
  const to = timestamp(end);
  return from !== undefined && to !== undefined && to >= from ? to - from : undefined;
}
function parse(text: unknown): Record<string, unknown> {
  if (typeof text !== "string") return record(text);
  try { return record(JSON.parse(text)); } catch { return {}; }
}

interface SessionState {
  id?: string;
  start?: number;
  last?: number;
  repository?: string | null;
  model?: string;
  parent?: string;
  total?: TurnNumbers;
  contextLimit?: number;
  pending?: Record<string, { at: number; category?: string }>;
}
function session(source: Harness, state: SessionState): Evidence<"session"> | undefined {
  if (state.id === undefined || state.start === undefined) return undefined;
  return {
    id: state.id, kind: "session", source, repository: state.repository ?? null, at: state.start, label: short(source) + " session", url: null,
    text: compact({ harness: source, machine, model: state.model, parent: state.parent }),
    numbers: compact({ finishedAt: state.last, contextLimit: state.contextLimit }),
  };
}

function billing(numbers: TurnNumbers, model: string | undefined, tariffs: NonNullable<OverviewConfig["intelligence"]>["tariffs"]): TurnNumbers {
  const rate = model && tariffs && Object.hasOwn(tariffs, model) ? tariffs[model] : undefined;
  if (rate === undefined || numbers.estimatedUsd !== undefined || numbers.input === undefined || numbers.output === undefined ||
      (rate.cached !== undefined && numbers.cached === undefined)) return numbers;
  const cached = Math.min(numbers.cached ?? 0, numbers.input);
  return { ...numbers, estimatedUsd: ((numbers.input - cached) * rate.input +
    cached * (rate.cached ?? rate.input) + numbers.output * rate.output) / 1_000_000 };
}

function usage(raw: unknown, source: Harness): TurnNumbers {
  const data = record(raw);
  const cache = record(data.cache);
  const cached = num(data.cached_input_tokens ?? data.cache_read_input_tokens ?? data.cachedInputTokens ?? data.cached ?? cache.read);
  const uncached = num(data.input_tokens ?? data.inputTokens ?? data.input);
  const input = uncached === undefined || !["claude", "opencode"].includes(source) ? uncached :
    uncached + (cached ?? 0) + (num(data.cache_creation_input_tokens ?? cache.write) ?? 0);
  return compact({ input, cached, output: num(data.output_tokens ?? data.outputTokens ?? data.output),
    reasoning: num(data.reasoning_output_tokens ?? data.reasoningOutputTokens ?? data.reasoning ?? data.thoughts) });
}

export function geminiRecord(entry: Record<string, unknown>, state: SessionState, scope: Scope): Evidence[] {
  const meta = { ...record(entry.$set), ...entry };
  const rawSession = str(meta.sessionId);
  if (rawSession) state.id = idFor("gemini", rawSession);
  const start = timestamp(meta.startTime);
  if (start !== undefined) state.start ??= start;
  if (Array.isArray(meta.directories)) state.repository = meta.directories.map(scope).find(Boolean) ?? state.repository ?? null;
  const at = timestamp(entry.timestamp ?? meta.lastUpdated);
  if (at !== undefined) state.last = Math.max(state.last ?? at, at);
  if (entry.type !== "gemini" || !state.id || at === undefined || !str(entry.id)) return [];
  const model = tags(entry.model);
  if (model) state.model = model;
  const common = { source: "gemini" as const, repository: state.repository ?? null, url: null };
  const result: Evidence[] = [];
  const numbers = usage(entry.tokens, "gemini");
  if (Object.keys(numbers).length > 0) result.push({
    ...common, id: opaque(`${state.id}:${entry.id}`), kind: "turn", at, label: "Gemini response",
    text: compact({ session: state.id, model, provider: "google" }), numbers,
  });
  for (const raw of Array.isArray(entry.toolCalls) ? entry.toolCalls : []) {
    const tool = record(raw);
    const id = str(tool.id);
    if (!id) continue;
    result.push({ ...common, id: opaque(`${state.id}:${id}`), kind: "tool", at: timestamp(tool.timestamp) ?? at,
      label: "Tool call", text: compact({ session: state.id, category: tags(tool.name),
        outcome: tool.status === "success" ? "success" : tool.status === "error" ? "failed" : undefined }), numbers: {} });
  }
  return result;
}

export function logRecord(source: "codex" | "claude", value: unknown, state: SessionState, scope: Scope): Evidence[] {
  const entry = record(value);
  const payload = record(entry.payload);
  const at = timestamp(entry.timestamp);
  if (at === undefined) return [];
  const rawSession = str(source === "codex" ? payload.id : entry.sessionId);
  if (rawSession && (source === "claude" || entry.type === "session_meta")) {
    const id = idFor(source, rawSession);
    if (state.id !== id) {
      if (state.id !== undefined) state.parent = state.id;
      state.id = id;
      state.start = timestamp(payload.timestamp) ?? at;
    }
    state.repository = scope(payload.cwd ?? entry.cwd) ?? state.repository ?? null;
  }
  if (!state.id) return [];
  state.last = Math.max(state.last ?? at, at);
  const sessionId = state.id;
  const common = { source, at, repository: state.repository ?? null, url: null };
  const eventId = (suffix: string) => opaque(`${sessionId}:${str(entry.uuid) ?? at}:${suffix}`);
  if (source === "codex") {
    if (entry.type === "turn_context") {
      const model = tags(payload.model);
      if (model) state.model = model;
    }
    if (entry.type === "compacted" || (entry.type === "event_msg" && payload.type === "context_compacted")) {
      return [{ ...common, id: eventId("compaction"), kind: "compaction", label: "Context compacted", text: { session: sessionId }, numbers: {} }];
    }
    if (entry.type === "event_msg" && payload.type === "token_count") {
      const info = record(payload.info);
      const total = usage(info.total_token_usage, source);
      const last = usage(info.last_token_usage, source);
      const limit = num(info.model_context_window);
      if (limit !== undefined) state.contextLimit = limit;
      const events: Evidence[] = [];
      if (Object.keys(total).length > 0 && JSON.stringify(total) !== JSON.stringify(state.total)) {
        const previous = state.total;
        const incremental = Object.fromEntries(Object.entries(total).flatMap(([key, value]) => {
          const field = key as keyof TurnNumbers;
          const base = previous?.[field];
          if (value === undefined) return [];
          if (base !== undefined && base <= value) return [[key, value - base]];
          return [[key, previous === undefined ? (last[field] ?? value) : value]];
        })) as TurnNumbers;
        state.total = total;
        events.push({ ...common, id: eventId("usage"), kind: "turn", label: "Token usage", text: compact({
          session: sessionId, model: state.model, provider: "openai",
        }), numbers: { ...incremental, ...compact({ contextLimit: limit }) } });
      } else if (Object.keys(total).length === 0 && Object.keys(last).length > 0) {
        events.push({ ...common, id: eventId("usage"), kind: "turn", label: "Token usage",
          text: compact({ session: sessionId, model: state.model, provider: "openai" }), numbers: last });
      }
      const quotas = record(payload.rate_limits);
      for (const name of ["primary", "secondary"]) {
        const quota = record(quotas[name]);
        const usedPercent = num(quota.used_percent);
        if (usedPercent === undefined) continue;
        const reset = num(quota.resets_at);
        events.push({ ...common, id: eventId(name), kind: "quota", label: "Subscription usage",
          text: { session: sessionId, category: name }, numbers: compact({ usedPercent, resetAt: reset === undefined ? undefined : reset * 1000 }) });
      }
      return events;
    }
    if (entry.type === "response_item" && ["function_call", "custom_tool_call"].includes(String(payload.type))) {
      const call = str(payload.call_id);
      const category = tags(payload.name);
      if (call) rememberTool(state, call, at, category);
      return [{ ...common, id: call ? opaque(`${sessionId}:${call}`) : eventId("tool"), kind: "tool", label: "Tool call",
        text: compact({ session: sessionId, category }), numbers: {} }];
    }
    if (entry.type === "event_msg" && payload.type === "exec_command_end") {
      const call = str(payload.call_id);
      const duration = record(payload.duration);
      if (call && (num(payload.exit_code) !== undefined || typeof payload.exit_code === "number")) {
        const original = forgetTool(state, call);
        const elapsed = num(duration.secs) === undefined ? undefined : Number(duration.secs) * 1000 + (num(duration.nanos) ?? 0) / 1e6;
        return [{ ...common, at: original?.at ?? at, id: opaque(`${sessionId}:${call}`),
          kind: "tool", label: "Command execution",
          text: { session: sessionId, category: original?.category ?? "exec_command",
            outcome: payload.exit_code === 0 ? "success" : "failed" },
          numbers: compact({ duration: elapsed }) }];
      }
    }
    if (entry.type === "event_msg" && ["exec_approval_request", "apply_patch_approval_request", "request_user_input"].includes(String(payload.type))) {
      return [{ ...common, id: eventId("intervention"), kind: "intervention", label: "User input requested",
        text: { session: sessionId, category: "approval" }, numbers: {} }];
    }
    return [];
  }
  if (entry.type === "system" && entry.subtype === "compact_boundary") {
    return [{ ...common, id: eventId("compaction"), kind: "compaction", label: "Context compacted", text: { session: sessionId }, numbers: {} }];
  }
  if (entry.type === "user") {
    const content = record(entry.message).content;
    const output: Evidence<"tool">[] = [];
    for (const item of Array.isArray(content) ? content : []) {
      const result = record(item);
      const call = str(result.tool_use_id);
      if (result.type !== "tool_result" || !call) continue;
      const original = forgetTool(state, call);
      if (!original) continue;
      output.push({ ...common, id: opaque(`${sessionId}:${call}`), at: original.at, kind: "tool", label: "Tool result",
        text: compact({ session: sessionId, category: original.category, outcome: result.is_error === true ? "failed" : "success" }),
        numbers: {} });
    }
    return output;
  }
  if (entry.type !== "assistant") return [];
  const message = record(entry.message);
  const model = tags(message.model);
  if (model) state.model = model;
  const events: Evidence[] = [];
  const messageId = str(message.id) ?? eventId("message");
  const numbers = usage(message.usage, "claude");
  if (Object.keys(numbers).length > 0) events.push({
    ...common, id: opaque(`${sessionId}:${messageId}`), kind: "turn", label: "Assistant response",
    text: compact({ session: sessionId, model, provider: "anthropic" }), numbers,
  });
  for (const item of Array.isArray(message.content) ? message.content : []) {
    const tool = record(item);
    const callId = str(tool.id);
    if (tool.type !== "tool_use" || !callId) continue;
    const tag = tags(tool.name);
    if (tag !== "Skill" && tag !== "AskUserQuestion") rememberTool(state, callId, at, tag);
    const kind = tag === "Skill" ? "skill" : tag === "AskUserQuestion" ? "intervention" : "tool";
    events.push({ ...common, id: opaque(`${sessionId}:${callId}`), kind, label: kind === "skill" ? "Skill invoked" : "Tool call",
      text: compact({ session: sessionId, category: tag }), numbers: {} });
  }
  return events;
}

function rememberTool(state: SessionState, call: string, at: number, category?: string): void {
  const pending = state.pending ??= {};
  const keys = Object.keys(pending);
  if (keys.length >= 500 && keys[0] !== undefined) delete pending[keys[0]];
  pending[opaque(call)] = { at, ...(category === undefined ? {} : { category }) };
}
function forgetTool(state: SessionState, call: string) {
  const key = opaque(call);
  const previous = state.pending?.[key];
  if (state.pending) delete state.pending[key];
  return previous;
}

async function* logs(path: string): AsyncGenerator<string> {
  for (const item of await readdir(path, { withFileTypes: true })) {
    const full = join(path, item.name);
    if (item.isDirectory()) yield* logs(full);
    if (item.isFile() && item.name.endsWith(".jsonl")) yield full;
  }
}

async function collectLogs(db: Db, source: "codex" | "claude" | "gemini", path: string, scope: Scope,
  tariff: NonNullable<OverviewConfig["intelligence"]>["tariffs"]): Promise<number> {
  const pathStat = await stat(path);
  let written = 0;
  for await (const file of pathStat.isDirectory() ? logs(path) : [path]) {
    const info = await stat(file);
    if (info.size === 0) continue;
    const identity = `${info.birthtimeMs}:${info.ino}`;
    const fingerprint = `${identity}:${info.mtimeMs}`;
    const key = opaque(file);
    const cursor = db.prepare("SELECT * FROM intelligence_cursor WHERE source = ? AND file = ?").get(source, key);
    const previous = cursor ? parse(cursor.state) : {};
    const priorSize = num(previous.size) ?? 0;
    if (cursor?.fingerprint === fingerprint && priorSize === info.size) continue;
    const append = typeof cursor?.fingerprint === "string" && cursor.fingerprint.startsWith(identity + ":") && info.size > priorSize;
    let position = append ? Number(cursor?.position ?? 0) : 0;
    let events: Evidence[] = [];
    const state: SessionState = append ? record(previous.session) as SessionState : {};
    for await (const line of boundedLines(file, 16 * 1024 * 1024, { start: position, end: info.size - 1 })) {
      position = line.offset;
      if (line.text === null) continue;
      const parsed = parse(line.text);
      const records = source === "gemini" ? geminiRecord(parsed, state, scope) : logRecord(source, parsed, state, scope);
      for (const event of records) {
        events.push(event.kind === "turn" ? { ...event, numbers: billing(event.numbers, event.text.model, tariff) } : event);
        written++;
      }
      if (events.length >= 750) { storeEvidence(db, events); events = []; }
    }
    const head = session(source, state);
    if (head) events.push(head);
    storeEvidence(db, events);
    db.prepare(`INSERT INTO intelligence_cursor (source, file, position, fingerprint, state) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(source, file) DO UPDATE SET position=excluded.position, fingerprint=excluded.fingerprint, state=excluded.state`)
      .run(source, key, position, fingerprint, JSON.stringify({ size: info.size, session: state }));
  }
  return written;
}

function collectOpenCode(target: Db, db: DatabaseSync, scope: Scope,
  tariff: NonNullable<OverviewConfig["intelligence"]>["tariffs"]): number {
  const v2 = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_v2'").get() !== undefined;
  const sessions = v2 ? "session_v2" : "session";
  const messages = v2 ? "session_message" : "message";
  const parts = v2 ? "session_part" : "part";
  let written = 0;
  const ids = new Map<string, Evidence<"session">>();
  for (const row of db.prepare(`SELECT id, parent_id, directory, time_created, time_updated FROM ${sessions}`).iterate()) {
    const raw = String(row.id);
    const event = session("opencode", compact({ id: idFor("opencode", raw), repository: scope(row.directory),
      start: timestamp(row.time_created), last: timestamp(row.time_updated),
      parent: typeof row.parent_id === "string" ? idFor("opencode", row.parent_id) : undefined }));
    if (event) ids.set(raw, event);
  }
  storeEvidence(target, [...ids.values()]);
  let batch: Evidence[] = [];
  const push = (event: Evidence) => {
    batch.push(event);
    written++;
    if (batch.length >= 750) { storeEvidence(target, batch); batch = []; }
  };
  const updated = target.prepare("SELECT position FROM intelligence_cursor WHERE source='opencode' AND file=?");
  const key = opaque(db.location() ?? "opencode");
  const messageKey = `${key}:messages`;
  const partKey = `${key}:parts`;
  // Replay once on upgrade rather than trusting a shared cursor that may have skipped rows.
  let messageWatermark = Number(updated.get(messageKey)?.position ?? 0);
  let partWatermark = Number(updated.get(partKey)?.position ?? 0);
  const messageQuery = v2 ? `SELECT id, session_id, type, time_created, time_updated, data FROM ${messages} WHERE time_updated >= ?`
    : `SELECT id, session_id, time_created, time_updated, data FROM ${messages} WHERE time_updated >= ?`;
  for (const row of db.prepare(messageQuery).iterate(messageWatermark)) {
    const data = parse(row.data);
    const head = ids.get(String(row.session_id));
    const time = record(data.time);
    const at = timestamp(time.completed ?? row.time_created);
    messageWatermark = Math.max(messageWatermark, timestamp(row.time_updated) ?? 0);
    if ((row.type ?? data.role) !== "assistant" || head === undefined || at === undefined) continue;
    const model = tags(data.modelID ?? record(data.model).id ?? record(data.model).modelID);
    const numbers = { ...usage(data.tokens, "opencode"), ...compact({
      duration: elapsed(time.created, time.completed), estimatedUsd: num(data.cost),
    }) };
    push({ id: idFor("opencode", String(row.id)), source: "opencode", kind: "turn", at, repository: head.repository,
      label: "Assistant response", url: null,
      text: compact({ session: head.id, model, provider: tags(data.providerID ?? record(data.model).providerID) }),
      numbers: billing(numbers, model, tariff) });
  }
  const partQuery = v2 ? `SELECT message_id || ':' || ordinal AS id, session_id, type, time_created, time_updated, data FROM ${parts} WHERE time_updated >= ?`
    : `SELECT id, session_id, time_created, time_updated, data FROM ${parts} WHERE time_updated >= ?`;
  for (const row of db.prepare(partQuery).iterate(partWatermark)) {
    const data = parse(row.data);
    const head = ids.get(String(row.session_id));
    const state = record(data.state);
    const time = record(state.time ?? data.time);
    partWatermark = Math.max(partWatermark, timestamp(row.time_updated) ?? 0);
    const at = timestamp(time.start ?? row.time_created);
    if (!head || at === undefined) continue;
    const common = { id: idFor("opencode", String(row.id)), source: "opencode" as const, at, repository: head.repository, url: null };
    if ((row.type ?? data.type) === "tool") push({ ...common, kind: "tool", label: "Tool call",
      text: compact({ session: head.id, category: tags(data.tool), outcome: state.status === "error" ? "failed" :
        state.status === "completed" ? "success" : undefined }), numbers: compact({ duration: elapsed(time.start, time.end) }) });
    if ((row.type ?? data.type) === "compaction") push({ ...common, kind: "compaction", label: "Context compacted", text: { session: head.id }, numbers: {} });
  }
  storeEvidence(target, batch);
  const save = target.prepare(`INSERT INTO intelligence_cursor (source, file, position, fingerprint, state) VALUES ('opencode', ?, ?, '', '{}')
    ON CONFLICT(source, file) DO UPDATE SET position=excluded.position`);
  save.run(messageKey, messageWatermark);
  save.run(partKey, partWatermark);
  return written;
}

export function collectT3(target: Db, db: DatabaseSync, scope: Scope): number {
  const v2 = db.prepare("SELECT 1 FROM pragma_table_info('orchestration_events') WHERE name='application_event_version'").get();
  const table = v2 ? "orchestration_events" : "orchestration_v2_events";
  const idColumn = v2 ? "stream_id" : "thread_id";
  const projectPaths = new Map<string, unknown>();
  if (v2) {
    for (const row of db.prepare(`SELECT stream_id, payload_json FROM orchestration_events
      WHERE aggregate_kind='project' AND event_type IN ('project.created','project.updated') ORDER BY sequence`).iterate()) {
      const path = parse(row.payload_json).workspaceRoot;
      if (typeof path === "string") projectPaths.set(String(row.stream_id), path);
    }
  }
  const heads = new Map<string, SessionState>();
  const observed = new Map<string, Evidence>();
  const superseded = new Set<string>();
  const nativeTurns = target.prepare(`SELECT record FROM intelligence_event WHERE kind = 'turn' AND source IN ('codex','claude','opencode')
    AND at = ? AND json_extract(record, '$.text.session') = ?`);
  for (const row of db.prepare(`SELECT ${idColumn} AS thread, event_id, event_type, payload_json, occurred_at,
    ${v2 ? "metadata_json" : "driver"} AS meta FROM ${table} WHERE
    event_type IN ('thread.created','thread.metadata-updated','thread.pull-request-synced','provider-turn.updated',
      'runtime-request.updated','thread.pull-request-link-updated','subagent.updated') ORDER BY sequence`).iterate()) {
    const raw = String(row.thread);
    const data = parse(row.payload_json);
    const at = timestamp(row.occurred_at);
    if (at === undefined) continue;
    let head = heads.get(raw);
    if (!head) heads.set(raw, head = { id: idFor("t3", raw), start: at });
    head.last = at;
    const id = head.id!;
    if (String(row.event_type).startsWith("thread.")) {
      head.repository = scope(data.worktreePath ?? projectPaths.get(String(data.projectId))) ?? head.repository ?? null;
      const model = tags(record(data.modelSelection).model);
      if (model) head.model = model;
      const parent = str(record(data.delegatedFrom ?? data.forkedFrom).threadId);
      if (parent) head.parent = idFor("t3", parent);
      const pr = record(data.linkedPullRequest ?? data.pullRequest ?? data);
      const prUrl = str(pr.url);
      const match = prUrl?.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)$/i);
      if (match) {
        const repository = `github:${match[1]?.toLowerCase()}`;
        const targetKey = `${repository}#${match[2]}`;
        const linkId = opaque(`${id}:${targetKey}`);
        observed.set(linkId, { id: linkId, kind: "attribution", at, source: "t3", repository,
          label: "Explicit pull request link", url: prUrl ?? null, text: { session: id, target: targetKey, outcome: "verified" }, numbers: {} });
      }
    }
    const completedAt = timestamp(data.completedAt);
    if (row.event_type === "provider-turn.updated" && data.promptDropped !== true && completedAt !== undefined) {
      const model = tags(data.model) ?? head.model;
      const provider = tags(v2 ? parse(row.meta).driver : row.meta);
      const nativeRef = record(data.nativeThreadRef);
      const nativeId = str(nativeRef.id ?? nativeRef.value ?? nativeRef.threadId);
      const adapter = provider === "claudeCode" ? "claude" : provider;
      const turnId = idFor("t3", str(data.id) ?? String(row.event_id));
      const nativeSession = nativeId && (adapter === "claude" || adapter === "codex" || adapter === "opencode") ? idFor(adapter, nativeId) : undefined;
      const fallback: Evidence<"turn"> = { id: turnId, kind: "turn", source: "t3", at: completedAt,
        repository: head.repository ?? null, label: "Provider turn", url: null, text: compact({ session: id, nativeSession, model, provider }),
        numbers: { ...usage(data.turnTokenUsage ?? data.tokenUsage, "t3"), ...compact({ duration: elapsed(data.startedAt, data.completedAt) }) } };
      if (nativeSession && nativeTurns.all(completedAt, nativeSession).some((row) =>
        nativeReplacesT3Turn(JSON.parse(String(row.record)) as Evidence<"turn">, fallback))) {
        superseded.add(turnId);
        observed.delete(turnId);
      }
      if (superseded.has(turnId)) continue;
      observed.set(turnId, fallback);
    }
    if (row.event_type === "runtime-request.updated" && data.status === "resolved" &&
        ["approval", "user_input", "command_approval", "file_change_approval"].some((kind) => String(data.kind).includes(kind))) {
      const requestId = idFor("t3", str(data.id) ?? String(row.event_id));
      observed.set(requestId, { id: requestId, kind: "intervention", source: "t3", at: timestamp(data.resolvedAt) ?? at,
        repository: head.repository ?? null, label: "Human response", url: null,
        text: compact({ session: id, category: tags(data.kind), outcome: tags(data.decision) }), numbers: {} });
    }
  }
  const sessions = [...heads.values()].flatMap((head) => session("t3", head) ?? []);
  storeEvidence(target, [...sessions, ...observed.values()], [],
    [...superseded].map((id) => ({ source: "t3", kind: "turn", id })));
  return sessions.length + observed.size;
}

export async function collectAgents(db: Db, config: OverviewConfig): Promise<readonly string[]> {
  const known = db.prepare("SELECT key, local_path FROM repository WHERE local_path IS NOT NULL").all()
    .sort((a, b) => String(b.local_path).length - String(a.local_path).length);
  const scope = (directory: unknown) => {
    if (typeof directory !== "string") return null;
    const repo = known.find((candidate) => {
      const diff = relative(String(candidate.local_path), directory);
      return !isAbsolute(diff) && diff !== ".." && !diff.startsWith("../") && !diff.startsWith("..\\");
    });
    return repo ? String(repo.key) : null;
  };
  const home = homedir();
  const defaults = {
    codex: join(process.env.CODEX_HOME ?? join(home, ".codex"), "sessions"),
    claude: join(process.env.CLAUDE_CONFIG_DIR ?? join(home, ".claude"), "projects"),
    opencode: join(process.env.XDG_DATA_HOME ?? join(home, ".local", "share"), "opencode", "opencode.db"),
    t3: join(join(home, ".t3"), "userdata", "statev2.sqlite"),
    gemini: join(home, ".gemini", "tmp"),
  };
  const warnings: string[] = [];
  for (const source of ["codex", "claude", "opencode", "t3", "gemini"] as const) {
    const setting = config.intelligence?.agents?.[source];
    if (!setting) continue;
    const path = setting === true ? defaults[source] : setting;
    let status: "partial" | "failed" | "unavailable" = "partial";
    try {
      if (!existsSync(path)) status = "unavailable";
      else if (source === "codex" || source === "claude" || source === "gemini") await collectLogs(db, source, path, scope, config.intelligence?.tariffs);
      else {
        const input = new DatabaseSync(path, { readOnly: true });
        try {
          if (source === "opencode") {
            // Take the ledger lock before reading the provider so concurrent syncs cannot write an older snapshot last.
            transaction(db, () => {
              input.exec("BEGIN");
              collectOpenCode(db, input, scope, config.intelligence?.tariffs);
              input.exec("COMMIT");
            }, "immediate");
          } else collectT3(db, input, scope);
        } finally { input.close(); }
      }
    } catch {
      status = "failed";
    }
    if (status !== "partial") warnings.push(`Agent source ${source} is ${status}. Check its local storage path and supported format.`);
    storeEvidence(db, [], ["session", "turn"].map((kind) => ({
      source, kind: kind as "session" | "turn", repository: null, from: null, through: Date.now(), status,
    })));
  }
  return warnings;
}
