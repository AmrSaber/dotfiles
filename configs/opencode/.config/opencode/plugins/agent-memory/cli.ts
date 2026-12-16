#!/usr/bin/env bun
// Usage: bun plugins/agent-memory/cli.ts <command> [options]. Run without arguments for help.
import { parseArgs } from "node:util";
import { mkdirSync, existsSync, unlinkSync } from "node:fs";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { backfillFromOpencode, backfillFromPalace, defaultOpencodeDb, defaultPalaceDb } from "./backfill";
import { openDb, reindex, schemaVersion, SCHEMA_VERSION } from "./db";
import { dbPath } from "./paths";
import { context, getMessage, listSessions, parseTime, search, status } from "./search";
import { lastDbError } from "./db-errors";
import { lastError, queryLogs } from "./log";
import { latencyStats, recentRuns } from "./injection";
import { distillSession, type SessionResult } from "./distill";
import { distillSummary, pendingSessions } from "./distill-state";
import { closeOps, openOpsDb, OPS_SCHEMA_VERSION, opsReader, opsSchemaVersion, opsStatus, retentionDays } from "./ops-db";
import { listEpisodes } from "./episodes";
import { factsDirectory } from "./facts";
import { generateViaCli } from "./haiku";

const HELP = `agent-memory CLI

  search <terms...> [--all] [--session ID] [--exclude ID] [--role user|assistant] [--since 7d] [--before DATE]
                    [--directory PATH] [--limit N] [--offset N] [--cap N] [--json]
  sessions [--title TEXT] [--directory PATH] [--since 7d] [--before DATE] [--limit N] [--json]
  get <messageId> [--offset N] [--length N] [--json]
  context <messageId> [--direction before|after|both] [--count N] [--json]
  status [--json]
  backfill --from-opencode [--source PATH] | --from-palace [--source PATH]   (both flags allowed)
  backup <dest>
  injections [--limit N] [--json]   recent recall runs and latency stats
  logs [--kind recall|distill|audit|diag] [--level info|warn|error] [--session ID] [--since 2d] [--search TEXT] [--limit N] [--json]   the latest log rows, oldest first
  ops status [--json]   rows per kind, oldest and newest row and file size of ops.db (the logs)
  ops prune [--days N]   delete log rows older than N days (default: AGENT_MEMORY_LOG_RETENTION_DAYS or 180; 0 keeps all)
  distill [--session ID] [--all-pending] [--dry-run [--from-seq N] [--to-seq N]] [--force]   run the distiller agent (dry-run reads for real and reports what it would change, writes nothing; the seq range picks the messages)
  distill-trace --session ID [--limit N] [--json]   the steps, actions and outcomes of the last distiller runs of a session
  episodes [--session ID] [--limit N] [--json]
  facts-log [--limit N] [--json]   recent automatic and manual fact writes (the audit rows of the log)
  reindex
  doctor [--json]

Global: --db PATH  use this database instead of ~/.agent-memory/memory.db (ops.db is looked up beside it)`;

const options = {
  db: { type: "string" }, json: { type: "boolean" }, all: { type: "boolean" },
  session: { type: "string", multiple: true }, exclude: { type: "string" }, role: { type: "string", multiple: true },
  since: { type: "string" }, before: { type: "string" }, directory: { type: "string" }, title: { type: "string" },
  limit: { type: "string" }, days: { type: "string" }, offset: { type: "string" }, cap: { type: "string" }, length: { type: "string" },
  direction: { type: "string" }, count: { type: "string" },
  "dry-run": { type: "boolean" }, "from-seq": { type: "string" }, "to-seq": { type: "string" }, "all-pending": { type: "boolean" }, force: { type: "boolean" },
  kind: { type: "string" }, level: { type: "string" }, search: { type: "string" },
  "from-opencode": { type: "boolean" }, "from-palace": { type: "boolean" }, source: { type: "string" },
} as const;

