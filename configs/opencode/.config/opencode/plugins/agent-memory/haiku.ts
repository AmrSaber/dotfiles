import type { Plugin } from "@opencode/plugin";
import { resolveFastModel, type ModelRef } from "./model";

export interface RecallQuery {
  skip: boolean;
  fts: string[];
}

export interface HistoryMessage {
  role: string;
  text: string;
}

// One finding the session already holds, as the query step sees it.
export interface LedgerEntry {
  id: string;
  date: string;
  kind: "fact" | "episode" | "message";
  title: string;
  snippet: string;
}

const INSTRUCTIONS =
  "You are a memory-recall worker for an AI coding agent. Findings from past sessions and from the facts notes can be added to the conversation. " +
  "Based on the current conversation and on what has already been fetched (listed below, if anything), decide what ADDITIONAL information we need to fetch, " +
  "and write search queries for a memory index. Ask only for what is still missing: never repeat a topic that the fetched items already cover. " +
  'Reply ONLY strict JSON with double-quoted keys, no prose: {"skip":false,"fts":["up to 6 keywords or short exact phrases likely to appear verbatim in relevant past messages: ' +
  'project names, identifiers, filenames, rare terms, likely synonyms"]}. A phrase must match exactly, so prefer single words and use a phrase only for a distinctive one. ' +
  'Use "skip":true if the message is a plain acknowledgement or continuation, or if nothing more is needed.';

const FETCHED_RULES =
  "ALREADY FETCHED (these are already in the conversation, newest last):\n{ledger}";

const HISTORY_CHARS = 400;
const MESSAGE_CHARS = 1500;
const LEDGER_SNIPPET_CHARS = 120;
const LEDGER_ENTRIES = 20;

export function buildPrompt(history: HistoryMessage[], message: string, ledger: LedgerEntry[] = [], prefetch = false): string {
  const recent = history.map((m) => `[${m.role}] ${clip(m.text, HISTORY_CHARS)}`).join("\n");
  const note = prefetch
    ? "The turn above just finished and the user's next message is unknown. Write queries for the topic they will most likely continue with."
    : "";
  const fetched = ledger.slice(-LEDGER_ENTRIES).map((entry) =>
    `- ${entry.id} [${entry.date}] ${entry.kind} "${clip(entry.title, 60)}": ${clip(entry.snippet, LEDGER_SNIPPET_CHARS)}`).join("\n");
  return [
    INSTRUCTIONS,
    ledger.length ? FETCHED_RULES.replace("{ledger}", fetched) : "",
    recent ? `Recent conversation (oldest first):\n${recent}` : "",
    note,
    prefetch ? "" : `New user message:\n${clip(message, MESSAGE_CHARS)}`,
  ].filter(Boolean).join("\n\n");
}

// Models sometimes echo a schema written without quotes ({skip:true}); accept bare keys but nothing else loose.
function parseLooseJson(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return JSON.parse(text.replace(/([{,]\s*)([A-Za-z_][A-Za-z0-9_]*)\s*:/g, '$1"$2":'));
  }
}

// Models wrap JSON in fences or prose, so parse the outermost braces.
export function parseRecallJson(text: string): RecallQuery | undefined {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    const value = parseLooseJson(text.slice(start, end + 1));
    if (!value || typeof value !== "object") return undefined;
    const fts = (Array.isArray(value.fts) ? value.fts : [])
      .filter((term: unknown): term is string => typeof term === "string")
      .map((term: string) => term.trim())
      .filter((term: string) => term && term.length <= 80);
    return { skip: value.skip === true, fts: [...new Set<string>(fts)].slice(0, 6) };
  } catch {
    return undefined;
  }
}

// The client returns `{ text }`; accept `{ data: { text } }` too in case a layer wraps it.
export async function generateText(ctx: Plugin.Context, model: ModelRef, prompt: string, signal: AbortSignal): Promise<string> {
  const result: any = await generateWithSettle(ctx, model, prompt, signal);
  const text = result?.data?.text ?? result?.text;
  if (typeof text !== "string") throw new Error("generate.text returned no text");
  return text;
}

// A location's providers load lazily, so the first call after a restart can see no models yet.
// Wait for the model list to settle once instead of spending a retry attempt on a startup race.
async function generateWithSettle(ctx: Plugin.Context, model: ModelRef, prompt: string, signal: AbortSignal): Promise<any> {
  const call = () => (ctx as any).experimental.generate.text({ model, prompt }, { signal });
  try {
    return await call();
  } catch (error) {
    if (!/Model not found/i.test(String((error as any)?.message ?? error))) throw error;
    for (let i = 0; i < 10 && !signal.aborted; i++) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      const models: any = await (ctx as any).model.list().catch(() => []);
      const list = Array.isArray(models) ? models : (models?.data ?? []);
      if (list.some((m: any) => (m.id ?? m.modelID) === model.id)) return call();
    }
    throw error;
  }
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

// For the CLI, which has no plugin context: the same endpoint through the `opencode api` command.
export async function generateViaCli(prompt: string, signal: AbortSignal): Promise<string> {
  const proc = Bun.spawn(["opencode", "api", "post", "/api/experimental/generate/text", "--data", JSON.stringify({ model: resolveFastModel(), prompt })], {
    stdout: "pipe", stderr: "pipe", signal,
  });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  if (await proc.exited !== 0) throw new Error(`opencode api failed: ${err.slice(0, 200)}`);
  const body = JSON.parse(out);
  const text = body?.data?.text ?? body?.text;
  if (typeof text !== "string") throw new Error("generate.text returned no text");
  return text;
}
