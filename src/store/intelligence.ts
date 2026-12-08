import type { Db } from "./db.ts";
import { transaction } from "./db.ts";
import { isEvidence, type Coverage, type Evidence, type Extension, type Project } from "../intelligence/evidence.ts";

export function storeEvidence(db: Db, events: readonly Evidence[], coverage: readonly Coverage[] = [],
  superseded: readonly Pick<Evidence, "source" | "kind" | "id">[] = []): void {
  const write = () => {
    if (superseded.length) {
      const remove = db.prepare("DELETE FROM intelligence_event WHERE source = ? AND kind = ? AND id = ?");
      for (const key of superseded) remove.run(key.source, key.kind, key.id);
    }
    const insert = db.prepare(`
      INSERT INTO intelligence_event (source, kind, id, repository, at, record)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(source, kind, id) DO UPDATE SET repository = excluded.repository,
        at = excluded.at, record = excluded.record
    `);
    for (const event of events) {
      if (!isEvidence(event)) throw new Error("Invalid intelligence evidence.");
      insert.run(event.source, event.kind, event.id, event.repository, event.at, JSON.stringify(event));
    }
    const seen = db.prepare(`
      INSERT INTO intelligence_coverage (source, kind, repository, record) VALUES (?, ?, ?, ?)
      ON CONFLICT(source, kind, repository) DO UPDATE SET record = excluded.record
    `);
    for (const entry of coverage) {
      const key = [entry.source, entry.kind, entry.repository ?? ""] as const;
      const existing = db.prepare("SELECT record FROM intelligence_coverage WHERE source = ? AND kind = ? AND repository = ?").get(...key);
      const previous = existing ? JSON.parse(String(existing.record)) as Coverage : undefined;
      // Preserve a proven contiguous interval when a short refresh overlaps it.
      const merged = entry.from !== null && previous?.status === "complete" && previous.from !== null &&
        entry.status === "complete" && entry.from <= previous.through && previous.from <= entry.through
        ? { ...entry, from: Math.min(entry.from, previous.from), through: Math.max(entry.through, previous.through) }
        : entry;
      seen.run(...key, JSON.stringify(merged));
    }
  };
  if (db.isTransaction) write();
  else transaction(db, write);
}

export function readExtension(db: Db, from: number, to: number, projects: readonly Project[] = []): Extension {
  const rows = db.prepare(`
    SELECT record FROM intelligence_event
    WHERE at BETWEEN ? AND ?
    UNION ALL
    SELECT record FROM intelligence_event e
    WHERE at < ? AND (
      kind IN ('pull','issue','deployment','remediation','incident')
      OR (kind IN ('size','coverage','dependency','dependencyScan','vulnerability','advisoryScan','edge') AND at = (
        SELECT max(at) FROM intelligence_event WHERE kind = e.kind AND repository IS e.repository AND source = e.source AND at < ?
      ))
      OR (kind = 'session' AND (
        json_extract(record, '$.numbers.finishedAt') >= ?
        OR id IN (SELECT json_extract(record, '$.text.session') FROM intelligence_event WHERE at BETWEEN ? AND ?)
        OR id IN (SELECT json_extract(record, '$.text.nativeSession') FROM intelligence_event WHERE kind = 'turn' AND at BETWEEN ? AND ?)
      ))
    )
  `).all(from, to, from, from, from, from, to, from, to);
  return {
    events: rows.map((row) => JSON.parse(String(row.record)) as Evidence),
    coverage: db.prepare("SELECT record FROM intelligence_coverage ORDER BY source, kind, repository").all()
      .map((row) => JSON.parse(String(row.record)) as Coverage),
    projects,
  };
}

export function deleteEvidence(db: Db, source: string): number {
  return transaction(db, () => {
    db.prepare("DELETE FROM intelligence_cursor WHERE source = ?").run(source);
    db.prepare("DELETE FROM intelligence_coverage WHERE source = ?").run(source);
    return Number(db.prepare("DELETE FROM intelligence_event WHERE source = ?").run(source).changes);
  });
}
