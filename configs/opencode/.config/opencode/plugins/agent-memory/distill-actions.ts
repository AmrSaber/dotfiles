import type { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { searchEpisodes } from "./episodes";
import { parseFrontMatter, searchFacts } from "./facts";
import { splitParagraphs } from "./facts-paragraphs";
import { checkPath, editParagraph, writeFact } from "./facts-write";
import { alreadyRecorded, checkChange, PREFERENCES, restatesPreference, type Kind, type SourceScope } from "./distill-validate";
import { logLine } from "./log";
import { search } from "./search";
import { clip, expandIdentifiers } from "./text";
import { isoDay, isoMinute } from "./time";

const MAX_CHANGES = 4;
const MAX_REMOVES = 2;
export const OBSERVATION_CHARS = 6000;
const PARAGRAPH_VIEW_CHARS = 1200;
const MESSAGE_VIEW_CHARS = 1200;
const SESSION_PAGE = 30;
const MIN_SHARED_WORDS = 2;

export interface FactVerdict {
  kind: string;
  path: string;
  verdict: "write" | "replace" | "remove" | "reject" | "noop";
  reason?: string;
  paragraph?: number;
}

export interface SessionRow {
  id: string;
  seq: number;
  role: string;
  ts: number;
  text: string;
  tools: Array<{ name: string }>;
}

export const SESSION_ROW_COLUMNS = "id, seq, role, ts, text, tools";

export function toSessionRow(row: any): SessionRow {
  return { ...row, tools: JSON.parse(row.tools || "[]") };
}

export interface RunState {
  db: Database;
  sessionID: string;
  root: string;
  today: string;
  scope: SourceScope;
  dryRun: boolean;
  // Paragraph numbers and texts of every file that read_fact showed in full, by path. The only paragraphs an edit may touch.
  read: Map<string, Map<number, string>>;
  applied: number;
  removed: number;
  verdicts: FactVerdict[];
}

export interface ActionOutcome {
  // Shown to the model in the next prompt.
  observation: string;
  // Short result for the trace: `ok: n`, `applied`, or `rejected: <reason>`.
  label: string;
}

const ACTION_TYPES = ["search_facts", "read_fact", "search_memory", "read_session", "write_fact", "replace_fact", "remove_fact", "finish"] as const;

const HINTS: Record<string, string> = {
  not_read_in_this_run: "Call read_fact on this path first, then use the paragraph number it shows.",
  stale_paragraph: "The paragraph changed after you read it. Call read_fact again.",
  ambiguous_paragraph: "The same text appears twice. Call read_fact again and pick one.",
  heading_not_editable: "Headings stay as they are. Edit the paragraphs under them.",
  would_empty_file: "A file keeps at least one paragraph.",
  change_cap_reached: "No more fact changes in this run. Call finish.",
  remove_cap_reached: "No more removals in this run.",
  source_outside_new_messages: "Cite only message ids from the NEW excerpt.",
  source_in_context_only: "Cite only message ids from the NEW excerpt, not the CONTEXT ONLY ones.",
  source_is_not_a_user_message: "A decision or preference must cite a user message.",
  source_unrelated_to_paragraph: "The cited messages do not talk about this paragraph. Cite the NEW message whose text states the new fact (an assistant message is fine for knowledge), or leave the paragraph.",
  single_paragraph_only: "Send one paragraph without blank lines.",
  text_has_heading: "Send the statement only, without a heading line.",
  duplicate_of_existing_preference: "User/preferences.md already says this. Use replace_fact on that paragraph, or skip it.",
};

// ---- entry point: one action ------------------------------------------------------------------------

export async function runAction(state: RunState, action: unknown): Promise<ActionOutcome> {
  const a = (action && typeof action === "object" ? action : {}) as Record<string, any>;
  try {
    switch (a.type) {
      case "search_facts": return searchFactsAction(state, a);
      case "read_fact": return readFactAction(state, a);
      case "search_memory": return searchMemoryAction(state, a);
      case "read_session": return readSessionAction(state, a);
      case "write_fact": return await writeFactAction(state, a);
      case "replace_fact": return await replaceFactAction(state, a);
      case "remove_fact": return await removeFactAction(state, a);
      default: return fail(`unknown_action: ${String(a.type)}. Use one of ${ACTION_TYPES.join(", ")}.`, "unknown_action");
    }
  } catch (error) {
    logLine("ERROR", `distill action ${String(a.type)} failed: ${String(error)}`);
    return fail(`action failed: ${String(error).slice(0, 200)}`, "error");
  }
}

function fail(observation: string, reason: string): ActionOutcome {
  return { observation: `rejected: ${observation}`, label: `rejected: ${reason}` };
}

// ---- reads ------------------------------------------------------------------------------------------

function searchFactsAction(state: RunState, a: Record<string, any>): ActionOutcome {
  const terms = termList(a.terms);
  if (!terms.length) return fail("terms must be a list of 1 to 8 words.", "missing_terms");
  const hits = searchFacts({ terms, limit: 8, root: state.root });
  if (!hits.length) return { observation: "no matches. Try other words, or a shorter word stem.", label: "ok: 0" };
  const lines = hits.map((hit) => `- ${hit.path}${hit.heading ? ` › ${hit.heading}` : ""}: ${clip(hit.snippet, 300)}`);
  return { observation: `${lines.join("\n")}\n(read_fact shows the paragraph numbers.)`, label: `ok: ${hits.length}` };
}

function readFactAction(state: RunState, a: Record<string, any>): ActionOutcome {
  const path = typeof a.path === "string" ? a.path.trim() : "";
  const located = checkPath(state.root, path);
  if (!located.ok || !existsSync(located.absolute)) return fail(`${path || "(no path)"} does not exist. Use a path from the catalogue or search_facts.`, "no_such_file");
  const text = readFileSync(located.absolute, "utf8");
  const paragraphs = splitParagraphs(text);
  const from = Math.max(1, Math.floor(Number(a.from)) || 1);
  const shown = new Map<number, string>();
  const lines = [path, `description: ${parseFrontMatter(text).description ?? "(none)"}`];
  let size = 0;
  let next: number | undefined;
  for (const paragraph of paragraphs.filter((p) => p.ordinal >= from)) {
    const whole = paragraph.text.length <= PARAGRAPH_VIEW_CHARS;
    const sourceLine = /^\[source:[^\]]*\]$/.test(paragraph.text);
    const body = paragraph.heading ? `${paragraph.text} (heading, not editable)` : sourceLine ? `${paragraph.text} (source line of the paragraphs below, not editable)` : whole ? paragraph.text : `${paragraph.text.slice(0, PARAGRAPH_VIEW_CHARS)}… (too long to edit)`;
    const line = `[${paragraph.ordinal}] ${body}`;
    if (size + line.length > OBSERVATION_CHARS) { next = paragraph.ordinal; break; }
    size += line.length + 1;
    lines.push(line);
    if (whole && !paragraph.heading && !sourceLine) shown.set(paragraph.ordinal, paragraph.text);
  }
  if (next !== undefined) lines.push(`… more paragraphs: call read_fact with "from": ${next}`);
  // Reading from the top replaces the old numbers of that file, so a number never points at text from another version.
  const known = from === 1 ? new Map<number, string>() : (state.read.get(path) ?? new Map<number, string>());
  for (const [ordinal, paragraph] of shown) known.set(ordinal, paragraph);
  state.read.set(path, known);
  return { observation: lines.join("\n"), label: `ok: ${paragraphs.length} paragraphs` };
}

