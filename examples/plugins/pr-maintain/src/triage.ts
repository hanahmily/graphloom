// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * CI triage (docs/design-pr-maintain.md §18): a pull request whose head's CI is red is judged before Route's red path.
 * A failure the pull request did not cause (its environment, or a test that fails on the base too) has its failed jobs rerun
 * once, per head and failure fingerprint; anything else, a second failure of the same fingerprint included, goes on to Route's
 * red path as before (`kind: "route"`). The judgment is `triage-classify.ts`'s signature table: no model.
 *
 * A state machine over the run's evidence, as Route is (no state of its own, so the graph and its validator replay it alike).
 * The reads, in order, each recorded: the pull request, the head's check suites and statuses, its workflow runs, the pull request's
 * comments (the rerun markers), the failed jobs of each failed run, each failed job's log (bounded, scrubbed by the executor), the
 * pull request's files, and, only when a failing test needs it, the base branch's recent failed run of the same workflow. Then the
 * writes: `rerun-failed-jobs` per failed run, bound to the head and attempt judged, and one marker comment.
 *
 * With `ci.triage.scope: "approved"` (§18.7) the reviews are read too, after the pull request: only an approved head's failure is
 * rerun, its approval read once more right before the first rerun; and an approved pull request never goes on to Route, which could
 * label it or comment on it, but ends the run with the reason.
 */
import type { EvidenceRecord } from "@graphloom/sdk";
import {
  CREATE_ISSUE_COMMENT,
  GET_JOB_LOG,
  GET_PULL,
  LIST_CHECK_SUITES,
  LIST_COMMIT_STATUSES,
  LIST_ISSUE_COMMENTS,
  LIST_JOBS,
  LIST_PULL_FILES,
  LIST_PULL_REVIEWS,
  LIST_WORKFLOW_RUNS,
  RERUN_FAILED_JOBS,
  STAGE_LABELS,
  TRIAGE_STAGE,
} from "./constants.js";
import { headApproved, type NextJob, type Stale } from "./contributor.js";
import { jobResults, short, type JobResult, type PullSnapshot, withoutRetried } from "./evidence.js";
import type { Profile } from "./profile.js";
import { ciState } from "./route.js";
import type { Suite } from "./suites.js";
import { classify, failedTestsOf, type BaseFailure, type ChangedFile, type Classification, type FailedJob, type JobStep, type PullFiles } from "./triage-classify.js";

const never: Stale = () => false;
const lower = (s: string): string => s.toLowerCase();
const clipped = (text: string, max = 300): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/** The marker of the one comment a rerun leaves: head and failure fingerprint. A later run finds it and reruns nothing again. */
export const rerunMarker = (head12: string, fingerprint: string): string => `<!-- graphloom-ci-rerun: ${head12} ${fingerprint} -->`;
const MARKER = /<!-- graphloom-ci-rerun: ([0-9a-f]{12}) ([0-9a-f]{12}) -->/;

/** Failed workflow runs of one head triaged at once, and failed jobs across them; more is not an unstable environment's shape. */
export const MAX_TRIAGE_RUNS = 4;
export const MAX_TRIAGE_JOBS = 6;
/** The log tail a classification reads per failed job (§18.1: at most 16 KB, never the whole log). */
export const LOG_BYTES = 16_384;
/** Pages of 100 reviews one read returns (`scope: "approved"`); a pull request with more has no approval that can be told. */
const REVIEW_PAGES = 3;
/** How far back the base branch's failed runs of the same workflow are looked for. */
const BASE_DAYS = 7;
const DAY_MS = 86_400_000;

export type TriageOutcome = "ci-rerun" | "ci-triage-dry-run" | "triage-waiting" | "superseded";

export type Triaging =
  | { kind: "job"; job: NextJob }
  /** Not a rerun: Route goes on (CI is not red, the failure is related, the same failure came back, the cap is reached...). */
  | { kind: "route"; reason: string; refs: string[] }
  | { kind: "done"; outcome: TriageOutcome; reason: string; refs: string[] }
  /** The runner config grants no write: the operator's to give (`needs: "authority"`). */
  | { kind: "not-enabled"; reason: string; refs: string[] }
  /** GitHub refused the rerun (the token needs Actions: write): the operator's to settle. */
  | { kind: "refused"; reason: string; refs: string[] }
  | { kind: "failed"; reason: string; refs: string[] };