async function main() {
  const { values, positionals } = parseArgs({ args: Bun.argv.slice(2), options, allowPositionals: true });
  const [command, ...rest] = positionals;
  const path = values.db ? resolve(values.db) : dbPath();
  const out = (value: unknown, text: () => string) => console.log(values.json ? JSON.stringify(value, null, 2) : text());
  const num = (value?: string) => (value === undefined ? undefined : Number(value));

  switch (command) {
    case "search": {
      const db = readDb(path);
      const started = performance.now();
      const hits = search(db, {
        terms: rest, includeAll: values.all, sessionIds: values.session, excludeSession: values.exclude, roles: values.role,
        since: parseTime(values.since), before: parseTime(values.before), directory: values.directory,
        limit: num(values.limit), offset: num(values.offset), perSessionCap: num(values.cap),
      });
      const ms = performance.now() - started;
      out({ ms, hits }, () => hits.map((hit, i) =>
        `${i + 1}. ${iso(hit.ts)} ${hit.role} "${hit.sessionTitle ?? ""}" ${hit.sessionId} ${hit.messageId} (${hit.score.toFixed(2)})\n   ${hit.snippet}`,
      ).join("\n") + `\n${hits.length} hit(s) in ${ms.toFixed(1)} ms`);
      return;
    }
    case "sessions": {
      const sessions = listSessions(readDb(path), {
        titleQuery: values.title, directory: values.directory, since: parseTime(values.since), before: parseTime(values.before), limit: num(values.limit),
      });
      out(sessions, () => sessions.map((s) => `${s.id} ${iso(s.lastTs)} ${String(s.messages).padStart(5)} msgs  ${s.title ?? ""}  ${s.directory ?? ""}`).join("\n"));
      return;
    }
    case "get": {
      requireArg(rest[0], "messageId");
      const message = getMessage(readDb(path), rest[0], num(values.offset), num(values.length));
      if (!message) return fail(`no message ${rest[0]}`);
      out(message, () => `${iso(message.ts)} ${message.role} #${message.seq} session ${message.sessionId}\n${message.text}\ntools: ${JSON.stringify(message.tools)}`);
      return;
    }
    case "context": {
      requireArg(rest[0], "messageId");
      const messages = context(readDb(path), rest[0], (values.direction as any) ?? "both", num(values.count) ?? 3);
      out(messages, () => messages.map((m) => `${m.id === rest[0] ? ">>" : "--"} #${m.seq} ${iso(m.ts)} ${m.role} ${m.id}\n${m.text.slice(0, 1500)}`).join("\n\n"));
      return;
    }
    case "status": {
      const info = status(readDb(path), path);
      out(info, () => Object.entries(info).map(([key, value]) => `${key}: ${value}`).join("\n"));
      return;
    }
    case "backfill": return runBackfill(path, values);
    case "backup": {
      requireArg(rest[0], "dest");
      const dest = resolve(rest[0]);
      mkdirSync(dirname(dest), { recursive: true });
      if (existsSync(dest)) unlinkSync(dest);
      const db = readDb(path);
      db.run(`VACUUM INTO '${dest.replaceAll("'", "''")}'`);
      db.close();
      console.log(`backup written to ${dest}`);
      return;
    }
    case "reindex": {
      const db = openDb(path);
      reindex(db, (done, total) => process.stderr.write(`\rreindex ${done}/${total}`));
      process.stderr.write("\n");
      return;
    }
    case "injections": {
      const db = opsReader(opsPathFor(path));
      if (!db) return fail(`ops database not found or unreadable: ${opsPathFor(path)}`);
      const rows = recentRuns(db, num(values.limit) ?? 20);
      const stats = latencyStats(db);
      out({ stats, rows }, () => [
        `latency over ${stats.runs} landed LLM runs: avg ${stats.avgMs} ms, p95 ${stats.p95Ms} ms, <1s ${stats.under1s}, 1-2s ${stats.between1and2s}, >2s ${stats.over2s}, landed before turn end ${stats.landedBeforeTurnEndPct ?? "-"}%`,
        ...rows.map((r) => `#${r.id} ${iso(r.startedAt)} ${r.trigger.padEnd(8)} total=${r.totalMs ?? "-"}ms haiku=${r.haikuMs ?? "-"} search=${r.searchMs ?? "-"} ` +
          `injected=${r.hitIds?.length ?? 0} ` +
          `${r.skippedReason ? `skipped=${r.skippedReason} ` : ""}${r.error ? `error=${r.error.slice(0, 80)}` : ""}`.trimEnd()),
      ].join("\n"));
      return;
    }
    case "logs": return runLogs(path, values, out);
    case "ops": return runOps(path, rest[0], num(values.days), values.json ?? false);
    case "distill": return runDistill(path, values);
    case "distill-trace": return runDistillTrace(path, values.session?.[0], num(values.limit) ?? 1, values.json ?? false);
    case "episodes": {
      const episodes = listEpisodes(readDb(path), { sessionId: values.session?.[0], limit: num(values.limit) });
      out(episodes, () => episodes.map((e) => `#${e.id} ${iso(e.createdAt)} ${e.sessionId} "${e.sessionTitle ?? ""}" seq ${e.fromSeq}-${e.toSeq}\n  ${e.title}\n  ${e.summary}\n  keywords: ${e.keywords}\n  messages: ${e.messageIds.join(", ")}`).join("\n\n"));
      return;
    }
    case "facts-log": {
      const lines = readFactsLog(opsPathFor(path), num(values.limit) ?? 20);
      out(lines, () => lines.map((e) => `${e.ts} ${e.actor} ${e.kind} ${e.mode}${e.paragraph ? ` ¶${e.paragraph}` : ""} ${e.path} session=${e.sessionId ?? "-"}${e.reason ? ` reason: ${e.reason}` : ""}\n${e.before ? `  - ${String(e.before).replace(/\s+/g, " ").slice(0, 200)}\n` : ""}  + ${String(e.after).replace(/\s+/g, " ").slice(0, 200)}`).join("\n"));
      return;
    }
    case "doctor": return doctor(path, values.json ?? false);
    default:
      console.log(HELP);
      if (command) process.exitCode = 1;
  }
}

