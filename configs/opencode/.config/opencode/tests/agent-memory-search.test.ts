import { beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb, SCHEMA_VERSION, upsertMessages } from "../plugins/agent-memory/db";
import { context, getMessage, listSessions, parseTime, search, status } from "../plugins/agent-memory/search";
import { useScratchDir } from "./agent-memory-helpers";

useScratchDir();
let db: Database;

beforeEach(() => {
  db = openDb();
  upsertMessages(db, { id: "s1", title: "Gerrit setup", directory: "/work/ring" }, [
    { id: "a1", role: "user", ts: 1000, text: "How do I connect to gerrit over ssh?" },
    { id: "a2", role: "assistant", ts: 2000, text: "Use port 29418 for gerrit ssh access. The AgentCoreScorer is unrelated." },
    { id: "a3", role: "assistant", ts: 3000, text: "gerrit gerrit gerrit again about ssh", tools: [{ name: "bash", summary: "ssh -p 29418 gerrit" }] },
    { id: "a4", role: "user", ts: 4000, text: "thanks for the gerrit ssh help" },
    { id: "a5", role: "assistant", ts: 5000, text: "gerrit ssh last note" },
  ]);
  upsertMessages(db, { id: "s2", title: "Other", directory: "/work/other" }, [
    { id: "b1", role: "user", ts: 9000, text: "restart the opencode service with systemctl" },
    { id: "b2", role: "assistant", ts: 9500, text: "the kg_add tool failed with 'quoted' \"text\"" },
  ]);
});

test("terms are OR by default and AND with includeAll", () => {
  const ids = (hits: any[]) => hits.map((h) => h.messageId).sort();
  expect(ids(search(db, { terms: ["opencode", "port"], perSessionCap: 0 }))).toEqual(["a2", "b1"]);
  expect(ids(search(db, { terms: ["opencode", "port"], includeAll: true }))).toEqual([]);
  expect(ids(search(db, { terms: ["gerrit", "29418"], includeAll: true, perSessionCap: 0 }))).toEqual(["a2"]);
});

test("a free-text query is split on spaces and keeps quoted phrases together", () => {
  expect(search(db, { query: "systemctl banana" }).map((h) => h.messageId)).toEqual(["b1"]);
  expect(search(db, { query: '"opencode service"' }).map((h) => h.messageId)).toEqual(["b1"]);
  expect(search(db, { query: '"service opencode"' })).toEqual([]);
});

test("FTS syntax in input is treated as literal text and garbage input never throws", () => {
  for (const query of ['"', "'", "AND OR NOT", "(", ")", "*", "a:b", "NEAR(", "col:", "^", "--", "\\", "", "   "]) {
    expect(() => search(db, { query })).not.toThrow();
  }
  expect(search(db, { terms: ['quoted" OR "x'] })).toEqual([]);
  expect(search(db, { terms: ["quoted"] }).map((h) => h.messageId)).toEqual(["b2"]);
  expect(search(db, { terms: [] })).toEqual([]);
});

test("a trailing * is a prefix match", () => {
  expect(search(db, { terms: ["system*"] }).map((h) => h.messageId)).toEqual(["b1"]);
  expect(search(db, { terms: ["systemc"] })).toEqual([]);
});

test("stemming and identifier parts match", () => {
  expect(search(db, { terms: ["connecting"] }).map((h) => h.messageId)).toEqual(["a1"]);
  expect(search(db, { terms: ["agent core scorer"] }).map((h) => h.messageId)).toEqual(["a2"]);
  expect(search(db, { terms: ["AgentCoreScorer"] }).map((h) => h.messageId)).toEqual(["a2"]);
  expect(search(db, { terms: ["kg add"] }).map((h) => h.messageId)).toEqual(["b2"]);
  expect(search(db, { terms: ["kg_add"] }).map((h) => h.messageId)).toEqual(["b2"]);
});

test("hits per session are capped, default 3, and the cap can change", () => {
  expect(search(db, { terms: ["gerrit"] }).filter((h) => h.sessionId === "s1")).toHaveLength(3);
  expect(search(db, { terms: ["gerrit"], perSessionCap: 1 })).toHaveLength(1);
  expect(search(db, { terms: ["gerrit"], perSessionCap: 0 })).toHaveLength(5);
});

