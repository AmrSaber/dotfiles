import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { parseFrontMatter, sha } from "./facts";
import { splitParagraphs } from "./facts-paragraphs";
import { lockWithTimeout } from "./lock";
import { appendLog, logLine } from "./log";
import { factsLockPath } from "./paths";

export interface WriteFactInput {
  root: string;
  path: string;
  mode: "create" | "replace" | "append";
  content: string;
  description?: string;
  heading?: string;
  actor: "agent" | "distiller";
  sessionId?: string;
  kind?: "knowledge" | "decision" | "preference";
  // The file's mtime when the caller last read it; a different current mtime means someone else changed it.
  baseMtime?: number;
}

type Rejected = { ok: false; error: string; fix: string };
export type WriteFactResult = { ok: true; path: string; mode: string; changed: boolean; mtime: number; bytes: number } | Rejected;

const SOURCE = /\[source:[^\]\n]*?\d{4}-\d{2}-\d{2}\s*\]/;
const BAD_DESCRIPTION = /^\s*(use when|use this to|read when)\b/i;
const EXCERPT_CHARS = 1000;

const fail = (error: string, fix: string): Rejected => ({ ok: false, error, fix });

export async function writeFact(input: WriteFactInput): Promise<WriteFactResult> {
  const located = checkPath(input.root, input.path);
  if (!located.ok) return located;
  if (!SOURCE.test(input.content)) {
    return fail("The content has no source reference.", "Add `[source: URL, repository path, or message reference, YYYY-MM-DD]` next to the new text. No source means no fact.");
  }
  return underFactsLock(() => apply(input, located.absolute));
}

// One writer at a time: the distiller of two sessions, or an agent and a distiller, can write the same file.
async function underFactsLock<T>(work: () => T): Promise<T | Rejected> {
  const release = await lockWithTimeout(factsLockPath(), 5000);
  if (!release) return fail("Another facts write holds the lock.", "Wait a few seconds and call again.");
  try {
    return work();
  } catch (error) {
    return fail(`Write failed: ${String(error)}`, "Check that the facts directory is writable, then retry.");
  } finally {
    release();
  }
}

export interface EditParagraphInput {
  root: string;
  path: string;
  op: "replace" | "remove";
  // The paragraph number and the text the caller read; the edit applies only while that text is still in the file.
  paragraph: number;
  expected: string;
  // Replacement text for `replace`; the why for `remove`.
  content?: string;
  reason?: string;
  actor: "agent" | "distiller";
  sessionId?: string;
  kind?: "knowledge" | "decision" | "preference";
}

export type EditParagraphResult = { ok: true; path: string; before: string; after: string } | Rejected;

// Replace or remove one paragraph under the facts lock. Everything outside the paragraph, front matter included, stays byte for byte.
export async function editParagraph(input: EditParagraphInput): Promise<EditParagraphResult> {
  const located = checkPath(input.root, input.path);
  if (!located.ok) return located;
  return underFactsLock((): EditParagraphResult => {
    if (!existsSync(located.absolute)) return fail(`${input.path} does not exist.`, "Read the file again.");
    const existing = readFileSync(located.absolute, "utf8");
    const paragraphs = splitParagraphs(existing);
    const same = paragraphs.filter((p) => p.text === input.expected);
    const target = paragraphs[input.paragraph - 1]?.text === input.expected ? paragraphs[input.paragraph - 1] : same.length === 1 ? same[0] : undefined;
    if (!target) return fail(same.length > 1 ? "ambiguous_paragraph" : "stale_paragraph", `${input.path} changed since you read it. Read the file again.`);
    if (target.heading) return fail("heading_not_editable", "Headings stay as they are. Edit the paragraphs under them.");
    if (input.op === "remove" && paragraphs.filter((p) => !p.heading).length < 2) return fail("would_empty_file", "A file keeps at least one paragraph.");
    const next = input.op === "replace"
      ? existing.slice(0, target.start) + input.content! + existing.slice(target.end)
      : removeBlock(existing, target);
    if (next === existing) return { ok: true, path: input.path, before: target.text, after: target.text };
    atomicWrite(located.absolute, next);
    record({ path: input.path, mode: input.op, actor: input.actor, sessionId: input.sessionId, kind: input.kind ?? "knowledge", paragraph: target.ordinal, reason: input.reason }, existing, next);
    return { ok: true, path: input.path, before: target.text, after: input.op === "replace" ? input.content! : "" };
  });
}

