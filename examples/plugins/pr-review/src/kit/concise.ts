// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The concise report (design-pr-review-graph.md §6.12): what the reporter owes beyond the briefing so that a maintainer can read
 * the first page in two minutes. The summary text has a word budget and one concrete example taken from the pull request's own
 * tests, documents, protos or commands (its quotes are checked against the cited lines of the diff, never invented); three
 * files to read first, each with a line; and, for a pull request stacked on another open one, which changes it merely carries.
 * This module holds the contract fragments, the budgets every section answers to, their deterministic validation and the
 * prompt text. The budgets are enforced twice: by the validator, which sends a result back, and by `repair.ts`, which cuts what
 * it can cut without a model call.
 */
import { CITE_SCHEMA, citeProblem, findFile, type Cite } from "./cites.js";
import type { PullFile } from "./snapshot.js";

/** The words of the summary text (the purpose and the overview together). */
export const MAX_SUMMARY_WORDS = 120;
export const MAX_EXAMPLE_LABEL_CHARS = 80;
export const MAX_EXAMPLE_INPUT_CHARS = 400;
export const MAX_EXAMPLE_OUTPUT_CHARS = 300;
export const MAX_READ_FIRST = 3;
export const MAX_READ_FIRST_CHARS = 120;
/** The reason a top risk spot shows on the first page, in characters. */
export const MAX_RISK_SPOT_CHARS = 140;
/** How many risk spots the first page shows; the rest of the risk map is folded. */
export const TOP_RISK_SPOTS = 3;

/** Every budget of the first page, by section, as the page and the validators read them. */
export const SECTION_BUDGETS = {
  summaryWords: MAX_SUMMARY_WORDS,
  exampleLabel: MAX_EXAMPLE_LABEL_CHARS,
  exampleInput: MAX_EXAMPLE_INPUT_CHARS,
  exampleOutput: MAX_EXAMPLE_OUTPUT_CHARS,
  readFirst: MAX_READ_FIRST,
  readFirstLine: MAX_READ_FIRST_CHARS,
  riskSpots: TOP_RISK_SPOTS,
  riskSpotLine: MAX_RISK_SPOT_CHARS,
} as const;

export const EXAMPLE_KINDS = ["none", "fix", "feature"] as const;
export type ExampleKind = (typeof EXAMPLE_KINDS)[number];

/**
 * One before/after example of the change, quoted from the diff. A fix: `input` is the failing input (a test's case, a command, a
 * query), `before` what the old code did with it (the old expectation or output), `after` what the new code does. A feature:
 * `input` is a sample request, `before` is empty, `after` what it now returns or streams. `cite` holds `input` and `after`
 * (head side); `beforeCite` holds `before` (base or head side). `none` when the pull request shows no such example (a
 * refactor, a document), with every other field empty and the cites naming no file.
 */
export interface Example {
  kind: ExampleKind;
  label: string;
  input: string;
  before: string;
  after: string;
  cite: Cite;
  beforeCite: Cite;
}

/** A file to read first and why, in one line. */
export interface ReadFirst {
  path: string;
  why: string;
}

export const emptyCite = (): Cite => ({ path: "", side: "head", start: 0, end: 0, symbol: "" });
export const emptyExample = (): Example => ({ kind: "none", label: "", input: "", before: "", after: "", cite: emptyCite(), beforeCite: emptyCite() });

const text = { type: "string" };
const strict = (required: string[], properties: Record<string, unknown>): Record<string, unknown> => ({ type: "object", additionalProperties: false, required, properties });

/** The properties the concise report adds to `change-report-v1`. */
export const CONCISE_PROPERTIES: Record<string, unknown> = {
  example: strict(["kind", "label", "input", "before", "after", "cite", "beforeCite"], {
    kind: { type: "string", enum: [...EXAMPLE_KINDS] },
    label: text,
    input: text,
    before: text,
    after: text,
    cite: CITE_SCHEMA,
    beforeCite: CITE_SCHEMA,
  }),
  readFirst: { type: "array", items: strict(["path", "why"], { path: text, why: text }) },
};
export const CONCISE_REQUIRED: string[] = ["example", "readFirst"];

const collapse = (s: string): string => s.replace(/\s+/g, " ").trim();

/** The words of a text, as a reader counts them. */
export const wordCount = (s: string): number => (collapse(s) === "" ? 0 : collapse(s).split(" ").length);

/** The text of the lines `c` names on its side, joined by newlines; undefined when the file or the lines are not in the diff. */
export function citedText(c: Cite, files: readonly PullFile[]): string | undefined {
  const file = findFile(files, c.path);
  if (file === undefined || c.start < 1) return undefined;
  const lines = file.parsed.lines.filter((l) => {
    const n = c.side === "head" ? (l.kind === "del" ? undefined : l.line) : l.kind === "del" ? l.line : l.baseLine;
    return n !== undefined && n >= c.start && n <= c.end;
  });
  return lines.length === 0 ? undefined : lines.map((l) => l.text).join("\n");
}

/** Whether `quote` is in `haystack`, with whitespace of any kind alike (a quote may join lines the diff breaks). */
export const quoted = (quote: string, haystack: string): boolean => collapse(haystack).includes(collapse(quote));

/** Why a summary's words are too many, or undefined. */
export function summaryWordProblem(purpose: string | undefined, overview: string | undefined): string | undefined {
  const words = wordCount(purpose ?? "") + wordCount(overview ?? "");
  return words > MAX_SUMMARY_WORDS ? `the summary text (purpose and overview together) is ${words} words, more than ${MAX_SUMMARY_WORDS}: say what the change does for a user in plain words, with fewer identifiers` : undefined;
}

