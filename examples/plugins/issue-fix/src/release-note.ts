// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The release note of the pull request body (docs/design-issue-fix-graph.md, "The release note section"): with the
 * profile's `pullRequest.releaseNote`, the body carries a section that says what the project's users notice, or NONE. A
 * project's release script collects these sections from its merged pull requests, so the note is used only when such a
 * script reads back exactly what the implementer wrote. This module holds the pure parts: how a script reads a section
 * (`readSection`), and what makes the implementer's text a note.
 */

/** What the body says when users notice nothing. */
export const NO_NOTE = "NONE";
/** Most lines of one note: more is a description of the change, not a note. */
export const MAX_NOTE_LINES = 5;
/** Most characters of one line. */
export const MAX_NOTE_LINE_CHARS = 300;

/** The body's release note: its lines (none for NONE), or why the body has no section. */
export type ReleaseNote = { lines: string[] } | { problem: string };

/** The section in the body: its heading, then one paragraph, a list of several lines, or NONE. */
export function renderSection(heading: string, lines: readonly string[]): string[] {
  return [`### ${heading}`, "", ...(lines.length === 0 ? [NO_NOTE] : lines.length === 1 ? lines : lines.map((line) => `- ${line}`))];
}

// What follows reads a body as apache/skywalking-banyandb's scripts/release_notes.py does (`release_note`, `plain_item`):
// the strictest reader known, so a note that survives it survives a plainer one.
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)[\s#:]*$/;
const FENCE = /^\s*(?:```|~~~)/;
const RULE = /^\s*([-*_])(?:\s*\1){2,}\s*$/;
const TASK = /^\s*[-*+]\s+\[[ xX]\]/;
const ITEM = /^\s*(?:[-*+]|\d+[.)])\s+/;
const BLOCK_MARKERS = /^(?:(?:#+|>+|[-*+]|\d+[.)])\s+)+/;
const FOOTER = /^[^\p{L}\p{N}_]*(?:Generated with|Co-authored-by:|Signed-off-by:)/iu;
/** Code comes first, so a comment marker quoted in it starts no comment; a comment never closed runs to the end. */
const CODE_OR_COMMENT = /((?<![^\n]) *(```|~~~)[\s\S]*?(?<![^\n]) *\2|`+[^`\n]+`+)|<!--[\s\S]*?(?:-->|$)/g;
const LINE_BREAK = /\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/;

/** One collected item as a script writes it: one line, no block markers, HTML outside code escaped. */
function plainItem(text: string): string {
  const line = text.replace(/[\p{C}\p{Z}]/gu, " ").trim().replace(/ +/g, " ").replace(BLOCK_MARKERS, "");
  return line
    .split(/(`+[^`]+`+)/)
    .map((part, i) => (i % 2 === 0 ? part.replace(/<(?=[A-Za-z/!?])/g, "&lt;") : part))
    .join("");
}

/** The items a release script reads from the section `heading` of `body`: none for NONE, undefined without the section or with an empty one. */
export function readSection(body: string, heading: string): string[] | undefined {
  const wanted = heading.toLowerCase();
  const items: string[] = [];
  let level = 0;
  let fenced = false;
  let joining = false;
  for (const line of body.replace(CODE_OR_COMMENT, (_, code: string | undefined) => code ?? "").split(LINE_BREAK)) {
    if (FENCE.test(line)) {
      fenced = !fenced;
      joining = false;
      continue;
    }
    const found = fenced ? null : HEADING.exec(line);
    if (level === 0) {
      if (found !== null && found[2]!.toLowerCase() === wanted) level = found[1]!.length;
      continue;
    }
    if (found !== null) {
      if (found[1]!.length <= level) break;
      joining = false;
    } else if (!fenced && (RULE.test(line) || TASK.test(line))) break;
    else if (line.trim() === "" || FOOTER.test(line)) joining = false;
    else if (joining && !ITEM.test(line)) items[items.length - 1] += ` ${line}`;
    else {
      items.push(line);
      joining = true;
    }
  }
  const read = items.map(plainItem).filter((item) => item !== "");
  return read.length === 0 ? undefined : read.filter((item) => !isNone(item));
}

/** Whether a section read from a body is the note: the same lines in the same order, or NONE for none. */
export const sameNote = (read: readonly string[] | undefined, lines: readonly string[]): boolean =>
  read !== undefined && read.length === lines.length && read.every((item, i) => item === lines[i]);

const isNone = (line: string): boolean => ["none", "n/a"].includes(line.replace(/^[`*_. ]+|[`*_. ]+$/g, "").toLowerCase());

/**
 * The implementer's `releaseNote` as its lines, or why it is not a note. As in Markdown, a list marker or a blank line
 * starts a new line and any other line continues the last one, so wrapped text stays one line. Whether a release script
 * reads the lines back from the body is the caller's check (`sameNote`).
 */
export function parseReleaseNote(value: unknown): ReleaseNote {
  const missing = { problem: "the implementer's record gives no release note" };
  // Notes given as a list of texts are what a "- " list would say.
  const given: unknown = Array.isArray(value) && value.every((item) => typeof item === "string") ? value.join("\n\n") : value;
  if (typeof given !== "string") return given === undefined || given === null ? missing : { problem: "the release note in the implementer's record is not text" };
  const lines: string[] = [];
  let joining = false;
  for (const raw of given.split(/\r?\n/)) {
    if (raw.trim() === "") {
      joining = false;
      continue;
    }
    if (/[\p{C}\p{Zl}\p{Zp}]/u.test(raw.replace(/\t/g, " "))) return { problem: "the release note holds control or invisible characters" };
    if ([HEADING, FENCE, RULE, TASK, FOOTER].some((structure) => structure.test(raw))) return { problem: `the release note holds more than plain lines: ${JSON.stringify(raw.trim().slice(0, 80))}` };
    const text = raw.trim().replace(/^•\s+/, "- ").replace(ITEM, "").trim().replace(/\s+/g, " ");
    if (joining && !ITEM.test(raw) && !/^\s*•\s/.test(raw)) lines[lines.length - 1] += ` ${text}`;
    else lines.push(text);
    joining = true;
  }
  if (lines.length === 0) return missing;
  if (lines.length === 1 && isNone(lines[0]!)) return { lines: [] };
  if (lines.some(isNone)) return { problem: `the release note says ${NO_NOTE} beside other text` };
  if (lines.length > MAX_NOTE_LINES) return { problem: `the release note has ${lines.length} lines, more than ${MAX_NOTE_LINES}` };
  const long = lines.find((line) => line.length > MAX_NOTE_LINE_CHARS);
  if (long !== undefined) return { problem: `a line of the release note has ${long.length} characters, more than ${MAX_NOTE_LINE_CHARS}` };
  return { lines };
}
