// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * A pull request the merge queue took out because its checks failed there (docs/design-pr-maintain.md §19.5), judged in Triage.
 * The first removal at a head whose every failed job is unrelated to the pull request goes on to Merge, which queues it once more.
 * Anything else goes back to the author: one comment naming the failed job, then the guarded move to `gl:awaiting-author`.
 *
 * Three things each stop a head from going round, and all are read from GitHub: the comment's marker, a second removal at the head,
 * and a removal that is not judged unrelated. The run keeps no flag of its own.
 *
 * A state machine over the run's evidence, as Triage's other one is, so the graph and its validators replay it alike. The reads, in
 * order: the pull request, its queue history, its comments, the workflow runs of the queue's commit (the removal's `beforeCommit`),
 * their jobs, the failed jobs' logs, and for a first removal the pull request's files and what the signature table asks of the base.
 * Before the first write the pull request, the history and the comments are read once more, so a run that waited writes on what is true now.
 */
import type { EvidenceRecord } from "@graphloom/sdk";
import {
  CREATE_ISSUE_COMMENT,
  DESCRIBE_STAGE,
  GET_JOB_LOG,
  GET_PULL,
  LIST_ISSUE_COMMENTS,
  LIST_JOBS,
  LIST_PULL_FILES,
  LIST_QUEUE_HISTORY,
  LIST_WORKFLOW_RUNS,
  REVIEW_PASSED_LABEL,
  STAGE_AWAITING_AUTHOR,
  STAGE_LABELS,
  TRANSITION_STAGE_LABEL,
  TRIAGE_STAGE,
} from "./constants.js";
import type { NextJob, Stale } from "./contributor.js";
import { jobResults, short, type JobResult, type PullSnapshot } from "./evidence.js";
import { producer } from "./kit/evidence.js";
import type { Profile } from "./profile.js";
import { checksFailed, entryText, queueMode, queueRead, queueReadJob, queueReadOf, removalText, removedText, standing, type Removed } from "./queue.js";
import { completeOf, failedJobsOf, itemsOf, judgeJobs, LOG_BYTES, logsOf, logText, MAX_TRIAGE_JOBS, MAX_TRIAGE_RUNS, pullFilesOf, resultsOf, runsOf, type FailedJobItem, type RunItem } from "./triage.js";
import { failedTestsOf } from "./triage-classify.js";

const never: Stale = () => false;
const lower = (s: string): string => s.toLowerCase();
const clipped = (text: string, max = 300): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);
/** Text GitHub or a log gave, in a comment: one code span, so nothing in it is markup or mentions a person. */
const code = (text: string, max = 200): string => `\`${clipped(text.replace(/[`\s]+/g, " ").trim(), max)}\``;

/** The marker of the one comment a returned head has: the head and the queue's commit that failed (`none`: GitHub named none). */
export const queueMarker = (head12: string, beforeCommit: string | null): string => `<!-- graphloom-merge-queue: ${head12} ${beforeCommit === null ? "none" : short(beforeCommit)} -->`;
const MARKER = /<!-- graphloom-merge-queue: ([0-9a-f]{12}) (?:[0-9a-f]{12}|none) -->/;
/** The stage label the comment was written over. While it is still there the label was never moved; once it is not, somebody moved it since. */
const FROM = /<!-- graphloom-merge-queue-from: (\S+) -->/;
const NO_STAGE = "none";
/** Runs of the queue's commit whose jobs are read: the failed ones, and those still going, which may hold a failed job already. */
const MAX_QUEUE_RUNS = 8;

export type RemovalOutcome = "queue-returned" | "queue-dry-run" | "queued" | "merge-waiting" | "superseded";

export type RemovalTriage =
  | { kind: "job"; job: NextJob }
  /** The first removal at this head, and no failed job is the pull request's: Merge queues it once more. `removal` is the event judged. */
  | { kind: "requeue"; removal: string; reason: string; refs: string[] }
  | { kind: "done"; outcome: RemovalOutcome; reason: string; refs: string[] }
  /** The runner config grants no write: the operator's to give (`needs: "authority"`). */
  | { kind: "not-enabled"; reason: string; refs: string[] }
  | { kind: "failed"; reason: string; refs: string[] };

