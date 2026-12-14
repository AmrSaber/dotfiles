// Child process for the distiller race and crash tests. Usage: bun agent-memory-distill-child.ts <sessionId> <mode>
// mode "slow" answers after a delay; "crash" exits right after the answer, before the commit.
import { distillSession } from "../plugins/agent-memory/distill";

const [sessionId, mode] = Bun.argv.slice(2);
let calls = 0;
const result = await distillSession({
  generate: async () => {
    calls++;
    if (mode === "slow") await Bun.sleep(600);
    return process.env.DISTILL_REPLY!;
  },
  beforeCommit: mode === "crash" ? () => { process.exit(137); } : undefined,
}, sessionId);
console.log(JSON.stringify({ status: result.status, runs: result.runs, calls }));
