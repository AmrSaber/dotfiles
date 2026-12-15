import { afterEach, expect, test } from "bun:test";
import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { registerCapture } from "../plugins/agent-memory/capture";
import { openDb } from "../plugins/agent-memory/db";
import { drainSpool } from "../plugins/agent-memory/worker";
import { logPath, spoolDir } from "../plugins/agent-memory/paths";
import { useScratchDir } from "./agent-memory-helpers";

const scratch = useScratchDir();
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(cleanups.splice(0).map((stop) => stop())); });

const messages = () => [
  { type: "user", id: "msg_1", time: { created: 1000 }, text: "  deploy the thing  " },
  { type: "synthetic", id: "msg_s", text: "injected" },
  { type: "assistant", id: "msg_2", time: { created: 2000 }, content: [
    { type: "reasoning", text: "private" },
    { type: "text", text: "Running it. Key AKIAABCDEFGHIJKLMNOP" },
    { type: "tool", name: "bash", state: { status: "completed", input: { command: "make deploy", timeout: 5 }, content: [{ type: "text", text: "OUTPUT-MUST-NOT-BE-STORED" }] } },
  ] },
  { type: "assistant", id: "msg_3", time: { created: 3000 }, content: [{ type: "tool", name: "execute", state: { status: "running", input: { code: "await tools.x()" } } }] },
  { type: "assistant", id: "msg_4", time: { created: 4000 }, content: [{ type: "reasoning", text: "only thinking" }] },
];

function fakeContext(initial: any[] = messages()) {
  const queue: Array<{ event: any; done: () => void }> = [];
  let wake: (() => void) | undefined;
  const hooks = new Map<string, (event: any) => Promise<void>>();
  const ctx = {
    hooks,
    messages: initial,
    failContext: false,
    subscribeCalls: 0,
    streamPlan: [] as Array<"end" | Error>,
    session: {
      context: async () => { if (ctx.failContext) throw new Error("context boom"); return ctx.messages; },
      get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, title: "Deploy chat", parentID: "ses_parent", location: { directory: "/work/dir" }, time: { created: 500, updated: 4500 } }),
      hook: async (name: string, callback: (event: any) => Promise<void>) => {
        hooks.set(name, callback);
        return { dispose: async () => { hooks.delete(name); } };
      },
    },
    event: {
      subscribe: async function* ({ signal, types }: { signal: AbortSignal; types?: string[] }) {
        ctx.subscribeCalls++;
        const planned = ctx.streamPlan.shift();
        if (planned instanceof Error) throw planned;
        if (planned === "end") return;
        signal.addEventListener("abort", () => wake?.(), { once: true });
        while (!signal.aborted) {
          if (!queue.length) await new Promise<void>((resolve) => { wake = resolve; });
          if (signal.aborted) break;
          const item = queue.shift()!;
          if (!types || types.includes(item.event.type)) yield item.event;
          item.done();
        }
      },
    },
    emit: (event: any) => new Promise<void>((done) => { queue.push({ event, done }); wake?.(); }),
  };
  return ctx;
}

// Run the worker in-process so the test controls timing; one test below uses the real detached launch.
const inProcessLaunch = () => { launches.count++; drainSpool(); };
const launches = { count: 0 };

const spoolFiles = async () => (await readdir(spoolDir()).catch(() => [])).filter((name) => name.endsWith(".json"));

