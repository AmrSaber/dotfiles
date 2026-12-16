import type { Plugin } from "@opencode/plugin";
import { registerCapture } from "./capture";
import { isOff } from "./env";
import { registerDistill } from "./distill-triggers";
import { factsDirectory, listFacts } from "./facts";
import { agentInstructions, renderCatalogue } from "./facts-rules";
import { logLine } from "./log";
import { closeOps, opsHandle } from "./ops-db";
import { registerRecall } from "./recall";
import { registerTools } from "./tools";

export async function registerAgentMemory(ctx: Plugin.Context): Promise<() => Promise<void>> {
  const cleanups: Array<() => Promise<void>> = [];
  try {
    // Open (and migrate) ops.db now, so `doctor` finds the log table right after a restart, not after the first log write.
    opsHandle();
    cleanups.push(async () => closeOps());
    cleanups.push(await registerCapture(ctx));
    cleanups.push(await registerRecall(ctx));
    const distill = await registerDistill(ctx);
    cleanups.push(() => distill.dispose());
    const tools = await registerTools(ctx);
    cleanups.push(() => tools.dispose());
    const facts = await ctx.session.hook("context", (event) => injectFacts(event.system));
    cleanups.push(() => facts.dispose());
  } catch (error) {
    await Promise.allSettled(cleanups.map((stop) => stop()));
    throw error;
  }
  return async () => {
    await Promise.all(cleanups.map((stop) => stop()));
  };
}

// On by default; AGENT_MEMORY_FACTS=off|0|no turns it off. This replaces the organic-facts plugin.
export function injectFacts(system: Array<{ type: "text"; text: string }>) {
  if (isOff("AGENT_MEMORY_FACTS")) return;
  try {
    system.push({ type: "text", text: agentInstructions() });
    const root = factsDirectory();
    system.push({ type: "text", text: renderCatalogue(root, listFacts(root)) });
  } catch (error) {
    logLine("ERROR", `facts context failed: ${String(error)}`);
  }
}
