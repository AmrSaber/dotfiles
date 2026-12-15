import { afterEach, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { openDb, schemaVersion, SCHEMA_VERSION, upsertMessages } from "../plugins/agent-memory/db";
import { chunkMessages, distillSession, loadContext, type StoredRow } from "../plugins/agent-memory/distill";
import { registerDistill } from "../plugins/agent-memory/distill-triggers";
import {
  BACKOFF_MS, distillStatusLines, distillSummary, getState, pendingSessions, resetDistillWarning, takeDistillWarning,
} from "../plugins/agent-memory/distill-state";
import { alignEpisodeScores, listEpisodes, searchEpisodes } from "../plugins/agent-memory/episodes";
import { FACTS_RULES } from "../plugins/agent-memory/facts-rules";
import { writeFlag } from "../plugins/agent-memory/flags";
import { renderBlock } from "../plugins/agent-memory/injection";
import { factsWriteLogPath } from "../plugins/agent-memory/paths";
import { registerRecall } from "../plugins/agent-memory/recall";
import { registerTools } from "../plugins/agent-memory/tools";
import { useScratchDir } from "./agent-memory-helpers";
import {
  append, episode, episodeCount, eventsContext, fact, fakeDeps, logRows, mid, opsQuery, query, reply, root, seed, seedTexts, setWatermark, state, today, waitFor,
  type FakeEvents,
} from "./agent-memory-distill-helpers";

const scratch = useScratchDir();
const cleanups: Array<() => Promise<void>> = [];
const savedEnv = { ...process.env };
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((stop) => stop()));
  process.env = { ...savedEnv };
  resetDistillWarning();
});


async function startDistill(events: FakeEvents, options: Record<string, unknown>) {
  const handle = await registerDistill(events.ctx, { sweep: false, turns: 1, ...options } as any);
  cleanups.push(handle.dispose);
  return handle;
}

test("chunking splits on message boundaries by size and shows tool names only", () => {
  const rows: StoredRow[] = Array.from({ length: 10 }, (_, i) => ({
    id: `m${i}`, seq: i + 1, role: "user", ts: 0, text: "x".repeat(500), tools: i === 3 ? [{ name: "bash", summary: "SECRET" } as any, { name: "bash" }] : [],
  }));
  const chunks = chunkMessages(rows, 1200);
  expect(chunks.length).toBe(5);
  expect(chunks.map((c) => [c.fromSeq, c.toSeq])).toEqual([[1, 2], [3, 4], [5, 6], [7, 8], [9, 10]]);
  expect(chunks.flatMap((c) => c.rows)).toHaveLength(10);
  expect(chunks[1].text).toContain("tools called: bash");
  expect(chunks[1].text).not.toContain("SECRET");
  const huge = chunkMessages([{ ...rows[0], text: "y".repeat(50_000) }, rows[1]], 1200);
  expect(huge).toHaveLength(2);
  expect(huge[0].text.length).toBeLessThan(3200);
});

test("the prompt carries the rules verbatim, the catalogue, matching fact text and no tool summaries", async () => {
  mkdirSync(join(root(), "User"), { recursive: true });
  writeFileSync(join(root(), "User/preferences.md"), "---\ndescription: \"work with Amr: preferences.\"\n---\n\n- Likes short replies. [source: a/b.md, 2026-11-01]\n");
  mkdirSync(join(root(), "Tools"), { recursive: true });
  writeFileSync(join(root(), "Tools/gerrit.md"), "---\ndescription: \"connect to Gerrit.\"\n---\n\n# Ports\n\nThe gerrit port 29418 is used. [source: a/b.md, 2026-11-01]\n");
  seed("sa", 4);
  const deps = fakeDeps([reply({})]);
  await distillSession(deps, "sa");
  const prompt = deps.calls[0];
  expect(prompt).toContain(FACTS_RULES);
  expect(prompt).toContain("- Tools/gerrit.md — connect to Gerrit.");
  expect(prompt).toContain("The gerrit port 29418 is used.");
  expect(prompt).toContain(`Today is ${today()}`);
  expect(prompt).toContain("[msg_sa1]");
  expect(prompt).toContain("tools called: bash");
  expect(prompt).not.toContain("SECRET-TOOL-SUMMARY");
});

// ---- watermark, CAS, idempotency ----------------------------------------------------------------