function runLogs(path: string, values: { kind?: string; level?: string; session?: string[]; since?: string; search?: string; limit?: string; json?: boolean }, out: (value: unknown, text: () => string) => void) {
  const ops = opsReader(opsPathFor(path));
  if (!ops) return fail(`ops database not found or unreadable: ${opsPathFor(path)}`);
  try {
    const rows = queryLogs(ops, { kind: values.kind, level: values.level, sessionId: values.session?.[0], since: parseTime(values.since), search: values.search, limit: values.limit === undefined ? undefined : Number(values.limit) }).reverse();
    out(rows, () => rows.map((row) => `${new Date(row.ts).toISOString().slice(0, 19).replace("T", " ")} ${row.kind.padEnd(7)} ${row.level.padEnd(5)}` +
      `${row.sessionId ? ` ${row.sessionId}` : ""}${row.ref ? ` [${row.ref}]` : ""}${row.durationMs === null ? "" : ` ${row.durationMs}ms`} ${row.text ?? ""}`).join("\n"));
  } finally {
    ops.close();
  }
}

function runOps(path: string, action: string | undefined, days: number | undefined, json: boolean) {
  const opsPath = opsPathFor(path);
  if (action === "status") {
    const db = opsReader(opsPath);
    if (!db) return fail(`ops database not found or unreadable: ${opsPath}`);
    const info = opsStatus(db, opsPath);
    db.close();
    console.log(json ? JSON.stringify(info, null, 2) : [
      `${info.path}: schema v${info.schemaVersion}, ${(info.bytes / 1_048_576).toFixed(2)} MiB, retention ${info.retentionDays ? `${info.retentionDays} days` : "off"}`,
      ...Object.entries(info.kinds).map(([kind, k]) => `${kind}: ${k.rows} rows, oldest ${iso(k.oldest)}, newest ${iso(k.newest)}`),
    ].join("\n"));
    return;
  }
  if (action === "prune") {
    if (days !== undefined && !(days >= 0)) return fail("--days must be a number of 0 or more");
    if (!existsSync(opsPath)) return fail(`ops database not found: ${opsPath}`);
    const used = days ?? retentionDays();
    const db = openOpsDb(opsPath);
    const deleted = used > 0 ? db.query("DELETE FROM log WHERE ts < ?").run(Date.now() - used * 86_400_000).changes : 0;
    // Rotation on append reuses freed pages, so the file only shrinks here.
    if (deleted) {
      try { db.run("VACUUM"); } catch (error) { console.error(`vacuum skipped: ${String(error)}`); }
    }
    db.close();
    console.log(json ? JSON.stringify({ days: used, deleted }, null, 2)
      : used > 0 ? `deleted ${deleted} log rows older than ${used} days`
      : "retention is off (0 days): nothing deleted");
    return;
  }
  fail("usage: ops status | ops prune [--days N]");
}

