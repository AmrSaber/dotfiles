import type { Plugin } from "@opencode/plugin";
import type { Database } from "bun:sqlite";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { captureNow } from "./capture";
import { openDb, type MessageInput } from "./db";
import { buildDistillPrompt, buildRemergePrompt } from "./distill-prompt";
import {
  clearDirty, distillEnabled, ensureState, getState, insertLog, markDirty, maxSeq, pendingSessions, recordFailure, recordSkipped,
  resetState, stageDistillWarning, type DistillLogInput,
} from "./distill-state";
import { insertEpisodes, type EpisodeInput } from "./episodes";
import { subscribeTurnEnds } from "./events";
import { factsDirectory, listFacts, parseFrontMatter, searchFacts } from "./facts";
import { nearDuplicate, writeFact, type WriteFactInput } from "./facts-write";
import { readFlag } from "./flags";
import { cheapTerms } from "./gate";
import { generateText } from "./haiku";
import { tryLock } from "./lock";
import { logLine } from "./log";
import { resolveFastModel } from "./model";
import { dataDir } from "./paths";

export const CHUNK_CHARS = 12_000;
const MESSAGE_CHARS = 3000;
const CONTEXT_MESSAGES = 3;
const CONTEXT_MESSAGE_CHARS = 1200;
const CONTEXT_CHARS = 3000;
const MAX_FACTS = 2;
const MAX_EPISODES = 4;
const PREFERENCES = "User/preferences.md";
const PREFERENCES_CHARS = 6000;
const SNIPPETS = 5;
const KINDS = ["knowledge", "decision", "preference"] as const;
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/;
const PHONE = /(?<![\w.])(?:\+\d[\d ()-]{7,}\d|\(\d{3}\)\s?\d{3}[- ]\d{4}|\d{3}[-. ]\d{3}[-. ]\d{4})(?![\w-])/;
const SOURCE_BLOCK = /\[source:[^\]\n]*?\d{4}-\d{2}-\d{2}\s*\]/g;
// Slack bridge message ids contain underscores (msg_slack_<ts>_<n>).
const MESSAGE_ID = /\bmsg_[A-Za-z0-9_]*[A-Za-z0-9]/g;
const CLI_PATH = join(dirname(fileURLToPath(import.meta.url)), "cli.ts");

type Kind = (typeof KINDS)[number];

export interface StoredRow {
  id: string;
  seq: number;
  role: string;
  ts: number;
  text: string;
  tools: Array<{ name: string }>;
}

