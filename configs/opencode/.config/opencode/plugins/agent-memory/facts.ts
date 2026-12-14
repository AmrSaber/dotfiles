import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { buildMatch, collectTerms, makeSnippet, type Hit } from "./search";
import { expandIdentifiers, redact } from "./text";
import type { Fact } from "./facts-rules";

export const CHUNK_CHARS = 1500;
const SYNC_THROTTLE_MS = 2000;

export interface Chunk {
  heading: string;
  ord: number;
  text: string;
}

export interface FactHit {
  path: string;
  heading: string;
  ord: number;
  snippet: string;
  // bm25: negative, lower is better.
  score: number;
  mtime: number;
}

export function factsDirectory(env = process.env, home = homedir()): string {
  const configured = env.ORGANIC_FACTS_DIR?.trim();
  if (!configured) return join(env.AGENT_MEMORY_DIR || join(home, ".agent-memory"), "facts");
  const path = configured === "~" ? home : configured.startsWith("~/") ? join(home, configured.slice(2)) : configured;
  if (!isAbsolute(path)) throw new Error("ORGANIC_FACTS_DIR must be an absolute path or start with ~/");
  return resolve(path);
}

// Markdown files under root with their descriptions, sorted by path. Hidden entries and symlinks are skipped.
export function listFacts(root: string): Fact[] {
  return listFactPaths(root).map((path) => ({ path, description: parseFrontMatter(readFileSync(path, "utf8")).description }));
}

