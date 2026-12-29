// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/** Sentences of a text for a person: what code may drop whole and never cuts (design-pr-review-graph.md §6.12). */

/** The sentences of a text: a sentence end followed by a space and a capital, backtick, quote or bracket ends one. */
export function splitSentences(text: string): string[] {
  const flat = text.replace(/\s+/g, " ").trim();
  const out: string[] = [];
  let from = 0;
  for (const m of flat.matchAll(/[.!?](?=\s+[A-Z`"'(])/g)) {
    out.push(flat.slice(from, m.index + 1).trim());
    from = m.index + 1;
  }
  if (from < flat.length) out.push(flat.slice(from).trim());
  return out.filter((s) => s !== "");
}

/**
 * The first whole sentences of `text` that `fits` accepts together, or undefined when even the first does not fit: nothing is ever
 * cut inside a sentence, so a text no whole sentence of which fits goes back to its writer.
 */
export function wholeSentences(text: string, fits: (kept: string) => boolean): string | undefined {
  if (fits(text)) return text;
  const s = splitSentences(text);
  while (s.length > 1) {
    s.pop();
    const kept = s.join(" ");
    if (fits(kept)) return kept;
  }
  return undefined;
}