export interface DistillDeps {
  generate: (prompt: string, signal: AbortSignal) => Promise<string>;
  // Makes this session's latest state land in the database before reading it. Absent for the CLI and the startup sweep.
  capture?: (sessionID: string) => Promise<void>;
  now?: () => number;
  chunkChars?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  // Test hook: runs after Haiku answered and the facts were written, right before the commit.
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

export interface FactVerdict {
  kind: string;
  path: string;
  verdict: "write" | "reject" | "noop";
  reason?: string;
}

export interface ChunkResult {
  fromSeq: number;
  toSeq: number;
  haikuMs: number;
  episodes: EpisodeInput[];
  facts: FactVerdict[];
  raw?: string;
}

export interface SessionResult {
  status: "done" | "busy" | "skipped" | "disabled" | "failed" | "waiting";
  reason?: string;
  runs: number;
  chunks: ChunkResult[];
  episodes: number;
  factsWritten: number;
  factsRejected: number;
}

interface ProposedFact {
  kind?: unknown; path?: unknown; description?: unknown; mode?: unknown; heading?: unknown; content?: unknown; source?: unknown;
}

class Raced extends Error {}

// ---- entry point for one session --------------------------------------------------------------

// Distill every undistilled message of one session. Safe to call from any number of processes and plugin
// instances: the first caller takes the session's flock, the rest mark the session dirty and return, and the
// holder repeats while the session is dirty or has new messages, so the last turn is always covered.
export async function distillSession(deps: DistillDeps, sessionID: string, options: RunOptions = {}): Promise<SessionResult> {
  const total: SessionResult = { status: "done", runs: 0, chunks: [], episodes: 0, factsWritten: 0, factsRejected: 0 };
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
          const state = getState(db, sessionID)!;
          if (!state.dirty && pendingCount(db, sessionID, state.lastSeq) < 2) break;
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
    total.factsWritten += result.facts.filter((fact) => fact.verdict === "write").length;
    total.factsRejected += result.facts.filter((fact) => fact.verdict === "reject").length;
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
function skipReason(db: Database, sessionID: string): string | undefined {
  const parent = (db.query("SELECT parent_id FROM sessions WHERE id = ?").get(sessionID) as { parent_id: string | null } | null)?.parent_id;
  if ((readFlag(db, sessionID) ?? (parent ? readFlag(db, parent) : undefined)) === false) return "opted_out";
  const first = db.query("SELECT text FROM messages WHERE session_id = ? AND role = 'user' ORDER BY seq LIMIT 1").get(sessionID) as { text: string } | null;
  if (first?.text.trimStart().startsWith("You are a subagent")) return "subagent";
  return undefined;
}

function pendingCount(db: Database, sessionID: string, lastSeq: number): number {
  return (db.query("SELECT COUNT(*) AS n FROM messages WHERE session_id = ? AND seq > ?").get(sessionID, lastSeq) as { n: number }).n;
}

function readMessages(db: Database, sessionID: string, afterSeq: number): StoredRow[] {
  const rows = db.query("SELECT id, seq, role, ts, text, tools FROM messages WHERE session_id = ? AND seq > ? ORDER BY seq").all(sessionID, afterSeq) as any[];
  return rows.map((row) => ({ ...row, tools: JSON.parse(row.tools || "[]") }));
}

// ---- chunks -----------------------------------------------------------------------------------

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
    const line = formatRow(row);
    if (current.length && size + line.length > maxChars) flush();
    current.push(row);
    lines.push(line);
    size += line.length + 2;
  }
  flush();
  return chunks;
}

function formatRow(row: StoredRow, limit = MESSAGE_CHARS): string {
  const text = row.text.length > limit ? `${row.text.slice(0, limit)}… [clipped]` : row.text;
  const tools = row.tools.length ? `\n  tools called: ${[...new Set(row.tools.map((tool) => tool.name))].join(", ")}` : "";
  return `[${row.id}] ${row.role} ${new Date(row.ts).toISOString().slice(0, 16).replace("T", " ")}:\n${text}${tools}`;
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
    const line = formatRow(row, CONTEXT_MESSAGE_CHARS);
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
  return {
    haikuMs: result.haikuMs, episodes: result.episodes.length, factsByKind: byKind,
    factsWritten: result.facts.filter((fact) => fact.verdict === "write").length,
    factsRejected: result.facts.filter((fact) => fact.verdict === "reject").length,
    rejections: result.facts.filter((fact) => fact.verdict === "reject"),
  };
}

// ---- one chunk: Haiku, facts, commit ------------------------------------------------------------

