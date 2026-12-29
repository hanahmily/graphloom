// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/** The pull request's pinned text (its title, body and commit messages) and whether a quote lies inside it (design §7.1). */

const MIN_QUOTE_CHARS = 12;

const collapse = (s: string): string => s.replace(/\s+/g, " ").trim();

/** Where a quote of what the change is for may come from: the pull request's own text, or the issue it fixes. */
export const QUOTE_SOURCES = ["title", "body", "commit", "issue"] as const;

/** The pull request's own text and its linked issue's, which a quote must lie in. */
export interface PinnedText {
  source: (typeof QUOTE_SOURCES)[number];
  text: string;
}

/** Whether `quote`, with whitespace collapsed, lies inside the pinned text of that source. */
export function quoteInPinned(quote: string, source: PinnedText["source"], pinned: readonly PinnedText[]): boolean {
  const q = collapse(quote);
  if (q.length < MIN_QUOTE_CHARS) return false;
  return pinned.some((p) => p.source === source && collapse(p.text).includes(q));
}

/** The pinned text a quote may come from: the title, the body, each commit message and each linked issue. */
export function pinnedTexts(pull: { title: string; body: string }, commits: ReadonlyArray<{ message: string }>, issues: ReadonlyArray<{ title: string; body: string }> = []): PinnedText[] {
  return [
    { source: "title", text: pull.title },
    { source: "body", text: pull.body },
    ...commits.map((c): PinnedText => ({ source: "commit", text: c.message })),
    ...issues.map((i): PinnedText => ({ source: "issue", text: `${i.title}\n${i.body}` })),
  ];
}
