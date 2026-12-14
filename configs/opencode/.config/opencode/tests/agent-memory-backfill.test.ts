import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { backfillFromOpencode, backfillFromPalace } from "../plugins/agent-memory/backfill";
import { openDb } from "../plugins/agent-memory/db";
import { useScratchDir } from "./agent-memory-helpers";

const scratch = useScratchDir();

function opencodeFixture(): string {
  const path = join(scratch.dir(), "opencode-fixture.db");
  const db = new Database(path, { create: true });
  db.run(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER)`);
  db.run(`CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT)`);
  db.run(`CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER)`);
  db.run(`CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)`);
  db.run(`CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)`);
  db.run("INSERT INTO session_v2 VALUES ('ses_new', NULL, '/work/new', 'New session', 100, 900)");
  const add = (id: string, type: string, seq: number, created: number, data: unknown) =>
    db.query("INSERT INTO session_message VALUES (?,?,?,?,?,?,?)").run(id, "ses_new", type, seq, created, created, JSON.stringify(data));
  add("msg_u1", "user", 1, 100, { text: "question about forage", time: { created: 100 } });
  add("msg_i1", "idle", 2, 150, {});
  add("msg_a1", "assistant", 3, 200, { agent: "chat", content: [
    { type: "reasoning", text: "thinking" },
    { type: "text", text: "answer one" },
    { type: "tool", name: "bash", state: { status: "completed", input: { command: "ls /tmp" }, output: "SECRET-OUTPUT" } },
    { type: "text", text: "answer two" },
  ] });
  add("msg_a2", "assistant", 4, 300, { content: [{ type: "tool", name: "read", state: { status: "completed", input: { filePath: "/a.ts" } } }] });
  add("msg_e1", "assistant", 5, 400, { content: [{ type: "reasoning", text: "only" }] });
  add("msg_s1", "synthetic", 6, 500, { text: "ignored" });

  // Legacy session: one message duplicated in the new tables, one legacy-only message.
  db.run("INSERT INTO session VALUES ('ses_old', NULL, '/work/old', 'Old session', 10, 90)");
  db.run("INSERT INTO session VALUES ('ses_new', NULL, '/work/new-legacy-copy', 'Legacy copy', 10, 90)");
  const legacy = (id: string, sessionId: string, created: number, role: string, parts: unknown[]) => {
    db.query("INSERT INTO message VALUES (?,?,?,?,?)").run(id, sessionId, created, created, JSON.stringify({ role }));
    parts.forEach((part, i) => db.query("INSERT INTO part VALUES (?,?,?,?,?,?)").run(`${id}_p${i}`, id, sessionId, created, created, JSON.stringify(part)));
  };
  legacy("msg_old_u", "ses_old", 20, "user", [{ type: "text", text: "legacy question" }, { type: "text", text: "synthetic bit", synthetic: true }]);
  legacy("msg_old_a", "ses_old", 30, "assistant", [
    { type: "step-start" }, { type: "text", text: "legacy answer" },
    { type: "tool", tool: "grep", state: { status: "completed", input: { pattern: "needle" }, output: "LEGACY-OUTPUT" } },
  ]);
  legacy("msg_u1", "ses_new", 100, "user", [{ type: "text", text: "question about forage" }]);
  db.close();
  return path;
}

function palaceFixture(): string {
  const path = join(scratch.dir(), "chroma-fixture.sqlite3");
  const db = new Database(path, { create: true });
  db.run("CREATE TABLE embeddings (id INTEGER PRIMARY KEY, segment_id TEXT, embedding_id TEXT)");
  db.run("CREATE TABLE embedding_metadata (id INTEGER, key TEXT, string_value TEXT, int_value INTEGER, float_value REAL, bool_value INTEGER, PRIMARY KEY (id, key))");
  let id = 0;
  const drawer = (meta: Record<string, string>) => {
    id++;
    db.query("INSERT INTO embeddings VALUES (?,?,?)").run(id, "seg", `e${id}`);
    for (const [key, value] of Object.entries(meta)) db.query("INSERT INTO embedding_metadata(id,key,string_value) VALUES (?,?,?)").run(id, key, value);
  };
  drawer({ "chroma:document": "USER: question about forage", message_uuid: "msg_u1", session_id: "ses_new", role: "user", timestamp: "1970-01-01T00:00:00.100Z" });
  drawer({ "chroma:document": "ASSISTANT: palace only answer", message_uuid: "msg_p1", session_id: "ses_palace", role: "assistant", timestamp: "2026-08-06T14:42:31.035Z" });
  drawer({ "chroma:document": "USER: palace only question AKIAABCDEFGHIJKLMNOP", message_uuid: "msg_p0", session_id: "ses_palace", role: "user", timestamp: "2026-08-06T14:40:00.000Z" });
  drawer({ "chroma:document": "USER:   ", message_uuid: "msg_empty", session_id: "ses_palace", role: "user", timestamp: "2026-08-06T14:50:00.000Z" });
  drawer({ "chroma:document": "diary entry without a message id", wing: "x" });
  db.close();
  return path;
}

test("OpenCode backfill reads text and tool inputs, never outputs, and merges legacy tables", () => {
  const source = opencodeFixture();
  const db = openDb();
  const stats = backfillFromOpencode(db, source);
  expect(stats.inserted).toBe(5);

  const rows = db.query("SELECT id, session_id, seq, role, text, tools FROM messages ORDER BY session_id, seq").all() as any[];
  expect(rows.map((r) => [r.id, r.role])).toEqual([
    ["msg_u1", "user"], ["msg_a1", "assistant"], ["msg_a2", "assistant"],
    ["msg_old_u", "user"], ["msg_old_a", "assistant"],
  ]);
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
  expect(byId.msg_a1.text).toBe("answer one\nanswer two");
  expect(JSON.parse(byId.msg_a1.tools)).toEqual([{ name: "bash", summary: "ls /tmp" }]);
  expect(JSON.parse(byId.msg_a2.tools)).toEqual([{ name: "read", summary: "/a.ts" }]);
  expect(byId.msg_old_u.text).toBe("legacy question");
  expect(JSON.parse(byId.msg_old_a.tools)).toEqual([{ name: "grep", summary: "needle" }]);
  expect(JSON.stringify(rows)).not.toMatch(/SECRET-OUTPUT|LEGACY-OUTPUT/);
  expect(db.query("SELECT title, directory FROM sessions WHERE id='ses_new'").get()).toEqual({ title: "New session", directory: "/work/new" });
  db.close();
});

test("OpenCode backfill is idempotent and opens the source read-only", () => {
  const source = opencodeFixture();
  const db = openDb();
  backfillFromOpencode(db, source);
  const again = backfillFromOpencode(db, source);
  expect(again.inserted).toBe(0);
  expect((db.query("SELECT COUNT(*) AS n FROM messages").get() as any).n).toBe(5);
  const probe = new Database(source, { readonly: true });
  expect((probe.query("SELECT COUNT(*) AS n FROM session_message").get() as any).n).toBe(6);
  probe.close();
  db.close();
});

test("palace backfill inserts only unknown messages, strips the role prefix and redacts", () => {
  const db = openDb();
  backfillFromOpencode(db, opencodeFixture());
  const before = (db.query("SELECT COUNT(*) AS n FROM messages").get() as any).n;
  const stats = backfillFromPalace(db, palaceFixture());
  expect(stats).toMatchObject({ inserted: 2, skippedExisting: 1, skippedEmpty: 1 });
  expect((db.query("SELECT COUNT(*) AS n FROM messages").get() as any).n).toBe(before + 2);
  const rows = db.query("SELECT id, seq, role, text FROM messages WHERE session_id='ses_palace' ORDER BY seq").all() as any[];
  expect(rows).toEqual([
    { id: "msg_p0", seq: 1, role: "user", text: "palace only question [REDACTED]" },
    { id: "msg_p1", seq: 2, role: "assistant", text: "palace only answer" },
  ]);
  // The overlapping message keeps its OpenCode-derived data.
  expect((db.query("SELECT text FROM messages WHERE id='msg_u1'").get() as any).text).toBe("question about forage");
  expect(db.query("SELECT created_at FROM sessions WHERE id='ses_palace'").get()).toEqual({ created_at: Date.parse("2026-08-06T14:40:00.000Z") });
  db.close();
});

test("palace backfill is idempotent and works into an empty database", () => {
  const db = openDb();
  const source = palaceFixture();
  expect(backfillFromPalace(db, source).inserted).toBe(3);
  expect(backfillFromPalace(db, source).inserted).toBe(0);
  db.close();
});
