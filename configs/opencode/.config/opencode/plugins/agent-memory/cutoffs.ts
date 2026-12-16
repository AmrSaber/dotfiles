import { EPISODE_BOOST } from "./episodes";
import type { FactHit } from "./facts";
import type { LedgerEntry } from "./haiku";
import { toStored, type StoredHit } from "./injection";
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
  facts: StoredHit[];
  // Candidates before and after the ledger, for the log.
  fetched: { episodes: number; facts: number };
  fresh: { episodes: number; facts: number };
}

const FACT_SNIPPET_CHARS = 160;

// Each kind is judged on its own. The ledger comes first, so a hit the session already holds never takes a cap slot. Similar hits are not merged: overlapping episodes or facts are acceptable.
export function selectInjection(pool: Pool, ledger: LedgerEntry[], termCount: number, cutoffs: Cutoffs = RECALL_CUTOFFS): Selection {
  const held = new Set(ledger.map((entry) => entry.id));
  const isNew = (hit: { messageId: string }) => !held.has(hit.messageId);

  const episodes = pool.episodes.filter(isNew).sort((a, b) => a.score - b.score);
  const facts = factHits(pool.facts).filter(isNew);

  const episodeLimit = -cutoffs.episodes.perTermBm25 * termCount;
  return {
    // searchEpisodes boosts the score, and the calibration used the raw one.
    episodes: episodes.filter((hit) => hit.score / EPISODE_BOOST <= episodeLimit).slice(0, cutoffs.episodes.max).map(toStored),
    facts: facts.filter((hit) => (hit.matched ?? 0) >= cutoffs.facts.minTerms).slice(0, cutoffs.facts.max).map(toStored),
    fetched: { episodes: pool.episodes.length, facts: pool.facts.length },
    fresh: { episodes: episodes.length, facts: facts.length },
  };
}

// A fact is identified by its file path: once a file is in the session, the agent opens it to read the rest, so no other
// paragraph of it is injected. Only the best chunk of a file counts, and its heading tells the agent where to look.
// Input comes best first.
function factHits(hits: FactHit[]): Array<Hit & { matched: number }> {
  const best = new Map<string, Hit & { matched: number }>();
  for (const hit of hits) {
    const id = `fact:${hit.path}`;
    if (best.has(id)) continue;
    best.set(id, {
      messageId: id, sessionId: "", sessionTitle: hit.heading || hit.path, ts: hit.mtime, role: "fact",
      snippet: hit.snippet.slice(0, FACT_SNIPPET_CHARS), score: -hit.score, matched: hit.matched, fact: { path: hit.path, heading: hit.heading },
    });
  }
  return [...best.values()];
}
