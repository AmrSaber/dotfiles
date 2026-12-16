import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { logLine } from "./log";
import { dbPath } from "./paths";
import { schemaVersion } from "./sqlite";
import { expandIdentifiers, redact, type ToolRef } from "./text";

export const SCHEMA_VERSION = 8;

export interface SessionInput {
  id: string;
  title?: string | null;
  directory?: string | null;
  parentId?: string | null;
  createdAt?: number | null;
  updatedAt?: number | null;
}

export interface MessageInput {
  id: string;
  role: "user" | "assistant";
  ts: number;
  text: string;
  tools?: ToolRef[];
}

// `busyTimeoutMs` bounds how long a locked database blocks this thread; callers inside the shared server pass a short one.
export function openDb(path = dbPath(), options: { readonly?: boolean; busyTimeoutMs?: number } = {}): Database {
  const busyTimeoutMs = options.busyTimeoutMs ?? 5000;
  if (options.readonly) {
    const db = new Database(path, { readonly: true });
    db.run(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    return db;
  }
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  useWal(db);
  db.run(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
  db.run("PRAGMA foreign_keys = ON");
  migrate(db);
  return db;
}

// memory.db runs in WAL mode with synchronous NORMAL: a commit appends to the log without a disk sync, so a write
// inside the shared server takes about 0.1 ms, and readers in other processes do not block it. WAL is stored in the
// file, but converting a database from another mode needs exclusive access, so a connection that finds another mode
// waits briefly for other connections to close. When it cannot convert, it keeps the current mode and reports it
// once; the next open without other connections converts.
const SWITCH_ATTEMPTS = 10;
const SWITCH_WAIT_MS = 50;
let switchFailureLogged = false;

function useWal(db: Database) {
  db.run(`PRAGMA busy_timeout = ${SWITCH_WAIT_MS}`);
  const attempts = switchFailureLogged ? 1 : SWITCH_ATTEMPTS;
  for (let attempt = 1; ; attempt++) {
    try {
      const row = db.query("PRAGMA journal_mode = WAL").get() as { journal_mode: string };
      if (row.journal_mode === "wal") {
        db.run("PRAGMA synchronous = NORMAL");
        return;
      }
    } catch (error) {
      if (!isBusy(error)) throw error;
    }
    if (attempt >= attempts) break;
    Bun.sleepSync(SWITCH_WAIT_MS);
  }
  if (switchFailureLogged) return;
  switchFailureLogged = true;
  logLine("WARN", "memory.db stays in its old journal mode: another connection holds it, so it cannot switch to WAL until that closes");
}

export function dbExists(path = dbPath()): boolean {
  return existsSync(path);
}

// Open the database for one piece of work and close it afterwards.
export function withDb<T>(work: (db: Database) => T, options?: Parameters<typeof openDb>[1]): T {
  const db = openDb(undefined, options);
  try {
    return work(db);
  } finally {
    db.close();
  }
}

export function isBusy(error: unknown): boolean {
  return (error as { code?: string })?.code === "SQLITE_BUSY" || /database is locked/i.test(String(error));
}

const WRITE_ATTEMPTS = 3;
const WRITE_RETRY_MS = 500;

// Run a write inside the shared server, where another process might hold memory.db for a moment. A busy write waits
// and retries twice without blocking the event loop. Returns whether the write happened; never throws.
export async function writeWithRetry(what: string, write: () => void): Promise<boolean> {
  for (let attempt = 1; ; attempt++) {
    try {
      write();
      return true;
    } catch (error) {
      if (attempt < WRITE_ATTEMPTS && isBusy(error)) {
        await Bun.sleep(WRITE_RETRY_MS);
        continue;
      }
      logLine("ERROR", `${what} failed after ${attempt} attempt(s): ${String(error)}`);
      return false;
    }
  }
}

function migrate(db: Database) {
  // Versions 3, 4 and 7 only mark a version number: their schema changes moved to ops.db or were undone by a later step.
  const noop = () => {};
  const migrations: Array<(db: Database) => void> = [migrateV1, migrateV2, noop, noop, migrateV5, migrateV6, noop, migrateV8];
  // An up-to-date database must not take the write lock just to open.
  if (schemaVersion(db) >= migrations.length) return;
  // IMMEDIATE so two processes opening a fresh DB cannot both create the schema.
  db.transaction(() => {
    for (let version = schemaVersion(db); version < migrations.length; version++) {
      migrations[version](db);
      db.query("INSERT INTO meta(key, value) VALUES('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
        .run(String(version + 1));
    }
  }).immediate();
}

function migrateV1(db: Database) {
  db.run(`
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      title TEXT,
      directory TEXT,
      parent_id TEXT,
      created_at INTEGER,
      updated_at INTEGER
    );
    CREATE INDEX sessions_updated_idx ON sessions(updated_at);
    CREATE TABLE messages (
      id TEXT NOT NULL UNIQUE,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      role TEXT NOT NULL,
      ts INTEGER NOT NULL,
      text TEXT NOT NULL,
      fts_text TEXT NOT NULL,
      tools TEXT NOT NULL DEFAULT '[]'
    );
    CREATE UNIQUE INDEX messages_session_seq_idx ON messages(session_id, seq);
    CREATE INDEX messages_ts_idx ON messages(ts);
    CREATE VIRTUAL TABLE messages_fts USING fts5(
      fts_text,
      content='messages',
      content_rowid='rowid',
      tokenize="porter unicode61 tokenchars '_'"
    );
    CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
      INSERT INTO messages_fts(rowid, fts_text) VALUES (new.rowid, new.fts_text);
    END;
    CREATE TRIGGER messages_ad AFTER DELETE ON messages BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, fts_text) VALUES ('delete', old.rowid, old.fts_text);
    END;
    CREATE TRIGGER messages_au AFTER UPDATE ON messages BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, fts_text) VALUES ('delete', old.rowid, old.fts_text);
      INSERT INTO messages_fts(rowid, fts_text) VALUES (new.rowid, new.fts_text);
    END;
  `);
}

function migrateV2(db: Database) {
  db.run(`
    CREATE TABLE IF NOT EXISTS session_flags (
      session_id TEXT PRIMARY KEY,
      recall INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
}

// Distiller state: a per-session watermark and the episodes it wrote. The per-chunk log lives in ops.db.
function migrateV5(db: Database) {
  db.run(`
    CREATE TABLE IF NOT EXISTS distill_state (
      session_id TEXT PRIMARY KEY,
      last_seq INTEGER NOT NULL DEFAULT 0,
      dirty INTEGER NOT NULL DEFAULT 0,
      status TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      next_try_at INTEGER,
      updated_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS episodes (
      id INTEGER PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      keywords TEXT NOT NULL DEFAULT '',
      message_ids_json TEXT NOT NULL DEFAULT '[]',
      from_seq INTEGER NOT NULL,
      to_seq INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      fts_text TEXT NOT NULL,
      key TEXT NOT NULL UNIQUE
    );
    CREATE INDEX IF NOT EXISTS episodes_session_idx ON episodes(session_id, from_seq);
    CREATE VIRTUAL TABLE IF NOT EXISTS episodes_fts USING fts5(
      fts_text,
      content='episodes',
      content_rowid='id',
      tokenize="porter unicode61 tokenchars '_'"
    );
    CREATE TRIGGER IF NOT EXISTS episodes_ai AFTER INSERT ON episodes BEGIN
      INSERT INTO episodes_fts(rowid, fts_text) VALUES (new.id, new.fts_text);
    END;
    CREATE TRIGGER IF NOT EXISTS episodes_ad AFTER DELETE ON episodes BEGIN
      INSERT INTO episodes_fts(episodes_fts, rowid, fts_text) VALUES ('delete', old.id, old.fts_text);
    END;
    CREATE TRIGGER IF NOT EXISTS episodes_au AFTER UPDATE ON episodes BEGIN
      INSERT INTO episodes_fts(episodes_fts, rowid, fts_text) VALUES ('delete', old.id, old.fts_text);
      INSERT INTO episodes_fts(rowid, fts_text) VALUES (new.id, new.fts_text);
    END;
  `);
}

// The facts search index is dropped: facts are searched in the Markdown files directly.
function migrateV6(db: Database) {
  db.run(`
    DROP TRIGGER IF EXISTS fact_chunks_ai;
    DROP TRIGGER IF EXISTS fact_chunks_ad;
    DROP TRIGGER IF EXISTS fact_chunks_au;
    DROP TABLE IF EXISTS fact_chunks_fts;
    DROP TABLE IF EXISTS fact_chunks;
    DROP TABLE IF EXISTS fact_files;
  `);
}

// The recall ledger: what each session already holds from recall since its last compaction, and the session's epoch.
// The old log tables are dropped; a database that still had them loses only disposable run history.
function migrateV8(db: Database) {
  db.run(`
    DROP TABLE IF EXISTS injection_log;
    DROP TABLE IF EXISTS distill_log;
    CREATE TABLE IF NOT EXISTS ledger (
      session_id TEXT NOT NULL,
      epoch INTEGER NOT NULL,
      item_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      date TEXT NOT NULL,
      title TEXT NOT NULL,
      snippet TEXT NOT NULL,
      injected_at INTEGER NOT NULL,
      PRIMARY KEY (session_id, item_id, epoch)
    );
    CREATE TABLE IF NOT EXISTS ledger_epoch (
      session_id TEXT PRIMARY KEY,
      epoch INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
}

function upsertSession(db: Database, session: SessionInput) {
  db.query(`
    INSERT INTO sessions(id, title, directory, parent_id, created_at, updated_at)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6)
    ON CONFLICT(id) DO UPDATE SET
      title = COALESCE(excluded.title, title),
      directory = COALESCE(excluded.directory, directory),
      parent_id = COALESCE(excluded.parent_id, parent_id),
      created_at = COALESCE(created_at, excluded.created_at),
      updated_at = MAX(COALESCE(updated_at, 0), COALESCE(excluded.updated_at, 0))
  `).run(session.id, session.title ?? null, session.directory ?? null, session.parentId ?? null,
    session.createdAt ?? null, session.updatedAt ?? null);
}

// Insert or update one session's messages atomically.
// `seq` comes from max(seq)+1 inside the write lock and never changes on conflict.
export function upsertMessages(db: Database, session: SessionInput, messages: MessageInput[]): { inserted: number; updated: number } {
  const exists = db.query("SELECT 1 FROM messages WHERE id = ?1");
  const upsert = db.query(`
    INSERT INTO messages(id, session_id, seq, role, ts, text, fts_text, tools)
    VALUES (?1, ?2, COALESCE((SELECT MAX(seq) FROM messages WHERE session_id = ?2), 0) + 1, ?3, ?4, ?5, ?6, ?7)
    ON CONFLICT(id) DO UPDATE SET text = excluded.text, fts_text = excluded.fts_text, tools = excluded.tools
    WHERE messages.text IS NOT excluded.text OR messages.tools IS NOT excluded.tools
  `);
  let inserted = 0;
  let updated = 0;
  db.transaction(() => {
    upsertSession(db, session);
    for (const message of messages) {
      const text = redact(message.text);
      const tools = (message.tools ?? []).map((tool) => ({ name: tool.name, summary: redact(tool.summary) }));
      if (!text.trim() && !tools.length) continue;
      const existed = !!exists.get(message.id);
      const result = upsert.run(message.id, session.id, message.role, message.ts, text, expandIdentifiers(text), JSON.stringify(tools));
      if (!result.changes) continue;
      if (existed) updated++;
      else inserted++;
    }
  }).immediate();
  return { inserted, updated };
}

export function setMeta(db: Database, key: string, value: string) {
  db.query("INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, value);
}

export function getMeta(db: Database, key: string): string | undefined {
  return (db.query("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | null)?.value;
}

// Rebuild the indexed text and the FTS index, for example after the identifier rules change.
export function reindex(db: Database, progress: (done: number, total: number) => void = () => {}) {
  const total = (db.query("SELECT COUNT(*) AS n FROM messages").get() as { n: number }).n;
  const select = db.query("SELECT rowid, text FROM messages WHERE rowid > ?1 ORDER BY rowid LIMIT 2000");
  const update = db.query("UPDATE messages SET fts_text = ?2 WHERE rowid = ?1");
  let last = 0;
  let done = 0;
  for (;;) {
    const rows = select.all(last) as Array<{ rowid: number; text: string }>;
    if (!rows.length) break;
    db.transaction(() => {
      for (const row of rows) update.run(row.rowid, expandIdentifiers(row.text));
    }).immediate();
    last = rows[rows.length - 1].rowid;
    done += rows.length;
    progress(done, total);
  }
  db.run("INSERT INTO messages_fts(messages_fts) VALUES('rebuild')");
}
