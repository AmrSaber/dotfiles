import type { Database } from "bun:sqlite";

// recall = false means the user opted this session out of automatic recall.
export function readFlag(db: Database, sessionId: string): boolean | undefined {
  try {
    const row = db.query("SELECT recall FROM session_flags WHERE session_id = ?").get(sessionId) as { recall: number } | null;
    return row ? row.recall === 1 : undefined;
  } catch {
    // A database older than schema v2 has no flags table yet.
    return undefined;
  }
}

export function writeFlag(db: Database, sessionId: string, recall: boolean) {
  db.query(`
    INSERT INTO session_flags(session_id, recall, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET recall = excluded.recall, updated_at = excluded.updated_at
  `).run(sessionId, recall ? 1 : 0, Date.now());
}