test("the watermark moves only after a successful commit, together with the episodes", async () => {
  seed("sa", 4);
  await distillSession(fakeDeps([new Error("haiku down")]), "sa");
  expect(state("sa")).toMatchObject({ lastSeq: 0, status: "retry", attempts: 1 });
  expect(episodeCount()).toBe(0);

  const ok = await distillSession(fakeDeps([reply({ episodes: [episode("Gerrit ports", [mid("sa", 1), "msg_bogus"])] })]), "sa", { force: true });
  expect(ok).toMatchObject({ status: "done", episodes: 1 });
  expect(state("sa")).toMatchObject({ lastSeq: 4, status: "ok", attempts: 0, error: null });
  // Only ids that exist in the chunk survive.
  expect(listEpisodes(openDb())[0].messageIds).toEqual([mid("sa", 1)]);
  expect(logRows().map((r) => [r.from_seq, r.to_seq, r.episodes_n, r.error === null])).toEqual([[1, 4, 0, false], [1, 4, 1, true]]);
});

test("compare-and-set refuses a stale writer and rolls back its episodes", async () => {
  seed("sa", 4);
  const deps = fakeDeps([reply({ episodes: [episode("Stale")] })], {
    beforeCommit: () => { const db = openDb(); db.run("UPDATE distill_state SET last_seq = 4 WHERE session_id = 'sa'"); db.close(); },
  });
  const result = await distillSession(deps, "sa");
  expect(result.status).toBe("done");
  expect(episodeCount()).toBe(0);
  expect(state("sa")!.lastSeq).toBe(4);
});

test("a re-run over the same messages adds no duplicate episodes and no duplicate facts", async () => {
  seed("sa", 4);
  const answer = reply({ episodes: [episode("Gerrit ports")], facts: [fact("sa")] });
  await distillSession(fakeDeps([answer]), "sa");
  const db = openDb();
  db.run("UPDATE distill_state SET last_seq = 0 WHERE session_id = 'sa'");
  db.close();
  const again = await distillSession(fakeDeps([answer]), "sa");
  expect(again.chunks[0].facts[0]).toMatchObject({ verdict: "noop", reason: "already_recorded" });
  expect(episodeCount()).toBe(1);
  const text = readFileSync(join(root(), "Tools/gerrit.md"), "utf8");
  expect(text.split("The Gerrit SSH port is 29418.").length).toBe(2);
});

test("a session with fewer than two new messages is left alone", async () => {
  seed("sa", 1);
  const deps = fakeDeps([reply({})]);
  expect(await distillSession(deps, "sa")).toMatchObject({ status: "done", runs: 0 });
  expect(deps.calls).toHaveLength(0);
});

test("large sessions are distilled in chunks, each chunk advancing the watermark", async () => {
  seed("sa", 8);
  const deps = fakeDeps([reply({ episodes: [episode("Part")] })], { chunkChars: 150 });
  const result = await distillSession(deps, "sa");
  expect(deps.calls.length).toBeGreaterThan(2);
  expect(result.chunks.at(-1)!.toSeq).toBe(8);
  expect(state("sa")!.lastSeq).toBe(8);
  expect(episodeCount()).toBe(deps.calls.length);
});

// ---- failures ----------------------------------------------------------------------------------

test("failures back off 30 s, 2 min, 10 min, 1 h, 6 h, then park the session as failed with a one-time warning", async () => {
  seed("sa", 4);
  let t = 1_000_000_000_000;
  const deps = fakeDeps([new Error("boom")], { now: () => t });
  const delays: number[] = [];
  for (let i = 0; i < 5; i++) {
    expect((await distillSession(deps, "sa")).status).toBe("failed");
    const s = state("sa")!;
    expect(s).toMatchObject({ status: "retry", attempts: i + 1, error: "boom" });
    delays.push(s.nextTryAt! - t);
    const calls = deps.calls.length;
    expect((await distillSession(deps, "sa")).status).toBe("waiting");
    expect(deps.calls).toHaveLength(calls);
    t += BACKOFF_MS[i] + 1;
  }
  expect(delays).toEqual(BACKOFF_MS);
  expect(takeDistillWarning()).toBeUndefined();
  await distillSession(deps, "sa");
  expect(state("sa")).toMatchObject({ status: "failed", attempts: 6, nextTryAt: null });
  const warning = takeDistillWarning()!;
  expect(warning).toContain("<memory-warning>");
  expect(warning).toContain("agent-memory.log");
  expect(warning).toContain("doctor");
  expect(takeDistillWarning()).toBeUndefined();

  const calls = deps.calls.length;
  expect((await distillSession(deps, "sa")).status).toBe("failed");
  expect(deps.calls).toHaveLength(calls);
  const db = openDb();
  const summary = distillSummary(db);
  expect(summary.failed).toMatchObject([{ sessionId: "sa", error: "boom" }]);
  expect(distillStatusLines(db).join("\n")).toContain("1 failed");
  expect(pendingSessions(db, t, {})).toEqual([]);
  expect(pendingSessions(db, t, { all: true })).toHaveLength(1);
  db.close();
  const recovered = await distillSession(fakeDeps([reply({ episodes: [episode("Back")] })], { now: () => t }), "sa", { force: true });
  expect(recovered.status).toBe("done");
  expect(state("sa")).toMatchObject({ status: "ok", attempts: 0 });
});