// Drop the paragraph and the blank line that separated it, so no double gap is left behind.
function removeBlock(text: string, target: { start: number; end: number }): string {
  const before = text.slice(0, target.start);
  const after = text.slice(target.end).replace(/^\n+/, "");
  return before && after ? `${before}${after}` : `${before}${after}`.replace(/\s*$/, "\n");
}

// A path must stay inside the facts directory, be a visible Markdown file and not go through a symlink.
export function checkPath(root: string, path: string): { ok: true; absolute: string } | Rejected {
  const segments = path.split("/");
  if (!path || isAbsolute(path) || path.includes("\\") || segments.some((s) => s === ".." || s === "." || !s)) {
    return fail(`Invalid path "${path}".`, "Use a relative path inside the facts directory, such as `Topic/file.md`, without `..`.");
  }
  if (segments.some((s) => s.startsWith("."))) return fail(`Hidden path "${path}".`, "Use a path without segments that start with a dot.");
  if (!path.toLowerCase().endsWith(".md")) return fail(`"${path}" is not a Markdown file.`, "Use a path that ends in `.md`.");
  let current = root;
  for (const segment of segments) {
    current = join(current, segment);
    try {
      if (lstatSync(current).isSymbolicLink()) return fail(`"${path}" goes through a symlink.`, "Write to a real file inside the facts directory.");
    } catch {
      break;
    }
  }
  return { ok: true, absolute: join(root, ...segments) };
}

// Runs under the lock: read, validate, write, log.
function apply(input: WriteFactInput, absolute: string): WriteFactResult {
  const { path, mode } = input;
  const existing = existsSync(absolute) ? readFileSync(absolute, "utf8") : undefined;
  const currentMtime = existing === undefined ? undefined : statSync(absolute).mtimeMs;
  if (existing !== undefined && input.baseMtime !== undefined && input.baseMtime !== currentMtime) {
    return fail(`${path} changed since you read it.`, "Read the file again, then redo the write against its current content.");
  }
  if (mode === "append" && existing === undefined) return fail(`${path} does not exist.`, "Use mode `create` with a front-matter description.");
  if (mode === "create" && existing !== undefined) {
    if (existing.trim() === input.content.trim()) return unchanged(path, mode, existing, currentMtime!);
    return fail(`${path} already exists.`, "Use mode `append` to add to it or `replace` to rewrite it.");
  }

  let next: string;
  if (mode === "append") {
    const added = input.content.trim();
    if (existing!.includes(added)) return unchanged(path, mode, existing!, currentMtime!);
    // Haiku tends to append a reworded copy of something the file already says; a human decides those.
    const twin = input.actor === "distiller" ? nearDuplicate(existing!, added) : undefined;
    if (twin) return fail(`Near-duplicate of existing text in ${path}: "${twin.slice(0, 80)}".`, "Skip it, or use `replace` to update that passage in place.");
    next = insert(existing!, added, input.heading);
  } else {
    const built = withDescription(input);
    if (typeof built !== "string") return built;
    next = built;
    if (next === existing) return unchanged(path, mode, existing, currentMtime!);
  }

  const mtime = atomicWrite(absolute, next);
  record(input, existing, next);
  return { ok: true, path, mode, changed: true, mtime, bytes: Buffer.byteLength(next) };
}

