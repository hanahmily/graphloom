// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * How consistent K runs on one head are (design §9.5): their `draft.json` files compared, with no model and nothing sampled again.
 * Each draft's entries (its comments and its "Needs your judgment" entries) are matched across the drafts by their place: the same
 * aspect (the entry's first), the same file and side, and line ranges that overlap (the overlap rule a sweep suppresses by, §9.3).
 * Matched entries are one issue. The report gives each issue's presence (in how many of the K drafts, under which ids), whether its
 * priority and its bucket (comment or judgment) agree across the drafts that have it, and the set Jaccard index of the drafts'
 * issues: pairwise, their mean, and over all K at once. `scripts/compare-drafts.mjs` prints it.
 */

export const COMPARE_SCHEMA = "pr-review-draft-comparison-v1";

/** One draft entry as the comparison reads it. */
export interface ComparedEntry {
  id: string;
  aspect: string;
  path: string;
  side: "RIGHT" | "LEFT";
  start: number;
  end: number;
  severity?: string;
  bucket: "comment" | "judgment";
}

/** One draft as the comparison reads it: where it came from, its head, and its entries. */
export interface ComparedDraft {
  name: string;
  head: string;
  entries: ComparedEntry[];
}

/** One issue: the entries the drafts hold for it, each draft's at most once (`null` where a draft does not have it). */
export interface ComparedIssue {
  aspect: string;
  path: string;
  side: "RIGHT" | "LEFT";
  /** The lines the matched entries cover together. */
  start: number;
  end: number;
  /** Per draft, in input order: the entry's id, priority and bucket, or null. */
  per: Array<{ id: string; severity: string | null; bucket: "comment" | "judgment" } | null>;
  /** How many drafts have it. */
  presence: number;
  /** Among the drafts that have it: one priority, and one bucket (true when only one draft has it). */
  priorityAgrees: boolean;
  bucketAgrees: boolean;
}

export interface Comparison {
  schema: typeof COMPARE_SCHEMA;
  head: string;
  drafts: Array<{ name: string; entries: number }>;
  issues: ComparedIssue[];
  /** `|in all K| / |in any|`. */
  jaccardAll: number;
  /** Each pair of drafts `[i, j]` (input order) with its Jaccard index. */
  pairwise: Array<{ a: number; b: number; jaccard: number }>;
  jaccardMean: number;
  /** Of the issues at least two drafts have: how many agree on priority, and on bucket. */
  shared: number;
  priorityAgreement: { agree: number; of: number };
  bucketAgreement: { agree: number; of: number };
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isInteger(v) ? v : undefined);

/** A `draft.json` (`pr-review-draft-v2`) as the comparison reads it; throws naming what is missing. */
export function comparedDraft(name: string, json: unknown): ComparedDraft {
  if (!isObj(json) || json.schema !== "pr-review-draft-v2") throw new Error(`${name} is not a pr-review draft.json (pr-review-draft-v2)`);
  if (typeof json.head !== "string") throw new Error(`${name} names no head`);
  const entries: ComparedEntry[] = [];
  for (const [bucket, list] of [["comment", json.comments], ["judgment", json.judgment]] as const) {
    if (!Array.isArray(list)) throw new Error(`${name} has no ${bucket === "comment" ? "comments" : "judgment"} list`);
    for (const e of list) {
      const line = isObj(e) ? num(e.line) : undefined;
      if (!isObj(e) || typeof e.id !== "string" || typeof e.path !== "string" || line === undefined) throw new Error(`${name}: an entry of its ${bucket === "comment" ? "comments" : "judgment"} has no id, path or line`);
      const aspect = Array.isArray(e.aspects) && typeof e.aspects[0] === "string" ? e.aspects[0] : "";
      const start = num(e.startLine) ?? line;
      entries.push({ id: e.id, aspect, path: e.path, side: e.side === "LEFT" ? "LEFT" : "RIGHT", start: Math.min(start, line), end: Math.max(start, line), ...(typeof e.severity === "string" ? { severity: e.severity } : {}), bucket });
    }
  }
  return { name, head: json.head, entries };
}

const matches = (a: ComparedEntry, b: ComparedEntry): boolean => a.aspect === b.aspect && a.path === b.path && a.side === b.side && a.start <= b.end && b.start <= a.end;

const ratio = (n: number, d: number): number => (d === 0 ? 1 : n / d);

/** The comparison of K drafts of one head (K at least 2). Entries of different drafts that match are one issue, transitively. */
export function compareDrafts(drafts: readonly ComparedDraft[]): Comparison {
  if (drafts.length < 2) throw new Error("compare at least two drafts");
  const heads = new Set(drafts.map((d) => d.head));
  if (heads.size !== 1) throw new Error(`the drafts are of different heads (${[...heads].map((h) => h.slice(0, 12)).join(", ")}): compare runs on one head`);
  const all = drafts.flatMap((d, k) => d.entries.map((e) => ({ k, e })));
  const parent = all.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i]!)));
  for (let i = 0; i < all.length; i += 1) for (let j = i + 1; j < all.length; j += 1) if (all[i]!.k !== all[j]!.k && matches(all[i]!.e, all[j]!.e)) parent[find(j)] = find(i);
  const groups = new Map<number, Array<{ k: number; e: ComparedEntry }>>();
  all.forEach((x, i) => groups.set(find(i), [...(groups.get(find(i)) ?? []), x]));
  const issues: ComparedIssue[] = [...groups.values()].map((g) => {
    // A draft with two entries in one issue is counted once, by its first entry (in its own order).
    const per = drafts.map((_, k) => {
      const e = g.find((x) => x.k === k)?.e;
      return e === undefined ? null : { id: e.id, severity: e.severity ?? null, bucket: e.bucket };
    });
    const present = per.filter((p): p is NonNullable<typeof p> => p !== null);
    const first = g[0]!.e;
    return {
      aspect: first.aspect,
      path: first.path,
      side: first.side,
      start: Math.min(...g.map((x) => x.e.start)),
      end: Math.max(...g.map((x) => x.e.end)),
      per,
      presence: present.length,
      priorityAgrees: new Set(present.map((p) => p.severity)).size === 1,
      bucketAgrees: new Set(present.map((p) => p.bucket)).size === 1,
    };
  });
  issues.sort((a, b) => b.presence - a.presence || (a.aspect < b.aspect ? -1 : a.aspect > b.aspect ? 1 : 0) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) || a.start - b.start);
  const has = (k: number): Set<ComparedIssue> => new Set(issues.filter((x) => x.per[k] !== null));
  const pairwise: Comparison["pairwise"] = [];
  for (let a = 0; a < drafts.length; a += 1) {
    for (let b = a + 1; b < drafts.length; b += 1) {
      const A = has(a);
      const B = has(b);
      const both = [...A].filter((x) => B.has(x)).length;
      pairwise.push({ a, b, jaccard: ratio(both, A.size + B.size - both) });
    }
  }
  const shared = issues.filter((x) => x.presence >= 2);
  return {
    schema: COMPARE_SCHEMA,
    head: drafts[0]!.head,
    drafts: drafts.map((d) => ({ name: d.name, entries: d.entries.length })),
    issues,
    jaccardAll: ratio(issues.filter((x) => x.presence === drafts.length).length, issues.length),
    pairwise,
    jaccardMean: pairwise.reduce((s, p) => s + p.jaccard, 0) / pairwise.length,
    shared: shared.length,
    priorityAgreement: { agree: shared.filter((x) => x.priorityAgrees).length, of: shared.length },
    bucketAgreement: { agree: shared.filter((x) => x.bucketAgrees).length, of: shared.length },
  };
}

