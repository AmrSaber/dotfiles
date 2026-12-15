import type { Database } from "bun:sqlite";
import { sha } from "./facts";
import { buildMatch, collectTerms, type Hit, type SearchInput } from "./search";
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

export function episodeKey(sessionId: string, fromSeq: number, toSeq: number, title: string): string {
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
  if (input.sessionIds?.length) { where.push(`e.session_id IN (${input.sessionIds.map(() => "?").join(",")})`); params.push(...input.sessionIds); }
  if (input.excludeSession) { where.push("e.session_id != ?"); params.push(input.excludeSession); }
  if (input.since !== undefined) { where.push("e.created_at >= ?"); params.push(input.since); }
  if (input.before !== undefined) { where.push("e.created_at < ?"); params.push(input.before); }
  if (input.directory) { where.push("s.directory LIKE ? ESCAPE '\\'"); params.push(`${input.directory.replace(/[\\%_]/g, (c) => `\\${c}`)}%`); }
  if (input.recallOnly) where.push("s.parent_id IS NULL AND NOT EXISTS (SELECT 1 FROM messages f WHERE f.session_id = e.session_id AND f.seq = 1 AND f.text LIKE 'You are a subagent%')");
  const limit = Math.min(100, Math.max(1, Math.floor(input.limit ?? 10)));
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

// bm25 depends on corpus size: a small episodes index scores far weaker than the message index for an equally good match,
// so the relevance floor would drop every episode. Rescale episode scores so the best episode ties with the best message
// (times the boost); the ratios among episodes stay as they are.
export function alignEpisodeScores(messageHits: Hit[], episodeHits: Hit[]): Hit[] {
  if (!episodeHits.length || !messageHits.length) return episodeHits;
  const bestMessage = Math.min(...messageHits.map((hit) => hit.score));
  const bestEpisode = Math.min(...episodeHits.map((hit) => hit.score));
  if (bestEpisode >= 0 || bestMessage >= 0 || bestEpisode <= bestMessage) return episodeHits;
  const factor = (bestMessage * EPISODE_BOOST) / bestEpisode;
  return episodeHits.map((hit) => ({ ...hit, score: hit.score * factor }));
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
