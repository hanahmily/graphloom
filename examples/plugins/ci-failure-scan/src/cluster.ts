// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { Excerpt } from "./extract.js";
import { classify, fingerprintOf, type FailureKind } from "./fingerprint.js";
import type { Scan, ScanFailure } from "./model.js";
import type { Profile, WorkflowKind } from "./profile.js";

export type FailureClass = "infra" | "flaky" | "consistent" | "unknown";
export type Owner = "repo" | "author";

export interface ClusterJob {
  runId: number;
  attempt: number;
  jobId: number;
  name: string;
  kind: WorkflowKind;
  url: string | null;
  completedAt: string;
}

export interface Cluster {
  fingerprint: string;
  kind: FailureKind;
  unit: string;
  signature: string;
  class: FailureClass;
  owner: Owner;
  /** Why the owner is `repo` when a pull request run failed: also seen on a base, scheduled or flaky run, or on many pull requests. */
  ownerReason: string;
  failures: number;
  runs: number;
  byKind: Record<WorkflowKind, number>;
  firstSeen: string;
  lastSeen: string;
  /** At most ten, earliest first. */
  jobs: ClusterJob[];
  /** About five lines of the earliest failure's excerpt, from its first error. */
  excerpt: string[];
}

const KINDS: WorkflowKind[] = ["pull_request", "base", "scheduled", "flaky"];
const pullIdentity = (f: ScanFailure): string => (f.pullNumbers[0] !== undefined ? `#${f.pullNumbers[0]}` : `${f.headRepository ?? "?"}:${f.headBranch ?? "?"}`);

function keyLines(text: string): string[] {
  const lines = text.split("\n").map((l) => l.trimEnd()).filter((l) => l.trim() !== "");
  const at = lines.findIndex((l) => /##\[error\]|--- FAIL:|\[FAIL\]|^panic:|^FAIL\t|level=fatal/.test(l));
  return lines.slice(Math.max(0, at), Math.max(0, at) + 5).map((l) => l.slice(0, 300));
}

/**
 * The scan's clusters (docs/design-ci-failure-graph.md §3.3), recomputed from its failures and their excerpts: one cluster per
 * fingerprint, with its class and its owner. Within one scan only: the recurrence across windows is the ledger's (phase 2).
 * `excerpts` has one excerpt per failure, by job id (a run that failed to start has job id 0, one excerpt per run: its key is
 * the run id then; `excerptKey`).
 */
export const excerptKey = (f: ScanFailure): string => `${f.runId}-${f.attempt}-${f.jobId}`;

type Group = { failures: ScanFailure[]; c: ReturnType<typeof classify>; excerpt: Excerpt };

/** The failed jobs of a scan by the fingerprint of their failure. */
export function groupFailures(scan: Scan, excerpts: ReadonlyMap<string, Excerpt>): Map<string, Group> {
  const groups = new Map<string, Group>();
  for (const f of scan.failures) {
    const excerpt = excerpts.get(excerptKey(f));
    if (excerpt === undefined) continue;
    const c = classify(f, excerpt);
    const fp = fingerprintOf(c);
    const group = groups.get(fp);
    if (group === undefined) groups.set(fp, { failures: [f], c, excerpt });
    else group.failures.push(f);
  }
  return groups;
}

export function clusterFailures(profile: Profile, scan: Scan, excerpts: ReadonlyMap<string, Excerpt>): Cluster[] {
  const groups = groupFailures(scan, excerpts);
  const out: Cluster[] = [];
  for (const [fingerprint, g] of groups) {
    const fs = g.failures;
    const byKind = Object.fromEntries(KINDS.map((k) => [k, fs.filter((f) => f.kind === k).length])) as Record<WorkflowKind, number>;
    const pulls = fs.filter((f) => f.kind === "pull_request");
    const elsewhere = fs.length - pulls.length;
    let owner: Owner = "repo";
    let ownerReason = pulls.length === 0 ? `${fs[0]!.kind} run` : "";
    if (pulls.length > 0) {
      if (elsewhere > 0) ownerReason = "also failed on a base, scheduled or flaky-workflow run";
      else {
        const distinctPulls = new Set(pulls.map(pullIdentity)).size;
        const distinctActors = new Set(pulls.map((f) => f.actor ?? "?")).size;
        if (distinctPulls >= profile.cluster.crossPullThreshold && distinctActors >= 2) ownerReason = `failed on ${distinctPulls} pull requests by ${distinctActors} authors`;
        else {
          owner = "author";
          ownerReason = `pull request run only (${distinctPulls} pull request${distinctPulls === 1 ? "" : "s"})`;
        }
      }
    }
    const cls: FailureClass = g.c.kind === "infra" ? "infra" : fs.some((f) => f.laterPassed) ? "flaky" : fs.every((f) => f.repeated) ? "consistent" : "unknown";
    const sorted = [...fs].sort((a, b) => a.completedAt.localeCompare(b.completedAt) || a.runId - b.runId || a.jobId - b.jobId);
    out.push({
      fingerprint,
      kind: g.c.kind,
      unit: g.c.unit,
      signature: g.c.signature,
      class: cls,
      owner,
      ownerReason,
      failures: fs.length,
      runs: new Set(fs.map((f) => f.runId)).size,
      byKind,
      firstSeen: sorted[0]!.completedAt,
      lastSeen: sorted.at(-1)!.completedAt,
      jobs: sorted.slice(0, 10).map((f) => ({ runId: f.runId, attempt: f.attempt, jobId: f.jobId, name: f.jobName, kind: f.kind, url: f.jobUrl ?? f.runUrl, completedAt: f.completedAt })),
      excerpt: keyLines(g.excerpt.text),
    });
  }
  const rank = (c: Cluster): number => (c.owner === "repo" ? 0 : 1);
  return out.sort((a, b) => rank(a) - rank(b) || b.failures - a.failures || a.fingerprint.localeCompare(b.fingerprint));
}
