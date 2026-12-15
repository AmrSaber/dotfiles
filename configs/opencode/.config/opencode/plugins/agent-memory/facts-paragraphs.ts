import { parseFrontMatter } from "./facts";

export interface Paragraph {
  // 1-based position among the file's paragraphs, headings included.
  ordinal: number;
  heading: boolean;
  text: string;
  // Character offsets of the text in the whole file (front matter included).
  start: number;
  end: number;
}

const HEADING = /^#{1,6}\s+\S/;
const FENCE = /^\s*(```|~~~)/;
const LIST_ITEM = /^([-*+]|\d+[.)])\s/;

// Paragraphs are blocks separated by blank lines. A heading is its own paragraph, and every top-level list item is one too,
// because facts files keep one statement per bullet. The front matter belongs to no paragraph.
export function splitParagraphs(content: string): Paragraph[] {
  const bodyStart = content.length - parseFrontMatter(content).body.length;
  const paragraphs: Paragraph[] = [];
  let block: { start: number; end: number } | undefined;
  let fenced = false;
  const close = () => {
    if (!block) return;
    const text = content.slice(block.start, block.end).trimEnd();
    paragraphs.push({ ordinal: paragraphs.length + 1, heading: HEADING.test(text) && !text.includes("\n"), text, start: block.start, end: block.start + text.length });
    block = undefined;
  };
  let offset = bodyStart;
  for (const line of content.slice(bodyStart).split("\n")) {
    const lineEnd = offset + line.length;
    const inFence = fenced || FENCE.test(line);
    if (FENCE.test(line)) fenced = !fenced;
    if (!inFence && !line.trim()) close();
    else if (!inFence && HEADING.test(line)) { close(); block = { start: offset, end: lineEnd }; close(); }
    else if (!inFence && LIST_ITEM.test(line)) { close(); block = { start: offset, end: lineEnd }; }
    else if (block) block.end = lineEnd;
    else block = { start: offset, end: lineEnd };
    offset = lineEnd + 1;
  }
  close();
  return paragraphs;
}