test("an unparseable reply is a failure and moves nothing", async () => {
  seed("sa", 4);
  await distillSession(fakeDeps(["I cannot do that"]), "sa");
  expect(state("sa")).toMatchObject({ lastSeq: 0, status: "retry" });
  expect(state("sa")!.error).toContain("unparseable");
});

// ---- skips -------------------------------------------------------------------------------------

test("opted-out sessions, their subagents and subagent-prompt sessions are skipped and their watermark moves", async () => {
  seed("sa", 4);
  seed("sb", 4, { parentId: "sa" });
  seed("sc", 4, { first: "You are a subagent. Do the thing." });
  seed("sd", 4);
  const db = openDb();
  writeFlag(db, "sa", false);
  writeFlag(db, "sd", true);
  db.close();
  const deps = fakeDeps([reply({ episodes: [episode("Seen")] })]);
  expect((await distillSession(deps, "sa")).reason).toBe("opted_out");
  expect((await distillSession(deps, "sb")).reason).toBe("opted_out");
  expect((await distillSession(deps, "sc")).reason).toBe("subagent");
  expect(deps.calls).toHaveLength(0);
  expect(state("sa")).toMatchObject({ lastSeq: 4, status: "skipped" });
  expect((await distillSession(deps, "sd")).status).toBe("done");
  expect(deps.calls).toHaveLength(1);
  // A child's own flag wins over its parent's.
  seed("se", 4, { parentId: "sa" });
  const own = openDb();
  writeFlag(own, "se", true);
  own.close();
  expect((await distillSession(deps, "se")).status).toBe("done");
});

test("AGENT_MEMORY_DISTILL=false|0|no disables the distiller", async () => {
  seed("sa", 4);
  for (const value of ["false", "0", "no"]) {
    process.env.AGENT_MEMORY_DISTILL = value;
    const deps = fakeDeps([reply({})]);
    expect((await distillSession(deps, "sa")).status).toBe("disabled");
    expect(deps.calls).toHaveLength(0);
  }
  expect(state("sa")).toBeUndefined();
});

// ---- facts: code-enforced validation -------------------------------------------------------------

test("an ambiguous remark yields no episode and no fact", async () => {
  seed("sa", 4, { first: "hmm maybe tabs are nicer? not sure" });
  const result = await distillSession(fakeDeps([reply({})]), "sa");
  expect(result).toMatchObject({ status: "done", episodes: 0, factsWritten: 0, factsRejected: 0 });
  expect(existsSync(join(root(), "User"))).toBe(false);
  expect(state("sa")!.lastSeq).toBe(4);
});

test("context is the last 3 messages before the chunk, tools by name only, and empty at the start of a session", () => {
  seedTexts("sa", ["one", "two", "three", "four", "five"], { 2: ["bash"] });
  const db = openDb();
  const context = loadContext(db, "sa", 5);
  expect(context.rows.map((row) => row.id)).toEqual([mid("sa", 2), mid("sa", 3), mid("sa", 4)]);
  expect(context.text.indexOf("two")).toBeLessThan(context.text.indexOf("four"));
  expect(context.text).toContain("tools called: bash");
  expect(context.text).not.toContain("SECRET-TOOL-SUMMARY");
  expect(loadContext(db, "sa", 1)).toEqual({ rows: [], text: "" });
  expect(loadContext(db, "sa", 3).rows).toHaveLength(2);
  db.close();
});

test("context clips each message to 1200 characters and drops the oldest messages that do not fit in 3000", () => {
  seedTexts("sa", ["a".repeat(2000), "b".repeat(2000), "c".repeat(2000), "d".repeat(2000), "e"]);
  const db = openDb();
  const context = loadContext(db, "sa", 5);
  expect(context.text.length).toBeLessThanOrEqual(3000);
  expect(context.rows.map((row) => row.id)).toEqual([mid("sa", 3), mid("sa", 4)]);
  expect(context.text).toContain("… [clipped]");
  expect(context.text).not.toContain("b".repeat(10));
  expect(context.text).not.toContain("c".repeat(1300));
  db.close();
});

