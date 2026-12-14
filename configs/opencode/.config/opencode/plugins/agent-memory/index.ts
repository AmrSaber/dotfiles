import type { Plugin } from "@opencode/plugin";
import { registerCapture } from "./capture";
import { registerRecall } from "./recall";
import { registerTools } from "./tools";

export async function registerAgentMemory(ctx: Plugin.Context): Promise<() => Promise<void>> {
  const cleanups: Array<() => Promise<void>> = [];
  try {
    cleanups.push(await registerCapture(ctx));
    cleanups.push(await registerRecall(ctx));
    const tools = await registerTools(ctx);
    cleanups.push(() => tools.dispose());
  } catch (error) {
    await Promise.allSettled(cleanups.map((stop) => stop()));
    throw error;
  }
  return async () => {
    await Promise.all(cleanups.map((stop) => stop()));
  };
}
