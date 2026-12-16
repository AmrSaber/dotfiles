import type { Database } from "bun:sqlite";
import { lastDbError, writeDbError } from "./db-errors";
import { closeOps, insertEntry, opsHandle, opsReader, retentionDays, type LogEntry, type LogKind, type LogLevel } from "./ops-db";

export type { LogEntry, LogKind, LogLevel };

const DAY_MS = 86_400_000;

// The one way to write a log row. The insert and the rotation (rows older than the retention) share a transaction,
// so a failed insert deletes nothing. Plugins have no logger and console output is dropped, so this must never throw:
// a failure goes to db-errors.log, which needs no database.
export function appendLog(entry: LogEntry, now = Date.now()): void {
  try {
    const db = opsHandle();
    if (!db) return writeDbError(`ops db unavailable, lost ${describe(entry)}`);
    const days = retentionDays();
    db.transaction(() => {
      insertEntry(db, entry, now);
      if (days > 0) db.query("DELETE FROM log WHERE ts < ?").run(now - days * DAY_MS);
    }).immediate();
  } catch (error) {
    closeOps();
    writeDbError(`log write failed (${String(error)}), lost ${describe(entry)}`);
  }
}

// A diagnostic line of the plugin itself.
export function logLine(level: "INFO" | "WARN" | "ERROR", message: string): void {
  appendLog({ kind: "diag", level: level.toLowerCase() as LogLevel, text: message });
}

export interface LogRow {
  id: number;
  ts: number;
  kind: string;
  level: string;
  sessionId: string | null;
  ref: string | null;
  durationMs: number | null;
  text: string | null;
  data: any;
}

export interface LogFilter {
  kind?: string;
  level?: string;
  sessionId?: string;
  since?: number;
  // Words that must all appear in the text.
  search?: string;
  limit?: number;
}

// The latest rows that match, newest first.
export function queryLogs(db: Database, filter: LogFilter = {}): LogRow[] {
  const where: string[] = [];
  const params: Array<string | number> = [];
  const add = (clause: string, value: string | number | undefined) => {
    if (value === undefined) return;
    where.push(clause);
    params.push(value);
  };
  add("log.kind = ?", filter.kind);
  add("log.level = ?", filter.level);
  add("log.session_id = ?", filter.sessionId);
  add("log.ts >= ?", filter.since);
  const words = filter.search?.split(/\s+/).filter(Boolean) ?? [];
  if (words.length) add("log.id IN (SELECT rowid FROM log_fts WHERE log_fts MATCH ?)", words.map((word) => `"${word.replaceAll('"', '""')}"`).join(" "));
  params.push(Math.min(Math.max(filter.limit ?? 50, 1), 1000));
  const rows = db.query(`
    SELECT id, ts, kind, level, session_id, ref, duration_ms, text, data FROM log
    ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY ts DESC, id DESC LIMIT ?
  `).all(...params) as any[];
  return rows.map((row) => ({ id: row.id, ts: row.ts, kind: row.kind, level: row.level, sessionId: row.session_id, ref: row.ref, durationMs: row.duration_ms, text: row.text, data: row.data ? JSON.parse(row.data) : null }));
}

// The latest error line: from the logs table, or from db-errors.log when that is newer.
export function lastError(): string | undefined {
  let logged: { line: string; at: number } | undefined;
  const ops = opsReader();
  try {
    const row = ops?.query("SELECT ts, text FROM log WHERE level = 'error' ORDER BY ts DESC, id DESC LIMIT 1").get() as { ts: number; text: string } | null | undefined;
    if (row) logged = { line: `[${new Date(row.ts).toISOString()}] ${row.text}`, at: row.ts };
  } catch {
    // An unreadable table is reported by the ops db check.
  } finally {
    ops?.close();
  }
  const fallback = lastDbError();
  return fallback && (!logged || fallback.at > logged.at) ? fallback.line : logged?.line;
}

function describe(entry: LogEntry): string {
  return `${entry.kind}/${entry.level ?? "info"}${entry.sessionId ? ` ${entry.sessionId}` : ""}: ${entry.text.slice(0, 300)}`;
}
