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
 *
 * The reader is a newcomer: someone who has never seen the project and knows none of its background. So the first page opens with
 * the problem in plain words, then one worked example with real-looking values, explains every project-specific term once
 * (`terms`, with the profile's `report.glossary` as the maintainer's own definitions), keeps its sentences short and names no file
 * without saying what it does. `newcomerProblems` checks what code can check of that.
 */
import { CITE_SCHEMA, citeProblem, findFile, type Cite } from "./cites.js";
import type { PullFile } from "./snapshot.js";

/**
 * The words of the summary text (the purpose and the overview together). Room for a plain account of the problem and of the
 * change: the terms the text uses are explained in `terms`, which this budget does not count, so the budget never forces jargon.
 */
export const MAX_SUMMARY_WORDS = 120;
/** The visible words of the whole first page (`review.html` outside every fold, diagram and header), enforced by the page writer. */
export const VISIBLE_WORDS_BUDGET = 600;
/** The words of the example's plain-language request and results: room for real-looking values, not just a label. */
export const MAX_EXAMPLE_PLAIN_WORDS = 45;
/** How many project-specific terms the first page explains, the words of each explanation (one plain sentence) and of a term's name. */
export const MAX_TERMS = 8;
export const MAX_TERM_WORDS = 30;
export const MIN_TERM_WORDS = 3;
export const MAX_TERM_CHARS = 40;
/** The longest sentence of the summary text, the example and a line to read first, in words: short sentences. */
export const MAX_SENTENCE_WORDS = 25;
/** A line to read first says what the file does: at least this many words. */
export const MIN_READ_FIRST_WORDS = 4;
/** The words of a change card's one line, of a risk spot, of an open item's visible answer. */
export const MAX_CARD_WORDS = 24;
export const MAX_SPOT_WORDS = 16;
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
  visibleWords: VISIBLE_WORDS_BUDGET,
  examplePlainWords: MAX_EXAMPLE_PLAIN_WORDS,
  terms: MAX_TERMS,
  termWords: MAX_TERM_WORDS,
  sentenceWords: MAX_SENTENCE_WORDS,
  cardWords: MAX_CARD_WORDS,
  spotWords: MAX_SPOT_WORDS,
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
 * One before/after example of the change. It is told twice. In plain words, shown on the first page: `request` (what a user
 * sends or does), `beforeResult` (a fix: what happened before) and `result` (what happens now, or what a feature returns or
 * streams). And as evidence, quoted from the diff, shown folded: A fix: `input` is the failing input (a test's case, a command, a
 * query), `before` what the old code did with it (the old expectation or output), `after` what the new code does. A feature:
 * `input` is a sample request, `before` is empty, `after` what it now returns or streams. `cite` holds `input` and `after`
 * (head side); `beforeCite` holds `before` (base or head side). `none` when the pull request shows no such example (a
 * refactor, a document), with every other field empty and the cites naming no file.
 */
export interface Example {
  kind: ExampleKind;
  label: string;
  request: string;
  beforeResult: string;
  result: string;
  input: string;
  before: string;
  after: string;
  cite: Cite;
  beforeCite: Cite;
}

/** A project-specific word the first page uses and what it means, in one plain sentence for a reader who has never seen the project. */
export interface Term {
  term: string;
  meaning: string;
}

/** A file to read first and why, in one line. */
export interface ReadFirst {
  path: string;
  why: string;
}

export const emptyCite = (): Cite => ({ path: "", side: "head", start: 0, end: 0, symbol: "" });
export const emptyExample = (): Example => ({ kind: "none", label: "", request: "", beforeResult: "", result: "", input: "", before: "", after: "", cite: emptyCite(), beforeCite: emptyCite() });

const text = { type: "string" };
const strict = (required: string[], properties: Record<string, unknown>): Record<string, unknown> => ({ type: "object", additionalProperties: false, required, properties });

