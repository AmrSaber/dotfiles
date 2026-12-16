// The human-readable `text` of each kind of log row. The text is what `logs --search` finds, so it names the subject and the outcome.

export function recallText(run: { trigger: string; skippedReason: string | null; error: string | null; hitIds: string[] | null; query: unknown }): string {
  const terms = (run.query as { fts?: unknown } | null | undefined)?.fts;
  const suffix = Array.isArray(terms) && terms.length ? `; terms: ${terms.join(" ")}` : "";
  if (run.error) return `${run.trigger} recall failed: ${run.error.slice(0, 300)}${suffix}`;
  if (run.skippedReason) return `${run.trigger} recall skipped (${run.skippedReason})${suffix}`;
  return `${run.trigger} recall injected ${run.hitIds?.length ?? 0} item(s): ${(run.hitIds ?? []).join(", ")}${suffix}`;
}

export function distillText(run: { fromSeq: number | null; toSeq: number | null; episodes: number; factsWritten: number; factsRejected: number; error: string | null }): string {
  const range = `messages ${run.fromSeq ?? "?"}-${run.toSeq ?? "?"}`;
  if (run.error) return `distill of ${range} failed: ${run.error.slice(0, 300)}`;
  return `distill of ${range}: ${run.episodes} episode(s), ${run.factsWritten} fact(s) written, ${run.factsRejected} rejected`;
}

export function auditText(entry: { actor?: string; kind?: string; mode?: string; path?: string; paragraph?: number; reason?: string; before?: string; after?: string }): string {
  const where = `${entry.path}${entry.paragraph === undefined ? "" : ` ¶${entry.paragraph}`}`;
  const change = [entry.before && `- ${entry.before.slice(0, 200)}`, entry.after && `+ ${entry.after.slice(0, 200)}`].filter(Boolean).join(" ");
  return `${entry.actor} ${entry.mode} ${entry.kind} ${where}${entry.reason ? ` (${entry.reason})` : ""}: ${change}`.replace(/\s+/g, " ").trim();
}
