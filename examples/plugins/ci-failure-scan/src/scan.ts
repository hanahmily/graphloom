// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { EvidenceRecord, ExecutorPin } from "@graphloom/sdk";
import { LIST_JOBS, LIST_WORKFLOW_RUNS, MAX_EARLIER_ATTEMPTS, RUNS_PER_PAGE, SCAN_STAGE } from "./constants.js";
import { githubReads, isObject, type GithubRead } from "./evidence.js";
import { readLedger, type LedgerState } from "./ledger.js";
import type { ListingSummary, Scan, ScanFailure } from "./model.js";
import type { Profile, Workflow, WorkflowKind } from "./profile.js";
import { HOUR_MS } from "./constants.js";
import { inWindow, instantMs, type Window } from "./window.js";

/** The most reads one batch carries (the SDK's dispatch_batch takes eight). */
export const BATCH = 8;

/** One read the scan still needs: the executor, its input, and a label for the decision's reason. */
export interface PlannedRead {
  executor: ExecutorPin;
  input: Record<string, unknown>;
  label: string;
}

export type ScanState =
  | { kind: "ledger" }
  | { kind: "reads"; reads: PlannedRead[]; phase: "listings" | "jobs" }
  | { kind: "problem"; problem: string }
  | { kind: "done"; scan: Scan; ledger: LedgerState };

interface Listing {
  workflow: Workflow;
  branch: string | null;
  /** The event the listing is restricted to (a merge queue's runs, which have no base branch name). */
  event: string | null;
  conclusion: string;
  input: Record<string, unknown>;
}

/** The listings the profile asks for: each workflow, each of a base workflow's branches, each conclusion; in that order. */
export function listings(profile: Profile, w: Window): Listing[] {
  const out: Listing[] = [];
  const from = new Date(w.startMs - profile.scan.createdMarginHours * HOUR_MS).toISOString().replace(".000Z", "Z");
  const input = (workflow: Workflow, conclusion: string, extra: Record<string, unknown>): Record<string, unknown> => ({
    owner: profile.owner,
    repo: profile.repo,
    workflow: workflow.path,
    conclusion,
    createdFrom: from,
    createdBefore: w.end,
    ...extra,
    perPage: RUNS_PER_PAGE,
    maxPages: Math.ceil(profile.scan.maxRuns / RUNS_PER_PAGE),
  });
  for (const workflow of profile.scan.workflows) {
    // A base workflow is read per branch, and once more for its merge queue's runs, whose head branches
    // (`gh-readonly-queue/main/pr-7-...`) are not the base branch's name.
    const scopes: Array<{ branch: string | null; event: string | null }> = workflow.kind === "base" ? [...workflow.branches.map((branch) => ({ branch, event: null })), { branch: null, event: "merge_group" }] : [{ branch: null, event: null }];
    for (const { branch, event } of scopes) {
      for (const conclusion of profile.scan.conclusions) {
        out.push({ workflow, branch, event, conclusion, input: input(workflow, conclusion, { ...(branch !== null ? { branch } : {}), ...(event !== null ? { event } : {}) }) });
      }
    }
  }
  return out;
}

/** What identifies a listing among the run's reads: not the window's times, which the run fixes once (a rehearsal's recorded reads replay under any window). */
const QUERY_KEYS = ["owner", "repo", "workflow", "conclusion", "branch", "event"] as const;
const sameQuery = (query: Record<string, unknown>, input: Record<string, unknown>): boolean => QUERY_KEYS.every((k) => query[k] === input[k]);

interface Run {
  id: number;
  conclusion: string | null;
  attempt: number;
  updatedAt: string | null;
  updatedMs: number | undefined;
  createdAt: string | null;
  event: string | null;
  headSha: string | null;
  headBranch: string | null;
  headRepository: string | null;
  actor: string | null;
  pullNumbers: number[];
  url: string | null;
  workflow: Workflow;
}

/**
 * The kind a run counts as: the workflow's configured kind, except that a pull request workflow that also runs on push (or a base
 * workflow that also runs on pull requests) classifies each run by the event it ran on, so a push failure is never taken for a
 * pull request author's. A push that belongs to a pull request counts as the pull request's. Scheduled and flaky workflows keep theirs.
 */