/** The properties the concise report adds to `change-report-v1`. */
export const CONCISE_PROPERTIES: Record<string, unknown> = {
  example: strict(["kind", "label", "request", "beforeResult", "result", "input", "before", "after", "cite", "beforeCite"], {
    kind: { type: "string", enum: [...EXAMPLE_KINDS] },
    label: text,
    request: text,
    beforeResult: text,
    result: text,
    input: text,
    before: text,
    after: text,
    cite: CITE_SCHEMA,
    beforeCite: CITE_SCHEMA,
  }),
  readFirst: { type: "array", items: strict(["path", "why"], { path: text, why: text }) },
  terms: { type: "array", items: strict(["term", "meaning"], { term: text, meaning: text }) },
};
export const CONCISE_REQUIRED: string[] = ["example", "readFirst", "terms"];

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

/** Product and protocol names that are written with inner capitals and are not code identifiers. */
const PLAIN_NAMES = /\b(gRPC|GitHub|BanyanDB|SkyWalking|OpenTelemetry|JavaScript|TypeScript|PostgreSQL|MySQL|NoSQL|iOS|macOS|YAML|JSON)\b/g;

/**
 * What in a text reads as code rather than plain words: backticks, calls, camel-case or snake-case names, dotted names, paths and
 * routes, URLs, operators and brackets. Undefined when the text is plain.
 */
export function identifierIn(text: string): string | undefined {
  const t = text.replace(PLAIN_NAMES, "").replace(/\b(e\.g|i\.e|etc|vs)\./gi, "");
  const found =
    t.match(/`[^`]*`/) ??
    t.match(/\b\w+\(/) ??
    t.match(/\b[a-z]+[A-Z]\w*/) ??
    t.match(/\b[A-Z][a-z0-9]+[A-Z]\w*/) ??
    t.match(/\b[A-Za-z0-9]+_[A-Za-z0-9_]+/) ??
    t.match(/\b[A-Za-z]\w*\.[A-Za-z]\w*/) ??
    t.match(/https?:\/\/\S+/) ??
    t.match(/(?:^|\s)\/[\w.-]+(?:\/[\w.-]+)*/) ??
    t.match(/\b[\w.-]+\/[\w.-]+\/[\w.-]+/) ??
    t.match(/->|=>|::|[=<>{}\[\]|]/);
  return found?.[0].trim();
}

/** Why a text for a reader is not in plain words, or undefined. */
export const plainProblem = (what: string, text: string): string | undefined => {
  const id = identifierIn(text);
  return id === undefined ? undefined : `${what} has a code identifier, ${JSON.stringify(id.slice(0, 40))}: say it in plain words, as a user would (what they do, what they see), never a name from the code`;
};

/** Why a summary's words are too many or not plain, or undefined. */
export function summaryWordProblem(purpose: string | undefined, overview: string | undefined): string | undefined {
  const words = wordCount(purpose ?? "") + wordCount(overview ?? "");
  if (words > MAX_SUMMARY_WORDS) return `the summary text (purpose and overview together) is ${words} words, more than ${MAX_SUMMARY_WORDS}: say what the change does for a user in plain words, with fewer identifiers`;
  return plainProblem("the summary text (the purpose or the overview)", `${purpose ?? ""}\n${overview ?? ""}`);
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
  const plain: Array<[string, string]> = [["request", e.request], ["beforeResult", e.beforeResult], ["result", e.result]];
  for (const [name, value] of plain) if (wordCount(value) > MAX_EXAMPLE_PLAIN_WORDS) problems.push(`${at}: ${name} is ${wordCount(value)} words, more than ${MAX_EXAMPLE_PLAIN_WORDS}`);
  if (e.kind === "none") {
    if (fields.some(([, v]) => v.trim() !== "") || plain.some(([, v]) => v.trim() !== "") || e.cite.path !== "" || e.beforeCite.path !== "") problems.push(`${at}: kind none has no text and no cite: leave every field empty (cites with an empty path and 0 and 0)`);
    return;
  }
  if (e.label.trim() === "") problems.push(`${at}: the label is empty (say in a few words what the example shows)`);
  if (e.request.trim() === "") problems.push(`${at}: request is empty (what a user sends or does, in plain words)`);
  if (e.result.trim() === "") problems.push(`${at}: result is empty (what happens now, in plain words)`);
  if (e.kind === "fix" && e.beforeResult.trim() === "") problems.push(`${at}: a fix example needs beforeResult, what happened before, in plain words`);
  if (e.kind === "feature" && e.beforeResult.trim() !== "") problems.push(`${at}: a feature example has no beforeResult: leave it empty`);
  for (const [name, value] of [["label", e.label], ...plain] as Array<[string, string]>) {
    const p = plainProblem(`${at}: ${name}`, value);
    if (p !== undefined) problems.push(p);
  }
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

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether `term` is used in `text`: a whole word or phrase, any case, with an optional plural `s`/`es`. */
export function usesTerm(text: string, term: string): boolean {
  const t = collapse(term);
  if (t === "") return false;
  return new RegExp(`(?<![\\w-])${escapeRe(t)}(?:e?s)?(?![\\w-])`, "i").test(text);
}

/** The words of the first page a reader meets, with what each is: the texts a term must be explained for. */
export interface NewcomerTexts {
  purpose?: string | undefined;
  overview?: string | undefined;
  example?: Pick<Example, "kind" | "label" | "request" | "beforeResult" | "result"> | undefined;
  readFirst?: readonly ReadFirst[] | undefined;
}

/** Every text of the first page that a newcomer reads, joined, for finding the terms it uses. */
export function newcomerText(t: NewcomerTexts): string {
  const e = t.example !== undefined && t.example.kind !== "none" ? [t.example.label, t.example.request, t.example.beforeResult, t.example.result] : [];
  return [t.purpose ?? "", t.overview ?? "", ...e, ...(t.readFirst ?? []).map((r) => r.why)].join("\n");
}

/** The glossary terms `text` uses, in the glossary's order. */
export const glossaryTermsUsed = (text: string, glossary: Readonly<Record<string, string>> | undefined): string[] => Object.keys(glossary ?? {}).filter((term) => usesTerm(text, term));

/** The sentences of a text (a full stop, `!` or `?` followed by a space and a capital, quote or digit ends one). */
const sentencesOf = (text: string): string[] => collapse(text).split(/(?<=[.!?])\s+(?=["'(`A-Z0-9])/).filter((x) => x !== "");