function searchMemoryAction(state: RunState, a: Record<string, any>): ActionOutcome {
  const terms = termList(a.terms);
  if (!terms.length) return fail("terms must be a list of 1 to 8 words.", "missing_terms");
  const kinds: string[] = Array.isArray(a.kinds) ? a.kinds : ["episodes", "messages"];
  const lines: string[] = [];
  const base = { terms, excludeSession: state.sessionID, recallOnly: true };
  if (kinds.includes("episodes")) {
    for (const hit of searchEpisodes(state.db, { ...base, limit: 4 })) lines.push(`- episode "${hit.episode?.title}" (${isoDay(hit.ts)}, ${hit.sessionTitle ?? hit.sessionId}): ${clip(hit.snippet, 300)}`);
  }
  if (kinds.includes("messages")) {
    for (const hit of search(state.db, { ...base, limit: 5, perSessionCap: 2 })) lines.push(`- ${hit.role} ${isoDay(hit.ts)} (${hit.sessionTitle ?? hit.sessionId}): ${clip(hit.snippet, 300)}`);
  }
  return { observation: lines.length ? `${lines.join("\n")}\n(Other sessions: evidence only, never a source to cite.)` : "no matches.", label: `ok: ${lines.length}` };
}

function readSessionAction(state: RunState, a: Record<string, any>): ActionOutcome {
  const count = Math.min(SESSION_PAGE, Math.max(1, Math.floor(Number(a.count)) || 10));
  const number = (value: unknown) => (value !== undefined && value !== null && Number.isFinite(Number(value)) ? Number(value) : undefined);
  const after = number(a.after_seq);
  const before = number(a.before_seq) ?? state.scope.fromSeq;
  const rows = (after !== undefined
    ? state.db.query(`SELECT ${SESSION_ROW_COLUMNS} FROM messages WHERE session_id = ? AND seq > ? ORDER BY seq LIMIT ?`).all(state.sessionID, after, count)
    : (state.db.query(`SELECT ${SESSION_ROW_COLUMNS} FROM messages WHERE session_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?`).all(state.sessionID, before, count) as any[]).reverse()) as any[];
  if (!rows.length) return { observation: "no messages in that direction.", label: "ok: 0" };
  const lines: string[] = [];
  let size = 0;
  for (const row of rows) {
    const line = `#${row.seq} ${formatMessage(toSessionRow(row), MESSAGE_VIEW_CHARS)}`;
    if (size + line.length > OBSERVATION_CHARS) break;
    size += line.length + 2;
    lines.push(line);
  }
  return { observation: `${lines.join("\n\n")}\n(Cite only ids of the NEW excerpt.)`, label: `ok: ${lines.length}` };
}

