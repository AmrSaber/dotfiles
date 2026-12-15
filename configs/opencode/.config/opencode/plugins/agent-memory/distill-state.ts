import type { Database } from "bun:sqlite";
import { writeOps } from "./ops-db";

export type DistillStatus = "ok" | "retry" | "failed" | "skipped";

export interface DistillState {
  sessionId: string;
  lastSeq: number;
  dirty: boolean;
  status: DistillStatus | null;
  attempts: number;
  error: string | null;
  nextTryAt: number | null;
}

// Delay before retry 1 to 5; the failure after the fifth retry parks the session as `failed`.
export const BACKOFF_MS = [30_000, 120_000, 600_000, 3_600_000, 21_600_000];
export const DAY_MS = 86_400_000;

export function maxAgeDays(): number {
  const value = Number(process.env.AGENT_MEMORY_DISTILL_MAX_AGE_DAYS);
  return Number.isFinite(value) && value > 0 ? value : 30;
}

export function ensureState(db: Database, sessionId: string): DistillState {
  db.query("INSERT OR IGNORE INTO distill_state(session_id, last_seq, updated_at) VALUES (?, 0, ?)").run(sessionId, Date.now());
  return getState(db, sessionId)!;
}

export function getState(db: Database, sessionId: string): DistillState | undefined {
  const row = db.query("SELECT * FROM distill_state WHERE session_id = ?").get(sessionId) as any;
  return !row ? undefined : {
    sessionId: row.session_id, lastSeq: row.last_seq, dirty: row.dirty === 1, status: row.status, attempts: row.attempts,
    error: row.error, nextTryAt: row.next_try_at,
  };
}

// Set before trying the lock, so a holder that checks after releasing cannot miss it.
export function markDirty(db: Database, sessionId: string) {
  db.query(`
    INSERT INTO distill_state(session_id, last_seq, dirty, updated_at) VALUES (?, 0, 1, ?)
    ON CONFLICT(session_id) DO UPDATE SET dirty = 1
  `).run(sessionId, Date.now());
}

export function clearDirty(db: Database, sessionId: string) {
  db.query("UPDATE distill_state SET dirty = 0 WHERE session_id = ?").run(sessionId);
}

export function maxSeq(db: Database, sessionId: string): number {
  return (db.query("SELECT COALESCE(MAX(seq), 0) AS n FROM messages WHERE session_id = ?").get(sessionId) as { n: number }).n;
}

// Record a failure and schedule the next attempt. Returns the new state.
export function recordFailure(db: Database, sessionId: string, error: string, now: number): DistillState {
  const attempts = ensureState(db, sessionId).attempts + 1;
  const failed = attempts > BACKOFF_MS.length;
  db.query("UPDATE distill_state SET attempts = ?, status = ?, error = ?, next_try_at = ?, updated_at = ? WHERE session_id = ?")
    .run(attempts, failed ? "failed" : "retry", error.slice(0, 500), failed ? null : now + BACKOFF_MS[attempts - 1], now, sessionId);
  return getState(db, sessionId)!;
}

// Skipped sessions move the watermark, so a later opt-in never distills what was said while opted out.
export function recordSkipped(db: Database, sessionId: string, reason: string, seq: number, now: number) {
  ensureState(db, sessionId);
  db.query("UPDATE distill_state SET last_seq = MAX(last_seq, ?), status = 'skipped', error = ?, attempts = 0, next_try_at = NULL, updated_at = ? WHERE session_id = ?")
    .run(seq, reason, now, sessionId);
}

export function resetState(db: Database, sessionId: string) {
  db.query("UPDATE distill_state SET status = NULL, attempts = 0, error = NULL, next_try_at = NULL WHERE session_id = ?").run(sessionId);
}

export interface PendingSession {
  sessionId: string;
  pending: number;
  oldestTs: number;
}

// Sessions with at least two undistilled messages, oldest backlog first. Failed sessions and sessions
// still in backoff are excluded unless `all` is set.
export function pendingSessions(db: Database, now: number, options: { all?: boolean; maxAgeMs?: number } = {}): PendingSession[] {
  const rows = db.query(`
    SELECT session_id, pending, oldest_ts FROM (
      SELECT m.session_id AS session_id,
             SUM(m.seq > COALESCE(d.last_seq, 0)) AS pending,
             MIN(CASE WHEN m.seq > COALESCE(d.last_seq, 0) THEN m.ts END) AS oldest_ts,
             MAX(m.ts) AS last_ts,
             d.status AS status, d.next_try_at AS next_try_at
      FROM messages m LEFT JOIN distill_state d ON d.session_id = m.session_id
      GROUP BY m.session_id
    )
    WHERE pending >= 2 AND last_ts >= ?1
      AND (?2 = 1 OR ((status IS NULL OR status != 'failed') AND (next_try_at IS NULL OR next_try_at <= ?3)))
    ORDER BY oldest_ts
  `).all(now - (options.maxAgeMs ?? maxAgeDays() * DAY_MS), options.all ? 1 : 0, now) as any[];
  return rows.map((row) => ({ sessionId: row.session_id, pending: row.pending, oldestTs: row.oldest_ts }));
}

