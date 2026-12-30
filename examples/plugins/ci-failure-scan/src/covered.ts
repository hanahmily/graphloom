// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Already covered? (docs/design-ci-failure-graph.md §6), deterministic only: for each cluster whose cause Analyze established,
 * does an open pull request already fix it, was it fixed on the base, or was it tried and closed? The pull requests are read once
 * a scan (`list-pulls`, open and closed) and the files of the likely ones (`list-pull-files`), and matched by what the listing
 * holds: the head branch (this graph's own pull requests are on `<branchPrefix><fingerprint>`), the title, and the changed files
 * against the repository paths the analysis cited. The listing carries no body, so the marker signal is the branch.
 *
 * An unsure answer is never `uncovered`: a candidate that is not conclusive, a listing that was cut or failed, a closed attempt
 * within the cooldown are all `possibly-covered-by`, which opens nothing.
 *
 * Pure: the state is computed from the evidence alone, so the graph routes on it and the validator judges the same way.
 */
import { executorFailureOf, type EvidenceRecord } from "@graphloom/sdk";
import type { Analysis } from "./analyze.js";
import type { Cluster } from "./cluster.js";
import { COVERED_STAGE, DAY_MS, LIST_PULLS, LIST_PULL_FILES } from "./constants.js";
import { githubReads, isObject } from "./evidence.js";
import type { Profile } from "./profile.js";
import { BATCH, type PlannedRead } from "./scan.js";
import { instantMs, type Window } from "./window.js";

export const BRANCH_PREFIX = "graphloom/ci-fix/";

export interface Pull {
  number: number;
  title: string;
  state: string;
  draft: boolean;
  merged: boolean;
  headRef: string;
  baseRef: string;
  updatedAt: string | null;
  closedAt: string | null;
  url: string | null;
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isSafeInteger(v) ? v : undefined);

function pullOf(v: unknown): Pull | undefined {
  if (!isObject(v)) return undefined;
  const number = num(v["number"]);
  if (number === undefined || typeof v["title"] !== "string") return undefined;
  const head = isObject(v["head"]) ? v["head"] : {};
  const base = isObject(v["base"]) ? v["base"] : {};
  return {
    number,
    title: v["title"],
    state: String(v["state"] ?? ""),
    draft: v["draft"] === true,
    merged: v["merged"] === true,
    headRef: typeof head["ref"] === "string" ? head["ref"] : "",
    baseRef: typeof base["ref"] === "string" ? base["ref"] : "",
    updatedAt: typeof v["updatedAt"] === "string" ? v["updatedAt"] : null,
    closedAt: typeof v["closedAt"] === "string" ? v["closedAt"] : null,
    url: typeof v["url"] === "string" ? v["url"] : null,
  };
}

export type Verdict = "covered-by" | "possibly-covered-by" | "fixed-on-base" | "uncovered";

export interface CoverageVerdict {
  fingerprint: string;
  verdict: Verdict;
  pull?: number;
  /** The signal or the reason, one line. */
  why: string;
  /** Set when the pull request is open and has not been updated for `covered.staleDays`. */
  stale?: string;
}

export type CoverageState = { kind: "reads"; reads: PlannedRead[] } | { kind: "done"; verdicts: CoverageVerdict[] };

/**
 * The clusters Analyze established, with what the analysis cited. Only the repository's: a pull request author's cluster is never
 * looked up for coverage and never fixed by this graph (the author fixes their own change), whatever its analysis says.
 */
export interface Established {
  cluster: Cluster;
  analysis: Analysis;
}

export const establishedOf = (clusters: readonly Cluster[], analyses: readonly Analysis[]): Established[] =>
  analyses.flatMap((a) => {
    const cluster = clusters.find((c) => c.fingerprint === a.fingerprint);
    return a.status === "analyzed" && a.verdict === "established" && cluster !== undefined && cluster.owner === "repo" ? [{ cluster, analysis: a }] : [];
  });

interface Listing {
  /** The pull requests, newest first as GitHub lists them; `complete` false when the page cap cut the list. */
  pulls: Pull[];
  complete: boolean;
}

const listingOf = (evidence: readonly EvidenceRecord[], state: "open" | "closed", max: number): Listing | undefined => {
  const read = githubReads(evidence, LIST_PULLS.id, COVERED_STAGE).filter((r) => r.query["state"] === state).at(-1);
  if (read === undefined) return undefined;
  const items = Array.isArray(read.github["items"]) ? read.github["items"] : [];
  const page = isObject(read.github["page"]) ? read.github["page"] : {};
  // The bound is exact: pulls past `max` are dropped and the list is then not complete.
  const pulls = items.flatMap((i) => pullOf(i) ?? []);
  return { pulls: pulls.slice(0, max), complete: page["complete"] === true && pulls.length <= max };
};

/** The files each read `list-pull-files` returned, by pull request number, and the pull requests whose listing was cut. */
interface Files {
  paths: Map<number, string[]>;
  incomplete: Set<number>;
}

const filesOf = (evidence: readonly EvidenceRecord[]): Files => {
  const out: Files = { paths: new Map(), incomplete: new Set() };
  for (const read of githubReads(evidence, LIST_PULL_FILES.id, COVERED_STAGE)) {
    const n = num(read.query["number"]);
    if (n === undefined) continue;
    const items = Array.isArray(read.github["items"]) ? read.github["items"] : [];
    out.paths.set(n, items.flatMap((i) => (isObject(i) && typeof i["path"] === "string" ? [i["path"], ...(typeof i["previousPath"] === "string" ? [i["previousPath"]] : [])] : [])));
    if (!(isObject(read.github["page"]) && read.github["page"]["complete"] === true)) out.incomplete.add(n);
  }
  return out;
};

const lower = (s: string): string => s.toLowerCase();
/** The words of a cluster a pull request title may name: its failing unit, when it is specific enough to mean something. */
const unitOf = (c: Cluster): string | undefined => (c.unit.length >= 6 && !/\s/.test(c.unit) ? lower(c.unit) : undefined);
const textMatch = (p: Pull, c: Cluster): boolean => {
  const unit = unitOf(c);
  return unit !== undefined && lower(p.title).includes(unit);
};
const branchMatch = (p: Pull, c: Cluster): boolean => p.headRef !== "" && p.headRef.startsWith(BRANCH_PREFIX) && p.headRef.includes(c.fingerprint);
const diffMatch = (files: readonly string[] | undefined, targets: readonly string[]): boolean => files !== undefined && targets.length > 0 && files.some((f) => targets.includes(f));

/** The branches the scan watches as the base: the base workflows' branches, else `main`. */
const baseBranches = (profile: Profile): Set<string> => {
  const named = profile.scan.workflows.filter((w) => w.kind === "base").flatMap((w) => w.branches);
  return new Set(named.length > 0 ? named : ["main"]);
};

const staleNote = (p: Pull, w: Window, days: number): string | undefined => {
  const updated = instantMs(p.updatedAt);
  return updated !== undefined && w.endMs - updated > days * DAY_MS ? `#${p.number} is open and was last updated ${p.updatedAt}` : undefined;
};

/** The open pull requests whose files are read, in order: titles that name a cluster, then the most recently updated. */
function fileReadOrder(open: Listing, est: readonly Established[]): number[] {
  const named = open.pulls.filter((p) => est.some((e) => textMatch(p, e.cluster)));
  const rest = open.pulls.filter((p) => !named.includes(p)).sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
  return [...named, ...rest].map((p) => p.number);
}

/**
 * Where the coverage check stands: the two listings, then the files of the pull requests worth reading (those of the
 * clusters with a cited path), then the verdicts. A read that failed (`onFailure: "return"`) is not retried: what it would have
 * said is unknown, and unknown is `possibly-covered-by`.
 */
export function coverageState(profile: Profile, w: Window, est: readonly Established[], evidence: readonly EvidenceRecord[], stale: (r: EvidenceRecord) => boolean): CoverageState {
  const failed = evidence.some((r) => {
    const f = executorFailureOf(r);
    return f !== undefined && f.stageId === COVERED_STAGE && !stale(r);
  });
  const open = listingOf(evidence, "open", profile.covered.maxPulls);
  const closed = listingOf(evidence, "closed", profile.covered.maxPulls);
  const pagesFor = Math.ceil(profile.covered.maxPulls / 100);
  const listing = (state: "open" | "closed"): PlannedRead => ({ executor: LIST_PULLS, input: { owner: profile.owner, repo: profile.repo, state, perPage: Math.min(100, profile.covered.maxPulls), maxPages: pagesFor }, label: `list the ${state} pull requests of ${profile.project} (at most ${profile.covered.maxPulls})` });
  if (!failed) {
    const wanted = [...(open === undefined ? [listing("open")] : []), ...(closed === undefined ? [listing("closed")] : [])];
    if (wanted.length > 0) return { kind: "reads", reads: wanted };
  }
  const files = filesOf(evidence);
  const withTargets = est.some((e) => (e.analysis.targets ?? []).length > 0);
  if (!failed && open !== undefined && withTargets) {
    const budget = profile.covered.maxPullReads;
    const order = fileReadOrder(open, est).slice(0, budget);
    const missing = order.filter((n) => !files.paths.has(n));
    if (missing.length > 0) {
      return {
        kind: "reads",
        reads: missing.slice(0, BATCH).map((number) => ({ executor: LIST_PULL_FILES, input: { owner: profile.owner, repo: profile.repo, number, perPage: 100, maxPages: 3 }, label: `list the files of pull request #${number}` })),
      };
    }
  }
  return { kind: "done", verdicts: est.map((e) => verdictOf(profile, w, e, open, closed, files, failed, open === undefined ? [] : fileReadOrder(open, est).slice(0, profile.covered.maxPullReads))) };
}

function verdictOf(profile: Profile, w: Window, e: Established, open: Listing | undefined, closed: Listing | undefined, files: Files, failed: boolean, planned: readonly number[]): CoverageVerdict {
  const { cluster: c } = e;
  const targets = e.analysis.targets ?? [];
  const fingerprint = c.fingerprint;
  if (open === undefined) return { fingerprint, verdict: "possibly-covered-by", why: "the open pull requests could not be listed" };
  const bases = baseBranches(profile);
  const onBase = (p: Pull): boolean => bases.has(p.baseRef);
  const stale = (p: Pull): { stale: string } | Record<string, never> => {
    const note = staleNote(p, w, profile.covered.staleDays);
    return note === undefined ? {} : { stale: note };
  };
  // 1. This graph's own pull request: its branch names the cluster.
  const own = open.pulls.find((p) => branchMatch(p, c));
  if (own !== undefined && !onBase(own)) return { fingerprint, verdict: "possibly-covered-by", pull: own.number, why: `#${own.number} is on this graph's branch but targets ${own.baseRef}, not ${[...bases].join(", ")}`, ...stale(own) };
  if (own !== undefined) return { fingerprint, verdict: "covered-by", pull: own.number, why: `#${own.number} is on the branch ${own.headRef} (this graph's)`, ...stale(own) };
  // 2 and 3. The title names the failing unit and its files touch what the analysis cited: conclusive; either alone is a candidate.
  const conclusive = open.pulls.find((p) => onBase(p) && textMatch(p, c) && diffMatch(files.paths.get(p.number), targets));
  if (conclusive !== undefined) return { fingerprint, verdict: "covered-by", pull: conclusive.number, why: `#${conclusive.number}'s title names ${c.unit} and it changes ${targets.find((t) => files.paths.get(conclusive.number)!.includes(t))}`, ...stale(conclusive) };
  const candidate = open.pulls.find((p) => textMatch(p, c)) ?? open.pulls.find((p) => diffMatch(files.paths.get(p.number), targets));
  if (candidate !== undefined) {
    const signal = textMatch(candidate, c) ? `its title names ${c.unit}` : `it changes a file the analysis cited`;
    return { fingerprint, verdict: "possibly-covered-by", pull: candidate.number, why: `#${candidate.number} may fix it (${signal}), not conclusive`, ...stale(candidate) };
  }
  if (!open.complete) return { fingerprint, verdict: "possibly-covered-by", why: `the open pull request list was cut at ${profile.covered.maxPulls}: a pull request for it may not have been seen` };
  if (targets.length > 0 && failed && planned.some((n) => !files.paths.has(n))) return { fingerprint, verdict: "possibly-covered-by", why: "a pull request read failed: the files of some open pull requests are unknown" };
  if (targets.length > 0 && planned.some((n) => files.incomplete.has(n))) return { fingerprint, verdict: "possibly-covered-by", why: "the file list of an open pull request was cut: a file the analysis cited may be beyond it" };
  // The base: a merged pull request that names or is on the branch of the cluster, merged after the last failing run.
  const lastFailing = instantMs(c.lastSeen);
  const merged = (closed?.pulls ?? []).filter((p) => p.merged && onBase(p) && (branchMatch(p, c) || textMatch(p, c)));
  const fixed = merged.find((p) => lastFailing !== undefined && (instantMs(p.closedAt) ?? 0) > lastFailing);
  if (fixed !== undefined) return { fingerprint, verdict: "fixed-on-base", pull: fixed.number, why: `#${fixed.number} (${branchMatch(fixed, c) ? "this graph's branch" : `its title names ${c.unit}`}) merged ${fixed.closedAt}, after the last failing run` };
  const tried = (closed?.pulls ?? []).filter((p) => !p.merged && (branchMatch(p, c) || textMatch(p, c)) && w.endMs - (instantMs(p.closedAt) ?? 0) < profile.covered.cooldownDays * DAY_MS);
  if (tried.length > 0) return { fingerprint, verdict: "possibly-covered-by", pull: tried[0]!.number, why: `#${tried[0]!.number} was closed without merging ${tried[0]!.closedAt}, within the ${profile.covered.cooldownDays}-day cooldown, and no reason is read` };
  if (closed === undefined) return { fingerprint, verdict: "possibly-covered-by", why: "no open pull request matches, but the closed pull requests could not be listed: a merged or closed attempt may exist" };
  return { fingerprint, verdict: "uncovered", why: merged.length > 0 ? `#${merged[0]!.number} merged before the last failing run: the failure is back` : `no open pull request names or changes it, and none of the ${closed.pulls.length} latest closed ones` };
}

export const coverageLine = (v: CoverageVerdict): string => `${v.fingerprint}: ${v.verdict}${v.pull !== undefined ? ` #${v.pull}` : ""} (${v.why})${v.stale !== undefined ? `; stale: ${v.stale}` : ""}`;

/** The open pull requests on this graph's branches, from the open listing the coverage check read. */
export const openFixPulls = (profile: Profile, evidence: readonly EvidenceRecord[]): number => (listingOf(evidence, "open", profile.covered.maxPulls)?.pulls ?? []).filter((p) => p.headRef.startsWith(BRANCH_PREFIX)).length;
