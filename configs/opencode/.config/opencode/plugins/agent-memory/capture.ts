import type { Plugin } from "@opencode/plugin";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { setMeta, upsertMessages, withDb, writeWithRetry, type MessageInput, type SessionInput } from "./db";
import { isOff } from "./env";
import { subscribeTurnEnds } from "./events";
import { lockWithTimeout, tryLock } from "./lock";
import { logLine } from "./log";
import { lockPath } from "./paths";
import { fromAssistantParts } from "./text";

interface Snapshot {
  session: SessionInput;
  messages: MessageInput[];
}

export interface CaptureOptions {
  retryDelayMs?: number;
}

export async function registerCapture(ctx: Plugin.Context, options: CaptureOptions = {}): Promise<() => Promise<void>> {
  const retryDelayMs = options.retryDelayMs ?? 1000;
  const compactionHook = await ctx.session.hook("compaction", async (event) => {
    if (!isOff("AGENT_MEMORY_CAPTURE")) await capture(ctx, event.sessionID);
  });
  const eventController = new AbortController();
  // The server never publishes session.idle for ordinary turns, so capture on turn-end events.
  const events = subscribeTurnEnds(ctx, eventController.signal, retryDelayMs, async (event) => {
    if (!isOff("AGENT_MEMORY_CAPTURE")) await capture(ctx, event.data.sessionID);
  });

  return async () => {
    eventController.abort();
    await compactionHook.dispose();
    await events;
  };
}

// Every plugin instance (one per location) sees the same turn-end event. One takes a non-blocking flock for the
// session and stores a snapshot. A loser leaves a dirty marker, because the winner might have read the session
// before the loser's event happened. The winner checks the marker after it releases the lock and goes around again.
async function capture(ctx: Plugin.Context, sessionID: string) {
  if (!sessionID) return;
  const lockFile = lockPath(`capture-${sessionID}.lock`);
  const markerFile = lockPath(`capture-${sessionID}.dirty`);
  let release = tryLock(lockFile);
  if (!release) {
    // The second attempt covers a winner that released between the first attempt and the marker.
    markDirty(markerFile);
    release = tryLock(lockFile);
    if (!release) return;
  }
  for (;;) {
    rmSync(markerFile, { force: true });
    try {
      await snapshotAndStore(ctx, sessionID);
    } catch (error) {
      // Capture failures must not disrupt the session.
      logLine("ERROR", `capture of ${sessionID} failed: ${String(error)}`);
    }
    release();
    if (!existsSync(markerFile)) return;
    release = tryLock(lockFile);
    if (!release) return;
  }
}

function markDirty(markerFile: string) {
  try {
    mkdirSync(dirname(markerFile), { recursive: true });
    writeFileSync(markerFile, "");
  } catch (error) {
    logLine("ERROR", `capture marker failed: ${String(error)}`);
  }
}

// Store the session's latest state before returning. The distiller needs this because a turn-end event can reach it
// before the capture of that turn finishes. It waits for a capture in progress, so it reads state at least as new as
// that capture's. Without the lock after the timeout, the idempotent upsert still stores a correct snapshot.
export async function captureNow(ctx: Plugin.Context, sessionID: string) {
  const release = await lockWithTimeout(lockPath(`capture-${sessionID}.lock`));
  try {
    await snapshotAndStore(ctx, sessionID);
  } finally {
    release?.();
  }
}

async function snapshotAndStore(ctx: Plugin.Context, sessionID: string) {
  const snapshot = await buildSnapshot(ctx, sessionID);
  // A lost write heals itself: every snapshot holds the full session and the upsert is idempotent, so the next
  // capture of the session stores whatever this one missed.
  if (snapshot.messages.length) await writeWithRetry(`storing ${sessionID}`, () => writeSnapshot(snapshot));
}

async function buildSnapshot(ctx: Plugin.Context, sessionID: string): Promise<Snapshot> {
  const messages = await ctx.session.context({ sessionID });
  const info: any = await ctx.session.get({ sessionID }).catch((error: unknown) => {
    logLine("ERROR", `session.get ${sessionID} failed: ${String(error)}`);
    return undefined;
  });
  const out: Snapshot["messages"] = [];
  for (const message of messages as any[]) {
    if (message.type === "user") {
      const text = String(message.text ?? "").trim();
      if (text) out.push({ id: message.id, role: "user", ts: toMs(message.time?.created), text });
    } else if (message.type === "assistant") {
      const { text, tools } = fromAssistantParts(message.content);
      if (text || tools.length) out.push({ id: message.id, role: "assistant", ts: toMs(message.time?.created), text, tools });
    }
  }
  return {
    session: {
      id: sessionID,
      title: info?.title ?? null,
      directory: info?.location?.directory ?? info?.directory ?? null,
      parentId: info?.parentID ?? null,
      createdAt: info ? toMs(info.time?.created) : null,
      updatedAt: info ? toMs(info.time?.updated) : null,
    },
    messages: out,
  };
}

// Message times arrive as numbers, Dates, or date-time objects depending on the client layer.
function toMs(value: unknown): number {
  if (typeof value === "number") return value;
  if (value instanceof Date) return value.getTime();
  if (typeof value === "string") return Date.parse(value) || 0;
  const epoch = (value as any)?.epochMilliseconds ?? (value as any)?.epochMillis;
  return typeof epoch === "number" ? epoch : 0;
}

// This runs synchronously inside the shared server, so a locked database must delay it only briefly.
function writeSnapshot(snapshot: Snapshot) {
  withDb((db) => db.transaction(() => {
    upsertMessages(db, snapshot.session, snapshot.messages);
    setMeta(db, "last_capture_at", new Date().toISOString());
  }).immediate(), { busyTimeoutMs: 250 });
}
