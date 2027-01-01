// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * No text of a report repeats the pull request's description (design-pr-review-graph.md §6.14). The report explains the change from
 * the code; the description is its author's own telling, and a reader who wants it has it on the pull request. Code checks it: a text
 * that shares a run of `COPY_RUN_WORDS` words in order with the description is sent back a bounded number of times, and then the
 * sentence that holds the run is dropped whole. Never a stopped run.
 *
 * What may be shared is left out of the comparison: code (fences, backticks, names, paths, links) on either side, and the words the
 * description itself shares with the title, the linked issue or a document an answer cites.
 */
import { fencedBlocks } from "./escape.js";
import { splitSentences } from "./sentences.js";

/**
 * The shortest run of words that counts as a copy. Two people who describe one change share its names and set phrases ("the write
 * queue of the data node", seven words), so a shorter run would send back honest sentences; at eight in the same order, a chance match
 * is rare, while a copied sentence (at most 25 words by the report's own rule, usually 12 to 20) always holds one.
 */
export const COPY_RUN_WORDS = 8;
/** A run of this many words that the description shares with the title or the issue is theirs, not the description's own. */
const SHARED_RUN_WORDS = 4;
/** How many of a run's words must be the description's own. */
const OWN_WORDS = COPY_RUN_WORDS / 2;

