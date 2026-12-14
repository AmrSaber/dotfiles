import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { dbPath } from "./paths";
import { expandIdentifiers, redact, type ToolRef } from "./text";

export const SCHEMA_VERSION = 5;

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

export function openDb(path = dbPath(), options: { readonly?: boolean } = {}): Database {
  if (options.readonly) {
    const db = new Database(path, { readonly: true });
    db.run("PRAGMA busy_timeout = 5000");
    return db;
  }
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA busy_timeout = 5000");
  db.run("PRAGMA synchronous = NORMAL");
  db.run("PRAGMA foreign_keys = ON");
  migrate(db);
  return db;
}

export function dbExists(path = dbPath()): boolean {
  return existsSync(path);
}

export function schemaVersion(db: Database): number {
  const meta = db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='meta'").get();
  if (!meta) return 0;
  const row = db.query("SELECT value FROM meta WHERE key='schema_version'").get() as { value: string } | null;
  return row ? Number(row.value) : 0;
}

function migrate(db: Database) {
  const migrations: Array<(db: Database) => void> = [migrateV1, migrateV2, migrateV3, migrateV4, migrateV5];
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
      injected_chars INTEGER NOT NULL DEFAULT 0,
      landed_before_turn_end INTEGER,
      error TEXT
    );
    CREATE INDEX IF NOT EXISTS injection_log_session_idx ON injection_log(session_id, id);
    CREATE TABLE IF NOT EXISTS session_flags (
      session_id TEXT PRIMARY KEY,
      recall INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
}

// Keep and new hit IDs record what each run carried over; hits_json is the full entry so a restart can rebuild it.
function migrateV3(db: Database) {
  for (const column of ["kept_ids_json", "new_ids_json", "hits_json"]) db.run(`ALTER TABLE injection_log ADD COLUMN ${column} TEXT`);
}

// Derived index of the facts Markdown files; the files stay the source of truth, so these tables can be rebuilt.
function migrateV4(db: Database) {
  db.run(`
    CREATE TABLE IF NOT EXISTS fact_files (
      path TEXT PRIMARY KEY,
      mtime REAL NOT NULL,
      hash TEXT NOT NULL,
      description TEXT
    );
    CREATE TABLE IF NOT EXISTS fact_chunks (
      id INTEGER PRIMARY KEY,
      path TEXT NOT NULL REFERENCES fact_files(path) ON DELETE CASCADE,
      heading TEXT NOT NULL,
      ord INTEGER NOT NULL,
      text TEXT NOT NULL,
      fts_text TEXT NOT NULL,
      hash TEXT NOT NULL,
      UNIQUE(path, ord)
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS fact_chunks_fts USING fts5(
      fts_text,
      content='fact_chunks',
      content_rowid='id',
      tokenize="porter unicode61 tokenchars '_'"
    );
    CREATE TRIGGER IF NOT EXISTS fact_chunks_ai AFTER INSERT ON fact_chunks BEGIN
      INSERT INTO fact_chunks_fts(rowid, fts_text) VALUES (new.id, new.fts_text);
    END;
    CREATE TRIGGER IF NOT EXISTS fact_chunks_ad AFTER DELETE ON fact_chunks BEGIN
      INSERT INTO fact_chunks_fts(fact_chunks_fts, rowid, fts_text) VALUES ('delete', old.id, old.fts_text);
    END;
    CREATE TRIGGER IF NOT EXISTS fact_chunks_au AFTER UPDATE ON fact_chunks BEGIN
      INSERT INTO fact_chunks_fts(fact_chunks_fts, rowid, fts_text) VALUES ('delete', old.id, old.fts_text);
      INSERT INTO fact_chunks_fts(rowid, fts_text) VALUES (new.id, new.fts_text);
    END;
  `);
}

// Distiller state: a per-session watermark, the episodes it wrote, and one log row per chunk run.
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
  `);
}

export function upsertSession(db: Database, session: SessionInput) {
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