function atomicWrite(absolute: string, next: string): number {
  mkdirSync(dirname(absolute), { recursive: true });
  const temp = join(dirname(absolute), `.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
  try {
    writeFileSync(temp, next, "utf8");
    renameSync(temp, absolute);
  } catch (error) {
    try { unlinkSync(temp); } catch {}
    throw error;
  }
  return statSync(absolute).mtimeMs;
}

const STOP = new Set("the a an and or of to in on for is are was were be it this that with as by at from".split(" "));
const stem = (w: string) => w.replace(/(ing|ed|es|s)$/, "");
const words = (text: string) => new Set(text.replace(/\[source:[^\]]*\]/g, " ").toLowerCase().match(/[a-z0-9_]{3,}/g)?.filter((w) => !STOP.has(w)).map(stem) ?? []);

// Overlap coefficient on content words, so a short restatement of a long paragraph still counts.
// shortcut: lexical only, so a paraphrase with different words slips through; upgrade with embeddings if it matters.
export function nearDuplicate(existing: string, added: string, separator = /\n{2,}/): string | undefined {
  const mine = words(added);
  if (mine.size < 6) return undefined;
  for (const paragraph of existing.split(separator)) {
    const theirs = words(paragraph);
    if (theirs.size < 6) continue;
    let shared = 0;
    for (const w of mine) if (theirs.has(w)) shared++;
    if (shared / Math.min(mine.size, theirs.size) >= 0.6) return paragraph.trim();
  }
  return undefined;
}

function unchanged(path: string, mode: string, content: string, mtime: number): WriteFactResult {
  return { ok: true, path, mode, changed: false, mtime, bytes: Buffer.byteLength(content) };
}

// A full file needs a description; `description` fills in or overrides the front matter.
function withDescription(input: WriteFactInput): string | Rejected {
  const parsed = parseFrontMatter(input.content);
  const description = (input.description ?? parsed.description)?.replace(/\s+/g, " ").trim();
  if (!description) {
    return fail("The file has no front-matter description.", "Start the content with `---\\ndescription: <what the file helps with>\\n---`, or pass `description`.");
  }
  if (BAD_DESCRIPTION.test(description)) {
    return fail(`The description starts with "${description.split(" ").slice(0, 2).join(" ")}".`, 'Continue "This fact helps you ...", for example "decide how to configure the editor: keymaps and plugins."');
  }
  if (input.description === undefined && parsed.hasFrontMatter) return input.content;
  return `---\ndescription: ${JSON.stringify(description)}\n---\n\n${parsed.body.trim()}\n`;
}

// With a heading, add to the end of that section (or a new `##` section); otherwise to the end of the file.
function insert(existing: string, added: string, heading?: string): string {
  const title = heading?.replace(/^#+\s*/, "").trim();
  const base = existing.replace(/\s*$/, "");
  if (!title) return `${base}\n\n${added}\n`;
  const lines = existing.split("\n");
  const parse = (line: string) => line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
  const start = lines.findIndex((line) => parse(line)?.[2].toLowerCase() === title.toLowerCase());
  if (start < 0) return `${base}\n\n## ${title}\n\n${added}\n`;
  const level = parse(lines[start])![1].length;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const match = parse(lines[i]);
    if (match && match[1].length <= level) { end = i; break; }
  }
  const before = lines.slice(0, end).join("\n").replace(/\s*$/, "");
  const after = lines.slice(end).join("\n");
  return `${before}\n\n${added}\n${after ? `\n${after}` : ""}`;
}

interface AuditMeta {
  path: string;
  mode: string;
  actor: string;
  sessionId?: string;
  kind?: string;
  // Paragraph edits only: the paragraph number and, for a removal, why.
  paragraph?: number;
  reason?: string;
}

function record(input: AuditMeta, before: string | undefined, after: string) {
  try {
    let start = 0;
    const old = before ?? "";
    while (start < old.length && start < after.length && old[start] === after[start]) start++;
    let tail = 0;
    while (tail < old.length - start && tail < after.length - start && old.at(-1 - tail) === after.at(-1 - tail)) tail++;
    const entry = {
      ts: new Date().toISOString(), sessionId: input.sessionId ?? null, actor: input.actor, kind: input.kind ?? "knowledge",
      path: input.path, mode: input.mode, ...(input.paragraph === undefined ? {} : { paragraph: input.paragraph }),
      ...(input.reason === undefined ? {} : { reason: input.reason }), bytes: Buffer.byteLength(after),
      shaBefore: before === undefined ? null : sha(before), shaAfter: sha(after),
      before: old.slice(start, old.length - tail).slice(0, EXCERPT_CHARS),
      after: after.slice(start, after.length - tail).slice(0, EXCERPT_CHARS),
    };
    appendLog({ kind: "audit", ts: Date.parse(entry.ts), sessionId: entry.sessionId, ref: entry.path, text: auditText(entry), data: entry });
  } catch (error) {
    logLine("ERROR", `facts audit failed: ${String(error)}`);
  }
}

function auditText(entry: { actor: string; kind: string; mode: string; path: string; paragraph?: number; reason?: string; before: string; after: string }): string {
  const where = `${entry.path}${entry.paragraph === undefined ? "" : ` ¶${entry.paragraph}`}`;
  const change = [entry.before && `- ${entry.before.slice(0, 200)}`, entry.after && `+ ${entry.after.slice(0, 200)}`].filter(Boolean).join(" ");
  return `${entry.actor} ${entry.mode} ${entry.kind} ${where}${entry.reason ? ` (${entry.reason})` : ""}: ${change}`.replace(/\s+/g, " ").trim();
}