export function kindOf(run: { event: string | null; headBranch: string | null; pullNumbers: number[]; workflow: Workflow }, baseBranches: ReadonlySet<string>): WorkflowKind {
  const configured = run.workflow.kind;
  if (configured !== "pull_request" && configured !== "base") return configured;
  if (run.event === "pull_request" || run.event === "pull_request_target") return "pull_request";
  // A merge queue's run is the base branch's.
  if (run.event === "merge_group") return "base";
  // A push is a base failure on a base branch the profile names (a base workflow's, or a pull request workflow's `branches`), and
  // the author's anywhere else.
  if (run.event === "push") return run.pullNumbers.length === 0 && run.headBranch !== null && baseBranches.has(run.headBranch) ? "base" : configured === "base" ? "base" : "pull_request";
  return configured;
}

/** The branches the profile's workflows name as base branches: main when none does. */
export const baseBranchesOf = (profile: Profile): Set<string> => {
  const named = profile.scan.workflows.flatMap((w) => w.branches);
  return new Set(named.length > 0 ? named : ["main"]);
};

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

function parseRun(raw: unknown, workflow: Workflow): Run | undefined {
  if (!isObject(raw) || typeof raw["id"] !== "number" || !Number.isSafeInteger(raw["id"])) return undefined;
  const updatedAt = str(raw["updatedAt"]);
  return {
    id: raw["id"],
    conclusion: str(raw["conclusion"]),
    attempt: typeof raw["runAttempt"] === "number" && raw["runAttempt"] >= 1 ? raw["runAttempt"] : 1,
    updatedAt,
    updatedMs: updatedAt === null ? undefined : instantMs(updatedAt),
    createdAt: str(raw["createdAt"]),
    event: str(raw["event"]),
    headSha: str(raw["headSha"]),
    headBranch: str(raw["headBranch"]),
    headRepository: str(raw["headRepository"]),
    actor: str(raw["actor"]),
    pullNumbers: Array.isArray(raw["pullNumbers"]) ? raw["pullNumbers"].filter((n): n is number => typeof n === "number") : [],
    url: str(raw["url"]),
    workflow,
  };
}

interface Job {
  id: number;
  name: string;
  conclusion: string | null;
  startedAt: string | null;
  completedAt: string | null;
  failedStep: string | null;
  url: string | null;
}

function parseJob(raw: unknown): Job | undefined {
  if (!isObject(raw) || typeof raw["id"] !== "number" || typeof raw["name"] !== "string") return undefined;
  const steps = Array.isArray(raw["steps"]) ? raw["steps"] : [];
  const failed = steps.find((s) => isObject(s) && (s["conclusion"] === "failure" || s["conclusion"] === "timed_out"));
  return {
    id: raw["id"],
    name: raw["name"],
    conclusion: str(raw["conclusion"]),
    startedAt: str(raw["startedAt"]),
    completedAt: str(raw["completedAt"]),
    failedStep: isObject(failed) ? str(failed["name"]) : null,
    url: str(raw["url"]),
  };
}

const FAILED = new Set(["failure", "timed_out"]);

/** The attempts of a run that are read: its latest, then up to three earlier ones, latest first. */
export function attemptsToRead(latest: number): number[] {
  return Array.from({ length: Math.min(latest, MAX_EARLIER_ATTEMPTS + 1) }, (_, i) => latest - i);
}

function jobsInput(profile: Profile, runId: number, attempt: number): Record<string, unknown> {
  return { owner: profile.owner, repo: profile.repo, runId, attempt, perPage: RUNS_PER_PAGE, maxPages: 1 };
}

/**
 * Where the scan stands, from the evidence alone (the graph and the `window-listed` validator both ask): the ledger read, then one
 * listing per workflow, branch and conclusion, then the jobs of each failing run that was still active in the window (its latest
 * attempt and up to three before), then the scan itself: the failed jobs that completed inside the window, minus those the ledger
 * already holds, bounded by `maxJobs`. A bound that cuts something is counted, never silent.
 */