test("a finished turn is spooled, drained by the worker and committed with tools but no output", async () => {
  launches.count = 0;
  const ctx = fakeContext();
  cleanups.push(await registerCapture(ctx as any, { launch: inProcessLaunch }));
  await ctx.emit({ type: "session.execution.succeeded", data: { sessionID: "ses_a" } });

  expect(launches.count).toBe(1);
  expect(await spoolFiles()).toEqual([]);
  const db = openDb();
  const rows = db.query("SELECT id, role, seq, text, tools FROM messages ORDER BY seq").all() as any[];
  expect(rows.map((r) => [r.id, r.role, r.seq])).toEqual([["msg_1", "user", 1], ["msg_2", "assistant", 2], ["msg_3", "assistant", 3]]);
  expect(rows[0].text).toBe("deploy the thing");
  expect(rows[1].text).toBe("Running it. Key [REDACTED]");
  expect(JSON.parse(rows[1].tools)).toEqual([{ name: "bash", summary: "make deploy" }]);
  expect(JSON.parse(rows[2].tools)).toEqual([{ name: "execute", summary: "await tools.x()" }]);
  expect(JSON.stringify(rows)).not.toContain("OUTPUT-MUST-NOT-BE-STORED");
  expect(db.query("SELECT title, directory, parent_id FROM sessions WHERE id='ses_a'").get()).toEqual({ title: "Deploy chat", directory: "/work/dir", parent_id: "ses_parent" });
  expect(db.query("SELECT value FROM meta WHERE key='last_capture_at'").get()).toBeTruthy();
  db.close();
});

test("a recall message injected into the history is never captured, so recall cannot feed on itself or reach the distiller", async () => {
  const recall = { type: "synthetic", id: "msg_recall", description: "Recall: 1 fact", text: '<recalled-memory note="x">ZZZRECALLED gerrit finding</recalled-memory>' };
  const ctx = fakeContext([messages()[0], recall, messages()[2]]);
  cleanups.push(await registerCapture(ctx as any, { launch: inProcessLaunch }));
  await ctx.emit({ type: "session.execution.succeeded", data: { sessionID: "ses_a" } });
  await ctx.hooks.get("compaction")!({ sessionID: "ses_a" });
  const db = openDb();
  expect(db.query("SELECT id FROM messages ORDER BY seq").all()).toEqual([{ id: "msg_1" }, { id: "msg_2" }]);
  expect(db.query("SELECT COUNT(*) AS n FROM messages WHERE text LIKE '%ZZZRECALLED%' OR fts_text LIKE '%ZZZRECALLED%'").get()).toEqual({ n: 0 });
  expect(db.query("SELECT COUNT(*) AS n FROM messages_fts WHERE messages_fts MATCH 'ZZZRECALLED'").get()).toEqual({ n: 0 });
  db.close();
});

test("a repeated capture only adds new and grown messages", async () => {
  const ctx = fakeContext();
  cleanups.push(await registerCapture(ctx as any, { launch: inProcessLaunch }));
  await ctx.emit({ type: "session.execution.succeeded", data: { sessionID: "ses_a" } });
  ctx.messages.push({ type: "user", id: "msg_5", time: { created: 5000 }, text: "next" });
  ctx.messages[2].content[1].text = "Running it. Longer now";
  await ctx.hooks.get("compaction")!({ sessionID: "ses_a" });
  const db = openDb();
  expect(db.query("SELECT id, seq, text FROM messages ORDER BY seq").all()).toEqual([
    { id: "msg_1", seq: 1, text: "deploy the thing" },
    { id: "msg_2", seq: 2, text: "Running it. Longer now" },
    { id: "msg_3", seq: 3, text: "" },
    { id: "msg_5", seq: 4, text: "next" },
  ]);
  db.close();
});

test.each(["interrupted", "failed"])("a %s turn is captured too", async (outcome) => {
  const ctx = fakeContext([messages()[0]]);
  cleanups.push(await registerCapture(ctx as any, { launch: inProcessLaunch }));
  await ctx.emit({ type: `session.execution.${outcome}`, data: { sessionID: "ses_a" } });
  const db = openDb();
  expect((db.query("SELECT COUNT(*) AS n FROM messages").get() as any).n).toBe(1);
  db.close();
});

