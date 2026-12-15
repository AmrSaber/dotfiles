import { homedir } from "node:os";
import { join } from "node:path";

// AGENT_MEMORY_DIR exists so the CLI and tests can point at a scratch directory.
export function dataDir(): string {
  return process.env.AGENT_MEMORY_DIR || join(homedir(), ".agent-memory");
}

export const dbPath = () => join(dataDir(), "memory.db");
export const opsDbPath = () => join(dataDir(), "ops.db");
export const spoolDir = () => join(dataDir(), "spool");
export const logPath = () => join(dataDir(), "agent-memory.log");
export const lockPath = () => join(dataDir(), "worker.lock");
export const factsLockPath = () => join(dataDir(), "locks", "facts-write.lock");
export const factsWriteLogPath = () => join(dataDir(), "facts-writes.log");
