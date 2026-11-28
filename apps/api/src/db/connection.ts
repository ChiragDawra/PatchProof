import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";

export type Db = Database.Database;

/** Opens SQLite with WAL (file databases), foreign keys and a busy timeout. */
export function openDatabase(path: string): Db {
  const inMemory = path === ":memory:";
  if (!inMemory) mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma("foreign_keys = ON");
  if (!inMemory) db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");
  return db;
}

/** UTC ISO-8601 with milliseconds and Z (docs/DATABASE_DESIGN.md storage rules). */
export function nowIso(): string {
  return new Date().toISOString();
}