/**
 * Whether Triage judges a removal in this run: the queue is on, and Describe read that the queue's checks failed on this head. With
 * merging switched off nothing is queued or returned, so nothing is judged. The definition's `triage -> merge` edge is for this path.
 */
export function removalToJudge(evidence: readonly EvidenceRecord[], p: PullSnapshot, profile: Pick<Profile, "maintain">): boolean {
  const merge = profile.maintain.merge;
  if (!queueMode(profile.maintain) || (merge?.enabled !== true && merge?.dryRun !== true)) return false;
  const read = queueRead(evidence, p.number, DESCRIBE_STAGE, never);
  if (read.kind !== "read" || read.item.headSha !== p.headSha) return false;
  const s = standing(read.item);
  return s.kind === "removed" && s.settled && checksFailed(s);
}

/** What failed in the queue, as the comment and the run's reason name it. */
interface Failure {
  jobs: { item: FailedJobItem; tests: string[] }[];
  /** Runs of the queue's commit with nothing more to say (one that failed to start, or whose jobs could not be read). */
  runs: RunItem[];
}

/**
 * The evidence that counts. After a write that failed and that the operator resumed, everything is read and judged again: the head may have
 * moved while the run was stopped, and a comment that went through is found by its marker. The pull request is read after a failed write
 * only then, so a validator, which sees no resume, knows it by that read.
 */
function sinceFailedWrite(evidence: readonly EvidenceRecord[], stale: Stale): readonly EvidenceRecord[] {
  const lastRecord = (operationId: string): number => evidence.reduce((at, r, i) => (producer(r)?.operationId === operationId ? i : at), -1);
  const reads = jobResults(evidence, GET_PULL.id, TRIAGE_STAGE);
  const failed = [CREATE_ISSUE_COMMENT.id, TRANSITION_STAGE_LABEL.id].flatMap((id) => jobResults(evidence, id, TRIAGE_STAGE)).filter((w) => w.failure !== undefined && (stale(w.record) || reads.some((r) => r.index > w.index)));
  return failed.length === 0 ? evidence : evidence.slice(Math.max(...failed.map((w) => lastRecord(w.operationId))) + 1);
}

