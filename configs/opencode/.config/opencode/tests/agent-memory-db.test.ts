import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getMeta, openDb, reindex, SCHEMA_VERSION, upsertMessages } from "../plugins/agent-memory/db";
import { schemaVersion } from "../plugins/agent-memory/sqlite";
import { expandIdentifiers, redact, summarizeInput } from "../plugins/agent-memory/text";
import { diagLines, useScratchDir } from "./agent-memory-helpers";

const scratch = useScratchDir();

test("opening creates the current schema with the required pragmas and is repeatable", () => {
  const db = openDb();
  expect(schemaVersion(db)).toBe(SCHEMA_VERSION);
  expect((db.query("PRAGMA journal_mode").get() as any).journal_mode).toBe("wal");
  expect((db.query("PRAGMA synchronous").get() as any).synchronous).toBe(1);
  expect((db.query("PRAGMA busy_timeout").get() as any).timeout).toBe(5000);
  expect((db.query("PRAGMA foreign_keys").get() as any).foreign_keys).toBe(1);
  const names = (db.query("SELECT name FROM sqlite_master").all() as any[]).map((r) => r.name);
  for (const name of ["meta", "sessions", "messages", "messages_fts", "messages_ai", "messages_au", "messages_ad"]) expect(names).toContain(name);
  db.close();
  const again = openDb();
  expect(getMeta(again, "schema_version")).toBe(String(SCHEMA_VERSION));
  again.close();
});

test("upsert is idempotent and keeps seq stable while text can grow", () => {
  const db = openDb();
  const session = { id: "ses_1", title: "One", directory: "/work" };
  const first = upsertMessages(db, session, [
    { id: "m1", role: "user", ts: 1, text: "hello" },
    { id: "m2", role: "assistant", ts: 2, text: "partial" },
  ]);
  expect(first).toEqual({ inserted: 2, updated: 0 });
  expect(upsertMessages(db, session, [{ id: "m1", role: "user", ts: 1, text: "hello" }])).toEqual({ inserted: 0, updated: 0 });

  const grown = upsertMessages(db, { id: "ses_1" }, [
    { id: "m0", role: "user", ts: 0, text: "earlier but new" },
    { id: "m2", role: "assistant", ts: 2, text: "partial and complete" },
  ]);
  expect(grown).toEqual({ inserted: 1, updated: 1 });
  const rows = db.query("SELECT id, seq, text FROM messages ORDER BY id").all() as any[];
  expect(rows).toEqual([
    { id: "m0", seq: 3, text: "earlier but new" },
    { id: "m1", seq: 1, text: "hello" },
    { id: "m2", seq: 2, text: "partial and complete" },
  ]);
  expect((db.query("SELECT title FROM sessions WHERE id='ses_1'").get() as any).title).toBe("One");
  db.close();
});

test("the FTS index follows inserts, updates and deletes", () => {
  const db = openDb();
  upsertMessages(db, { id: "s" }, [{ id: "m1", role: "user", ts: 1, text: "needle" }]);
  const hits = (term: string) => (db.query("SELECT COUNT(*) AS n FROM messages_fts WHERE messages_fts MATCH ?").get(term) as any).n;
  expect(hits("needle")).toBe(1);
  upsertMessages(db, { id: "s" }, [{ id: "m1", role: "user", ts: 1, text: "haystack" }]);
  expect(hits("needle")).toBe(0);
  expect(hits("haystack")).toBe(1);
  db.run("DELETE FROM sessions WHERE id='s'");
  expect(hits("haystack")).toBe(0);
  db.close();
});

test("tool summaries come from the input only, are short, and are redacted", () => {
  const db = openDb();
  upsertMessages(db, { id: "s" }, [{
    id: "m1", role: "assistant", ts: 1, text: "",
    tools: [{ name: "bash", summary: "export AWS_KEY=AKIAABCDEFGHIJKLMNOP" }],
  }]);
  const row = db.query("SELECT tools FROM messages").get() as any;
  expect(JSON.parse(row.tools)).toEqual([{ name: "bash", summary: "export AWS_KEY=[REDACTED]" }]);
  db.close();

  expect(summarizeInput({ command: "ls -la", output: "SECRET" })).toBe("ls -la");
  expect(summarizeInput({ filePath: "/a/b.ts", content: "x" })).toBe("/a/b.ts");
  expect(summarizeInput({ other: 3, thing: "first string" })).toBe("first string");
  expect(summarizeInput({ command: "x".repeat(500) }).length).toBeLessThanOrEqual(120);
  expect(summarizeInput(undefined)).toBe("");
});

