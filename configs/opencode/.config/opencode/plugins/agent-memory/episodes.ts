import type { Database } from "bun:sqlite";
import { sha } from "./facts";
import { buildMatch, clamp, collectTerms, scopeFilters, type Hit, type SearchInput } from "./search";
import { expandIdentifiers, redact } from "./text";

export interface EpisodeInput {
  title: string;
  summary: string;
  keywords: string[];
  messageIds: string[];
}

export interface EpisodeRow {
  id: number;
  sessionId: string;
  sessionTitle: string | null;
  title: string;
  summary: string;
  keywords: string;
  messageIds: string[];
  fromSeq: number;
  toSeq: number;
  createdAt: number;
}

// Episodes rank above facts (1.1) and messages with an equal bm25 score: they are the distilled summary of both.
export const EPISODE_BOOST = 1.2;
const SUMMARY_CHARS = 600;

function episodeKey(sessionId: string, fromSeq: number, toSeq: number, title: string): string {
  return sha(`${sessionId}\0${fromSeq}\0${toSeq}\0${title}`);
}

// Insert episodes for one chunk. The unique key makes a repeat of the same chunk a no-op.
export function insertEpisodes(db: Database, sessionId: string, fromSeq: number, toSeq: number, episodes: EpisodeInput[], now: number): number {
  const insert = db.query(`
    INSERT OR IGNORE INTO episodes(session_id, title, summary, keywords, message_ids_json, from_seq, to_seq, created_at, fts_text, key)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  let inserted = 0;
  for (const episode of episodes) {
    const keywords = episode.keywords.join(", ");
    const indexed = expandIdentifiers(redact([episode.title, episode.summary, keywords].join("\n")));
    inserted += insert.run(sessionId, redact(episode.title), redact(episode.summary), redact(keywords), JSON.stringify(episode.messageIds),
      fromSeq, toSeq, now, indexed, episodeKey(sessionId, fromSeq, toSeq, episode.title)).changes;
  }
  return inserted;
}

export function searchEpisodes(db: Database, input: SearchInput): Hit[] {
  const terms = collectTerms(input);
  const match = buildMatch(terms, input.includeAll ?? false);
  if (!match) return [];
  const where = ["episodes_fts MATCH ?"];
  const params: Array<string | number> = [match];
  scopeFilters(input, { session: "e.session_id", ts: "e.created_at" }, where, params);
  if (input.recallOnly) where.push("s.parent_id IS NULL AND NOT EXISTS (SELECT 1 FROM messages f WHERE f.session_id = e.session_id AND f.seq = 1 AND f.text LIKE 'You are a subagent%')");
  const limit = clamp(input.limit ?? 10, 1, 100);
  const offset = Math.max(0, Math.floor(input.offset ?? 0));
  let rows: any[];
  try {
    rows = db.query(`
      SELECT e.id, e.session_id, s.title AS session_title, e.title, e.summary, e.message_ids_json, e.created_at,
        COALESCE((SELECT ts FROM messages m WHERE m.session_id = e.session_id AND m.seq = e.from_seq), e.created_at) AS ts,
        bm25(episodes_fts) AS score
      FROM episodes_fts
      JOIN episodes e ON e.id = episodes_fts.rowid
      JOIN sessions s ON s.id = e.session_id
      WHERE ${where.join(" AND ")}
      ORDER BY score LIMIT ? OFFSET ?
    `).all(...params, limit, offset);
  } catch (error) {
    // A database older than schema v5 has no episodes yet.
    if (/no such table/.test(String(error))) return [];
    throw error;
  }
  return rows.map((row) => ({
    messageId: `episode:${row.id}`, sessionId: row.session_id, sessionTitle: row.session_title, ts: row.ts, role: "episode",
    snippet: row.summary.replace(/\s+/g, " ").trim().slice(0, SUMMARY_CHARS), score: row.score * EPISODE_BOOST,
    episode: { id: row.id, title: row.title, messageIds: JSON.parse(row.message_ids_json) as string[] },
  }));
}

export function listEpisodes(db: Database, input: { sessionId?: string; limit?: number } = {}): EpisodeRow[] {
  const rows = db.query(`
    SELECT e.*, s.title AS session_title FROM episodes e JOIN sessions s ON s.id = e.session_id
    ${input.sessionId ? "WHERE e.session_id = ?" : ""} ORDER BY e.id DESC LIMIT ?
  `).all(...(input.sessionId ? [input.sessionId] : []), Math.min(500, Math.max(1, input.limit ?? 20))) as any[];
  return rows.map((row) => ({
    id: row.id, sessionId: row.session_id, sessionTitle: row.session_title, title: row.title, summary: row.summary,
    keywords: row.keywords, messageIds: JSON.parse(row.message_ids_json), fromSeq: row.from_seq, toSeq: row.to_seq, createdAt: row.created_at,
  }));
}
