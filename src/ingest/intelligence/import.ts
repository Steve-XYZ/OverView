import { stat } from "node:fs/promises";
import { boundedLines } from "./lines.ts";
import { isEvidence, record, type Evidence } from "../../intelligence/evidence.ts";
import type { Db } from "../../store/db.ts";
import { opaque } from "../../intelligence/redaction.ts";
import { storeEvidence } from "../../store/intelligence.ts";
import { transaction } from "../../store/db.ts";

export async function importEvidence(db: Db, path: string): Promise<number> {
  const supported = new Set(["ci", "deployment", "incident", "remediation", "coverage", "test", "dependency",
    "vulnerability", "edge", "attribution", "issue", "reopen", "milestone", "turn", "session"]);
  const limit = 64 * 1024 * 1024;
  if ((await stat(path)).size > limit) throw new Error("Evidence import exceeds 64 MiB. Split it into smaller batches.");
  const evidence: Evidence[] = [];
  let offset = 0;
  for await (const line of boundedLines(path, 32_768, { keepFinal: true })) {
    const text = line.text;
    offset++;
    if (text === null || line.offset > limit || evidence.length >= 200_000) throw new Error("Evidence import exceeds its batch limit.");
    if (!text.trim()) continue;
    let input: unknown;
    try { input = JSON.parse(text); } catch { throw new Error(`Invalid JSON at evidence line ${offset}.`); }
    const item = { ...record(input), source: "import" };
    if (!isEvidence(item) || !supported.has(item.kind)) throw new Error(`Invalid evidence at line ${offset}.`);
    if (item.kind === "coverage" && (item.numbers.covered ?? Infinity) > (item.numbers.total ?? -1)) {
      throw new Error(`Covered lines exceed measured lines at evidence line ${offset}.`);
    }
    if (item.kind === "deployment" && item.text.environment !== "production" && item.text.environment !== "staging") {
      throw new Error(`Deployment environment is required at evidence line ${offset}.`);
    }
    evidence.push(item);
  }
  // Validation finishes before the first persistent write.
  transaction(db, () => {
    const put = db.prepare(`INSERT INTO intelligence_event (source, kind, id, repository, at, record)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(source, kind, id) DO UPDATE SET
      repository=excluded.repository, at=excluded.at, record=excluded.record`);
    for (const event of evidence) put.run(event.source, event.kind, event.id, event.repository, event.at, JSON.stringify(event));
  });
  return evidence.length;
}

export async function importLcov(db: Db, path: string, repository: string, at = Date.now()): Promise<number> {
  const files = new Map<string, Map<number, boolean>>();
  let current: Map<number, boolean> | undefined;
  for await (const { text } of boundedLines(path, 32_768, { keepFinal: true })) {
    if (text === null) throw new Error("LCOV line exceeds the import limit.");
    if (text.startsWith("SF:")) {
      const name = text.slice(3).replaceAll("\\", "/");
      current = files.get(name) ?? new Map();
      files.set(name, current);
    } else if (text.startsWith("DA:") && current) {
      const [rawLine, rawHits] = text.slice(3).split(",");
      const line = Number(rawLine);
      const hits = Number(rawHits);
      if (Number.isSafeInteger(line) && line > 0 && Number.isSafeInteger(hits) && hits >= 0) {
        current.set(line, hits > 0 || current.get(line) === true);
      }
    } else if (text === "end_of_record") current = undefined;
  }
  const lines = [...files.values()];
  const total = lines.reduce((sum, file) => sum + file.size, 0);
  if (total === 0) throw new Error("No measured source lines found in LCOV report.");
  const covered = lines.reduce((sum, file) => sum + [...file.values()].filter(Boolean).length, 0);
  storeEvidence(db, [{
    id: opaque(`${repository}:lcov:${at}`), kind: "coverage", source: "import", repository, at,
    label: "LCOV line coverage", url: null, text: { category: "lcov" }, numbers: { covered, total },
  }]);
  return total;
}
