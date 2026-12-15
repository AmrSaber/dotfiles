import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { collectTerms, makeSnippet, type Hit } from "./search";
import { expandIdentifiers, identifierWords, redact } from "./text";
import { EPISODE_BOOST } from "./episodes";
import type { Fact } from "./facts-rules";

export const CHUNK_CHARS = 1500;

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
  // Weighted count of matched terms: higher is better.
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

interface CachedFile {
  mtime: number;
  size: number;
  description?: string;
  chunks: SearchChunk[];
}

interface SearchChunk extends Chunk {
  // Lower-cased description, heading and path: a match here ranks higher.
  meta: string;
  // Lower-cased redacted text with identifiers also split into words, so "agent core scorer" finds AgentCoreScorer.
  haystack: string;
  text: string;
}

// Per facts directory: parsed files by relative path. Entries are validated by mtime and size on every query.
const cache = new Map<string, Map<string, CachedFile>>();

const MAX_TERMS = 20;
const MAX_COUNT = 5;
const META_BOOST = 1.5;

// Grep the Markdown directly: stat every file, re-chunk only the changed ones, then score the chunks.
// A manual edit shows on the next query because nothing is throttled.
export function searchFacts(input: { terms: string[]; includeAll?: boolean; limit?: number; root?: string }): FactHit[] {
  const terms = collectTerms({ terms: input.terms }).slice(0, MAX_TERMS).map((raw) => {
    const term = raw.replace(/\*$/, "").toLowerCase().slice(0, 100);
    return { term, alternatives: [term, ...(identifierWords(raw).length ? [identifierWords(raw).join(" ")] : [])] };
  }).filter((group) => group.term);
  if (!terms.length) return [];
  const limit = Math.min(50, Math.max(1, Math.floor(input.limit ?? 10)));
  const includeAll = input.includeAll ?? false;
  const root = input.root ?? factsDirectory();
  const snippetTerms = terms.flatMap((group) => group.alternatives);

  const hits: FactHit[] = [];
  for (const [path, file] of loadFiles(root)) {
    for (const chunk of file.chunks) {
      const score = scoreChunk(chunk, terms, includeAll);
      if (score <= 0) continue;
      hits.push({ path, heading: chunk.heading, ord: chunk.ord, score, mtime: file.mtime, snippet: makeSnippet(chunk.text, snippetTerms) });
    }
  }
  return hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path) || a.ord - b.ord).slice(0, limit);
}

function scoreChunk(chunk: SearchChunk, terms: Array<{ alternatives: string[] }>, includeAll: boolean): number {
  let total = 0;
  for (const group of terms) {
    const count = Math.max(...group.alternatives.map((alternative) => countOf(chunk.haystack, alternative)));
    const inMeta = group.alternatives.some((alternative) => chunk.meta.includes(alternative));
    if (!count && !inMeta) {
      if (includeAll) return 0;
      continue;
    }
    total += (1 + Math.log(Math.max(1, count))) * (inMeta ? META_BOOST : 1);
  }
  return total;
}

function countOf(haystack: string, needle: string): number {
  let count = 0;
  for (let at = haystack.indexOf(needle); at >= 0 && count < MAX_COUNT; at = haystack.indexOf(needle, at + needle.length)) count++;
  return count;
}

function loadFiles(root: string): Map<string, CachedFile> {
  const known = cache.get(root) ?? new Map<string, CachedFile>();
  const current = new Map<string, CachedFile>();
  for (const absolute of listFactPaths(root)) {
    const path = relative(root, absolute).split("\\").join("/");
    try {
      const stat = statSync(absolute);
      const old = known.get(path);
      current.set(path, old && old.mtime === stat.mtimeMs && old.size === stat.size ? old : parseFile(path, readFileSync(absolute, "utf8"), stat));
    } catch {
      // The file vanished between listing and reading; skip it.
    }
  }
  cache.set(root, current);
  return current;
}

function parseFile(path: string, content: string, stat: { mtimeMs: number; size: number }): CachedFile {
  const { description, body } = parseFrontMatter(content);
  const chunks = chunkBody(body).map((chunk): SearchChunk => {
    const text = redact(chunk.text);
    return {
      ...chunk, text,
      meta: expandIdentifiers([path, description, chunk.heading].filter(Boolean).join("\n")).toLowerCase(),
      haystack: expandIdentifiers(text).toLowerCase(),
    };
  });
  return { mtime: stat.mtimeMs, size: stat.size, description, chunks };
}

// Facts rank slightly above messages with an equal score, and below episodes: they are curated and distilled.
const FACT_BOOST = 1.1;

// Fact hits shaped like message hits, so recall can rank, filter and dedupe all kinds together. Fact scores are
// weighted term counts (higher is better), so map them onto the bm25 scale (negative, lower is better): the best fact
// ties with the best message times the boost (or with the best episode, undone of its boost), and the ratios among facts stay.
export function alignFactScores(messageHits: Hit[], episodeHits: Hit[], factHits: FactHit[]): Hit[] {
  if (!factHits.length) return [];
  const best = Math.max(...factHits.map((hit) => hit.score));
  const anchor = messageHits.length
    ? Math.min(...messageHits.map((hit) => hit.score))
    : episodeHits.length ? Math.min(...episodeHits.map((hit) => hit.score)) / EPISODE_BOOST : -1;
  const target = (anchor < 0 ? anchor : -1) * FACT_BOOST;
  return factHits.map((hit) => ({
    messageId: `fact:${hit.path}#${hit.ord}`, sessionId: "", sessionTitle: hit.heading, ts: hit.mtime, role: "fact",
    snippet: hit.snippet, score: target * (hit.score / best), fact: { path: hit.path, heading: hit.heading },
  }));
}

export function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