async function distillChunk(db: Database, deps: DistillDeps, sessionID: string, chunk: Chunk, watermark: number, options: RunOptions): Promise<ChunkResult> {
  const now = deps.now ?? Date.now;
  const root = factsDirectory();
  const today = new Date(now()).toISOString().slice(0, 10);
  const context = factsContext(db, root, chunk.text);
  const title = (db.query("SELECT title FROM sessions WHERE id = ?").get(sessionID) as { title: string | null } | null)?.title ?? null;
  const earlier = contextEnabled() ? loadContext(db, sessionID, chunk.fromSeq) : { rows: [], text: "" };
  const prompt = buildDistillPrompt({ sessionId: sessionID, sessionTitle: title, today, excerpt: chunk.text, context: earlier.text, ...context.prompt });

  const haikuStart = now();
  const raw = await ask(deps, prompt);
  const haikuMs = now() - haikuStart;
  const parsed = parseDistillJson(raw);
  if (!parsed) throw new Error(`unparseable distiller reply: ${raw.slice(0, 80)}`);

  const chunkIds = new Set(chunk.rows.map((row) => row.id));
  const contextIds = new Set(earlier.rows.map((row) => row.id));
  const episodes = parsed.episodes.slice(0, MAX_EPISODES).map((episode) => {
    const ids = episode.messageIds.filter((id) => chunkIds.has(id)).slice(0, 6);
    // An episode that only cited context still needs a pointer into its own messages.
    const fallback = !ids.length && episode.messageIds.some((id) => contextIds.has(id));
    return { ...episode, messageIds: fallback ? [...new Set([chunk.rows[0].id, chunk.rows.at(-1)!.id])] : ids };
  });
  const scope = contextEnabled() ? { fromSeq: chunk.fromSeq, toSeq: chunk.toSeq, contextIds } : undefined;
  const facts: FactVerdict[] = parsed.facts.slice(MAX_FACTS).map((fact) => ({ kind: String(fact.kind), path: String(fact.path), verdict: "reject", reason: "over_cap" }));
  for (const proposed of parsed.facts.slice(0, MAX_FACTS)) {
    facts.push(await handleFact(db, deps, sessionID, root, today, context.files, proposed, options.dryRun === true, scope));
  }

  const result: ChunkResult = { fromSeq: chunk.fromSeq, toSeq: chunk.toSeq, haikuMs, episodes, facts, ...(options.dryRun ? { raw } : {}) };
  if (options.dryRun) return result;
  await deps.beforeCommit?.();
  commit(db, sessionID, chunk, watermark, episodes, now());
  return result;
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

function ask(deps: DistillDeps, prompt: string): Promise<string> {
  const signal = AbortSignal.any([AbortSignal.timeout(deps.timeoutMs ?? 60_000), ...(deps.signal ? [deps.signal] : [])]);
  return deps.generate(prompt, signal);
}

export function parseDistillJson(text: string): { episodes: EpisodeInput[]; facts: ProposedFact[] } | undefined {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    const value = JSON.parse(text.slice(start, end + 1));
    if (!value || typeof value !== "object") return undefined;
    const strings = (list: unknown) => (Array.isArray(list) ? list : []).filter((item): item is string => typeof item === "string" && !!item.trim()).map((item) => item.trim());
    const episodes = (Array.isArray(value.episodes) ? value.episodes : [])
      .filter((e: any) => e && typeof e.title === "string" && e.title.trim() && typeof e.summary === "string" && e.summary.trim())
      .map((e: any) => ({ title: e.title.trim().slice(0, 120), summary: e.summary.trim(), keywords: strings(e.keywords).slice(0, 16), messageIds: strings(e.message_ids) }));
    const facts = (Array.isArray(value.facts) ? value.facts : []).filter((f: unknown) => f && typeof f === "object");
    return { episodes, facts };
  } catch {
    return undefined;
  }
}

// ---- prompt context -----------------------------------------------------------------------------

interface FactsContext {
  prompt: { catalogue: string; snippets: string; fullFiles: Array<{ path: string; text: string; truncated: boolean }> };
  // Files shown in full and untruncated: the only ones `replace` may rewrite, with the mtime they were read at.
  files: Map<string, number>;
}

function factsContext(db: Database, root: string, excerpt: string): FactsContext {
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
  const fullFiles: FactsContext["prompt"]["fullFiles"] = [];
  const files = new Map<string, number>();
  const file = join(root, PREFERENCES);
  if (existsSync(file)) {
    const text = readFileSync(file, "utf8");
    const truncated = text.length > PREFERENCES_CHARS;
    fullFiles.push({ path: PREFERENCES, text: text.slice(0, PREFERENCES_CHARS), truncated });
    if (!truncated) files.set(PREFERENCES, statSync(file).mtimeMs);
  }
  return { prompt: { catalogue, snippets, fullFiles }, files };
}

// ---- facts: validation and writing --------------------------------------------------------------

