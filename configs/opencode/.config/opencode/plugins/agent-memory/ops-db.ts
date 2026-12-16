import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { writeDbError } from "./db-errors";
import { importLegacyLogs } from "./legacy-logs";
import { opsDbPath } from "./paths";

// ops.db holds the logs table and nothing else of value: it is write-heavy and rotates by age (see appendLog).
export const OPS_SCHEMA_VERSION = 3;

export const KINDS = ["recall", "distill", "audit", "diag"] as const;
export type LogKind = (typeof KINDS)[number];
export type LogLevel = "info" | "warn" | "error";

export interface LogEntry {
  kind: LogKind;
  level?: LogLevel;
  // Defaults to the time of the append.
  ts?: number;
  sessionId?: string | null;
  // What the row is about: a message id, a file path or a message range.
  ref?: string | null;
  durationMs?: number | null;
  // Human-readable and searchable.
  text: string;
  // Anything else typed, as JSON.
  data?: unknown;
}

const TEXT_CHARS = 4000;

export function insertEntry(db: Database, entry: LogEntry, now = Date.now()) {
  db.query("INSERT INTO log(ts, kind, level, session_id, ref, duration_ms, text, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
    entry.ts ?? now, entry.kind, entry.level ?? "info", entry.sessionId ?? null, entry.ref ?? null, entry.durationMs ?? null,
    entry.text.slice(0, TEXT_CHARS), entry.data === undefined ? null : JSON.stringify(entry.data));
}

