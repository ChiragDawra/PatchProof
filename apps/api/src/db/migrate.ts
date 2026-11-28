import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { nowIso, type Db } from "./connection";

export const MIGRATIONS_DIR = fileURLToPath(new URL("./migrations/", import.meta.url));

export interface Migration {
  id: string;
  sql: string;
}

export function loadMigrations(dir: string = MIGRATIONS_DIR): Migration[] {
  return readdirSync(dir)
    .filter((f) => /^\d{3}_[a-z0-9_]+\.sql$/.test(f))
    .sort()
    .map((f) => ({ id: f.replace(/\.sql$/, ""), sql: readFileSync(join(dir, f), "utf8") }));
}

function ensureMigrationsTable(db: Db): void {
  db.exec(
    "CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL)",
  );
}

export function pendingMigrations(db: Db, migrations: Migration[] = loadMigrations()): string[] {
  ensureMigrationsTable(db);
  const rows = db.prepare("SELECT id FROM schema_migrations").all() as Array<{ id: string }>;
  const applied = new Set(rows.map((r) => r.id));
  return migrations.filter((m) => !applied.has(m.id)).map((m) => m.id);
}

/** Applies each pending migration in its own transaction. Returns the applied ids. */
export function runMigrations(db: Db, migrations: Migration[] = loadMigrations()): string[] {
  const pending = new Set(pendingMigrations(db, migrations));
  const applied: string[] = [];
  for (const migration of migrations) {
    if (!pending.has(migration.id)) continue;
    db.transaction(() => {
      db.exec(migration.sql);
      db.prepare("INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)").run(
        migration.id,
        nowIso(),
      );
    })();
    applied.push(migration.id);
  }
  return applied;
}
