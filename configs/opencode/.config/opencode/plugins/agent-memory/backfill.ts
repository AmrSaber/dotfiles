import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { upsertMessages, type MessageInput, type SessionInput } from "./db";
import { fromAssistantParts } from "./text";

export interface BackfillStats {
  sessions: number;
  seen: number;
  inserted: number;
  skippedExisting: number;
  skippedEmpty: number;
}

type Progress = (message: string) => void;

export const defaultOpencodeDb = () => join(homedir(), ".local/share/opencode/opencode.db");
export const defaultPalaceDb = () => join(homedir(), ".mempalace/palace/chroma.sqlite3");

const CHUNK_MESSAGES = 500;

// Reads OpenCode's own database read-only (never writes or locks it) and fills the memory DB.
// Current-format rows win over legacy rows with the same message ID.
export function backfillFromOpencode(target: Database, sourcePath = defaultOpencodeDb(), progress: Progress = () => {}): BackfillStats {
  const source = new Database(sourcePath, { readonly: true });
  source.run("PRAGMA busy_timeout = 5000");
  try {
    const stats = newStats();
    const existing = existingIds(target);
    const sessions = source.query(`
      SELECT id, title, directory, parent_id, time_created, time_updated FROM session_v2
      UNION ALL
      SELECT id, title, directory, parent_id, time_created, time_updated FROM session
      WHERE id NOT IN (SELECT id FROM session_v2)
    `).all() as any[];
    const currentMessages = source.query("SELECT id, type, time_created, data FROM session_message WHERE session_id = ? AND type IN ('user','assistant') ORDER BY seq");
    const legacyMessages = source.query("SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created, id");
    const legacyParts = source.query("SELECT data FROM part WHERE message_id = ? ORDER BY id");

    sessions.forEach((row, index) => {
      const session: SessionInput = {
        id: row.id, title: row.title, directory: row.directory, parentId: row.parent_id,
        createdAt: row.time_created, updatedAt: row.time_updated,
      };
      const messages: MessageInput[] = [];
      const seenInSession = new Set<string>();
      for (const message of currentMessages.all(row.id) as any[]) {
        seenInSession.add(message.id);
        const parsed = fromCurrent(message);
        if (parsed) messages.push(parsed); else stats.skippedEmpty++;
      }
      for (const message of legacyMessages.all(row.id) as any[]) {
        if (seenInSession.has(message.id)) continue;
        const parsed = fromLegacy(message, legacyParts);
        if (parsed) messages.push(parsed); else stats.skippedEmpty++;
      }
      messages.sort((a, b) => a.ts - b.ts);
      writeSession(target, session, messages, existing, stats);
      if ((index + 1) % 50 === 0 || index + 1 === sessions.length) {
        progress(`opencode: ${index + 1}/${sessions.length} sessions, ${stats.inserted} inserted`);
      }
    });
    return stats;
  } finally {
    source.close();
  }
}

