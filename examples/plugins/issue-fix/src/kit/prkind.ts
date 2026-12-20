// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * What kind of change a pull request is, for the design review's question set (docs/design-pr-design-review.md §5.1): the
 * pull request's own labels against the profile's `kind` lists, the same shape as pr-maintain's `routing`
 * (`{ "feature": [...], "fix": [...] }`). A fix gets the bug questions, a feature the feature questions; one that is both,
 * neither, or a profile with no lists gets both sets, so the question set errs toward asking.
 */

export interface PrKindConfig {
  feature: string[];
  fix: string[];
}

export type PrKind = "feature" | "fix" | "mixed";

export interface PrKindReading {
  kind: PrKind;
  /** One line for the Q&A: why this kind. */
  why: string;
}

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string" && x.trim() !== "");

/** The profile's `kind` key: absent is no lists (every pull request is mixed); a problem names the field. */
export function parsePrKind(raw: unknown): PrKindConfig | { problem: string } {
  if (raw === undefined) return { feature: [], fix: [] };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { problem: "kind must be an object" };
  const o = raw as Record<string, unknown>;
  for (const k of Object.keys(o)) if (k !== "feature" && k !== "fix") return { problem: `kind.${k} is not a key; kind takes feature and fix` };
  if (o.feature !== undefined && !isStrings(o.feature)) return { problem: "kind.feature must be a list of label names" };
  if (o.fix !== undefined && !isStrings(o.fix)) return { problem: "kind.fix must be a list of label names" };
  return { feature: (o.feature as string[] | undefined) ?? [], fix: (o.fix as string[] | undefined) ?? [] };
}

/** The kind of a pull request from its labels (case-insensitive). */
export function prKindOf(labels: readonly string[], cfg: PrKindConfig): PrKindReading {
  if (cfg.feature.length === 0 && cfg.fix.length === 0) return { kind: "mixed", why: "the profile names no kind labels, so both question sets are asked" };
  const have = new Set(labels.map((l) => l.toLowerCase()));
  const fix = cfg.fix.filter((l) => have.has(l.toLowerCase()));
  const feature = cfg.feature.filter((l) => have.has(l.toLowerCase()));
  if (fix.length > 0 && feature.length === 0) return { kind: "fix", why: `labelled ${fix.join(", ")}` };
  if (feature.length > 0 && fix.length === 0) return { kind: "feature", why: `labelled ${feature.join(", ")}` };
  if (fix.length > 0) return { kind: "mixed", why: `labelled both ${feature.join(", ")} and ${fix.join(", ")}, so both question sets are asked` };
  return { kind: "mixed", why: "no kind label is on the pull request, so both question sets are asked" };
}
