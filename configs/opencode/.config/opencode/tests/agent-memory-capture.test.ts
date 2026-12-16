import { afterEach, expect, test } from "bun:test";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { captureNow, registerCapture } from "../plugins/agent-memory/capture";
import { openDb } from "../plugins/agent-memory/db";
import { spoolDir } from "../plugins/agent-memory/legacy-spool";
import { dataDir } from "../plugins/agent-memory/paths";
import { auditEntries, diagLines, logRowsOf, useScratchDir } from "./agent-memory-helpers";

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


const rowCount = () => {
  const db = openDb();
  const n = (db.query("SELECT COUNT(*) AS n FROM messages").get() as any).n;
  db.close();
  return n;
};
const logText = async () => diagLines().join("\n");
const turnEnd = (sessionID = "ses_a") => ({ type: "session.execution.succeeded", data: { sessionID } });

test("a finished turn is stored directly, with tools but no output, and no spool or process appears", async () => {
  const ctx = fakeContext();
  cleanups.push(await registerCapture(ctx as any));
  const spawn = Bun.spawn;
  let spawned = 0;
  (Bun as any).spawn = (...args: any[]) => { spawned++; return (spawn as any)(...args); };
  try {
    await ctx.emit(turnEnd());
  } finally {
    (Bun as any).spawn = spawn;
  }

  expect(spawned).toBe(0);
  expect(await readdir(dataDir())).not.toContain("spool");
  expect(await readdir(dataDir())).not.toContain("worker.lock");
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

test("the compaction hook captures the session", async () => {
  const ctx = fakeContext();
  cleanups.push(await registerCapture(ctx as any));
  await ctx.hooks.get("compaction")!({ sessionID: "ses_a" });
  expect(rowCount()).toBe(3);
});

test("a recall message injected into the history is never captured, so recall cannot feed on itself or reach the distiller", async () => {
  const recall = { type: "synthetic", id: "msg_recall", description: "Recall: 1 fact", text: '<recalled-memory note="x">ZZZRECALLED gerrit finding</recalled-memory>' };
  const ctx = fakeContext([messages()[0], recall, messages()[2]]);
  cleanups.push(await registerCapture(ctx as any));
  await ctx.emit(turnEnd());
  await ctx.hooks.get("compaction")!({ sessionID: "ses_a" });
  const db = openDb();
  expect(db.query("SELECT id FROM messages ORDER BY seq").all()).toEqual([{ id: "msg_1" }, { id: "msg_2" }]);
  expect(db.query("SELECT COUNT(*) AS n FROM messages WHERE text LIKE '%ZZZRECALLED%' OR fts_text LIKE '%ZZZRECALLED%'").get()).toEqual({ n: 0 });
  expect(db.query("SELECT COUNT(*) AS n FROM messages_fts WHERE messages_fts MATCH 'ZZZRECALLED'").get()).toEqual({ n: 0 });
  db.close();
});

test("a repeated capture only adds new and grown messages", async () => {
  const ctx = fakeContext();
  cleanups.push(await registerCapture(ctx as any));
  await ctx.emit(turnEnd());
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
  cleanups.push(await registerCapture(ctx as any));
  await ctx.emit({ type: `session.execution.${outcome}`, data: { sessionID: "ses_a" } });
  expect(rowCount()).toBe(1);
});

test("unrelated events are ignored, and AGENT_MEMORY_CAPTURE=off disables capture and the spool import", async () => {
  await mkdir(spoolDir(), { recursive: true });
  const snapshot = { session: { id: "ses_old" }, messages: [{ id: "m_old", role: "user", ts: 1, text: "queued" }] };
  await writeFile(join(spoolDir(), "ses_old.000000000000001.aaaa.json"), JSON.stringify(snapshot));
  const ctx = fakeContext();
  process.env.AGENT_MEMORY_CAPTURE = " No ";
  cleanups.push(await registerCapture(ctx as any));
  await ctx.emit({ type: "session.renamed", data: { sessionID: "ses_a" } });
  await ctx.emit(turnEnd());
  await ctx.hooks.get("compaction")!({ sessionID: "ses_a" });
  expect(await readdir(scratch.dir())).toEqual(["spool"]);
  expect(await readdir(spoolDir())).toHaveLength(1);
});

test("a failing context read is logged and never thrown", async () => {
  const ctx = fakeContext();
  ctx.failContext = true;
  cleanups.push(await registerCapture(ctx as any));
  await ctx.emit(turnEnd());
  await ctx.hooks.get("compaction")!({ sessionID: "ses_a" });
  expect(await logText()).toContain("capture of ses_a failed: Error: context boom");
});

test("streams that end or fail are resubscribed and logged; unloading stops the loop", async () => {
  const ctx = fakeContext();
  ctx.streamPlan = ["end", new Error("stream boom")];
  const stop = await registerCapture(ctx as any, { retryDelayMs: 1 });
  await ctx.emit(turnEnd());
  expect(ctx.subscribeCalls).toBe(3);
  const log = await logText();
  expect(log).toContain("event stream ended");
  expect(log).toContain("event stream failed: Error: stream boom");
  await stop();
  const calls = ctx.subscribeCalls;
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(ctx.subscribeCalls).toBe(calls);
});

// A context whose first read pauses until `release` is called, so a test can send events while a capture runs.
function pausedContext() {
  const ctx = fakeContext();
  const read = ctx.session.context;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const state = { reads: 0, started: Promise.withResolvers<void>() };
  ctx.session.context = async (args: any) => {
    state.reads++;
    const copy = [...(await read())];
    if (state.reads === 1) { state.started.resolve(); await gate; }
    return copy;
  };
  return { ctx, state, release };
}

test("two plugin instances receiving the same event store the session once, because one holds the lock", async () => {
  const a = pausedContext();
  const b = fakeContext();
  let bReads = 0;
  const bRead = b.session.context;
  b.session.context = async () => { bReads++; return bRead(); };
  cleanups.push(await registerCapture(a.ctx as any), await registerCapture(b as any));

  const first = a.ctx.emit(turnEnd());
  await a.state.started.promise;
  await b.emit(turnEnd());
  a.release();
  await first;

  expect(bReads).toBe(0);
  expect(rowCount()).toBe(3);
  expect(await logText()).not.toContain("ERROR");
});

test("an event that arrives while the lock holder is already reading is not lost", async () => {
  const a = pausedContext();
  const b = fakeContext(a.ctx.messages);
  cleanups.push(await registerCapture(a.ctx as any), await registerCapture(b as any));

  const first = a.ctx.emit(turnEnd());
  await a.state.started.promise;
  // The winner has read the session; this turn finishes after that read, and its event finds the lock taken.
  b.messages.push({ type: "user", id: "msg_late", time: { created: 6000 }, text: "last turn" });
  await b.emit(turnEnd());
  a.release();
  await first;

  const db = openDb();
  expect(db.query("SELECT id FROM messages WHERE id = 'msg_late'").all()).toHaveLength(1);
  db.close();
});

test("a burst of turn-end events for one session ends with the final state stored and no errors", async () => {
  const ctx = fakeContext();
  cleanups.push(await registerCapture(ctx as any));
  await Promise.all(Array.from({ length: 5 }, () => ctx.emit(turnEnd("ses_burst"))));
  expect(await logText()).not.toContain("ERROR");
  expect(rowCount()).toBe(3);
});

async function holdWriteLock(release?: { afterMs: number }) {
  openDb().close();
  const holder = new Database(join(dataDir(), "memory.db"));
  holder.run("BEGIN IMMEDIATE");
  const unlock = () => { try { holder.run("COMMIT"); } catch { /* already released */ } holder.close(); };
  if (release) setTimeout(unlock, release.afterMs);
  return unlock;
}

test("a busy database makes capture give up with one logged error, and the next capture heals it", async () => {
  const unlock = await holdWriteLock();
  const ctx = fakeContext();
  cleanups.push(await registerCapture(ctx as any));
  const started = Date.now();
  await ctx.emit(turnEnd());
  const elapsed = Date.now() - started;
  unlock();

  expect(elapsed).toBeLessThan(4000);
  expect(rowCount()).toBe(0);
  const errors = (await logText()).split("\n").filter((line) => line.includes("ERROR"));
  expect(errors).toHaveLength(1);
  expect(errors[0]).toContain("storing ses_a failed after 3 attempt(s)");

  await ctx.emit(turnEnd());
  expect(rowCount()).toBe(3);
});

test("a write lock that is released during the retries lets the capture succeed", async () => {
  await holdWriteLock({ afterMs: 400 });
  const ctx = fakeContext();
  cleanups.push(await registerCapture(ctx as any));
  await ctx.emit(turnEnd());
  expect(rowCount()).toBe(3);
  expect(await logText()).not.toContain("ERROR");
});

test("captureNow stores the newest state and waits for a capture in progress", async () => {
  const paused = pausedContext();
  cleanups.push(await registerCapture(paused.ctx as any));
  const turn = paused.ctx.emit(turnEnd());
  await paused.state.started.promise;
  paused.ctx.messages.push({ type: "user", id: "msg_new", time: { created: 7000 }, text: "newest" });

  let done = false;
  const now = captureNow(paused.ctx as any, "ses_a").then(() => { done = true; });
  await Bun.sleep(100);
  expect(done).toBe(false);
  paused.release();
  await turn;
  await now;

  const db = openDb();
  expect(db.query("SELECT id FROM messages WHERE id = 'msg_new'").all()).toHaveLength(1);
  db.close();
});

test("captureNow works without a registered capture and skips empty sessions", async () => {
  await captureNow(fakeContext([]) as any, "ses_empty");
  expect(await readdir(scratch.dir())).not.toContain("memory.db");
  await captureNow(fakeContext() as any, "ses_a");
  expect(rowCount()).toBe(3);
});

const legacyName = (session: string, stamp: number) => `${session}.${String(stamp).padStart(15, "0")}.aaaa.json`;

test("leftover spool files are stored in order when the plugin starts, then the spool and worker lock are removed", async () => {
  await mkdir(join(spoolDir(), "bad"), { recursive: true });
  await writeFile(join(scratch.dir(), "worker.lock"), "");
  const snapshot = (text: string) => ({ session: { id: "ses_old" }, messages: [{ id: "m_old", role: "user", ts: 1, text }] });
  await writeFile(join(spoolDir(), legacyName("ses_old", 2)), JSON.stringify(snapshot("newer")));
  await writeFile(join(spoolDir(), legacyName("ses_old", 1)), JSON.stringify(snapshot("older")));
  cleanups.push(await registerCapture(fakeContext() as any));

  const db = openDb();
  expect((db.query("SELECT text FROM messages WHERE id='m_old'").get() as any).text).toBe("newer");
  db.close();
  expect(await readdir(scratch.dir())).not.toContain("spool");
  expect(await readdir(scratch.dir())).not.toContain("worker.lock");
});

test("a corrupt leftover spool file is logged and removed without blocking the others", async () => {
  await mkdir(spoolDir(), { recursive: true });
  await writeFile(join(spoolDir(), legacyName("ses_y", 1)), "{not json");
  const good = { session: { id: "ses_y" }, messages: [{ id: "m1", role: "user", ts: 1, text: "fine" }] };
  await writeFile(join(spoolDir(), legacyName("ses_y", 2)), JSON.stringify(good));
  cleanups.push(await registerCapture(fakeContext() as any));

  expect(rowCount()).toBe(1);
  expect(await logText()).toContain("removed corrupt spool file ses_y.000000000000001.aaaa.json");
  expect(await readdir(scratch.dir())).not.toContain("spool");
});

test("a leftover spool file that cannot be stored stays for the next start", async () => {
  await mkdir(spoolDir(), { recursive: true });
  const snapshot = { session: { id: "ses_x" }, messages: [{ id: "m1", role: "user", ts: 1, text: "retry me" }] };
  await writeFile(join(spoolDir(), legacyName("ses_x", 1)), JSON.stringify(snapshot));
  // A directory where the database file should be makes every open fail.
  await mkdir(join(scratch.dir(), "memory.db"));
  const stop = await registerCapture(fakeContext() as any);
  expect(await readdir(spoolDir())).toHaveLength(1);
  await stop();

  await (await import("node:fs/promises")).rm(join(scratch.dir(), "memory.db"), { recursive: true });
  cleanups.push(await registerCapture(fakeContext() as any));
  expect(rowCount()).toBe(1);
  expect(await readdir(scratch.dir())).not.toContain("spool");
});
