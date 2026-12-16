import { openDb, upsertMessages } from "../plugins/agent-memory/db";
import type { DistillDeps } from "../plugins/agent-memory/distill";
import { getState } from "../plugins/agent-memory/distill-state";
import { factsDirectory } from "../plugins/agent-memory/facts";
import { openOpsDb } from "../plugins/agent-memory/ops-db";
import { logRowsOf } from "./agent-memory-helpers";

export const today = () => new Date().toISOString().slice(0, 10);
export const mid = (sid: string, n: number) => `msg_${sid.replace(/\W/g, "")}${n}`;
export const root = () => factsDirectory();

// Alternating user/assistant messages, `count` of them, ids msg_<sid><n>.
export function seed(sid: string, count = 4, extra: { title?: string; parentId?: string; ts?: number; first?: string } = {}) {
  const db = openDb();
  const base = extra.ts ?? Date.now() - 1000 * count;
  upsertMessages(db, { id: sid, title: extra.title ?? `Chat ${sid}`, directory: "/w", parentId: extra.parentId }, Array.from({ length: count }, (_, i) => ({
    id: mid(sid, i + 1), role: i % 2 === 0 ? "user" as const : "assistant" as const, ts: base + i,
    text: i === 0 && extra.first ? extra.first : `${i % 2 === 0 ? "question" : "answer"} ${i + 1} about gerrit port 29418 in ${sid}`,
    tools: i % 2 ? [{ name: "bash", summary: "SECRET-TOOL-SUMMARY" }] : [],
  })));
  db.close();
}

export function append(sid: string, from: number, count: number) {
  const db = openDb();
  upsertMessages(db, { id: sid }, Array.from({ length: count }, (_, i) => ({
    id: mid(sid, from + i), role: (from + i) % 2 ? "user" as const : "assistant" as const, ts: Date.now() + i, text: `later message ${from + i} about forage deploy`,
  })));
  db.close();
}

// Messages ids msg_<sid><n>, roles alternate starting with `user`.
export function seedTexts(sid: string, texts: string[], tools: Record<number, string[]> = {}) {
  const db = openDb();
  upsertMessages(db, { id: sid, title: `Chat ${sid}`, directory: "/w" }, texts.map((text, i) => ({
    id: mid(sid, i + 1), role: i % 2 === 0 ? "user" as const : "assistant" as const, ts: Date.now() - 1000 * (texts.length - i), text,
    tools: (tools[i + 1] ?? []).map((name) => ({ name, summary: "SECRET-TOOL-SUMMARY" })),
  })));
  db.close();
}

export const setWatermark = (sid: string, seq: number) => {
  const db = openDb();
  db.run("INSERT OR REPLACE INTO distill_state(session_id, last_seq, status, attempts, dirty, updated_at) VALUES (?, ?, 'ok', 0, 0, 0)", [sid, seq]);
  db.close();
};

// ---- scripted model replies ---------------------------------------------------------------------

export const finish = (episodes: any[] = [], note = "") => ({ type: "finish", episodes, note });
export const actions = (...list: any[]) => JSON.stringify({ actions: list });

// Change actions first, then `finish`, in one reply.
export const reply = (value: { episodes?: any[]; facts?: any[] }) => actions(...(value.facts ?? []), finish(value.episodes ?? []));

export const episode = (title: string, ids: string[] = []) => ({ title, summary: `${title} summary. Something was decided.`, keywords: ["alias one", "KEY-1"], message_ids: ids });

// A write_fact action that creates Tools/gerrit.md from the first message of the session.
export function fact(sid: string, over: Record<string, unknown> = {}) {
  return {
    type: "write_fact", kind: "knowledge", path: "Tools/gerrit.md", mode: "create", description: "connect to Gerrit: ports and clone options.",
    text: "The Gerrit SSH port is 29418.", sources: [mid(sid, 1)], ...over,
  };
}

export function fakeDeps(replies: Array<string | Error | ((prompt: string) => string)>, over: Partial<DistillDeps> = {}) {
  const calls: string[] = [];
  const deps: DistillDeps & { calls: string[] } = {
    calls,
    generate: async (prompt) => {
      calls.push(prompt);
      const next = replies.length > 1 ? replies.shift()! : replies[0];
      if (next instanceof Error) throw next;
      return typeof next === "function" ? next(prompt) : next;
    },
    ...over,
  };
  return deps;
}

export const query = <T = any>(sql: string, ...params: any[]) => { const db = openDb(); try { return db.query(sql).all(...params) as T[]; } finally { db.close(); } };
export const state = (sid: string) => { const db = openDb(); try { return getState(db, sid); } finally { db.close(); } };
export const opsQuery = <T = any>(sql: string) => { const db = openOpsDb(); try { return db.query(sql).all() as T[]; } finally { db.close(); } };
export const logRows = () => logRowsOf("distill").map((row) => ({ id: row.id, ...row.data }));
export const episodeCount = () => query<{ n: number }>("SELECT COUNT(*) n FROM episodes")[0].n;

export type FakeEvents = { ctx: any; emit: (sessionID: string, type?: string) => void };

export function eventsContext(): FakeEvents {
  const queue: any[] = [];
  let wake: (() => void) | undefined;
  const ctx = { event: { subscribe: async function* ({ signal }: { signal: AbortSignal }) {
    signal.addEventListener("abort", () => wake?.(), { once: true });
    while (!signal.aborted) {
      if (!queue.length) await new Promise<void>((resolve) => { wake = resolve; });
      if (signal.aborted) break;
      yield queue.shift();
    }
  } } };
  return { ctx, emit: (sessionID, type = "session.execution.succeeded") => { queue.push({ type, data: { sessionID } }); wake?.(); } };
}

export async function waitFor(check: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await Bun.sleep(5);
  }
}