async function runDistill(path: string, values: { session?: string[]; "all-pending"?: boolean; "dry-run"?: boolean; "from-seq"?: string; "to-seq"?: string; force?: boolean; json?: boolean }) {
  // The distiller opens the default database, so point it at the one the CLI was given.
  process.env.AGENT_MEMORY_DIR = dirname(path);
  const db = readDb(path);
  const ids = values.session ?? (values["all-pending"] ? pendingSessions(db, Date.now(), { all: values.force }).map((p) => p.sessionId) : []);
  db.close();
  if (!ids.length) return fail("choose --session ID or --all-pending (nothing is pending when --all-pending is empty)");
  const results: Record<string, SessionResult> = {};
  for (const id of ids) {
    const started = performance.now();
    const result = await distillSession({ generate: generateViaCli }, id, {
      dryRun: values["dry-run"], force: values.force,
      fromSeq: values["from-seq"] === undefined ? undefined : Number(values["from-seq"]), toSeq: values["to-seq"] === undefined ? undefined : Number(values["to-seq"]),
    });
    results[id] = result;
    if (values.json) continue;
    console.log(`${id}: ${result.status}${result.reason ? ` (${result.reason})` : ""} chunks=${result.chunks.length} episodes=${result.episodes} ` +
      `facts written=${result.factsWritten} replaced=${result.factsReplaced} removed=${result.factsRemoved} rejected=${result.factsRejected} in ${((performance.now() - started) / 1000).toFixed(1)} s`);
    for (const chunk of result.chunks) {
      console.log(`  chunk seq ${chunk.fromSeq}-${chunk.toSeq}: ${chunk.steps} steps, ${chunk.modelCalls} model calls, ${chunk.modelMs} ms, ${chunk.promptChars} prompt chars`);
      if (!values["dry-run"]) continue;
      for (const e of chunk.episodes) console.log(`  episode: ${e.title}\n    ${e.summary}\n    keywords: ${e.keywords.join(", ")}  messages: ${e.messageIds.join(", ")}`);
      for (const f of chunk.facts) console.log(`  fact ${f.kind} ${f.path}${f.paragraph ? ` ¶${f.paragraph}` : ""}: ${f.verdict}${f.reason ? ` (${f.reason})` : ""}`);
      console.log(`  trace: ${chunk.trace}`);
    }
  }
  if (values.json) console.log(JSON.stringify(results, null, 2));
  closeOps();
}

