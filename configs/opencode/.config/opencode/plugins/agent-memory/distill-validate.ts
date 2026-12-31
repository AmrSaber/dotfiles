import type { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseFrontMatter } from "./facts";
import { nearDuplicate } from "./facts-write";

export const KINDS = ["knowledge", "decision", "preference"] as const;
export type Kind = (typeof KINDS)[number];
export const PREFERENCES = "User/preferences.md";

const MAX_TEXT_CHARS = 3000;
const MAX_SOURCES = 4;
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/;
const PHONE = /(?<![\w.])(?:\+\d[\d ()-]{7,}\d|\(\d{3}\)\s?\d{3}[- ]\d{4}|\d{3}[-. ]\d{3}[-. ]\d{4})(?![\w-])/;
const SOURCE_BLOCK = /\[source:[^\]\n]*?\d{4}-\d{2}-\d{2}\s*\]/g;
// Slack bridge message ids contain underscores (msg_slack_<ts>_<n>).
const MESSAGE_ID = /\bmsg_[A-Za-z0-9_]*[A-Za-z0-9]/g;
const WHOLE_MESSAGE_ID = /^msg_[A-Za-z0-9_]*[A-Za-z0-9]$/;

// The new messages of the chunk, and the earlier ones shown only as context.
export interface SourceScope {
  fromSeq: number;
  toSeq: number;
  contextIds: Set<string>;
}

export interface ChangeInput {
  kind: unknown;
  text: unknown;
  sources: unknown;
  // Replace and remove forbid headings, which would change the file's structure.
  noHeadings?: boolean;
}

export type Checked = { ok: true; kind: Kind; text: string; sources: string[] } | { ok: false; reason: string };

// The prompt asks for these rules, but only this code enforces them. The caller passes the statement without a source
// block: this code adds `[source: <ids> in <session>, <today>]` to every paragraph that has none.
export function checkChange(db: Database, sessionID: string, today: string, scope: SourceScope, input: ChangeInput): Checked {
  const no = (reason: string) => ({ ok: false as const, reason });
  if (!KINDS.includes(input.kind as Kind)) return no("invalid_kind");
  const kind = input.kind as Kind;
  if (typeof input.text !== "string" || !input.text.trim()) return no("missing_text");
  if (input.text.length > MAX_TEXT_CHARS) return no("text_too_long");
  if (/^\s*---\s*\n/.test(input.text)) return no("front_matter_not_allowed");
  const given = Array.isArray(input.sources) ? input.sources : [];
  if (!given.length) return no("missing_sources");
  if (given.length > MAX_SOURCES || given.some((id) => typeof id !== "string" || !WHOLE_MESSAGE_ID.test(id))) return no("sources_must_be_message_ids");
  const sources = [...new Set(given as string[])];

  const text = withSourceBlocks(input.text.trim(), sources, sessionID, today);
  const blocks = text.match(SOURCE_BLOCK) ?? [];
  if (!blocks.some((block) => block.includes(today))) return no("content_lacks_source_with_todays_date");
  if (undatedParagraph(text)) return no("paragraph_lacks_dated_source");
  if (!sources.some((id) => blocks.some((block) => block.includes(id)))) return no("content_block_cites_other_source");
  const prose = text.replace(/\[source:[^\]]*\]/g, " ");
  if (EMAIL.test(prose) || PHONE.test(prose)) return no("contact_details");
  if (input.noHeadings && text.split("\n").some((line) => /^#{1,6}\s/.test(line))) return no("text_has_heading");

  const ids = [...new Set([...sources, ...blocks.flatMap((block) => block.match(MESSAGE_ID) ?? [])])];
  const stored = new Map(ids.map((id) => [id, db.query("SELECT session_id, role, seq FROM messages WHERE id = ?").get(id) as { session_id: string; role: string; seq: number } | null]));
  if ([...stored.values()].some((row) => !row)) return no("source_message_not_found");
  if ([...stored.values()].some((row) => row!.session_id !== sessionID)) return no("source_message_in_other_session");
  if (ids.some((id) => scope.contextIds.has(id))) return no("source_in_context_only");
  if (ids.some((id) => stored.get(id)!.seq < scope.fromSeq || stored.get(id)!.seq > scope.toSeq)) return no("source_outside_new_messages");
  if (kind !== "knowledge" && sources.some((id) => stored.get(id)!.role !== "user")) return no("source_is_not_a_user_message");
  return { ok: true, kind, text, sources };
}

function withSourceBlocks(text: string, ids: string[], sessionID: string, today: string): string {
  const block = `[source: ${[...ids].sort().join(", ")} in ${sessionID}, ${today}]`;
  return text.split(/\n{2,}/).map((paragraph) => {
    const trimmed = paragraph.trim();
    return !trimmed || /^#{1,6}\s[^\n]*$/.test(trimmed) || trimmed.match(SOURCE_BLOCK) ? paragraph : `${paragraph.trimEnd()} ${block}`;
  }).join("\n\n");
}

// Every new paragraph needs its own dated source block, so no statement rides along unsourced.
function undatedParagraph(content: string): boolean {
  return parseFrontMatter(content).body.split(/\n{2,}/).map((paragraph) => paragraph.trim())
    .some((paragraph) => paragraph && !/^#{1,6}\s[^\n]*$/.test(paragraph) && !(paragraph.match(SOURCE_BLOCK)?.length));
}

// The distiller sometimes files a preference under a new heading or another file; compare against every line of the preferences file.
export function restatesPreference(root: string, content: string): boolean {
  const file = join(root, PREFERENCES);
  return existsSync(file) && nearDuplicate(readFileSync(file, "utf8"), content, /\n/) !== undefined;
}

// A retry after a crash proposes the same source again: every source block already in the file means the fact is recorded.
// The date is left out of the match, because a retry can land on a later day. One message can carry several facts, so
// the text must also match or be close to what the file says.
export function alreadyRecorded(content: string, existing: string): boolean {
  const blocks = content.match(SOURCE_BLOCK) ?? [];
  const statement = (text: string) => text.replace(/\[source:[^\]]*\]/g, " ").replace(/\s+/g, " ").trim();
  return blocks.length > 0 && blocks.every((block) => existing.includes(block.replace(/\d{4}-\d{2}-\d{2}\s*\]$/, "")))
    && (statement(existing).includes(statement(content)) || nearDuplicate(existing, content) !== undefined);
}