/** One workflow run, as `list-workflow-runs` reads it. */
export interface RunItem {
  id: number;
  name: string;
  path: string | null;
  status: string | null;
  conclusion: string | null;
  attempt: number;
  updatedAt: number;
  url: string | null;
}

/** One failed job of a run, as `list-jobs` reads it. */
export interface FailedJobItem {
  run: RunItem;
  id: number;
  name: string;
  conclusion: string;
  steps: JobStep[];
}

const FAILED_RUN = new Set(["failure", "timed_out"]);

function latestOf(evidence: readonly EvidenceRecord[], executorId: string, stale: Stale): JobResult | undefined {
  return resultsOf(evidence, executorId, stale).at(-1);
}

/** The node's results of one executor, oldest first, without a failure that was tried again after a resume. Not for the logs. */
export function resultsOf(evidence: readonly EvidenceRecord[], executorId: string, stale: Stale): JobResult[] {
  return withoutRetried(jobResults(evidence, executorId, TRIAGE_STAGE), stale);
}

/**
 * Each job's log read, in the order the jobs are asked for; undefined for one not read yet. The node goes on from a log it could not
 * read, so a later log says nothing about a resume: a log is matched by the job it names, and a failed read, which names none, is of
 * the first jobs that have no log.
 */
export function logsOf(evidence: readonly EvidenceRecord[], jobIds: readonly number[], stale: Stale): (JobResult | undefined)[] {
  const reads = jobResults(evidence, GET_JOB_LOG.id, TRIAGE_STAGE).filter((r) => !(r.failure !== undefined && stale(r.record)));
  const failed = reads.filter((r) => typeof r.github?.jobId !== "number");
  return jobIds.map((id) => reads.filter((r) => r.github?.jobId === id).at(-1) ?? failed.shift());
}

/** The log read of the base branch's job, asked for after every one of `jobIds`: by its name, or the failed read past theirs. */
function baseLogOf(evidence: readonly EvidenceRecord[], jobIds: readonly number[], baseJob: number, stale: Stale): JobResult | undefined {
  const base = logsOf(evidence, [...jobIds, baseJob], stale).at(-1);
  // Of several failed reads the last is the base's: an earlier one was a job's, tried again after a resume.
  return base === undefined || base.github?.jobId === baseJob ? base : jobResults(evidence, GET_JOB_LOG.id, TRIAGE_STAGE).at(-1);
}

export const itemsOf = (r: JobResult | undefined): Record<string, unknown>[] | undefined =>
  r !== undefined && r.failure === undefined && Array.isArray(r.github?.items) ? (r.github.items as Record<string, unknown>[]) : undefined;
export const completeOf = (r: JobResult): boolean => (r.github?.page as { complete?: unknown } | undefined)?.complete === true;
export const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

export function runsOf(items: Record<string, unknown>[]): RunItem[] {
  return items.flatMap((r) =>
    typeof r.id === "number"
      ? [{ id: r.id, name: str(r.name) ?? "workflow", path: str(r.path), status: str(r.status), conclusion: str(r.conclusion), attempt: typeof r.runAttempt === "number" ? r.runAttempt : 1, updatedAt: Date.parse(str(r.updatedAt) ?? str(r.createdAt) ?? ""), url: str(r.url) }]
      : [],
  );
}

/** The text of a bounded log read: the whole log, or its head, the windows around errors and its tail. */
export function logText(r: JobResult | undefined): string | undefined {
  if (r === undefined || r.failure !== undefined || r.github === undefined || r.github.expired === true) return undefined;
  const g = r.github as { text?: unknown; head?: { text?: unknown } | null; tail?: { text?: unknown } | null; windows?: { text?: unknown }[] };
  if (typeof g.text === "string") return g.text;
  const parts = [g.head?.text, ...(Array.isArray(g.windows) ? g.windows.map((w) => w.text) : []), g.tail?.text].filter((t): t is string => typeof t === "string");
  return parts.length > 0 ? parts.join("\n") : undefined;
}

export const failedJobsOf = (items: Record<string, unknown>[], run: RunItem): FailedJobItem[] =>
  items.flatMap((j) => {
    if (typeof j.id !== "number" || (j.conclusion !== "failure" && j.conclusion !== "timed_out")) return [];
    const steps = Array.isArray(j.steps) ? (j.steps as Record<string, unknown>[]).map((s) => ({ name: str(s.name) ?? "", conclusion: str(s.conclusion) })) : [];
    return [{ run, id: j.id, name: str(j.name) ?? `job ${j.id}`, conclusion: String(j.conclusion), steps }];
  });

