// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { Cluster } from "./cluster.js";
import { MAX_SUMMARY_BYTES, SUMMARY_SCHEMA } from "./constants.js";
import type { Scan } from "./model.js";
import type { Profile } from "./profile.js";
import { GAP_HOURS, type ClusterHistory, type LedgerState } from "./ledger.js";
import { windowsBefore, type Window } from "./window.js";

/**
 * The scan summary (docs/design-ci-failure-graph.md §4): the run's result. Deterministic, from the scan and its clusters, and
 * never longer than `MAX_SUMMARY_BYTES`: a summary over the bound is cut by a fixed rule (excerpts of the last clusters first, then
 * their job lists, then the last clusters), and what was cut is counted in it.
 */

/** What the ledger held of a cluster before this window: the recurrence (null: new). */
export interface Recurrence {
  priorWindows: number;
  priorFailures: number;
  priorRuns: number;
  firstWindow: string;
}

/** `unknown`: the ledger's history was truncated and the cluster is not in what was read. */
export type SummaryCluster = Cluster & { recurrence: Recurrence | "unknown" | null };

export interface Summary {
  schema: typeof SUMMARY_SCHEMA;
  window: { key: string; start: string; end: string };
  project: string;
  headline: string;
  counts: {
    workflows: number;
    runsListed: number;
    runsConsidered: number;
    failedJobs: number;
    clusters: number;
    byKind: Record<string, number>;
    byOwner: Record<string, number>;
    byClass: Record<string, number>;
    /** Clusters the ledger holds no earlier window of, and clusters it does. */
    newClusters: number;
    recurringClusters: number;
  };
  complete: boolean;
  /** What a bound cut: counted, never dropped silently. */
  cut: { runs: number; jobs: number; clusters: number; excerpts: number };
  /** Windows the ledger holds no scan of, just before this one (a downtime longer than the lookback). */
  unscanned: string[];
  /** Failed jobs of this window a scan already read (a window scanned again). */
  seenSkipped: number;
  clusters: SummaryCluster[];
  notes: string[];
}

/** Bytes kept free for the two notes the cut adds. */
const NOTE_RESERVE = 320;

const bytes = (v: unknown): number => Buffer.byteLength(JSON.stringify(v), "utf8");

const count = <T extends string>(items: readonly T[]): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const i of [...items].sort()) out[i] = (out[i] ?? 0) + 1;
  return out;
};

/**
 * Hourly windows before `w` the ledger names no scan of, oldest first; none when there is no ledger yet (a first run). A ledger
 * that exists but names none of the last hours is a downtime longer than the horizon: all of them are unscanned.
 */
export function unscannedWindows(w: Window, known: ReadonlySet<string>, ledgerPresent = known.size > 0): string[] {
  if (!ledgerPresent) return [];
  return windowsBefore(w, GAP_HOURS).map((x) => x.name).filter((name) => !known.has(name));
}

export const recurrenceOf = (history: ReadonlyMap<string, ClusterHistory>, fingerprint: string): Recurrence | null => {
  const h = history.get(fingerprint);
  if (h === undefined || h.windows === 0) return null;
  return { priorWindows: h.windows, priorFailures: h.failures, priorRuns: h.runs, firstWindow: h.first };
};

export function headlineOf(w: Window, scan: Scan, clusters: readonly Cluster[], history: ReadonlyMap<string, ClusterHistory> = new Map(), truncated = false): string {
  const tag = `ci-failure-scan ${w.name}`;
  if (scan.failures.length === 0) return `${tag}: quiet${scan.complete ? "" : " (the listing was incomplete)"}, ${scan.runsListed} failing run(s) listed, none with a failed job in the window`;
  const repo = clusters.filter((c) => c.owner === "repo" && c.class !== "infra").length;
  const infra = clusters.filter((c) => c.class === "infra").length;
  const author = clusters.filter((c) => c.owner === "author" && c.class !== "infra").length;
  const flaky = clusters.filter((c) => c.class === "flaky").length;
  const parts = [`${repo} repository`, `${author} author-owned`, ...(infra > 0 ? [`${infra} infra`] : []), ...(flaky > 0 ? [`${flaky} flaky`] : [])];
  const recurring = clusters.filter((c) => recurrenceOf(history, c.fingerprint) !== null).length;
  if (truncated) parts.push(`${recurring} recurring, the rest unknown: the history held more clusters than were read`);
  else parts.push(`${clusters.length - recurring} new`, `${recurring} recurring`);
  return `${tag}: ${scan.failures.length} failed job(s) in ${clusters.length} cluster(s) (${parts.join(", ")})${scan.complete ? "" : "; INCOMPLETE: a bound cut the scan"}`;
}