export function scanState(profile: Profile, w: Window, evidence: readonly EvidenceRecord[]): ScanState {
  const ledger = readLedger(evidence);
  if (!ledger.ok) return ledger.failed ? { kind: "problem", problem: ledger.reason } : { kind: "ledger" };

  const wanted = listings(profile, w);
  const listed = githubReads(evidence, LIST_WORKFLOW_RUNS.id, SCAN_STAGE);
  const missing: PlannedRead[] = [];
  const runs = new Map<number, Run>();
  const summaries: ListingSummary[] = [];
  let incomplete = false;
  for (const l of wanted) {
    const read = latest(listed, (g) => sameQuery(g.query, l.input));
    if (read === undefined) {
      missing.push({ executor: LIST_WORKFLOW_RUNS, input: l.input, label: `list ${l.workflow.path} ${l.conclusion} runs${l.branch !== null ? ` on ${l.branch}` : ""}${l.event !== null ? ` (${l.event})` : ""}` });
      continue;
    }
    const items = Array.isArray(read.github["items"]) ? read.github["items"] : undefined;
    const page = isObject(read.github["page"]) ? read.github["page"] : undefined;
    if (items === undefined || page === undefined || typeof page["complete"] !== "boolean") return { kind: "problem", problem: `the listing of ${l.workflow.path} (${l.conclusion}) is not a workflow run list: no items and page` };
    for (const raw of items) {
      const run = parseRun(raw, l.workflow);
      if (run !== undefined && !runs.has(run.id)) runs.set(run.id, run);
    }
    if (page["complete"] !== true) incomplete = true;
    summaries.push({ workflow: l.workflow.path, kind: l.workflow.kind, branch: l.branch, conclusion: l.conclusion, runs: items.length, totalCount: typeof read.github["totalCount"] === "number" ? read.github["totalCount"] : null, complete: page["complete"] === true });
  }
  if (missing.length > 0) return { kind: "reads", reads: missing.slice(0, BATCH), phase: "listings" };

  // Runs that can hold a failed job that completed in the window: a run last updated before it cannot.
  const all = [...runs.values()].filter((r) => r.conclusion !== null && profile.scan.conclusions.includes(r.conclusion));
  const active = all.filter((r) => r.updatedMs === undefined || r.updatedMs >= w.startMs);
  const runsBeforeWindow = all.length - active.length;
  active.sort((a, b) => (b.updatedMs ?? 0) - (a.updatedMs ?? 0) || b.id - a.id);
  const baseBranches = baseBranchesOf(profile);
  const considered: Run[] = [];
  const plan: { run: Run; attempts: number[] }[] = [];
  let reads = 0;
  let cutRuns = 0;
  for (const run of active) {
    const attempts = run.conclusion === "startup_failure" ? [] : attemptsToRead(run.attempt);
    // Attempts before the ones read may hold failed jobs of the window: the scan says so rather than pass as complete.
    if (attempts.length > 0 && attempts.at(-1)! > 1) incomplete = true;
    if (reads + attempts.length > profile.scan.maxRuns) { cutRuns += 1; continue; }
    reads += attempts.length;
    considered.push(run);
    plan.push({ run, attempts });
  }
  const jobReads = githubReads(evidence, LIST_JOBS.id, SCAN_STAGE);
  const needed: PlannedRead[] = [];
  const jobsOf = new Map<string, Job[]>();
  for (const { run, attempts } of plan) {
    for (const attempt of attempts) {
      const input = jobsInput(profile, run.id, attempt);
      const read = latest(jobReads, (g) => g.query["runId"] === run.id && g.query["attempt"] === attempt);
      if (read === undefined) {
        needed.push({ executor: LIST_JOBS, input, label: `list the jobs of run ${run.id} attempt ${attempt}` });
        continue;
      }
      const items = Array.isArray(read.github["items"]) ? read.github["items"] : undefined;
      const page = isObject(read.github["page"]) ? read.github["page"] : undefined;
      if (items === undefined || page === undefined) return { kind: "problem", problem: `the jobs of run ${run.id} attempt ${attempt} are not a job list` };
      if (page["complete"] !== true) incomplete = true;
      jobsOf.set(`${run.id}:${attempt}`, items.flatMap((j) => { const job = parseJob(j); return job === undefined ? [] : [job]; }));
    }
  }
  if (needed.length > 0) return { kind: "reads", reads: needed.slice(0, BATCH), phase: "jobs" };

  const failures: ScanFailure[] = [];
  for (const { run, attempts } of plan) {
    const base = {
      runId: run.id,
      workflowPath: run.workflow.path,
      kind: kindOf(run, baseBranches),
      event: run.event,
      headSha: run.headSha,
      headBranch: run.headBranch,
      headRepository: run.headRepository,
      actor: run.actor,
      pullNumbers: run.pullNumbers,
      runUrl: run.url,
      latestAttempt: run.attempt,
    };
    if (run.conclusion === "startup_failure") {
      if (run.updatedMs !== undefined && inWindow(w, run.updatedMs)) {
        failures.push({ ...base, attempt: run.attempt, jobId: 0, jobName: "(startup failure)", conclusion: "startup_failure", startedAt: null, completedAt: run.updatedAt!, failedStep: null, jobUrl: null, laterPassed: false, repeated: false });
      }
      continue;
    }
    for (const attempt of attempts) {
      for (const job of jobsOf.get(`${run.id}:${attempt}`) ?? []) {
        const doneMs = job.completedAt === null ? undefined : instantMs(job.completedAt);
        if (job.conclusion === null || !FAILED.has(job.conclusion) || doneMs === undefined) continue;
        // A failed job belongs to the window it completed in. A job that failed while its run went on (another job still running) in an
        // earlier window is not listed there, since a run has no failing conclusion until it ends: the window the run ended in takes it,
        // unless the ledger holds it (a scan of the earlier window that ran after the run ended already read it).
        const whileRunning = doneMs < w.startMs && doneMs >= w.startMs - profile.scan.createdMarginHours * HOUR_MS && attempt === run.attempt && run.updatedMs !== undefined && inWindow(w, run.updatedMs);
        if (!inWindow(w, doneMs) && !whileRunning) continue;
        const same = (b: number): Job[] => (jobsOf.get(`${run.id}:${b}`) ?? []).filter((j) => j.name === job.name);
        const laterPassed = attempts.some((b) => b > attempt && same(b).some((j) => j.conclusion === "success"));
        // Consistent: every other attempt that ran this job failed it too (an attempt that passed it makes it flaky, not consistent).
        const others = attempts.filter((b) => b !== attempt && same(b).length > 0);
        const repeated = others.length > 0 && others.every((b) => same(b).every((j) => j.conclusion !== null && FAILED.has(j.conclusion)));
        failures.push({ ...base, attempt, jobId: job.id, jobName: job.name, conclusion: job.conclusion, startedAt: job.startedAt, completedAt: job.completedAt!, failedStep: job.failedStep, jobUrl: job.url, laterPassed, repeated });
      }
    }
  }
  failures.sort((a, b) => a.completedAt.localeCompare(b.completedAt) || a.runId - b.runId || a.attempt - b.attempt || a.jobId - b.jobId);
  const fresh = failures.filter((f) => !ledger.value.seen.has(`${f.runId}-${f.attempt}-${f.jobId}`));
  const kept = fresh.slice(0, profile.scan.maxJobs);
  const scan: Scan = {
    window: { key: w.key, start: w.start, end: w.end },
    listings: summaries,
    runsListed: runs.size,
    runsConsidered: considered.length,
    runsBeforeWindow,
    cutRuns,
    jobReads: reads,
    failures: kept,
    cutJobs: fresh.length - kept.length,
    seenSkipped: failures.length - fresh.length,
    complete: !incomplete && cutRuns === 0 && fresh.length === kept.length,
  };
  return { kind: "done", scan, ledger: ledger.value };
}

/** The newest read matching `test` (a repeated read, after a resume, supersedes the older). */
function latest(reads: readonly GithubRead[], test: (g: GithubRead) => boolean): GithubRead | undefined {
  for (let i = reads.length - 1; i >= 0; i -= 1) if (test(reads[i]!)) return reads[i];
  return undefined;
}

export { latest };
