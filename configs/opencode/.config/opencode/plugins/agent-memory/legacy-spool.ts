import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { logLine } from "./log";
import { dataDir } from "./paths";
import { storeSnapshot, type Snapshot } from "./store";

export const spoolDir = () => join(dataDir(), "spool");

// Transition code: earlier versions queued snapshots in spool/ for a detached worker. Store what is left, then remove
// the directory and the worker lock. Delete this file in a later release, once no install has a spool directory.
export async function ingestLegacySpool() {
  const dir = spoolDir();
  let names: string[];
  try {
    names = readdirSync(dir).filter((name) => name.endsWith(".json")).sort(byTimestamp);
  } catch {
    return;
  }
  let kept = 0;
  for (const name of names) {
    const path = join(dir, name);
    const snapshot = readSnapshot(path, name);
    if (snapshot && !(await storeSnapshot(snapshot))) {
      kept++;
      continue;
    }
    rmSync(path, { force: true });
  }
  if (kept) return;
  rmSync(dir, { recursive: true, force: true });
  rmSync(join(dataDir(), "worker.lock"), { force: true });
}

// Names are `<sessionID>.<zero-padded ms>.<random>.json`; oldest first keeps later text winning.
function byTimestamp(a: string, b: string): number {
  const stamp = (name: string) => name.split(".").slice(-3)[0];
  return stamp(a).localeCompare(stamp(b)) || a.localeCompare(b);
}

function readSnapshot(path: string, name: string): Snapshot | undefined {
  try {
    const snapshot = JSON.parse(readFileSync(path, "utf8"));
    if (!snapshot?.session?.id || !Array.isArray(snapshot.messages)) throw new Error("invalid snapshot shape");
    return snapshot;
  } catch (error) {
    logLine("ERROR", `removed corrupt spool file ${name}: ${String(error)}`);
    return undefined;
  }
}
