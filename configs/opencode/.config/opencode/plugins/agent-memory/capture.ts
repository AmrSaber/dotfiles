import type { Plugin } from "@opencode/plugin";
import { existsSync } from "node:fs";
import { mkdir, readdir, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { drainSpool, type Snapshot } from "./worker";
import { isDisabled, subscribeTurnEnds } from "./events";
import { logLine } from "./log";
import { tryLock } from "./lock";
import { dataDir, spoolDir } from "./paths";
import { fromAssistantParts } from "./text";

export interface CaptureOptions {
  retryDelayMs?: number;
  // Tests replace the detached process launch.
  launch?: () => Promise<void> | void;
}

export async function registerCapture(ctx: Plugin.Context, options: CaptureOptions = {}): Promise<() => Promise<void>> {
  const retryDelayMs = options.retryDelayMs ?? 1000;
  const launch = options.launch ?? launchDetachedWorker;
  const compactionHook = await ctx.session.hook("compaction", async (event) => {
    if (!isDisabled(process.env.AGENT_MEMORY_CAPTURE)) await capture(event.sessionID);
  });
  const eventController = new AbortController();
  const events = subscribeWithRetry();

  // Leftover snapshots come from a worker that died or a previous run that never launched one.
  if (!isDisabled(process.env.AGENT_MEMORY_CAPTURE) && (await spoolHasFiles())) await launchSafely();

  return async () => {
    eventController.abort();
    await compactionHook.dispose();
    await events;
  };

  // The server never publishes session.idle for ordinary turns, so capture on turn-end events.
  function subscribeWithRetry() {
    return subscribeTurnEnds(ctx, eventController.signal, retryDelayMs, async (event) => {
      if (!isDisabled(process.env.AGENT_MEMORY_CAPTURE)) await capture(event.data.sessionID);
    });
  }

  // Every plugin instance (one per location) sees the same turn-end event. The first takes a
  // non-blocking flock for the session and captures; the rest exit cleanly, because the winner reads the
  // already-final session state.
  async function capture(sessionID: string) {
    if (!sessionID) return;
    const release = tryLock(join(dataDir(), "locks", `capture-${sessionID}.lock`));
    if (!release) return;
    try {
      const snapshot = await buildSnapshot(ctx, sessionID);
      if (!snapshot.messages.length) return;
      await writeSpool(sessionID, snapshot);
      await launchSafely();
    } catch (error) {
      // Capture failures must not disrupt the session.
      logLine("ERROR", `capture of ${sessionID} failed: ${String(error)}`);
    } finally {
      release();
    }
  }

  async function launchSafely() {
    try {
      await launch();
    } catch (error) {
      logLine("ERROR", `worker launch failed: ${String(error)}`);
    }
  }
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

// Spool the session's latest state and drain it into the database in this process, then return.
// The distiller needs this because the usual capture is asynchronous (a detached worker): without it, a turn-end
// event could reach the distiller before the turn's messages are in the database. A busy worker lock only delays
// the drain, so wait for this session's snapshots to disappear from the spool, up to `timeoutMs`.
export async function captureNow(ctx: Plugin.Context, sessionID: string, timeoutMs = 10_000) {
  const snapshot = await buildSnapshot(ctx, sessionID);
  if (!snapshot.messages.length) return;
  await writeSpool(sessionID, snapshot);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    drainSpool();
    if (!(await spoolHasSession(sessionID))) return;
    if (Date.now() >= deadline) {
      logLine("ERROR", `captureNow: spool for ${sessionID} not drained within ${timeoutMs} ms`);
      return;
    }
    await Bun.sleep(100);
  }
}

async function spoolHasSession(sessionID: string): Promise<boolean> {
  try {
    return (await readdir(spoolDir())).some((name) => name.startsWith(`${sessionID}.`) && name.endsWith(".json"));
  } catch {
    return false;
  }
}

// Write to a hidden temp name, then rename, so the worker never reads a partial file.
export async function writeSpool(sessionID: string, snapshot: Snapshot) {
  const dir = spoolDir();
  await mkdir(dir, { recursive: true });
  const stamp = String(Date.now()).padStart(15, "0");
  // Events can arrive in a burst within one millisecond, so the temp name needs its own uniqueness.
  const unique = crypto.randomUUID().slice(0, 8);
  const final = join(dir, `${sessionID}.${stamp}.${unique}.json`);
  const temp = join(dir, `.${sessionID}.${stamp}.${unique}.tmp`);
  await writeFile(temp, JSON.stringify(snapshot), "utf8");
  await rename(temp, final);
}

async function spoolHasFiles(): Promise<boolean> {
  try {
    return (await readdir(spoolDir())).some((name) => name.endsWith(".json"));
  } catch {
    return false;
  }
}

// setsid -f detaches the worker from OpenCode's process group so it survives a restart.
async function launchDetachedWorker() {
  const bun = findBun();
  if (!bun) {
    logLine("ERROR", "bun executable not found; set AGENT_MEMORY_BUN to its path");
    return;
  }
  const worker = join(dirname(fileURLToPath(import.meta.url)), "worker.ts");
  const child = Bun.spawn(["setsid", "-f", bun, worker], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    env: { ...process.env, AGENT_MEMORY_DIR: dataDir() },
  });
  await child.exited;
}

// The service PATH might not include bun, so check the usual install locations too.
function findBun(): string | undefined {
  const candidates = [
    process.env.AGENT_MEMORY_BUN,
    Bun.which("bun"),
    join(homedir(), ".local/share/mise/shims/bun"),
    join(homedir(), ".bun/bin/bun"),
    "/home/linuxbrew/.linuxbrew/bin/bun",
    "/usr/local/bin/bun",
  ];
  return candidates.find((path): path is string => !!path && existsSync(path));
}

// Message times arrive as numbers, Dates, or date-time objects depending on the client layer.
export function toMs(value: unknown): number {
  if (typeof value === "number") return value;
  if (value instanceof Date) return value.getTime();
  if (typeof value === "string") return Date.parse(value) || 0;
  const epoch = (value as any)?.epochMilliseconds ?? (value as any)?.epochMillis;
  return typeof epoch === "number" ? epoch : 0;
}
