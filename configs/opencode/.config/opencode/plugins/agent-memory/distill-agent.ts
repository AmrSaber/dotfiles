import type { Database } from "bun:sqlite";
import { clip, OBSERVATION_CHARS, runAction, type FactVerdict, type RunState } from "./distill-actions";
import { buildDistillPrompt, buildRepairPrompt } from "./distill-prompt";
import type { SourceScope } from "./distill-validate";
import type { EpisodeInput } from "./episodes";

export const MAX_STEPS = 8;
export const MAX_ACTIONS_PER_STEP = 6;
export const PROMPT_BUDGET_CHARS = 60_000;
export const TRACE_CHARS = 20_000;
export const CALL_TIMEOUT_MS = 60_000;
export const RUN_TIMEOUT_MS = 180_000;
const MAX_EPISODES = 4;
const MAX_REPAIRS = 2;
const ACTION_ECHO_CHARS = 700;

export interface AgentInput {
  db: Database;
  sessionID: string;
  sessionTitle: string | null;
  root: string;
  today: string;
  scope: SourceScope;
  // The new messages: formatted text and the rows it came from.
  excerpt: { text: string; ids: string[] };
  context: { text: string };
  catalogue: string;
  snippets: string;
  dryRun: boolean;
  generate: (prompt: string, signal: AbortSignal) => Promise<string>;
  now: () => number;
  callTimeoutMs?: number;
  runTimeoutMs?: number;
  signal?: AbortSignal;
}

export interface AgentResult {
  episodes: EpisodeInput[];
  verdicts: FactVerdict[];
  steps: number;
  modelCalls: number;
  modelMs: number;
  promptChars: number;
  actions: Record<string, number>;
  // Compact JSON of every step: the actions and their outcomes.
  trace: string;
  note: string;
}

interface Step {
  actions: any[];
  observations: string[];
  trimmed: boolean;
}

// Run the loop for one chunk. Throws when the run cannot end with `finish`: parse failures, the step cap, a timeout or an abort.
export async function runAgent(input: AgentInput): Promise<AgentResult> {
  const state: RunState = {
    db: input.db, sessionID: input.sessionID, root: input.root, today: input.today, scope: input.scope, dryRun: input.dryRun,
    read: new Map(), applied: 0, removed: 0, verdicts: [],
  };
  const runSignal = AbortSignal.any([AbortSignal.timeout(input.runTimeoutMs ?? RUN_TIMEOUT_MS), ...(input.signal ? [input.signal] : [])]);
  const steps: Step[] = [];
  const trace: any[] = [];
  const counts: Record<string, number> = {};
  let modelCalls = 0;
  let modelMs = 0;
  let promptChars = 0;
  let repairs = 0;

  const call = async (prompt: string): Promise<string> => {
    modelCalls++;
    promptChars += prompt.length;
    const started = input.now();
    try {
      return await input.generate(prompt, AbortSignal.any([AbortSignal.timeout(input.callTimeoutMs ?? CALL_TIMEOUT_MS), runSignal]));
    } catch (error) {
      if (input.signal?.aborted) throw new Error("distill aborted");
      if (runSignal.aborted) throw new Error(`distill run timed out after ${Math.round((input.runTimeoutMs ?? RUN_TIMEOUT_MS) / 1000)} s`);
      throw error;
    } finally {
      modelMs += input.now() - started;
    }
  };

  while (steps.length < MAX_STEPS) {
    const prompt = buildPrompt(input, steps);
    let reply = await call(prompt);
    let parsed = parseActions(reply);
    if (!parsed.ok) {
      if (repairs++ >= MAX_REPAIRS) throw new Error(`unparseable distiller reply: ${parsed.error}`);
      reply = await call(buildRepairPrompt(prompt, reply, parsed.error));
      parsed = parseActions(reply);
      if (!parsed.ok) throw new Error(`unparseable distiller reply: ${parsed.error}`);
    }

    const step: Step = { actions: parsed.actions.slice(0, MAX_ACTIONS_PER_STEP), observations: [], trimmed: false };
    const entry: any = { s: steps.length + 1, a: [] };
    const rejectedBefore = state.verdicts.filter((v) => v.verdict === "reject").length;
    let finish: Record<string, any> | undefined;
    for (const action of step.actions) {
      if (runSignal.aborted) throw new Error(input.signal?.aborted ? "distill aborted" : "distill run timed out");
      const type = String(action?.type);
      counts[type] = (counts[type] ?? 0) + 1;
      if (type === "finish") { finish = action; break; }
      const outcome = await runAction(state, action);
      step.observations.push(outcome.observation);
      entry.a.push(traceAction(action, outcome.label));
    }
    if (parsed.actions.length > MAX_ACTIONS_PER_STEP) step.observations.push(`ignored: only the first ${MAX_ACTIONS_PER_STEP} actions of a reply run.`);
    steps.push(step);
    trace.push(entry);

    if (!finish) continue;
    const rejected = state.verdicts.filter((v) => v.verdict === "reject").length > rejectedBefore;
    if (rejected && steps.length < MAX_STEPS) {
      step.observations.push("finish ignored: a change in this reply was rejected. Fix it or drop it, then send finish.");
      entry.a.push({ t: "finish", o: "deferred: rejected changes" });
      continue;
    }
    const episodes = normalizeEpisodes(finish.episodes, input.excerpt.ids, input.scope.contextIds);
    const note = typeof finish.note === "string" ? clip(finish.note, 300) : "";
    entry.a.push({ t: "finish", o: `ok: ${episodes.length} episodes`, ...(note ? { x: clip(note, 160) } : {}) });
    return {
      episodes, verdicts: state.verdicts, steps: steps.length, modelCalls, modelMs, promptChars, actions: counts, trace: serializeTrace(trace), note,
    };
  }
  throw new Error(`distiller did not finish within ${MAX_STEPS} steps`);
}