// ---- writes -----------------------------------------------------------------------------------------

async function writeFactAction(state: RunState, a: Record<string, any>): Promise<ActionOutcome> {
  const path = typeof a.path === "string" ? a.path.trim() : "";
  const label = { kind: String(a.kind), path };
  const reject = (reason: string, hint?: string) => rejected(state, label, reason, hint);
  if (state.applied >= MAX_CHANGES) return reject("change_cap_reached");
  if (a.mode !== "append" && a.mode !== "create") return reject("invalid_mode", "mode is append or create.");
  const located = checkPath(state.root, path);
  if (!located.ok) return reject(located.error, located.fix);
  const checked = checkChange(state.db, state.sessionID, state.today, state.scope, { kind: a.kind, text: a.text, sources: a.sources });
  if (!checked.ok) return reject(checked.reason);

  const existing = existsSync(located.absolute) ? readFileSync(located.absolute, "utf8") : undefined;
  if (existing !== undefined && alreadyRecorded(checked.text, existing)) return noop(state, label, "already_recorded");
  if (a.mode === "create" && existing !== undefined) return reject("file_exists", "The file exists. Use append, or replace_fact on a paragraph you read.");
  if (a.mode === "append" && existing === undefined) return reject("file_missing", "The file does not exist. Use create with a description.");
  if (a.mode === "create" && typeof a.description !== "string") return reject("missing_description", 'create needs a description that continues "This fact helps you ...".');
  if (checked.kind === "preference" && restatesPreference(state.root, checked.text)) return reject("duplicate_of_existing_preference");
  if (state.dryRun) return applied(state, { ...label, verdict: "write", reason: `would ${a.mode}` }, `would ${a.mode} ${path}`);

  // The model sometimes copies read_fact's "(heading, not editable)" label into the heading.
  const heading = typeof a.heading === "string" ? a.heading.replace(/\s*\([^()]*not editable\)\s*$/, "").trim() : "";
  const result = await writeFact({
    root: state.root, path, mode: a.mode, content: checked.text, description: typeof a.description === "string" ? a.description : undefined,
    heading: heading || undefined, actor: "distiller", sessionId: state.sessionID, kind: checked.kind,
  });
  if (!result.ok) return reject(result.error, result.fix);
  if (!result.changed) return noop(state, label, "unchanged");
  return applied(state, { ...label, verdict: "write" }, `${a.mode === "create" ? "created" : "appended to"} ${path}`);
}