/** `granted`: the runner config grants the comment and the label (`github.writeTokenEnv`); asked only once they are due. */
export function removalTriaging(all: readonly EvidenceRecord[], p: PullSnapshot, profile: Pick<Profile, "owner" | "repo" | "maintain">, resumed: Stale = never, granted = true): RemovalTriage {
  const evidence = sinceFailedWrite(all, resumed);
  // A comment that was made settles what it was made on: a read that failed before it is not tried again, or a resume could judge anew and queue a returned head.
  const commented = resultsOf(evidence, CREATE_ISSUE_COMMENT.id, resumed).at(-1);
  const stale: Stale = commented !== undefined && commented.failure === undefined ? never : resumed;
  const { owner, repo } = profile;
  const head12 = short(p.headSha);
  const what = `pull request #${p.number}`;
  const refs: string[] = [];
  const read = (executorId: string, input: Record<string, unknown>, summary: string): RemovalTriage => ({ kind: "job", job: { stageId: TRIAGE_STAGE, executorId, effect: "read", input: { owner, repo, ...input }, summary, onFailure: "return" } });
  const done = (outcome: RemovalOutcome, reason: string): RemovalTriage => ({ kind: "done", outcome, reason, refs });
  const waiting = (reason: string): RemovalTriage => done("merge-waiting", `${reason}; nothing was written`);
  const readPull = (summary: string): RemovalTriage => read(GET_PULL.id, { number: p.number }, summary);
  const readComments = (summary: string): RemovalTriage => read(LIST_ISSUE_COMMENTS.id, { number: p.number, perPage: 100, maxPages: 10 }, summary);

  /** The stage labels of an open pull request at this head that no block label holds; anything else ends the run. */
  const pullNow = (r: JobResult): { stages: string[] } | { end: RemovalTriage } => {
    refs.push(r.record.ref);
    const now = r.failure === undefined ? (r.github?.item as { state?: unknown; draft?: unknown; merged?: unknown; head?: { sha?: unknown }; labels?: unknown } | undefined) : undefined;
    if (now === undefined) return { end: waiting(`${what} could not be read again (${clipped(r.failure ?? "no item")})`) };
    if (now.state !== "open" || now.head?.sha !== p.headSha) return { end: done("superseded", `${what} is ${now.merged === true ? "merged" : now.state !== "open" ? String(now.state ?? "not open") : `at ${short(String(now.head?.sha ?? ""))}`} now, not open at ${head12}: nothing was written`) };
    if (now.draft === true) return { end: waiting(`${what} is a draft`) };
    const labels = (Array.isArray(now.labels) ? now.labels.filter((l): l is string => typeof l === "string") : p.labels).map(lower);
    const blocking = profile.maintain.merge?.blockLabels.find((b) => labels.includes(lower(b)));
    if (blocking !== undefined) return { end: waiting(`${what} carries ${blocking}, which leaves it to the maintainer`) };
    return { stages: labels.filter((l) => (STAGE_LABELS as readonly string[]).includes(l)) };
  };
  /** The removal the history shows now; anything but a settled `failed_checks` ends the run. */
  const removalNow = (r: JobResult): { removed: Removed } | { end: RemovalTriage } => {
    const h = queueReadOf(r, p.number);
    refs.push(...h.refs);
    if (h.kind === "failed") return { end: waiting(h.reason) };
    if (h.item.headSha !== p.headSha) return { end: done("superseded", `${what} moved to ${short(h.item.headSha ?? "")}: nothing was written`) };
    const s = standing(h.item);
    if (s.kind === "queued") return { end: done(s.entry.atHead === true ? "queued" : "merge-waiting", `${what} is in the merge queue again (${entryText(s.entry)}): nothing was written`) };
    if (s.kind !== "removed") return { end: waiting(s.kind === "no-queue" ? `${p.baseRef} has no merge queue any more` : `the merge queue's history of ${what} no longer shows a removal at ${head12}`) };
    if (!s.settled || !checksFailed(s)) return { end: waiting(`${what} was ${removedText(s)}`) };
    return { removed: s };
  };
  /** The marker comment of this head: absent, or with the stage label it was written over. */
  const markerIn = (r: JobResult): { marked: false } | { marked: true; from: string | undefined } | { end: RemovalTriage } => {
    refs.push(r.record.ref);
    const items = itemsOf(r);
    if (items === undefined || !completeOf(r)) return { end: waiting(`the comments of ${what} could not be read whole (${clipped(r.failure ?? "partial")}), so whether this head was returned to its author already is not known`) };
    const mine = items.map((c) => String(c.body ?? "")).find((body) => MARKER.exec(body)?.[1] === head12);
    return mine === undefined ? { marked: false } : { marked: true, from: FROM.exec(mine)?.[1] };
  };

  // (1) The pull request, what the queue did with it, and whether this head was returned before.
  const pulls = resultsOf(evidence, GET_PULL.id, stale);
  if (pulls[0] === undefined) return readPull(`read ${what} again: is it still open at ${head12}?`);
  const first = pullNow(pulls[0]);
  if ("end" in first) return first.end;
  const histories = resultsOf(evidence, LIST_QUEUE_HISTORY.id, stale);
  const readHistory = (summary: string): RemovalTriage => ({ kind: "job", job: queueReadJob(profile, p, TRIAGE_STAGE, summary) });
  if (histories[0] === undefined) return readHistory(`read again why the merge queue removed ${what}, and how often at ${head12}`);
  const was = removalNow(histories[0]);
  if ("end" in was) return was.end;
  const { removed } = was;
  const before = removed.last.beforeCommit;
  const commentReads = resultsOf(evidence, LIST_ISSUE_COMMENTS.id, stale);
  if (commentReads[0] === undefined) return readComments(`read the comments of ${what}: was ${head12} returned to its author already?`);
  const marker = markerIn(commentReads[0]);
  if ("end" in marker) return marker.end;

  // (2) What failed, and whether it is the pull request's.
  let why = "";
  let failure: Failure = { jobs: [], runs: [] };
  if (marker.marked) why = `this head was returned to its author already (the merge queue comment for ${head12})`;
  else {
    const judged = judging();
    if ("step" in judged) return judged.step;
    ({ why, failure } = judged);
  }
  // Every `return` below is a head that is not queued again.
  const failedIn = failureText(failure);
  const reason = `${what} was ${removalText(removed)}. ${failedIn !== "" ? `${failedIn}. ` : ""}Not queued again: ${why}`;

  // (3) The label: from no stage label or gl:review-passed only, and after an earlier comment only when nobody moved it since.
  const canMove = (stages: string[], m: { marked: false } | { marked: true; from: string | undefined }): boolean => {
    const from = stages.length === 0 ? NO_STAGE : stages.length === 1 ? stages[0]! : undefined;
    return (from === NO_STAGE || from === lower(REVIEW_PASSED_LABEL)) && (!m.marked || m.from === from);
  };
  if (marker.marked && !canMove(first.stages, marker)) return waiting(reason);
  if (profile.maintain.merge?.dryRun === true) {
    return done("queue-dry-run", `would return ${what} to its author${marker.marked ? "" : " with one comment"}${canMove(first.stages, marker) ? ` and move it to ${STAGE_AWAITING_AUTHOR}` : ""}: ${reason}; merge.dryRun is on, nothing was written`);
  }
  const notEnabled = (): RemovalTriage => ({ kind: "not-enabled", refs, reason: `${reason}. It is due back to its author, but the runner config grants no write (github.writeTokenEnv)` });
  // The grant first: a run that stops for it and is resumed later reads what is true then.
  if (!granted && pulls[1] === undefined) return notEnabled();
  if (pulls[1] === undefined) return readPull(`read ${what} right before returning it to its author: is it still open at ${head12}?`);
  const last = pullNow(pulls[1]);
  if ("end" in last) return last.end;
  if (histories[1] === undefined) return readHistory(`read the merge queue right before returning ${what}: is it still out of it?`);
  const still = removalNow(histories[1]);
  if ("end" in still) return still.end;
  if (still.removed.last.id !== removed.last.id || still.removed.times !== removed.times) return waiting(`the merge queue removed ${what} again while it was judged; judged again next time`);
  let now = marker;
  if (!marker.marked) {
    if (commentReads[1] === undefined) return readComments(`read the comments of ${what} right before commenting: did another run return it?`);
    const again = markerIn(commentReads[1]);
    if ("end" in again) return again.end;
    now = again;
  }

  // (4) The comment, then the label: a run that ends between them leaves the marker, and the next one writes the label only.
  if (!now.marked) {
    const comment = commented;
    if (comment === undefined) {
      if (!granted) return notEnabled();
      const from = last.stages.length === 0 ? NO_STAGE : last.stages.join(",");
      const body = returnedComment({ head12, before, from, removed, failure, why });
      return { kind: "job", job: { stageId: TRIAGE_STAGE, executorId: CREATE_ISSUE_COMMENT.id, effect: "write", input: { owner, repo, issueNumber: p.number, body, idempotencyKey: `queue-returned-${head12}` }, summary: `comment on ${what} that its checks failed in the merge queue at ${head12}`, onFailure: "return" } };
    }
    refs.push(comment.record.ref);
    if (comment.failure !== undefined) return { kind: "failed", refs, reason: `the comment that returns ${what} to its author could not be posted: ${clipped(comment.failure)}` };
  }
  const returned = `returned ${what} to its author. ${reason}`;
  if (last.stages.length === 1 && last.stages[0] === STAGE_AWAITING_AUTHOR) return done("queue-returned", returned);
  if (!canMove(last.stages, now)) return done("queue-returned", `${returned}. Its stage label (${last.stages.join(", ") || "none"}) is another stage's or was moved since, so it was left as it is`);
  const move = resultsOf(evidence, TRANSITION_STAGE_LABEL.id, stale).at(-1);
  if (move === undefined) {
    if (!granted) return notEnabled();
    const from = last.stages[0] ?? "";
    return { kind: "job", job: { stageId: TRIAGE_STAGE, executorId: TRANSITION_STAGE_LABEL.id, effect: "write", input: { owner, repo, number: p.number, from, to: STAGE_AWAITING_AUTHOR, expectedHead: p.headSha, idempotencyKey: `queue-returned-label-${head12}` }, summary: `move ${what} from ${from || "no stage label"} to ${STAGE_AWAITING_AUTHOR}`, onFailure: "return" } };
  }
  refs.push(move.record.ref);
  const outcome = typeof move.github?.outcome === "string" ? move.github.outcome : undefined;
  if (outcome === "stale") return done("superseded", `${what} moved past ${head12} while it was returned: the comment stands for the old head and its label was left alone`);
  if (outcome === "moved") return done("queue-returned", `${returned}. Somebody changed its stage label meanwhile: left as it is`);
  if (outcome === "updated" || outcome === "reconciled") return done("queue-returned", returned);
  return { kind: "failed", refs, reason: `the comment is on ${what}, but moving it to ${STAGE_AWAITING_AUTHOR} ended ${outcome ?? "unknown"}: ${clipped(move.failure ?? "no outcome")}` };

  /** The jobs that failed on the queue's commit, and why the head is not queued again; or the step that comes first (a read, the requeue, a wait). */
  function judging(): { step: RemovalTriage } | { why: string; failure: Failure } {
    const once = removed.times === 1;
    const found: Failure = { jobs: [], runs: [] };
    const step = (s: RemovalTriage): { step: RemovalTriage } => ({ step: s });
    // A second removal is never judged: the jobs are read to name them.
    const back = (ambiguous: string): { why: string; failure: Failure } => ({ failure: found, why: once ? ambiguous : `the queue has removed it ${removed.times} times at this head` });
    if (before === null) return back("GitHub does not name the commit the queue tested, so what failed is not known");
    const runsReads = resultsOf(evidence, LIST_WORKFLOW_RUNS.id, stale);
    if (runsReads[0] === undefined) return step(read(LIST_WORKFLOW_RUNS.id, { headSha: before, event: "merge_group", perPage: 100, maxPages: 2 }, `read the merge queue's workflow runs at ${short(before)}: which failed?`));
    refs.push(runsReads[0].record.ref);
    const items = itemsOf(runsReads[0]);
    if (items === undefined) return back(`the merge queue's workflow runs at ${short(before)} could not be read (${clipped(runsReads[0].failure ?? "no items")})`);
    const all = runsOf(items).sort((a, b) => a.id - b.id);
    if (all.length === 0) return back(`no workflow run of the merge queue was found at ${short(before)}`);
    const failed = all.filter((r) => r.conclusion === "failure" || r.conclusion === "timed_out");
    // The queue removes an entry when the first required check fails, and the rest of its run may still be going: its failed jobs count already.
    const going = all.filter((r) => r.status !== "completed");
    const unstarted = all.filter((r) => r.conclusion === "startup_failure");
    const looked = [...failed.slice(0, MAX_TRIAGE_RUNS), ...going].slice(0, MAX_QUEUE_RUNS);
    const jobsReads = resultsOf(evidence, LIST_JOBS.id, stale);
    let problem: string | undefined = unstarted.length > 0 ? `workflow ${unstarted[0]!.name} failed to start in the merge queue` : !completeOf(runsReads[0]) ? "the merge queue's workflow runs were not all read" : failed.length > MAX_TRIAGE_RUNS ? `${failed.length} workflow runs failed in the merge queue, more than are judged` : undefined;
    found.runs.push(...unstarted);
    const jobs: FailedJobItem[] = [];
    for (const [k, run] of looked.entries()) {
      const r = jobsReads[k];
      if (r === undefined) return step(read(LIST_JOBS.id, { runId: run.id, perPage: 100, maxPages: 3 }, `read the jobs of the merge queue's run ${run.id} (${run.name}): which failed?`));
      refs.push(r.record.ref);
      const list = itemsOf(r);
      if (list !== undefined) jobs.push(...failedJobsOf(list, run));
      if (list === undefined || !completeOf(r)) {
        problem ??= `the jobs of ${run.name} could not be read whole (${clipped(r.failure ?? "partial")})`;
        if (list === undefined) found.runs.push(run);
        // A failed read ends the list: a later one would read as its retry.
        if (r.failure !== undefined) break;
      }
    }
    const named = jobs.slice(0, MAX_TRIAGE_JOBS);
    const logs = logsOf(evidence, named.map((j) => j.id), stale);
    for (const [k, j] of named.entries()) {
      const r = logs[k];
      if (r === undefined) return step(read(GET_JOB_LOG.id, { jobId: j.id, maxBytes: LOG_BYTES }, `read the log tail of job "${j.name}" (${j.run.name}): why did it fail in the merge queue?`));
      refs.push(r.record.ref);
      found.jobs.push({ item: j, tests: failedTestsOf(logText(r)).slice(0, 3) });
    }
    if (jobs.length > named.length) problem ??= `${jobs.length} jobs failed in the merge queue, more than are judged`;
    if (!once || problem !== undefined) return back(problem ?? "");
    const settling = (what: string): { step: RemovalTriage } => step(waiting(`${what} while its run in the merge queue is still going; judged again next time`));
    if (going.some((r) => !looked.includes(r))) return settling(`${going.length} workflows have not finished, more than are read`);
    if (jobs.length === 0) return going.length > 0 ? settling("no job is known to have failed yet") : back("no failed job was found in the merge queue's runs");
    const unread = named.findIndex((j, k) => going.includes(j.run) && logText(logs[k]) === undefined);
    if (unread >= 0) return settling(`the log of ${named[unread]!.name} cannot be read`);

    const filesRead = resultsOf(evidence, LIST_PULL_FILES.id, stale).at(-1);
    if (filesRead === undefined) return step(read(LIST_PULL_FILES.id, { number: p.number, perPage: 100, maxPages: 10 }, `read the files ${what} changes: does it touch what failed?`));
    refs.push(filesRead.record.ref);
    const judged = judgeJobs({ evidence, p, stale, failedRuns: looked, failedJobs: named, logReads: logs, runsReads, jobsReads, pull: pullFilesOf(filesRead), refs });
    if ("read" in judged) return step(read(judged.read.executorId, judged.read.input, judged.read.summary));
    const { verdict, reason: because } = judged.classification;
    if (verdict === "related") return back(because);
    return step({ kind: "requeue", removal: removed.last.id, refs, reason: `${what} was ${removalText(removed)}, for a failure that looks unrelated to it (${because}): queued once more` });
  }
}