export function buildSummary(profile: Profile, w: Window, scan: Scan, clusters: readonly Cluster[], ledger: Pick<LedgerState, "baseline" | "windows" | "history" | "historyTruncated">): Summary {
  const known = ledger.windows;
  const ledgerPresent = ledger.baseline !== "absent";
  const recurrences = clusters.map((c) => recurrenceOf(ledger.history, c.fingerprint) ?? (ledger.historyTruncated ? ("unknown" as const) : null));
  const notes: string[] = [];
  if (!scan.complete) notes.push("incomplete: a listing page or a bound cut the scan (see cut); the failures shown are not all of the window's");
  if (scan.runsBeforeWindow > 0) notes.push(`${scan.runsBeforeWindow} failing run(s) listed last updated before the window were not read for jobs`);
  const unscanned = unscannedWindows(w, known, ledgerPresent);
  if (unscanned.length > 0) notes.push(`the ledger holds no scan of ${unscanned.length} window(s) just before this one: scan one by hand with a task whose request names window:<name>`);
  const summary: Summary = {
    schema: SUMMARY_SCHEMA,
    window: scan.window,
    project: profile.project,
    headline: headlineOf(w, scan, clusters, ledger.history, ledger.historyTruncated),
    counts: {
      workflows: profile.scan.workflows.length,
      runsListed: scan.runsListed,
      runsConsidered: scan.runsConsidered,
      failedJobs: scan.failures.length,
      clusters: clusters.length,
      byKind: count(clusters.flatMap((c) => Array<string>(c.failures).fill(c.kind))),
      byOwner: count(clusters.flatMap((c) => Array<string>(c.failures).fill(c.owner))),
      byClass: count(clusters.flatMap((c) => Array<string>(c.failures).fill(c.class))),
      newClusters: recurrences.filter((r) => r === null).length,
      recurringClusters: recurrences.filter((r) => r !== null && r !== "unknown").length,
    },
    complete: scan.complete,
    cut: { runs: scan.cutRuns, jobs: scan.cutJobs, clusters: 0, excerpts: 0 },
    unscanned,
    seenSkipped: scan.seenSkipped,
    clusters: clusters.map((c, i) => ({ ...c, jobs: [...c.jobs], excerpt: [...c.excerpt], recurrence: recurrences[i] ?? null })),
    notes,
  };
  // The cut rule, in order, until it fits: excerpts to three lines, excerpts of the last clusters, job lists to three, the last clusters.
  const steps: Array<() => boolean> = [
    () => { let did = false; for (const c of summary.clusters) if (c.excerpt.length > 3) { c.excerpt = c.excerpt.slice(0, 3); did = true; } return did; },
    () => { for (let i = summary.clusters.length - 1; i >= 0; i -= 1) { const c = summary.clusters[i]!; if (c.excerpt.length > 0) { summary.cut.excerpts += c.excerpt.length; c.excerpt = []; return true; } } return false; },
    () => { let did = false; for (const c of summary.clusters) if (c.jobs.length > 3) { c.jobs = c.jobs.slice(0, 3); did = true; } return did; },
    () => { const gone = summary.clusters.pop(); if (gone === undefined) return false; summary.cut.clusters += 1; return true; },
  ];
  for (const step of steps) {
    let guard = summary.clusters.length * 8 + 8;
    while (bytes(summary) > MAX_SUMMARY_BYTES - NOTE_RESERVE && guard-- > 0 && step()) { /* until it fits or the step has nothing left */ }
  }
  if (summary.cut.clusters > 0) summary.notes.push(`${summary.cut.clusters} cluster(s) (the smallest, last) are not shown: the summary is limited to ${MAX_SUMMARY_BYTES} bytes`);
  if (summary.cut.excerpts > 0) summary.notes.push(`${summary.cut.excerpts} excerpt line(s) of the last clusters were cut for size`);
  return summary;
}

export const summaryBytes = bytes;


/** The run's result text (the stop's blocker, at most 1,000 characters): the headline and the largest clusters. */
export function resultText(s: Summary, pageUrl: string | null = null): string {
  const top = s.clusters
    .slice(0, 3)
    .map((c) => `${c.unit.slice(0, 60)} [${c.kind}/${c.class}/${c.owner} x${c.failures}]`)
    .join("; ");
  const head = pageUrl === null ? s.headline : `${s.headline} (page: ${pageUrl})`;
  const text = top === "" ? head : `${head}. Largest: ${top}`;
  return text.length > 1_000 ? `${text.slice(0, 999)}…` : text;
}
