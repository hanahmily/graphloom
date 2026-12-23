// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Describe's title rule (docs/design-pr-maintain.md §13.3): a pull request title that starts with a conventional-commit
 * prefix states its kind, so the kind label is set from it before the classifier is consulted.
 */

/** What a conventional type stands for: a kind (`feature` or `fix`, resolved through the routing lists) or a label name. */
export const DEFAULT_TITLE_TYPES: Readonly<Record<string, string>> = {
  feat: "feature",
  fix: "fix",
  perf: "fix",
  refactor: "fix",
  test: "fix",
  build: "fix",
  ci: "fix",
  chore: "fix",
  docs: "fix",
  style: "fix",
  revert: "fix",
};

export interface TitlePrefix {
  /** The type, lower-cased. */
  type: string;
  scope?: string;
  breaking: boolean;
}

/**
 * The conventional-commit prefix of a title: `type(scope)!: subject` or `type: subject`. Leading whitespace is allowed; the
 * type is letters only and read case-insensitively (`Feat:` is `feat`); the colon is followed by a space and a subject.
 * Anything else (`WIP feat: x`, `Revert "feat: x"`, `feat:x`, `feat(): x`) is not a prefix.
 */
export function parseTitlePrefix(title: string): TitlePrefix | undefined {
  const m = /^\s*([A-Za-z]+)(?:\(([^()\r\n]+)\))?(!)?: +\S/.exec(title);
  if (m === null) return undefined;
  return { type: m[1]!.toLowerCase(), ...(m[2] !== undefined ? { scope: m[2] } : {}), breaking: m[3] === "!" };
}

/** What a type stands for under the profile's map over the default one (the profile's entry wins), or undefined for an unknown type. */
export function titleTypeTarget(type: string, overrides: Readonly<Record<string, string>> | undefined): { target: string; kind: "feature" | "fix" | undefined } | undefined {
  const own = (map: Readonly<Record<string, string>> | undefined): string | undefined => (map !== undefined && Object.hasOwn(map, type) ? map[type] : undefined);
  const target = own(overrides) ?? own(DEFAULT_TITLE_TYPES);
  if (target === undefined) return undefined;
  const t = target.toLowerCase();
  return { target, kind: t === "feature" || t === "fix" ? t : undefined };
}
