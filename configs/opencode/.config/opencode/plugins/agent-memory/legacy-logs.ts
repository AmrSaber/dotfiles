import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { auditText, distillText, recallText } from "./log-text";
import type { LogEntry } from "./ops-db";

type Row = Record<string, any>;

// Import what the old per-kind tables and files hold into the logs table, drop the tables, and return the files
// to delete once the transaction commits. A file that cannot be read stays where it is.
export function importLegacyLogs(db: Database, dir: string, insert: (entry: LogEntry) => void): string[] {
  const has = (name: string) => !!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  if (has("injection_log")) {
    for (const row of db.query("SELECT * FROM injection_log ORDER BY id").all() as Row[]) insert(fromInjection(row));
    db.run("DROP TABLE injection_log");
  }
  if (has("distill_log")) {
    for (const row of db.query("SELECT * FROM distill_log ORDER BY id").all() as Row[]) insert(fromDistill(row));
    db.run("DROP TABLE distill_log");
  }
  return [importAudit(join(dir, "facts-writes.log"), insert), importDiag(join(dir, "agent-memory.log"), insert)].filter((file): file is string => !!file);
}

const json = (text: string | null | undefined) => (text ? JSON.parse(text) : null);

function fromInjection(row: Row): LogEntry {
  const run = {
    trigger: row.trigger, landedAt: row.landed_at, haikuMs: row.haiku_ms, searchMs: row.search_ms, skippedReason: row.skipped_reason,
    query: json(row.query_json), hitIds: json(row.hit_ids_json), injectedChars: row.injected_chars,
    landedBeforeTurnEnd: row.landed_before_turn_end === null ? null : row.landed_before_turn_end === 1, error: row.error,
  };
  return { kind: "recall", level: row.error ? "error" : "info", ts: row.started_at, sessionId: row.session_id, ref: row.message_id, durationMs: row.total_ms, text: recallText(run), data: run };
}

function fromDistill(row: Row): LogEntry {
  const run = {
    fromSeq: row.from_seq, toSeq: row.to_seq, haikuMs: row.haiku_ms, episodes: row.episodes_n, factsWritten: row.facts_written_n, factsRejected: row.facts_rejected_n,
    factsByKind: json(row.facts_by_kind_json), rejections: json(row.rejections_json), error: row.error,
    steps: row.steps ?? null, modelCalls: row.model_calls ?? null, actions: json(row.actions_json), replaced: row.replaced_n ?? 0, removed: row.removed_n ?? 0, trace: json(row.trace_json),
  };
  return { kind: "distill", level: row.error ? "error" : "info", ts: row.started_at, sessionId: row.session_id, ref: `${row.from_seq ?? "?"}-${row.to_seq ?? "?"}`, durationMs: row.ms, text: distillText(run), data: run };
}

function importAudit(path: string, insert: (entry: LogEntry) => void): string | undefined {
  const text = readText(path);
  if (text === undefined) return undefined;
  for (const line of text.split("\n").filter(Boolean)) {
    try {
      const entry = JSON.parse(line);
      insert({ kind: "audit", ts: Date.parse(entry.ts), sessionId: entry.sessionId, ref: entry.path, text: auditText(entry), data: entry });
    } catch {
      // A damaged line is not worth failing the import for.
    }
  }
  return path;
}

// Lines look like `[2026-12-14T13:13:42.882Z] ERROR message`; anything else (a wrapped message) is dropped.
function importDiag(path: string, insert: (entry: LogEntry) => void): string | undefined {
  const text = readText(path);
  if (text === undefined) return undefined;
  for (const line of text.split("\n")) {
    const match = /^\[(\d{4}-\d\d-\d\dT[\d:.]+Z)\] (INFO|ERROR) (.*)$/.exec(line);
    if (match) insert({ kind: "diag", level: match[2] === "ERROR" ? "error" : "info", ts: Date.parse(match[1]), text: match[3] });
  }
  return path;
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}
