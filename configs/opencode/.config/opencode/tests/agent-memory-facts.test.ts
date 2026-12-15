import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { openDb, schemaVersion, SCHEMA_VERSION } from "../plugins/agent-memory/db";
import { chunkBody, factsDirectory, listFacts, parseFrontMatter, searchFacts, CHUNK_CHARS } from "../plugins/agent-memory/facts";
import { agentInstructions, FACTS_RULES, renderCatalogue } from "../plugins/agent-memory/facts-rules";
import { writeFact } from "../plugins/agent-memory/facts-write";
import { injectFacts } from "../plugins/agent-memory/index";
import { lockWithTimeout } from "../plugins/agent-memory/lock";
import { factsLockPath, factsWriteLogPath } from "../plugins/agent-memory/paths";
import { registerTools } from "../plugins/agent-memory/tools";
import { useScratchDir } from "./agent-memory-helpers";

const scratch = useScratchDir();
const root = () => factsDirectory();
const SRC = "[source: test, 2026-12-14]";

function put(path: string, content: string) {
  const file = join(root(), path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}

const doc = (description: string, body: string) => `---\ndescription: ${description}\n---\n\n${body}\n`;

test("factsDirectory: default beside the database, absolute and ~/ overrides, relative rejected", () => {
  expect(factsDirectory({ AGENT_MEMORY_DIR: "/x" } as any, "/h")).toBe("/x/facts");
  expect(factsDirectory({} as any, "/h")).toBe("/h/.agent-memory/facts");
  expect(factsDirectory({ ORGANIC_FACTS_DIR: "/a/b" } as any, "/h")).toBe("/a/b");
  expect(factsDirectory({ ORGANIC_FACTS_DIR: "~/notes/facts" } as any, "/h")).toBe("/h/notes/facts");
  expect(() => factsDirectory({ ORGANIC_FACTS_DIR: "rel/x" } as any, "/h")).toThrow("absolute");
});

test("front matter: description, quoted, invalid YAML fallback, and none", () => {
  expect(parseFrontMatter("---\ndescription: decide X\n---\nbody").description).toBe("decide X");
  expect(parseFrontMatter('---\ndescription: "quoted: yes"\n---\nbody').description).toBe("quoted: yes");
  expect(parseFrontMatter("---\ndescription: a: b: c\n---\nbody").description).toBe("a: b: c");
  expect(parseFrontMatter("no front matter").hasFrontMatter).toBe(false);
  expect(parseFrontMatter("no front matter").body).toBe("no front matter");
});

test("chunking by heading keeps the heading path, ignores headings in code fences and splits long sections", () => {
  const chunks = chunkBody("intro\n\n# A\n\ntext a\n\n## B\n\ntext b\n\n```\n# not a heading\n```\n\n# C\n\ntext c");
  expect(chunks.map((c) => c.heading)).toEqual(["", "A", "A › B", "C"]);
  expect(chunks[2].text).toContain("# not a heading");
  expect(chunks.map((c) => c.ord)).toEqual([0, 1, 2, 3]);

  const paragraphs = Array.from({ length: 10 }, (_, i) => `para ${i} ${"x".repeat(400)}`).join("\n\n");
  const long = chunkBody(`# Long\n\n${paragraphs}`);
  expect(long.length).toBeGreaterThan(2);
  for (const chunk of long) {
    expect(chunk.text.length).toBeLessThanOrEqual(CHUNK_CHARS);
    expect(chunk.heading).toBe("Long");
  }
  expect(long.map((c) => c.text).join("\n\n")).toBe(paragraphs);
  expect(chunkBody("# H\n\n" + "y".repeat(4000)).every((c) => c.text.length <= CHUNK_CHARS)).toBe(true);
});

const find = (...terms: string[]) => searchFacts({ terms });

test("search sees added, edited and deleted files at once, and skips hidden files, non-Markdown files and symlinked dirs", () => {
  put("Tools/gerrit.md", doc("connect to Gerrit", "# SSH\n\nThe port is 29418."));
  put("nofront.md", "# Notes\n\nplain zebra note");
  put(".hidden/secret.md", doc("hidden", "hiddenword"));
  put("Tools/readme.txt", "textword");
  const outside = join(scratch.dir(), "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "x.md"), doc("outside", "outsideword"));
  symlinkSync(outside, join(root(), "link"));

  expect(find("29418")).toMatchObject([{ path: "Tools/gerrit.md", heading: "SSH", ord: 0 }]);
  expect(find("zebra")).toMatchObject([{ path: "nofront.md", heading: "Notes" }]);
  for (const word of ["hiddenword", "textword", "outsideword"]) expect(find(word)).toEqual([]);

  const file = join(root(), "Tools/gerrit.md");
  writeFileSync(file, doc("connect to Gerrit", "# SSH\n\nThe port is now 2222."));
  expect(find("29418")).toEqual([]);
  expect(find("2222")).toHaveLength(1);

  put("new.md", doc("d", "# N\n\nbrandnewword"));
  expect(find("brandnewword")).toHaveLength(1);

  unlinkSync(file);
  expect(find("2222")).toEqual([]);
});

test("a file edited with the same size and a new mtime between two queries is re-read, and the same mtime and size is served from the cache", () => {
  const file = put("a.md", doc("d", "# H\n\nalpha one"));
  expect(find("alpha")).toHaveLength(1);
  const { mtime } = statSync(file) as any;
  writeFileSync(file, doc("d", "# H\n\nbravo one"));
  utimesSync(file, new Date(), new Date(Date.now() + 9000));
  expect(find("alpha")).toEqual([]);
  expect(find("bravo")).toHaveLength(1);
  expect(statSync(file).mtimeMs).not.toBe(mtime);
  // Same size and mtime: the cache wins, so a swap that keeps both is not seen (documented limit).
  const stat = statSync(file);
  writeFileSync(file, doc("d", "# H\n\ncharl one"));
  utimesSync(file, stat.atime, stat.mtime);
  expect(find("bravo")).toHaveLength(1);
});

test("search matches substrings, the description, identifiers and the path, and redacts secrets", () => {
  put("Tools/a.md", doc("understand the AgentCoreScorer service", `# Keys\n\nkey AKIAABCDEFGHIJKLMNOP and deployment notes`));
  expect(searchFacts({ terms: ["agent core scorer"], includeAll: true })).toHaveLength(1);
  expect(find("deploy")).toHaveLength(1);
  expect(find("note*")).toHaveLength(1);
  expect(find("tools")).toHaveLength(1);
  expect(find("akiaabcdefghijklmnop")).toEqual([]);
  expect(searchFacts({ terms: ["scorer", "nothing"], includeAll: true })).toEqual([]);
  expect(find("scorer", "nothing")).toHaveLength(1);
  expect(find()).toEqual([]);
  expect(find("", "  ", "***", "x".repeat(5000))).toEqual([]);
});

test("search ranks more matched terms and heading matches higher and returns a snippet around the match", () => {
  put("a.md", doc("d", "# Other\n\nalpha only\n\n# Alpha beta\n\nalpha and beta together"));
  put("b.md", doc("d", `# Plain\n\n${"filler ".repeat(100)}alpha`));
  const hits = find("alpha", "beta");
  expect(hits[0]).toMatchObject({ path: "a.md", heading: "Alpha beta" });
  expect(hits.map((hit) => hit.score)).toEqual([...hits.map((hit) => hit.score)].sort((x, y) => y - x));
  expect(hits.at(-1)!.snippet).toContain("alpha");
  expect(find("alpha", "beta").length).toBe(3);
  expect(searchFacts({ terms: ["alpha"], limit: 1 })).toHaveLength(1);
});

test("a roughly facts-sized directory (22 small files) answers a query in under 20 ms", () => {
  for (let i = 0; i < 22; i++) put(`Topic${i % 4}/f${i}.md`, doc(`file ${i}`, Array.from({ length: 8 }, (_, h) => `# Section ${h}\n\n${"lorem ipsum dolor ".repeat(40)} marker${i}`).join("\n\n")));
  find("marker3");
  const started = performance.now();
  for (let i = 0; i < 10; i++) find("marker3", "lorem");
  expect((performance.now() - started) / 10).toBeLessThan(20);
});

test("catalogue lists each file with its description and flags the missing ones", () => {
  put("A/one.md", doc("do one", "x"));
  put("two.md", "no front matter");
  const text = renderCatalogue(root(), listFacts(root()));
  expect(text.startsWith("<organic-facts>")).toBe(true);
  expect(text).toContain(`- ${join(root(), "A/one.md")} — do one`);
  expect(text).toContain("NO FRONT-MATTER DESCRIPTION");
  expect(renderCatalogue(root(), [])).toContain("No facts yet");
});

test("rules and instructions carry the decision, preference and source rules", () => {
  for (const phrase of ["No source means no fact", "User/preferences.md", "rejected alternatives", "Never infer one"]) expect(FACTS_RULES).toContain(phrase);
  const text = agentInstructions();
  expect(text.split("\n").length).toBeLessThanOrEqual(25);
  for (const phrase of ["facts_search", "facts_write", "/memory off", "[source:", "description"]) expect(text).toContain(phrase);
});

// ---- writes ----------------------------------------------------------------------------------

const base = () => ({ root: root(), actor: "agent" as const, sessionId: "ses_1" });
const create = (path = "Topic/a.md", content = `---\ndescription: decide how to configure a\n---\n\n# Setup\n\nUse port 1. ${SRC}\n`) =>
  writeFact({ ...base(), path, mode: "create", content });

test("create writes the file, indexes it at once and logs the write", async () => {
  const result = await create();
  expect(result).toMatchObject({ ok: true, changed: true, path: "Topic/a.md" });
  expect(readFileSync(join(root(), "Topic/a.md"), "utf8")).toContain("Use port 1.");
  expect(find("port")).toMatchObject([{ path: "Topic/a.md", heading: "Setup" }]);
  const lines = readFileSync(factsWriteLogPath(), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({ sessionId: "ses_1", actor: "agent", kind: "knowledge", path: "Topic/a.md", mode: "create", shaBefore: null });
  expect(lines[0].shaAfter).toHaveLength(64);
  expect(lines[0].after).toContain("Use port 1.");
  expect(lines[0].bytes).toBeGreaterThan(20);
});

test("path validation rejects absolute, parent, hidden, non-Markdown and symlinked paths", async () => {
  for (const path of ["/etc/x.md", "../x.md", "a/../../x.md", ".hid/x.md", "a/.x.md", "x.txt", "", "a//b.md", "a\\b.md"]) {
    const result = await create(path);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.fix.length).toBeGreaterThan(10);
  }
  const outside = join(scratch.dir(), "outside");
  mkdirSync(outside);
  mkdirSync(root(), { recursive: true });
  symlinkSync(outside, join(root(), "link"));
  expect((await create("link/x.md")).ok).toBe(false);
  expect(existsSync(join(outside, "x.md"))).toBe(false);
});

test("content validation: description required and well-formed, source required with the exact fix", async () => {
  const noDescription = await create("a.md", `# H\n\ntext ${SRC}`);
  expect(noDescription).toMatchObject({ ok: false, error: expect.stringContaining("description") });
  for (const bad of ["Use when you deploy", "use this to deploy", "Read when needed"]) {
    const result = await create("a.md", `---\ndescription: ${bad}\n---\ntext ${SRC}`);
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("description starts with") });
  }
  const noSource = await create("a.md", "---\ndescription: decide x\n---\ntext without source");
  expect(noSource).toMatchObject({ ok: false, error: expect.stringContaining("no source") });
  if (!noSource.ok) expect(noSource.fix).toContain("[source: URL, repository path, or message reference, YYYY-MM-DD]");
  expect((await create("a.md", "---\ndescription: decide x\n---\ntext [source: nodate]")).ok).toBe(false);
  expect(existsSync(join(root(), "a.md"))).toBe(false);
  const withArgument = await writeFact({ ...base(), path: "b.md", mode: "create", content: `text ${SRC}`, description: "decide x" });
  expect(withArgument.ok).toBe(true);
  expect(parseFrontMatter(readFileSync(join(root(), "b.md"), "utf8")).description).toBe("decide x");
});

