// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Everyday words on the first page (design-pr-review-graph.md §6.14). `identifierIn` finds what reads as code; `plainWords` says it in
 * words, the last resort of a page that is written anyway; and a word of the project (one of the profile's `report.glossary`, or a
 * name the diff declares that has become a word, such as "memtable" from `memTable`) is allowed only when the sentence that first
 * uses it explains it.
 */
import type { PullFile } from "./snapshot.js";
import { splitSentences } from "./sentences.js";

const collapse = (s: string): string => s.replace(/\s+/g, " ").trim();
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Product and protocol names that are written with inner capitals and are not code identifiers. */
const PLAIN_NAMES = /\b(gRPC|GitHub|BanyanDB|SkyWalking|OpenTelemetry|JavaScript|TypeScript|PostgreSQL|MySQL|NoSQL|iOS|macOS|YAML|JSON)\b/g;

/** Two acronyms joined by a slash, such as "TCP/IP". */
const ACRONYM_PAIRS = /(?<![\w./-])[A-Z]{1,5}\/[A-Z]{1,5}(?![\w/]|[.-]\w)/g;

/** Two words joined by a slash that a reader reads as words, such as "read/write" and "and/or", and a rate, such as "MB/s". */
const PLAIN_PAIRS = /(?<![\w./-])(?:and\/or|either\/or|reads?\/writes?|writes?\/reads?|inputs?\/outputs?|clients?\/servers?|requests?\/responses?|start\/stop|start\/end|begin\/end|on\/off|yes\/no|true\/false|before\/after|old\/new|keys?\/values?|names?\/values?|pass\/fail|success\/failure|up\/down|push\/pull|add\/remove|open\/closed?|enabled?\/disabled?|min\/max|he\/she|she\/he|his\/her|her\/his|him\/her|they\/them|\w+\/(?:ms|s|sec|seconds?|min|minutes?|h|hours?|days?))(?![\w/]|[.-]\w)/gi;

/** A path that opens with a directory most repositories have. */
export const ROOTS = /\b(?:pkg|src|cmd|api|internal|docs|lib|bin|vendor|scripts|packages|apps|examples)\/[\w.-]*\w/;

/** A path of two parts, or a directory with its slash: "deploy/production", "build/2026", ".github/workflows", "deploy/". */
const PAIR = /(?<![\w./-])(?=[\w./-]*[A-Za-z])\.?\w[\w.-]*\/(?:\.?[\w-](?:[\w.-]*[\w-])?(?![\w/])|(?=[\s.,;:!?)"'’”]|$))/;

/** One alternative for each shape of code: backticks, calls, camel-case and snake-case names, dotted names, links, routes, paths, flags, operators. */
const CODE_SHAPES: readonly RegExp[] = [
  /`[^`]*`/,
  /https?:\/\/\S+/,
  /\b[\w.-]+\/[\w./-]*\w\.[A-Za-z]\w*(?::\d+(?:-\d+)?)?/,
  /\b[\w.-]+\/[\w.-]+\/[\w./-]*\w/,
  ROOTS,
  PAIR,
  /\b\w+\(\)?/,
  /\b[A-Za-z]\w*(?:\.[A-Za-z]\w*)+/,
  /\b[A-Za-z0-9]+_[A-Za-z0-9_]+/,
  /\b[a-z]+[A-Z]\w*/,
  /\b[A-Z][a-z0-9]+[A-Z]\w*/,
  /(?:^|\s)\/[\w.-]+(?:\/[\w.-]+)*/,
  /(?:^|\s)--[a-z][\w-]*/,
  /->|=>|::|[<>]=?|[={}[\]|`]/,
];

/** The first piece of code in a text and where it is, with the names a reader reads as words left alone. */
function codeAt(text: string): { at: number; text: string } | undefined {
  const blank = (m: string): string => "\u0001".repeat(m.length);
  const t = text.replace(ACRONYM_PAIRS, blank).replace(PLAIN_PAIRS, blank).replace(PLAIN_NAMES, blank).replace(/\b(e\.g|i\.e|etc|vs)\./gi, blank);
  for (const re of CODE_SHAPES) {
    const m = re.exec(t);
    if (m !== null) {
      const lead = m[0].length - m[0].trimStart().length;
      return { at: m.index + lead, text: text.slice(m.index + lead, m.index + m[0].length) };
    }
  }
  return undefined;
}