async function handleFact(
  db: Database, deps: DistillDeps, sessionID: string, root: string, today: string, full: Map<string, number>, proposed: ProposedFact, dryRun: boolean, scope?: SourceScope,
): Promise<FactVerdict> {
  const label = { kind: String(proposed.kind), path: String(proposed.path) };
  const reject = (reason: string): FactVerdict => {
    logLine("INFO", `distill: dropped ${label.kind} fact ${label.path} of ${sessionID}: ${reason}`);
    return { ...label, verdict: "reject", reason };
  };
  const checked = validateFact(db, sessionID, root, today, proposed, scope);
  if (!checked.ok) return reject(checked.reason);
  const fact = checked.fact;
  const absolute = join(root, fact.path);
  const existing = existsSync(absolute) ? readFileSync(absolute, "utf8") : undefined;
  let mode = fact.mode;
  let content = fact.content;
  if (mode === "create" && existing !== undefined) { mode = "append"; content = parseFrontMatter(content).body.trim(); }
  if (mode === "append" && existing === undefined) mode = "create";
  if (mode === "replace" && existing !== undefined && !full.has(fact.path)) return reject("replace_not_allowed");
  if (mode === "replace" && existing === undefined) mode = "create";
  if (existing !== undefined && alreadyRecorded(content, existing)) return { ...label, verdict: "noop", reason: "already_recorded" };
  if (fact.kind === "preference" && mode !== "replace" && restatesPreference(root, content)) return reject("duplicate_of_existing_preference");
  if (mode === "replace" && destructive(existing!, content)) return reject("replace_removes_too_much");
  if (dryRun) return { ...label, verdict: "write", reason: `would ${mode}` };

  const input: WriteFactInput = {
    root, path: fact.path, mode, content, description: fact.description, heading: fact.heading, actor: "distiller", sessionId: sessionID, kind: fact.kind,
    baseMtime: mode === "replace" ? full.get(fact.path) : undefined,
  };
  let result = await writeFact(input);
  if (!result.ok && mode === "replace" && result.error.includes("changed since")) {
    result = await remerge(deps, input, absolute);
  }
  if (!result.ok) return reject(result.error);
  return { ...label, verdict: result.changed ? "write" : "noop", reason: result.changed ? undefined : "unchanged" };
}

// A stale base means someone changed the file while Haiku worked. Ask once to re-apply the change on the current text.
async function remerge(deps: DistillDeps, input: WriteFactInput, absolute: string) {
  const current = readFileSync(absolute, "utf8");
  const merged = (await ask(deps, buildRemergePrompt(input.path, current, input.content))).replace(/^```(?:markdown|md)?\n|\n```\s*$/g, "").trim();
  if (!merged || destructive(current, merged)) return { ok: false as const, error: "remerge failed", fix: "" };
  return writeFact({ ...input, content: merged, baseMtime: statSync(absolute).mtimeMs });
}

interface NormalizedFact {
  kind: Kind;
  path: string;
  mode: "create" | "replace" | "append";
  content: string;
  description?: string;
  heading?: string;
}

// The new messages of the chunk, and the earlier ones shown only as context.
interface SourceScope {
  fromSeq: number;
  toSeq: number;
  contextIds: Set<string>;
}

// The prompt asks for these rules, but only this code enforces them.
function validateFact(db: Database, sessionID: string, root: string, today: string, fact: ProposedFact, scope?: SourceScope): { ok: true; fact: NormalizedFact } | { ok: false; reason: string } {
  const no = (reason: string) => ({ ok: false as const, reason });
  if (!KINDS.includes(fact.kind as Kind)) return no("invalid_kind");
  if (typeof fact.path !== "string" || !fact.path) return no("missing_path");
  if (typeof fact.content !== "string" || !fact.content.trim()) return no("missing_content");
  const source = typeof fact.source === "string" ? fact.source.trim() : "";
  if (!source) return no("missing_source");
  if (!concreteSource(source)) return no("source_not_concrete");
  const blocks = fact.content.match(SOURCE_BLOCK) ?? [];
  if (!blocks.some((block) => block.includes(today))) return no("content_lacks_source_with_todays_date");
  const mode = fact.mode === "create" || fact.mode === "replace" || fact.mode === "append" ? fact.mode : "append";
  if (mode !== "replace" && undatedParagraph(fact.content)) return no("paragraph_lacks_dated_source");
  const prose = fact.content.replace(/\[source:[^\]]*\]/g, " ");
  if (EMAIL.test(prose) || PHONE.test(prose)) return no("contact_details");

  const sourceIds = source.match(MESSAGE_ID) ?? [];
  // The `source` field and the dated block in the content must cite the same message, so the text is traceable.
  if (sourceIds.length && !sourceIds.some((id) => blocks.some((block) => block.includes(id)))) return no("content_block_cites_other_source");
  const ids = [...new Set([...sourceIds, ...blocks.flatMap((block) => block.match(MESSAGE_ID) ?? [])])];
  const stored = new Map(ids.map((id) => [id, db.query("SELECT session_id, role, seq FROM messages WHERE id = ?").get(id) as { session_id: string; role: string; seq: number } | null]));
  if ([...stored.values()].some((row) => !row)) return no("source_message_not_found");
  if ([...stored.values()].some((row) => row!.session_id !== sessionID)) return no("source_message_in_other_session");
  if ((source.match(/\bses_[A-Za-z0-9]+/g) ?? []).some((id) => id !== sessionID)) return no("source_message_in_other_session");
  if (scope && ids.some((id) => scope.contextIds.has(id))) return no("source_in_context_only");
  if (scope && fact.kind !== "knowledge" && ids.some((id) => stored.get(id)!.seq < scope.fromSeq || stored.get(id)!.seq > scope.toSeq)) return no("source_outside_new_messages");
  if (fact.kind !== "knowledge") {
    if (!sourceIds.length) return no("decision_or_preference_needs_a_message_source");
    if (sourceIds.some((id) => stored.get(id)!.role !== "user")) return no("source_is_not_a_user_message");
  }
  return {
    ok: true,
    fact: {
      kind: fact.kind as Kind, path: fact.path, mode, content: fact.content.trim(),
      description: typeof fact.description === "string" ? fact.description : undefined,
      heading: typeof fact.heading === "string" && fact.heading.trim() ? fact.heading : undefined,
    },
  };
}