test("the prompt shows the earlier messages as CONTEXT ONLY before the NEW excerpt, and omits the section at the start of a session", async () => {
  seedTexts("sa", ["propose: use the HTTP remote for Gerrit?", "I suggest HTTP because port 29418 is blocked", "agreed", "noted, will do"]);
  setWatermark("sa", 2);
  const deps = fakeDeps([reply({})]);
  await distillSession(deps, "sa");
  const prompt = deps.calls[0];
  expect(prompt).toContain("# Earlier messages (CONTEXT ONLY)");
  expect(prompt).toContain("Do NOT write episodes or facts from them, do NOT cite their ids as sources");
  expect(prompt.indexOf("CONTEXT ONLY")).toBeLessThan(prompt.indexOf("# NEW conversation excerpt"));
  const [before, after] = prompt.split("# NEW conversation excerpt");
  expect(before).toContain("I suggest HTTP because port 29418 is blocked");
  expect(before).toContain(`[${mid("sa", 2)}]`);
  expect(after).not.toContain(`[${mid("sa", 2)}]`);
  expect(after).toContain(`[${mid("sa", 3)}] user`);
  expect(state("sa")).toMatchObject({ lastSeq: 4 });

  seed("sb", 4);
  const first = fakeDeps([reply({})]);
  await distillSession(first, "sb");
  expect(first.calls[0]).not.toContain("CONTEXT ONLY");
  expect(first.calls[0]).toContain("# NEW conversation excerpt");
});

test("AGENT_MEMORY_DISTILL_CONTEXT=0 removes the context section", async () => {
  seedTexts("sa", ["propose X", "I suggest X", "agreed", "noted"]);
  setWatermark("sa", 2);
  process.env.AGENT_MEMORY_DISTILL_CONTEXT = "0";
  const deps = fakeDeps([reply({})]);
  await distillSession(deps, "sa");
  expect(deps.calls[0]).not.toContain("CONTEXT ONLY");
  expect(deps.calls[0]).not.toContain("I suggest X");
});

test("later chunks of one run get the previous chunk's tail as context, and the ranges and watermark stay the same", async () => {
  seed("sa", 8);
  const deps = fakeDeps([reply({ episodes: [episode("Part")] })], { chunkChars: 150 });
  const result = await distillSession(deps, "sa");
  expect(deps.calls[0]).not.toContain("CONTEXT ONLY");
  for (const [i, chunk] of result.chunks.slice(1).entries()) {
    const call = deps.calls[i + 1];
    expect(call).toContain("CONTEXT ONLY");
    expect(call.split("# NEW conversation excerpt")[0]).toContain(`[${mid("sa", chunk.fromSeq - 1)}]`);
  }
  expect(query("SELECT from_seq, to_seq FROM episodes ORDER BY from_seq").map((e) => [e.from_seq, e.to_seq]))
    .toEqual(result.chunks.map((c) => [c.fromSeq, c.toSeq]));
  expect(state("sa")!.lastSeq).toBe(8);
});

test("a confirmation after the watermark carries the proposal into the prompt", async () => {
  seedTexts("sa", ["how do we clone?", "Proposal: switch every clone to the HTTP remote, because SSH port 29418 is blocked on the VPN.", "agreed", "Done."]);
  setWatermark("sa", 2);
  const deps = fakeDeps([reply({})]);
  await distillSession(deps, "sa");
  expect(deps.calls[0].split("# NEW conversation excerpt")[0]).toContain("switch every clone to the HTTP remote");
  expect(deps.calls[0].split("# NEW conversation excerpt")[1]).not.toContain("switch every clone");
});

test("an episode that cites only context ids loses them and points at its own messages", async () => {
  seedTexts("sa", ["propose X", "I suggest X", "agreed", "noted"]);
  setWatermark("sa", 2);
  await distillSession(fakeDeps([reply({ episodes: [episode("Only context", [mid("sa", 2)]), episode("Mixed", [mid("sa", 2), mid("sa", 3)])] })]), "sa");
  const rows = query("SELECT title, message_ids_json, from_seq, to_seq FROM episodes ORDER BY id");
  expect(JSON.parse(rows[0].message_ids_json)).toEqual([mid("sa", 3), mid("sa", 4)]);
  expect(JSON.parse(rows[1].message_ids_json)).toEqual([mid("sa", 3)]);
  expect(rows.map((r) => [r.from_seq, r.to_seq])).toEqual([[3, 4], [3, 4]]);
});