/** What is wrong with the example: bounds, a kind that needs a part, and each quote against the lines it cites. */
export function exampleProblems(e: Example, files: readonly PullFile[], problems: string[]): void {
  const at = "example";
  if (!(EXAMPLE_KINDS as readonly string[]).includes(e.kind)) {
    problems.push(`${at}: kind ${JSON.stringify(e.kind)} is none of ${EXAMPLE_KINDS.join(", ")}`);
    return;
  }
  const fields: Array<[string, string, number]> = [["label", e.label, MAX_EXAMPLE_LABEL_CHARS], ["input", e.input, MAX_EXAMPLE_INPUT_CHARS], ["before", e.before, MAX_EXAMPLE_OUTPUT_CHARS], ["after", e.after, MAX_EXAMPLE_OUTPUT_CHARS]];
  for (const [name, value, max] of fields) if (value.length > max) problems.push(`${at}: ${name} is ${value.length} characters, more than ${max}`);
  if (e.kind === "none") {
    if (fields.some(([, v]) => v.trim() !== "") || e.cite.path !== "" || e.beforeCite.path !== "") problems.push(`${at}: kind none has no text and no cite: leave every field empty (cites with an empty path and 0 and 0)`);
    return;
  }
  if (e.label.trim() === "") problems.push(`${at}: the label is empty (say in a few words what the example shows)`);
  if (e.input.trim() === "") problems.push(`${at}: the input is empty`);
  if (e.after.trim() === "") problems.push(`${at}: after is empty`);
  if (e.kind === "fix" && e.before.trim() === "") problems.push(`${at}: a fix example needs before, what the old code did with the input`);
  if (e.kind === "feature" && e.before.trim() !== "") problems.push(`${at}: a feature example has no before: leave it empty`);
  const quote = (name: string, value: string, c: Cite): void => {
    if (value.trim() === "") return;
    const before = problems.length;
    citeProblem(c, files, `${at} ${name === "before" ? "beforeCite" : "cite"}`, problems, true);
    if (problems.length > before) return;
    const lines = citedText(c, files);
    if (lines === undefined) problems.push(`${at}: ${name} cites ${c.path}:${c.start}-${c.end}, which shows no line of the diff`);
    else if (!quoted(value, lines)) problems.push(`${at}: ${name} is not in the lines ${c.path}:${c.start}-${c.end} (${c.side}) it cites: copy it exactly from those lines, never write it yourself`);
  };
  quote("input", e.input, e.cite);
  quote("after", e.after, e.cite);
  quote("before", e.before, e.beforeCite);
}

/** What is wrong with the files to read first. */
export function readFirstProblems(list: readonly ReadFirst[], files: readonly PullFile[], problems: string[]): void {
  if (list.length > MAX_READ_FIRST) problems.push(`readFirst has ${list.length} files, more than ${MAX_READ_FIRST}`);
  const want = Math.min(MAX_READ_FIRST, files.length);
  if (list.length < want) problems.push(`readFirst has ${list.length} file(s); name ${want}, the ones a reader should open first`);
  const seen = new Set<string>();
  list.forEach((r, i) => {
    const at = `readFirst ${i + 1}`;
    if (findFile(files, r.path) === undefined) problems.push(`${at}: ${r.path} is not a file of the pull request`);
    if (seen.has(r.path)) problems.push(`${at}: ${r.path} appears twice`);
    seen.add(r.path);
    if (r.why.trim() === "") problems.push(`${at}: the line is empty`);
    else if (r.why.length > MAX_READ_FIRST_CHARS) problems.push(`${at}: the line is ${r.why.length} characters, more than ${MAX_READ_FIRST_CHARS}`);
    else if (/[\r\n]/.test(r.why)) problems.push(`${at}: the line has a line break`);
  });
}

/** What the reporter is told of the concise report. */
export const CONCISE_PROMPT = [
  `The first page of the report is read in two minutes, so it is short and concrete. Its budgets are enforced; a result over one is sent back.`,
  `- "purpose" and "overview" together are at most ${MAX_SUMMARY_WORDS} words. The overview opens with what a user or operator sees differently, in plain words ("Clients can now stream measure query results as they are produced"), then, in a sentence or two, how. Few identifiers: one or two in backticks, not a list.`,
  `- "example": ONE concrete before/after taken from the pull request's own tests, documents, protos or commands, copied exactly from the cited lines (the plugin checks every quote against them; an invented or reworded one is sent back). kind "fix": input is the failing input (a test's case, a command, a query), before what the old code did with it (the old expectation or output, cited in beforeCite, a base-side line of a changed test or the old doc), after what the new code does (the new expectation, in cite). kind "feature": input is a sample request, before is empty, after what it now returns or streams (cite holds both). label says in a few words what the example shows (at most ${MAX_EXAMPLE_LABEL_CHARS} characters). input is at most ${MAX_EXAMPLE_INPUT_CHARS} characters, before and after at most ${MAX_EXAMPLE_OUTPUT_CHARS}. When the diff has no such example (a refactor, a document, a change whose tests show no input), set kind "none", every text empty, and both cites with path "" and 0 and 0.`,
  `- "readFirst": the ${MAX_READ_FIRST} files a reader should open first (fewer only when the pull request changes fewer), each with one line of at most ${MAX_READ_FIRST_CHARS} characters on why; changed files only, the core of the change before tests and docs.`,
].join("\n");

/** The concise fields of a reporter with nothing to show: no example, nothing to read first (a test fixture, or a report of no files). */
export const emptyConcise = (): { example: Example; readFirst: ReadFirst[] } => ({ example: emptyExample(), readFirst: [] });
