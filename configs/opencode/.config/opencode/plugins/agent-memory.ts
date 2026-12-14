import { Plugin } from "@opencode/plugin";
import { registerAgentMemory } from "./agent-memory/index";

export const AgentMemory = Plugin.define({
  id: "agent-memory",
  async setup(ctx) {
    return registerAgentMemory(ctx);
  },
});

export default AgentMemory;