export function openOpsDb(path = opsDbPath(), options: { readonly?: boolean } = {}): Database {
  if (options.readonly) {
    const db = new Database(path, { readonly: true });
    db.run("PRAGMA busy_timeout = 5000");
    return db;
  }
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  let leftovers: string[] = [];
  try {
    db.run("PRAGMA journal_mode = WAL");
    db.run("PRAGMA busy_timeout = 5000");
    db.run("PRAGMA synchronous = NORMAL");
    db.transaction(() => {
      db.run("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      if (opsSchemaVersion(db) < 3) leftovers = migrateV3(db, dirname(path));
      db.run(`INSERT INTO meta(key, value) VALUES('schema_version', '${OPS_SCHEMA_VERSION}') ON CONFLICT(key) DO UPDATE SET value=excluded.value`);
    }).immediate();
    for (const file of leftovers) rmSync(file, { force: true });
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

export function opsSchemaVersion(db: Database): number {
  const meta = db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='meta'").get();
  if (!meta) return 0;
  const row = db.query("SELECT value FROM meta WHERE key='schema_version'").get() as { value: string } | null;
  return row ? Number(row.value) : 0;
}

// One table for every kind of log row. The old per-kind tables and files are imported once; their data is disposable, so a failed import is skipped.
function migrateV3(db: Database, dir: string): string[] {
  db.run(`
    CREATE TABLE IF NOT EXISTS log (
      id INTEGER PRIMARY KEY,
      ts INTEGER NOT NULL,
      kind TEXT NOT NULL,
      level TEXT NOT NULL CHECK (level IN ('info', 'warn', 'error')),
      session_id TEXT,
      ref TEXT,
      duration_ms INTEGER,
      text TEXT,
      data TEXT
    );
    CREATE INDEX IF NOT EXISTS log_ts_idx ON log(ts);
    CREATE INDEX IF NOT EXISTS log_kind_ts_idx ON log(kind, ts);
    CREATE INDEX IF NOT EXISTS log_session_ts_idx ON log(session_id, ts);
    CREATE VIRTUAL TABLE IF NOT EXISTS log_fts USING fts5(
      text,
      content='log',
      content_rowid='id',
      tokenize="porter unicode61 tokenchars '_'"
    );
    CREATE TRIGGER IF NOT EXISTS log_ai AFTER INSERT ON log BEGIN
      INSERT INTO log_fts(rowid, text) VALUES (new.id, new.text);
    END;
    CREATE TRIGGER IF NOT EXISTS log_ad AFTER DELETE ON log BEGIN
      INSERT INTO log_fts(log_fts, rowid, text) VALUES ('delete', old.id, old.text);
    END;
  `);
  try {
    return importLegacyLogs(db, dir, (entry) => insertEntry(db, entry));
  } catch (error) {
    writeDbError(`importing the old logs failed, they are dropped: ${String(error)}`);
    db.run("DROP TABLE IF EXISTS injection_log; DROP TABLE IF EXISTS distill_log");
    return [];
  }
}

// ---- shared handle for the plugin process ---------------------------------------------------------

let shared: { path: string; db: Database } | undefined;
let failing = false;

// The process-wide read-write handle, or undefined when ops.db cannot be opened. Never throws.
// A deleted file is recreated; a corrupt one is moved aside.
export function opsHandle(): Database | undefined {
  const path = opsDbPath();
  if (shared && (shared.path !== path || !existsSync(path))) closeOps();
  if (shared) return shared.db;
  try {
    const db = openRecovering(path);
    // The handle runs inside the shared server: a locked file must delay a log write only briefly.
    db.run("PRAGMA busy_timeout = 250");
    shared = { path, db };
    failing = false;
    return db;
  } catch (error) {
    if (!failing) writeDbError(`ops db open failed: ${String(error)}`);
    failing = true;
    return undefined;
  }
}

export function closeOps() {
  try { shared?.db.close(); } catch { /* already closed */ }
  shared = undefined;
}

function openRecovering(path: string): Database {
  try {
    return openOpsDb(path);
  } catch (error) {
    if (!/not a database|malformed|corrupt/i.test(String(error))) throw error;
    const aside = `${path}.corrupt-${Date.now()}`;
    renameSync(path, aside);
    for (const suffix of ["-wal", "-shm"]) rmSync(path + suffix, { force: true });
    writeDbError(`ops db is corrupt (${String(error)}); moved to ${aside} and recreated`);
    return openOpsDb(path);
  }
}

// Open ops.db for reading, or return undefined when it does not exist or cannot be read.
export function opsReader(path = opsDbPath()): Database | undefined {
  try {
    return existsSync(path) ? openOpsDb(path, { readonly: true }) : undefined;
  } catch {
    return undefined;
  }
}

// ---- status -------------------------------------------------------------------------------------------------

export interface OpsStatus {
  path: string;
  bytes: number;
  schemaVersion: number;
  retentionDays: number;
  kinds: Record<string, { rows: number; oldest: number; newest: number }>;
}

export function opsStatus(db: Database, path = opsDbPath()): OpsStatus {
  const rows = db.query("SELECT kind, COUNT(*) AS rows, MIN(ts) AS oldest, MAX(ts) AS newest FROM log GROUP BY kind").all() as Array<{ kind: string; rows: number; oldest: number; newest: number }>;
  return {
    path, bytes: statSync(path).size, schemaVersion: opsSchemaVersion(db), retentionDays: retentionDays(),
    kinds: Object.fromEntries(rows.sort((a, b) => KINDS.indexOf(a.kind as LogKind) - KINDS.indexOf(b.kind as LogKind)).map(({ kind, ...rest }) => [kind, rest])),
  };
}

export function opsStatusLine(db: Database | undefined, path = opsDbPath()): string {
  if (!db) return "ops db: not available";
  const s = opsStatus(db, path);
  const kinds = KINDS.map((kind) => `${s.kinds[kind]?.rows ?? 0} ${kind}`).join(" + ");
  return `ops db: ${kinds} log rows, ${(s.bytes / 1_048_576).toFixed(1)} MiB, retention ${s.retentionDays ? `${s.retentionDays} days` : "off"}`;
}

// ---- retention ------------------------------------------------------------------------------------------------

const DEFAULT_RETENTION_DAYS = 180;

// 0 keeps everything. A missing or invalid value falls back to the default.
export function retentionDays(): number {
  const raw = process.env.AGENT_MEMORY_LOG_RETENTION_DAYS?.trim();
  if (!raw) return DEFAULT_RETENTION_DAYS;
  const days = Number(raw);
  return Number.isFinite(days) && days >= 0 ? days : DEFAULT_RETENTION_DAYS;
}
