import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDb, SCHEMA_VERSION, upsertMessages } from "../plugins/agent-memory/db";
import { insertLog, recentLog } from "../plugins/agent-memory/distill-state";
import { insertRun, type RunRecord } from "../plugins/agent-memory/injection";
import { closeOps, openOpsDb, opsHandle, opsSchemaVersion, pruneOps, retentionDays } from "../plugins/agent-memory/ops-db";
import { logPath, opsDbPath } from "../plugins/agent-memory/paths";
import { registerTools } from "../plugins/agent-memory/tools";
import { useScratchDir } from "./agent-memory-helpers";

const scratch = useScratchDir();
const DAY = 86_400_000;
const CLI = join(import.meta.dir, "../plugins/agent-memory/cli.ts");

const tablesOf = (db: Database) => (db.query("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((r) => r.name);
const count = (db: Database, table: string) => (db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

const run = (over: Partial<RunRecord> = {}): RunRecord => ({
  sessionId: "s", messageId: null, trigger: "prompt", startedAt: Date.now(), landedAt: Date.now(), haikuMs: 1, searchMs: 1, totalMs: 2,
  skippedReason: null, query: undefined, hitIds: null, injectedChars: 0, landedBeforeTurnEnd: null, error: null, ...over,
});

const storedHit = { messageId: "m1", sessionId: "x", ts: 1, role: "user", title: "T", snippet: "S" };

test("a fresh install creates the log tables only in ops.db", () => {
  const db = openDb();
  expect(tablesOf(db)).not.toContain("injection_log");
  expect(tablesOf(db)).not.toContain("distill_log");
  db.close();
  const ops = openOpsDb();
  expect(tablesOf(ops)).toEqual(expect.arrayContaining(["injection_log", "distill_log", "meta"]));
  expect((ops.query("PRAGMA journal_mode").get() as any).journal_mode).toBe("wal");
  expect(ops.query("SELECT value FROM meta WHERE key='schema_version'").get()).toEqual({ value: "2" });
  ops.close();
});

test("log writes after ops.db is deleted or corrupted do not throw and the file is recovered", () => {
  insertRun(run());
  expect(count(opsHandle()!, "injection_log")).toBe(1);
  closeOps();
  Bun.spawnSync(["rm", "-f", opsDbPath(), `${opsDbPath()}-wal`, `${opsDbPath()}-shm`]);
  expect(() => insertRun(run())).not.toThrow();
  expect(count(opsHandle()!, "injection_log")).toBe(1);

  closeOps();
  writeFileSync(opsDbPath(), "this is not a database, just some text that is long enough to look like a header".repeat(5));
  Bun.spawnSync(["rm", "-f", `${opsDbPath()}-wal`, `${opsDbPath()}-shm`]);
  expect(() => insertRun(run())).not.toThrow();
  expect(() => insertLog({ sessionId: "s", fromSeq: 1, toSeq: 2, startedAt: Date.now(), ms: 1, haikuMs: null, episodes: 0, factsWritten: 0, factsRejected: 0, factsByKind: {}, rejections: [], error: null })).not.toThrow();
  expect(readdirSync(scratch.dir()).some((name) => name.startsWith("ops.db.corrupt-"))).toBe(true);
  expect(count(opsHandle()!, "distill_log")).toBe(1);
  closeOps();
});

test("an unopenable ops.db skips the write instead of throwing", () => {
  mkdirSync(opsDbPath());
  expect(() => insertRun(run())).not.toThrow();
  expect(() => insertLog({ sessionId: "s", fromSeq: 1, toSeq: 2, startedAt: 1, ms: 1, haikuMs: null, episodes: 0, factsWritten: 0, factsRejected: 0, factsByKind: {}, rejections: [], error: null })).not.toThrow();
  expect(readFileSync(logPath(), "utf8").match(/ERROR/g)).toHaveLength(1);
  expect(recentLog(undefined, 5)).toEqual([]);
});

test("retention deletes only old rows in both tables and 0 keeps everything", () => {
  const now = Date.now();
  const ops = openOpsDb();
  const old = now - 100 * DAY;
  for (const startedAt of [old, now - 10 * DAY, now]) {
    ops.query("INSERT INTO injection_log(session_id, trigger, started_at) VALUES ('s','prompt',?)").run(startedAt);
    ops.query("INSERT INTO distill_log(session_id, started_at) VALUES ('s',?)").run(startedAt);
  }
  expect(pruneOps(ops, { days: 0, now })).toEqual({ injection: 0, distill: 0, vacuumed: false });
  expect(count(ops, "injection_log")).toBe(3);
  expect(pruneOps(ops, { days: 90, now })).toEqual({ injection: 1, distill: 1, vacuumed: false });
  expect(count(ops, "injection_log")).toBe(2);
  expect(count(ops, "distill_log")).toBe(2);
  expect((ops.query("SELECT MIN(started_at) AS m FROM distill_log").get() as any).m).toBe(now - 10 * DAY);
  ops.close();
});

test("a big delete vacuums the file", () => {
  const ops = openOpsDb();
  const insert = ops.query("INSERT INTO distill_log(session_id, started_at, rejections_json) VALUES ('s', 1, ?)");
  ops.transaction(() => { for (let i = 0; i < 1200; i++) insert.run("x".repeat(500)); })();
  expect(pruneOps(ops, { days: 1 })).toMatchObject({ distill: 1200, vacuumed: true });
  ops.close();
});

test("the retention env var sets the default, with 90 days as the fallback", () => {
  const saved = process.env.AGENT_MEMORY_OPS_RETENTION_DAYS;
  try {
    delete process.env.AGENT_MEMORY_OPS_RETENTION_DAYS;
    expect(retentionDays()).toBe(90);
    process.env.AGENT_MEMORY_OPS_RETENTION_DAYS = "30";
    expect(retentionDays()).toBe(30);
    process.env.AGENT_MEMORY_OPS_RETENTION_DAYS = "0";
    expect(retentionDays()).toBe(0);
    process.env.AGENT_MEMORY_OPS_RETENTION_DAYS = "nonsense";
    expect(retentionDays()).toBe(90);
  } finally {
    if (saved === undefined) delete process.env.AGENT_MEMORY_OPS_RETENTION_DAYS; else process.env.AGENT_MEMORY_OPS_RETENTION_DAYS = saved;
  }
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
  closeOps();
  expect(await status()).toContain("ops db: 1 injection_log + 0 distill_log rows");
});

function cli(...args: string[]) {
  const result = Bun.spawnSync(["bun", CLI, ...args, "--db", join(scratch.dir(), "memory.db")], { env: process.env });
  return { out: result.stdout.toString(), err: result.stderr.toString(), code: result.exitCode };
}

test("doctor, injections and ops status/prune work against ops.db", () => {
  openDb().close();
  const missing = cli("doctor");
  expect(missing.out).toMatch(/FAIL ops db: .* does not exist/);

  const ops = openOpsDb();
  ops.query("INSERT INTO injection_log(session_id, trigger, started_at, total_ms, landed_at, haiku_ms) VALUES ('s','prompt',?,500,1,1)").run(Date.now());
  ops.query("INSERT INTO injection_log(session_id, trigger, started_at) VALUES ('s','prompt',?)").run(Date.now() - 200 * DAY);
  ops.query("INSERT INTO distill_log(session_id, started_at) VALUES ('s',?)").run(Date.now() - 200 * DAY);
  ops.close();

  expect(cli("doctor").out).toMatch(/ok {3}ops db: integrity ok, schema 2 \(expected 2\), 2 injection_log \+ 1 distill_log rows/);
  expect(cli("injections").out).toContain("latency over 1 landed LLM runs");
  const status = cli("ops", "status", "--json");
  expect(JSON.parse(status.out)).toMatchObject({ schemaVersion: 2, tables: { injection_log: { rows: 2 }, distill_log: { rows: 1 } } });
  expect(cli("ops", "prune", "--days", "0").out).toContain("nothing deleted");
  expect(cli("ops", "prune").out).toContain("deleted 1 injection_log and 1 distill_log rows older than 90 days");
  expect(JSON.parse(cli("ops", "status", "--json").out).tables.injection_log.rows).toBe(1);
  expect(cli("ops", "bogus").code).toBe(1);
  expect(existsSync(opsDbPath())).toBe(true);
});

test("a v1 ops.db gains the agent distiller columns and keeps its rows", () => {
  const path = join(scratch.dir(), "ops.db");
  const old = new Database(path, { create: true });
  old.run("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO meta VALUES ('schema_version', '1')");
  old.run("CREATE TABLE injection_log (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, message_id TEXT, trigger TEXT NOT NULL, started_at INTEGER NOT NULL, landed_at INTEGER, haiku_ms INTEGER, search_ms INTEGER, total_ms INTEGER, skipped_reason TEXT, query_json TEXT, hit_ids_json TEXT, kept_ids_json TEXT, new_ids_json TEXT, hits_json TEXT, injected_chars INTEGER NOT NULL DEFAULT 0, landed_before_turn_end INTEGER, error TEXT)");
  old.run("CREATE TABLE distill_log (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, from_seq INTEGER, to_seq INTEGER, started_at INTEGER NOT NULL, ms INTEGER, haiku_ms INTEGER, episodes_n INTEGER NOT NULL DEFAULT 0, facts_written_n INTEGER NOT NULL DEFAULT 0, facts_rejected_n INTEGER NOT NULL DEFAULT 0, facts_by_kind_json TEXT, rejections_json TEXT, error TEXT)");
  old.run("INSERT INTO distill_log(session_id, started_at) VALUES ('s', 5)");
  old.close();
  const ops = openOpsDb(path);
  const columns = (ops.query("PRAGMA table_info(distill_log)").all() as Array<{ name: string }>).map((c) => c.name);
  expect(columns).toEqual(expect.arrayContaining(["steps", "model_calls", "actions_json", "replaced_n", "removed_n", "trace_json"]));
  expect(ops.query("SELECT session_id, replaced_n, steps FROM distill_log").all()).toEqual([{ session_id: "s", replaced_n: 0, steps: null }]);
  expect(opsSchemaVersion(ops)).toBe(2);
  ops.close();
  openOpsDb(path).close();
});