async function replaceFactAction(state: RunState, a: Record<string, any>): Promise<ActionOutcome> {
  const edit = prepareEdit(state, a);
  if ("observation" in edit) return edit;
  const { path, ordinal, expected, label, kind } = edit;
  const reject = (reason: string, hint?: string) => rejected(state, label, reason, hint);
  if (typeof a.text !== "string" || /\n\s*\n/.test(a.text.trim())) return reject("single_paragraph_only");
  const checked = checkChange(state.db, state.sessionID, state.today, state.scope, { kind, text: a.text, sources: a.sources, noHeadings: true });
  if (!checked.ok) return reject(checked.reason);
  const unrelated = unrelatedSources(state, expected, checked.sources);
  if (unrelated) return reject(unrelated);
  // A bullet stays a bullet, so the list around it keeps its shape.
  const marker = expected.match(/^([-*+])\s/)?.[1];
  const text = marker && !/^([-*+]|\d+[.)])\s/.test(checked.text) ? `${marker} ${checked.text}` : checked.text;
  if (state.dryRun) return applied(state, { ...label, verdict: "replace", paragraph: ordinal, reason: "would replace" }, `would replace paragraph ${ordinal} of ${path}`);

  const result = await editParagraph({ root: state.root, path, op: "replace", paragraph: ordinal, expected, content: text, actor: "distiller", sessionId: state.sessionID, kind });
  if (!result.ok) return failedEdit(state, label, result.error, result.fix);
  consume(state, path, ordinal);
  if (result.before === result.after) return noop(state, label, "unchanged");
  return applied(state, { ...label, verdict: "replace", paragraph: ordinal }, `replaced paragraph ${ordinal} of ${path}`);
}

async function removeFactAction(state: RunState, a: Record<string, any>): Promise<ActionOutcome> {
  const edit = prepareEdit(state, a);
  if ("observation" in edit) return edit;
  const { path, ordinal, expected, label, kind } = edit;
  const reject = (reason: string, hint?: string) => rejected(state, label, reason, hint);
  if (state.removed >= MAX_REMOVES) return reject("remove_cap_reached");
  const reason = typeof a.reason === "string" ? a.reason.trim() : "";
  if (reason.length < 10 || reason.length > 300) return reject("reason_required", "Give the reason in 10 to 300 characters: what the new messages say that makes it false.");
  const checked = checkChange(state.db, state.sessionID, state.today, state.scope, { kind, text: reason, sources: a.sources, noHeadings: true });
  if (!checked.ok) return reject(checked.reason);
  const unrelated = unrelatedSources(state, expected, checked.sources);
  if (unrelated) return reject(unrelated);
  if (state.dryRun) return applied(state, { ...label, verdict: "remove", paragraph: ordinal, reason: "would remove" }, `would remove paragraph ${ordinal} of ${path}`, true);

  const result = await editParagraph({ root: state.root, path, op: "remove", paragraph: ordinal, expected, reason, actor: "distiller", sessionId: state.sessionID, kind });
  if (!result.ok) return failedEdit(state, label, result.error, result.fix);
  consume(state, path, ordinal);
  return applied(state, { ...label, verdict: "remove", paragraph: ordinal }, `removed paragraph ${ordinal} of ${path}`, true);
}