export const DEFAULT_IDLE_MIN = 30;
export const DEFAULT_TURNS = 5;

function positive(value: string | undefined, fallback: number): number {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

export function idleLimitMs(): number {
  return positive(process.env.AGENT_MEMORY_DISTILL_IDLE_MIN, DEFAULT_IDLE_MIN) * 60_000;
}

export function turnLimit(): number {
  return Math.floor(positive(process.env.AGENT_MEMORY_DISTILL_TURNS, DEFAULT_TURNS));
}

// User messages after the watermark, which count the turns that survive a restart.
export function pendingTurns(db: Database, sessionId: string): number {
  return (db.query(`
    SELECT COUNT(*) AS n FROM messages WHERE session_id = ?1 AND role = 'user' AND seq > COALESCE((SELECT last_seq FROM distill_state WHERE session_id = ?1), 0)
  `).get(sessionId) as { n: number }).n;
}

// The sweep's rule: at least two undistilled messages, and either `turns` user messages since the watermark or no message for `idleMs`.
// Failed sessions and sessions in backoff wait, like in `pendingSessions`.
export function dueSessions(db: Database, now: number, limits: { idleMs: number; turns: number; maxAgeMs?: number }): PendingSession[] {
  const rows = db.query(`
    SELECT session_id, pending, oldest_ts FROM (
      SELECT m.session_id AS session_id,
             SUM(m.seq > COALESCE(d.last_seq, 0)) AS pending,
             SUM(m.seq > COALESCE(d.last_seq, 0) AND m.role = 'user') AS turns,
             MIN(CASE WHEN m.seq > COALESCE(d.last_seq, 0) THEN m.ts END) AS oldest_ts,
             MAX(m.ts) AS last_ts,
             d.status AS status, d.next_try_at AS next_try_at
      FROM messages m LEFT JOIN distill_state d ON d.session_id = m.session_id
      GROUP BY m.session_id
    )
    WHERE pending >= 2 AND last_ts >= ?1 AND (turns >= ?2 OR last_ts <= ?3)
      AND (status IS NULL OR status != 'failed') AND (next_try_at IS NULL OR next_try_at <= ?4)
    ORDER BY oldest_ts
  `).all(now - (limits.maxAgeMs ?? maxAgeDays() * DAY_MS), limits.turns, now - limits.idleMs, now) as any[];
  return rows.map((row) => ({ sessionId: row.session_id, pending: row.pending, oldestTs: row.oldest_ts }));
}

export interface DistillLogRow {
  id: number;
  session_id: string;
  from_seq: number | null;
  to_seq: number | null;
  started_at: number;
  ms: number | null;
  haiku_ms: number | null;
  episodes_n: number;
  facts_written_n: number;
  facts_rejected_n: number;
  facts_by_kind_json: string | null;
  rejections_json: string | null;
  error: string | null;
  steps: number | null;
  model_calls: number | null;
  actions_json: string | null;
  replaced_n: number;
  removed_n: number;
  trace_json: string | null;
}

export interface DistillLogInput {
  sessionId: string;
  fromSeq: number | null;
  toSeq: number | null;
  startedAt: number;
  ms: number;
  haikuMs: number | null;
  episodes: number;
  factsWritten: number;
  factsRejected: number;
  factsByKind: Record<string, number>;
  rejections: unknown[];
  error: string | null;
  steps?: number;
  modelCalls?: number;
  actions?: Record<string, number>;
  replaced?: number;
  removed?: number;
  trace?: string | null;
}

// A failed log write is logged and swallowed: it must never fail a distill run.
export function insertLog(row: DistillLogInput) {
  writeOps("distill_log write", (db) => db.query(`
    INSERT INTO distill_log(session_id, from_seq, to_seq, started_at, ms, haiku_ms, episodes_n, facts_written_n, facts_rejected_n,
      facts_by_kind_json, rejections_json, error, steps, model_calls, actions_json, replaced_n, removed_n, trace_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(row.sessionId, row.fromSeq, row.toSeq, row.startedAt, row.ms, row.haikuMs, row.episodes, row.factsWritten, row.factsRejected,
    JSON.stringify(row.factsByKind), JSON.stringify(row.rejections), row.error, row.steps ?? null, row.modelCalls ?? null,
    row.actions ? JSON.stringify(row.actions) : null, row.replaced ?? 0, row.removed ?? 0, row.trace ?? null));
}

export function recentLog(db: Database | undefined, limit: number): DistillLogRow[] {
  if (!db || !hasTable(db, "distill_log")) return [];
  return db.query("SELECT * FROM distill_log ORDER BY id DESC LIMIT ?").all(limit) as DistillLogRow[];
}

export interface DistillSummary {
  backlog: number;
  retrying: number;
  failed: Array<{ sessionId: string; error: string | null; attempts: number }>;
  episodes: number;
  factsWrittenWeek: number;
  factsReplacedWeek: number;
  factsRemovedWeek: number;
  factsRejectedWeek: number;
  lastErrors: Array<{ at: number; sessionId: string; error: string }>;
}

// `db` is memory.db (state, episodes); `ops` is ops.db (the run log), which can be missing.
export function distillSummary(db: Database, ops: Database | undefined, now = Date.now()): DistillSummary {
  if (!hasTable(db, "distill_state")) {
    return { backlog: 0, retrying: 0, failed: [], episodes: 0, factsWrittenWeek: 0, factsReplacedWeek: 0, factsRemovedWeek: 0, factsRejectedWeek: 0, lastErrors: [] };
  }
  const one = (sql: string, ...params: number[]) => (db.query(sql).get(...params) as { n: number | null }).n ?? 0;
  const logged = ops && hasTable(ops, "distill_log") ? ops : undefined;
  const week = (logged?.query(`
    SELECT SUM(facts_written_n) AS written, SUM(facts_rejected_n) AS rejected, SUM(replaced_n) AS replaced, SUM(removed_n) AS removed FROM distill_log WHERE started_at >= ?
  `).get(now - 7 * DAY_MS) ?? {}) as { written?: number | null; rejected?: number | null; replaced?: number | null; removed?: number | null };
  return {
    backlog: pendingSessions(db, now, { all: true }).length,
    retrying: one("SELECT COUNT(*) AS n FROM distill_state WHERE status = 'retry'"),
    failed: (db.query("SELECT session_id, error, attempts FROM distill_state WHERE status = 'failed' ORDER BY updated_at DESC LIMIT 10").all() as any[])
      .map((row) => ({ sessionId: row.session_id, error: row.error, attempts: row.attempts })),
    episodes: one("SELECT COUNT(*) AS n FROM episodes"),
    factsWrittenWeek: week.written ?? 0,
    factsReplacedWeek: week.replaced ?? 0,
    factsRemovedWeek: week.removed ?? 0,
    factsRejectedWeek: week.rejected ?? 0,
    lastErrors: ((logged?.query("SELECT started_at, session_id, error FROM distill_log WHERE error IS NOT NULL ORDER BY id DESC LIMIT 3").all() ?? []) as any[])
      .map((row) => ({ at: row.started_at, sessionId: row.session_id, error: row.error })),
  };
}

export function distillStatusLines(db: Database, ops: Database | undefined, now = Date.now()): string[] {
  const s = distillSummary(db, ops, now);
  const lines = [
    `distill: ${distillEnabled() ? "enabled" : "disabled (AGENT_MEMORY_DISTILL)"}, ${s.episodes} episodes, backlog ${s.backlog} session(s), ` +
      `${s.retrying} retrying, ${s.failed.length} failed`,
    `facts changed by the distiller, last 7 days: ${s.factsWrittenWeek} written, ${s.factsReplacedWeek} replaced, ${s.factsRemovedWeek} removed, ${s.factsRejectedWeek} rejected`,
  ];
  for (const failed of s.failed) lines.push(`  failed ${failed.sessionId} after ${failed.attempts} attempts: ${failed.error ?? "?"} (retry with: cli.ts distill --session ${failed.sessionId})`);
  for (const error of s.lastErrors) lines.push(`  error ${new Date(error.at).toISOString().slice(0, 19)} ${error.sessionId}: ${error.error.slice(0, 120)}`);
  return lines;
}

export function distillEnabled(): boolean {
  return !["false", "0", "no"].includes(process.env.AGENT_MEMORY_DISTILL?.trim().toLowerCase() ?? "");
}

// One-time warning for the next model call, shared with the recall context hook. The text names where to look.
let pendingWarning: string | undefined;
let warned = false;

export function stageDistillWarning(sessionId: string, error: string, cliPath: string) {
  if (warned) return;
  warned = true;
  pendingWarning =
    `<memory-warning>Automatic memory distillation keeps failing (session ${sessionId}: ${error.slice(0, 120)}). ` +
    `Tell the user once, briefly. Details: ~/.agent-memory/agent-memory.log, or run \`bun ${cliPath} doctor\`.</memory-warning>`;
}

export function takeDistillWarning(): string | undefined {
  const text = pendingWarning;
  pendingWarning = undefined;
  return text;
}

export function resetDistillWarning() {
  pendingWarning = undefined;
  warned = false;
}

function hasTable(db: Database, name: string): boolean {
  return !!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}
