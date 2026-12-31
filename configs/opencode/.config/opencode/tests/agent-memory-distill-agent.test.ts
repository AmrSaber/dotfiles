import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { openDb } from "../plugins/agent-memory/db";
import { distillSession } from "../plugins/agent-memory/distill";
import { describeResult } from "../plugins/agent-memory/distill-command";
import { parseActions, serializeTrace, PROMPT_BUDGET_CHARS } from "../plugins/agent-memory/distill-agent";
import { dueSessions, pendingTurns, takeDistillWarning } from "../plugins/agent-memory/distill-state";
import { registerDistill } from "../plugins/agent-memory/distill-triggers";
import { writeFlag } from "../plugins/agent-memory/flags";
import { registerRecall } from "../plugins/agent-memory/recall";
import { auditEntries, diagLines, root, useCleanups, useScratchDir } from "./agent-memory-helpers";
import {
  actions, append, episode, episodeCount, eventsContext, fact, fakeDeps, finish, logRows, mid, seed, seedTexts, setWatermark, state, today, waitFor,
  type FakeEvents,
} from "./agent-memory-distill-helpers";

const scratch = useScratchDir();
const cleanups = useCleanups();

const GATEWAY = "Tools/gateway.md";
const STALE = "- mcp-gateway-inject writes the servers list into the prompt in an unstable order, so the prompt cache misses. [source: a/b.md, 2026-12-10]";
const OTHER = "- The jumper switch accepts only false, 0 or no. [source: a/b.md, 2026-12-10]";

function putFact(path = GATEWAY, body = `# Gateway injection\n\n${STALE}\n${OTHER}\n`) {
  const file = join(root(), path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `---\ndescription: "understand the gateway injection."\n---\n\n${body}`);
  return file;
}

// Session with a stale claim in its facts and new messages that fix it. Message 1 and 3 are the user's.
function seedFix(sid = "sa") {
  seedTexts(sid, [
    "The servers list from mcp-gateway is sorted by name now since the fix, so the prompt cache stays stable.",
    "Understood, the servers list order is stable and the cache hits.",
    "Also the jumper switch accepts only false, 0 or no, same as before.",
    "ok",
  ]);
}

const read = (path = GATEWAY) => ({ type: "read_fact", path });
const replace = (paragraph: number, text: string, sources = ["msg_sa1"], over: Record<string, unknown> = {}) => ({ type: "replace_fact", path: GATEWAY, paragraph, text, sources, ...over });
const remove = (paragraph: number, sources = ["msg_sa1"], over: Record<string, unknown> = {}) => ({ type: "remove_fact", path: GATEWAY, paragraph, reason: "the servers list order is stable now", sources, ...over });
const audit = auditEntries;

// ---- reply parsing -------------------------------------------------------------------------------

test("action replies tolerate fences, prose, bare keys and a lone action, and reject the rest with a reason", () => {
  expect(parseActions('```json\n{"actions":[{"type":"finish","episodes":[]}]}\n```')).toMatchObject({ ok: true, actions: [{ type: "finish" }] });
  expect(parseActions('Sure! {"actions":[{"type":"read_fact","path":"a.md"}]} done')).toMatchObject({ ok: true });
  expect(parseActions('{actions:[{type:"finish"}]}')).toMatchObject({ ok: true });
  expect(parseActions('{"type":"finish","episodes":[]}')).toMatchObject({ ok: true, actions: [{ type: "finish" }] });
  expect(parseActions("nothing")).toMatchObject({ ok: false, error: expect.stringContaining("no JSON") });
  expect(parseActions('{"actions": [')).toMatchObject({ ok: false });
  expect(parseActions('{"actions":[]}')).toMatchObject({ ok: false, error: expect.stringContaining("actions") });
  expect(parseActions('{"episodes":[]}')).toMatchObject({ ok: false });
});

test("the trace drops texts and then steps to stay under 20 KB", () => {
  const long = Array.from({ length: 8 }, (_, s) => ({ s, a: Array.from({ length: 6 }, () => ({ t: "write_fact", p: "x".repeat(300), o: "rejected: " + "y".repeat(80), x: "z".repeat(160), m: ["msg_" + "a".repeat(2000)] })) }));
  const text = serializeTrace(long);
  expect(text.length).toBeLessThanOrEqual(20_000);
  expect(() => JSON.parse(text)).not.toThrow();
  expect(serializeTrace([{ s: 1, a: [{ t: "finish", o: "ok" }] }])).toBe('[{"s":1,"a":[{"t":"finish","o":"ok"}]}]');
});

// ---- the loop: reads, writes, replaces -------------------------------------------------------------

