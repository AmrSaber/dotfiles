import { homedir } from "node:os";
import { join } from "node:path";

// AGENT_MEMORY_DIR exists so the CLI and tests can point at a scratch directory.
export function dataDir(): string {
  return process.env.AGENT_MEMORY_DIR || join(homedir(), ".agent-memory");
}

export const dbPath = () => join(dataDir(), "memory.db");
export const opsDbPath = () => join(dataDir(), "ops.db");
export const dbErrorsPath = () => join(dataDir(), "db-errors.log");
export const factsLockPath = () => join(dataDir(), "locks", "facts-write.lock");