// Every new paragraph needs its own dated source block, so no statement rides along unsourced. A replace rewrites a whole file, so it is exempt.
function undatedParagraph(content: string): boolean {
  return parseFrontMatter(content).body.split(/\n{2,}/).map((paragraph) => paragraph.trim())
    .some((paragraph) => paragraph && !/^#{1,6}\s[^\n]*$/.test(paragraph) && !paragraph.match(SOURCE_BLOCK));
}

// The distiller sometimes files a preference under a new heading or another file; compare against every line of the preferences file.
function restatesPreference(root: string, content: string): boolean {
  const file = join(root, PREFERENCES);
  return existsSync(file) && nearDuplicate(readFileSync(file, "utf8"), content, /\n/) !== undefined;
}

function concreteSource(source: string): boolean {
  return /^https?:\/\//.test(source) || /\bmsg_[A-Za-z0-9_]*[A-Za-z0-9]/.test(source) || /\b[A-Z][A-Z0-9]+-\d+\b/.test(source)
    || /[\w.-]+\/[\w./-]+/.test(source) || /\b[\w-]+\.(?:md|ts|tsx|js|json|py|go|rs|sh|toml|ya?ml|txt|java|kt|c|h|cpp)\b/.test(source);
}

// A retry after a crash proposes the same source again: every source block already in the file means the fact is recorded.
function alreadyRecorded(content: string, existing: string): boolean {
  const blocks = content.match(SOURCE_BLOCK) ?? [];
  return blocks.length > 0 && blocks.every((block) => existing.includes(block));
}

// A rewrite that loses most of the old lines is Haiku dropping content, not an in-place update.
function destructive(before: string, after: string): boolean {
  const lines = before.split("\n").map((line) => line.trim()).filter(Boolean);
  const kept = new Set(after.split("\n").map((line) => line.trim()));
  const lost = lines.filter((line) => !kept.has(line)).length;
  return lost > Math.max(3, lines.length * 0.3);
}

// ---- plugin wiring ------------------------------------------------------------------------------

export interface DistillOptions {
  retryDelayMs?: number;
  sweepIntervalMs?: number;
  generate?: DistillDeps["generate"];
  capture?: DistillDeps["capture"];
  now?: () => number;
  chunkChars?: number;
  timeoutMs?: number;
  concurrency?: number;
  sweep?: boolean;
  beforeCommit?: DistillDeps["beforeCommit"];
}

const MAX_QUEUE = 500;

export function distillConcurrency(): number {
  const value = Math.floor(Number(process.env.AGENT_MEMORY_DISTILL_CONCURRENCY));
  return value >= 1 ? Math.min(value, 8) : 2;
}

export async function registerDistill(ctx: Plugin.Context, options: DistillOptions = {}): Promise<{ dispose: () => Promise<void>; idle: () => Promise<void> }> {
  const lifetime = new AbortController();
  const deps: DistillDeps = {
    generate: options.generate ?? ((prompt, signal) => generateText(ctx, resolveFastModel(), prompt, signal)),
    capture: options.capture ?? ((sessionID) => captureNow(ctx, sessionID)),
    now: options.now, chunkChars: options.chunkChars, timeoutMs: options.timeoutMs, signal: lifetime.signal, beforeCommit: options.beforeCommit,
  };
  const concurrency = options.concurrency ?? distillConcurrency();
  // The queue holds session IDs only: bounded, deduplicated, oldest first.
  const queue: string[] = [];
  const running = new Set<string>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let marker: Database | undefined;
  let settled: Array<() => void> = [];

  const events = subscribeTurnEnds(ctx, lifetime.signal, options.retryDelayMs ?? 1000, (event) => {
    if (event.type === "session.execution.succeeded" && distillEnabled()) trigger(event.data.sessionID, true);
  });
  if (options.sweep !== false) {
    startupSweep();
    // Backoff timers die with the process, so a restart strands sessions that were waiting to retry.
    // Re-sweeping periodically also picks up sessions whose next_try_at has passed.
    const interval = setInterval(startupSweep, options.sweepIntervalMs ?? 60_000);
    interval.unref?.();
    lifetime.signal.addEventListener("abort", () => clearInterval(interval), { once: true });
  }

  return {
    idle: () => (active() ? new Promise<void>((resolve) => settled.push(resolve)) : Promise.resolve()),
    dispose: async () => {
      lifetime.abort();
      for (const timer of timers) clearTimeout(timer);
      await events;
      marker?.close();
    },
  };

  function active(): boolean {
    return running.size > 0 || queue.length > 0;
  }

  function startupSweep() {
    try {
      const db = openDb();
      try {
        for (const pending of pendingSessions(db, Date.now())) trigger(pending.sessionId, false);
      } finally {
        db.close();
      }
    } catch (error) {
      logLine("ERROR", `distill sweep failed: ${String(error)}`);
    }
  }

  // A turn end for a session that is already running only sets the dirty flag: the running loop picks it up.
  function trigger(sessionID: string, fromEvent: boolean) {
    if (!sessionID) return;
    if (fromEvent) setDirty(sessionID);
    if (running.has(sessionID) || queue.includes(sessionID) || queue.length >= MAX_QUEUE) return;
    queue.push(sessionID);
    pump();
  }

  function setDirty(sessionID: string) {
    try {
      marker ??= openDb();
      marker.run("PRAGMA busy_timeout = 250");
      markDirty(marker, sessionID);
    } catch (error) {
      logLine("ERROR", `distill: dirty flag failed: ${String(error)}`);
    }
  }

  function pump() {
    while (!lifetime.signal.aborted && running.size < concurrency && queue.length) {
      const sessionID = queue.shift()!;
      running.add(sessionID);
      void processSession(sessionID).finally(() => {
        running.delete(sessionID);
        pump();
        if (!active()) { const waiting = settled; settled = []; for (const resolve of waiting) resolve(); }
      });
    }
  }

  async function processSession(sessionID: string) {
    try {
      const result = await distillSession(deps, sessionID);
      scheduleRetry(sessionID, result);
    } catch (error) {
      logLine("ERROR", `distill of ${sessionID} crashed: ${String(error)}`);
    }
  }

  // Sessions in backoff come back on their own; `failed` ones wait for the CLI.
  function scheduleRetry(sessionID: string, result: SessionResult) {
    if (result.status !== "failed" && result.status !== "waiting") return;
    try {
      const db = openDb();
      try {
        const state = getState(db, sessionID);
        if (state?.status !== "retry" || state.nextTryAt === null) return;
        const timer = setTimeout(() => { timers.delete(timer); trigger(sessionID, false); }, Math.max(0, state.nextTryAt - (deps.now ?? Date.now)()));
        timer.unref?.();
        timers.add(timer);
      } finally {
        db.close();
      }
    } catch (error) {
      logLine("ERROR", `distill: retry schedule failed: ${String(error)}`);
    }
  }
}