/** The pull request's files with their patches; undefined when they could not be read. */
export function pullFilesOf(r: JobResult): PullFiles | undefined {
  const items = itemsOf(r);
  if (items === undefined) return undefined;
  return { complete: completeOf(r), files: items.flatMap((f): ChangedFile[] => (typeof f.path === "string" ? [{ path: f.path, status: str(f.status), patch: str(f.patch), patchOmitted: f.patchOmitted === true }] : [])) };
}

const isoSeconds = (ms: number): string => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
const baseName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/**
 * The signature table's judgment of failed jobs whose logs were read (§18.1), or the next read it needs: a failing test asks for the
 * base branch's recent failure of the same workflow, once. `failedRuns` are the runs whose jobs were read, in the order of `jobsReads`;
 * the base's reads follow them there and in `runsReads`. Used for a red head and for the queue's run (§19.5).
 */
export function judgeJobs(x: {
  evidence: readonly EvidenceRecord[];
  p: PullSnapshot;
  stale: Stale;
  failedRuns: readonly RunItem[];
  failedJobs: readonly FailedJobItem[];
  logReads: readonly (JobResult | undefined)[];
  runsReads: readonly JobResult[];
  jobsReads: readonly JobResult[];
  pull: PullFiles | undefined;
  refs: string[];
}): { read: { executorId: string; input: Record<string, unknown>; summary: string } } | { classification: Classification; /** When the failed runs last changed (ms); -Infinity when none says. */ anchor: number } {
  const { evidence, p, stale, failedRuns, failedJobs, logReads, runsReads, jobsReads, pull, refs } = x;
  const read = (executorId: string, input: Record<string, unknown>, summary: string) => ({ read: { executorId, input, summary } });
  const anchor = Math.max(...failedRuns.map((r) => r.updatedAt).filter((n) => !Number.isNaN(n)), Number.NEGATIVE_INFINITY);
  const jobs: FailedJob[] = failedJobs.map((j, k) => ({ workflow: j.run.name, workflowPath: j.run.path, job: j.name, conclusion: j.conclusion, steps: j.steps, log: logText(logReads[k]) }));
  let classification: Classification = classify(jobs, pull);
  const needing = classification.jobs.findIndex((v) => v.needsBase === true);
  if (needing >= 0) {
    const target = failedJobs[needing]!;
    const workflow = target.run.path !== null ? baseName(target.run.path) : undefined;
    const baseRuns = runsReads[1];
    if (workflow !== undefined && Number.isFinite(anchor) && baseRuns === undefined) {
      return read(LIST_WORKFLOW_RUNS.id, { branch: p.baseRef, workflow, conclusion: "failure", createdFrom: isoSeconds(anchor - BASE_DAYS * DAY_MS), createdBefore: isoSeconds(anchor), perPage: 5, maxPages: 1 }, `read the failed runs of ${workflow} on ${p.baseRef} in the last ${BASE_DAYS} days: did the failing test fail there too?`);
    }
    let base: BaseFailure | "unavailable" = "unavailable";
    if (baseRuns !== undefined) {
      refs.push(baseRuns.record.ref);
      const items = itemsOf(baseRuns);
      const newest = items === undefined ? undefined : runsOf(items).sort((a, b) => b.id - a.id)[0];
      if (items !== undefined && completeOf(baseRuns)) {
        if (newest === undefined) base = { failedTests: [] };
        else {
          const baseJobs = jobsReads[failedRuns.length];
          if (baseJobs === undefined) return read(LIST_JOBS.id, { runId: newest.id, perPage: 100, maxPages: 1 }, `read the jobs of ${p.baseRef}'s failed run ${newest.id}: which job failed?`);
          refs.push(baseJobs.record.ref);
          const same = itemsOf(baseJobs)?.find((j) => typeof j.id === "number" && j.name === target.name && (j.conclusion === "failure" || j.conclusion === "timed_out"));
          if (same === undefined) base = itemsOf(baseJobs) === undefined ? "unavailable" : { failedTests: [] };
          else {
            const baseLog = baseLogOf(evidence, failedJobs.map((j) => j.id), same.id as number, stale);
            if (baseLog === undefined) return read(GET_JOB_LOG.id, { jobId: same.id as number, maxBytes: LOG_BYTES }, `read the log tail of ${p.baseRef}'s failed job "${target.name}": which test failed there?`);
            refs.push(baseLog.record.ref);
            const text = logText(baseLog);
            base = text === undefined ? "unavailable" : { failedTests: failedTestsOf(text) };
          }
        }
      }
    }
    classification = classify(jobs, pull, (j) => (j === jobs[needing] ? base : "unavailable"));
  }
  return { classification, anchor };
}

