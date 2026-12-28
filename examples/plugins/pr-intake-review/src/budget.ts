// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The visible-words budget of `review.html` (design-pr-review-graph.md §6.12): what a reader sees without opening a fold,
 * about {@link VISIBLE_WORDS_BUDGET} words. The counting rule is {@link visibleText}: the body text of the page outside
 * `<head>`, `<style>`, `<svg>` and the bodies of closed `<details>` (their summaries count), split on white space. The page is
 * rendered at the lightest {@link LIMITS} level that fits; each level clips the free texts harder and moves what a reader can
 * do without into closed folds (the evidence of an open item, its citations, the answer of a bug check), so the budget holds
 * for any report by construction. A breach is never a problem of the run: it neither sends the report back to the reporter nor
 * stops the run (`htmlBudgetProblems` only measures; the page writer notes a breach it could not avoid on the page itself).
 */
import { VISIBLE_WORDS_BUDGET } from "./kit/concise.js";

export { VISIBLE_WORDS_BUDGET };

/** How much each part of the first page may say, in words; one level of tightness. */
export interface Limits {
  /** The overview of the summary (the purpose has its own cap). */
  overview: number;
  purpose: number;
  /** Each plain-language part of the example; 0 leaves only its label. */
  example: number;
  /** The line after each file to read first; 0 shows the file alone. */
  readFirst: number;
  /** The words of each term's explanation; the terms are the newcomer's, so only the last level folds them. */
  terms: number;
  /** How many terms are listed above the fold; the rest are folded with the others (0 folds them all). */
  termCount: number;
  /** A change card's one line; 0 shows its title alone. */
  card: number;
  /** A change card's title. */
  title: number;
  /** A risk spot's reason; 0 shows the file alone. */
  spot: number;
  /** All open items together: the words of the answers shown above the fold. */
  openAnswers: number;
  /** How many open items are listed above the fold; the rest are folded with the full answers. */
  openItems: number;
  /** The stack line's title of the pull request it is stacked on. */
  stack: number;
  /** An open item's evidence above its fold (a reproduction's output, a quoted statement), in words each; 0 folds all of it. */
  evidence: number;
  /** How many citations an open item or a bug check shows above the fold; 0 folds them. */
  cites: number;
  /** The words of the answer a bug check shows above the fold; 0 folds the answer and its evidence. */
  bugAnswer: number;
}

export const LIMITS: readonly Limits[] = [
  { overview: 96, purpose: 48, example: 45, readFirst: 20, terms: 24, termCount: 6, card: 24, title: 14, spot: 16, openAnswers: 90, openItems: 6, stack: 12, evidence: 60, cites: 3, bugAnswer: 40 },
  { overview: 60, purpose: 30, example: 28, readFirst: 12, terms: 16, termCount: 4, card: 14, title: 10, spot: 10, openAnswers: 36, openItems: 6, stack: 8, evidence: 30, cites: 2, bugAnswer: 24 },
  { overview: 40, purpose: 22, example: 16, readFirst: 0, terms: 12, termCount: 3, card: 0, title: 10, spot: 0, openAnswers: 0, openItems: 6, stack: 6, evidence: 0, cites: 0, bugAnswer: 0 },
  { overview: 24, purpose: 16, example: 0, readFirst: 0, terms: 0, termCount: 0, card: 0, title: 8, spot: 0, openAnswers: 0, openItems: 4, stack: 0, evidence: 0, cites: 0, bugAnswer: 0 },
];

/** The text a reader sees in a page: outside `<head>`, `<style>`, `<svg>` and the bodies of closed `<details>` (their summaries stay). */
export function visibleText(html: string): string {
  let h = html.replace(/<head[\s\S]*?<\/head>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<svg[\s\S]*?<\/svg>/gi, " ");
  // Innermost closed details first, until none is left: a nested closed fold inside an open one goes too.
  for (let prev = ""; prev !== h; ) {
    prev = h;
    h = h.replace(/<details(?![^>]*\bopen\b)[^>]*>(\s*<summary[\s\S]*?<\/summary>)?(?:(?!<details)[\s\S])*?<\/details>/gi, (_m, summary: string | undefined) => summary ?? " ");
  }
  return h
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&(?:amp|lt|gt|quot|#39);/g, "x")
    .replace(/\s+/g, " ")
    .trim();
}

/** The words a reader sees without opening a fold. */
export const visibleWords = (html: string): number => {
  const t = visibleText(html);
  return t === "" ? 0 : t.split(" ").length;
};

/** Why a written `review.html` is over the visible budget, when it is (a tolerance of a few words for the header). A measure for tests and notes: no validator turns it into a problem of the run. */
export function htmlBudgetProblems(html: string): string[] {
  const words = visibleWords(html);
  return words > VISIBLE_WORDS_BUDGET + 40 ? [`review.html shows ${words} words without opening a fold, over the budget of ${VISIBLE_WORDS_BUDGET}`] : [];
}

/** What the page says of a breach that no level could avoid, when `words` is over the budget; empty when it is not. */
export function overBudgetNote(words: number, appendixHref: string): string {
  return words <= VISIBLE_WORDS_BUDGET ? "" : `<p class="muted budget-note">This page shows ${words} words without opening a fold, over its budget of ${VISIBLE_WORDS_BUDGET}; the detail is in the <a href="${appendixHref}">appendix</a>.</p>`;
}

/** The first `n` words of a text, with an ellipsis when it was cut; the text itself when it fits. */
export function clipWords(text: string | undefined, n: number): string {
  text = typeof text === "string" ? text : "";
  const words = text.trim().split(/\s+/).filter((w) => w !== "");
  if (words.length <= n) return text.trim();
  return `${words.slice(0, Math.max(0, n)).join(" ").replace(/[\s,;:.]+$/, "")}…`;
}

/** The first sentences of a text that fit in `n` words (the first one cut when it alone is longer). */
export function clipSentences(text: string, n: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const parts = flat.split(/(?<=[.!?])\s+(?=[A-Z0-9"'(`])/);
  let out = "";
  for (const p of parts) {
    const next = out === "" ? p : `${out} ${p}`;
    if (next.split(" ").length > n) break;
    out = next;
  }
  return out === "" ? clipWords(flat, n) : out;
}
