import type { Plugin } from "@opencode/plugin";
import type { Database } from "bun:sqlite";
import { captureNow } from "./capture";
import { openDb } from "./db";
import { distillSession, type DistillDeps, type SessionResult } from "./distill";
import { distillEnabled, dueSessions, getState, idleLimitMs, pendingTurns, turnLimit } from "./distill-state";
import { subscribeTurnEnds } from "./events";
import { generateText } from "./haiku";
import { logLine } from "./log";
import { resolveFastModel } from "./model";

export interface DistillOptions {
  retryDelayMs?: number;
  sweepIntervalMs?: number;
  generate?: DistillDeps["generate"];
  capture?: DistillDeps["capture"];
  now?: () => number;
  chunkChars?: number;
  timeoutMs?: number;
  runTimeoutMs?: number;
  concurrency?: number;
  sweep?: boolean;
  beforeCommit?: DistillDeps["beforeCommit"];
  // Defaults come from AGENT_MEMORY_DISTILL_IDLE_MIN and AGENT_MEMORY_DISTILL_TURNS.
  idleMs?: number;
  turns?: number;
}

const MAX_QUEUE = 500;

export function distillConcurrency(): number {
  const value = Math.floor(Number(process.env.AGENT_MEMORY_DISTILL_CONCURRENCY));
  return value >= 1 ? Math.min(value, 8) : 2;
}

// The model and capture calls of one plugin instance; `/memory distill` uses them too.
export function pluginDeps(ctx: Plugin.Context): Pick<DistillDeps, "generate" | "capture"> {
  return {
    generate: (prompt, signal) => generateText(ctx, resolveFastModel(), prompt, signal),
    capture: (sessionID) => captureNow(ctx, sessionID),
  };
}

// A session is distilled at the earlier of `turns` agent turns and `idleMs` without a turn end. The sweep applies the same
// rule to the stored messages, so a restart or a failed run loses nothing.
export async function registerDistill(ctx: Plugin.Context, options: DistillOptions = {}): Promise<{ dispose: () => Promise<void>; idle: () => Promise<void> }> {
  const lifetime = new AbortController();
  const now = options.now ?? Date.now;
  const deps: DistillDeps = {
    ...pluginDeps(ctx), ...(options.generate ? { generate: options.generate } : {}), ...(options.capture ? { capture: options.capture } : {}),
    now: options.now, chunkChars: options.chunkChars, timeoutMs: options.timeoutMs, runTimeoutMs: options.runTimeoutMs, signal: lifetime.signal, beforeCommit: options.beforeCommit,
  };
  const concurrency = options.concurrency ?? distillConcurrency();
  const idleMs = () => options.idleMs ?? idleLimitMs();
  const turns = () => options.turns ?? turnLimit();
  // The queue holds session IDs only: bounded, deduplicated, oldest first.
  const queue: string[] = [];
  const running = new Set<string>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  // Turn ends since the session was last queued; the stored count below covers turns from before a restart.
  const turnCounts = new Map<string, number>();
  const idleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  // Sessions that became due while their own run was in progress.
  const again = new Set<string>();
  let reader: Database | undefined;
  let settled: Array<() => void> = [];

  const events = subscribeTurnEnds(ctx, lifetime.signal, options.retryDelayMs ?? 1000, (event) => {
    if (distillEnabled()) onTurnEnd(event.type, event.data.sessionID);
  });
  if (options.sweep !== false) {
    startupSweep();
    // Backoff timers die with the process, so a restart strands sessions that were waiting to retry.
    // Re-sweeping periodically also picks up sessions whose next_try_at has passed and sessions that went idle.
    const interval = setInterval(startupSweep, options.sweepIntervalMs ?? 60_000);
    interval.unref?.();
    lifetime.signal.addEventListener("abort", () => clearInterval(interval), { once: true });
  }

  return {
    idle: () => (active() ? new Promise<void>((resolve) => settled.push(resolve)) : Promise.resolve()),
    dispose: async () => {
      lifetime.abort();
      for (const timer of [...timers, ...idleTimers.values()]) clearTimeout(timer);
      await events;
      reader?.close();
    },
  };

  function active(): boolean {
    return running.size > 0 || queue.length > 0;
  }

  function startupSweep() {
    try {
      const db = openDb();
      try {
        for (const due of dueSessions(db, now(), { idleMs: idleMs(), turns: turns() })) trigger(due.sessionId);
      } finally {
        db.close();
      }
    } catch (error) {
      logLine("ERROR", `distill sweep failed: ${String(error)}`);
    }
  }

  function onTurnEnd(type: string, sessionID: string) {
    if (!sessionID) return;
    armIdleTimer(sessionID);
    if (type !== "session.execution.succeeded") return;
    const count = (turnCounts.get(sessionID) ?? 0) + 1;
    turnCounts.set(sessionID, count);
    // While the session runs, the stored count still includes the turns that run is distilling.
    if (Math.max(count, running.has(sessionID) ? 0 : storedTurns(sessionID)) >= turns()) trigger(sessionID, true);
  }

  function armIdleTimer(sessionID: string) {
    clearTimeout(idleTimers.get(sessionID));
    const timer = setTimeout(() => { idleTimers.delete(sessionID); trigger(sessionID, true); }, idleMs());
    timer.unref?.();
    idleTimers.set(sessionID, timer);
  }

  function storedTurns(sessionID: string): number {
    try {
      reader ??= openDb();
      reader.run("PRAGMA busy_timeout = 250");
      return pendingTurns(reader, sessionID);
    } catch (error) {
      logLine("ERROR", `distill: turn count failed: ${String(error)}`);
      return 0;
    }
  }

  // A run takes the turns and the idle time seen so far. `live` marks a trigger that must not be lost while the session runs.
  function trigger(sessionID: string, live = false) {
    if (!sessionID) return;
    clearTimeout(idleTimers.get(sessionID));
    idleTimers.delete(sessionID);
    turnCounts.delete(sessionID);
    if (running.has(sessionID)) { if (live) again.add(sessionID); return; }
    if (queue.includes(sessionID) || queue.length >= MAX_QUEUE) return;
    queue.push(sessionID);
    pump();
  }

  function pump() {
    while (!lifetime.signal.aborted && running.size < concurrency && queue.length) {
      const sessionID = queue.shift()!;
      running.add(sessionID);
      void processSession(sessionID).finally(() => {
        running.delete(sessionID);
        if (again.delete(sessionID) && !lifetime.signal.aborted) trigger(sessionID, true);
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
        const timer = setTimeout(() => { timers.delete(timer); trigger(sessionID); }, Math.max(0, state.nextTryAt - now()));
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
