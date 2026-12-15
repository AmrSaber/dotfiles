import type { Database } from "bun:sqlite";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb } from "./db";
import { formatMessage, type FactVerdict, type SessionRow } from "./distill-actions";
import { runAgent, type AgentResult } from "./distill-agent";
import {
  clearDirty, distillEnabled, ensureState, getState, insertLog, markDirty, maxSeq, recordFailure, recordSkipped, resetState, stageDistillWarning,
  type DistillLogInput,
} from "./distill-state";
import type { SourceScope } from "./distill-validate";
import { insertEpisodes, type EpisodeInput } from "./episodes";
import { factsDirectory, listFacts, searchFacts } from "./facts";
import { readFlag } from "./flags";
import { cheapTerms } from "./gate";
import { tryLock } from "./lock";
import { logLine } from "./log";
import { dataDir } from "./paths";

export type { FactVerdict } from "./distill-actions";

export const CHUNK_CHARS = 12_000;
const MESSAGE_CHARS = 3000;
const CONTEXT_MESSAGES = 3;
const CONTEXT_MESSAGE_CHARS = 1200;
const CONTEXT_CHARS = 3000;
const SNIPPETS = 5;
const CLI_PATH = join(dirname(fileURLToPath(import.meta.url)), "cli.ts");

export type StoredRow = SessionRow;

export interface DistillDeps {
  generate: (prompt: string, signal: AbortSignal) => Promise<string>;
  // Makes this session's latest state land in the database before reading it. Absent for the CLI and the startup sweep.
  capture?: (sessionID: string) => Promise<void>;
  now?: () => number;
  chunkChars?: number;
  // Per model call, and for the whole agent run of one chunk.
  timeoutMs?: number;
  runTimeoutMs?: number;
  signal?: AbortSignal;
  // Test hook: runs after the agent finished and its facts were written, right before the commit.
  beforeCommit?: () => void | Promise<void>;
}

export interface RunOptions {
  dryRun?: boolean;
  // Retry a session that is `failed` or still in backoff.
  force?: boolean;
  // Dry run only: start at this message seq instead of the watermark, and stop after `toSeq`.
  fromSeq?: number;
  toSeq?: number;
}

export interface ChunkResult {
  fromSeq: number;
  toSeq: number;
  modelMs: number;
  steps: number;
  modelCalls: number;
  promptChars: number;
  episodes: EpisodeInput[];
  facts: FactVerdict[];
  trace: string;
  note: string;
  actions: Record<string, number>;
}

export interface SessionResult {
  status: "done" | "busy" | "skipped" | "disabled" | "failed" | "waiting";
  reason?: string;
  runs: number;
  chunks: ChunkResult[];
  episodes: number;
  factsWritten: number;
  factsReplaced: number;
  factsRemoved: number;
  factsRejected: number;
  // The paths the run changed, for the `/memory distill` reply.
  changes: Array<{ verdict: "write" | "replace" | "remove"; path: string }>;
}

class Raced extends Error {}

// ---- entry point for one session --------------------------------------------------------------

// Distill every undistilled message of one session. Safe to call from any number of processes and plugin
// instances: the first caller takes the session's flock, the rest mark the session dirty and return, and the
// holder repeats while the session is dirty, so a request that arrived during a run is not lost.
export async function distillSession(deps: DistillDeps, sessionID: string, options: RunOptions = {}): Promise<SessionResult> {
  const total: SessionResult = { status: "done", runs: 0, chunks: [], episodes: 0, factsWritten: 0, factsReplaced: 0, factsRemoved: 0, factsRejected: 0, changes: [] };
  if (!distillEnabled()) return { ...total, status: "disabled" };
  if (options.dryRun) {
    const db = openDb();
    try { await runIteration(db, deps, sessionID, options, total); } finally { db.close(); }
    return total;
  }
  for (;;) {
    const db = openDb();
    try {
      markDirty(db, sessionID);
      const release = tryLock(join(dataDir(), "locks", `distill-${sessionID}.lock`));
      if (!release) return { ...total, status: total.runs ? total.status : "busy" };
      try {
        for (;;) {
          clearDirty(db, sessionID);
          if (!(await runIteration(db, deps, sessionID, options, total))) break;
          if (!getState(db, sessionID)!.dirty) break;
        }
      } finally {
        release();
      }
      // A loser can set the flag after the holder's last check but before the release.
      if (!getState(db, sessionID)?.dirty) return total;
    } finally {
      db.close();
    }
  }
}