test("unrelated events are ignored and capture can be switched off", async () => {
  const ctx = fakeContext();
  cleanups.push(await registerCapture(ctx as any, { launch: inProcessLaunch }));
  await ctx.emit({ type: "session.renamed", data: { sessionID: "ses_a" } });
  process.env.AGENT_MEMORY_CAPTURE = " No ";
  await ctx.emit({ type: "session.execution.succeeded", data: { sessionID: "ses_a" } });
  await ctx.hooks.get("compaction")!({ sessionID: "ses_a" });
  expect(await spoolFiles()).toEqual([]);
  expect(await readdir(scratch.dir())).toEqual([]);
});

test("a failing context read is logged and never thrown", async () => {
  const ctx = fakeContext();
  ctx.failContext = true;
  cleanups.push(await registerCapture(ctx as any, { launch: inProcessLaunch }));
  await ctx.emit({ type: "session.execution.succeeded", data: { sessionID: "ses_a" } });
  await ctx.hooks.get("compaction")!({ sessionID: "ses_a" });
  expect(await readFile(logPath(), "utf8")).toContain("capture of ses_a failed: Error: context boom");
});

test("a launch failure keeps the spool file and is logged", async () => {
  const ctx = fakeContext();
  cleanups.push(await registerCapture(ctx as any, { launch: () => { throw new Error("no bun"); } }));
  await ctx.emit({ type: "session.execution.succeeded", data: { sessionID: "ses_a" } });
  expect(await spoolFiles()).toHaveLength(1);
  expect(await readFile(logPath(), "utf8")).toContain("worker launch failed: Error: no bun");
});

test("the worker leaves a spool file behind when the database write fails, and retries later", async () => {
  await mkdir(spoolDir(), { recursive: true });
  const snapshot = { session: { id: "ses_x" }, messages: [{ id: "m1", role: "user", ts: 1, text: "retry me" }] };
  await writeFile(join(spoolDir(), "ses_x.000000000000001.aaaa.json"), JSON.stringify(snapshot));
  // A directory where the DB file should be makes every open fail.
  await mkdir(join(scratch.dir(), "memory.db"));
  expect(drainSpool()).toEqual({ files: 0, failed: 0 });
  expect(await spoolFiles()).toHaveLength(1);
  expect(await readFile(logPath(), "utf8")).toContain("worker failed");
  await (await import("node:fs/promises")).rm(join(scratch.dir(), "memory.db"), { recursive: true });
  expect(drainSpool()).toEqual({ files: 1, failed: 0 });
  expect(await spoolFiles()).toEqual([]);
});

test("a corrupt spool file is parked in bad/ and does not block the others", async () => {
  await mkdir(spoolDir(), { recursive: true });
  await writeFile(join(spoolDir(), "ses_y.000000000000001.aaaa.json"), "{not json");
  const good = { session: { id: "ses_y" }, messages: [{ id: "m1", role: "user", ts: 1, text: "fine" }] };
  await writeFile(join(spoolDir(), "ses_y.000000000000002.bbbb.json"), JSON.stringify(good));
  expect(drainSpool()).toEqual({ files: 1, failed: 1 });
  expect(await readdir(join(spoolDir(), "bad"))).toHaveLength(1);
  expect(await spoolFiles()).toEqual([]);
});

test("a worker exits cleanly while another process holds the flock, and works once it is released", async () => {
  await mkdir(spoolDir(), { recursive: true });
  const snapshot = { session: { id: "ses_z" }, messages: [{ id: "m1", role: "user", ts: 1, text: "wait" }] };
  await writeFile(join(spoolDir(), "ses_z.000000000000001.aaaa.json"), JSON.stringify(snapshot));
  const holder = Bun.spawn(["flock", "-x", join(scratch.dir(), "worker.lock"), "-c", "sleep 30"], { stdout: "ignore", stderr: "ignore", detached: true });
  try {
    await Bun.sleep(300);
    expect(drainSpool()).toEqual({ files: 0, failed: 0 });
    expect(await spoolFiles()).toHaveLength(1);
  } finally {
    process.kill(-holder.pid, "SIGKILL");
    await holder.exited;
  }
  expect(drainSpool().files).toBe(1);
});