function runDistillTrace(path: string, sessionId: string | undefined, limit: number, json: boolean) {
  if (!sessionId) return fail("choose --session ID");
  const ops = opsReader(opsPathFor(path));
  if (!ops) return fail(`ops database not found or unreadable: ${opsPathFor(path)}`);
  const rows = queryLogs(ops, { kind: "distill", sessionId, limit });
  ops.close();
  if (!rows.length) return fail(`no distiller runs logged for ${sessionId}`);
  if (json) return console.log(JSON.stringify(rows, null, 2));
  for (const row of rows) {
    const d = row.data;
    console.log(`run #${row.id} ${iso(row.ts)} seq ${d.fromSeq}-${d.toSeq}: ${d.steps ?? "?"} steps, ${d.modelCalls ?? "?"} model calls, ${row.durationMs ?? "?"} ms, ` +
      `episodes ${d.episodes}, facts written ${d.factsWritten} replaced ${d.replaced ?? 0} removed ${d.removed ?? 0} rejected ${d.factsRejected}${d.error ? `, error: ${d.error}` : ""}`);
    for (const step of Array.isArray(d.trace) ? d.trace : []) {
      if (step.truncated) { console.log("  … trace truncated"); continue; }
      console.log(`  step ${step.s}`);
      for (const a of step.a) console.log(`    ${a.t}${a.p ? ` ${a.p}` : ""}${a.n ? ` ¶${a.n}` : ""}${a.q ? ` "${a.q}"` : ""}: ${a.o}${a.x ? `\n      ${a.x}` : ""}`);
    }
  }
}

function readFactsLog(opsPath: string, limit: number): any[] {
  const ops = opsReader(opsPath);
  try {
    return ops ? queryLogs(ops, { kind: "audit", limit }).reverse().map((row) => row.data) : [];
  } catch {
    return [];
  } finally {
    ops?.close();
  }
}

function runBackfill(path: string, values: { "from-opencode"?: boolean; "from-palace"?: boolean; source?: string }) {
  if (!values["from-opencode"] && !values["from-palace"]) return fail("choose --from-opencode and/or --from-palace");
  const db = openDb(path);
  const progress = (message: string) => process.stderr.write(`${message}\n`);
  const report = (name: string, run: () => unknown) => {
    const started = performance.now();
    const stats = run();
    console.log(`${name}: ${JSON.stringify(stats)} in ${((performance.now() - started) / 1000).toFixed(1)} s`);
  };
  // OpenCode first: its rows carry tool lists, which palace rows lack.
  if (values["from-opencode"]) report("opencode", () => backfillFromOpencode(db, values.source ?? defaultOpencodeDb(), progress));
  if (values["from-palace"]) report("palace", () => backfillFromPalace(db, values.source ?? defaultPalaceDb(), progress));
  db.close();
}

