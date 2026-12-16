export interface ToolRef {
  name: string;
  summary: string;
}

const REDACTED = "[REDACTED]";

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, REDACTED],
  // A truncated key has no END line, so cut only the base64 lines that follow the header.
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----(?:\s*\n[A-Za-z0-9+/=]{8,}){0,100}/g, REDACTED],
  [/\b(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA|ANVA|AIPA)[A-Z0-9]{16}\b/g, REDACTED],
  [/(aws_?secret(?:_?access)?_?key\W{0,4})[A-Za-z0-9/+=]{40}\b/gi, `$1${REDACTED}`],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, REDACTED],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{20,}/gi, `$1${REDACTED}`],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/g, REDACTED],
  [/\bxox[abprse]-[A-Za-z0-9-]{10,}/g, REDACTED],
  [/\bsk-[A-Za-z0-9_-]{20,}/g, REDACTED],
  [/\bAIza[A-Za-z0-9_-]{35}\b/g, REDACTED],
  [/\b(password|passwd|pwd)(\s*[=:]\s*)(?:"[^"\s]{4,}"|'[^'\s]{4,}'|[^\s"'<>]{4,})/gi, `$1$2${REDACTED}`],
  [/\b((?:api[_-]?key|secret|token)\s*=\s*)(?:"[^"\s]{8,}"|'[^'\s]{8,}'|[^\s"'<>]{8,})/gi, `$1${REDACTED}`],
];

export function redact(text: string): string {
  let out = text;
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

// Add the split words after each camelCase or snake_case identifier, so "agent core" finds AgentCoreScorer.
export function expandIdentifiers(text: string): string {
  return text.replace(/[A-Za-z_][A-Za-z0-9_]*/g, (word) => {
    const words = identifierWords(word);
    return words.length ? `${word} ${words.join(" ")}` : word;
  });
}

// Returns [] unless the token is a compound identifier of 2 to 8 words.
export function identifierWords(token: string): string[] {
  if (!/_|[a-z0-9][A-Z]|[A-Z]{2}[a-z]/.test(token)) return [];
  const words = token
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[_\s]+/)
    .filter(Boolean)
    .map((word) => word.toLowerCase());
  return words.length >= 2 && words.length <= 8 ? words : [];
}

const SUMMARY_KEYS = ["command", "filePath", "path", "pattern", "query", "url", "description", "prompt", "name", "code"];
const SUMMARY_MAX = 120;

// Summarize the tool input only. Tool output is never stored.
export function summarizeInput(input: unknown): string {
  if (typeof input === "string") return clipSummary(input);
  if (!input || typeof input !== "object") return "";
  const record = input as Record<string, unknown>;
  for (const key of SUMMARY_KEYS) {
    const value = scalar(record[key]);
    if (value) return clipSummary(value);
  }
  for (const value of Object.values(record)) {
    const found = scalar(value);
    if (found) return clipSummary(found);
  }
  return "";
}

function scalar(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) return value.join(" ").trim();
  return "";
}

// Redact before cutting so a secret is never split across the limit.
function clipSummary(text: string): string {
  const flat = redact(text).replace(/\s+/g, " ").trim();
  return flat.length > SUMMARY_MAX ? `${flat.slice(0, SUMMARY_MAX - 1)}…` : flat;
}

// Works for both the plugin API shape and the OpenCode database JSON (`name` or legacy `tool`).
export function fromAssistantParts(parts: unknown): { text: string; tools: ToolRef[] } {
  const texts: string[] = [];
  const tools: ToolRef[] = [];
  for (const part of Array.isArray(parts) ? parts : []) {
    if (!part || typeof part !== "object") continue;
    const p = part as any;
    if (p.type === "text" && typeof p.text === "string") texts.push(p.text);
    else if (p.type === "tool") {
      const name = String(p.name ?? p.tool ?? "").trim();
      if (name) tools.push({ name, summary: summarizeInput(p.state?.input) });
    }
  }
  return { text: texts.join("\n").trim(), tools };
}

export function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

// Models wrap JSON in fences or prose and sometimes drop the quotes around keys, so parse the outermost braces and
// accept bare keys. Returns undefined when the text has no braces; throws the JSON error when the braces hold no JSON.
export function parseLooseJson(text: string): any {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  const body = text.slice(start, end + 1);
  try {
    return JSON.parse(body);
  } catch (first) {
    try {
      return JSON.parse(body.replace(/([{,]\s*)([A-Za-z_][A-Za-z0-9_]*)\s*:/g, '$1"$2":'));
    } catch {
      throw first;
    }
  }
}
