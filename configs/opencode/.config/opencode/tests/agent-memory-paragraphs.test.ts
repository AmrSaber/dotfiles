import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { factsDirectory } from "../plugins/agent-memory/facts";
import { splitParagraphs } from "../plugins/agent-memory/facts-paragraphs";
import { editParagraph } from "../plugins/agent-memory/facts-write";
import { factsWriteLogPath } from "../plugins/agent-memory/paths";
import { useScratchDir } from "./agent-memory-helpers";

useScratchDir();
const root = () => factsDirectory();

const FILE = [
  "---", 'description: "understand the thing."', "---", "", "# Title", "", "Intro paragraph. [source: a, 2026-11-01]", "",
  "## Section", "", "- first item [source: a, 2026-11-01]", "- second item", "  continues here [source: a, 2026-11-01]", "- third item [source: a, 2026-11-01]", "",
  "```", "code", "", "more code", "```", "", "Last paragraph. [source: a, 2026-11-01]", "",
].join("\n");

function put(path: string, content = FILE) {
  const file = join(root(), path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}

const edit = (over: Record<string, unknown>) => editParagraph({ root: root(), path: "a.md", op: "replace", paragraph: 1, expected: "", actor: "distiller", sessionId: "ses_1", ...over } as any);

test("paragraphs: front matter excluded, headings and list items on their own, fenced code whole, offsets exact", () => {
  const paragraphs = splitParagraphs(FILE);
  expect(paragraphs.map((p) => [p.ordinal, p.heading, p.text.split("\n")[0]])).toEqual([
    [1, true, "# Title"], [2, false, "Intro paragraph. [source: a, 2026-11-01]"], [3, true, "## Section"], [4, false, "- first item [source: a, 2026-11-01]"],
    [5, false, "- second item"], [6, false, "- third item [source: a, 2026-11-01]"], [7, false, "```"], [8, false, "Last paragraph. [source: a, 2026-11-01]"],
  ]);
  expect(paragraphs[4].text).toBe("- second item\n  continues here [source: a, 2026-11-01]");
  expect(paragraphs[6].text).toBe("```\ncode\n\nmore code\n```");
  for (const p of paragraphs) expect(FILE.slice(p.start, p.end)).toBe(p.text);
  expect(splitParagraphs("no front matter\n\nsecond").map((p) => p.text)).toEqual(["no front matter", "second"]);
});

test("replacing a paragraph changes only that paragraph, and the audit log keeps the old text", async () => {
  const file = put("a.md");
  const result = await edit({ paragraph: 2, expected: "Intro paragraph. [source: a, 2026-11-01]", content: "New intro. [source: msg_1, 2026-12-15]", kind: "knowledge" });
  expect(result).toMatchObject({ ok: true, before: "Intro paragraph. [source: a, 2026-11-01]" });
  expect(readFileSync(file, "utf8")).toBe(FILE.replace("Intro paragraph. [source: a, 2026-11-01]", "New intro. [source: msg_1, 2026-12-15]"));
  const entry = JSON.parse(readFileSync(factsWriteLogPath(), "utf8").trim());
  expect(entry).toMatchObject({ actor: "distiller", mode: "replace", paragraph: 2, path: "a.md", sessionId: "ses_1" });
  expect(entry.before).toContain("Intro paragraph.");
  expect(entry.after).toContain("New intro.");
});

test("a paragraph that moved is still found by its text, one that changed is stale, a heading is refused", async () => {
  const file = put("a.md");
  writeFileSync(file, FILE.replace("# Title\n", "# Title\n\nExtra paragraph above. [source: a, 2026-11-01]\n"));
  const moved = await edit({ paragraph: 2, expected: "Intro paragraph. [source: a, 2026-11-01]", content: "Moved ok. [source: msg_1, 2026-12-15]" });
  expect(moved.ok).toBe(true);
  const stale = await edit({ paragraph: 2, expected: "Intro paragraph. [source: a, 2026-11-01]", content: "again [source: msg_1, 2026-12-15]" });
  expect(stale).toMatchObject({ ok: false, error: "stale_paragraph" });
  const heading = await edit({ paragraph: 1, expected: "# Title", content: "# Other" });
  expect(heading).toMatchObject({ ok: false, error: "heading_not_editable" });
  put("b.md", "---\ndescription: \"x.\"\n---\n\nSame line.\n\nSame line.\n");
  expect(await edit({ path: "b.md", paragraph: 3, expected: "Same line.", content: "x [source: m, 2026-12-15]" })).toMatchObject({ ok: false, error: "ambiguous_paragraph" });
});

test("removing a paragraph closes the gap and is audited with its reason; the last paragraph and bad paths are refused", async () => {
  const file = put("a.md");
  const removed = await edit({ op: "remove", paragraph: 5, expected: "- second item\n  continues here [source: a, 2026-11-01]", reason: "now false" });
  expect(removed.ok).toBe(true);
  expect(readFileSync(file, "utf8")).toBe(FILE.replace("- second item\n  continues here [source: a, 2026-11-01]\n", ""));
  expect(JSON.parse(readFileSync(factsWriteLogPath(), "utf8").trim())).toMatchObject({ mode: "remove", paragraph: 5, reason: "now false", after: "" });

  put("one.md", "---\ndescription: \"x.\"\n---\n\n# H\n\nOnly one. [source: a, 2026-11-01]\n");
  expect(await edit({ path: "one.md", op: "remove", paragraph: 2, expected: "Only one. [source: a, 2026-11-01]" })).toMatchObject({ ok: false, error: "would_empty_file" });
  expect(await edit({ path: "../x.md" })).toMatchObject({ ok: false });
  symlinkSync(file, join(root(), "link.md"));
  expect(await edit({ path: "link.md" })).toMatchObject({ ok: false });
  expect(await edit({ path: "missing.md" })).toMatchObject({ ok: false });
});