function doctor(path: string, json: boolean) {
  const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
  if (!existsSync(path)) {
    checks.push({ name: "database", ok: false, detail: `${path} does not exist` });
  } else {
    const db = readDb(path);
    const integrity = (db.query("PRAGMA integrity_check").all() as Array<{ integrity_check: string }>).map((r) => r.integrity_check).join(", ");
    checks.push({ name: "integrity_check", ok: integrity === "ok", detail: integrity });
    checks.push(journalCheck(path));
    const version = schemaVersion(db);
    checks.push({ name: "schema version", ok: version === SCHEMA_VERSION, detail: `${version} (expected ${SCHEMA_VERSION})` });
    try {
      db.run("INSERT INTO messages_fts(messages_fts) VALUES('integrity-check')");
      checks.push({ name: "fts index", ok: true, detail: "consistent with messages" });
    } catch (error) {
      checks.push({ name: "fts index", ok: false, detail: `${String(error)} (run: reindex)` });
    }
    db.close();
  }
  const ops = opsReader(opsPathFor(path));
  checks.push(opsCheck(ops, opsPathFor(path)));
  if (existsSync(path)) {
    const stats = latencyStats(ops);
    const recent = recentRuns(ops, 20);
    const failures = recent.filter((row) => row.error).length;
    checks.push({ name: "recall", ok: failures < 3, detail: `${recent.length ? `${stats.runs} landed runs, p95 ${stats.p95Ms ?? "-"} ms, ${failures}/${recent.length} recent runs failed` : "no runs logged"}` });
  }
  if (existsSync(path)) {
    const db = readDb(path);
    const summary = distillSummary(db, ops);
    checks.push({
      name: "distiller", ok: summary.failed.length === 0,
      detail: `${summary.episodes} episodes, backlog ${summary.backlog}, ${summary.retrying} retrying, ${summary.failed.length} failed` +
        `${summary.failed.map((f) => `; ${f.sessionId}: ${f.error}`).join("")}, facts last 7 days ${summary.factsWrittenWeek} written/${summary.factsRejectedWeek} rejected` +
        `${summary.lastErrors[0] ? `, last error: ${summary.lastErrors[0].error.slice(0, 100)}` : ""}`,
    });
    db.close();
  }
  ops?.close();
  const error = lastError();
  checks.push({ name: "last logged error", ok: !error, detail: error ?? "none" });
  const fallback = lastDbError();
  checks.push({ name: "db-errors.log", ok: !fallback || Date.now() - fallback.at > 7 * 86_400_000, detail: fallback ? `${fallback.line} (log writes failed; the file is the fallback)` : "none" });
  if (json) console.log(JSON.stringify(checks, null, 2));
  else for (const check of checks) console.log(`${check.ok ? "ok  " : "FAIL"} ${check.name}: ${check.detail}`);
  if (checks.some((check) => !check.ok && check.name !== "last logged error")) process.exitCode = 1;
}

// The file header tells the stored mode: bytes 18 and 19 are 2 for WAL and 1 for a rollback journal.
function journalCheck(path: string) {
  const name = "journal mode";
  const header = new Uint8Array(readFileSync(path).subarray(0, 20));
  const leftovers = ["-wal", "-shm"].filter((suffix) => existsSync(path + suffix));
  if (header[18] === 2) return { name, ok: false, detail: "WAL: another connection kept memory.db from switching to TRUNCATE; it switches on the next open without other connections" };
  return { name, ok: leftovers.length === 0, detail: leftovers.length ? `rollback journal, but ${leftovers.join(" and ")} remain beside memory.db` : "TRUNCATE (rollback journal), no -wal or -shm files" };
}

function opsCheck(ops: ReturnType<typeof opsReader>, path: string) {
  const name = "ops db";
  if (!ops) return { name, ok: false, detail: existsSync(path) ? `${path} cannot be read (the plugin moves a corrupt file aside on its next write)` : `${path} does not exist (the plugin creates it on start)` };
  try {
    const integrity = (ops.query("PRAGMA integrity_check").all() as Array<{ integrity_check: string }>).map((r) => r.integrity_check).join(", ");
    const version = opsSchemaVersion(ops);
    const ok = integrity === "ok" && version === OPS_SCHEMA_VERSION;
    const kinds = Object.entries(opsStatus(ops, path).kinds).map(([kind, k]) => `${k.rows} ${kind}`).join(" + ");
    return { name, ok, detail: `integrity ${integrity}, schema ${version} (expected ${OPS_SCHEMA_VERSION}), ${kinds || "no"} log rows` };
  } catch (error) {
    return { name, ok: false, detail: String(error) };
  }
}

const opsPathFor = (memoryPath: string) => join(dirname(memoryPath), "ops.db");

function readDb(path: string) {
  if (!existsSync(path)) {
    console.error(`database not found: ${path}`);
    process.exit(1);
  }
  return openDb(path);
}

function requireArg(value: string | undefined, name: string): asserts value is string {
  if (!value) { console.error(`missing <${name}>`); process.exit(1); }
}

function fail(message: string) {
  console.error(message);
  process.exitCode = 1;
}

const iso = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ");

if (import.meta.main) await main();
