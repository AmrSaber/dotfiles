import type { Database } from "bun:sqlite";
import type { LedgerEntry } from "./haiku";
import type { StoredHit } from "./injection";
import { DAY_MS, isoDay } from "./time";

const LEDGER_RETENTION_DAYS = 180;

// What this session already holds from recall since its last compaction, oldest first.
export function ledgerEntries(db: Database, sessionId: string): LedgerEntry[] {
  return db.query("SELECT item_id AS id, kind, date, title, snippet FROM ledger WHERE session_id = ? ORDER BY rowid").all(sessionId) as LedgerEntry[];
}

// Part of the injection id: a compaction starts a new epoch, so the findings can come back as a new message.
export function ledgerEpoch(db: Database, sessionId: string): number {
  const row = db.query("SELECT epoch FROM ledger_epoch WHERE session_id = ?").get(sessionId) as { epoch: number } | null;
  return row?.epoch ?? 0;
}

// Call it after the synthetic message posted, so a failed post leaves nothing behind.
export function recordInjection(db: Database, sessionId: string, epoch: number, hits: StoredHit[], now: number) {
  const insert = db.query(`
    INSERT OR IGNORE INTO ledger(session_id, epoch, item_id, kind, date, title, snippet, injected_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  db.transaction(() => {
    for (const hit of hits) {
      insert.run(sessionId, epoch, hit.messageId, hit.fact ? "fact" : "episode",
        isoDay(hit.ts), hit.fact?.path ?? hit.episode?.title ?? hit.title, hit.snippet, now);
    }
  }).immediate();
}

// A compaction summarises the history, so what was injected may be gone from the model's view and may be sent again.
// The entries in `keep` are still visible (their recall message survived): they stay, in the new epoch. The new epoch
// gives the findings that come back a new message id.
export function resetLedger(db: Database, sessionId: string, now: number, keep: ReadonlySet<string> = new Set()) {
  db.transaction(() => {
    db.query(`
      INSERT INTO ledger_epoch(session_id, epoch, updated_at) VALUES (?, 1, ?)
      ON CONFLICT(session_id) DO UPDATE SET epoch = epoch + 1, updated_at = excluded.updated_at
    `).run(sessionId, now);
    const epoch = ledgerEpoch(db, sessionId);
    for (const entry of ledgerEntries(db, sessionId)) {
      if (!keep.has(entry.id)) db.query("DELETE FROM ledger WHERE session_id = ? AND item_id = ?").run(sessionId, entry.id);
    }
    db.query("UPDATE ledger SET epoch = ? WHERE session_id = ?").run(epoch, sessionId);
  }).immediate();
}

// Drop the ledger of sessions that have had no injection for the retention period, and the rows of raw messages that
// earlier versions injected: recall no longer reads them.
export function pruneLedger(db: Database, now: number, days = LEDGER_RETENTION_DAYS) {
  const cutoff = now - days * DAY_MS;
  db.transaction(() => {
    db.query("DELETE FROM ledger WHERE kind = 'message'").run();
    db.query("DELETE FROM ledger WHERE session_id IN (SELECT session_id FROM ledger GROUP BY session_id HAVING MAX(injected_at) < ?)").run(cutoff);
    db.query("DELETE FROM ledger_epoch WHERE updated_at < ?").run(cutoff);
  }).immediate();
}