const pct = (x: number): string => `${(x * 100).toFixed(1)}%`;

/** The comparison as text: the summary, then one line per issue with each draft's id, priority and bucket (or `-`). */
export function comparisonText(c: Comparison): string {
  const lines = [
    `${c.drafts.length} drafts of head ${c.head.slice(0, 12)}: ${c.drafts.map((d, k) => `[${k + 1}] ${d.name} (${d.entries} entries)`).join(", ")}`,
    `Issues: ${c.issues.length}; in all ${c.drafts.length}: ${c.issues.filter((x) => x.presence === c.drafts.length).length} (Jaccard over all: ${pct(c.jaccardAll)}); pairwise Jaccard mean ${pct(c.jaccardMean)} (${c.pairwise.map((p) => `[${p.a + 1}]-[${p.b + 1}] ${pct(p.jaccard)}`).join(", ")})`,
    `Of the ${c.shared} issue(s) in two drafts or more: priority agrees on ${c.priorityAgreement.agree}, bucket (comment or judgment) on ${c.bucketAgreement.agree}`,
    "",
  ];
  for (const x of c.issues) {
    const cells = x.per.map((p) => (p === null ? "-" : `${p.id} ${p.severity ?? "?"} ${p.bucket}`));
    const flags = [...(x.presence > 1 && !x.priorityAgrees ? ["priority differs"] : []), ...(x.presence > 1 && !x.bucketAgrees ? ["bucket differs"] : [])];
    lines.push(`${x.presence}/${c.drafts.length} ${x.aspect} ${x.path}:${x.start}${x.end > x.start ? `-${x.end}` : ""}${x.side === "LEFT" ? " (base)" : ""} | ${cells.join(" | ")}${flags.length > 0 ? ` | ${flags.join(", ")}` : ""}`);
  }
  return `${lines.join("\n")}\n`;
}
