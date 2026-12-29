// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The visible-words budget of `review.html` (design-pr-review-graph.md §6.12): what a reader sees without opening a fold,
 * about {@link VISIBLE_WORDS_BUDGET} words. The counting rule is {@link visibleText}: the body text of the page outside
 * `<head>`, `<style>`, `<svg>` and the bodies of closed `<details>` (their summaries count), split on white space. No text is
 * ever cut to meet it: `withinBudget` renders the page with one more whole block in a closed fold until it fits, in the order the
 * page names its blocks. The problem, the example and what the change does are in no page's order. A page that is over the budget with every
 * block folded stays over it and says so; that is never a problem of the run.
 */
import { VISIBLE_WORDS_BUDGET } from "./concise.js";

export { VISIBLE_WORDS_BUDGET };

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

/** What the page says when it is over the budget with every block it may fold folded; empty when it is not. */
export function overBudgetNote(words: number, appendixHref: string): string {
  return words <= VISIBLE_WORDS_BUDGET ? "" : `<p class="muted budget-note">This page shows ${words} words without opening a fold, over its budget of ${VISIBLE_WORDS_BUDGET}: nothing on it was shortened. The detail is in the <a href="${appendixHref}">appendix</a>.</p>`;
}

/**
 * The page with as few of its blocks folded as its budget allows: `render` is given the names folded so far, first none, then one more of
 * `order` each time. Over the budget with all of them folded, the page is written whole with the note that says so.
 */
export function withinBudget<B extends string>(order: readonly B[], render: (folded: ReadonlySet<B>, note: string) => string, appendixHref: string): string {
  let html = "";
  for (let n = 0; n <= order.length; n += 1) {
    html = render(new Set(order.slice(0, n)), "");
    if (visibleWords(html) <= VISIBLE_WORDS_BUDGET) return html;
  }
  return render(new Set(order), overBudgetNote(visibleWords(html), appendixHref));
}