// Returns true when the session can be processed again right away.
async function runIteration(db: Database, deps: DistillDeps, sessionID: string, options: RunOptions, total: SessionResult): Promise<boolean> {
  const now = deps.now ?? Date.now;
  try {
    await deps.capture?.(sessionID);
  } catch (error) {
    // A deleted session has nothing new to capture; the messages already stored are still distilled.
    const gone = /NotFound/i.test(String((error as any)?._tag ?? (error as any)?.name ?? error));
    logLine(gone ? "INFO" : "ERROR", `distill: capture of ${sessionID} failed: ${String(error)}`);
  }
  const state = options.dryRun ? (getState(db, sessionID) ?? { lastSeq: 0, status: null, nextTryAt: null }) : ensureState(db, sessionID);
  if (options.dryRun && options.fromSeq !== undefined) state.lastSeq = options.fromSeq - 1;
  if (!options.force && !options.dryRun) {
    if (state.status === "failed") { total.status = "failed"; return false; }
    if (state.status === "retry" && (state.nextTryAt ?? 0) > now()) { total.status = "waiting"; return false; }
  }
  const skip = skipReason(db, sessionID);
  if (skip) {
    if (!options.dryRun) recordSkipped(db, sessionID, skip, maxSeq(db, sessionID), now());
    return skipped(total, skip);
  }
  if (options.force && !options.dryRun) resetState(db, sessionID);

  const rows = readMessages(db, sessionID, state.lastSeq).filter((row) => !options.dryRun || options.toSeq === undefined || row.seq <= options.toSeq);
  if (rows.length < 2) return false;
  let watermark = state.lastSeq;
  total.runs++;
  for (const chunk of chunkMessages(rows, deps.chunkChars ?? CHUNK_CHARS)) {
    const started = now();
    let result: ChunkResult | undefined;
    try {
      result = await distillChunk(db, deps, sessionID, chunk, watermark, options);
    } catch (error) {
      if (error instanceof Raced) { total.status = "done"; return false; }
      const message = error instanceof Error ? error.message : String(error);
      logLine("ERROR", `distill of ${sessionID} failed: ${message}`);
      if (!options.dryRun) {
        const after = recordFailure(db, sessionID, message, now());
        if (after.status === "failed") stageDistillWarning(sessionID, message, CLI_PATH);
        insertLog({ ...logBase(sessionID, chunk, started, now()), error: message });
      }
      total.status = "failed";
      total.reason = message;
      return false;
    }
    watermark = chunk.toSeq;
    total.chunks.push(result);
    total.episodes += result.episodes.length;
    for (const fact of result.facts) {
      if (fact.verdict === "reject") total.factsRejected++;
      else if (fact.verdict !== "noop") {
        if (fact.verdict === "write") total.factsWritten++;
        else if (fact.verdict === "replace") total.factsReplaced++;
        else total.factsRemoved++;
        total.changes.push({ verdict: fact.verdict, path: fact.path });
      }
    }
    if (!options.dryRun) insertLog({ ...logBase(sessionID, chunk, started, now()), ...logStats(result) });
  }
  return true;
}

function skipped(total: SessionResult, reason: string): false {
  total.status = "skipped";
  total.reason = reason;
  return false;
}

