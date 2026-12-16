import { EPISODE_BOOST } from "./episodes";
import type { FactHit } from "./facts";
import type { LedgerEntry } from "./haiku";
import { dedupeByText, textKey, toStored, type StoredHit } from "./injection";
import type { Hit } from "./search";

// How the cutoffs were calibrated: 136 real prompts, Haiku's query terms (6 per prompt for 127 of them), candidates
// labelled by one judge model (Sonnet 5.5) as 0 (off topic), 1 (related) or 2 (clearly useful). The noise between
// bootstrap splits is about +-0.3 on the episode cutoff and +-1 to 2.6 on the message cutoff. The data is in
// notes/agent-memory-calibration/ (report.md, optimise-report.md, and the scripts to rerun them).
// Recalibrate after the query prompt changes (it sets the number and kind of terms) or the episode index grows.
//
// bm25 is negative and lower is better, so a cutoff is a per-term maximum multiplied by the number of query terms.
// - facts: no score exists that separates well, so the floor is "at least 2 distinct query terms in the paragraph".
//   Without a floor, about 12% of fact candidates were useful. With it, 30% were (70% related).
// - episodes: low bar. 0.6 per term is about -3.5 (-4.2 on the boosted score searchEpisodes returns). Keeps about 2.8
//   per prompt at 26% useful and 95% of the useful ones.
// - messages: high bar. 1.8 per term is about -11, and only the best 3. Keeps about 1.4 per prompt at 30% useful (80% related).
export const RECALL_CUTOFFS = {
  poolPerKind: 25,
  facts: { minTerms: 2, max: 4 },
  episodes: { perTermBm25: 0.6, max: 5 },
  messages: { perTermBm25: 1.8, maxRank: 3, perSessionCap: 2 },
};

export type Cutoffs = typeof RECALL_CUTOFFS;

export interface Pool {
  messages: Hit[];
  episodes: Hit[];
  facts: FactHit[];
}

export interface Selection {
  messages: StoredHit[];
  episodes: StoredHit[];
  facts: StoredHit[];
  // Candidates before and after the ledger, for the log.
  fetched: { messages: number; episodes: number; facts: number };
  fresh: { messages: number; episodes: number; facts: number };
}

const FACT_SNIPPET_CHARS = 160;

// Each kind is judged on its own. The ledger comes first, so a hit the session already holds never takes a rank or a cap slot.
export function selectInjection(pool: Pool, ledger: LedgerEntry[], termCount: number, cutoffs: Cutoffs = RECALL_CUTOFFS): Selection {
  const seen = { ids: new Set(ledger.map((entry) => entry.id)), texts: new Set(ledger.map(textKey)) };
  const isNew = (hit: { messageId: string; snippet: string }) => !seen.ids.has(hit.messageId) && !seen.texts.has(textKey(hit));

  const messages = dedupeByText(pool.messages.filter(isNew)).sort((a, b) => a.score - b.score);
  const episodes = dedupeByText(pool.episodes.filter(isNew)).sort((a, b) => a.score - b.score);
  const facts = dedupeByText(factHits(pool.facts).filter(isNew));

  const messageLimit = -cutoffs.messages.perTermBm25 * termCount;
  const episodeLimit = -cutoffs.episodes.perTermBm25 * termCount;
  return {
    messages: messages.slice(0, cutoffs.messages.maxRank).filter((hit) => hit.score <= messageLimit).map(toStored),
    // searchEpisodes boosts the score, and the calibration used the raw one.
    episodes: episodes.filter((hit) => hit.score / EPISODE_BOOST <= episodeLimit).slice(0, cutoffs.episodes.max).map(toStored),
    facts: facts.filter((hit) => (hit.matched ?? 0) >= cutoffs.facts.minTerms).slice(0, cutoffs.facts.max).map(toStored),
    fetched: { messages: pool.messages.length, episodes: pool.episodes.length, facts: pool.facts.length },
    fresh: { messages: messages.length, episodes: episodes.length, facts: facts.length },
  };
}

// A fact is identified by file and heading, because the chunk number shifts whenever the file changes.
// Only the best chunk of a heading counts. Input comes best first.
function factHits(hits: FactHit[]): Array<Hit & { matched: number }> {
  const best = new Map<string, Hit & { matched: number }>();
  for (const hit of hits) {
    const id = `fact:${hit.path}#${hit.heading}`;
    if (best.has(id)) continue;
    best.set(id, {
      messageId: id, sessionId: "", sessionTitle: hit.heading || hit.path, ts: hit.mtime, role: "fact",
      snippet: hit.snippet.slice(0, FACT_SNIPPET_CHARS), score: -hit.score, matched: hit.matched, fact: { path: hit.path, heading: hit.heading },
    });
  }
  return [...best.values()];
}