/**
 * What in a text reads as code rather than plain words: backticks, calls, camel-case or snake-case names, dotted names, paths and
 * routes, links, flags, operators and brackets. Undefined when the text is plain.
 */
export const identifierIn = (text: string): string | undefined => codeAt(text)?.text;

/** Why a text for a reader is not in plain words, or undefined. */
export const plainProblem = (what: string, text: string): string | undefined => {
  const id = identifierIn(text);
  return id === undefined ? undefined : `${what} has a code identifier, ${JSON.stringify(id.slice(0, 40))}: say it in plain words, as a user would (what they do, what they see), never a name from the code`;
};

/** A name from the code as words: `writeBatch` and `write_batch` are "write batch"; an acronym keeps its capitals. */
export const nameWords = (name: string): string =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter((w) => w !== "")
    .map((w) => (w.length > 1 && w === w.toUpperCase() ? w : w.toLowerCase()))
    .join(" ");

const OPERATORS: Record<string, string> = { "->": " to ", "=>": " to ", "::": " ", "<=": " at most ", ">=": " at least ", "<": " less than ", ">": " more than ", "=": " set to " };

function inWords(code: string): string {
  if (code in OPERATORS) return OPERATORS[code]!;
  if (/^https?:/.test(code)) return "the linked page";
  // A call with its arguments: the name in words, and the bracket it opened stays, so the one that closes it still has its pair.
  if (/^\w+\($/.test(code)) return `${nameWords(code.slice(0, -1))} (`;
  const bare = code.replace(/^`+|`+$/g, "").trim();
  if (code.startsWith("`") && /\s/.test(bare)) return bare;
  if (bare.includes("/")) {
    const parts = bare.replace(/:\d+(?:-\d+)?$/, "").split("/").filter((s) => s !== "");
    const last = parts.at(-1) ?? "";
    const file = /^(.+)\.[A-Za-z]\w*$/.exec(last);
    // Two plain words may be a path or two things said together: both are kept.
    if (file === null && parts.length === 2 && !bare.startsWith("/") && !ROOTS.test(bare)) return parts.map(nameWords).join(" ");
    return file !== null ? `the ${nameWords(file[1]!)} file` : nameWords(last);
  }
  return nameWords(bare);
}

/**
 * `text` with every piece of code in it said in words, whole otherwise: the last resort for a text its writer left code in after the
 * bounded corrections, and for a report an earlier version wrote. A plain text comes back unchanged.
 */
export function plainWords(text: string): string {
  let t = text;
  for (let i = 0; i < 400; i += 1) {
    const found = codeAt(t);
    if (found === undefined) return i === 0 ? text : t.replace(/\s+/g, " ").replace(/\s+([.,;:!?)])/g, "$1").trim();
    t = `${t.slice(0, found.at)} ${inWords(found.text)} ${t.slice(found.at + found.text.length)}`;
  }
  return t.replace(/[^\p{L}\p{N}\s.,;:!?'"()-]/gu, " ").replace(/\s+/g, " ").trim();
}

/** Whether `term` is used in `text`: a whole word or phrase, any case, with an optional plural `s`/`es`. */
export function usesTerm(text: string, term: string): boolean {
  const t = collapse(term);
  if (t === "") return false;
  return new RegExp(`(?<![\\w-])${escapeRe(t)}(?:e?s)?(?![\\w-])`, "i").test(text);
}

/** Joined names that are everyday words of computing, though code writes them in two parts. */
const EVERYDAY = new Set(
  "timeout timestamp username filename hostname password database dataset metadata keyword deadline backup offline online setup lookup checkout callback readonly runtime workload workflow namespace whitespace payload endpoint checksum checkpoint heartbeat backend frontend benchmark website lifetime overload download upload update subset without within cannot into onto anyone everyone something inflight nonzero bitmap hashmap keepalive roundtrip hotspot snapshot baseline breakpoint codebase daytime newline outbound inbound override overwrite placeholder pipeline rollback shutdown startup standalone throughput truncate typeof undefined".split(" "),
);

/**
 * The words a newcomer meets only in this project: the glossary's terms, and the names of the changed lines that read as one word once
 * written in prose (`memTable`, `mem_table`: "memtable"). A single plain name of the code (`count`, `group`) is an everyday word as
 * far as code can tell, and is not among them.
 */
export function projectWords(files: readonly Pick<PullFile, "parsed">[], glossary: Readonly<Record<string, string>> | undefined): string[] {
  const out = new Map(Object.keys(glossary ?? {}).map((t) => [t.toLowerCase(), t] as const));
  for (const f of files) {
    for (const l of f.parsed.lines) {
      if (l.kind === "ctx") continue;
      for (const m of l.text.matchAll(/\b(?:[A-Za-z]+_[A-Za-z_]+|[A-Za-z]*[a-z][A-Z][A-Za-z]*)\b/g)) {
        const joined = m[0].replace(/_/g, "").toLowerCase();
        if (joined.length >= 6 && joined.length <= 24 && !EVERYDAY.has(joined) && !out.has(joined)) out.set(joined, joined);
      }
    }
  }
  return [...out.values()];
}

/**
 * Whether the sentence explains `term` where it uses it: an apposition or a bracket after it ("the liaison, the server that takes
 * writes, …", "liaison (the server that takes writes)"), a definition ("a liaison is …"), or the word given after its explanation
 * ("the server that takes writes, called the liaison"; "the server that takes writes (the liaison)").
 */
export function explainsTerm(sentence: string, term: string): boolean {
  const t = `["“'‘]?${escapeRe(collapse(term))}(?:e?s)?["”'’]?`;
  const s = collapse(sentence);
  const after = new RegExp(`(?<![\\w-])${t}(?:\\s+nodes?|\\s+servers?)?\\s*(?:\\((?:\\S+\\s+){2,}|(?:,|—|–|:|\\s-)\\s*(?:the|a|an|which|where|that|one|our|its|or|meaning)\\s+(?:\\S+\\s+){1,}|\\s+(?:is|are|means|holds|keeps)\\s+(?:the|a|an|what|how|where|one|each)\\s)`, "i");
  const before = new RegExp(`(?:\\b(?:called|named|known as)\\s+(?:the\\s+|a\\s+|an\\s+)?|(?:\\S+\\s+){3,}\\((?:the\\s+|a\\s+|an\\s+)?)${t}(?![\\w-])`, "i");
  return after.test(s) || before.test(s);
}

/** The project words that `texts`, read in order, use before any sentence explains them: what each is, and where it is first used. */
export function unexplainedWords(texts: ReadonlyArray<{ what: string; text: string }>, words: readonly string[]): Array<{ word: string; what: string }> {
  const out: Array<{ word: string; what: string }> = [];
  const all = texts.map((t) => t.text).join("\n");
  for (const word of words) {
    if (!usesTerm(all, word)) continue;
    for (const { what, text } of texts) {
      const first = splitSentences(text).find((s) => usesTerm(s, word));
      if (first === undefined) continue;
      if (!explainsTerm(first, word)) out.push({ word, what });
      break;
    }
  }
  return out;
}

/** The feedback for a project word nothing explains. */
export const unexplainedProblem = (x: { word: string; what: string }): string =>
  `${x.what} uses "${x.word}", a word of this project: say it in everyday words instead (what the thing does), or, when no everyday word exists, explain it in the same sentence ("the ${x.word}, the part that …,")`;

/** `text` with the maintainer's meaning put after the first use of a glossary term nothing explains: the last resort of a text that is written anyway. */
export function withMeaning(text: string, term: string, meaning: string): string {
  const m = new RegExp(`(?<![\\w-])${escapeRe(collapse(term))}(?:e?s)?(?![\\w-])`, "i").exec(text);
  if (m === null) return text;
  const end = m.index + m[0].length;
  const said = ` (${plainWords(collapse(meaning)).replace(/[.!?]+$/, "")})`;
  return text.startsWith(said, end) ? text : `${text.slice(0, end)}${said}${text.slice(end)}`;
}
