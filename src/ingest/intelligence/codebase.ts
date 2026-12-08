import { join, relative, isAbsolute } from "node:path";
import type { OverviewConfig, RepoConfig } from "../../config/config.ts";
import { MS_PER_DAY } from "../../domain/time.ts";
import type { RepositoryRecord } from "../../domain/types.ts";
import { num, record, str, type Evidence } from "../../intelligence/evidence.ts";
import { opaque } from "../../intelligence/redaction.ts";
import { transaction, type Db } from "../../store/db.ts";
import { storeEvidence } from "../../store/intelligence.ts";
import { runOrThrow } from "../exec.ts";
import { createExcludeFilter } from "../paths.ts";

export async function collectCodebase(db: Db, repo: RepoConfig, repository: RepositoryRecord,
  config: OverviewConfig, since: number): Promise<readonly string[]> {
  const observedThrough = Date.now();
  // Rescans replace whole UTC day buckets, so scan from the start of the first day.
  const scanStart = Math.floor(since / MS_PER_DAY) * MS_PER_DAY;
  const through = new Date(observedThrough).toISOString().slice(0, 10);
  const common = { source: "codebase" as const, repository: repository.key, url: null };
  const warnings: string[] = [];
  const excluded = createExcludeFilter(config.excludePaths);
  const utilityEnvironment = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    ["PATH", "HOME", "USERPROFILE", "SYSTEMROOT", "WINDIR", "LANG", "TMP", "TEMP", "TMPDIR"].includes(key.toUpperCase())));
  const query = { cwd: repo.path, timeoutMs: 120_000, env: utilityEnvironment };
  try {
    const ref = repository.headSha;
    if (!ref || !/^[a-f0-9]{40,64}$/i.test(ref)) throw new Error("No default branch head");
    const stdout = await runOrThrow("git", ["log", "--since-as-filter=" + new Date(scanStart).toISOString(),
      "--no-merges", "--no-ext-diff", "--no-textconv", "--format=%x1e%H%x00%cI", "--numstat", "--no-renames", "-z", ref, "--"], query);
    const events: Evidence<"file">[] = [];
    const buckets = new Map<string, { module: string; additions: number; deletions: number; changes: number; day: string }>();
    for (const block of stdout.split("\x1e")) {
      const fields = block.split("\0");
      const stamp = Date.parse(fields[1] ?? "");
      if (!Number.isFinite(stamp) || stamp < scanStart || stamp > observedThrough) continue;
      const day = new Date(stamp).toISOString().slice(0, 10);
      const changed = new Set<string>();
      for (const field of fields.slice(2)) {
        const parts = /^\s*(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(field);
        const file = parts?.[3];
        if (!parts || !file || excluded(file)) continue;
        const module = file.split("/").slice(0, 2).join("/").slice(0, 512);
        const key = `${day}\0${module}`;
        const bucket = buckets.get(key) ?? { module, day, changes: 0, additions: 0, deletions: 0 };
        bucket.additions += Number(parts[1]) || 0;
        bucket.deletions += Number(parts[2]) || 0;
        if (!changed.has(module)) bucket.changes++;
        changed.add(module);
        buckets.set(key, bucket);
      }
    }
    for (const [key, { module, day, changes, additions, deletions }] of buckets) {
      events.push({ ...common, id: opaque(`${repository.key}:${key}`), kind: "file", at: Date.parse(day),
        label: module, text: { module }, numbers: { changes, additions, deletions } });
    }
    transaction(db, () => {
      const current = new Set(events.map((event) => event.id));
      const missing = db.prepare(`SELECT id FROM intelligence_event WHERE source = 'codebase' AND kind = 'file'
        AND repository = ? AND at BETWEEN ? AND ? AND json_type(record, '$.numbers.changes') = 'integer'`)
        .all(repository.key, scanStart, observedThrough).flatMap(({ id }) => typeof id === "string" && !current.has(id)
          ? [{ source: "codebase" as const, kind: "file" as const, id }] : []);
      storeEvidence(db, events, [{ source: "codebase", kind: "file", repository: repository.key,
        from: scanStart, through: observedThrough, status: "partial" }], missing);
    }, "immediate");
  } catch {
    warnings.push(`Git module history could not be analyzed for ${repository.slug ?? "a local checkout"}.`);
  }
  try {
    const tracked = new Set((await runOrThrow("git", ["ls-files", "--cached", "-z"], query)).split("\0"));
    const normalizedPath = (value: string) => (isAbsolute(value) ? relative(repo.path, value) : value).replaceAll("\\", "/").replace(/^\.\//, "");
    const result: unknown = JSON.parse(await runOrThrow("scc", ["--format", "json", "--by-file", "--no-cocomo", "."], query));
    if (!Array.isArray(result)) throw new Error("Unexpected scc result");
    const events: Evidence[] = [];
    const modules = new Map<string, { lines: number; complexity: number; cyclomatic?: number; complexFunctions?: number }>();
    for (const raw of result) {
      const language = record(raw);
      const name = str(language.Name);
      if (!name) continue;
      const files = Array.isArray(language.Files) ? language.Files : null;
      if (!files) throw new Error("scc did not emit per-file records");
      let lines = 0;
      let count = 0;
      for (const rawFile of files) {
        const file = record(rawFile);
        const location = str(file.Location);
        const code = num(file.Code);
        if (!location || code === undefined) continue;
        const path = normalizedPath(location);
        if (!tracked.has(path) || excluded(path)) continue;
        const module = path.split("/").slice(0, 2).join("/").slice(0, 512);
        const summary = modules.get(module) ?? { lines: 0, complexity: 0 };
        summary.lines += code;
        // scc counts recognized branch/control constructs. It is a hotspot signal.
        summary.complexity += num(file.Complexity) ?? 0;
        modules.set(module, summary);
        lines += code;
        count++;
      }
      events.push({ ...common, id: opaque(`${repository.key}:${through}:size:${name}`), kind: "size", at: observedThrough,
        label: name.slice(0, 512), text: { language: name.slice(0, 512) }, numbers: { lines, files: count } });
    }
    try {
      const csv = await runOrThrow("lizard", ["--csv", "--ignore_warnings", "-1", "."], query);
      for (const line of csv.split("\n")) {
        const match = /^\d+,(\d+),\d+,\d+,\d+,"(?:[^"]|"")*","((?:[^"]|"")*)",/.exec(line);
        if (!match?.[2]) continue;
        const file = normalizedPath(match[2].replaceAll('""', '"'));
        if (!tracked.has(file) || excluded(file)) continue;
        const module = file.split("/").slice(0, 2).join("/").slice(0, 512);
        const summary = modules.get(module);
        if (!summary) continue;
        const cyclomatic = Number(match[1]);
        summary.cyclomatic = Math.max(summary.cyclomatic ?? 0, cyclomatic);
        summary.complexFunctions = (summary.complexFunctions ?? 0) + (cyclomatic >= 15 ? 1 : 0);
      }
    } catch { /* scc still supplies layout and a separate complexity signal. */ }
    for (const [module, numbers] of modules) {
      events.push({ ...common, id: opaque(`${repository.key}:${through}:inventory:${module}`), kind: "file", at: observedThrough,
        label: module, text: { module }, numbers });
    }
    storeEvidence(db, events, [{ source: "codebase", kind: "size", repository: repository.key, from: observedThrough,
      through: observedThrough, status: "complete" }]);
  } catch {
    warnings.push(`Source-size inventory unavailable for ${repository.slug ?? "a local checkout"}. Install scc and check ${join(repo.path, ".")}.`);
    storeEvidence(db, [], [{ source: "codebase", kind: "size", repository: repository.key, from: null,
      through: observedThrough, status: "unavailable" }]);
  }
  return warnings;
}