/** A purpose that opens with the pull request instead of the problem: "This PR adds…", "Add support for…". */
const OPENS_WITH_THE_CHANGE = /^(?:this|the)\s+(?:pr|pull request|change|patch|commit)\b|^(?:add|adds|fix|fixes|implement|implements|refactor|refactors|update|updates|remove|removes|introduce|introduces|support|supports)\b/i;

/** A quote or a digit: the example's values are real-looking, not "some value". */
const HAS_VALUE = /\d|["“”'‘’][^"“”'‘’]{2,}["“”'‘’]/;

/** What is wrong with the terms a report explains, against the page's own words: bounds, plainness and use; each problem names the term. */
export function termProblems(terms: readonly Term[], text: string, problems: string[]): void {
  if (terms.length > MAX_TERMS) problems.push(`terms has ${terms.length} entries, more than ${MAX_TERMS}: keep the ones a newcomer needs`);
  const seen = new Set<string>();
  terms.forEach((t, i) => {
    const at = `terms ${i + 1} (${JSON.stringify(t.term.slice(0, 40))})`;
    if (t.term.trim() === "") { problems.push(`${at}: the term is empty`); return; }
    if (t.term.length > MAX_TERM_CHARS) problems.push(`${at}: the term is ${t.term.length} characters, more than ${MAX_TERM_CHARS}`);
    if (seen.has(collapse(t.term).toLowerCase())) problems.push(`${at}: the term appears twice`);
    seen.add(collapse(t.term).toLowerCase());
    const words = wordCount(t.meaning);
    if (words < MIN_TERM_WORDS) problems.push(`${at}: the meaning is ${words} words: explain it in one plain sentence of at least ${MIN_TERM_WORDS}`);
    if (words > MAX_TERM_WORDS) problems.push(`${at}: the meaning is ${words} words, more than ${MAX_TERM_WORDS}: one short sentence`);
    if (sentencesOf(t.meaning).length > 1) problems.push(`${at}: the meaning is more than one sentence`);
    const plain = plainProblem(`${at}: the meaning`, t.meaning);
    if (plain !== undefined) problems.push(plain);
    if (!usesTerm(text, t.term)) problems.push(`${at}: the summary text, the example and the lines to read first never use this term: drop it`);
  });
}