test("the agent searches and reads, then writes and finishes; steps, calls and actions are logged", async () => {
  putFact();
  seed("sa", 4, { first: "Remember: the Gerrit SSH port is 29418, set by the VPN gateway." });
  const deps = fakeDeps([
    actions({ type: "search_facts", terms: ["gateway", "injection"] }, read()),
    actions({ type: "write_fact", path: GATEWAY, mode: "append", kind: "knowledge", text: "The Gerrit SSH port is 29418.", sources: [mid("sa", 1)], heading: "Gateway injection" }, finish([episode("Ports", [mid("sa", 1)])], "one fact")),
  ]);
  const result = await distillSession(deps, "sa");
  expect(result).toMatchObject({ status: "done", episodes: 1, factsWritten: 1, factsReplaced: 0, factsRemoved: 0 });
  expect(deps.calls).toHaveLength(2);
  expect(deps.calls[1]).toContain("# Your steps so far");
  expect(deps.calls[1]).toContain("[2] - mcp-gateway-inject writes the servers list");
  expect(deps.calls[1]).toContain("(heading, not editable)");
  expect(deps.calls[1]).toContain("tools/gateway.md".replace("t", "T"));
  const file = readFileSync(join(root(), GATEWAY), "utf8");
  expect(file).toContain(`The Gerrit SSH port is 29418. [source: ${mid("sa", 1)} in sa, ${today()}]`);
  expect(file.indexOf("29418")).toBeGreaterThan(file.indexOf(OTHER));
  const [row] = logRows();
  expect(row).toMatchObject({ steps: 2, modelCalls: 2, episodes: 1, factsWritten: 1, replaced: 0, removed: 0, error: null });
  expect(row.actions).toEqual({ search_facts: 1, read_fact: 1, write_fact: 1, finish: 1 });
  const trace = row.trace;
  expect(trace.map((step: any) => step.a.map((a: any) => a.t))).toEqual([["search_facts", "read_fact"], ["write_fact", "finish"]]);
  expect(trace[1].a[0]).toMatchObject({ o: "applied", p: GATEWAY, m: [mid("sa", 1)] });
  expect(audit()[0]).toMatchObject({ actor: "distiller", kind: "knowledge", mode: "append", sessionId: "sa" });
});

