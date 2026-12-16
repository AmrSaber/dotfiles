import type { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { getMeta } from "./db";
import { lastError } from "./log";
import { dbPath } from "./paths";
import { schemaVersion } from "./sqlite";
import { identifierWords, type ToolRef } from "./text";

export interface SearchInput {
  terms?: string[];
  query?: string;
  includeAll?: boolean;
  sessionIds?: string[];
  excludeSession?: string;
  roles?: string[];
  since?: number;
  before?: number;
  directory?: string;
  limit?: number;
  offset?: number;
  perSessionCap?: number;
  // Recall only: leave out subagent sessions and bridge markers, which are instructions and not knowledge.
  recallOnly?: boolean;
}

export interface Hit {
  messageId: string;
  sessionId: string;
  sessionTitle: string | null;
  ts: number;
  role: string;
  snippet: string;
  score: number;
  // Set for a fact hit; messageId is then `fact:<path>#<heading>`.
  fact?: { path: string; heading: string; terms: string[] };
  // Set for a hit from the episodes index; messageId is then `episode:<id>`.
  episode?: { id: number; title: string; messageIds: string[] };
}

export interface StoredMessage {
  id: string;
  sessionId: string;
  seq: number;
  role: string;
  ts: number;
  text: string;
  tools: ToolRef[];
}

const SNIPPET_CHARS = 300;

// A child session has a parent id, or its first message is a spawn brief (some briefs have no parent recorded).
// Bridge markers are system text. Neither is past knowledge, so recall skips them; memory_search still finds them.
export const notSubagent = (sessionColumn: string) => `(s.parent_id IS NULL
  AND NOT EXISTS (SELECT 1 FROM messages f WHERE f.session_id = ${sessionColumn} AND f.seq = 1 AND f.text LIKE 'You are a subagent%'))`;

const RECALL_FILTER = `(${notSubagent("m.session_id")} AND m.text NOT LIKE '[slack-bridge%' AND m.text NOT LIKE '[slack-recover%')`;

export function search(db: Database, input: SearchInput): Hit[] {
  const terms = collectTerms(input);
  const match = buildMatch(terms, input.includeAll ?? false);
  if (!match) return [];

  const where: string[] = ["messages_fts MATCH ?"];
  const params: Array<string | number> = [match];
  scopeFilters(input, { session: "m.session_id", ts: "m.ts" }, where, params);
  if (input.roles?.length) {
    where.push(`m.role IN (${input.roles.map(() => "?").join(",")})`);
    params.push(...input.roles);
  }
  if (input.recallOnly) where.push(RECALL_FILTER);

  const cap = input.perSessionCap ?? 3;
  const limit = clamp(input.limit ?? 10, 1, 100);
  const offset = Math.max(0, input.offset ?? 0);
  // bm25() only works in the FTS query itself, so rank in an inner query and window over its score.
  const ranked = `
    SELECT id, session_id, title, ts, role, text, score,
           ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY score) AS rn
    FROM (
      SELECT m.id, m.session_id, s.title, m.ts, m.role, m.text, bm25(messages_fts) AS score
      FROM messages_fts
      JOIN messages m ON m.rowid = messages_fts.rowid
      JOIN sessions s ON s.id = m.session_id
      WHERE ${where.join(" AND ")}
    )`;
  const sql = `SELECT * FROM (${ranked}) ${cap > 0 ? "WHERE rn <= ?" : ""} ORDER BY score LIMIT ? OFFSET ?`;
  if (cap > 0) params.push(cap);
  params.push(limit, offset);

  const rows = db.query(sql).all(...params) as Array<{
    id: string; session_id: string; title: string | null; ts: number; role: string; text: string; score: number;
  }>;
  return rows.map((row) => ({
    messageId: row.id,
    sessionId: row.session_id,
    sessionTitle: row.title,
    ts: row.ts,
    role: row.role,
    snippet: makeSnippet(row.text, terms),
    score: row.score,
  }));
}

export function context(db: Database, messageId: string, direction: "before" | "after" | "both" = "both", count = 3): StoredMessage[] {
  const anchor = db.query("SELECT session_id, seq FROM messages WHERE id = ?").get(messageId) as { session_id: string; seq: number } | null;
  if (!anchor) return [];
  const n = clamp(count, 0, 20);
  const low = direction === "after" ? anchor.seq : anchor.seq - n;
  const high = direction === "before" ? anchor.seq : anchor.seq + n;
  const rows = db.query("SELECT * FROM messages WHERE session_id = ? AND seq BETWEEN ? AND ? ORDER BY seq").all(anchor.session_id, low, high);
  return rows.map(toStored);
}

export function getMessage(db: Database, id: string, offset = 0, length?: number): (StoredMessage & { totalChars: number }) | undefined {
  const row = db.query("SELECT * FROM messages WHERE id = ?").get(id);
  if (!row) return undefined;
  const message = toStored(row);
  const totalChars = message.text.length;
  const start = Math.max(0, offset);
  message.text = length === undefined ? message.text.slice(start) : message.text.slice(start, start + length);
  return { ...message, totalChars };
}

export interface SessionSummary {
  id: string;
  title: string | null;
  directory: string | null;
  parentId: string | null;
  messages: number;
  firstTs: number;
  lastTs: number;
}

export function listSessions(db: Database, input: { since?: number; before?: number; directory?: string; titleQuery?: string; limit?: number } = {}): SessionSummary[] {
  const where: string[] = [];
  const having: string[] = [];
  const params: Array<string | number> = [];
  if (input.directory) { where.push("s.directory LIKE ? ESCAPE '\\'"); params.push(`${escapeLike(input.directory)}%`); }
  if (input.titleQuery) { where.push("s.title LIKE ? ESCAPE '\\'"); params.push(`%${escapeLike(input.titleQuery)}%`); }
  if (input.since !== undefined) { having.push("MAX(m.ts) >= ?"); params.push(input.since); }
  if (input.before !== undefined) { having.push("MAX(m.ts) < ?"); params.push(input.before); }
  const sql = `
    SELECT s.id, s.title, s.directory, s.parent_id, COUNT(m.id) AS messages, MIN(m.ts) AS first_ts, MAX(m.ts) AS last_ts
    FROM sessions s JOIN messages m ON m.session_id = s.id
    ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
    GROUP BY s.id ${having.length ? `HAVING ${having.join(" AND ")}` : ""}
    ORDER BY last_ts DESC LIMIT ?`;
  const rows = db.query(sql).all(...params, clamp(input.limit ?? 20, 1, 200)) as any[];
  return rows.map((row) => ({
    id: row.id, title: row.title, directory: row.directory, parentId: row.parent_id,
    messages: row.messages, firstTs: row.first_ts, lastTs: row.last_ts,
  }));
}

export function status(db: Database, path = dbPath()) {
  const count = (sql: string) => (db.query(sql).get() as { n: number }).n;
  const range = db.query("SELECT MIN(ts) AS first, MAX(ts) AS last FROM messages").get() as { first: number | null; last: number | null };
  return {
    schemaVersion: schemaVersion(db),
    sessions: count("SELECT COUNT(*) AS n FROM sessions"),
    messages: count("SELECT COUNT(*) AS n FROM messages"),
    firstMessageTs: range.first,
    lastMessageTs: range.last,
    dbBytes: existsSync(path) ? statSync(path).size : 0,
    lastCaptureAt: getMeta(db, "last_capture_at") ?? null,
    lastError: lastError() ?? null,
  };
}

// Accepts epoch milliseconds, an ISO date, or a relative form like "7d" or "12h".
export function parseTime(value: string | number | undefined): number | undefined {
  if (value === undefined || value === "") return undefined;
  if (typeof value === "number") return value;
  const relative = /^(\d+)\s*([hdw])$/i.exec(value.trim());
  if (relative) {
    const unit = { h: 3_600_000, d: 86_400_000, w: 604_800_000 }[relative[2].toLowerCase() as "h" | "d" | "w"];
    return Date.now() - Number(relative[1]) * unit;
  }
  const parsed = /^\d{10,}$/.test(value.trim()) ? Number(value) : Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function collectTerms(input: SearchInput): string[] {
  const fromQuery = [...(input.query ?? "").matchAll(/"([^"]+)"|(\S+)/g)].map((m) => m[1] ?? m[2]);
  return [...(input.terms ?? []), ...fromQuery]
    .map((term) => String(term).trim())
    .filter((term) => /[\p{L}\p{N}_]/u.test(term));
}

// Each term becomes an FTS5 phrase, so operators and punctuation in user input stay literal.
// An identifier also matches its split words, because the index holds both forms.
export function buildMatch(terms: string[], includeAll: boolean): string {
  const groups = terms.map((raw) => {
    const prefix = raw.endsWith("*");
    const term = prefix ? raw.slice(0, -1) : raw;
    const phrase = (text: string, star = false) => `"${text.replaceAll('"', '""')}"${star ? "*" : ""}`;
    const alternatives = [phrase(term, prefix)];
    const words = prefix ? [] : identifierWords(term);
    if (words.length) alternatives.push(phrase(words.join(" ")));
    return alternatives.length > 1 ? `(${alternatives.join(" OR ")})` : alternatives[0];
  });
  return groups.join(includeAll ? " AND " : " OR ");
}

export function makeSnippet(text: string, terms: string[]): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const lower = flat.toLowerCase();
  let at = -1;
  for (const raw of terms) {
    const term = raw.replace(/\*$/, "").toLowerCase();
    // Stemming means "sessions" can match "session", so also try a shortened form.
    for (const candidate of [term, term.slice(0, Math.max(4, term.length - 3))]) {
      const found = candidate ? lower.indexOf(candidate) : -1;
      if (found >= 0 && (at < 0 || found < at)) at = found;
      if (found >= 0) break;
    }
  }
  const start = Math.max(0, (at < 0 ? 0 : at) - Math.floor(SNIPPET_CHARS / 3));
  const end = Math.min(flat.length, start + SNIPPET_CHARS);
  return `${start > 0 ? "…" : ""}${flat.slice(start, end)}${end < flat.length ? "…" : ""}`;
}

// The filters that messages and episodes share. `session` and `ts` name the columns of the searched table; `s` is the session row.
export function scopeFilters(input: SearchInput, column: { session: string; ts: string }, where: string[], params: Array<string | number>) {
  if (input.sessionIds?.length) {
    where.push(`${column.session} IN (${input.sessionIds.map(() => "?").join(",")})`);
    params.push(...input.sessionIds);
  }
  if (input.excludeSession) { where.push(`${column.session} != ?`); params.push(input.excludeSession); }
  if (input.since !== undefined) { where.push(`${column.ts} >= ?`); params.push(input.since); }
  if (input.before !== undefined) { where.push(`${column.ts} < ?`); params.push(input.before); }
  if (input.directory) { where.push("s.directory LIKE ? ESCAPE '\\'"); params.push(`${escapeLike(input.directory)}%`); }
}

function toStored(row: any): StoredMessage {
  return { id: row.id, sessionId: row.session_id, seq: row.seq, role: row.role, ts: row.ts, text: row.text, tools: JSON.parse(row.tools || "[]") };
}

function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (char) => `\\${char}`);
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.floor(value)));
}