/**
 * What code can check of "write for a reader who has never seen this project" (the rest is the prompt's and the checker's): short
 * sentences, a purpose that opens with the problem and not the change, an example with real-looking values, lines to read first that say
 * what the file does, the terms explained, and every glossary term the text uses among them. The glossary is the maintainer's own
 * definitions (`report.glossary`); a glossary term the text uses and `terms` lacks is a problem here, though `repair.ts` adds it first
 * when it can, so the reporter is rarely sent back for it.
 */
export function newcomerProblems(r: NewcomerTexts & { terms?: readonly Term[] | undefined }, glossary: Readonly<Record<string, string>> | undefined, problems: string[]): void {
  const long = (what: string, text: string | undefined): void => {
    for (const sentence of sentencesOf(text ?? "")) {
      const words = wordCount(sentence);
      if (words > MAX_SENTENCE_WORDS) problems.push(`${what} has a sentence of ${words} words, more than ${MAX_SENTENCE_WORDS}: split it into short sentences ("${sentence.split(" ").slice(0, 8).join(" ")}…")`);
    }
  };
  long("the purpose", r.purpose);
  long("the overview", r.overview);
  const e = r.example;
  if (e !== undefined && e.kind !== "none") for (const [name, value] of [["request", e.request], ["beforeResult", e.beforeResult], ["result", e.result]] as const) long(`the example's ${name}`, value);
  for (const [i, f] of (r.readFirst ?? []).entries()) long(`readFirst ${i + 1}`, f.why);
  if (r.purpose !== undefined && r.purpose.trim() !== "" && OPENS_WITH_THE_CHANGE.test(collapse(r.purpose))) {
    problems.push(`the purpose opens with the change ("${collapse(r.purpose).split(" ").slice(0, 4).join(" ")}…"): open with the problem in plain words, who runs into it and what goes wrong, and say what the change does in the overview`);
  }
  if (e !== undefined && e.kind !== "none" && !HAS_VALUE.test(`${e.request}\n${e.beforeResult}\n${e.result}`)) {
    problems.push("the example has no real-looking value: use a concrete number, name or quoted text a user would see (\"a 10-row answer\", \"the error 'connection refused'\"), not \"some value\" or \"the data\"");
  }
  (r.readFirst ?? []).forEach((f, i) => {
    if (wordCount(f.why) < MIN_READ_FIRST_WORDS) problems.push(`readFirst ${i + 1}: the line is ${wordCount(f.why)} words; say what the file does in a plain sentence of at least ${MIN_READ_FIRST_WORDS} words`);
  });
  const text = newcomerText(r);
  termProblems(r.terms ?? [], text, problems);
  const have = new Set((r.terms ?? []).map((t) => collapse(t.term).toLowerCase()));
  for (const term of glossaryTermsUsed(text, glossary)) {
    if (![...have].some((h) => h === term.toLowerCase() || usesTerm(term, h) || usesTerm(h, term))) problems.push(`the text uses "${term}", a project term the maintainer defines, without explaining it: add it to terms (the glossary says: ${collapse(glossary![term]!)})`);
  }
}

/** The rules every agent that writes text a newcomer reads is told: the reporter, the answerers and the diagrams. */
export const NEWCOMER_PROMPT = [
  `The reader is a newcomer: a developer who has NEVER seen this project and knows none of its background. Write so that they understand without asking anyone.`,
  `- Say the problem first, in plain words: who runs into it and what they see go wrong. Not "this pull request adds X".`,
  `- Show it with ONE concrete worked example with real-looking values (numbers, names, the text a user sees), as a before and after: what the user does, what they see now, what they should see.`,
  `- Explain every project-specific word the first time it appears, in one plain sentence, or avoid it: a component, a protocol, an internal concept, a data structure, an acronym. A word you have to look up in the code to understand is such a term. Do not assume the reader knows what a "node", "bucket", "stream", "measure" or "lifecycle" is in this project.`,
  `- Short sentences, one idea each (at most ${MAX_SENTENCE_WORDS} words). No sentence made only of jargon. Never name a file or function without saying in the same breath what it does.`,
  `- Be concise: a clear plain sentence beats a precise-sounding technical one.`,
].join("\n");

