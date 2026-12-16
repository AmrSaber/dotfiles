import { expect, test } from "bun:test";
import { openDb } from "../plugins/agent-memory/db";
import { injectionId, type StoredHit } from "../plugins/agent-memory/injection";
import { ledgerEntries, ledgerEpoch, pruneLedger, recordInjection, resetLedger } from "../plugins/agent-memory/ledger";
import { useScratchDir } from "./agent-memory-helpers";

useScratchDir();
const DAY = 86_400_000;
const hit = (id: string, over: Partial<StoredHit> = {}): StoredHit => ({ messageId: id, sessionId: "x", ts: Date.parse("2026-11-01"), role: "user", title: "T", snippet: `text ${id}`, ...over });

test("injected hits are stored per session with what the query prompt needs, and a repeat adds nothing", () => {
  const db = openDb();
  recordInjection(db, "s", 0, [hit("m1"), hit("fact:a.md#H", { fact: { path: "a.md", heading: "H" } }), hit("episode:3", { episode: { id: 3, title: "Ep", messageIds: ["m"] } })], 10);
  recordInjection(db, "s", 0, [hit("m1")], 20);
  recordInjection(db, "other", 0, [hit("m9")], 30);
  expect(ledgerEntries(db, "s")).toEqual([
    { id: "m1", kind: "message", date: "2026-11-01", title: "T", snippet: "text m1" },
    { id: "fact:a.md#H", kind: "fact", date: "2026-11-01", title: "a.md", snippet: "text fact:a.md#H" },
    { id: "episode:3", kind: "episode", date: "2026-11-01", title: "Ep", snippet: "text episode:3" },
  ]);
  expect(ledgerEntries(db, "other").map((e) => e.id)).toEqual(["m9"]);
  expect(ledgerEntries(db, "none")).toEqual([]);
  db.close();
});

test("a reset deletes the session's rows and bumps its epoch, and both survive a reopen", () => {
  const db = openDb();
  recordInjection(db, "s", 0, [hit("m1")], 10);
  recordInjection(db, "other", 0, [hit("m2")], 10);
  expect(ledgerEpoch(db, "s")).toBe(0);
  const before = injectionId("s", ledgerEpoch(db, "s"), ["m1"]);
  resetLedger(db, "s", 20);
  resetLedger(db, "s", 30);
  db.close();

  const again = openDb();
  expect(ledgerEntries(again, "s")).toEqual([]);
  expect(ledgerEntries(again, "other")).toHaveLength(1);
  expect(ledgerEpoch(again, "s")).toBe(2);
  expect(ledgerEpoch(again, "other")).toBe(0);
  expect(injectionId("s", ledgerEpoch(again, "s"), ["m1"])).not.toBe(before);
  again.close();
});

test("the synthetic id depends on the session, the epoch and the sorted ids only", () => {
  expect(injectionId("s", 0, ["b", "a"])).toBe(injectionId("s", 0, ["a", "b"]));
  expect(injectionId("s", 1, ["a"])).not.toBe(injectionId("s", 0, ["a"]));
  expect(injectionId("t", 0, ["a"])).not.toBe(injectionId("s", 0, ["a"]));
});

test("the ledger of a session with no injection for the retention period is dropped, others stay", () => {
  const db = openDb();
  const now = 1_000 * DAY;
  recordInjection(db, "old", 0, [hit("m1")], now - 200 * DAY);
  recordInjection(db, "mixed", 0, [hit("m2")], now - 200 * DAY);
  recordInjection(db, "mixed", 0, [hit("m3")], now - DAY);
  resetLedger(db, "old", now - 200 * DAY);
  pruneLedger(db, now);
  expect(ledgerEntries(db, "old")).toEqual([]);
  expect(ledgerEpoch(db, "old")).toBe(0);
  expect(ledgerEntries(db, "mixed").map((e) => e.id)).toEqual(["m2", "m3"]);
  db.close();
});

test("a session's rows are found through the primary key index", () => {
  const db = openDb();
  const plan = (db.query("EXPLAIN QUERY PLAN SELECT item_id FROM ledger WHERE session_id = ? ORDER BY rowid").all("s") as any[]).map((r) => r.detail).join(" ");
  expect(plan).toContain("USING COVERING INDEX sqlite_autoindex_ledger_1 (session_id=?)");
  db.close();
});
