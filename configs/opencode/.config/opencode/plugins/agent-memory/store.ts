import { openDb, setMeta, upsertMessages, type MessageInput, type SessionInput } from "./db";
import { logLine } from "./log";

export interface Snapshot {
  session: SessionInput;
  messages: MessageInput[];
}

// This runs synchronously inside the shared server, so a locked database must delay it only briefly.
const BUSY_TIMEOUT_MS = 250;
const ATTEMPTS = 3;
const RETRY_DELAY_MS = 500;

// Upsert a whole-session snapshot and report whether it was stored. Never throws.
// A lost write heals itself: every snapshot holds the full session and the upsert is idempotent,
// so the next capture of the session stores whatever this one missed.
export async function storeSnapshot(snapshot: Snapshot): Promise<boolean> {
  for (let attempt = 1; ; attempt++) {
    try {
      writeSnapshot(snapshot);
      return true;
    } catch (error) {
      if (attempt < ATTEMPTS && isBusy(error)) {
        await Bun.sleep(RETRY_DELAY_MS);
        continue;
      }
      logLine("ERROR", `storing ${snapshot.session.id} failed after ${attempt} attempt(s): ${String(error)}`);
      return false;
    }
  }
}

function writeSnapshot(snapshot: Snapshot) {
  const db = openDb(undefined, { busyTimeoutMs: BUSY_TIMEOUT_MS });
  try {
    db.transaction(() => {
      upsertMessages(db, snapshot.session, snapshot.messages);
      setMeta(db, "last_capture_at", new Date().toISOString());
    }).immediate();
  } finally {
    db.close();
  }
}

export function isBusy(error: unknown): boolean {
  return (error as { code?: string })?.code === "SQLITE_BUSY" || /database is locked/i.test(String(error));
}
