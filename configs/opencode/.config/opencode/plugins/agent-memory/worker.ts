// Detached worker: drains the spool into the database. Run as `bun worker.ts`.
import { mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { openDb, setMeta, upsertMessages, type MessageInput, type SessionInput } from "./db";
import { tryLock } from "./lock";
import { logLine } from "./log";
import { dataDir, lockPath, spoolDir } from "./paths";

export interface Snapshot {
  session: SessionInput;
  messages: MessageInput[];
}

// Drain until the spool is empty. Files that fail stay in place and are skipped for the rest of this run.
export function drainSpool(): { files: number; failed: number } {
  const stats = { files: 0, failed: 0 };
  const skipped = new Set<string>();
  // The dirty marker is the spool itself: after releasing the lock, look again, so a snapshot that
  // arrived while a lock holder was finishing is never stranded.
  for (;;) {
    const pending = listSpool().filter((name) => !skipped.has(name));
    if (!pending.length) return stats;
    const release = acquireLock();
    if (!release) return stats;
    try {
      const db = openDb();
      try {
        for (const name of pending) {
          if (!processFile(db, name)) { skipped.add(name); stats.failed++; }
          else stats.files++;
        }
        setMeta(db, "last_capture_at", new Date().toISOString());
      } finally {
        db.close();
      }
    } catch (error) {
      logLine("ERROR", `worker failed: ${String(error)}`);
      for (const name of pending) skipped.add(name);
    } finally {
      release();
    }
  }
}

function listSpool(): string[] {
  try {
    return readdirSync(spoolDir()).filter((name) => name.endsWith(".json")).sort(byTimestamp);
  } catch {
    return [];
  }
}

// Names are `<sessionID>.<zero-padded ms>.<random>.json`; oldest first keeps later text winning.
function byTimestamp(a: string, b: string): number {
  const stamp = (name: string) => name.split(".").slice(-3)[0];
  return stamp(a).localeCompare(stamp(b)) || a.localeCompare(b);
}

function processFile(db: ReturnType<typeof openDb>, name: string): boolean {
  const path = join(spoolDir(), name);
  let snapshot: Snapshot;
  try {
    snapshot = JSON.parse(readFileSync(path, "utf8"));
    if (!snapshot?.session?.id || !Array.isArray(snapshot.messages)) throw new Error("invalid snapshot shape");
  } catch (error) {
    // A corrupt file never becomes valid, so park it instead of retrying forever.
    logLine("ERROR", `bad spool file ${name}: ${String(error)}`);
    try {
      mkdirSync(join(spoolDir(), "bad"), { recursive: true });
      renameSync(path, join(spoolDir(), "bad", name));
    } catch {
      // Leave it in place if it cannot be moved.
    }
    return false;
  }
  try {
    upsertMessages(db, snapshot.session, snapshot.messages);
    // Delete only after the transaction commits.
    unlinkSync(path);
    return true;
  } catch (error) {
    logLine("ERROR", `spool file ${name} kept: ${String(error)}`);
    return false;
  }
}

function acquireLock(): (() => void) | undefined {
  return tryLock(lockPath());
}

if (import.meta.main) {
  try {
    const { files, failed } = drainSpool();
    if (files || failed) logLine("INFO", `worker drained ${files} snapshot(s), ${failed} failed`);
  } catch (error) {
    logLine("ERROR", `worker crashed: ${String(error)}`);
  }
}
