import type { Database } from "bun:sqlite";

export function hasTable(db: Database, name: string): boolean {
  return !!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

// The `meta` table holds the schema version of memory.db and ops.db alike. 0 means a database without one.
export function schemaVersion(db: Database): number {
  if (!hasTable(db, "meta")) return 0;
  const row = db.query("SELECT value FROM meta WHERE key='schema_version'").get() as { value: string } | null;
  return row ? Number(row.value) : 0;
}