// Reads a copy of the palace SQLite so Chroma's locks never matter.
export function backfillFromPalace(target: Database, sourcePath = defaultPalaceDb(), progress: Progress = () => {}): BackfillStats {
  const tempDir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "agent-memory-palace-"));
  try {
    const copy = join(tempDir, "chroma.sqlite3");
    copyFileSync(sourcePath, copy);
    for (const suffix of ["-wal", "-shm"]) if (existsSync(sourcePath + suffix)) copyFileSync(sourcePath + suffix, copy + suffix);
    const source = new Database(copy, { readonly: true });
    try {
      return palaceRows(target, source, progress);
    } finally {
      source.close();
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function palaceRows(target: Database, source: Database, progress: Progress): BackfillStats {
  const stats = newStats();
  const existing = existingIds(target);
  const rows = source.query(`
    SELECT
      MAX(CASE WHEN key = 'message_uuid' THEN string_value END) AS id,
      MAX(CASE WHEN key = 'session_id' THEN string_value END) AS session_id,
      MAX(CASE WHEN key = 'role' THEN string_value END) AS role,
      MAX(CASE WHEN key = 'timestamp' THEN string_value END) AS ts,
      MAX(CASE WHEN key = 'chroma:document' THEN string_value END) AS doc
    FROM embedding_metadata
    GROUP BY id
    HAVING MAX(CASE WHEN key = 'message_uuid' THEN string_value END) IS NOT NULL
  `).all() as Array<{ id: string; session_id: string; role: string; ts: string; doc: string | null }>;

  const bySession = new Map<string, MessageInput[]>();
  for (const row of rows) {
    stats.seen++;
    const role = row.role === "user" || row.role === "assistant" ? row.role : undefined;
    const text = (row.doc ?? "").replace(/^(USER|ASSISTANT):\s*/, "").trim();
    const ts = Date.parse(row.ts);
    if (!role || !text || !row.session_id || !Number.isFinite(ts)) { stats.skippedEmpty++; continue; }
    if (existing.has(row.id)) { stats.skippedExisting++; continue; }
    const list = bySession.get(row.session_id) ?? [];
    list.push({ id: row.id, role, ts, text });
    bySession.set(row.session_id, list);
  }

  const known = new Set((target.query("SELECT id FROM sessions").all() as Array<{ id: string }>).map((row) => row.id));
  let done = 0;
  for (const [sessionId, messages] of bySession) {
    messages.sort((a, b) => a.ts - b.ts);
    const session: SessionInput = known.has(sessionId)
      ? { id: sessionId }
      : { id: sessionId, createdAt: messages[0].ts, updatedAt: messages[messages.length - 1].ts };
    writeSession(target, session, messages, existing, stats, { countSeen: false });
    if (++done % 50 === 0 || done === bySession.size) progress(`palace: ${done}/${bySession.size} sessions, ${stats.inserted} inserted`);
  }
  return stats;
}

function writeSession(target: Database, session: SessionInput, messages: MessageInput[], existing: Set<string>, stats: BackfillStats, options: { countSeen?: boolean } = {}) {
  stats.sessions++;
  const fresh = messages.filter((message) => {
    if (options.countSeen !== false) stats.seen++;
    if (!existing.has(message.id)) return true;
    stats.skippedExisting++;
    return false;
  });
  if (!fresh.length) {
    // Keep session metadata for sessions that were already stored.
    if (messages.length) upsertMessages(target, session, []);
    return;
  }
  // shortcut: seq follows insertion order, so backfilling a session that already has live messages appends; run backfill before enabling capture.
  for (let i = 0; i < fresh.length; i += CHUNK_MESSAGES) {
    const chunk = fresh.slice(i, i + CHUNK_MESSAGES);
    const result = upsertMessages(target, session, chunk);
    stats.inserted += result.inserted;
    for (const message of chunk) existing.add(message.id);
  }
}

function fromCurrent(row: { id: string; type: string; time_created: number; data: string }): MessageInput | undefined {
  const data = safeJson(row.data);
  if (row.type === "user") {
    const text = String(data.text ?? "").trim();
    return text ? { id: row.id, role: "user", ts: data.time?.created ?? row.time_created, text } : undefined;
  }
  const { text, tools } = fromAssistantParts(data.content);
  return text || tools.length ? { id: row.id, role: "assistant", ts: data.time?.created ?? row.time_created, text, tools } : undefined;
}

function fromLegacy(row: { id: string; time_created: number; data: string }, partsQuery: ReturnType<Database["query"]>): MessageInput | undefined {
  const role = safeJson(row.data).role;
  if (role !== "user" && role !== "assistant") return undefined;
  const parts = (partsQuery.all(row.id) as Array<{ data: string }>).map((part) => safeJson(part.data)).filter((part) => !part.synthetic && !part.ignored);
  const { text, tools } = fromAssistantParts(parts);
  if (role === "user") return text ? { id: row.id, role, ts: row.time_created, text } : undefined;
  return text || tools.length ? { id: row.id, role, ts: row.time_created, text, tools } : undefined;
}

function existingIds(db: Database): Set<string> {
  return new Set((db.query("SELECT id FROM messages").all() as Array<{ id: string }>).map((row) => row.id));
}

function safeJson(text: string): any {
  try {
    return JSON.parse(text) ?? {};
  } catch {
    return {};
  }
}

function newStats(): BackfillStats {
  return { sessions: 0, seen: 0, inserted: 0, skippedExisting: 0, skippedEmpty: 0 };
}