export function listFactPaths(root: string): string[] {
  const files: string[] = [];
  const visit = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) files.push(path);
    }
  };
  try {
    visit(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return files.sort((a, b) => a.localeCompare(b));
}

export function parseFrontMatter(text: string): { description?: string; body: string; hasFrontMatter: boolean } {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!match) return { body: text, hasFrontMatter: false };
  const block = match[1];
  let description: unknown;
  try {
    description = (Bun.YAML.parse(block) as { description?: unknown } | null)?.description;
  } catch {
    // Agents often write an unquoted `: ` in the text, which is invalid YAML; take the line as written.
    description = block.match(/^description:[ \t]*(.+)$/m)?.[1]?.replace(/^(["'])(.*)\1$/, "$2");
  }
  const clean = typeof description === "string" ? description.replace(/\s+/g, " ").trim() : "";
  return { description: clean || undefined, body: text.slice(match[0].length), hasFrontMatter: true };
}

// One chunk per heading section, split on paragraph boundaries when a section is longer than CHUNK_CHARS.
export function chunkBody(body: string): Chunk[] {
  const sections: Array<{ heading: string; lines: string[] }> = [{ heading: "", lines: [] }];
  const stack: Array<{ level: number; title: string }> = [];
  let fenced = false;
  for (const line of body.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const match = fenced ? null : line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (!match) {
      sections.at(-1)!.lines.push(line);
      continue;
    }
    while (stack.length && stack.at(-1)!.level >= match[1].length) stack.pop();
    stack.push({ level: match[1].length, title: match[2] });
    sections.push({ heading: stack.map((item) => item.title).join(" › "), lines: [] });
  }
  const chunks: Chunk[] = [];
  for (const section of sections) {
    const text = section.lines.join("\n").trim();
    if (!text) continue;
    for (const part of splitText(text, CHUNK_CHARS)) chunks.push({ heading: section.heading, ord: chunks.length, text: part });
  }
  return chunks;
}

function splitText(text: string, max: number): string[] {
  if (text.length <= max) return [text];
  const parts: string[] = [];
  let current = "";
  const push = (piece: string, separator: string) => {
    if (current && current.length + separator.length + piece.length > max) {
      parts.push(current);
      current = "";
    }
    current = current ? `${current}${separator}${piece}` : piece;
  };
  for (const paragraph of text.split(/\n{2,}/)) {
    if (paragraph.length <= max) {
      push(paragraph, "\n\n");
      continue;
    }
    for (const line of paragraph.split("\n")) {
      for (let at = 0; at < line.length || at === 0; at += max) push(line.slice(at, at + max), "\n");
    }
  }
  if (current) parts.push(current);
  return parts;
}

// Index one file's content. Chunks are replaced as a unit.
export function indexFile(db: Database, path: string, content: string, mtime: number) {
  const { description, body } = parseFrontMatter(content);
  const chunks = chunkBody(body);
  const insert = db.query("INSERT INTO fact_chunks(path, heading, ord, text, fts_text, hash) VALUES (?, ?, ?, ?, ?, ?)");
  db.transaction(() => {
    db.query("DELETE FROM fact_chunks WHERE path = ?").run(path);
    db.query(`
      INSERT INTO fact_files(path, mtime, hash, description) VALUES (?, ?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET mtime = excluded.mtime, hash = excluded.hash, description = excluded.description
    `).run(path, mtime, sha(content), description ?? null);
    for (const chunk of chunks) {
      const indexed = expandIdentifiers(redact([description, chunk.heading, chunk.text].filter(Boolean).join("\n")));
      insert.run(path, chunk.heading, chunk.ord, chunk.text, indexed, sha(indexed));
    }
  }).immediate();
}

export function removeFile(db: Database, path: string) {
  db.transaction(() => {
    db.query("DELETE FROM fact_chunks WHERE path = ?").run(path);
    db.query("DELETE FROM fact_files WHERE path = ?").run(path);
  }).immediate();
}

const lastSync = new Map<string, number>();

// Bring the index in line with the files: add, update and remove by mtime, then content hash.
// Throttled so a burst of recall runs scans once; `force` skips the throttle only.
export function syncFacts(db: Database, options: { root?: string; force?: boolean } = {}): { added: number; updated: number; removed: number } {
  const result = { added: 0, updated: 0, removed: 0 };
  const root = options.root ?? factsDirectory();
  const key = `${db.filename}\0${root}`;
  const now = Date.now();
  if (!options.force && now - (lastSync.get(key) ?? 0) < SYNC_THROTTLE_MS) return result;
  lastSync.set(key, now);

  const known = new Map((db.query("SELECT path, mtime, hash FROM fact_files").all() as Array<{ path: string; mtime: number; hash: string }>)
    .map((row) => [row.path, row]));
  for (const absolute of listFactPaths(root)) {
    const path = relative(root, absolute).split("\\").join("/");
    let mtime: number;
    let content: string;
    try {
      mtime = statSync(absolute).mtimeMs;
      const row = known.get(path);
      if (row && row.mtime === mtime) {
        known.delete(path);
        continue;
      }
      content = readFileSync(absolute, "utf8");
    } catch {
      continue;
    }
    const row = known.get(path);
    known.delete(path);
    if (row && row.hash === sha(content)) {
      db.query("UPDATE fact_files SET mtime = ? WHERE path = ?").run(mtime, path);
      continue;
    }
    indexFile(db, path, content, mtime);
    if (row) result.updated++;
    else result.added++;
  }
  for (const path of known.keys()) {
    removeFile(db, path);
    result.removed++;
  }
  return result;
}

export function searchFacts(db: Database, input: { terms: string[]; includeAll?: boolean; limit?: number }): FactHit[] {
  const terms = collectTerms({ terms: input.terms });
  const match = buildMatch(terms, input.includeAll ?? false);
  if (!match) return [];
  const limit = Math.min(50, Math.max(1, Math.floor(input.limit ?? 10)));
  let rows: Array<{ path: string; heading: string; ord: number; text: string; score: number; mtime: number }>;
  try {
    rows = db.query(`
      SELECT c.path, c.heading, c.ord, c.text, f.mtime, bm25(fact_chunks_fts) AS score
      FROM fact_chunks_fts
      JOIN fact_chunks c ON c.id = fact_chunks_fts.rowid
      JOIN fact_files f ON f.path = c.path
      WHERE fact_chunks_fts MATCH ?
      ORDER BY score LIMIT ?
    `).all(match, limit) as typeof rows;
  } catch (error) {
    // A database older than schema v4 has no facts index yet.
    if (/no such table/.test(String(error))) return [];
    throw error;
  }
  return rows.map((row) => ({
    path: row.path, heading: row.heading, ord: row.ord, score: row.score, mtime: row.mtime,
    snippet: makeSnippet(redact(row.text), terms),
  }));
}

// Facts rank slightly above messages with an equal bm25 score: they are curated and distilled.
const FACT_BOOST = 1.1;

// Fact hits shaped like message hits, so recall can rank, filter and dedupe both together.
export function factHitsAsHits(hits: FactHit[]): Hit[] {
  return hits.map((hit) => ({
    messageId: `fact:${hit.path}#${hit.ord}`, sessionId: "", sessionTitle: hit.heading, ts: hit.mtime, role: "fact",
    snippet: hit.snippet, score: hit.score * FACT_BOOST, fact: { path: hit.path, heading: hit.heading },
  }));
}

export function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