test("dry run can start mid-session with fromSeq and stop at toSeq without touching the watermark", async () => {
  seedTexts("sa", ["one", "two", "three", "four", "five", "six"]);
  const deps = fakeDeps([reply({})]);
  const result = await distillSession(deps, "sa", { dryRun: true, fromSeq: 3, toSeq: 4 });
  expect(result.chunks.map((c) => [c.fromSeq, c.toSeq])).toEqual([[3, 4]]);
  expect(deps.calls[0]).toContain("CONTEXT ONLY");
  expect(state("sa")).toBeUndefined();
});

// ---- concurrency ---------------------------------------------------------------------------------

test("the capture step runs before every read so the newest turn is included", async () => {
  seed("sa", 2);
  const order: string[] = [];
  const events = eventsContext();
  const handle = await startDistill(events, {
    capture: async () => { order.push("capture"); append("sa", 3, 2); },
    generate: async (prompt: string) => { order.push(prompt.includes("later message 4") ? "saw-new" : "stale"); return reply({}); },
  });
  events.emit("sa");
  await Bun.sleep(40);
  await handle.idle();
  expect(order).toEqual(["capture", "saw-new"]);
  expect(state("sa")!.lastSeq).toBe(4);
});

test("at most AGENT_MEMORY_DISTILL_CONCURRENCY Haiku calls are in flight; the rest wait in the queue", async () => {
  for (const [limit, expected] of [[2, 2], [1, 1]] as const) {
    const sessions = ["sa", "sb", "sc", "sd"].map((name) => `${name}${limit}`);
    for (const sid of sessions) seed(sid, 4);
    process.env.AGENT_MEMORY_DISTILL_CONCURRENCY = String(limit);
    let inFlight = 0;
    let peak = 0;
    const events = eventsContext();
    const handle = await startDistill(events, {
      generate: async () => { inFlight++; peak = Math.max(peak, inFlight); await Bun.sleep(40); inFlight--; return reply({ episodes: [episode("Parallel")] }); },
    });
    for (const sid of sessions) events.emit(sid);
    await Bun.sleep(40);
  await handle.idle();
    expect(peak).toBe(expected);
    expect(episodeCount()).toBeGreaterThanOrEqual(sessions.length);
    expect(sessions.every((sid) => state(sid)!.lastSeq === 4)).toBe(true);
  }
});

test("the startup sweep distills backlog oldest first and skips sessions older than the age limit", async () => {
  const day = 86_400_000;
  seed("sold", 4, { ts: Date.now() - 40 * day });
  seed("sb", 4, { ts: Date.now() - 3 * day });
  seed("sa", 4, { ts: Date.now() - 5 * day });
  seed("sone", 1);
  const order: string[] = [];
  const events = eventsContext();
  const handle = await startDistill(events, {
    sweep: true, concurrency: 1,
    generate: async (prompt: string) => { order.push(/session (\w+)/.exec(prompt.split("# NEW conversation excerpt")[1])![1]); return reply({}); },
  });
  await Bun.sleep(40);
  await handle.idle();
  expect(order).toEqual(["sa", "sb"]);
  expect(state("sold")).toBeUndefined();

  process.env.AGENT_MEMORY_DISTILL_MAX_AGE_DAYS = "60";
  const db = openDb();
  expect(pendingSessions(db, Date.now()).map((p) => p.sessionId)).toEqual(["sold"]);
  db.close();
});

test("two sessions writing the same fact file at once both land", async () => {
  mkdirSync(join(root(), "Tools"), { recursive: true });
  writeFileSync(join(root(), "Tools/shared.md"), "---\ndescription: \"understand the shared tool.\"\n---\n\n# Notes\n\nbase\n");
  const sessions = ["sa", "sb", "sc"];
  for (const sid of sessions) seed(sid, 4);
  await Promise.all(sessions.map((sid) => distillSession(fakeDeps([reply({ facts: [fact(sid, {
    path: "Tools/shared.md", mode: "append", heading: "Notes", text: `Finding from ${sid}.`,
  })] })]), sid)));
  const file = readFileSync(join(root(), "Tools/shared.md"), "utf8");
  for (const sid of sessions) expect(file).toContain(`Finding from ${sid}.`);
  expect(file.startsWith("---\ndescription:")).toBe(true);
  expect(readFileSync(factsWriteLogPath(), "utf8").trim().split("\n")).toHaveLength(3);
});