// Opt-out and subagent skips move the watermark, so turning memory back on never distills what was said while it was off.
export function skipReason(db: Database, sessionID: string): string | undefined {
  const parent = (db.query("SELECT parent_id FROM sessions WHERE id = ?").get(sessionID) as { parent_id: string | null } | null)?.parent_id;
  if ((readFlag(db, sessionID) ?? (parent ? readFlag(db, parent) : undefined)) === false) return "opted_out";
  const first = db.query("SELECT text FROM messages WHERE session_id = ? AND role = 'user' ORDER BY seq LIMIT 1").get(sessionID) as { text: string } | null;
  if (first?.text.trimStart().startsWith("You are a subagent")) return "subagent";
  return undefined;
}

function readMessages(db: Database, sessionID: string, afterSeq: number): StoredRow[] {
  const rows = db.query("SELECT id, seq, role, ts, text, tools FROM messages WHERE session_id = ? AND seq > ? ORDER BY seq").all(sessionID, afterSeq) as any[];
  return rows.map((row) => ({ ...row, tools: JSON.parse(row.tools || "[]") }));
}

// ---- chunks -----------------------------------------------------------------------------------------

export interface Chunk {
  fromSeq: number;
  toSeq: number;
  rows: StoredRow[];
  text: string;
}

// Split on message boundaries. Tool names only, never tool summaries or outputs.
export function chunkMessages(rows: StoredRow[], maxChars = CHUNK_CHARS): Chunk[] {
  const chunks: Chunk[] = [];
  let current: StoredRow[] = [];
  let lines: string[] = [];
  let size = 0;
  const flush = () => {
    if (current.length) chunks.push({ fromSeq: current[0].seq, toSeq: current.at(-1)!.seq, rows: current, text: lines.join("\n\n") });
    current = [];
    lines = [];
    size = 0;
  };
  for (const row of rows) {
    const line = formatMessage(row, MESSAGE_CHARS);
    if (current.length && size + line.length > maxChars) flush();
    current.push(row);
    lines.push(line);
    size += line.length + 2;
  }
  flush();
  return chunks;
}

export interface ChunkContext {
  rows: StoredRow[];
  text: string;
}

export function contextEnabled(): boolean {
  return !["false", "0", "no"].includes(process.env.AGENT_MEMORY_DISTILL_CONTEXT?.trim().toLowerCase() ?? "");
}

// The messages right before a chunk, so "agreed" or "do that" can be read against what was proposed.
// Newest ones win: older messages that do not fit the size budget are dropped.
export function loadContext(db: Database, sessionID: string, beforeSeq: number): ChunkContext {
  const newestFirst = (db.query("SELECT id, seq, role, ts, text, tools FROM messages WHERE session_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?")
    .all(sessionID, beforeSeq, CONTEXT_MESSAGES) as any[]).map((row) => ({ ...row, tools: JSON.parse(row.tools || "[]") }) as StoredRow);
  const rows: StoredRow[] = [];
  const lines: string[] = [];
  let size = 0;
  for (const row of newestFirst) {
    const line = formatMessage(row, CONTEXT_MESSAGE_CHARS);
    if (size + line.length > CONTEXT_CHARS) break;
    rows.unshift(row);
    lines.unshift(line);
    size += line.length + 2;
  }
  return { rows, text: lines.join("\n\n") };
}

function logBase(sessionId: string, chunk: Chunk, startedAt: number, endedAt: number): DistillLogInput {
  return {
    sessionId, fromSeq: chunk.fromSeq, toSeq: chunk.toSeq, startedAt, ms: endedAt - startedAt, haikuMs: null, episodes: 0,
    factsWritten: 0, factsRejected: 0, factsByKind: {}, rejections: [], error: null,
  };
}