/**
 * The triage node's next step. `granted`: the runner config grants `rerun-failed-jobs` (`github.writeTokenEnv`); it is asked
 * only once the verdict is "unrelated" and the rerun is live, so a missing grant stops a run that would have rerun.
 */
export function triaging(evidence: readonly EvidenceRecord[], p: PullSnapshot, profile: Pick<Profile, "owner" | "repo" | "maintain">, stale: Stale = never, granted = true): Triaging {
  const { owner, repo } = profile;
  const config = profile.maintain.ci?.triage;
  const head12 = short(p.headSha);
  const refs: string[] = [];
  const read = (executorId: string, input: Record<string, unknown>, summary: string): Triaging => ({ kind: "job", job: { stageId: TRIAGE_STAGE, executorId, effect: "read", input: { owner, repo, ...input }, summary, onFailure: "return" } });
  // `scope: "approved"`: what the reviews say of the head; until they are read, unknown.
  let standing: "any" | "unknown" | "approved" | "unapproved" = config?.scope === "approved" ? "unknown" : "any";
  const waiting = (reason: string): Triaging => ({ kind: "done", outcome: "triage-waiting", refs, reason });
  // On to Route, but never with a pull request that is approved, or may be: Route's label and comment are for one under review.
  const route = (reason: string): Triaging =>
    standing === "approved" ? waiting(`${reason}. Its head is approved, so it is not routed: nothing was written`)
      : standing === "unknown" ? waiting(`${reason}. Whether its head is approved could not be told, so it is not routed: nothing was written`)
        : { kind: "route", reason, refs };
  const reviewReads = resultsOf(evidence, LIST_PULL_REVIEWS.id, stale);
  const readReviews = (summary: string): Triaging => read(LIST_PULL_REVIEWS.id, { number: p.number, perPage: 100, maxPages: REVIEW_PAGES }, summary);
  /** Whether the head is approved, as Merge counts it; or why the reviews cannot tell. */
  const approvedBy = (r: JobResult): boolean | { problem: string } => {
    refs.push(r.record.ref);
    const items = itemsOf(r);
    const maintainer = profile.maintain.loop?.author;
    if (items === undefined) return { problem: `the reviews could not be read (${clipped(r.failure ?? "no items")})` };
    if (!completeOf(r)) return { problem: `the reviews were not all read (more than ${REVIEW_PAGES * 100})` };
    return maintainer !== undefined && headApproved(items, maintainer, p.author, p.headSha, profile.maintain.merge?.selfApproval);
  };
  if (config === undefined || !config.enabled) return { kind: "route", reason: "ci.triage is not enabled", refs };

  // (1) The pull request, read again: open, at the head, no stage label (only a prepared pull request is triaged).
  const pullRead = latestOf(evidence, GET_PULL.id, stale);
  if (pullRead === undefined) return read(GET_PULL.id, { number: p.number }, `read pull request #${p.number} again: is it still open at ${head12}?`);
  refs.push(pullRead.record.ref);
  const now = pullRead.failure === undefined ? (pullRead.github?.item as { state?: unknown; draft?: unknown; head?: { sha?: unknown }; labels?: unknown } | undefined) : undefined;
  if (now === undefined) return route(`CI triage skipped: pull request #${p.number} could not be read again (${clipped(pullRead.failure ?? "no item")})`);
  if (now.state !== "open" || now.head?.sha !== p.headSha) return { kind: "done", outcome: "superseded", refs, reason: `pull request #${p.number} is ${now.state !== "open" ? String(now.state ?? "not open") : `at ${short(String(now.head?.sha ?? ""))}`} now, not open at ${head12}: nothing was rerun` };
  if (standing === "unknown") {
    const first = reviewReads[0];
    if (first === undefined) return readReviews(`read the reviews of pull request #${p.number}: is ${head12} approved (ci.triage.scope is "approved")?`);
    const approved = approvedBy(first);
    if (typeof approved === "object") return route(`CI triage skipped: ${approved.problem}`);
    standing = approved ? "approved" : "unapproved";
  }
  if (now.draft === true) return route(`CI triage skipped: pull request #${p.number} is a draft`);
  const labels = Array.isArray(now.labels) ? now.labels.filter((l): l is string => typeof l === "string") : p.labels;
  // An approved head's rerun touches no label, and it often carries gl:review-passed: its stage label does not stop triage.
  if (standing !== "approved" && labels.some((l) => (STAGE_LABELS as readonly string[]).includes(lower(l)))) return route("CI triage skipped: it carries a stage label, so another stage or the maintainer owns it");

  // (2) CI must be red (Route's own reading of the head's check suites and commit statuses).
  const suitesRead = latestOf(evidence, LIST_CHECK_SUITES.id, stale);
  if (suitesRead === undefined) return read(LIST_CHECK_SUITES.id, { sha: p.headSha, perPage: 100 }, `read the check suites of ${head12}: is CI red?`);
  refs.push(suitesRead.record.ref);
  const statusRead = latestOf(evidence, LIST_COMMIT_STATUSES.id, stale);
  if (statusRead === undefined) return read(LIST_COMMIT_STATUSES.id, { sha: p.headSha }, `read the commit statuses of ${head12}: is CI red?`);
  refs.push(statusRead.record.ref);
  const suites = suitesRead.failure === undefined && Array.isArray(suitesRead.github?.items) && completeOf(suitesRead) ? (suitesRead.github.items as Suite[]) : undefined;
  const statuses = statusRead.failure === undefined ? (statusRead.github as { state?: unknown; totalCount?: unknown; complete?: unknown } | undefined) : undefined;
  const ci = ciState(suites, statuses);
  if (ci.state !== "red") return route(`CI triage skipped: CI of ${head12} is ${ci.state}${ci.state === "pending" ? ` (${ci.why})` : ""}`);

  // (3) The head's workflow runs: the failed ones, and whether any still runs.
  const runsReads = resultsOf(evidence, LIST_WORKFLOW_RUNS.id, stale);
  const runsRead = runsReads[0];
  if (runsRead === undefined) return read(LIST_WORKFLOW_RUNS.id, { headSha: p.headSha, perPage: 100, maxPages: 2 }, `read the workflow runs of ${head12}: which failed?`);
  refs.push(runsRead.record.ref);
  const runItems = itemsOf(runsRead);
  if (runItems === undefined) return route(`CI triage skipped: the workflow runs could not be read (${clipped(runsRead.failure ?? "no items")}): the author sees the failure`);
  if (!completeOf(runsRead)) return route("CI triage skipped: the head's workflow runs were not all read, so a failure may be missed: the author sees it");
  const runs = runsOf(runItems);
  const running = runs.filter((r) => r.status !== "completed" && r.status !== "action_required" && r.conclusion !== "action_required");
  if (running.length > 0) return waiting(`CI of ${head12} is red, but ${running.length} workflow run(s) are still going (${running.slice(0, 3).map((r) => r.name).join(", ")}): triaged once they settle`);
  if (runs.some((r) => r.conclusion === "startup_failure")) return route("CI triage skipped: a workflow failed to start (startup_failure), which a rerun does not fix: the author sees it");
  const failedRuns = runs.filter((r) => r.conclusion !== null && FAILED_RUN.has(r.conclusion)).sort((a, b) => a.id - b.id);
  if (failedRuns.length === 0) return route("CI triage skipped: CI is red, but no workflow run of the head failed (a commit status or another kind of check): there is nothing to rerun");
  if (failedRuns.length > MAX_TRIAGE_RUNS) return route(`CI triage skipped: ${failedRuns.length} workflow runs failed (more than ${MAX_TRIAGE_RUNS}): not the shape of one unstable job, the author sees it`);

  // (4) The comments: earlier reruns of this pull request (the marker), which cap and repeat the rerun.
  const commentsRead = latestOf(evidence, LIST_ISSUE_COMMENTS.id, stale);
  if (commentsRead === undefined) return read(LIST_ISSUE_COMMENTS.id, { number: p.number, perPage: 100, maxPages: 10 }, `read the comments of pull request #${p.number}: did CI triage rerun this failure before?`);
  refs.push(commentsRead.record.ref);
  const comments = itemsOf(commentsRead);
  if (comments === undefined || !completeOf(commentsRead)) return route(`CI triage skipped: the comments could not be read whole (${clipped(commentsRead.failure ?? "partial")}), so earlier reruns are unknown`);
  const markers = comments.flatMap((c) => {
    const m = MARKER.exec(String(c.body ?? ""));
    return m === null ? [] : [{ head: m[1]!, fingerprint: m[2]!, at: Date.parse(str(c.createdAt) ?? "") }];
  });

  // (5) The failed jobs of each failed run, then each failed job's log tail.
  const jobsReads = resultsOf(evidence, LIST_JOBS.id, stale);
  const failedJobs: FailedJobItem[] = [];
  for (const [k, run] of failedRuns.entries()) {
    const r = jobsReads[k];
    if (r === undefined) return read(LIST_JOBS.id, { runId: run.id, perPage: 100, maxPages: 1 }, `read the jobs of workflow run ${run.id} (${run.name}): which failed?`);
    refs.push(r.record.ref);
    const items = itemsOf(r);
    if (items === undefined || !completeOf(r)) return route(`CI triage skipped: the jobs of ${run.name} (run ${run.id}) could not be read whole (${clipped(r.failure ?? "partial")}): the author sees the failure`);
    failedJobs.push(...failedJobsOf(items, run));
  }
  if (failedJobs.length === 0) return route("CI triage skipped: no failed job was found in the failed runs (cancelled or skipped jobs only)");
  if (failedJobs.length > MAX_TRIAGE_JOBS) return route(`CI triage skipped: ${failedJobs.length} jobs failed (more than ${MAX_TRIAGE_JOBS}): the author sees it`);
  const logReads = logsOf(evidence, failedJobs.map((j) => j.id), stale);
  for (const [k, j] of failedJobs.entries()) {
    const r = logReads[k];
    if (r === undefined) return read(GET_JOB_LOG.id, { jobId: j.id, maxBytes: LOG_BYTES }, `read the log tail of job "${j.name}" (${j.run.name}): why did it fail?`);
    refs.push(r.record.ref);
  }

  // (6) The pull request's files, with their patches (the added-URL and touched-file rows).
  const filesRead = latestOf(evidence, LIST_PULL_FILES.id, stale);
  if (filesRead === undefined) return read(LIST_PULL_FILES.id, { number: p.number, perPage: 100, maxPages: 10 }, `read the files pull request #${p.number} changes: does it touch what failed?`);
  refs.push(filesRead.record.ref);
  const pull = pullFilesOf(filesRead);

  // (7) The classification. A failing test asks for the base branch's recent failure of the same workflow, once.
  const judged = judgeJobs({ evidence, p, stale, failedRuns, failedJobs, logReads, runsReads, jobsReads, pull, refs });
  if ("read" in judged) return read(judged.read.executorId, judged.read.input, judged.read.summary);
  const { classification, anchor } = judged;
  const evidenceText = `${classification.reason} (fingerprint ${classification.fingerprint})`;

  // (8) The verdict and its limits.
  if (classification.verdict === "related") return route(`CI triage: the failure looks related to the pull request: ${evidenceText}`);
  const again = markers.find((m) => m.head === head12 && m.fingerprint === classification.fingerprint);
  if (again !== undefined) return route(`CI triage: this head's failure (fingerprint ${classification.fingerprint}) was rerun once and failed the same way: it is real, not rerun again (§18.2): ${classification.reason}`);
  if (standing === "unapproved") return waiting(`the failure of ${head12} looks unrelated to pull request #${p.number} (${evidenceText}), but its head is not approved and ci.triage.scope is "approved": not rerun, and its author is not asked to fix it; nothing was written`);
  // The cap counts this pull request's reruns in the 24 hours before its failure (the comments carry the times; the run has no clock).
  const lastDay = markers.filter((m) => !Number.isNaN(m.at) && Number.isFinite(anchor) && m.at > anchor - DAY_MS).length;
  if (lastDay >= config.maxRerunsPerDay) return route(`CI triage: the daily cap is reached (ci.triage.maxRerunsPerDay ${config.maxRerunsPerDay}: ${lastDay} rerun(s) of this pull request in the last 24 hours), so ${standing === "approved" ? "it is not rerun" : "the failure takes the red path"}: ${evidenceText}`);
  if (config.dryRun) return { kind: "done", outcome: "ci-triage-dry-run", refs, reason: `would rerun the failed jobs of ${failedRuns.map((r) => r.name).join(", ")} at ${head12}: the failure looks unrelated to pull request #${p.number} (${evidenceText}); ci.triage.dryRun is on, nothing was written` };

  // (9) The reruns, one per failed run, bound to the head and attempt judged, then the one marker comment.
  const reruns = resultsOf(evidence, RERUN_FAILED_JOBS.id, stale);
  const notEnabled = (): Triaging => ({ kind: "not-enabled", refs, reason: `the failure of ${head12} looks unrelated (${evidenceText}) and ci.triage would rerun it, but the runner config grants no write (github.writeTokenEnv), so graphloom.github/rerun-failed-jobs may not write` });
  if (standing === "approved") {
    // The grant first: a run that stops for it and is resumed later reads the approval then.
    if (reruns.length === 0 && !granted) return notEnabled();
    const second = reviewReads[1];
    if (second === undefined) return readReviews(`read the reviews of pull request #${p.number} again before the rerun: is ${head12} still approved?`);
    const still = approvedBy(second);
    if (still !== true) return waiting(`not rerun: ${typeof still === "object" ? still.problem : `the approval of ${head12} is gone`} right before the rerun (ci.triage.scope is "approved"), and nothing was written: ${evidenceText}`);
  }
  for (const [k, run] of failedRuns.entries()) {
    const r = reruns[k];
    if (r === undefined) {
      if (!granted) return notEnabled();
      return { kind: "job", job: { stageId: TRIAGE_STAGE, executorId: RERUN_FAILED_JOBS.id, effect: "write", input: { owner, repo, runId: run.id, expectedHead: p.headSha, expectedAttempt: run.attempt, idempotencyKey: `triage-${head12}-${classification.fingerprint}-${run.id}` }, summary: `rerun the failed jobs of ${run.name} (run ${run.id}, attempt ${run.attempt}) at ${head12}: the failure looks unrelated to the pull request`, onFailure: "return" } };
    }
    refs.push(r.record.ref);
    const outcome = typeof r.github?.outcome === "string" ? r.github.outcome : undefined;
    if (outcome === "superseded") return { kind: "done", outcome: "superseded", refs, reason: `workflow run ${run.id} is of another head now: nothing more was rerun` };
    if (outcome === "refused" || outcome === "rate-limited") return { kind: "refused", refs, reason: `GitHub refused rerunning the failed jobs of ${run.name} (${clipped(String(r.github?.error ?? r.failure ?? "no reason given"))}); the write token needs Actions: write` };
    if (outcome !== "rerun" && outcome !== "reconciled" && outcome !== "not-failed") return { kind: "failed", refs, reason: `the rerun of ${run.name} ended ${outcome ?? "unknown"}: ${clipped(r.failure ?? "no outcome")}` };
  }
  const comment = latestOf(evidence, CREATE_ISSUE_COMMENT.id, stale);
  if (comment === undefined) {
    const body = [
      rerunMarker(head12, classification.fingerprint),
      `GraphLoom's CI triage re-ran the failed jobs of ${failedRuns.map((r) => `\`${r.name}\``).join(", ")} at ${head12}: the failure looks unrelated to this pull request.`,
      "",
      `Why: ${classification.reason}`,
      "",
      `It re-runs a failure once. If it fails the same way again it is treated as real and ${standing === "approved" ? "is not re-run again" : "this pull request goes back to its author"}.`,
    ].join("\n");
    return { kind: "job", job: { stageId: TRIAGE_STAGE, executorId: CREATE_ISSUE_COMMENT.id, effect: "write", input: { owner, repo, issueNumber: p.number, body, idempotencyKey: `triage-comment-${head12}-${classification.fingerprint}` }, summary: `comment on pull request #${p.number} that its CI was re-run at ${head12}`, onFailure: "return" } };
  }
  refs.push(comment.record.ref);
  if (comment.failure !== undefined) return { kind: "failed", refs, reason: `the comment on pull request #${p.number} could not be posted after the rerun: ${clipped(comment.failure)}` };
  return { kind: "done", outcome: "ci-rerun", refs, reason: `re-ran the failed jobs of ${failedRuns.map((r) => r.name).join(", ")} at ${head12}: the failure looks unrelated to pull request #${p.number} (${evidenceText}); the next tick reads the new attempt` };
}
