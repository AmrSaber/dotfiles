import { EPISODE_BOOST } from "./episodes";
import { sha, type FactHit } from "./facts";
import type { LedgerEntry } from "./haiku";
import { toStored, type FactFile, type StoredHit } from "./injection";
import type { Hit } from "./search";

// How the cutoffs were calibrated: 136 real prompts, Haiku's query terms (6 per prompt for 127 of them), candidates
// labelled by one judge model (Sonnet 5.5) as 0 (off topic), 1 (related) or 2 (clearly useful). The noise between
// bootstrap splits is about +-0.3 on the episode cutoff. The data is in notes/agent-memory-calibration/ (report.md,
// optimise-report.md, and the scripts to rerun them).
// Recalibrate after the query prompt changes (it sets the number and kind of terms) or the episode index grows.
// Raw messages are not injected (the calibration also had a message cutoff): episodes carry the message ids, and the
// agent fetches exact details with memory_search, memory_context and memory_get.
//
// bm25 is negative and lower is better, so a cutoff is a per-term maximum multiplied by the number of query terms.
// - facts: no score exists that separates well, so the floor is "at least 2 distinct query terms in the paragraph".
//   Without a floor, about 12% of fact candidates were useful. With it, 30% were (70% related).
// - episodes: low bar. The objective is flat around 0.6 per term (about -3.5 for 6 terms, -4.2 on the boosted score
//   searchEpisodes returns), where it kept about 2.8 per prompt at 26% useful and 95% of the useful ones. The recall-weighted
//   score prefers a slightly tighter cutoff, so the cutoff is 0.65 per term.
export const RECALL_CUTOFFS = {
  poolPerKind: 25,
  facts: { minTerms: 2, max: 4 },
  episodes: { perTermBm25: 0.65, max: 5 },
};

export type Cutoffs = typeof RECALL_CUTOFFS;

export interface Pool {
  episodes: Hit[];
  facts: FactHit[];
}

export interface Selection {
  episodes: StoredHit[];
  facts: FactFile[];
  // Candidates before and after the ledger, for the log.
  fetched: { episodes: number; facts: number };
  fresh: { episodes: number; facts: number };
}

// Returns the text of a fact file as it will be injected, or undefined when it cannot be read.
export type FactReader = (path: string) => string | undefined;

const FACT_SNIPPET_CHARS = 160;
const FACT_HASH_CHARS = 12;

// Each kind is judged on its own. The ledger comes first, so a hit the session already holds never takes a cap slot. Similar hits are not merged: overlapping episodes or facts are acceptable.
export function selectInjection(pool: Pool, ledger: LedgerEntry[], termCount: number, read: FactReader, cutoffs: Cutoffs = RECALL_CUTOFFS): Selection {
  const held = new Set(ledger.map((entry) => entry.id));
  const isNew = (hit: { messageId: string }) => !held.has(hit.messageId);

  const episodes = pool.episodes.filter(isNew).sort((a, b) => a.score - b.score);
  const facts = factFiles(pool.facts, read).filter(isNew);

  const episodeLimit = -cutoffs.episodes.perTermBm25 * termCount;
  return {
    // searchEpisodes boosts the score, and the calibration used the raw one.
    episodes: episodes.filter((hit) => hit.score / EPISODE_BOOST <= episodeLimit).slice(0, cutoffs.episodes.max).map(toStored),
    facts: facts.filter((hit) => hit.matched >= cutoffs.facts.minTerms).slice(0, cutoffs.facts.max),
    fetched: { episodes: pool.episodes.length, facts: pool.facts.length },
    fresh: { episodes: episodes.length, facts: facts.length },
  };
}

// A fact is identified by its file path and a hash of the text that is injected, so a changed file counts as new and an
// unchanged one is injected once. Paragraphs of one file collapse into one entry: the best chunk stands for the file,
// and its heading and matched terms go into the file's header. A file that cannot be read is left out.
// Input comes best first.
function factFiles(hits: FactHit[], read: FactReader): Array<FactFile & { matched: number }> {
  const best = new Map<string, FactHit>();
  for (const hit of hits) if (!best.has(hit.path)) best.set(hit.path, hit);
  return [...best.values()].flatMap((hit) => {
    const content = read(hit.path);
    if (content === undefined) return [];
    return [{
      messageId: `fact:${hit.path}@${sha(content).slice(0, FACT_HASH_CHARS)}`, sessionId: "", ts: hit.mtime, title: hit.heading || hit.path,
      snippet: hit.snippet.slice(0, FACT_SNIPPET_CHARS), fact: { path: hit.path, heading: hit.heading, terms: hit.matchedTerms }, content, matched: hit.matched,
    }];
  });
}
