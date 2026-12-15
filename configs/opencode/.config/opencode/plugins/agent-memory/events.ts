import type { Plugin } from "@opencode/plugin";
import { logLine } from "./log";

export type TurnEndType = "session.execution.succeeded" | "session.execution.interrupted" | "session.execution.failed";
export type ActivityType = "session.execution.started" | "session.tool.called" | "session.tool.success" | "session.tool.failed";

export function subscribeTurnEnds(
  ctx: Plugin.Context,
  signal: AbortSignal,
  retryDelayMs: number,
  handler: (event: { type: TurnEndType; data: { sessionID: string } }) => Promise<void> | void,
) {
  return subscribeEvents(ctx, ["session.execution.succeeded", "session.execution.interrupted", "session.execution.failed"], signal, retryDelayMs, handler);
}

// The event stream is volatile, so resubscribe with backoff until the signal aborts.
export async function subscribeEvents<Type extends string>(
  ctx: Plugin.Context,
  types: Type[],
  signal: AbortSignal,
  retryDelayMs: number,
  handler: (event: { type: Type; data: { sessionID: string } }) => Promise<void> | void,
) {
  let delay = retryDelayMs;
  while (!signal.aborted) {
    try {
      for await (const event of ctx.event.subscribe({ types: types as any, signal })) {
        delay = retryDelayMs;
        await handler(event as any);
      }
      if (!signal.aborted) logLine("ERROR", "event stream ended");
    } catch (error) {
      if (!signal.aborted) logLine("ERROR", `event stream failed: ${String(error)}`);
    }
    await sleep(delay, signal);
    delay = Math.min(delay * 2, 60_000);
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

export function isDisabled(value: string | undefined): boolean {
  return ["false", "0", "no"].includes(value?.trim().toLowerCase() ?? "");
}
