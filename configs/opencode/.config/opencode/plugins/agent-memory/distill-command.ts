import type { Plugin } from "@opencode/plugin";
import { openDb } from "./db";
import { distillSession, skipReason, type SessionResult } from "./distill";
import { distillEnabled } from "./distill-state";
import { pluginDeps } from "./distill-triggers";
import { logLine } from "./log";

// `/memory distill`: start the agent for this session now, ignoring the debounce but not the session lock.
// The command replies at once and posts the outcome when the run ends.
export async function distillCommand(ctx: Plugin.Context, sessionID: string): Promise<void> {
  const say = (text: string) => ctx.session.synthetic({ sessionID, text, resume: false }).catch((error: unknown) => logLine("ERROR", `/memory distill reply failed: ${String(error)}`));
  const refusal = refuse(sessionID);
  if (refusal) return void (await say(refusal));
  await say("Distilling...");
  void run();

  async function run() {
    try {
      // A manual run also retries a session that is waiting in backoff or parked as failed.
      await say(describeResult(await distillSession(pluginDeps(ctx), sessionID, { force: true })));
    } catch (error) {
      logLine("ERROR", `/memory distill of ${sessionID} crashed: ${String(error)}`);
      await say(`Distillation failed: ${String(error).slice(0, 200)}`);
    }
  }
}

function refuse(sessionID: string): string | undefined {
  if (!distillEnabled()) return "Distillation is disabled for the whole plugin (AGENT_MEMORY_DISTILL).";
  const db = openDb();
  try {
    const reason = skipReason(db, sessionID);
    if (reason === "opted_out") return "Distillation is off for this session. Turn it on with `/memory on`.";
    if (reason === "subagent") return "Subagent sessions are not distilled.";
  } finally {
    db.close();
  }
  return undefined;
}

export function describeResult(result: SessionResult): string {
  if (result.status === "busy") return "A distillation is already running for this session. It picks up the new messages when it finishes.";
  if (result.status === "skipped") return `Distillation skipped: ${result.reason}.`;
  if (result.status === "disabled") return "Distillation is disabled for the whole plugin (AGENT_MEMORY_DISTILL).";
  if (result.status === "failed" || result.status === "waiting") return `Distillation failed: ${result.reason ?? "an earlier run failed"}. It retries automatically.`;
  if (!result.runs) return "Nothing new to distill: fewer than 2 new messages.";
  const paths = (verdict: string) => [...new Set(result.changes.filter((change) => change.verdict === verdict).map((change) => change.path))].join(", ");
  const parts = [
    result.episodes ? `${result.episodes} episode${result.episodes === 1 ? "" : "s"}` : "",
    ...(["write", "replace", "remove"] as const).map((verdict) => paths(verdict) && `${{ write: "added to", replace: "replaced in", remove: "removed from" }[verdict]} ${paths(verdict)}`),
  ].filter(Boolean);
  const rejected = result.factsRejected ? ` (${result.factsRejected} change${result.factsRejected === 1 ? "" : "s"} rejected)` : "";
  return parts.length ? `Distilled: ${parts.join("; ")}${rejected}.` : `Nothing to record${rejected}.`;
}
