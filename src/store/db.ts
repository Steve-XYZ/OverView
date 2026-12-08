/**
 * SQLite access via Node's built-in `node:sqlite`, so the tool stays dependency-free
 * and needs no native build step. The rest of the codebase talks to `writes.ts` and
 * `reads.ts`; only this file knows the driver.
 */

import { DatabaseSync } from "node:sqlite";
import { closeSync, constants, fchmodSync, fstatSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { MIGRATIONS } from "./schema.ts";

export type Db = DatabaseSync;

export function openDatabase(path: string): Db {
  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    secureDatabaseFile(path, true);
    if (process.platform !== "win32") {
      for (const suffix of ["-wal", "-shm", "-journal"]) secureDatabaseFile(path + suffix, false);
    }
  }
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  migrate(db);
  return db;
}

function secureDatabaseFile(path: string, create: boolean): void {
  let fd: number;
  try {
    const platformFlags = process.platform === "win32" ? 0 :
      constants.O_NONBLOCK | (create ? 0 : constants.O_NOFOLLOW);
    fd = openSync(path, constants.O_RDWR | (create ? constants.O_CREAT : 0) | platformFlags, 0o600);
  } catch (error) {
    if (!create && (error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new Error(`SQLite data must be a regular file: ${path}`);
    if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
      if (info.uid !== process.getuid?.()) {
        throw new Error(`SQLite data permissions must be restricted by the file owner: ${path}`);
      }
      fchmodSync(fd, 0o600);
    }
  } finally {
    closeSync(fd);
  }
}

export function migrate(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migration (
      name       TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    )
  `);
  for (const migration of MIGRATIONS) {
    db.exec("BEGIN IMMEDIATE");
    try {
      if (db.prepare("SELECT 1 FROM schema_migration WHERE name = ?").get(migration.name)) {
        db.exec("COMMIT");
        continue;
      }
      db.exec(migration.sql);
      db.prepare("INSERT INTO schema_migration (name, applied_at) VALUES (?, ?)").run(
        migration.name,
        new Date().toISOString(),
      );
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw new Error(`Migration ${migration.name} failed: ${describe(error)}`, { cause: error });
    }
  }
}

/** Run `body` inside a transaction, rolling back on throw. */
export function transaction<T>(db: Db, body: () => T, mode: "deferred" | "immediate" = "deferred"): T {
  db.exec(mode === "immediate" ? "BEGIN IMMEDIATE" : "BEGIN");
  try {
    const result = body();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
