export const RECALL_KEY = "recalled-memory";

// Messages that need no past context. Compared after lowercasing and stripping punctuation.
export const ACKNOWLEDGEMENTS = [
  "yes", "yep", "yeah", "ok", "okay", "sure", "no", "nope", "continue", "go ahead", "go on", "proceed",
  "thanks", "thank you", "thanks a lot", "thx", "lgtm", "looks good", "looks good to me", "sounds good",
  "do it", "ship it", "great", "perfect", "nice", "done", "keep going", "carry on", "yes please", "yes do it",
];

const MIN_CHARS = 12;
const SYSTEM_PREFIXES = ["[slack-bridge", "[slack-recover", "<recalled-memory"];

// Return why a message needs no recall, or undefined when it is worth a search.
export function gateReason(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (SYSTEM_PREFIXES.some((prefix) => trimmed.startsWith(prefix))) return "system_message";
  const text = stripSlackPrefix(trimmed);
  if (!text) return "empty";
  if (text.startsWith("You are a subagent")) return "subagent";
  if (text.length < MIN_CHARS) return "too_short";
  if (ACKNOWLEDGEMENTS.includes(normalize(text))) return "acknowledgement";
  return undefined;
}

export function stripSlackPrefix(text: string): string {
  return text.replace(/^\s*\[slack\]\s*/, "").trim();
}

function normalize(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, "").replace(/\s+/g, " ").trim();
}

const STOPWORDS = new Set(`the and for are but not you all can had her was one our out has have been were what when where which
who whom this that with from they will would there their then than them these those about into over also just like some any more
most other such only own same too very should could does did doing done how why let make made want need please
here after before again further once both each few while because until against between through during above below
your yours mine ours its his hers him she them theirs been being get got use used using can't don't doesn't isn't won't
look check see tell show give take put going gonna also still really actually maybe thing things something anything everything
yes okay sure thanks`.split(/\s+/));

const MAX_CHEAP_TERMS = 8;

// Keywords for the no-LLM search: the longest distinct tokens, because long tokens tend to be rarer.
export function cheapTerms(text: string): string[] {
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const token of text.match(/[\p{L}\p{N}_]+/gu) ?? []) {
    const key = token.toLowerCase();
    if (token.length < 3 || STOPWORDS.has(key) || seen.has(key) || /^\d+$/.test(token)) continue;
    seen.add(key);
    tokens.push(token);
  }
  return tokens.sort((a, b) => b.length - a.length).slice(0, MAX_CHEAP_TERMS);
}
