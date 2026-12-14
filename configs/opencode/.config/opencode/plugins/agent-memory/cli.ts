#!/usr/bin/env bun
// Usage: bun plugins/agent-memory/cli.ts <command> [options]. Run without arguments for help.
import { parseArgs } from "node:util";
import { mkdirSync, existsSync, unlinkSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { backfillFromOpencode, backfillFromPalace, defaultOpencodeDb, defaultPalaceDb } from "./backfill";
import { openDb, reindex, schemaVersion, SCHEMA_VERSION } from "./db";
import { dbPath } from "./paths";
import { context, getMessage, listSessions, parseTime, search, spoolBacklog, status } from "./search";
import { lastError } from "./log";
import { latencyStats, recentRuns } from "./injection";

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
  reindex
  doctor [--json]

Global: --db PATH  use this database instead of ~/.agent-memory/memory.db`;

const options = {
  db: { type: "string" }, json: { type: "boolean" }, all: { type: "boolean" },
  session: { type: "string", multiple: true }, exclude: { type: "string" }, role: { type: "string", multiple: true },
  since: { type: "string" }, before: { type: "string" }, directory: { type: "string" }, title: { type: "string" },
  limit: { type: "string" }, offset: { type: "string" }, cap: { type: "string" }, length: { type: "string" },
  direction: { type: "string" }, count: { type: "string" },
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
      const db = readDb(path);
      const rows = recentRuns(db, num(values.limit) ?? 20);
      const stats = latencyStats(db);
      out({ stats, rows }, () => [
        `latency over ${stats.runs} landed LLM runs: avg ${stats.avgMs} ms, p95 ${stats.p95Ms} ms, <1s ${stats.under1s}, 1-2s ${stats.between1and2s}, >2s ${stats.over2s}, landed before turn end ${stats.landedBeforeTurnEndPct ?? "-"}%`,
        ...rows.map((r) => `#${r.id} ${iso(r.started_at)} ${r.trigger.padEnd(8)} total=${r.total_ms ?? "-"}ms haiku=${r.haiku_ms ?? "-"} search=${r.search_ms ?? "-"} ` +
          `kept=${r.kept_ids_json ? JSON.parse(r.kept_ids_json).length : 0} new=${r.new_ids_json ? JSON.parse(r.new_ids_json).length : 0} ` +
          `${r.skipped_reason ? `skipped=${r.skipped_reason} ` : ""}${r.error ? `error=${r.error.slice(0, 80)}` : ""}`.trimEnd()),
      ].join("\n"));
      return;
    }
    case "doctor": return doctor(path, values.json ?? false);
    default:
      console.log(HELP);
      if (command) process.exitCode = 1;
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
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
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
  if (existsSync(path)) {
    const db = readDb(path);
    const stats = latencyStats(db);
    const recent = recentRuns(db, 20);
    const failures = recent.filter((row) => row.error).length;
    checks.push({ name: "recall", ok: failures < 3, detail: `${recentRuns(db, 1).length ? `${stats.runs} landed runs, p95 ${stats.p95Ms ?? "-"} ms, ${failures}/${recent.length} recent runs failed` : "no runs logged"}` });
    db.close();
  }
  const backlog = spoolBacklog();
  checks.push({ name: "spool backlog", ok: backlog === 0, detail: String(backlog) });
  const error = lastError();
  checks.push({ name: "last logged error", ok: !error, detail: error ?? "none" });
  if (json) console.log(JSON.stringify(checks, null, 2));
  else for (const check of checks) console.log(`${check.ok ? "ok  " : "FAIL"} ${check.name}: ${check.detail}`);
  if (checks.some((check) => !check.ok && check.name !== "last logged error")) process.exitCode = 1;
}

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
