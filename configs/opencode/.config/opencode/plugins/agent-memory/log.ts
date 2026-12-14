import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dataDir, logPath } from "./paths";

const MAX_BYTES = 1_000_000;
const KEEP_BYTES = 200_000;

// Plugins have no logger and console output is dropped, so failures go to a file.
export function logLine(level: "INFO" | "ERROR", message: string): void {
  try {
    mkdirSync(dataDir(), { recursive: true });
    trimIfLarge();
    appendFileSync(logPath(), `[${new Date().toISOString()}] ${level} ${message}\n`, "utf8");
  } catch {
    // Logging must never disrupt the session.
  }
}

export function lastError(): string | undefined {
  try {
    const lines = readFileSync(logPath(), "utf8").split("\n");
    return lines.reverse().find((line) => line.includes(" ERROR "));
  } catch {
    return undefined;
  }
}

function trimIfLarge() {
  const path = logPath();
  try {
    if (statSync(path).size <= MAX_BYTES) return;
    const text = readFileSync(path, "utf8");
    writeFileSync(path, text.slice(-KEEP_BYTES).replace(/^[^\n]*\n/, ""), "utf8");
  } catch {
    // A missing log needs no trimming.
  }
}
