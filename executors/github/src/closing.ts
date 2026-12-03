// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * GitHub's closing keywords (docs.github.com, "Linking a pull request to an
 * issue"): `close`, `closes`, `closed`, `fix`, `fixes`, `fixed`, `resolve`,
 * `resolves`, `resolved`, in any case, optionally followed by a colon, then an
 * issue of the same repository (`#10`), of another (`owner/repo#10`), or its
 * URL (`https://github.com/owner/repo/issues/10`). Each reference needs its own
 * keyword: in `fixes #10, #12` only #10 is closed. A plain mention closes
 * nothing.
 */
const CLOSING =
  /(?<![A-Za-z0-9_/-])(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)(?::[ \t]*|[ \t]+:?[ \t]*)(?:([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})#(\d{1,10})|#(\d{1,10})|https?:\/\/[A-Za-z0-9.-]+(?::\d+)?\/([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})\/issues\/(\d{1,10}))(?![A-Za-z0-9_])/gi;

/** The most references one text reports; the rest are dropped (a pull request closing more is unusual). */
export const MAX_CLOSING_REFERENCES = 50;

/**
 * The issues a pull request's text closes, as lower-case `owner/repo#N`,
 * deduplicated, in order of appearance, at most `MAX_CLOSING_REFERENCES`. A
 * bare `#N` is an issue of `repository` (`owner/repo`), the pull request's own.
 */
export function closingReferences(text: string, repository: string): string[] {
  const found = new Set<string>();
  const own = repository.toLowerCase();
  for (const m of text.matchAll(CLOSING)) {
    const ref = m[3] !== undefined ? `${m[1]}/${m[2]}#${m[3]}` : m[4] !== undefined ? `${own}#${m[4]}` : `${m[5]}/${m[6]}#${m[7]}`;
    found.add(ref.toLowerCase().replace(/#0*(\d)/, "#$1"));
    if (found.size >= MAX_CLOSING_REFERENCES) break;
  }
  return [...found];
}