function logStats(result: ChunkResult): Partial<DistillLogInput> {
  const byKind: Record<string, number> = {};
  for (const fact of result.facts) if (fact.verdict === "write") byKind[fact.kind] = (byKind[fact.kind] ?? 0) + 1;
  const count = (verdict: FactVerdict["verdict"]) => result.facts.filter((fact) => fact.verdict === verdict).length;
  return {
    haikuMs: result.modelMs, episodes: result.episodes.length, factsByKind: byKind, factsWritten: count("write"), factsRejected: count("reject"),
    rejections: result.facts.filter((fact) => fact.verdict === "reject"), steps: result.steps, modelCalls: result.modelCalls, actions: result.actions,
    replaced: count("replace"), removed: count("remove"), trace: result.trace,
  };
}

// ---- one chunk: the agent, then the commit ------------------------------------------------------------

async function distillChunk(db: Database, deps: DistillDeps, sessionID: string, chunk: Chunk, watermark: number, options: RunOptions): Promise<ChunkResult> {
  const now = deps.now ?? Date.now;
  const root = factsDirectory();
  const title = (db.query("SELECT title FROM sessions WHERE id = ?").get(sessionID) as { title: string | null } | null)?.title ?? null;
  const earlier = contextEnabled() ? loadContext(db, sessionID, chunk.fromSeq) : { rows: [], text: "" };
  const scope: SourceScope = { fromSeq: chunk.fromSeq, toSeq: chunk.toSeq, contextIds: new Set(earlier.rows.map((row) => row.id)) };

  const agent = await runAgent({
    db, sessionID, sessionTitle: title, root, today: new Date(now()).toISOString().slice(0, 10), scope,
    excerpt: { text: chunk.text, ids: chunk.rows.map((row) => row.id) }, context: { text: earlier.text }, ...factsContext(root, chunk.text),
    dryRun: options.dryRun === true, generate: deps.generate, now, callTimeoutMs: deps.timeoutMs, runTimeoutMs: deps.runTimeoutMs, signal: deps.signal,
  });
  const result = toChunkResult(chunk, agent);
  if (options.dryRun) return result;
  await deps.beforeCommit?.();
  commit(db, sessionID, chunk, watermark, agent.episodes, now());
  return result;
}

function toChunkResult(chunk: Chunk, agent: AgentResult): ChunkResult {
  return {
    fromSeq: chunk.fromSeq, toSeq: chunk.toSeq, modelMs: agent.modelMs, steps: agent.steps, modelCalls: agent.modelCalls, promptChars: agent.promptChars,
    episodes: agent.episodes, facts: agent.verdicts, trace: agent.trace, note: agent.note, actions: agent.actions,
  };
}

// One transaction: the compare-and-set on the watermark and the episode rows stand or fall together.
function commit(db: Database, sessionID: string, chunk: Chunk, watermark: number, episodes: EpisodeInput[], now: number) {
  db.transaction(() => {
    const moved = db.query(`
      UPDATE distill_state SET last_seq = ?, status = 'ok', attempts = 0, error = NULL, next_try_at = NULL, updated_at = ?
      WHERE session_id = ? AND last_seq = ?
    `).run(chunk.toSeq, now, sessionID, watermark);
    if (!moved.changes) throw new Raced();
    insertEpisodes(db, sessionID, chunk.fromSeq, chunk.toSeq, episodes, now);
  }).immediate();
}

// ---- prompt context -----------------------------------------------------------------------------------

// The catalogue of every fact file, and the facts text that matches the excerpt. Reading the rest is the agent's job.
function factsContext(root: string, excerpt: string): { catalogue: string; snippets: string } {
  const catalogue = listFacts(root).map((fact) => `- ${relative(root, fact.path)} — ${fact.description ?? "(no description)"}`).join("\n");
  let snippets = "";
  try {
    const terms = cheapTerms(excerpt);
    snippets = terms.length
      ? searchFacts({ terms, limit: SNIPPETS, root }).map((hit) => `- ${hit.path}${hit.heading ? ` › ${hit.heading}` : ""}: ${hit.snippet}`).join("\n")
      : "";
  } catch (error) {
    logLine("ERROR", `distill: facts search failed: ${String(error)}`);
  }
  return { catalogue, snippets };
}