const CHILD = join(import.meta.dir, "agent-memory-distill-child.ts");

function child(sid: string, mode: string, answer: string) {
  return Bun.spawn(["bun", CHILD, sid, mode], {
    stdout: "pipe", stderr: "pipe", env: { ...process.env, DISTILL_REPLY: answer, AGENT_MEMORY_DIR: scratch.dir(), ORGANIC_FACTS_DIR: root() },
  });
}

async function finish(proc: ReturnType<typeof child>) {
  const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  if (code !== 0 && code !== 137) console.error(await new Response(proc.stderr).text());
  return { code, out: out.trim() ? JSON.parse(out.trim().split("\n").at(-1)!) : undefined };
}

test("two real processes racing on one session: one distills, no duplicate episodes", async () => {
  seed("sa", 4);
  const answer = reply({ episodes: [episode("Race")], facts: [fact("sa")] });
  const results = await Promise.all([finish(child("sa", "slow", answer)), finish(child("sa", "slow", answer))]);
  expect(results.map((r) => r.code)).toEqual([0, 0]);
  expect(results.reduce((sum, r) => sum + r.out.calls, 0)).toBe(1);
  expect(results.map((r) => r.out.runs).sort()).toEqual([0, 1]);
  expect(episodeCount()).toBe(1);
  expect(state("sa")).toMatchObject({ lastSeq: 4, dirty: false });
  expect(readFileSync(join(root(), "Tools/gerrit.md"), "utf8").split("The Gerrit SSH port is 29418.")).toHaveLength(2);
});

test("a process killed between the model answer and the commit leaves nothing half-done, and the retry adds no duplicates", async () => {
  seed("sa", 4);
  const answer = reply({ episodes: [episode("Crash")], facts: [fact("sa")] });
  const crashed = await finish(child("sa", "crash", answer));
  expect(crashed.code).toBe(137);
  expect(state("sa")).toMatchObject({ lastSeq: 0 });
  expect(episodeCount()).toBe(0);
  const factFile = join(root(), "Tools/gerrit.md");
  expect(readFileSync(factFile, "utf8")).toContain("29418");

  // The kernel dropped the dead process's lock, so the retry can take it at once.
  const retried = await distillSession(fakeDeps([answer]), "sa");
  expect(retried.status).toBe("done");
  expect(retried.chunks[0].facts[0].verdict).toBe("noop");
  expect(episodeCount()).toBe(1);
  expect(state("sa")!.lastSeq).toBe(4);
  expect(readFileSync(factFile, "utf8").split("The Gerrit SSH port is 29418.")).toHaveLength(2);
  expect(readFileSync(factsWriteLogPath(), "utf8").trim().split("\n")).toHaveLength(1);
});

// ---- episodes in search, tools and recall -------------------------------------------------------

test("episodes are searchable with the identifier-expanded index and carry their source message ids", async () => {
  seed("sa", 4);
  await distillSession(fakeDeps([reply({ episodes: [{ title: "AgentCoreScorer outage", summary: "The scorer failed after a deploy.", keywords: ["ACS", "SIM-123"], message_ids: [mid("sa", 2)] }] })]), "sa");
  const db = openDb();
  for (const term of ["agent core scorer", "SIM-123", "outage", "deploy*"]) expect(searchEpisodes(db, { terms: [term] })).toHaveLength(1);
  const [hit] = searchEpisodes(db, { terms: ["scorer"] });
  expect(hit).toMatchObject({ messageId: expect.stringMatching(/^episode:\d+$/), role: "episode", sessionId: "sa", episode: { title: "AgentCoreScorer outage", messageIds: [mid("sa", 2)] } });
  expect(searchEpisodes(db, { terms: ["scorer"], excludeSession: "sa" })).toEqual([]);
  db.close();
});