/** What failed, in one line for the run's reason. */
function failureText(f: Failure): string {
  const jobs = f.jobs.map(({ item, tests }) => `${item.run.name} / ${item.name}${tests.length > 0 ? ` (${tests.join(", ")})` : ""}`);
  const names = jobs.length > 0 ? jobs : f.runs.map((r) => r.name);
  return names.length === 0 ? "" : `Failed in the merge queue: ${names.slice(0, MAX_TRIAGE_JOBS).join("; ")}`;
}

function returnedComment(x: { head12: string; before: string | null; from: string; removed: Removed; failure: Failure; why: string }): string {
  const { failure, removed } = x;
  const link = (r: RunItem): string => (r.url !== null && /^https:\/\/[^\s()<>]+$/.test(r.url) ? `[merge queue run](${r.url})` : `merge queue run ${r.id}`);
  const lines = [
    ...failure.jobs.map(({ item, tests }) => `- ${code(`${item.run.name} / ${item.name}`)}${tests.length > 0 ? `, ${tests.length === 1 ? "test" : "tests"} ${tests.map((t) => code(t)).join(", ")}` : ""} (${link(item.run)})`),
    ...failure.runs.map((r) => `- ${code(r.name)} (${link(r)})`),
  ];
  return [
    queueMarker(x.head12, x.before),
    `<!-- graphloom-merge-queue-from: ${x.from} -->`,
    `GitHub's merge queue took this pull request out at ${x.head12} because its checks failed there${removed.times > 1 ? `; it has been removed ${removed.times} times at this commit` : ""}. The queue tests the change together with the current base branch and the pull requests ahead of it, so a check can fail there after passing here.`,
    "",
    ...(lines.length > 0 ? ["What failed:", "", ...lines] : [`What failed could not be told${x.before !== null ? ` (the queue tested commit ${short(x.before)})` : ""}.`]),
    "",
    `Why it is not queued again by itself: ${code(x.why, 500)}`,
    "",
    "Please look at the failure and push a fix. This commit is not queued again automatically; a new one is, once it is approved and its checks pass. If the failure is not yours, say so here: a maintainer can add it to the queue again by hand.",
  ].join("\n");
}
