import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// AGENT_MEMORY_DIR exists so the CLI and tests can point at a scratch directory.
export function dataDir(): string {
  return process.env.AGENT_MEMORY_DIR || join(homedir(), ".agent-memory");
}

export const dbPath = () => join(dataDir(), "memory.db");
export const opsDbPath = () => join(dataDir(), "ops.db");
export const dbErrorsPath = () => join(dataDir(), "db-errors.log");
export const lockPath = (name: string) => join(dataDir(), "locks", name);
export const factsLockPath = () => lockPath("facts-write.lock");

export const CLI_PATH = join(dirname(fileURLToPath(import.meta.url)), "cli.ts");