// ---- prompt -------------------------------------------------------------------------------------------

// Oldest observations go first when the prompt outgrows the budget.
function buildPrompt(input: AgentInput, steps: Step[]): string {
  const build = () => buildDistillPrompt({
    sessionId: input.sessionID, sessionTitle: input.sessionTitle, today: input.today, catalogue: input.catalogue, snippets: input.snippets,
    excerpt: input.excerpt.text, context: input.context.text, log: renderLog(steps), stepsLeft: MAX_STEPS - steps.length,
  });
  let prompt = build();
  for (const step of steps) {
    if (prompt.length <= PROMPT_BUDGET_CHARS) break;
    step.trimmed = true;
    prompt = build();
  }
  return prompt;
}

function renderLog(steps: Step[]): string {
  return steps.map((step, i) => {
    const echoed = step.actions.map((action) => clip(JSON.stringify(action), ACTION_ECHO_CHARS));
    const results = step.trimmed
      ? ["[results trimmed to keep the prompt small]"]
      : step.observations.map((observation, n) => `${n + 1}. ${observation.slice(0, OBSERVATION_CHARS)}`);
    return `## Step ${i + 1}\nYour actions: ${echoed.join(" ")}\nResults:\n${results.join("\n")}`;
  }).join("\n\n");
}

// ---- reply parsing ------------------------------------------------------------------------------------

type Parsed = { ok: true; actions: any[] } | { ok: false; error: string };

// Models wrap the JSON in fences or prose, and sometimes drop the quotes around keys.
export function parseActions(text: string): Parsed {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return { ok: false, error: "no JSON object found" };
  let value: any;
  try {
    value = parseLoose(text.slice(start, end + 1));
  } catch (error) {
    return { ok: false, error: `invalid JSON (${String((error as Error).message).slice(0, 120)})` };
  }
  if (value && typeof value === "object" && typeof value.type === "string") value = { actions: [value] };
  if (!value || !Array.isArray(value.actions) || !value.actions.length) return { ok: false, error: 'the object needs a non-empty "actions" list' };
  return { ok: true, actions: value.actions };
}

function parseLoose(text: string): any {
  try {
    return JSON.parse(text);
  } catch (first) {
    try {
      return JSON.parse(text.replace(/([{,]\s*)([A-Za-z_][A-Za-z0-9_]*)\s*:/g, '$1"$2":'));
    } catch {
      throw first;
    }
  }
}

// ---- episodes -----------------------------------------------------------------------------------------

// Keep the ids that belong to the chunk. An episode that cited only context still needs a pointer into its own messages.
function normalizeEpisodes(value: unknown, chunkIds: string[], contextIds: Set<string>): EpisodeInput[] {
  const strings = (list: unknown) => (Array.isArray(list) ? list : []).filter((item): item is string => typeof item === "string" && !!item.trim()).map((item) => item.trim());
  const own = new Set(chunkIds);
  return (Array.isArray(value) ? value : [])
    .filter((e: any) => e && typeof e.title === "string" && e.title.trim() && typeof e.summary === "string" && e.summary.trim())
    .slice(0, MAX_EPISODES)
    .map((e: any) => {
      const cited = strings(e.message_ids);
      const ids = cited.filter((id) => own.has(id)).slice(0, 6);
      const fallback = !ids.length && cited.some((id) => contextIds.has(id));
      return {
        title: e.title.trim().slice(0, 120), summary: e.summary.trim(), keywords: strings(e.keywords).slice(0, 16),
        messageIds: fallback ? [...new Set([chunkIds[0], chunkIds.at(-1)!])] : ids,
      };
    });
}

// ---- trace --------------------------------------------------------------------------------------------

function traceAction(action: any, outcome: string) {
  const entry: Record<string, unknown> = { t: String(action?.type), o: outcome };
  if (typeof action?.path === "string") entry.p = action.path;
  if (action?.paragraph !== undefined) entry.n = action.paragraph;
  if (Array.isArray(action?.terms)) entry.q = clip(action.terms.join(" "), 80);
  if (Array.isArray(action?.sources)) entry.m = action.sources.slice(0, 4);
  const text = action?.text ?? action?.reason;
  if (typeof text === "string") entry.x = clip(text, 160);
  return entry;
}

// The log row keeps at most TRACE_CHARS: first drop the texts, then the last steps.
export function serializeTrace(trace: any[]): string {
  let text = JSON.stringify(trace);
  if (text.length <= TRACE_CHARS) return text;
  const bare = trace.map((step) => ({ ...step, a: step.a.map(({ x, ...rest }: any) => rest) }));
  text = JSON.stringify(bare);
  while (text.length > TRACE_CHARS && bare.length > 1) {
    bare.pop();
    text = JSON.stringify([...bare, { truncated: true }]);
  }
  return text;
}