test("redaction removes the secret shapes and leaves ordinary text", () => {
  const key = ["AK", "IAIOSFODNN7EXAMPLE"].join("");
  const secretKey = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
  const cases: Array<[string, string]> = [
    [`key ${key} here`, key],
    [`ASIAABCDEFGHIJKLMNOP`, "ASIAABCDEFGHIJKLMNOP"],
    [`aws_secret_access_key = ${secretKey}`, secretKey],
    ["-----BEGIN RSA PRIVATE KEY-----\nMIIEabc\ndef\n-----END RSA PRIVATE KEY-----", "MIIEabc"],
    ["Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123", "abcdefghijklmnopqrstuvwxyz0123"],
    ["jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U", "dozjgNryP4J3"],
    ["token ghp_" + "a".repeat(36), "a".repeat(36)],
    ["slack xoxb-1234567890-abcdefghij", "abcdefghij"],
    ["key sk-" + "b".repeat(32), "b".repeat(32)],
    ['password="hunter22secret"', "hunter22secret"],
    ["db password: s3cr3tvalue", "s3cr3tvalue"],
  ];
  for (const [input, secret] of cases) {
    const out = redact(input);
    expect(out).not.toContain(secret);
    expect(out).toContain("[REDACTED]");
  }
  expect(redact("-----BEGIN PRIVATE KEY-----\nMIIEtruncatedbody\nabcdefghijkl\nand then normal words follow.")).toBe("[REDACTED]\nand then normal words follow.");
  const plain = "The password policy and a skill named sk are fine. Bearer is a word.";
  expect(redact(plain)).toBe(plain);
});

test("redaction applies before text is stored and indexed", () => {
  const db = openDb();
  upsertMessages(db, { id: "s" }, [{ id: "m1", role: "user", ts: 1, text: "use AKIAABCDEFGHIJKLMNOP now" }]);
  const row = db.query("SELECT text, fts_text FROM messages").get() as any;
  expect(row.text).not.toContain("AKIA");
  expect(row.fts_text).not.toContain("AKIA");
  expect((db.query("SELECT COUNT(*) AS n FROM messages_fts WHERE messages_fts MATCH 'akiaabcdefghijklmnop'").get() as any).n).toBe(0);
  db.close();
});

test("identifier expansion adds split words after the original identifier", () => {
  expect(expandIdentifiers("AgentCoreScorer")).toBe("AgentCoreScorer agent core scorer");
  expect(expandIdentifiers("kg_add")).toBe("kg_add kg add");
  expect(expandIdentifiers("HTTPServer runs")).toBe("HTTPServer http server runs");
  expect(expandIdentifiers("plain words only")).toBe("plain words only");
  expect(expandIdentifiers("call getUserById now")).toBe("call getUserById get user by id now");
});

test("reindex rebuilds fts_text and the FTS index", () => {
  const db = openDb();
  upsertMessages(db, { id: "s" }, [{ id: "m1", role: "user", ts: 1, text: "ScoreBoard" }]);
  db.run("UPDATE messages SET fts_text = 'stale'");
  reindex(db);
  expect((db.query("SELECT fts_text FROM messages").get() as any).fts_text).toBe("ScoreBoard score board");
  expect((db.query("SELECT COUNT(*) AS n FROM messages_fts WHERE messages_fts MATCH 'board'").get() as any).n).toBe(1);
  db.close();
});

const mode = (db: Database) => (db.query("PRAGMA journal_mode").get() as any).journal_mode;
const rollbackDatabase = (path: string) => {
  const db = new Database(path, { create: true });
  db.run("PRAGMA journal_mode = TRUNCATE");
  db.run("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO meta VALUES ('keep', 'me')");
  return db;
};
const header = (path: string) => new Uint8Array(readFileSync(path).subarray(18, 20));

test("a database in rollback mode converts to WAL on open and keeps its data", () => {
  const path = join(scratch.dir(), "memory.db");
  rollbackDatabase(path).close();
  expect(header(path)).toEqual(new Uint8Array([1, 1]));
  const db = openDb(path);
  expect(mode(db)).toBe("wal");
  expect(getMeta(db, "keep")).toBe("me");
  db.close();
  expect(header(path)).toEqual(new Uint8Array([2, 2]));
});

test("a connection that holds a rollback database keeps openDb from converting, without failing it, and a later open converts", () => {
  const path = join(scratch.dir(), "memory.db");
  openDb(path).close();
  const other = new Database(path);
  other.run("PRAGMA journal_mode = TRUNCATE");
  other.run("INSERT INTO meta VALUES ('keep', 'me')");
  other.run("BEGIN");
  other.query("SELECT * FROM meta").all();
  const started = Date.now();
  const db = openDb(path);
  expect(Date.now() - started).toBeLessThan(2000);
  expect(mode(db)).toBe("delete");
  expect((db.query("PRAGMA synchronous").get() as any).synchronous).toBe(2);
  expect(getMeta(db, "keep")).toBe("me");
  expect(diagLines().filter((line) => line.includes("stays in its old journal mode"))).toHaveLength(1);
  db.close();
  openDb(path).close();
  expect(diagLines().filter((line) => line.includes("stays in its old journal mode"))).toHaveLength(1);
  other.close();
  const converted = openDb(path);
  expect(mode(converted)).toBe("wal");
  converted.close();
});

test("a reader is not blocked by an open write transaction, but a second writer waits", () => {
  const first = openDb();
  const second = openDb(undefined, { busyTimeoutMs: 100 });
  first.run("BEGIN IMMEDIATE");
  expect(second.query("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({ n: 0 });
  expect(() => second.run("BEGIN IMMEDIATE")).toThrow(/locked/);
  first.run("COMMIT");
  second.run("BEGIN IMMEDIATE");
  second.run("COMMIT");
  first.close();
  second.close();
});