test("a lock left by a dead process does not block a worker", async () => {
  await mkdir(spoolDir(), { recursive: true });
  const snapshot = { session: { id: "ses_dead" }, messages: [{ id: "m2", role: "user", ts: 1, text: "after crash" }] };
  await writeFile(join(spoolDir(), "ses_dead.000000000000001.aaaa.json"), JSON.stringify(snapshot));
  await writeFile(join(scratch.dir(), "worker.lock"), "99999999");
  expect(drainSpool().files).toBe(1);
});

test("leftover spool files are drained when the plugin starts", async () => {
  launches.count = 0;
  await mkdir(spoolDir(), { recursive: true });
  const snapshot = { session: { id: "ses_old" }, messages: [{ id: "m_old", role: "user", ts: 1, text: "from a crash" }] };
  await writeFile(join(spoolDir(), "ses_old.000000000000001.aaaa.json"), JSON.stringify(snapshot));
  cleanups.push(await registerCapture(fakeContext() as any, { launch: inProcessLaunch }));
  expect(launches.count).toBe(1);
  const db = openDb();
  expect((db.query("SELECT text FROM messages WHERE id='m_old'").get() as any).text).toBe("from a crash");
  db.close();
});

test("no worker launches at startup when the spool is empty", async () => {
  launches.count = 0;
  cleanups.push(await registerCapture(fakeContext() as any, { launch: inProcessLaunch }));
  expect(launches.count).toBe(0);
});

test("streams that end or fail are resubscribed and logged; unloading stops the loop", async () => {
  const ctx = fakeContext();
  ctx.streamPlan = ["end", new Error("stream boom")];
  const stop = await registerCapture(ctx as any, { retryDelayMs: 1, launch: inProcessLaunch });
  await ctx.emit({ type: "session.execution.succeeded", data: { sessionID: "ses_a" } });
  expect(ctx.subscribeCalls).toBe(3);
  const log = await readFile(logPath(), "utf8");
  expect(log).toContain("event stream ended");
  expect(log).toContain("event stream failed: Error: stream boom");
  await stop();
  const calls = ctx.subscribeCalls;
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(ctx.subscribeCalls).toBe(calls);
});

test("the real detached worker commits a snapshot and outlives the launcher", async () => {
  const ctx = fakeContext();
  cleanups.push(await registerCapture(ctx as any));
  await ctx.emit({ type: "session.execution.succeeded", data: { sessionID: "ses_real" } });
  const deadline = Date.now() + 10_000;
  let count = 0;
  while (Date.now() < deadline) {
    try {
      const db = openDb(undefined, { readonly: true });
      count = (db.query("SELECT COUNT(*) AS n FROM messages").get() as any).n;
      db.close();
    } catch { /* database not created yet */ }
    if (count === 3 && !(await spoolFiles()).length) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  expect(count).toBe(3);
  expect(await spoolFiles()).toEqual([]);
});

test("concurrent captures of one session in the same millisecond all reach the spool", async () => {
  const { writeSpool } = await import("../plugins/agent-memory/capture");
  const now = Date.now;
  Date.now = () => 1797253940154;
  try {
    const snap = { sessionID: "ses_burst", messages: [] } as any;
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => writeSpool("ses_burst", snap)));
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(0);
  } finally {
    Date.now = now;
  }
});

test("a burst of turn-end events for one session captures once and logs no errors", async () => {
  launches.count = 0;
  const ctx = fakeContext();
  cleanups.push(await registerCapture(ctx as any, { launch: inProcessLaunch }));
  await Promise.all(Array.from({ length: 5 }, () => ctx.emit({ type: "session.execution.succeeded", data: { sessionID: "ses_burst" } })));
  const log = await readFile(logPath(), "utf8").catch(() => "");
  expect(log).not.toContain("ERROR");
  expect(launches.count).toBeGreaterThanOrEqual(1);
  const db = openDb();
  expect((db.query("SELECT COUNT(*) c FROM messages").get() as any).c).toBe(3);
  db.close();
});