test("memory_search returns episodes first, and kind limits the search", async () => {
  seed("sa", 4, { first: "the forage deploy pipeline question" });
  await distillSession(fakeDeps([reply({ episodes: [{ title: "Forage deploy pipeline", summary: "The forage deploy pipeline needs the exporter.", keywords: [], message_ids: [mid("sa", 1)] }] })]), "sa");
  const added: any[] = [];
  await registerTools({ tool: { transform: async (cb: any) => { cb({ namespace() {}, add: (t: any) => added.push(t) }); return { dispose: async () => {} }; } } } as any);
  const call = async (input: any) => (await added.find((t) => t.name === "memory_search").execute(input, {})).content as string;
  const all = await call({ terms: ["forage", "pipeline"] });
  expect(all.indexOf('episode "Forage deploy pipeline"')).toBeGreaterThan(-1);
  expect(all).toContain(`sourceMessageIds=${mid("sa", 1)}`);
  expect(all.indexOf("episode")).toBeLessThan(all.indexOf("messageId=msg_sa1 "));
  const episodesOnly = await call({ terms: ["forage"], kind: "episodes" });
  expect(episodesOnly).toContain("episode");
  expect(episodesOnly).not.toContain("user in");
  const messagesOnly = await call({ terms: ["forage"], kind: "messages" });
  expect(messagesOnly).not.toContain('episode "');
  expect(messagesOnly).toContain("messageId=msg_sa1");
  expect(await call({ terms: ["forage"], kind: "all", offset: 1 })).not.toContain('episode "');
  const status = (await added.find((t) => t.name === "memory_status").execute({}, {})).content as string;
  expect(status).toContain("distill: enabled, 1 episodes");
});

test("episode hits render with title, session and source ids, and keep their identity through storage", () => {
  const { block, hits } = renderBlock([{
    messageId: "episode:7", sessionId: "ses_x", ts: Date.parse("2026-12-01"), role: "episode", title: "Gerrit chat", snippet: "Summary text here.",
    episode: { id: 7, title: "Gerrit ports", messageIds: ["msg_1", "msg_2"] },
  }]);
  expect(hits).toHaveLength(1);
  expect(block).toContain('episode [2026-12-01] "Gerrit ports" (Gerrit chat, messageIds=msg_1,msg_2, sessionId=ses_x)');
  expect(block).toContain("Summary text here.");
});

test("recall finds episodes through Haiku's terms and ranks them above facts and messages", async () => {
  const old = Date.parse("2026-11-01");
  const db = openDb();
  upsertMessages(db, { id: "past", title: "Old gerrit chat", directory: "/w" }, [
    { id: "msg_p1", role: "user", ts: old, text: "gerrit ssh port 29418 blocked" },
    { id: "msg_p2", role: "assistant", ts: old + 1, text: "use the http remote for gerrit ssh port 29418" },
  ]);
  db.close();
  seed("past2", 4);
  await distillSession(fakeDeps([reply({ episodes: [{ title: "Gerrit SSH port blocked", summary: "Gerrit ssh port 29418 is blocked, so the http remote was chosen.", keywords: ["gerrit"], message_ids: [mid("past2", 1)] }] })]), "past2");

  const hooks = new Map<string, (event: any) => any>();
  const puts: any[] = [];
  const ctx: any = {
    session: {
      hook: async (name: string, cb: any) => { hooks.set(name, cb); return { dispose: async () => {} }; },
      get: async ({ sessionID }: any) => ({ id: sessionID }), context: async () => [],
      synthetic: async () => {}, instructions: { entry: { put: async (i: any) => { puts.push(i); }, remove: async () => {} } },
    },
    command: { transform: async (cb: any) => { cb({ add() {} }); return { dispose: async () => {} }; } },
    event: eventsContext().ctx.event,
    experimental: { generate: { text: async () => ({ text: '{"skip":false,"fts":["gerrit","ssh","29418"],"keep":[]}' }) } },
  };
  cleanups.push(await registerRecall(ctx, { prefetchDelayMs: 1e9 }));
  hooks.get("prompt")!({ sessionID: "current", messageID: "msg_now", prompt: { text: "why is the gerrit ssh port blocked again?" }, delivery: "steer" });
  await waitFor(() => puts.length > 0);
  const text = puts[0].value as string;
  expect(text).toContain('episode [');
  expect(text).toContain('"Gerrit SSH port blocked"');
  expect(text.indexOf("episode [")).toBeLessThan(text.indexOf("assistant in"));
  const logged = opsQuery("SELECT hit_ids_json, hits_json FROM injection_log WHERE hits_json IS NOT NULL ORDER BY id DESC LIMIT 1")[0];
  expect(JSON.parse(logged.hit_ids_json)[0]).toMatch(/^episode:\d+$/);
  expect(JSON.parse(logged.hits_json)[0].episode.title).toBe("Gerrit SSH port blocked");
});

