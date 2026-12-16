import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import AgentMemory from "../plugins/agent-memory";
import { opsDbPath } from "../plugins/agent-memory/paths";
import { useScratchDir } from "./agent-memory-helpers";

useScratchDir();

test("the plugin registers capture, recall and tools, and cleanup releases the hooks", async () => {
  const disposed: string[] = [];
  const toolNames: string[] = [];
  let aborted = false;
  const ctx: any = {
    session: { hook: async (name: string) => ({ dispose: async () => { disposed.push(name); } }) },
    event: { subscribe: async function* ({ signal }: { signal: AbortSignal }) { await new Promise((r) => signal.addEventListener("abort", r)); aborted = true; } },
    command: { transform: async (callback: (e: any) => void) => {
      callback({ add: (c: any) => disposed.push(`added:${c.name}`) });
      return { dispose: async () => { disposed.push("command"); } };
    } },
    tool: { transform: async (callback: (e: any) => void) => {
      callback({ namespace: () => {}, add: (t: any) => toolNames.push(t.name) });
      return { dispose: async () => { disposed.push("tools"); } };
    } },
  };
  expect(AgentMemory.id).toBe("agent-memory");
  const cleanup = await (AgentMemory as any).setup(ctx);
  expect(toolNames).toHaveLength(7);
  await cleanup();
  expect(disposed.sort()).toEqual(["added:memory", "command", "compaction", "compaction", "context", "context", "prompt", "tools"]);
  expect(aborted).toBe(true);
});

test("registering the plugin opens and migrates ops.db without any log write", async () => {
  const old = new Database(opsDbPath(), { create: true });
  old.run("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO meta VALUES ('schema_version', '2')");
  old.close();
  const ctx: any = {
    session: { hook: async () => ({ dispose: async () => {} }) },
    event: { subscribe: async function* ({ signal }: { signal: AbortSignal }) { await new Promise((r) => signal.addEventListener("abort", r)); } },
    command: { transform: async () => ({ dispose: async () => {} }) },
    tool: { transform: async () => ({ dispose: async () => {} }) },
  };
  const cleanup = await (AgentMemory as any).setup(ctx);
  const check = new Database(opsDbPath(), { readonly: true });
  expect((check.query("SELECT name FROM sqlite_master WHERE name = 'log'").all() as any[]).length).toBe(1);
  check.close();
  await cleanup();
});
