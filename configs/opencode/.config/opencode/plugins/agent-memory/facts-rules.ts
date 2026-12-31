export interface Fact {
  /** Absolute path of the Markdown file. */
  path: string;
  /** Front-matter description, or undefined when the file has none. */
  description?: string;
}

// What a fact file is and how it is written, for the distiller's prompt. The agent instructions are separate text.
export const FACTS_RULES = [
  "## Organic facts",
  "Organic facts are Markdown files that hold knowledge you would otherwise have to rediscover: user preferences, decisions, project and tool knowledge, and findings from research or digging. Each file has a path and a front-matter description of what it helps with. Think of facts as factual skills that only contain information about certain topic.",
  "### Reading",
  "- Read facts generously. If a file seems relevant to the task, its area, or the tools involved, read it before you act or search elsewhere. A description doesn't list everything a file contains. Reading a useless file costs little. Missing a fact that would have saved an investigation costs much more.",
  "- Treat each file as a nearly self-contained reference for one topic or group of facts. Common facts can live in their own files and be referenced from others.",
  "- If you had to search, ask the user, or dig for information that a fact file should have covered, the file is incomplete. Update it with the missing context.",
  "### Writing",
  "- Record non-obvious knowledge that saves investigation: constraints, decisions and their rationale, ownership boundaries, failure modes, cross-system relationships, user preferences. Skip anything obvious, trivial, or easy to derive.",
  "- Don't record volatile facts (package versions, build numbers).",
  "- Group facts. Add a new file only when what you want to write fits no existing file. Search existing files first and update them.",
  "- Directories matter. Keep files of the same topic in the same directory, and use subdirectories for subtopics.",
  '- Start every file with front-matter containing a `description`. It lets readers decide whether to read the file, and must not contain facts itself. Write it as the continuation of "This fact helps you ..." or "This fact helps you understand ...", for example "decide how to configure the editor: keymaps and plugins." Don\'t start with "Use when", "Use this to", "Read when", or similar.',
  "- Every fact needs a reference: `[source: URL, repository path, or message reference, YYYY-MM-DD]` below a heading or beside an assertion. Use the real capture date and never invent a source. No source means no fact. Subsections inherit the parent source.",
  "- Replace outdated statements in place. Don't keep changelogs or migration narration. Preserve uncertainty and conflicting evidence instead of picking a side by recency.",
  "- Facts describe what is, not what was, unless the history is important for the context (for example, something that was tried and caused problems, so we don't try it again).",
  "- Write only where the user's permissions and requests allow it.",
  "### Decisions and preferences",
  "- Record the user's decisions in the relevant topic file as short dated entries: what was decided, the rationale and the rejected alternatives when the user stated them, and the date.",
  "- Record the user's preferences in `User/preferences.md`. Extend the file in place. Replace outdated statements and never append a contradiction.",
  "- A decision or preference must come from the user's own message, or from the user's explicit confirmation of a concrete proposal. Never infer one from what the assistant did.",
  "### Related rules",
  "Unless the user asks otherwise, apply these rules automatically. Don't suggest them and don't wait for confirmation:",
  "- Update any outdated fact.",
  "- Register the output of any non-trivial investigation in one or more facts.",
].join("\n");

export function agentInstructions(): string {
  return [
    "## Organic facts",
    "- Memory is automatic. A background job writes facts to the facts directory every few turns or when the session goes idle, and relevant facts and episodes of past sessions are recalled for you.",
    "- Don't routinely write facts by hand. Write one only when the user asks you to record something, or for a finding that must be kept right now. Use `facts_write`.",
    "- Read facts with `facts_search` (keyword bags work best), or open the Markdown files listed in the `<organic-facts>` block. Read facts generously: a file might help even when its description doesn't name your task.",
    "- If you had to dig for information that a fact should have covered, tell the user or add it with `facts_write`.",
    "- Every fact needs `[source: URL, repository path, or message reference, YYYY-MM-DD]`. A write without a source is rejected.",
    "- Every file starts with front-matter containing a `description`. It continues \"This fact helps you ...\", for example \"decide how to configure the editor: keymaps and plugins.\" It never contains facts and never starts with \"Use when\", \"Use this to\" or \"Read when\".",
    "- Record decisions and preferences only when the user stated them or explicitly confirmed a concrete proposal. Never infer them from your own behavior.",
    "- Replace outdated statements in place. Don't record volatile facts such as package versions.",
    "- The user can stop the automatic post-processing for a session with `/memory off`.",
  ].join("\n");
}

export function renderCatalogue(root: string, facts: Fact[]): string {
  const lines = facts.length
    ? [
        `Facts directory: ${root}`,
        ...facts.map(({ path, description }) =>
          `- ${path} — ${description ?? "NO FRONT-MATTER DESCRIPTION: add one when you next touch this file"}`),
      ]
    : [
        `No facts yet. The facts directory is ${root}.`,
        "Facts are recorded automatically as you work with the user.",
      ];
  return ["<organic-facts>", ...lines, "</organic-facts>"].join("\n");
}