test("the one-time distiller warning reaches the recall context hook", async () => {
  seed("sa", 4);
  let t = 1_000_000_000_000;
  const deps = fakeDeps([new Error("haiku down")], { now: () => t });
  for (let i = 0; i < 6; i++) { await distillSession(deps, "sa"); t += 7 * 3_600_000; }
  const hooks = new Map<string, (event: any) => any>();
  const ctx: any = {
    session: { hook: async (n: string, cb: any) => { hooks.set(n, cb); return { dispose: async () => {} }; }, get: async () => ({}), context: async () => [] },
    command: { transform: async (cb: any) => { cb({ add() {} }); return { dispose: async () => {} }; } },
    event: eventsContext().ctx.event,
  };
  cleanups.push(await registerRecall(ctx, { prefetchDelayMs: 1e9 }));
  const first: any = { sessionID: "x", system: [] };
  hooks.get("context")!(first);
  expect(first.system.map((p: any) => p.text).join("\n")).toContain("distillation keeps failing");
  const second: any = { sessionID: "x", system: [] };
  hooks.get("context")!(second);
  expect(second.system.map((p: any) => p.text).join("\n")).not.toContain("distillation");
});

// ---- migration ---------------------------------------------------------------------------------

test("a v4 database copy migrates to v5, keeps its data and gets working episode tables", () => {
  const db = openDb();
  upsertMessages(db, { id: "s", title: "Old" }, [{ id: "m", role: "user", ts: 1, text: "keep me" }, { id: "m2", role: "assistant", ts: 2, text: "me too" }]);
  db.run("DROP TRIGGER episodes_ai; DROP TRIGGER episodes_ad; DROP TRIGGER episodes_au");
  db.run("DROP TABLE episodes_fts; DROP TABLE episodes; DROP TABLE distill_state");
  db.query("UPDATE meta SET value='4' WHERE key='schema_version'").run();
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  const copy = join(scratch.dir(), "copy", "memory.db");
  mkdirSync(dirname(copy), { recursive: true });
  copyFileSync(join(scratch.dir(), "memory.db"), copy);

  const migrated = openDb(copy);
  expect(schemaVersion(migrated)).toBe(SCHEMA_VERSION);
  expect((migrated.query("SELECT COUNT(*) n FROM messages").get() as any).n).toBe(2);
  migrated.run("INSERT INTO episodes(session_id, title, summary, keywords, from_seq, to_seq, created_at, fts_text, key) VALUES ('s','T','S','k',1,2,1,'zebra','k1')");
  expect(searchEpisodes(migrated, { terms: ["zebra"] })).toHaveLength(1);
  migrated.run("DELETE FROM episodes");
  expect(searchEpisodes(migrated, { terms: ["zebra"] })).toHaveLength(0);
  expect(pendingSessions(migrated, Date.now() + 10, { maxAgeMs: 1e15 })).toHaveLength(1);
  migrated.close();
  expect(schemaVersion(openDb(copy))).toBe(SCHEMA_VERSION);
});

test("episode scores are aligned to the message index so a small episodes index is not filtered out", () => {
  const msg = (score: number): any => ({ messageId: "m", score });
  const epi = (score: number): any => ({ messageId: "e", score });
  const aligned = alignEpisodeScores([msg(-5), msg(-3)], [epi(-0.00001), epi(-0.000005)]);
  expect(aligned[0].score).toBeCloseTo(-6);
  expect(aligned[1].score / aligned[0].score).toBeCloseTo(0.5);
  const strong = [epi(-9)];
  expect(alignEpisodeScores([msg(-5)], strong)).toBe(strong);
  expect(alignEpisodeScores([], [epi(-1)])[0].score).toBe(-1);
});

test("a periodic sweep retries a session whose backoff passed while no timer was alive", async () => {
  seed("sretry", 4, { ts: Date.now() - 2 * 3_600_000 });
  const db = openDb();
  db.run("INSERT OR REPLACE INTO distill_state(session_id, last_seq, status, attempts, next_try_at, updated_at) VALUES ('sretry', 0, 'retry', 2, ?, ?)", [Date.now() + 120, Date.now()]);
  db.close();
  let calls = 0;
  const handle = await startDistill(eventsContext(), {
    sweep: true, concurrency: 1, sweepIntervalMs: 60,
    generate: async () => { calls++; return reply({}); },
  });
  expect(calls).toBe(0);
  await Bun.sleep(400);
  await handle.idle();
  expect(calls).toBeGreaterThan(0);
  expect(state("sretry")?.status).toBe("ok");
});