/** What an agent is told of the maintainer's glossary: the definitions to use, or nothing when the profile has none. */
export function glossaryPrompt(glossary: Readonly<Record<string, string>> | undefined): string {
  const entries = Object.entries(glossary ?? {});
  if (entries.length === 0) return "";
  return [
    `The project's glossary, written by its maintainer. When your text uses one of these words, explain it with this meaning (reworded to fit is fine, but not contradicted):`,
    ...entries.map(([term, meaning]) => `- ${term}: ${collapse(meaning)}`),
  ].join("\n");
}

/** What the reporter is told of the concise report. */
export const CONCISE_PROMPT = [
  `The first page of the report is read in two minutes, by a newcomer, so it is short, plain and concrete. Its budgets are enforced; a result over one is sent back.`,
  NEWCOMER_PROMPT,
  `- "purpose" is the PROBLEM, in plain words a user would say: who hits it and what goes wrong, not what the pull request does ("Writes to a server that was briefly overloaded keep failing, even after it has recovered"). "overview" is what changes: it opens with what a user or operator sees differently, then says in a sentence or two how. "purpose" and "overview" together are at most ${MAX_SUMMARY_WORDS} words, with NO code identifier at all (no backticks, function, type, field, flag or file names, paths, routes or camel-case names). The identifiers belong in the cites, the changes and the appendix. Terms you use are explained in "terms", which these words do not count against, so never drop an explanation to save words.`,
  `- "example": ONE worked example that shows WHY the pull request exists, told as a user would, with real-looking values: "request" (what a user sends or does, at most ${MAX_EXAMPLE_PLAIN_WORDS} words, e.g. "Ask for a 10-row measure query and set the chunk size to 4 rows"), "result" (what they get now, e.g. "The answer arrives as three chunks of 4, 4 and 2 rows, then a closing message") and, for kind "fix", "beforeResult" (what happened before, e.g. "All 10 rows came back at once, so a slow client waited for the whole answer"). Each holds at least one concrete number, name or quoted text. These three and "label" are plain words with no code identifier, and never a test assertion or a line of code. For a fix the example is a failing input and its wrong result; for a feature a sample request and what it returns or streams. The plugin also wants the evidence, copied exactly from the cited lines of the diff (a test's case, a command, a query, a proto message; it checks every quote, an invented or reworded one is sent back): "input" is the request as the code shows it, "after" the new expectation or output, "before" (fix only, otherwise empty) the old one, cited in beforeCite (a base-side line of a changed test or the old doc); cite holds input and after. label says in a few words what the example shows (at most ${MAX_EXAMPLE_LABEL_CHARS} characters). input is at most ${MAX_EXAMPLE_INPUT_CHARS} characters, before and after at most ${MAX_EXAMPLE_OUTPUT_CHARS}. When the diff has no such example (a refactor, a document, a change whose tests show no input), set kind "none", every text empty, and both cites with path "" and 0 and 0.`,
  `- "terms": at most ${MAX_TERMS} entries, one for every project-specific word the purpose, the overview, the example or the readFirst lines use and a newcomer could not know: {term, meaning}. The meaning is one plain sentence of ${MIN_TERM_WORDS} to ${MAX_TERM_WORDS} words, with no code identifier, saying what the thing is or does in the project ("liaison node: the server that accepts a client's writes and passes them on to the nodes that store the data"). Explain it from the code and the documents you read, never from a guess. A term that no text of the first page uses is dropped. Use the glossary meaning when the assignment gives one. An empty list only when the text uses no such word.`,
  `- "readFirst": the ${MAX_READ_FIRST} files a reader should open first (fewer only when the pull request changes fewer), each with one plain sentence of at least ${MIN_READ_FIRST_WORDS} words and at most ${MAX_READ_FIRST_CHARS} characters saying what the file does and why to read it, so that a reader who does not know the file knows what they will find; changed files only, the core of the change before tests and docs.`,
].join("\n");

/** The concise fields of a reporter with nothing to show: no example, nothing to read first (a test fixture, or a report of no files). */
export const emptyConcise = (): { example: Example; readFirst: ReadFirst[]; terms: Term[] } => ({ example: emptyExample(), readFirst: [], terms: [] });