// The checks replace and remove share: the paragraph was shown in full during this run, and the change cap is not used up.
function prepareEdit(state: RunState, a: Record<string, any>) {
  const path = typeof a.path === "string" ? a.path.trim() : "";
  const ordinal = Math.floor(Number(a.paragraph));
  const kind: Kind = path === PREFERENCES ? "preference" : a.kind === "decision" ? "decision" : "knowledge";
  const label = { kind, path };
  const expected = state.read.get(path)?.get(ordinal);
  if (state.applied >= MAX_CHANGES) return rejected(state, label, "change_cap_reached");
  if (expected === undefined) return rejected(state, label, "not_read_in_this_run");
  return { path, ordinal, expected, label, kind };
}

// A change is about what the cited messages say. Without shared words, the citation is a pretext.
function unrelatedSources(state: RunState, paragraph: string, ids: string[]): string | undefined {
  const mine = contentWords(paragraph);
  const cited = new Set(ids.flatMap((id) => [...contentWords((state.db.query("SELECT text FROM messages WHERE id = ?").get(id) as { text: string } | null)?.text ?? "")]));
  let shared = 0;
  for (const word of mine) if (cited.has(word)) shared++;
  return shared >= Math.min(MIN_SHARED_WORDS, mine.size) ? undefined : "source_unrelated_to_paragraph";
}

function contentWords(text: string): Set<string> {
  return new Set(expandIdentifiers(text.replace(/\[source:[^\]]*\]/g, " ")).toLowerCase().match(/[a-z0-9]{4,}/g) ?? []);
}

function consume(state: RunState, path: string, ordinal: number) {
  state.read.get(path)?.delete(ordinal);
}

// A changed file invalidates every number the agent holds for it.
function failedEdit(state: RunState, label: { kind: string; path: string }, error: string, fix: string): ActionOutcome {
  if (error === "stale_paragraph" || error === "ambiguous_paragraph") state.read.delete(label.path);
  return rejected(state, label, error, fix);
}

// ---- verdicts -----------------------------------------------------------------------------------------

function rejected(state: RunState, label: { kind: string; path: string }, reason: string, hint?: string): ActionOutcome {
  logLine("INFO", `distill: dropped ${label.kind} change to ${label.path} of ${state.sessionID}: ${reason}`);
  state.verdicts.push({ ...label, verdict: "reject", reason });
  const advice = hint ?? HINTS[reason];
  return { observation: `rejected: ${reason}${advice ? `. ${advice}` : ""}`, label: `rejected: ${reason.slice(0, 80)}` };
}

function noop(state: RunState, label: { kind: string; path: string }, reason: string): ActionOutcome {
  state.verdicts.push({ ...label, verdict: "noop", reason });
  return { observation: `no change: ${reason}`, label: `noop: ${reason}` };
}

function applied(state: RunState, verdict: FactVerdict, observation: string, removal = false): ActionOutcome {
  state.verdicts.push(verdict);
  state.applied++;
  if (removal) state.removed++;
  return { observation: `ok: ${observation}`, label: verdict.reason ?? "applied" };
}

// ---- formatting ---------------------------------------------------------------------------------------

export function formatMessage(row: SessionRow, limit: number): string {
  const text = row.text.length > limit ? `${row.text.slice(0, limit)}… [clipped]` : row.text;
  const tools = row.tools.length ? `\n  tools called: ${[...new Set(row.tools.map((tool) => tool.name))].join(", ")}` : "";
  return `[${row.id}] ${row.role} ${isoMinute(row.ts)}:\n${text}${tools}`;
}

function termList(value: unknown): string[] {
  return (Array.isArray(value) ? value : []).filter((term): term is string => typeof term === "string" && !!term.trim()).map((term) => term.trim().slice(0, 80)).slice(0, 8);
}
