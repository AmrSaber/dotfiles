import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dataDir, dbErrorsPath } from "./paths";

const MAX_BYTES = 1_000_000;
const KEEP_BYTES = 200_000;

// The plain-text fallback for log entries that cannot go into the logs table (locked, corrupt or missing database).
// A file needs no database, so it still works when the database does not. It never throws.
export function writeDbError(message: string): void {
  try {
    mkdirSync(dataDir(), { recursive: true });
    trimIfLarge();
    appendFileSync(dbErrorsPath(), `[${new Date().toISOString()}] ${message.replace(/\s*\n\s*/g, " ")}\n`, "utf8");
  } catch {
    // The fallback of the fallback is to lose the line.
  }
}

export function lastDbError(): { line: string; at: number } | undefined {
  try {
    const line = readFileSync(dbErrorsPath(), "utf8").trimEnd().split("\n").at(-1);
    if (!line) return undefined;
    // The line's own timestamp: a copied file gets a new mtime.
    const at = Date.parse(/^\[([^\]]+)\]/.exec(line)?.[1] ?? "");
    return { line, at: Number.isNaN(at) ? statSync(dbErrorsPath()).mtimeMs : at };
  } catch {
    return undefined;
  }
}

function trimIfLarge() {
  const path = dbErrorsPath();
  try {
    if (statSync(path).size <= MAX_BYTES) return;
    writeFileSync(path, readFileSync(path, "utf8").slice(-KEEP_BYTES).replace(/^[^\n]*\n/, ""), "utf8");
  } catch {
    // A missing file needs no trimming.
  }
}
