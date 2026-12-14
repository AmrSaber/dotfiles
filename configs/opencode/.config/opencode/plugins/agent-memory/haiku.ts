import type { Plugin } from "@opencode/plugin";
import { resolveFastModel, type ModelRef } from "./model";

export interface RecallQuery {
  skip: boolean;
  fts: string[];
  semantic: string;
  // Message IDs of previous hits to keep, or "all". Validated against the stored list by the caller.
  keep: string[] | "all";
}

export interface HistoryMessage {
  role: string;
  text: string;
}

export interface PreviousHit {
  messageId: string;
  date: string;
  role: string;
  title: string;
  snippet: string;
}

const INSTRUCTIONS =
  "You are a memory-recall worker for an AI coding agent. The user just sent a message. " +
  "Decide whether past conversations (other sessions) could contain context that helps, and write search queries for a memory index. " +
  "Reply ONLY compact JSON, no prose: {skip:bool, fts:[up to 6 keywords or short exact phrases likely to appear verbatim in relevant past messages: " +
  "project names, identifiers, filenames, rare terms, likely synonyms], keep:[messageIds of previous hits still relevant]}. " +
  "skip=true if the message is a plain acknowledgement/continuation needing no new lookup: the current recalled context then stays exactly as it is. " +
  "If the topic changed and nothing previous applies, use keep:[] and write new queries.";

const PREVIOUS_RULES =
  "PREVIOUS RECALLED CONTEXT (currently in the agent's instructions):\n{previous}\n" +
  "You may keep any of it that is still relevant to the new message: list those messageIds in keep, or use keep:\"all\". " +
  "Kept hits stay in the agent's instructions and are merged with the results of your new queries. " +
  "If the topic changed, keep is empty. Do not rewrite or summarize previous hits.";

const HISTORY_CHARS = 400;
const MESSAGE_CHARS = 1500;
const PREVIOUS_SNIPPET_CHARS = 200;

export function buildPrompt(history: HistoryMessage[], message: string, previous: PreviousHit[] = [], prefetch = false): string {
  const recent = history.map((m) => `[${m.role}] ${clip(m.text, HISTORY_CHARS)}`).join("\n");
  const note = prefetch
    ? "The turn above just finished and the user's next message is unknown. Write queries for the topic they will most likely continue with."
    : "";
  const before = previous.map((hit) =>
    `- ${hit.messageId} [${hit.date}] ${hit.role} in "${hit.title}": ${clip(hit.snippet, PREVIOUS_SNIPPET_CHARS)}`).join("\n");
  return [
    INSTRUCTIONS,
    previous.length ? PREVIOUS_RULES.replace("{previous}", before) : "",
    recent ? `Recent conversation (oldest first):\n${recent}` : "",
    note,
    prefetch ? "" : `New user message:\n${clip(message, MESSAGE_CHARS)}`,
  ].filter(Boolean).join("\n\n");
}

// Models wrap JSON in fences or prose, so parse the outermost braces.
export function parseRecallJson(text: string): RecallQuery | undefined {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    const value = JSON.parse(text.slice(start, end + 1));
    if (!value || typeof value !== "object") return undefined;
    const fts = (Array.isArray(value.fts) ? value.fts : [])
      .filter((term: unknown): term is string => typeof term === "string")
      .map((term: string) => term.trim())
      .filter((term: string) => term && term.length <= 80);
    return {
      skip: value.skip === true,
      fts: [...new Set<string>(fts)].slice(0, 6),
      semantic: typeof value.semantic === "string" ? value.semantic : "",
      keep: value.keep === "all" ? "all" : (Array.isArray(value.keep) ? value.keep : []).filter((id: unknown): id is string => typeof id === "string"),
    };
  } catch {
    return undefined;
  }
}

// The client returns `{ text }`; accept `{ data: { text } }` too in case a layer wraps it.
export async function generateText(ctx: Plugin.Context, model: ModelRef, prompt: string, signal: AbortSignal): Promise<string> {
  const result: any = await (ctx as any).experimental.generate.text({ model, prompt }, { signal });
  const text = result?.data?.text ?? result?.text;
  if (typeof text !== "string") throw new Error("generate.text returned no text");
  return text;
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