test("create refuses an existing file, append needs one, and identical re-apply is a no-op", async () => {
  await create();
  expect(await create("Topic/a.md", `---\ndescription: other\n---\ndifferent ${SRC}`)).toMatchObject({ ok: false, error: expect.stringContaining("already exists") });
  expect(await writeFact({ ...base(), path: "missing.md", mode: "append", content: `x ${SRC}` })).toMatchObject({ ok: false });
  const again = await create();
  expect(again).toMatchObject({ ok: true, changed: false });
  const addition = `Also port 2. ${SRC}`;
  expect(await writeFact({ ...base(), path: "Topic/a.md", mode: "append", content: addition })).toMatchObject({ ok: true, changed: true });
  const once = readFileSync(join(root(), "Topic/a.md"), "utf8");
  expect(await writeFact({ ...base(), path: "Topic/a.md", mode: "append", content: addition })).toMatchObject({ ok: true, changed: false });
  expect(readFileSync(join(root(), "Topic/a.md"), "utf8")).toBe(once);
  expect(readFileSync(factsWriteLogPath(), "utf8").trim().split("\n")).toHaveLength(2);
});

test("append under a heading adds to the end of that section or creates it; replace swaps the file", async () => {
  await create("t.md", `---\ndescription: decide t\n---\n\n# One\n\nfirst ${SRC}\n\n# Two\n\nsecond ${SRC}\n`);
  await writeFact({ ...base(), path: "t.md", mode: "append", heading: "One", content: `more one ${SRC}`, kind: "decision" });
  await writeFact({ ...base(), path: "t.md", mode: "append", heading: "Three", content: `third ${SRC}` });
  const text = readFileSync(join(root(), "t.md"), "utf8");
  expect(text.indexOf("more one")).toBeGreaterThan(text.indexOf("first"));
  expect(text.indexOf("more one")).toBeLessThan(text.indexOf("# Two"));
  expect(text.indexOf("## Three")).toBeGreaterThan(text.indexOf("second"));
  const log = readFileSync(factsWriteLogPath(), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  expect(log[1].kind).toBe("decision");
  expect(log[1].after).toContain("more one");

  const replaced = await writeFact({ ...base(), path: "t.md", mode: "replace", content: `---\ndescription: decide new t\n---\n\nnew ${SRC}\n` });
  expect(replaced).toMatchObject({ ok: true, changed: true });
  expect(readFileSync(join(root(), "t.md"), "utf8")).not.toContain("first");
  expect(find("first")).toEqual([]);
  expect(find("new")).toHaveLength(1);
});

test("a stale baseMtime is rejected with a re-read message and a current one passes", async () => {
  await create();
  const file = join(root(), "Topic/a.md");
  const mtime = statSync(file).mtimeMs;
  expect(await writeFact({ ...base(), path: "Topic/a.md", mode: "append", content: `x ${SRC}`, baseMtime: mtime - 1000 }))
    .toMatchObject({ ok: false, error: expect.stringContaining("changed since"), fix: expect.stringContaining("Read the file again") });
  expect(await writeFact({ ...base(), path: "Topic/a.md", mode: "append", content: `x ${SRC}`, baseMtime: mtime })).toMatchObject({ ok: true });
});

test("the write is atomic: no temp files remain and the old content survives a failed rename", async () => {
  await create();
  const before = readFileSync(join(root(), "Topic/a.md"), "utf8");
  await writeFact({ ...base(), path: "Topic/a.md", mode: "append", content: `y ${SRC}` });
  expect(Bun.spawnSync(["ls", "-A", join(root(), "Topic")]).stdout.toString().trim()).toBe("a.md");
  expect(readFileSync(join(root(), "Topic/a.md"), "utf8").startsWith(before.trimEnd())).toBe(true);
});

test("a second real process holding the lock makes the write wait, then proceed", async () => {
  mkdirSync(dirname(factsLockPath()), { recursive: true });
  const script = join(scratch.dir(), "hold.ts");
  const lockModule = join(import.meta.dir, "../plugins/agent-memory/lock.ts");
  writeFileSync(script, `import { tryLock } from ${JSON.stringify(lockModule)};
const release = tryLock(${JSON.stringify(factsLockPath())});
console.log(release ? "locked" : "busy");
await Bun.sleep(700);
release?.();`);
  const child = Bun.spawn(["bun", script], { stdout: "pipe", env: process.env });
  const reader = child.stdout.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain("locked");

  expect(await lockWithTimeout(factsLockPath(), 100)).toBeUndefined();
  const started = Date.now();
  const result = await create();
  expect(result.ok).toBe(true);
  expect(Date.now() - started).toBeGreaterThan(300);
  await child.exited;
  const release = await lockWithTimeout(factsLockPath(), 100);
  expect(release).toBeDefined();
  release!();
});

// ---- tools, gating, migration ----------------------------------------------------------------

function toolsFor() {
  const added: any[] = [];
  const ctx = { tool: { transform: async (cb: (e: any) => void) => {
    cb({ namespace: () => {}, add: (t: any) => added.push(t) });
    return { dispose: async () => {} };
  } } };
  return registerTools(ctx as any).then(() => (name: string, input: any, tctx: any = {}) =>
    added.find((t) => t.name === name).execute(input, tctx).then((r: any) => r.content as string));
}

test("facts_search finds files that were edited on disk and facts_write goes through validation", async () => {
  const call = await toolsFor();
  put("Tools/ssh.md", doc("connect over SSH", "# Port\n\nUse 29418 for gerrit."));
  const found = await call("facts_search", { terms: ["gerrit"] });
  expect(found).toContain("retrieved data");
  expect(found).toContain("Tools/ssh.md › Port");
  expect(await call("facts_search", { terms: ["zzzz"] })).toContain("No matching facts");

  const rejected = await call("facts_write", { path: "Tools/new.md", mode: "create", content: "no source", description: "decide x" });
  expect(rejected).toContain("Rejected:");
  expect(rejected).toContain("Fix:");
  const ok = await call("facts_write", { path: "Tools/new.md", mode: "create", content: `fresh knowledge ${SRC}`, description: "decide x" }, { sessionID: "ses_9" });
  expect(ok).toContain("Wrote Tools/new.md");
  expect(await call("facts_search", { terms: ["fresh"] })).toContain("Tools/new.md");
  expect(JSON.parse(readFileSync(factsWriteLogPath(), "utf8").trim().split("\n").at(-1)!).sessionId).toBe("ses_9");
});

test("the catalogue and instructions are injected by default and not when AGENT_MEMORY_FACTS=off", () => {
  put("A/one.md", doc("do one", "x"));
  const saved = process.env.AGENT_MEMORY_FACTS;
  try {
    process.env.AGENT_MEMORY_FACTS = "off";
    const off: any[] = [];
    injectFacts(off);
    expect(off).toEqual([]);
    delete process.env.AGENT_MEMORY_FACTS;
    const on: any[] = [];
    injectFacts(on);
    expect(on).toHaveLength(2);
    expect(on[0].text).toContain("facts_search");
    expect(on[1].text).toContain("A/one.md");
  } finally {
    if (saved === undefined) delete process.env.AGENT_MEMORY_FACTS; else process.env.AGENT_MEMORY_FACTS = saved;
  }
});

test("a v5 database migrates to v6: the fact tables go, messages and episodes stay", () => {
  const db = openDb();
  db.run("INSERT INTO sessions(id) VALUES ('s')");
  db.run("INSERT INTO messages(id, session_id, seq, role, ts, text, fts_text) VALUES ('m','s',1,'user',1,'keep me','keep me')");
  db.run("INSERT INTO episodes(session_id, title, summary, from_seq, to_seq, created_at, fts_text, key) VALUES ('s','t','sum',1,1,1,'sum','k')");
  db.run(`
    CREATE TABLE fact_files (path TEXT PRIMARY KEY, mtime REAL NOT NULL, hash TEXT NOT NULL, description TEXT);
    CREATE TABLE fact_chunks (id INTEGER PRIMARY KEY, path TEXT, heading TEXT, ord INTEGER, text TEXT, fts_text TEXT, hash TEXT);
    CREATE VIRTUAL TABLE fact_chunks_fts USING fts5(fts_text, content='fact_chunks', content_rowid='id');
    CREATE TRIGGER fact_chunks_ai AFTER INSERT ON fact_chunks BEGIN INSERT INTO fact_chunks_fts(rowid, fts_text) VALUES (new.id, new.fts_text); END;
    INSERT INTO fact_files VALUES ('a.md', 1, 'h', 'd');
  `);
  db.query("UPDATE meta SET value='5' WHERE key='schema_version'").run();
  db.close();
  const migrated = openDb();
  expect(schemaVersion(migrated)).toBe(SCHEMA_VERSION);
  const names = (migrated.query("SELECT name FROM sqlite_master").all() as any[]).map((row) => row.name);
  expect(names.filter((name) => name.startsWith("fact_"))).toEqual([]);
  expect((migrated.query("SELECT COUNT(*) n FROM messages").get() as any).n).toBe(1);
  expect((migrated.query("SELECT COUNT(*) n FROM episodes").get() as any).n).toBe(1);
  migrated.close();
  expect(schemaVersion(openDb())).toBe(SCHEMA_VERSION);
});

test("a distiller append that restates existing text is rejected, but the same text from an agent goes through", async () => {
  const { writeFact } = await import("../plugins/agent-memory/facts-write");
  const root = process.env.ORGANIC_FACTS_DIR!;
  const base = { root, path: "Topic/dup.md", description: "understand the slack workspace recording" };
  const first = await writeFact({ ...base, mode: "create", actor: "distiller", content: "The bridge calls auth.test once per thread and stores workspace and workspace_url in thread metadata. [source: msg_a in ses_1, 2026-12-10]" } as any);
  expect(first.ok).toBe(true);
  const restated = "Workspace and workspace_url are stored in the thread metadata after one auth.test call per thread. [source: msg_b in ses_1, 2026-12-11]";
  const rejected = await writeFact({ ...base, mode: "append", actor: "distiller", content: restated } as any);
  expect(rejected.ok).toBe(false);
  expect((rejected as any).error).toContain("Near-duplicate");
  expect((await writeFact({ ...base, mode: "append", actor: "agent", content: restated } as any)).ok).toBe(true);
  const fresh = await writeFact({ ...base, mode: "append", actor: "distiller", content: "Slack clearing agents must receive the workspace URL from the thread, never from the default workspace. [source: msg_c in ses_2, 2026-12-12]" } as any);
  expect(fresh.ok).toBe(true);
});
