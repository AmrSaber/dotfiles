import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDb, SCHEMA_VERSION, upsertMessages } from "../plugins/agent-memory/db";
import { insertLog } from "../plugins/agent-memory/distill-state";
import { distillStatusLines } from "../plugins/agent-memory/distill-state";
import { insertRun, latencyStats, recentRuns, type RunRecord } from "../plugins/agent-memory/injection";
import { appendLog, lastError, logLine, queryLogs } from "../plugins/agent-memory/log";
import { closeOps, insertEntry, openOpsDb, opsHandle, opsSchemaVersion, retentionDays } from "../plugins/agent-memory/ops-db";
import { dbErrorsPath, opsDbPath } from "../plugins/agent-memory/paths";
import { registerTools } from "../plugins/agent-memory/tools";
import { diagLines, useScratchDir } from "./agent-memory-helpers";

const scratch = useScratchDir();
const DAY = 86_400_000;
const CLI = join(import.meta.dir, "../plugins/agent-memory/cli.ts");

const tablesOf = (db: Database) => (db.query("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')").all() as Array<{ name: string }>).map((r) => r.name);
const count = (db: Database, table = "log") => (db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const plan = (db: Database, sql: string, ...params: unknown[]) => (db.query(`EXPLAIN QUERY PLAN ${sql}`).all(...(params as any[])) as any[]).map((r) => r.detail).join(" | ");
const dbErrors = () => (existsSync(dbErrorsPath()) ? readFileSync(dbErrorsPath(), "utf8") : "");

const run = (over: Partial<RunRecord> = {}): RunRecord => ({
  sessionId: "s", messageId: null, trigger: "prompt", startedAt: Date.now(), landedAt: Date.now(), haikuMs: 1, searchMs: 1, totalMs: 2,
  skippedReason: null, query: undefined, hitIds: null, injectedChars: 0, landedBeforeTurnEnd: null, error: null, ...over,
});

const distillInput = (over: object = {}) => ({
  sessionId: "s", fromSeq: 1, toSeq: 2, startedAt: Date.now(), ms: 1, haikuMs: null, episodes: 0, factsWritten: 0, factsRejected: 0, factsByKind: {}, rejections: [], error: null, ...over,
});

test("a fresh install creates the log table, its indexes and its FTS index only in ops.db", () => {
  const db = openDb();
  expect(tablesOf(db)).not.toContain("log");
  expect(tablesOf(db)).not.toContain("injection_log");
  db.close();
  const ops = openOpsDb();
  expect(tablesOf(ops)).toEqual(expect.arrayContaining(["log", "log_fts", "meta"]));
  expect(tablesOf(ops)).not.toContain("injection_log");
  expect(tablesOf(ops)).not.toContain("distill_log");
  const indexes = (ops.query("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='log'").all() as any[]).map((r) => r.name);
  expect(indexes).toEqual(expect.arrayContaining(["log_ts_idx", "log_kind_ts_idx", "log_session_ts_idx"]));
  expect((ops.query("PRAGMA journal_mode").get() as any).journal_mode).toBe("wal");
  expect(opsSchemaVersion(ops)).toBe(3);
  ops.close();
});

test("appendLog inserts a row and deletes rows older than the retention in the same transaction", () => {
  const now = 1_000 * DAY;
  appendLog({ kind: "diag", text: "ancient", ts: now - 200 * DAY }, now - 200 * DAY);
  appendLog({ kind: "diag", text: "recent", ts: now - 100 * DAY }, now - 100 * DAY);
  expect(count(opsHandle()!)).toBe(2);
  appendLog({ kind: "diag", level: "warn", sessionId: "s", ref: "r", durationMs: 7, text: "fresh", data: { a: 1 } }, now);
  const rows = queryLogs(opsHandle()!, {}).reverse();
  expect(rows.map((r) => r.text)).toEqual(["recent", "fresh"]);
  expect(rows[1]).toMatchObject({ ts: now, kind: "diag", level: "warn", sessionId: "s", ref: "r", durationMs: 7, data: { a: 1 } });

  const db = opsHandle()!;
  // The default retention is 180 days, so a row 179 days old stays.
  appendLog({ kind: "diag", text: "edge", ts: now - 179 * DAY }, now);
  expect(count(db)).toBe(3);
});

test("a failed insert leaves the old rows intact and goes to db-errors.log", () => {
  const now = 1_000 * DAY;
  appendLog({ kind: "diag", text: "old", ts: now - 200 * DAY }, now - 200 * DAY);
  expect(() => appendLog({ kind: "diag", level: "bogus" as any, text: "rejected by the level check" }, now)).not.toThrow();
  expect(count(opsHandle()!)).toBe(1);
  expect(dbErrors()).toContain("log write failed");
  expect(dbErrors()).toContain("rejected by the level check");
  expect(() => appendLog({ kind: "diag", text: "cyclic", data: (() => { const o: any = {}; o.o = o; return o; })() })).not.toThrow();
  expect(dbErrors()).toContain("lost diag/info: cyclic");
});

test("the retention is 180 days, AGENT_MEMORY_LOG_RETENTION_DAYS overrides it and 0 keeps everything", () => {
  const saved = process.env.AGENT_MEMORY_LOG_RETENTION_DAYS;
  try {
    delete process.env.AGENT_MEMORY_LOG_RETENTION_DAYS;
    expect(retentionDays()).toBe(180);
    process.env.AGENT_MEMORY_LOG_RETENTION_DAYS = "30";
    expect(retentionDays()).toBe(30);
    const now = 1_000 * DAY;
    appendLog({ kind: "diag", text: "forty days old", ts: now - 40 * DAY }, now - 40 * DAY);
    appendLog({ kind: "diag", text: "now" }, now);
    expect(queryLogs(opsHandle()!).map((r) => r.text)).toEqual(["now"]);
    process.env.AGENT_MEMORY_LOG_RETENTION_DAYS = "0";
    expect(retentionDays()).toBe(0);
    appendLog({ kind: "diag", text: "ancient", ts: 1 }, now + 400 * DAY);
    expect(count(opsHandle()!)).toBe(2);
    process.env.AGENT_MEMORY_LOG_RETENTION_DAYS = "nonsense";
    expect(retentionDays()).toBe(180);
  } finally {
    if (saved === undefined) delete process.env.AGENT_MEMORY_LOG_RETENTION_DAYS; else process.env.AGENT_MEMORY_LOG_RETENTION_DAYS = saved;
  }
});

test("FTS finds the text, and stays consistent when rotation deletes rows", () => {
  const now = 1_000 * DAY;
  appendLog({ kind: "diag", text: "capture of ses_old failed: gerrit timeout", ts: now - 170 * DAY }, now - 170 * DAY);
  appendLog({ kind: "diag", text: "capture of ses_new failed: gerrit timeout", ts: now - DAY }, now - DAY);
  const db = opsHandle()!;
  expect(queryLogs(db, { search: "gerrit timeout" })).toHaveLength(2);
  appendLog({ kind: "diag", text: "unrelated", ts: now + 20 * DAY }, now + 20 * DAY);
  expect(queryLogs(db, { search: "gerrit" }).map((r) => r.text)).toEqual(["capture of ses_new failed: gerrit timeout"]);
  expect(queryLogs(db, { search: "ses_old" })).toEqual([]);
  expect(queryLogs(db, { search: '"quoted" AND OR' })).toEqual([]);
  expect(() => db.run("INSERT INTO log_fts(log_fts) VALUES('integrity-check')")).not.toThrow();
});

test("the common queries use the indexes", () => {
  const db = openOpsDb();
  expect(plan(db, "SELECT * FROM log WHERE kind = 'recall' ORDER BY ts DESC, id DESC LIMIT 20")).toContain("log_kind_ts_idx");
  expect(plan(db, "SELECT * FROM log WHERE kind = 'recall' ORDER BY ts DESC, id DESC LIMIT 20")).not.toContain("TEMP B-TREE");
  expect(plan(db, "SELECT * FROM log WHERE session_id = ? ORDER BY ts DESC", "s")).toContain("log_session_ts_idx");
  expect(plan(db, "DELETE FROM log WHERE ts < ?", 1)).toContain("log_ts_idx");
  expect(plan(db, "SELECT kind, COUNT(*) FROM log GROUP BY kind")).toContain("log_kind_ts_idx");
  db.close();
});

test("a recall run, a distill run and a diag line are rows of their kind and read back through the readers", () => {
  insertRun(run({ messageId: "m1", totalMs: 700, hitIds: ["p1"], query: { fts: ["gerrit", "ssh"] } }));
  insertRun(run({ error: "bedrock down", landedAt: null, haikuMs: null, totalMs: 5 }));
  insertLog(distillInput({ factsWritten: 2, error: null, trace: JSON.stringify([{ s: 1, a: [] }]) }));
  logLine("ERROR", "something broke");
  const ops = opsHandle()!;
  expect(queryLogs(ops, { kind: "recall" }).map((r) => [r.level, r.durationMs])).toEqual([["error", 5], ["info", 700]]);
  expect(queryLogs(ops, { kind: "recall", search: "gerrit ssh" })[0].text).toContain("injected 1 item(s): p1");
  expect(queryLogs(ops, { kind: "distill" })[0].data).toMatchObject({ factsWritten: 2, trace: [{ s: 1, a: [] }] });
  expect(queryLogs(ops, { level: "error" }).map((r) => r.kind).sort()).toEqual(["diag", "recall"]);
  expect(queryLogs(ops, { sessionId: "s", kind: "diag" })).toEqual([]);
  expect(queryLogs(ops, { since: Date.now() + DAY })).toEqual([]);
  expect(queryLogs(ops, { limit: 2 })).toHaveLength(2);

  expect(recentRuns(ops, 5).map((r) => [r.messageId, r.totalMs, r.error])).toEqual([[null, 5, "bedrock down"], ["m1", 700, null]]);
  expect(latencyStats(ops)).toMatchObject({ runs: 1, avgMs: 700 });
  expect(diagLines()).toEqual(["ERROR something broke"]);
  expect(lastError()).toContain("something broke");

  const db = openDb();
  expect(distillStatusLines(db, ops).join("\n")).toContain("2 written");
  db.close();
});

test("a log write after ops.db is deleted or corrupted does not throw and the file is recovered", () => {
  logLine("INFO", "first");
  closeOps();
  Bun.spawnSync(["rm", "-f", opsDbPath(), `${opsDbPath()}-wal`, `${opsDbPath()}-shm`]);
  expect(() => logLine("INFO", "second")).not.toThrow();
  expect(queryLogs(opsHandle()!).map((r) => r.text)).toEqual(["second"]);

  closeOps();
  writeFileSync(opsDbPath(), "this is not a database, just some text that is long enough to look like a header".repeat(5));
  Bun.spawnSync(["rm", "-f", `${opsDbPath()}-wal`, `${opsDbPath()}-shm`]);
  expect(() => logLine("INFO", "third")).not.toThrow();
  expect(readdirSync(scratch.dir()).some((name) => name.startsWith("ops.db.corrupt-"))).toBe(true);
  expect(queryLogs(opsHandle()!).map((r) => r.text)).toEqual(["third"]);
  expect(dbErrors()).toContain("ops db is corrupt");
  closeOps();
});

test("an unopenable ops.db sends the lines to db-errors.log instead of throwing", () => {
  mkdirSync(opsDbPath());
  expect(() => logLine("ERROR", "lost line one")).not.toThrow();
  expect(() => insertRun(run())).not.toThrow();
  expect(() => insertLog(distillInput())).not.toThrow();
  expect(dbErrors()).toContain("ops db open failed");
  expect(dbErrors()).toContain("lost diag/error: lost line one");
  expect(dbErrors()).toContain("lost recall/info");
  expect(lastError()).toContain("ops db unavailable");
  expect(recentRuns(undefined, 5)).toEqual([]);
});

test("db-errors.log is trimmed to a size cap", () => {
  mkdirSync(opsDbPath());
  const line = "x".repeat(5000);
  logLine("ERROR", "the first line");
  for (let i = 0; i < 3200; i++) logLine("ERROR", line);
  expect(statSync(dbErrorsPath()).size).toBeLessThan(1_001_000);
  expect(statSync(dbErrorsPath()).size).toBeGreaterThan(190_000);
  expect(dbErrors()).not.toContain("the first line");
  expect(dbErrors().split("\n").at(-2)).toContain("lost diag/error");
});

test("the old tables and files are imported once into the log table and then removed", () => {
  const dir = scratch.dir();
  const path = opsDbPath();
  const old = new Database(path, { create: true });
  old.run("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO meta VALUES ('schema_version', '2')");
  old.run("CREATE TABLE injection_log (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, message_id TEXT, trigger TEXT NOT NULL, started_at INTEGER NOT NULL, landed_at INTEGER, haiku_ms INTEGER, search_ms INTEGER, total_ms INTEGER, skipped_reason TEXT, query_json TEXT, hit_ids_json TEXT, kept_ids_json TEXT, new_ids_json TEXT, hits_json TEXT, injected_chars INTEGER NOT NULL DEFAULT 0, landed_before_turn_end INTEGER, error TEXT)");
  old.run("CREATE TABLE distill_log (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, from_seq INTEGER, to_seq INTEGER, started_at INTEGER NOT NULL, ms INTEGER, haiku_ms INTEGER, episodes_n INTEGER NOT NULL DEFAULT 0, facts_written_n INTEGER NOT NULL DEFAULT 0, facts_rejected_n INTEGER NOT NULL DEFAULT 0, facts_by_kind_json TEXT, rejections_json TEXT, error TEXT)");
  const when = Date.now() - DAY;
  old.run(`INSERT INTO injection_log(session_id, message_id, trigger, started_at, landed_at, haiku_ms, total_ms, query_json, hit_ids_json, landed_before_turn_end) VALUES ('s1', 'm1', 'prompt', ${when}, ${when + 5}, 1, 900, '{"fts":["gerrit","ssh"]}', '["p1","p2"]', 1)`);
  old.run(`INSERT INTO injection_log(session_id, trigger, started_at, error) VALUES ('s1', 'prompt', ${when + 1}, 'bedrock down')`);
  old.run(`INSERT INTO distill_log(session_id, from_seq, to_seq, started_at, ms, episodes_n, facts_written_n) VALUES ('s2', 3, 9, ${when}, 40, 1, 2)`);
  old.close();
  writeFileSync(join(dir, "facts-writes.log"), `${JSON.stringify({ ts: new Date(when).toISOString(), sessionId: "s2", actor: "distiller", kind: "knowledge", path: "a/b.md", mode: "append", before: "", after: "gerrit uses http" })}\nnot json\n`);
  writeFileSync(join(dir, "agent-memory.log"), `[${new Date(when).toISOString()}] ERROR capture of s1 failed: boom\n[${new Date(when).toISOString()}] INFO started\nwrapped continuation line\n`);

  const ops = openOpsDb();
  expect(tablesOf(ops)).not.toContain("injection_log");
  expect(tablesOf(ops)).not.toContain("distill_log");
  expect(existsSync(join(dir, "facts-writes.log"))).toBe(false);
  expect(existsSync(join(dir, "agent-memory.log"))).toBe(false);
  const rows = queryLogs(ops, { limit: 100 }).reverse();
  expect(rows.map((r) => [r.kind, r.level])).toEqual(expect.arrayContaining([["recall", "info"], ["recall", "error"], ["distill", "info"], ["audit", "info"], ["diag", "error"], ["diag", "info"]]));
  expect(rows).toHaveLength(6);
  expect(recentRuns(ops, 5).find((r) => r.messageId === "m1")).toMatchObject({ totalMs: 900, hitIds: ["p1", "p2"], landedBeforeTurnEnd: true, startedAt: when });
  expect(queryLogs(ops, { kind: "distill" })[0]).toMatchObject({ sessionId: "s2", ref: "3-9", durationMs: 40, data: { factsWritten: 2, episodes: 1 } });
  expect(queryLogs(ops, { kind: "audit", search: "gerrit http" })[0]).toMatchObject({ ts: when, ref: "a/b.md", data: { actor: "distiller" } });
  expect(queryLogs(ops, { kind: "diag", level: "error" })[0].text).toBe("capture of s1 failed: boom");
  ops.close();

  openOpsDb().close();
  const again = openOpsDb();
  expect(count(again)).toBe(6);
  again.close();
});

test("a migration that cannot import drops the old tables and still opens", () => {
  const old = new Database(opsDbPath(), { create: true });
  old.run("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO meta VALUES ('schema_version', '1')");
  old.run("CREATE TABLE injection_log (id INTEGER PRIMARY KEY, started_at INTEGER NOT NULL, query_json TEXT)");
  old.run("INSERT INTO injection_log VALUES (1, 5, '{not json')");
  old.close();
  const ops = openOpsDb();
  expect(tablesOf(ops)).not.toContain("injection_log");
  expect(tablesOf(ops)).toContain("log");
  expect(dbErrors()).toContain("importing the old logs failed");
  ops.close();
});

test("memory_status reports the ops db and still works without one", async () => {
  const db = openDb();
  upsertMessages(db, { id: "s1", title: "Chat" }, [{ id: "m1", role: "user", ts: 1, text: "hello there" }]);
  db.close();
  const added: any[] = [];
  await registerTools({ tool: { transform: async (cb: any) => { cb({ namespace: () => {}, add: (t: any) => added.push(t) }); return { dispose: async () => {} }; } } } as any);
  const status = async () => (await added.find((t) => t.name === "memory_status").execute({}, {})).content as string;
  expect(await status()).toContain("ops db: not available");
  insertRun(run());
  expect(await status()).toContain("ops db: 1 recall + 0 distill + 0 audit + 0 diag log rows");
});

function cli(...args: string[]) {
  const result = Bun.spawnSync(["bun", CLI, ...args, "--db", join(scratch.dir(), "memory.db")], { env: process.env });
  return { out: result.stdout.toString(), err: result.stderr.toString(), code: result.exitCode };
}

test("doctor, injections, logs and ops status/prune work against ops.db", () => {
  openDb().close();
  const missing = cli("doctor");
  expect(missing.out).toMatch(/FAIL ops db: .* does not exist/);

  const now = Date.now();
  insertRun(run({ startedAt: now, totalMs: 500 }));
  appendLog({ kind: "diag", level: "error", text: "capture of ses_x failed: boom", sessionId: "ses_x", ts: now - 60_000 });
  closeOps();
  const seeded = openOpsDb();
  insertEntry(seeded, { kind: "diag", text: "very old", ts: now - 400 * DAY });
  insertEntry(seeded, { kind: "distill", text: "old distill", ts: now - 190 * DAY });
  seeded.close();

  const doctor = cli("doctor").out;
  expect(doctor).toMatch(/ok {3}ops db: integrity ok, schema 3 \(expected 3\), 1 recall \+ 1 distill \+ 2 diag log rows/);
  expect(doctor).toContain("capture of ses_x failed: boom");
  expect(doctor).toMatch(/ok {3}db-errors.log: none/);
  expect(cli("injections").out).toContain("latency over 1 landed LLM runs");

  const logs = cli("logs", "--kind", "diag", "--level", "error", "--session", "ses_x", "--since", "2d", "--search", "boom capture", "--limit", "5");
  expect(logs.out).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d diag {4}error ses_x capture of ses_x failed: boom\n$/);
  expect(JSON.parse(cli("logs", "--json", "--kind", "recall").out)).toHaveLength(1);
  expect(cli("logs", "--search", "nothing matches this").out).toBe("\n");

  expect(JSON.parse(cli("ops", "status", "--json").out)).toMatchObject({ schemaVersion: 3, kinds: { recall: { rows: 1 }, diag: { rows: 2 }, distill: { rows: 1 } } });
  expect(cli("ops", "status").out).toContain("recall: 1 rows");
  expect(cli("ops", "prune", "--days", "0").out).toContain("nothing deleted");
  expect(cli("ops", "prune").out).toContain("deleted 2 log rows older than 180 days");
  expect(JSON.parse(cli("ops", "status", "--json").out).kinds.diag.rows).toBe(1);
  expect(cli("ops", "bogus").code).toBe(1);

  writeFileSync(dbErrorsPath(), "[2026-12-01T00:00:00.000Z] ops db open failed: x\n");
  expect(cli("doctor").out).toMatch(/FAIL db-errors.log: .*ops db open failed/);
});

test("facts-log and distill-trace read the audit and distill rows", () => {
  openDb().close();
  appendLog({ kind: "audit", sessionId: "s", ref: "a.md", text: "x", data: { ts: "2026-12-01T00:00:00.000Z", actor: "distiller", kind: "knowledge", mode: "append", path: "a.md", sessionId: "s", before: "", after: "new fact" } });
  insertLog(distillInput({ steps: 2, modelCalls: 3, trace: JSON.stringify([{ s: 1, a: [{ t: "search", o: "ok" }] }]) }));
  closeOps();
  expect(cli("facts-log").out).toContain("distiller knowledge append a.md session=s");
  expect(cli("facts-log").out).toContain("+ new fact");
  const trace = cli("distill-trace", "--session", "s").out;
  expect(trace).toContain("2 steps, 3 model calls");
  expect(trace).toContain("search: ok");
  expect(cli("distill-trace", "--session", "nope").code).toBe(1);
  expect(SCHEMA_VERSION).toBe(8);
});
