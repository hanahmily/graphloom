// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The visible-words budget of `review.html` (design-pr-review-graph.md §6.12): what a reader sees without opening a fold,
 * about {@link VISIBLE_WORDS_BUDGET} words. The page is rendered at the lightest {@link LIMITS} level that fits; each level
 * clips the free texts harder and drops what a reader can do without, so the budget holds for any report, as plugin code
 * guarantees and `htmlBudgetProblems` checks on the written bytes.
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
}

export const LIMITS: readonly Limits[] = [
  { overview: 70, purpose: 25, example: 30, readFirst: 14, card: 24, title: 14, spot: 16, openAnswers: 90, openItems: 6, stack: 12 },
  { overview: 50, purpose: 20, example: 20, readFirst: 8, card: 14, title: 10, spot: 10, openAnswers: 36, openItems: 6, stack: 8 },
  { overview: 30, purpose: 16, example: 12, readFirst: 0, card: 0, title: 10, spot: 0, openAnswers: 0, openItems: 6, stack: 6 },
  { overview: 20, purpose: 12, example: 0, readFirst: 0, card: 0, title: 8, spot: 0, openAnswers: 0, openItems: 4, stack: 0 },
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

/** Why a written `review.html` is over the visible budget, when it is (a tolerance of a few words for the header). */
export function htmlBudgetProblems(html: string): string[] {
  const words = visibleWords(html);
  return words > VISIBLE_WORDS_BUDGET + 40 ? [`review.html shows ${words} words without opening a fold, over the budget of ${VISIBLE_WORDS_BUDGET}`] : [];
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
