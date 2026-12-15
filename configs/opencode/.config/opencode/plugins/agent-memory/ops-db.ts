import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { logLine } from "./log";
import { opsDbPath } from "./paths";

// ops.db holds the two run logs. They are write-heavy, disposable and pruned, so they live apart from memory.db.
export const OPS_SCHEMA_VERSION = 2;
export const LOG_TABLES = ["injection_log", "distill_log"] as const;
type LogTable = (typeof LOG_TABLES)[number];

const COLUMNS: Record<LogTable, string[]> = {
  injection_log: ["id", "session_id", "message_id", "trigger", "started_at", "landed_at", "haiku_ms", "search_ms", "total_ms", "skipped_reason",
    "query_json", "hit_ids_json", "kept_ids_json", "new_ids_json", "hits_json", "injected_chars", "landed_before_turn_end", "error"],
  distill_log: ["id", "session_id", "from_seq", "to_seq", "started_at", "ms", "haiku_ms", "episodes_n", "facts_written_n", "facts_rejected_n",
    "facts_by_kind_json", "rejections_json", "error"],
};

const DAY_MS = 86_400_000;
const DEFAULT_RETENTION_DAYS = 90;
const VACUUM_ROWS = 1000;

export function openOpsDb(path = opsDbPath(), options: { readonly?: boolean } = {}): Database {
  if (options.readonly) {
    const db = new Database(path, { readonly: true });
    db.run("PRAGMA busy_timeout = 5000");
    return db;
  }
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  try {
    db.run("PRAGMA journal_mode = WAL");
    db.run("PRAGMA busy_timeout = 5000");
    db.run("PRAGMA synchronous = NORMAL");
    db.transaction(() => {
      db.run("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      if (opsSchemaVersion(db) < 1) db.run(SCHEMA_V1);
      if (opsSchemaVersion(db) < 2) migrateV2(db);
      db.run(`INSERT INTO meta(key, value) VALUES('schema_version', '${OPS_SCHEMA_VERSION}') ON CONFLICT(key) DO UPDATE SET value=excluded.value`);
    }).immediate();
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

const SCHEMA_V1 = `
  CREATE TABLE IF NOT EXISTS injection_log (
    id INTEGER PRIMARY KEY,
    session_id TEXT NOT NULL,
    message_id TEXT,
    trigger TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    landed_at INTEGER,
    haiku_ms INTEGER,
    search_ms INTEGER,
    total_ms INTEGER,
    skipped_reason TEXT,
    query_json TEXT,
    hit_ids_json TEXT,
    kept_ids_json TEXT,
    new_ids_json TEXT,
    hits_json TEXT,
    injected_chars INTEGER NOT NULL DEFAULT 0,
    landed_before_turn_end INTEGER,
    error TEXT
  );
  CREATE INDEX IF NOT EXISTS injection_log_session_idx ON injection_log(session_id, id);
  CREATE TABLE IF NOT EXISTS distill_log (
    id INTEGER PRIMARY KEY,
    session_id TEXT NOT NULL,
    from_seq INTEGER,
    to_seq INTEGER,
    started_at INTEGER NOT NULL,
    ms INTEGER,
    haiku_ms INTEGER,
    episodes_n INTEGER NOT NULL DEFAULT 0,
    facts_written_n INTEGER NOT NULL DEFAULT 0,
    facts_rejected_n INTEGER NOT NULL DEFAULT 0,
    facts_by_kind_json TEXT,
    rejections_json TEXT,
    error TEXT
  );
  CREATE INDEX IF NOT EXISTS distill_log_session_idx ON distill_log(session_id, id);
`;

// The agent distiller logs what each run did: model steps and calls, action counts, changed paragraphs and a compact trace.
const DISTILL_AGENT_COLUMNS = [
  "steps INTEGER", "model_calls INTEGER", "actions_json TEXT", "replaced_n INTEGER NOT NULL DEFAULT 0", "removed_n INTEGER NOT NULL DEFAULT 0", "trace_json TEXT",
];

function migrateV2(db: Database) {
  const have = new Set((db.query("PRAGMA table_info(distill_log)").all() as Array<{ name: string }>).map((column) => column.name));
  for (const column of DISTILL_AGENT_COLUMNS) {
    if (!have.has(column.split(" ")[0])) db.run(`ALTER TABLE distill_log ADD COLUMN ${column}`);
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
    db.run("PRAGMA busy_timeout = 250");
    shared = { path, db };
    failing = false;
    return db;
  } catch (error) {
    reportFailure("ops db open failed", error);
    return undefined;
  }
}

// Run one log write. A failure is logged once, never thrown, and the next call reopens the file.
export function writeOps(what: string, fn: (db: Database) => void): void {
  const db = opsHandle();
  if (!db) return;
  try {
    fn(db);
    failing = false;
  } catch (error) {
    reportFailure(`${what} failed`, error);
    closeOps();
  }
}

export function closeOps() {
  try { shared?.db.close(); } catch { /* already closed */ }
  shared = undefined;
}

function reportFailure(what: string, error: unknown) {
  if (failing) return;
  failing = true;
  logLine("ERROR", `${what}: ${String(error)}`);
}

function openRecovering(path: string): Database {
  try {
    return openOpsDb(path);
  } catch (error) {
    if (!/not a database|malformed|corrupt/i.test(String(error))) throw error;
    const aside = `${path}.corrupt-${Date.now()}`;
    renameSync(path, aside);
    for (const suffix of ["-wal", "-shm"]) rmSync(path + suffix, { force: true });
    logLine("ERROR", `ops db is corrupt (${String(error)}); moved to ${aside} and recreated`);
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

// ---- migration from memory.db -------------------------------------------------------------------------

const moveFailuresLogged = new Set<string>();

// Copy the old log tables out of memory.db and drop them. Runs on every open until the old tables are gone,
// so rows that an older process still wrote there are copied too. On any failure the old tables stay.
export function moveLogsToOps(memory: Database, opsPath: string) {
  const present = () => LOG_TABLES.filter((name) => !!memory.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
  if (!present().length) return;
  try {
    const ops = openRecovering(opsPath);
    try {
      // The write lock on memory.db keeps an older process from adding rows between the copy and the drop.
      memory.transaction(() => {
        for (const name of present()) {
          copyTable(memory, ops, name);
          memory.run(`DROP TABLE ${name}`);
        }
      }).immediate();
    } finally {
      ops.close();
    }
  } catch (error) {
    if (!moveFailuresLogged.has(opsPath)) logLine("ERROR", `moving the run logs to ops.db failed, the old tables stay in memory.db: ${String(error)}`);
    moveFailuresLogged.add(opsPath);
  }
}

function copyTable(memory: Database, ops: Database, name: LogTable) {
  // A table left at schema v2 lacks the keep columns; the missing ones stay NULL.
  const have = new Set((memory.query(`PRAGMA table_info(${name})`).all() as Array<{ name: string }>).map((column) => column.name));
  const columns = COLUMNS[name].filter((column) => have.has(column));
  const rows = memory.query(`SELECT ${columns.join(", ")} FROM ${name}`).all() as Array<Record<string, unknown>>;
  const insert = ops.query(`INSERT OR IGNORE INTO ${name}(${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`);
  ops.transaction(() => {
    for (const row of rows) insert.run(...(columns.map((column) => row[column]) as any[]));
  }).immediate();
  const copied = new Set((ops.query(`SELECT id FROM ${name}`).all() as Array<{ id: number }>).map((row) => row.id));
  const missing = rows.filter((row) => !copied.has(row.id as number)).length;
  if (missing) throw new Error(`${name}: ${missing} of ${rows.length} rows missing after the copy`);
}

// ---- retention ------------------------------------------------------------------------------------------

// 0 keeps everything. A missing or invalid value falls back to the default.
export function retentionDays(): number {
  const raw = process.env.AGENT_MEMORY_OPS_RETENTION_DAYS?.trim();
  if (!raw) return DEFAULT_RETENTION_DAYS;
  const days = Number(raw);
  return Number.isFinite(days) && days >= 0 ? days : DEFAULT_RETENTION_DAYS;
}

export interface PruneResult {
  injection: number;
  distill: number;
  vacuumed: boolean;
}

export function pruneOps(db: Database, options: { days?: number; now?: number } = {}): PruneResult {
  const days = options.days ?? retentionDays();
  const result: PruneResult = { injection: 0, distill: 0, vacuumed: false };
  if (!(days > 0)) return result;
  const cutoff = (options.now ?? Date.now()) - days * DAY_MS;
  db.transaction(() => {
    result.injection = db.query("DELETE FROM injection_log WHERE started_at < ?").run(cutoff).changes;
    result.distill = db.query("DELETE FROM distill_log WHERE started_at < ?").run(cutoff).changes;
  }).immediate();
  if (result.injection + result.distill === 0) return result;
  try {
    if (result.injection + result.distill > VACUUM_ROWS) {
      db.run("VACUUM");
      result.vacuumed = true;
    }
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  } catch (error) {
    // A reader holding the file blocks VACUUM and the checkpoint; the next run reclaims the space.
    logLine("ERROR", `ops db compaction skipped: ${String(error)}`);
  }
  return result;
}

// Prune now and then once a day. The timer never keeps the process alive.
export function startOpsRetention(): () => void {
  const run = () => {
    try {
      const db = opsHandle();
      if (!db) return;
      const result = pruneOps(db);
      if (result.injection + result.distill) {
        logLine("INFO", `ops db pruned: ${result.injection} injection_log and ${result.distill} distill_log rows older than ${retentionDays()} days${result.vacuumed ? ", vacuumed" : ""}`);
      }
    } catch (error) {
      logLine("ERROR", `ops db prune failed: ${String(error)}`);
    }
  };
  run();
  const timer = setInterval(run, DAY_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}

// ---- status -------------------------------------------------------------------------------------------------

export interface OpsStatus {
  path: string;
  bytes: number;
  schemaVersion: number;
  retentionDays: number;
  tables: Record<LogTable, { rows: number; oldest: number | null; newest: number | null }>;
}

export function opsStatus(db: Database, path = opsDbPath()): OpsStatus {
  const table = (name: LogTable) => db.query(`SELECT COUNT(*) AS rows, MIN(started_at) AS oldest, MAX(started_at) AS newest FROM ${name}`).get() as
    { rows: number; oldest: number | null; newest: number | null };
  return {
    path, bytes: statSync(path).size, schemaVersion: opsSchemaVersion(db), retentionDays: retentionDays(),
    tables: { injection_log: table("injection_log"), distill_log: table("distill_log") },
  };
}

export function opsStatusLine(db: Database | undefined, path = opsDbPath()): string {
  if (!db) return "ops db: not available";
  const s = opsStatus(db, path);
  return `ops db: ${s.tables.injection_log.rows} injection_log + ${s.tables.distill_log.rows} distill_log rows, ${(s.bytes / 1_048_576).toFixed(1)} MiB, ` +
    `retention ${s.retentionDays ? `${s.retentionDays} days` : "off"}`;
}