test("an append whose heading carries the read_fact label lands under the existing heading; other text with 'not editable' stays", async () => {
  const file = putFact();
  seed("sa", 4);
  const under = (n: number, heading: string, text: string) => ({ type: "write_fact", path: GATEWAY, mode: "append", kind: "knowledge", text, sources: [mid("sa", n)], heading });
  const deps = fakeDeps([
    actions(read()),
    actions(
      under(1, "# Gateway injection (heading, not editable)", "Alpha finding about ports."),
      under(2, "Gateway injection (heading, not editable)", "Bravo finding about clones."),
      under(3, "Gateway injection (source line of the paragraphs below, not editable)", "Charlie finding about remotes."),
      under(4, "Why the lock file is not editable", "Delta finding about locks."),
      finish(),
    ),
  ]);
  const result = await distillSession(deps, "sa");
  expect(result).toMatchObject({ status: "done", factsWritten: 4 });
  const text = readFileSync(file, "utf8");
  expect(text).not.toContain("(heading, not editable)");
  expect(text).not.toContain("(source line");
  expect(text.match(/^#+ .*Gateway injection/gm)).toEqual(["# Gateway injection"]);
  expect(text.indexOf("Charlie finding")).toBeLessThan(text.indexOf("## Why the lock file is not editable"));
  expect(text.indexOf("Delta finding")).toBeGreaterThan(text.indexOf("## Why the lock file is not editable"));
});

test("a stale paragraph is replaced after it was read, with the new text sourced and the old text in the audit log", async () => {
  const file = putFact();
  seedFix();
  const deps = fakeDeps([
    actions(read()),
    actions(replace(2, "mcp-gateway-inject writes the servers list into the prompt, sorted by name, so the order is stable and the prompt cache hits.")),
    actions(finish([episode("Gateway fix", ["msg_sa1"])])),
  ]);
  const result = await distillSession(deps, "sa");
  expect(result).toMatchObject({ status: "done", factsReplaced: 1, factsWritten: 0 });
  const text = readFileSync(file, "utf8");
  expect(text).not.toContain("unstable order");
  expect(text).toContain(`- mcp-gateway-inject writes the servers list into the prompt, sorted by name, so the order is stable and the prompt cache hits. [source: msg_sa1 in sa, ${today()}]`);
  expect(text).toContain(OTHER);
  expect(text.startsWith('---\ndescription: "understand the gateway injection."\n---\n\n# Gateway injection\n\n- mcp-gateway-inject')).toBe(true);
  expect(audit()).toHaveLength(1);
  expect(audit()[0]).toMatchObject({ mode: "replace", paragraph: 2, kind: "knowledge" });
  expect(audit()[0].before).toContain("unstable order");
  expect(logRows()[0]).toMatchObject({ replaced: 1, factsWritten: 0, steps: 3 });
  expect(result.changes).toEqual([{ verdict: "replace", path: GATEWAY }]);
});

test("replacing a paragraph that was never read is rejected and the file stays", async () => {
  const file = putFact();
  const before = readFileSync(file, "utf8");
  seedFix();
  const deps = fakeDeps([actions(replace(2, "sorted by name now, servers list order stable")), actions(finish())]);
  const result = await distillSession(deps, "sa");
  expect(result.chunks[0].facts).toEqual([expect.objectContaining({ verdict: "reject", reason: "not_read_in_this_run" })]);
  expect(deps.calls[1]).toContain("rejected: not_read_in_this_run. Call read_fact");
  expect(readFileSync(file, "utf8")).toBe(before);
  expect(audit()).toEqual([]);
});

test("a paragraph that changed between the read and the replace is stale, and works after a new read", async () => {
  const file = putFact();
  seedFix();
  const text = "mcp-gateway-inject writes the servers list into the prompt, sorted by name, so the cache hits.";
  const deps = fakeDeps([
    actions(read()),
    () => { writeFileSync(file, readFileSync(file, "utf8").replace("unstable order", "unstable order (edited by hand)")); return actions(replace(2, text)); },
    actions(replace(2, text)),
    actions(read()),
    actions(replace(2, text)),
    actions(finish()),
  ]);
  const result = await distillSession(deps, "sa");
  expect(result.chunks[0].facts.map((f) => f.reason ?? f.verdict)).toEqual(["stale_paragraph", "not_read_in_this_run", "replace"]);
  expect(readFileSync(file, "utf8")).toContain("sorted by name");
  expect(readFileSync(file, "utf8")).not.toContain("edited by hand");
});

test("a replacement keeps a bullet a bullet and may not carry headings or several paragraphs", async () => {
  const file = putFact();
  seedFix();
  const deps = fakeDeps([
    actions(read()),
    actions(replace(2, "# New heading\nstuff about the servers list"), replace(2, "servers list one\n\nservers list two"), replace(2, "Servers list order is sorted by name, so the cache hits.")),
    actions(finish()),
  ]);
  const result = await distillSession(deps, "sa");
  expect(result.chunks[0].facts.map((f) => f.reason ?? f.verdict)).toEqual(["text_has_heading", "single_paragraph_only", "replace"]);
  expect(readFileSync(file, "utf8")).toContain("- Servers list order is sorted by name, so the cache hits. [source: msg_sa1");
});

test("a replacement whose cited messages do not talk about the paragraph is rejected", async () => {
  putFact();
  seedTexts("sa", ["Please use tabs, not spaces, in the editor config.", "ok", "thanks", "bye"]);
  const deps = fakeDeps([actions(read()), actions(replace(2, "The prompt cache hits now.", ["msg_sa1"])), actions(finish())]);
  const result = await distillSession(deps, "sa");
  expect(result.chunks[0].facts.map((f) => f.reason)).toEqual(["source_unrelated_to_paragraph"]);
});

// ---- removals ----------------------------------------------------------------------------------------

test("a removal needs a read paragraph, a new supporting message and a reason; it is audited", async () => {
  const file = putFact();
  seedFix();
  const deps = fakeDeps([
    actions(read()),
    actions(remove(2, ["msg_sa1"], { reason: "short" }), remove(2, [], {}), remove(1), remove(2)),
    actions(finish()),
  ]);
  const result = await distillSession(deps, "sa");
  expect(result.chunks[0].facts.map((f) => f.reason ?? f.verdict)).toEqual(["reason_required", "missing_sources", "not_read_in_this_run", "remove"]);
  const text = readFileSync(file, "utf8");
  expect(text).not.toContain("unstable order");
  expect(text).toContain("# Gateway injection\n\n- The jumper switch");
  expect(audit()[0]).toMatchObject({ mode: "remove", paragraph: 2, reason: "the servers list order is stable now", kind: "knowledge" });
  expect(audit()[0].before).toContain("unstable order");
  expect(logRows()[0]).toMatchObject({ removed: 1, replaced: 0 });
});

test("a removal citing a message outside the new range, or an assistant message for a preference, is rejected", async () => {
  putFact();
  seedFix();
  setWatermark("sa", 1);
  mkdirSync(join(root(), "User"), { recursive: true });
  writeFileSync(join(root(), "User/preferences.md"), "---\ndescription: \"work with Amr.\"\n---\n\n# Prefs\n\n- Likes the servers list order sorted by name. [source: a/b.md, 2026-11-01]\n- Likes tabs. [source: a/b.md, 2026-11-01]\n");
  const deps = fakeDeps([
    actions(read(), read("User/preferences.md")),
    actions(remove(2, ["msg_sa1"]), { type: "remove_fact", path: "User/preferences.md", paragraph: 2, reason: "the user now says otherwise", sources: ["msg_sa2"] }),
    actions(finish()),
  ]);
  const result = await distillSession(deps, "sa");
  expect(result.chunks[0].facts.map((f) => f.reason)).toEqual(["source_in_context_only", "source_is_not_a_user_message"]);
});

test("at most 2 removals per run, headings and the last paragraph of a file stay", async () => {
  const body = ["# Facts", "", ...["alpha servers list", "beta servers list", "gamma servers list", "delta servers list"].map((x) => `- ${x} [source: a/b.md, 2026-12-10]`), ""].join("\n");
  putFact("Tools/list.md", body);
  seedFix();
  const rm = (n: number) => ({ type: "remove_fact", path: "Tools/list.md", paragraph: n, reason: "the servers list is stable now", sources: ["msg_sa1"] });
  const deps = fakeDeps([actions(read("Tools/list.md")), actions(rm(2), rm(3), rm(4), rm(1)), actions(finish())]);
  const result = await distillSession(deps, "sa");
  expect(result.chunks[0].facts.map((f) => f.reason ?? f.verdict)).toEqual(["remove", "remove", "remove_cap_reached", "not_read_in_this_run"]);
  expect(readFileSync(join(root(), "Tools/list.md"), "utf8")).toContain("delta servers list");
  expect(result.factsRemoved).toBe(2);

  putFact("Tools/one.md", "# H\n\n- only servers list [source: a/b.md, 2026-12-10]\n");
  const deps2 = fakeDeps([actions(read("Tools/one.md")), actions({ type: "remove_fact", path: "Tools/one.md", paragraph: 2, reason: "the servers list is stable now", sources: ["msg_sa1"] }), actions(finish())]);
  setWatermark("sa", 0);
  const second = await distillSession(deps2, "sa");
  expect(second.chunks[0].facts.map((f) => f.reason)).toEqual(["would_empty_file"]);
  expect(readFileSync(join(root(), "Tools/one.md"), "utf8")).toContain("only servers list");
});

test("a source-only line stays: it is shown but cannot be replaced or removed", async () => {
  putFact("Tools/src.md", "# Notes\n\n[source: a/b.md, 2026-12-10]\n\nThe servers list is stable. [source: a/b.md, 2026-12-10]\n\nThe servers list is sorted. [source: a/b.md, 2026-12-10]\n");
  seedFix();
  const rm = (n: number) => ({ type: "remove_fact", path: "Tools/src.md", paragraph: n, reason: "the servers list is stable now", sources: ["msg_sa1"] });
  const deps = fakeDeps([actions(read("Tools/src.md")), actions(rm(2), rm(4)), actions(finish())]);
  const result = await distillSession(deps, "sa");
  expect(deps.calls[1]).toContain("[2] [source: a/b.md, 2026-12-10] (source line");
  expect(result.chunks[0].facts.map((f) => f.reason ?? f.verdict)).toEqual(["not_read_in_this_run", "remove"]);
  expect(readFileSync(join(root(), "Tools/src.md"), "utf8")).toContain("# Notes\n\n[source: a/b.md, 2026-12-10]\n\nThe servers list is stable.");
});

// ---- guards of writes ---------------------------------------------------------------------------------

test("a write fixes its own rejection from the observation, and finish waits while a change of the same reply was rejected", async () => {
  seed("sa", 4);
  const deps = fakeDeps([
    actions(fact("sa", { sources: ["msg_nope"] }), finish()),
    actions(fact("sa"), finish([episode("Ports")])),
  ]);
  const result = await distillSession(deps, "sa");
  expect(result.chunks[0].facts.map((f) => f.reason ?? f.verdict)).toEqual(["source_message_not_found", "write"]);
  expect(deps.calls).toHaveLength(2);
  expect(deps.calls[1]).toContain("finish ignored: a change in this reply was rejected");
  expect(result).toMatchObject({ episodes: 1, factsWritten: 1, factsRejected: 1 });
});

test("every change must cite messages of the new range, and the dated source block is added from them", async () => {
  seedTexts("sa", ["one about ports", "two", "three", "four", "five", "six", "Decide: use the HTTP remote because SSH is blocked.", "noted"]);
  setWatermark("sa", 5);
  const bad = [
    fact("sa", { sources: [mid("sa", 1)], path: "Tools/a.md" }),
    fact("sa", { sources: [mid("sa", 4)], path: "Tools/b.md" }),
    fact("sa", { sources: [mid("sa", 7)], path: "Tools/c.md" }),
    fact("sa", { sources: [], path: "Tools/d.md" }),
    fact("sa", { sources: "msg_sa7", path: "Tools/e.md" }),
    fact("sa", { kind: "decision", sources: [mid("sa", 8)], path: "Tools/f.md" }),
    fact("sa", { kind: "decision", sources: [mid("sa", 7)], path: "Tools/g.md" }),
  ];
  const result = await distillSession(fakeDeps([actions(...bad.slice(0, 4)), actions(...bad.slice(4)), actions(finish())]), "sa");
  expect(result.chunks[0].facts.map((f) => f.reason ?? f.verdict)).toEqual([
    "source_outside_new_messages", "source_in_context_only", "write", "missing_sources", "missing_sources", "source_is_not_a_user_message", "write",
  ]);
  for (const name of ["a", "b", "d", "e", "f"]) expect(existsSync(join(root(), `Tools/${name}.md`))).toBe(false);
  expect(readFileSync(join(root(), "Tools/c.md"), "utf8")).toContain(`[source: ${mid("sa", 7)} in sa, ${today()}]`);
});

test("the shared guards still hold: contact details, a source block that cites another message, a restated preference, front matter in the text", async () => {
  mkdirSync(join(root(), "User"), { recursive: true });
  writeFileSync(join(root(), "User/preferences.md"), "---\ndescription: \"work with Amr.\"\n---\n\n## Style\n\nKeep answers short and discuss ideas back and forth before writing plans. [source: a/b.md, 2026-11-01]\n");
  seed("sa", 4);
  const id = mid("sa", 1);
  const pref = (text: string) => fact("sa", { kind: "preference", mode: "append", path: "User/preferences.md", heading: "Other", text });
  const attempts = [
    fact("sa", { text: "Mail amr.test@example.com for access." }),
    fact("sa", { text: "Call +44 20 7946 0958 for access." }),
    fact("sa", { text: `Port is 1. [source: ${mid("sa", 3)} in sa, ${today()}]` }),
    fact("sa", { text: "---\ndescription: x\n---\nbody" }),
    fact("sa", { text: "x".repeat(3100) }),
    pref("Prefers short answers and discussing ideas back and forth before writing any plans."),
    pref("Never open a pull request without asking first."),
  ];
  const result = await distillSession(fakeDeps([actions(...attempts.slice(0, 4)), actions(...attempts.slice(4)), actions(finish())]), "sa");
  expect(result.chunks[0].facts.map((f) => f.reason ?? f.verdict)).toEqual([
    "contact_details", "contact_details", "content_block_cites_other_source", "front_matter_not_allowed", "text_too_long", "duplicate_of_existing_preference", "write",
  ]);
  expect(readFileSync(join(root(), "User/preferences.md"), "utf8")).toContain(`Never open a pull request without asking first. [source: ${id} in sa, ${today()}]`);
});

test("a created file needs a description, an existing one cannot be created again, a missing one cannot be appended to", async () => {
  putFact();
  seed("sa", 4);
  const result = await distillSession(fakeDeps([actions(
    fact("sa", { path: "Tools/new.md", description: undefined }), fact("sa", { path: GATEWAY, text: "Something else about the Gerrit port." }),
    fact("sa", { path: "Tools/none.md", mode: "append" }), fact("sa", { path: "../x.md" }), fact("sa", { path: "/etc/x.md" }), fact("sa", { path: "Tools/x.txt" }),
  ), actions(fact("sa", { mode: "weird" })), actions(finish())]), "sa");
  expect(result.chunks[0].facts.map((f) => f.reason)).toEqual([
    "missing_description", "file_exists", "file_missing", expect.stringContaining("Invalid path"), expect.stringContaining("Invalid path"), expect.stringContaining("not a Markdown"), "invalid_mode",
  ]);
});

test("at most 4 fact changes per run and 4 episodes", async () => {
  seed("sa", 4);
  const facts = ["a", "b", "c", "d", "e"].map((name) => fact("sa", { path: `Tools/${name}.md`, text: `Finding ${name}.` }));
  const episodes = Array.from({ length: 6 }, (_, i) => episode(`Episode ${i}`));
  const result = await distillSession(fakeDeps([actions(...facts), actions(finish(episodes))]), "sa");
  expect(result.factsWritten).toBe(4);
  expect(result.chunks[0].facts.at(-1)).toMatchObject({ verdict: "reject", reason: "change_cap_reached" });
  expect(existsSync(join(root(), "Tools/e.md"))).toBe(false);
  expect(result.episodes).toBe(4);
});

test("the read-only actions answer from the facts, the session and other sessions, and never from tool output", async () => {
  putFact();
  seed("other", 4, { first: "Earlier we decided the Forage deploy uses the exporter pipeline." });
  seedTexts("sa", ["one", "two", "three", "four", "five", "six"], { 2: ["bash"] });
  setWatermark("sa", 4);
  const deps = fakeDeps([
    actions({ type: "search_memory", terms: ["forage", "exporter"] }, { type: "read_session", count: 3 }, { type: "read_session", after_seq: 4, count: 5 }, { type: "read_fact", path: "../../etc/passwd" }, { type: "bogus" }),
    actions(finish()),
  ]);
  await distillSession(deps, "sa");
  const second = deps.calls[1];
  expect(second).toContain("Forage deploy uses the exporter");
  expect(second).toContain("#2 [msg_sa2] assistant");
  expect(second).toContain("tools called: bash");
  expect(second).not.toContain("SECRET-TOOL-SUMMARY");
  expect(second).toContain("[msg_sa5] user");
  expect(second).toMatch(/rejected: .*does not exist/);
  expect(second).toContain("rejected: unknown_action: bogus");
  expect(second).not.toContain("question 1 about gerrit");
});

// ---- limits, failures ---------------------------------------------------------------------------------

test("malformed JSON gets one repair retry that shows the error; a second failure aborts the run as retryable", async () => {
  seed("sa", 4);
  const deps = fakeDeps(["Sorry, here you go: {oops}", actions(finish([episode("Fixed")]))]);
  const ok = await distillSession(deps, "sa");
  expect(ok).toMatchObject({ status: "done", episodes: 1 });
  expect(deps.calls).toHaveLength(2);
  expect(deps.calls[1]).toContain("# Your last reply was not usable: invalid JSON");
  expect(logRows()[0]).toMatchObject({ steps: 1, modelCalls: 2 });

  seed("sb", 4);
  const bad = fakeDeps(["no json here"]);
  await distillSession(bad, "sb");
  expect(bad.calls).toHaveLength(2);
  expect(state("sb")).toMatchObject({ lastSeq: 0, status: "retry", attempts: 1 });
  expect(state("sb")!.error).toContain("unparseable distiller reply");
  expect(episodeCount()).toBe(1);
});

test("the step cap ends the run without episodes or watermark, and the retry finishes after earlier writes", async () => {
  seed("sa", 4);
  const deps = fakeDeps([actions(fact("sa")), actions({ type: "search_facts", terms: ["gerrit"] })]);
  const failed = await distillSession(deps, "sa");
  expect(failed).toMatchObject({ status: "failed", reason: expect.stringContaining("did not finish within 8 steps") });
  expect(deps.calls).toHaveLength(8);
  expect(state("sa")).toMatchObject({ lastSeq: 0, status: "retry" });
  expect(episodeCount()).toBe(0);
  expect(readFileSync(join(root(), "Tools/gerrit.md"), "utf8")).toContain("29418");

  const again = await distillSession(fakeDeps([actions(fact("sa"), finish([episode("Done")]))]), "sa", { force: true });
  expect(again).toMatchObject({ status: "done", episodes: 1, factsWritten: 0 });
  expect(again.chunks[0].facts[0]).toMatchObject({ verdict: "noop", reason: "already_recorded" });
  expect(state("sa")!.lastSeq).toBe(4);
  expect(readFileSync(join(root(), "Tools/gerrit.md"), "utf8").split("The Gerrit SSH port is 29418.")).toHaveLength(2);
});

test("a retry on a later day that lists the same sources in another order is already recorded", async () => {
  seed("sa", 4);
  const sources = [mid("sa", 1), mid("sa", 3)];
  const failed = await distillSession(fakeDeps([actions(fact("sa", { sources })), new Error("bedrock down")]), "sa");
  expect(failed.status).toBe("failed");
  const file = join(root(), "Tools/gerrit.md");
  // The first run happened yesterday: its source block carries yesterday's date.
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  writeFileSync(file, readFileSync(file, "utf8").replaceAll(today(), yesterday));

  const again = await distillSession(fakeDeps([actions(fact("sa", { sources: [...sources].reverse() }), finish([episode("Done")]))]), "sa", { force: true });
  expect(again.chunks[0].facts[0]).toMatchObject({ verdict: "noop", reason: "already_recorded" });
  expect(readFileSync(file, "utf8").split("The Gerrit SSH port is 29418.")).toHaveLength(2);
});

test("two different facts in one file citing the same message are both written, and a retry of one is still skipped", async () => {
  putFact();
  seed("sa", 4);
  const add = (text: string) => ({ type: "write_fact", path: GATEWAY, mode: "append", kind: "knowledge", text, sources: [mid("sa", 1)], heading: "Gateway injection" });
  const first = add("The Gerrit SSH port is 29418 and the VPN gateway sets it.");
  const second = add("Cloning over the HTTP remote works when the devbox firewall blocks SSH.");
  // The run fails after both writes, so the forced retry covers the same messages.
  expect((await distillSession(fakeDeps([actions(first, second), new Error("bedrock down")]), "sa")).status).toBe("failed");
  expect(audit().map((entry) => entry.mode)).toEqual(["append", "append"]);

  const again = await distillSession(fakeDeps([actions(first, finish([episode("Done")]))]), "sa", { force: true });
  expect(again.chunks[0].facts[0]).toMatchObject({ verdict: "noop", reason: "already_recorded" });
  const text = readFileSync(join(root(), GATEWAY), "utf8");
  expect(text.split("The Gerrit SSH port is 29418 and the VPN gateway sets it.")).toHaveLength(2);
  expect(text.split("Cloning over the HTTP remote works")).toHaveLength(2);
});

test("a run that exceeds the whole-run timeout is aborted and moves nothing", async () => {
  seed("sa", 4);
  const deps = fakeDeps([""], {
    runTimeoutMs: 80, timeoutMs: 10_000,
    generate: (_prompt, signal) => new Promise<string>((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))),
  });
  const result = await distillSession(deps, "sa");
  expect(result).toMatchObject({ status: "failed", reason: expect.stringContaining("timed out") });
  expect(state("sa")).toMatchObject({ lastSeq: 0, status: "retry" });
});

test("one slow model call times out on its own", async () => {
  seed("sa", 4);
  const deps = fakeDeps([""], { timeoutMs: 40, generate: (_p, signal) => new Promise<string>((_, reject) => signal.addEventListener("abort", () => reject(new Error("call aborted")))) });
  const result = await distillSession(deps, "sa");
  expect(result).toMatchObject({ status: "failed", reason: "call aborted" });
});

test("the prompt stays under its budget by trimming the oldest results first", async () => {
  seed("sa", 4);
  mkdirSync(join(root(), "Big"), { recursive: true });
  for (let i = 0; i < 8; i++) writeFileSync(join(root(), `Big/f${i}.md`), `---\ndescription: "big ${i}."\n---\n\n${Array.from({ length: 40 }, (_, n) => `- statement ${n} of file ${i} ${"word ".repeat(30)}`).join("\n")}\n`);
  const reads = Array.from({ length: 6 }, (_, i) => actions(...[0, 1, 2].map((n) => read(`Big/f${(i + n) % 8}.md`))));
  const deps = fakeDeps([...reads, actions(finish())]);
  await distillSession(deps, "sa");
  const last = deps.calls.at(-1)!;
  expect(last.length).toBeLessThanOrEqual(PROMPT_BUDGET_CHARS + 12_000);
  expect(last).toContain("[results trimmed to keep the prompt small]");
  expect(last.indexOf("## Step 1")).toBeLessThan(last.indexOf("[results trimmed"));
  expect(deps.calls.every((p) => p.includes("Your actions") || !p.includes("## Step"))).toBe(true);
});

test("a dry run reads for real, reports what it would change and writes nothing", async () => {
  const file = putFact();
  const before = readFileSync(file, "utf8");
  seedFix();
  const deps = fakeDeps([
    actions(read()),
    actions(replace(2, "Servers list order is sorted by name, so the cache hits."), fact("sa", { path: "Tools/new.md", text: "New fact about the servers list." }), remove(3, ["msg_sa3"], { reason: "the switch rule no longer holds, per the user" })),
    actions(finish([episode("Dry")])),
  ]);
  const result = await distillSession(deps, "sa", { dryRun: true });
  expect(result.chunks[0].facts.map((f) => [f.verdict, f.reason])).toEqual([["replace", "would replace"], ["write", "would create"], ["remove", "would remove"]]);
  expect(result.chunks[0].episodes).toHaveLength(1);
  expect(readFileSync(file, "utf8")).toBe(before);
  expect(existsSync(join(root(), "Tools/new.md"))).toBe(false);
  expect(episodeCount()).toBe(0);
  expect(audit()).toEqual([]);
  expect(logRows()).toEqual([]);
  expect(state("sa")).toBeUndefined();
});

test("two concurrent callers make one agent run", async () => {
  seed("sa", 4);
  const deps = fakeDeps([actions(finish([episode("Once")]))], { generate: async () => { await Bun.sleep(60); return actions(finish([episode("Once")])); } });
  const [a, b] = await Promise.all([distillSession(deps, "sa"), distillSession(deps, "sa")]);
  expect([a.status, b.status].sort()).toEqual(["busy", "done"]);
  expect(episodeCount()).toBe(1);
  expect(state("sa")).toMatchObject({ lastSeq: 4, dirty: false });
});

// ---- debounce ------------------------------------------------------------------------------------------

async function start(events: FakeEvents, options: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const handle = await registerDistill(events.ctx, {
    sweep: false, idleMs: 60_000, generate: async (prompt: string) => { calls.push(prompt); return actions(finish()); }, ...options,
  } as any);
  cleanups.push(handle.dispose);
  return { handle, calls };
}

test("5 turn ends trigger exactly one run; 4 do not", async () => {
  seed("sa", 4);
  const events = eventsContext();
  const { handle, calls } = await start(events);
  for (let i = 0; i < 4; i++) events.emit("sa");
  await Bun.sleep(80);
  expect(calls).toHaveLength(0);
  events.emit("sa");
  await waitFor(() => calls.length === 1);
  await handle.idle();
  for (let i = 0; i < 3; i++) events.emit("sa");
  await Bun.sleep(60);
  expect(calls).toHaveLength(1);
});

test("the turn limit comes from AGENT_MEMORY_DISTILL_TURNS, the idle limit from AGENT_MEMORY_DISTILL_IDLE_MIN", async () => {
  seed("sa", 2);
  process.env.AGENT_MEMORY_DISTILL_TURNS = "2";
  const events = eventsContext();
  const { calls } = await start(events, { idleMs: undefined });
  events.emit("sa");
  await Bun.sleep(50);
  expect(calls).toHaveLength(0);
  events.emit("sa");
  await waitFor(() => calls.length === 1);
  process.env.AGENT_MEMORY_DISTILL_IDLE_MIN = "0.001";
  seed("sb", 2);
  events.emit("sb", "session.execution.failed");
  await waitFor(() => calls.length === 2, 2000);
});

test("30 minutes of silence trigger one run, a new turn end restarts the wait, and interrupted turns do not count as turns", async () => {
  seed("sa", 4);
  const events = eventsContext();
  const { calls } = await start(events, { idleMs: 120 });
  events.emit("sa");
  await Bun.sleep(80);
  events.emit("sa", "session.execution.interrupted");
  await Bun.sleep(80);
  expect(calls).toHaveLength(0);
  await waitFor(() => calls.length === 1);
  await Bun.sleep(250);
  expect(calls).toHaveLength(1);
});

test("whichever comes first wins: the fifth turn cancels the idle timer, so one run in total", async () => {
  seed("sa", 4);
  const events = eventsContext();
  const { calls } = await start(events, { idleMs: 150 });
  for (let i = 0; i < 5; i++) events.emit("sa");
  await waitFor(() => calls.length === 1);
  await Bun.sleep(300);
  expect(calls).toHaveLength(1);
});

test("the counters start over after a run", async () => {
  seed("sa", 4);
  const events = eventsContext();
  const { handle, calls } = await start(events);
  for (let i = 0; i < 5; i++) events.emit("sa");
  await waitFor(() => calls.length === 1);
  await handle.idle();
  append("sa", 5, 2);
  for (let i = 0; i < 4; i++) events.emit("sa");
  await Bun.sleep(60);
  expect(calls).toHaveLength(1);
  events.emit("sa");
  await waitFor(() => calls.length === 2);
});

test("after a restart the stored user messages count as turns, so one more turn end is enough", async () => {
  seed("sa", 10);
  const events = eventsContext();
  const { calls } = await start(events);
  const db = openDb();
  expect(pendingTurns(db, "sa")).toBe(5);
  db.close();
  events.emit("sa");
  await waitFor(() => calls.length === 1);
});

test("a run cut short by unloading the plugin records no failure, and the messages are distilled later", async () => {
  seed("sa", 4);
  const events = eventsContext();
  let calls = 0;
  const { handle } = await start(events, {
    turns: 2,
    generate: (_prompt: string, signal: AbortSignal) => {
      calls++;
      return new Promise<string>((_, reject) => {
        if (signal.aborted) reject(new Error("aborted"));
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    },
  });
  events.emit("sa");
  events.emit("sa");
  await waitFor(() => calls === 1);
  await handle.dispose();
  await handle.idle();

  expect(logRows().filter((row) => row.error)).toEqual([]);
  // The fake context has no session API, so the capture before the read always fails; that is not the run's failure.
  expect(diagLines().filter((line) => line.startsWith("ERROR") && !line.includes("capture of sa failed"))).toEqual([]);
  expect(state("sa")?.attempts ?? 0).toBe(0);
  expect(state("sa")?.lastSeq ?? 0).toBe(0);
  expect(takeDistillWarning()).toBeUndefined();
  const later = await distillSession(fakeDeps([actions(finish([episode("Later")]))]), "sa");
  expect(later).toMatchObject({ status: "done", episodes: 1 });
  expect(calls).toBe(1);
});

test("a turn limit reached during a run starts exactly one follow-up run", async () => {
  seed("sa", 2);
  const prompts: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const events = eventsContext();
  const { handle } = await start(events, { turns: 2, generate: async (prompt: string) => { prompts.push(prompt); if (prompts.length === 1) await gate; return actions(finish()); } });
  events.emit("sa");
  events.emit("sa");
  await waitFor(() => prompts.length === 1);
  append("sa", 3, 4);
  events.emit("sa");
  events.emit("sa");
  events.emit("sa");
  await Bun.sleep(40);
  release();
  await waitFor(() => prompts.length === 2);
  await handle.idle();
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toContain("later message 3");
});

test("the sweep applies the same rule: five turns, or two messages and a quiet half hour", async () => {
  const hour = 3_600_000;
  seed("busy", 10, { ts: Date.now() - 1000 });
  seed("fresh", 4, { ts: Date.now() - 1000 });
  seed("quiet", 2, { ts: Date.now() - hour });
  seed("single", 1, { ts: Date.now() - hour });
  seed("old", 4, { ts: Date.now() - 40 * 24 * hour });
  const db = openDb();
  const due = dueSessions(db, Date.now(), { idleMs: 30 * 60_000, turns: 5 }).map((d) => d.sessionId).sort();
  expect(due).toEqual(["busy", "quiet"]);
  db.run("INSERT INTO distill_state(session_id, last_seq, status, attempts, next_try_at, updated_at) VALUES ('quiet', 0, 'retry', 1, ?, 0)", [Date.now() + 60_000]);
  expect(dueSessions(db, Date.now(), { idleMs: 30 * 60_000, turns: 5 }).map((d) => d.sessionId)).toEqual(["busy"]);
  db.close();
  const events = eventsContext();
  const { handle, calls } = await start(events, { sweep: true, concurrency: 1 });
  await waitFor(() => calls.length >= 1);
  await handle.idle();
  expect(calls).toHaveLength(1);
  expect(state("busy")!.lastSeq).toBe(10);
  expect(state("fresh")).toBeUndefined();
});

// ---- /memory distill -----------------------------------------------------------------------------------

function recallContext(replies: string[]) {
  const said: string[] = [];
  const commands: any[] = [];
  const calls: string[] = [];
  const hooks = new Map<string, (event: any) => any>();
  const ctx: any = {
    session: {
      hook: async (name: string, cb: any) => { hooks.set(name, cb); return { dispose: async () => {} }; },
      get: async ({ sessionID }: any) => ({ id: sessionID }), context: async () => [],
      synthetic: async ({ text }: any) => { said.push(text); },
      instructions: { entry: { put: async () => {}, remove: async () => {} } },
    },
    command: { transform: async (cb: any) => { cb({ add: (c: any) => commands.push(c) }); return { dispose: async () => {} }; } },
    event: eventsContext().ctx.event,
    model: { list: async () => [] },
    experimental: { generate: { text: async ({ prompt }: any) => {
      if (!prompt.includes("memory distiller")) return { text: '{"skip":true,"fts":[],"keep":[]}' };
      calls.push(prompt);
      return { text: replies.length > 1 ? replies.shift()! : replies[0] };
    } } },
  };
  return { ctx, said, calls, command: async (sessionID: string, text = "distill") => commands.find((c) => c.name === "memory").execute({ sessionID, prompt: { text } }) };
}

test("/memory distill replies at once, runs now without the debounce, and posts what it did", async () => {
  putFact();
  seedFix();
  const { ctx, said, calls, command } = recallContext([
    actions(read()),
    actions(replace(2, "mcp-gateway-inject writes the servers list into the prompt, sorted by name, so the prompt cache hits.")),
    actions(finish([episode("Gateway fix", ["msg_sa1"])])),
  ]);
  cleanups.push(await registerRecall(ctx));
  await command("sa");
  expect(said).toEqual(["Distilling..."]);
  await waitFor(() => said.length === 2);
  expect(said[1]).toBe(`Distilled: 1 episode; replaced in ${GATEWAY}.`);
  expect(calls).toHaveLength(3);
  expect(readFileSync(join(root(), GATEWAY), "utf8")).toContain("sorted by name");
  expect(state("sa")!.lastSeq).toBe(4);
  expect(logRows()).toHaveLength(1);
  expect(describeResult({ status: "done", runs: 1, chunks: [], episodes: 0, factsWritten: 0, factsReplaced: 0, factsRemoved: 0, factsRejected: 1, changes: [] })).toBe("Nothing to record (1 change rejected).");
});

test("/memory distill honours the opt-out and does not run for an opted-out session", async () => {
  seedFix();
  const db = openDb();
  writeFlag(db, "sa", false);
  db.close();
  const { ctx, said, calls, command } = recallContext([actions(finish())]);
  cleanups.push(await registerRecall(ctx));
  await command("sa");
  await Bun.sleep(50);
  expect(said).toEqual(["Distillation is off for this session. Turn it on with `/memory on`."]);
  expect(calls).toHaveLength(0);
  expect(state("sa")).toBeUndefined();
});

test("/memory distill while the session is already being distilled says so and adds no run", async () => {
  seedFix();
  const { ctx, said, calls, command } = recallContext([actions(finish())]);
  cleanups.push(await registerRecall(ctx));
  const { tryLock } = await import("../plugins/agent-memory/lock");
  const release = tryLock(join(scratch.dir(), "locks", "distill-sa.lock"))!;
  await command("sa");
  await waitFor(() => said.length === 2);
  release();
  expect(said[1]).toContain("already running");
  expect(calls).toHaveLength(0);
});

test("/memory distill with fewer than two new messages says there is nothing to do, and /memory on|off|status are unchanged", async () => {
  seed("sa", 1);
  const { ctx, said, command } = recallContext([actions(finish())]);
  cleanups.push(await registerRecall(ctx));
  await command("sa");
  await waitFor(() => said.length === 2);
  expect(said[1]).toBe("Nothing new to distill: fewer than 2 new messages.");
  await command("sa", "off");
  expect(said.at(-1)).toContain("Memory recall is off for this session");
  await command("sa", "status");
  expect(said.at(-1)).toContain("off");
});

// ---- trace command -------------------------------------------------------------------------------------

test("distill-trace prints the last run's steps, actions and outcomes", async () => {
  putFact();
  seedFix();
  await distillSession(fakeDeps([actions(read()), actions(replace(2, "Servers list order is sorted by name, so the cache hits.")), actions(finish())]), "sa");
  const result = Bun.spawnSync(["bun", join(import.meta.dir, "../plugins/agent-memory/cli.ts"), "distill-trace", "--session", "sa", "--db", join(scratch.dir(), "memory.db")], { env: process.env });
  const out = result.stdout.toString();
  expect(out).toContain("3 steps, 3 model calls");
  expect(out).toContain("replaced 1");
  expect(out).toContain(`replace_fact ${GATEWAY} ¶2: applied`);
  expect(out).toContain("finish: ok: 0 episodes");
  const json = JSON.parse(Bun.spawnSync(["bun", join(import.meta.dir, "../plugins/agent-memory/cli.ts"), "distill-trace", "--session", "sa", "--json", "--db", join(scratch.dir(), "memory.db")], { env: process.env }).stdout.toString());
  expect(json[0].data.trace[1].a[0]).toMatchObject({ t: "replace_fact", n: 2 });
});