test("filters: exclude session, sessions, roles, dates, directory, limit and offset", () => {
  expect(search(db, { terms: ["gerrit", "opencode"], excludeSession: "s1" }).map((h) => h.sessionId)).toEqual(["s2"]);
  expect(search(db, { terms: ["gerrit", "opencode"], sessionIds: ["s1"], perSessionCap: 0 }).every((h) => h.sessionId === "s1")).toBe(true);
  expect(search(db, { terms: ["gerrit"], roles: ["user"], perSessionCap: 0 }).map((h) => h.messageId).sort()).toEqual(["a1", "a4"]);
  expect(search(db, { terms: ["gerrit"], since: 3000, before: 5000, perSessionCap: 0 }).map((h) => h.messageId).sort()).toEqual(["a3", "a4"]);
  expect(search(db, { terms: ["gerrit", "opencode"], directory: "/work/ot" }).map((h) => h.sessionId)).toEqual(["s2"]);
  expect(search(db, { terms: ["gerrit"], perSessionCap: 0, limit: 2 })).toHaveLength(2);
  const all = search(db, { terms: ["gerrit"], perSessionCap: 0 }).map((h) => h.messageId);
  expect(search(db, { terms: ["gerrit"], perSessionCap: 0, limit: 2, offset: 2 }).map((h) => h.messageId)).toEqual(all.slice(2, 4));
});

test("hits are ranked by bm25 and carry session metadata", () => {
  const hits = search(db, { terms: ["gerrit"], perSessionCap: 0 });
  expect(hits[0].messageId).toBe("a3");
  expect(hits[0]).toMatchObject({ sessionId: "s1", sessionTitle: "Gerrit setup", role: "assistant", ts: 3000 });
  expect(hits[0].score).toBeLessThanOrEqual(hits[1].score);
});

test("snippets come from the original text and are centered near the match", () => {
  const long = `${"filler words ".repeat(80)}the NEEDLE sits here${" trailing words".repeat(80)}`;
  upsertMessages(db, { id: "s3" }, [{ id: "c1", role: "user", ts: 1, text: long }]);
  const [hit] = search(db, { terms: ["needle"] });
  expect(hit.snippet).toContain("NEEDLE");
  expect(hit.snippet.length).toBeLessThanOrEqual(305);
  expect(hit.snippet.startsWith("…")).toBe(true);
  expect(search(db, { terms: ["AgentCoreScorer"] })[0].snippet).toContain("AgentCoreScorer");
});

test("context returns neighbours by seq, and honours direction", () => {
  expect(context(db, "a3", "both", 1).map((m) => m.id)).toEqual(["a2", "a3", "a4"]);
  expect(context(db, "a3", "before", 2).map((m) => m.id)).toEqual(["a1", "a2", "a3"]);
  expect(context(db, "a3", "after", 1).map((m) => m.id)).toEqual(["a3", "a4"]);
  expect(context(db, "missing")).toEqual([]);
  expect(context(db, "a3", "both", 0)[0].tools).toEqual([{ name: "bash", summary: "ssh -p 29418 gerrit" }]);
});

test("getMessage pages long text and reports the total", () => {
  upsertMessages(db, { id: "s4" }, [{ id: "d1", role: "user", ts: 1, text: "0123456789" }]);
  expect(getMessage(db, "d1", 2, 3)).toMatchObject({ text: "234", totalChars: 10 });
  expect(getMessage(db, "d1")).toMatchObject({ text: "0123456789", totalChars: 10 });
  expect(getMessage(db, "nope")).toBeUndefined();
});

test("listSessions filters by title, directory and dates and orders by recent activity", () => {
  expect(listSessions(db).map((s) => s.id)).toEqual(["s2", "s1"]);
  expect(listSessions(db, { titleQuery: "gerr" }).map((s) => s.id)).toEqual(["s1"]);
  expect(listSessions(db, { directory: "/work/ring" })[0]).toMatchObject({ id: "s1", messages: 5, firstTs: 1000, lastTs: 5000 });
  expect(listSessions(db, { since: 8000 }).map((s) => s.id)).toEqual(["s2"]);
  expect(listSessions(db, { before: 8000 }).map((s) => s.id)).toEqual(["s1"]);
  expect(listSessions(db, { titleQuery: "100%" })).toEqual([]);
});

test("status reports counts and handles missing spool and log", () => {
  const info = status(db);
  expect(info).toMatchObject({ schemaVersion: SCHEMA_VERSION, sessions: 2, messages: 7, spoolBacklog: 0, lastError: null, lastCaptureAt: null });
  expect(info.dbBytes).toBeGreaterThan(0);
});

test("parseTime accepts relative, ISO and epoch values", () => {
  expect(Date.now() - parseTime("7d")!).toBeGreaterThan(7 * 86_400_000 - 1000);
  expect(parseTime("2026-01-02")).toBe(Date.parse("2026-01-02"));
  expect(parseTime("1700000000000")).toBe(1_700_000_000_000);
  expect(parseTime("garbage")).toBeUndefined();
  expect(parseTime(undefined)).toBeUndefined();
});