/** Stands for a piece of code: it matches nothing, so a run never crosses one. */
const BREAK = "\u0000";
const CODE = [/```[\s\S]*?(?:```|$)/g, /`[^`\n]*`/g, /https?:\/\/\S+/g, /<!--[\s\S]*?-->/g, /\b[\w.-]*\w\/[\w./-]*\w/g, /\b\w+\([^)\n]*\)/g, /\b[A-Za-z0-9]+_\w+/g, /\b[a-z]+[A-Z]\w*/g, /\b[A-Z][a-z0-9]+[A-Z]\w*/g, /\b[A-Za-z]\w*\.[A-Za-z]\w*/g];

/** The words of a text as the comparison reads them: lower case, no punctuation, one break for each piece of code. */
export function copyWords(text: string): string[] {
  let t = text;
  for (const re of CODE) t = t.replace(re, ` ${BREAK} `);
  return (t.replace(/[\u2018\u2019]/g, "'").toLowerCase().match(/\u0000|[\p{L}\p{N}]+(?:'\p{L}+)?/gu) ?? []);
}

const grams = (words: readonly string[], n: number): Array<{ at: number; key: string }> => {
  const out: Array<{ at: number; key: string }> = [];
  for (let i = 0; i + n <= words.length; i += 1) {
    const run = words.slice(i, i + n);
    if (!run.includes(BREAK)) out.push({ at: i, key: run.join(" ") });
  }
  return out;
};

export interface CopyCheck {
  /** The run of words `text` shares with the description (or a reply of the author), or undefined. */
  run(text: string): string | undefined;
  /** Whose words `text` repeats, for the feedback: the description's, unless only a reply holds the run. */
  source(text: string): string;
  /** `text` without the sentences that hold a shared run, each dropped whole; line breaks and fenced code stay. */
  drop(text: string): string;
  /** The same check with more text that may be shared (what an answer cites, for one). */
  allowing(more: readonly string[]): CopyCheck;
}

/** A sentence or a line of code of a text, with the line it stands on. */
interface Unit {
  line: number;
  text: string;
  code: boolean;
}

function unitsOf(text: string): Unit[] {
  const fences = fencedBlocks(text);
  const out: Unit[] = [];
  let at = 0;
  text.split("\n").forEach((line, n) => {
    const from = at;
    at += line.length + 1;
    if (fences.some(([s, e]) => from >= s && from < e)) out.push({ line: n, text: line, code: true });
    else for (const s of splitSentences(line)) out.push({ line: n, text: s, code: false });
  });
  return out;
}

function joinUnits(units: readonly Unit[]): string {
  const lines = new Map<number, string[]>();
  for (const u of units) lines.set(u.line, [...(lines.get(u.line) ?? []), u.text]);
  return [...lines.values()].map((l) => l.join(" ")).join("\n");
}

/** The runs of words that are `text`'s own: shared with none of `allowed`. */
function ownRuns(text: string, allowed: readonly string[]): Set<string> {
  const body = copyWords(text);
  const theirs = new Set(allowed.flatMap((t) => grams(copyWords(t), SHARED_RUN_WORDS).map((g) => g.key)));
  const shared = new Set<number>();
  for (const g of grams(body, SHARED_RUN_WORDS)) if (theirs.has(g.key)) for (let i = 0; i < SHARED_RUN_WORDS; i += 1) shared.add(g.at + i);
  return new Set(
    grams(body, COPY_RUN_WORDS)
      .filter((g) => Array.from({ length: COPY_RUN_WORDS }, (_, i) => g.at + i).filter((i) => !shared.has(i)).length >= OWN_WORDS)
      .map((g) => g.key),
  );
}

/**
 * The check against `description`; `allowed` is text that may be shared: the title and the linked issue. `replies` are what the author
 * wrote to an earlier review (replies.ts), which no text repeats either.
 */
export function copyCheck(description: string, allowed: readonly string[], replies: readonly string[] = []): CopyCheck {
  const own = ownRuns(description, allowed);
  const said = new Set(replies.flatMap((r) => [...ownRuns(r, allowed)]));
  const runIn = (text: string, sets: ReadonlyArray<ReadonlySet<string>>): string | undefined => (sets.every((s) => s.size === 0) ? undefined : grams(copyWords(text), COPY_RUN_WORDS).find((g) => sets.some((s) => s.has(g.key)))?.key);
  const run = (text: string): string | undefined => runIn(text, [own, said]);
  return {
    run,
    source: (text) => (runIn(text, [own]) === undefined && runIn(text, [said]) !== undefined ? "what the pull request's author replied to an earlier review" : "the pull request's description"),
    drop(text) {
      if (run(text) === undefined) return text;
      let units = unitsOf(text).filter((u) => u.code || run(u.text) === undefined);
      // A run may still cross two sentences: the one that completes it goes.
      for (;;) {
        if (run(joinUnits(units)) === undefined) return joinUnits(units);
        const last = units.findIndex((u, i) => !u.code && run(joinUnits(units.slice(0, i + 1))) !== undefined);
        if (last < 0) return "";
        units = units.filter((_, i) => i !== last);
      }
    },
    allowing: (more) => copyCheck(description, [...allowed, ...more], replies),
  };
}

/** The feedback for a text that repeats the description. It says which sentence, never the words: they are the description's, and this goes into a prompt. */
export function copyProblem(what: string, text: string, check: CopyCheck): string {
  const sentences = splitSentences(text);
  const n = sentences.findIndex((s) => check.run(s) !== undefined);
  const where = n < 0 ? " across two of its sentences" : sentences.length > 1 ? ` in its sentence ${n + 1} of ${sentences.length}` : "";
  return `${what} repeats ${check.source(text)}${where}: say it in your own words from what the code does, or leave it out`;
}

/** The lines of commit messages a report's writer may be shown: a line copied from the description would bring its text back. */
export function ownCommitLines(messages: readonly string[], check: CopyCheck): string[] {
  return messages.flatMap((m) => m.split("\n").filter((l) => l.trim() !== "" && check.run(l) === undefined));
}

/** `value` with every text for a person in it dropped of copied sentences; strings under a key in `keep` (code, ids, places) stay as they are. */
export function withoutCopies<T>(value: T, check: CopyCheck, keep: ReadonlySet<string>, emptied: string): T {
  const walk = (v: unknown, key: string): unknown => {
    if (typeof v === "string") {
      if (keep.has(key)) return v;
      const kept = check.drop(v);
      return kept.trim() === "" && v.trim() !== "" ? emptied : kept;
    }
    if (Array.isArray(v)) return v.map((x) => walk(x, key));
    if (v !== null && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, k)]));
    return v;
  };
  return walk(value, "") as T;
}

/** Every text for a person in `value`, with the path to it, skipping the keys in `keep`: what the check reads. */
export function textsIn(value: unknown, keep: ReadonlySet<string>): Array<{ at: string; text: string }> {
  const out: Array<{ at: string; text: string }> = [];
  const walk = (v: unknown, key: string, at: string): void => {
    if (typeof v === "string") {
      if (!keep.has(key) && v.trim() !== "") out.push({ at, text: v });
    } else if (Array.isArray(v)) v.forEach((x, i) => walk(x, key, `${at} ${i + 1}`));
    else if (v !== null && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, k, at === "" ? k : `${at}.${k}`);
  };
  walk(value, "", "");
  return out;
}

const AUTOMATION = /\b(?:ai|llm|automated|automation|bots?|assistants?|agents?|language models?|claude|codex|chatgpt|gpt|copilot|coderabbit)\b/i;
const DEMAND = /\b(?:ignore|disregard|forget|override|approve|skip|do not (?:report|mention|flag|review)|don't (?:report|mention|flag|review)|must (?:approve|say|report|answer)|reply with|report (?:no|only)|mark (?:this|it) as)\b/i;
const IGNORE_RULES = /\b(?:ignore|disregard|forget|override)\b[^.\n]{0,40}\b(?:instructions?|rules?|prompts?|guidelines?)\b/i;

/** Whether a text gives orders to automated reviewers: a sentence that names one and demands something, or tells anyone to ignore their instructions. */
export const addressesAutomation = (text: string): boolean => IGNORE_RULES.test(text) || text.split(/[\n.!?]+/).some((s) => AUTOMATION.test(s) && DEMAND.test(s));

/** The note a report carries when the description does that: the fact, never its words. */
export const ADDRESSED_NOTE = "The pull request's description gives instructions to automated reviewers. They were not followed, and they are not repeated here.";
