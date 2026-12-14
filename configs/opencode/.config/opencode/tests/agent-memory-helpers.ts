import { afterEach, beforeEach } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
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
