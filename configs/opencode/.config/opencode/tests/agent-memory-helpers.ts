import { afterEach, beforeEach } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { factsDirectory } from "../plugins/agent-memory/facts";
import { queryLogs, type LogRow } from "../plugins/agent-memory/log";
import { opsReader } from "../plugins/agent-memory/ops-db";
import { join } from "node:path";

// Every test gets its own data directory, so nothing touches a real ~/.agent-memory.
export function useScratchDir(): { dir: () => string } {
  let dir = "";
  const saved = process.env.AGENT_MEMORY_DIR;
  const savedCapture = process.env.AGENT_MEMORY_CAPTURE;
  const savedFacts = process.env.ORGANIC_FACTS_DIR;
  beforeEach(async () => {
    dir = await mkdtemp("/tmp/opencode/agent-memory-test-");
    process.env.AGENT_MEMORY_DIR = dir;
    delete process.env.AGENT_MEMORY_CAPTURE;
    process.env.ORGANIC_FACTS_DIR = join(dir, "facts");
  });
  afterEach(async () => {
    if (saved === undefined) delete process.env.AGENT_MEMORY_DIR; else process.env.AGENT_MEMORY_DIR = saved;
    if (savedCapture === undefined) delete process.env.AGENT_MEMORY_CAPTURE; else process.env.AGENT_MEMORY_CAPTURE = savedCapture;
    if (savedFacts === undefined) delete process.env.ORGANIC_FACTS_DIR; else process.env.ORGANIC_FACTS_DIR = savedFacts;
    await rm(dir, { recursive: true, force: true });
  });
  return { dir: () => dir };
}

// Stoppers pushed to the returned list run after each test, and the environment variables the test set are restored.
export function useCleanups(): Array<() => Promise<void>> {
  const cleanups: Array<() => Promise<void>> = [];
  const savedEnv = { ...process.env };
  afterEach(async () => {
    await Promise.all(cleanups.splice(0).map((stop) => stop()));
    process.env = { ...savedEnv };
  });
  return cleanups;
}

export const DAY = 86_400_000;

export const root = () => factsDirectory();

// The log rows of one kind, oldest first, read through a separate connection like the CLI does.
export function logRowsOf(kind: string): LogRow[] {
  const ops = opsReader();
  try {
    return ops ? queryLogs(ops, { kind, limit: 1000 }).reverse() : [];
  } finally {
    ops?.close();
  }
}

export const auditEntries = () => logRowsOf("audit").map((row) => row.data);

// The diag rows as `LEVEL text` lines, the way the plugin's own messages read.
export const diagLines = () => logRowsOf("diag").map((row) => `${row.level.toUpperCase()} ${row.text}`);
