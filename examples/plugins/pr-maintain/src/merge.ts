// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Merge (docs/design-pr-maintain.md §14): a pull request the maintainer approved on its current head, GitHub calls clean
 * and whose checks all passed, is squash-merged with a commit message an agent rewrote. Every condition is read again
 * here, at Merge time, whatever Describe saw. The state machine below reads the run's evidence and says what is next; it
 * has no state of its own, so the graph and its validator replay it alike.
 *
 * With `merge.via: "queue"` (§19.4) the same conditions are read, and the pull request is added to GitHub's merge queue instead:
 * the queue's history is judged (a removal at this head stops it, but for the first one when Triage judged its failure unrelated, §19.5) and its entries counted, the reviews are read once more as the last read before the write, and the
 * run ends `queued` without waiting. GitHub composes that commit, so no message is written.
 */
import type { EvidenceRecord } from "@graphloom/sdk";
import { agentRuns } from "./kit/evidence.js";
import { closingLines, coAuthorLines, composeCommit, parseCommitText, summarizeAssignment, COMMIT_MESSAGE_CONTRACT, type CommitText } from "./commitmsg.js";
import { ADD_LABELS, CODING_AGENT, DESCRIBE_STAGE, ENQUEUE_PULL_REQUEST, GET_COMMIT, GET_PULL, LIST_CHECK_SUITES, LIST_LABELS, LIST_PULL_COMMITS, LIST_PULL_FILES, LIST_PULL_REVIEWS, LIST_WORKFLOW_RUNS, MERGE_PULL_REQUEST, MERGE_STAGE, REVIEW_PASSED_LABEL, STAGE_AWAITING_AUTHOR, STAGE_LABELS, TRANSITION_STAGE_LABEL } from "./constants.js";
import { headApproved, maintainerApproves, type NextJob, type Stale } from "./contributor.js";
import { answers, jobResults, short, type JobResult, type PullSnapshot } from "./evidence.js";
import type { Profile } from "./profile.js";
import { checksFailed, entryText, fullText, queuedBy, queueEntryOf, queueMode, queueRead, queueReadJob, removalText, removedText, standing } from "./queue.js";
import { awaitsApproval, countedSuites, ignoredText, passes, type Suite } from "./suites.js";
import { baseWorkflow, commitOf, leftover, WORKFLOWS_DIRECTORY } from "./versions.js";

const never: Stale = () => false;
const lower = (s: string): string => s.toLowerCase();

/** The summarizer's agent job, as Merge asks for it; the graph builds the job. */
export interface SummarizeRequest {
  stageId: string;
  assignment: string;
  harness: string;
  harnessOptions?: { model?: string; effort?: string };
  timeoutMs?: number;
  summary: string;
}

export type MergeOutcome = "merged" | "merge-ready" | "merge-waiting" | "merge-dry-run" | "superseded" | "queued" | "queue-dry-run";

export type Merging =
  | { kind: "job"; job: NextJob }
  | { kind: "summarize"; request: SummarizeRequest }
  | { kind: "done"; outcome: MergeOutcome; reason: string; refs: string[] }
  | { kind: "failed"; reason: string; refs: string[] };

/** The latest result of `executorId` in `stageId` made after evidence `after`, unless it is a failure the operator's latest resume predates. */
function latest(evidence: readonly EvidenceRecord[], executorId: string, stageId: string, stale: Stale, after = -1): JobResult | undefined {
  const last = jobResults(evidence, executorId, stageId).filter((r) => r.index > after).at(-1);
  return last !== undefined && last.failure !== undefined && stale(last.record) ? undefined : last;
}

const clipped = (text: string, max = 300): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/**
 * `again`: the one removal at this head that Triage judged unrelated in this run (§19.5): only that one does not stop the queueing.
 * The reason of a run that left check suites out (suites.ts) says how many.
 */
export function merging(evidence: readonly EvidenceRecord[], p: PullSnapshot, profile: Pick<Profile, "owner" | "repo" | "maintain">, stale: Stale = never, granted = false, again?: { removal: string }): Merging {
  const left: LeftOut = { suites: 0 };
  const step = judging(evidence, p, profile, stale, granted, again, left);
  const said = [...(left.suites > 0 ? [ignoredText(left.suites)] : []), ...(left.runs !== undefined ? [left.runs] : [])];
  return said.length > 0 && (step.kind === "done" || step.kind === "failed") ? { ...step, reason: [step.reason, ...said].join("; ") } : step;
}

/** What did not count: how many empty suites of other apps, and, in words, the leftover waiting runs (§22.3). */
interface LeftOut {
  suites: number;
  runs?: string;
}

/** `left` is filled in with what did not count. */
function judging(evidence: readonly EvidenceRecord[], p: PullSnapshot, profile: Pick<Profile, "owner" | "repo" | "maintain">, stale: Stale, granted: boolean, again: { removal: string } | undefined, left: LeftOut): Merging {
  const { owner, repo } = profile;
  const config = profile.maintain.merge;
  const head12 = short(p.headSha);
  const maintainer = profile.maintain.loop?.author;
  const refs: string[] = [];
  const read = (executorId: string, input: Record<string, unknown>, summary: string): Merging => ({ kind: "job", job: { stageId: MERGE_STAGE, executorId, effect: "read", input: { owner, repo, ...input }, summary, onFailure: "return" } });
  const waiting = (reason: string): Merging => ({ kind: "done", outcome: "merge-waiting", reason, refs });
  if (config === undefined || maintainer === undefined) return waiting("the profile's pr-maintain section has no merge configuration");
  const viaQueue = queueMode(profile.maintain);
  // An attempt to queue whose outcome stayed unknown, and that the operator resumed, is judged again from the start: only reads after it count.
  // The pull request is read after a failed attempt only then, so a validator, which sees no resume, knows it by that read.
  const attempts = viaQueue ? jobResults(evidence, ENQUEUE_PULL_REQUEST.id, MERGE_STAGE) : [];
  const attempt = attempts.at(-1);
  const resumed = attempt !== undefined && attempt.failure !== undefined && (stale(attempt.record) || jobResults(evidence, GET_PULL.id, MERGE_STAGE).some((r) => r.index > attempt.index));
  const enqueue = resumed ? undefined : attempt;
  const since = (enqueue === undefined ? attempt : attempts.at(-2))?.index ?? -1;

  // (1) The pull request, read again now: open, not a draft, at the head Describe judged, and GitHub calls it clean.
  const pullRead = latest(evidence, GET_PULL.id, MERGE_STAGE, stale, since);
  if (pullRead === undefined) return read(GET_PULL.id, { number: p.number }, `read pull request #${p.number} again: is it still at ${head12}, open and clean?`);
  refs.push(pullRead.record.ref);
  const now = pullRead.failure === undefined ? (pullRead.github?.item as { state?: unknown; draft?: unknown; merged?: unknown; head?: { sha?: unknown }; mergeableState?: unknown; labels?: unknown } | undefined) : undefined;
  if (now === undefined) return waiting(`not merged: pull request #${p.number} could not be read again (${clipped(pullRead.failure ?? "no item")})`);
  if (now.merged === true) return { kind: "done", outcome: "superseded", refs, reason: `pull request #${p.number} is already merged: nothing to do` };
  if (now.state !== "open" || now.head?.sha !== p.headSha) {
    return { kind: "done", outcome: "superseded", refs, reason: `pull request #${p.number} is ${now.state !== "open" ? String(now.state ?? "not open") : `at ${short(String(now.head?.sha ?? ""))}`} now, not open at ${head12}: nothing was merged` };
  }
  if (now.draft === true) return waiting(`not merged: pull request #${p.number} is a draft`);
  const labels = Array.isArray(now.labels) ? now.labels.filter((l): l is string => typeof l === "string") : p.labels;
  const blocking = config.blockLabels.find((b) => labels.some((l) => lower(l) === lower(b)));
  if (blocking !== undefined) return waiting(`not merged: it carries ${blocking}, which stops a merge`);
  if (now.mergeableState !== "clean") return waiting(`not merged: GitHub's merge state is ${String(now.mergeableState ?? "unknown")}, not clean (a required check or review is missing, or the branch is behind)`);

  // (2) The maintainer's approval, given on this head.
  const reviewsRead = latest(evidence, LIST_PULL_REVIEWS.id, MERGE_STAGE, stale, since);
  const reviewsInput = { number: p.number, perPage: 100, maxPages: viaQueue ? 3 : 1 };
  if (reviewsRead === undefined) return read(LIST_PULL_REVIEWS.id, reviewsInput, `read the reviews of pull request #${p.number}: is its head approved by ${maintainer}?`);
  refs.push(reviewsRead.record.ref);
  const reviews = reviewsRead.failure === undefined && Array.isArray(reviewsRead.github?.items) ? (reviewsRead.github.items as unknown[]) : undefined;
  if (reviews === undefined) return waiting(`not merged: the reviews could not be read (${clipped(reviewsRead.failure ?? "no items")})`);
  if (viaQueue && (reviewsRead.github?.page as { complete?: unknown } | undefined)?.complete !== true) return waiting("not merged: the reviews were not all read, so no approval can be taken as in force");
  if (!headApproved(reviews, maintainer, p.author, p.headSha, config.selfApproval)) return waiting(`not merged: ${maintainer}${config.selfApproval === "committer" && p.author !== null && p.author.toLowerCase() === maintainer.toLowerCase() ? " (the author) and no other committer have" : " has"} not approved ${head12} (a later request for changes, or a push after the approval, withdraws it)`);

  // (3) Every check suite of the head that counts completed and none failed.
  const suitesRead = latest(evidence, LIST_CHECK_SUITES.id, MERGE_STAGE, stale, since);
  if (suitesRead === undefined) return read(LIST_CHECK_SUITES.id, { sha: p.headSha, perPage: 100 }, `read the check suites of ${head12}: have they all passed?`);
  refs.push(suitesRead.record.ref);
  const listed = suitesRead.failure === undefined && Array.isArray(suitesRead.github?.items) ? (suitesRead.github.items as Suite[]) : undefined;
  if (listed === undefined) return waiting(`not merged: the check suites could not be read (${clipped(suitesRead.failure ?? "no items")})`);
  const { counted, ignored } = countedSuites(listed);
  left.suites = ignored;
  let suites = counted;
  // The last thing in the way may be a run that waits for an approval nobody will give (§22.3): what it runs and the base's files tell.
  const waitingSuites = suites.filter(awaitsApproval);
  if (waitingSuites.length > 0 && suites.every((s) => passes(s) || awaitsApproval(s))) {
    const runsRead = latest(evidence, LIST_WORKFLOW_RUNS.id, MERGE_STAGE, stale, since);
    if (runsRead === undefined) return read(LIST_WORKFLOW_RUNS.id, { headSha: p.headSha, perPage: 100, maxPages: 10 }, `read the workflow runs of ${head12}: which workflows are the ${waitingSuites.length} suite(s) that await approval of?`);
    const baseRead = latest(evidence, GET_COMMIT.id, MERGE_STAGE, stale, since);
    if (baseRead === undefined) return read(GET_COMMIT.id, { branch: p.baseRef, directory: WORKFLOWS_DIRECTORY }, `read the workflow files of ${p.baseRef}: do those workflows still run for pull requests?`);
    refs.push(runsRead.record.ref, baseRead.record.ref);
    const runs = runsRead.failure === undefined && answers(runsRead, { owner, repo, headSha: p.headSha }) && Array.isArray(runsRead.github?.items) && (runsRead.github.page as { complete?: unknown } | undefined)?.complete === true ? (runsRead.github.items as Array<{ checkSuiteId?: unknown; event?: unknown; path?: unknown }>) : [];
    const files = baseRead.failure === undefined && answers(baseRead, { owner, repo, branch: p.baseRef, directory: WORKFLOWS_DIRECTORY }) ? commitOf(baseRead.github)?.files : undefined;
    const leftovers = waitingSuites.filter((s) => {
      const of = runs.filter((r) => typeof s.id === "number" && r.checkSuiteId === s.id);
      return of.length > 0 && of.every((r) => leftover(r, (path) => baseWorkflow(files, path)));
    });
    suites = suites.filter((s) => !leftovers.includes(s));
    if (leftovers.length > 0) left.runs = `${leftovers.length} waiting run(s) ignored, whose workflow ${p.baseRef} no longer runs for pull requests`;
  }
  if (suites.length === 0) return waiting(`not merged: ${head12} has no check suite${listed.length > 0 ? " that counts" : ""} yet`);
  const open = suites.filter((s) => s.status !== "completed");
  if (open.length > 0) return waiting(`not merged: ${open.length} check suite(s) of ${head12} have not completed`);
  const failed = suites.filter((s) => !passes(s));
  if (failed.length > 0) return waiting(`not merged: ${failed.length} check suite(s) of ${head12} did not pass (${[...new Set(failed.map((s) => String(s.conclusion ?? "none")))].join(", ")})`);

  // Merge-ready. Without the switch it ends here, said plainly.
  if (!config.enabled && !config.dryRun) return { kind: "done", outcome: "merge-ready", refs, reason: `pull request #${p.number} at ${head12} is ready to merge (approved by ${maintainer}, clean, every check passed); merging is not enabled (merge.enabled is false)` };

  // (4) The review-passed label, when the repository has it and the pull request lacks it: the stage label says the review is done.
  const labelsRead = latest(evidence, LIST_LABELS.id, DESCRIBE_STAGE, never);
  const repoLabels = labelsRead !== undefined && labelsRead.failure === undefined && Array.isArray(labelsRead.github?.items) ? (labelsRead.github.items as Array<{ name?: unknown }>).flatMap((l) => (typeof l.name === "string" ? [l.name] : [])) : [];
  const passedLabel = repoLabels.find((l) => lower(l) === lower(REVIEW_PASSED_LABEL));
  if (viaQueue) {
    const queue = config.queue ?? { maxQueued: 3 };
    // (Q1) What the queue did with this head, and how many entries this loop has in it.
    const history = queueRead(evidence, p.number, MERGE_STAGE, stale, since);
    const readQueue = (summary: string): Merging => ({ kind: "job", job: queueReadJob(profile, p, MERGE_STAGE, summary, p.baseRef) });
    if (history.kind === "none") return readQueue(`read the merge queue of ${p.baseRef} and what it did with pull request #${p.number}`);
    refs.push(...history.refs);
    if (history.kind === "failed") return waiting(`not queued: ${history.reason}`);
    const { item } = history;
    if (item.headSha !== p.headSha) return { kind: "done", outcome: "superseded", refs, reason: `pull request #${p.number} moved to ${short(item.headSha ?? "")} after it was judged merge-ready: nothing was queued` };
    if (item.baseRef !== p.baseRef) return waiting(`not queued: its base branch is ${item.baseRef ?? "unknown"} now, not ${p.baseRef}`);
    const s = standing(item);
    if (s.kind === "queued") return s.entry.atHead === true ? { kind: "done", outcome: "queued", refs, reason: `pull request #${p.number} at ${head12} is already in the merge queue (${entryText(s.entry)})` } : waiting(`not queued: it is in the merge queue already (${entryText(s.entry)}${s.entry.atHead === false ? "" : "; GitHub does not say for which head"})`);
    if (s.kind === "no-queue") return waiting(`not queued: merge.via is "queue" and ${p.baseRef} has no merge queue; it is not merged directly instead`);
    // Counted here again: a removal since Triage judged is a second one, whatever its reason.
    const second = s.kind === "removed" && again !== undefined && s.settled && s.times === 1 && s.last.id === again.removal;
    if (s.kind === "removed" && !second) return waiting(`not queued: ${again === undefined && checksFailed(s) && s.settled ? `${removalText(s)} after it was judged ready; judged next time` : removedText(s)}`);
    if (s.kind === "unknown") return waiting(`not queued: ${s.why}`);
    if (history.queue === undefined || !history.queue.complete) return waiting(`not queued: the entries of ${p.baseRef}'s merge queue were not all read, so they cannot be counted`);
    const mine = queuedBy(history.queue.entries, maintainer);
    if (mine.length >= queue.maxQueued) return waiting(`not queued: ${fullText(mine, queue.maxQueued)}`);
    if (!granted && enqueue === undefined && !config.dryRun) return { kind: "done", outcome: "merge-ready", refs, reason: `pull request #${p.number} at ${head12} is ready for the merge queue, and merging is not enabled here: the runner config sets no github.mergeTokenEnv, so graphloom.github/enqueue-pull-request may not write` };

    // (Q2) The review-passed label as for a direct merge; from gl:awaiting-author one guarded transition, so it never has both.
    const stages = labels.map(lower).filter((l) => (STAGE_LABELS as readonly string[]).includes(l));
    const awaiting = stages.includes(STAGE_AWAITING_AUTHOR);
    let labelled: JobResult | undefined;
    if (!config.dryRun && passedLabel !== undefined && !stages.includes(lower(REVIEW_PASSED_LABEL)) && !(awaiting && stages.length > 1)) {
      labelled = latest(evidence, awaiting ? TRANSITION_STAGE_LABEL.id : ADD_LABELS.id, MERGE_STAGE, stale, since);
      if (labelled === undefined) {
        const input = awaiting ? { from: STAGE_AWAITING_AUTHOR, to: REVIEW_PASSED_LABEL, expectedHead: p.headSha } : { labels: [passedLabel] };
        return { kind: "job", job: { stageId: MERGE_STAGE, executorId: awaiting ? TRANSITION_STAGE_LABEL.id : ADD_LABELS.id, effect: "write", input: { owner, repo, number: p.number, ...input, idempotencyKey: `merge-label-${head12}` }, summary: `label pull request #${p.number} ${passedLabel}: ${maintainer}'s review is done`, onFailure: "return" } };
      }
      refs.push(labelled.record.ref);
      // Written meanwhile, so the queue is read and counted again.
      if (history.index < labelled.index) return readQueue(`read the merge queue of ${p.baseRef} again right before adding pull request #${p.number}`);
    }

    // (Q3) The reviews once more, as the last read before the write; step (2) above judges them.
    if (reviewsRead.index < history.index) return read(LIST_PULL_REVIEWS.id, reviewsInput, `read the reviews of pull request #${p.number} again right before queueing it: is ${head12} still approved?`);
    if (config.dryRun) return { kind: "done", outcome: "queue-dry-run", refs, reason: `would queue pull request #${p.number}${second ? " again" : ""} at ${head12} in ${p.baseRef}'s merge queue (approved by ${maintainer}, clean, every check passed; ${mine.length} of ${queue.maxQueued} queued); merge.dryRun is on, nothing was written` };

    // (Q4) The write, bound to the head and to the history judged. The run does not wait for the queue.
    if (enqueue === undefined) {
      return { kind: "job", job: { stageId: MERGE_STAGE, executorId: ENQUEUE_PULL_REQUEST.id, effect: "write", input: { owner, repo, number: p.number, expectedHead: p.headSha, lastAddition: s.lastAddition, idempotencyKey: `enqueue-${head12}` }, summary: `add pull request #${p.number} at ${head12} to ${p.baseRef}'s merge queue` } };
    }
    refs.push(enqueue.record.ref);
    const g = enqueue.github as { outcome?: unknown; merged?: unknown; error?: unknown; permission?: unknown; base?: unknown; entry?: unknown } | undefined;
    const entry = queueEntryOf(g?.entry);
    if (g?.outcome === "reconciled" && g.merged === true) return { kind: "done", outcome: "merged", refs, reason: `found pull request #${p.number} merged: nothing was queued` };
    if (g?.outcome === "enqueued" || g?.outcome === "reconciled") {
      const foreign = g.outcome === "enqueued" && entry?.enqueuer != null && lower(entry.enqueuer) !== lower(maintainer) ? `. GitHub names ${entry.enqueuer} as its enqueuer, not loop.author ${maintainer}: merge.queue.maxQueued does not count it` : "";
      return { kind: "done", outcome: "queued", refs, reason: `${g.outcome === "enqueued" ? "added" : "found"} pull request #${p.number} at ${head12} ${g.outcome === "enqueued" ? "to" : "in"} ${p.baseRef}'s merge queue${entry !== null ? ` (${entryText(entry)})` : ", which has taken it out again"}; GitHub tests and merges it${foreign}` };
    }
    if (g?.outcome === "superseded") return { kind: "done", outcome: "superseded", refs, reason: `pull request #${p.number} moved, or was queued by someone else, after it was judged: nothing was queued` };
    if (g?.outcome === "stale-entry") return waiting(`not queued: it is in the merge queue already${entry !== null ? ` (${entryText(entry)})` : ""}`);
    if (g?.outcome === "no-queue") return waiting(`not queued: merge.via is "queue" and ${p.baseRef} has no merge queue; it is not merged directly instead`);
    if (g?.outcome === "refused") return waiting(`not queued: GitHub refused (${clipped(String(g.error ?? "no reason given"), 200)})${g.permission === true ? "; the token of github.mergeTokenEnv may lack the permission, which GitHub does not document for the merge queue" : ""}`);
    return { kind: "failed", refs, reason: `whether pull request #${p.number} was added to the merge queue is ${String(g?.outcome ?? "unknown")} (${clipped(enqueue.failure ?? "no detail")})` };
  }
  const labelling = config.dryRun || passedLabel === undefined || labels.some((l) => lower(l) === lower(REVIEW_PASSED_LABEL)) ? undefined : latest(evidence, ADD_LABELS.id, MERGE_STAGE, stale);
  if (!config.dryRun && passedLabel !== undefined && !labels.some((l) => lower(l) === lower(REVIEW_PASSED_LABEL)) && labelling === undefined) {
    return { kind: "job", job: { stageId: MERGE_STAGE, executorId: ADD_LABELS.id, effect: "write", input: { owner, repo, number: p.number, labels: [passedLabel], idempotencyKey: `merge-label-${head12}` }, summary: `label pull request #${p.number} ${passedLabel}: ${maintainer}'s review is done`, onFailure: "return" } };
  }
  if (labelling !== undefined) refs.push(labelling.record.ref);

  // (5) The message: the commits and files read, the summarizer asked (when configured), the answer checked.
  const commitsRead = latest(evidence, LIST_PULL_COMMITS.id, MERGE_STAGE, stale);
  if (commitsRead === undefined) return read(LIST_PULL_COMMITS.id, { number: p.number, perPage: 100, maxPages: 1 }, `read the commits of pull request #${p.number} for its squash message`);
  refs.push(commitsRead.record.ref);
  const commitItems = commitsRead.failure === undefined && Array.isArray(commitsRead.github?.items) ? (commitsRead.github.items as Array<{ message?: unknown; author?: unknown; authorName?: unknown }>) : [];
  const filesRead = latest(evidence, LIST_PULL_FILES.id, DESCRIBE_STAGE, never);
  const fileItems = filesRead !== undefined && filesRead.failure === undefined && Array.isArray(filesRead.github?.items) ? (filesRead.github.items as Array<{ path?: unknown }>) : [];
  const source = { title: p.title, body: p.body };
  let text: CommitText | undefined;
  let note = "no summarizer is configured: the pull request's own title is the subject";
  if (config.summarizer !== undefined) {
    const run = agentRuns(evidence, COMMIT_MESSAGE_CONTRACT).filter((r) => r.producer.stageId === MERGE_STAGE).at(-1);
    const result = jobResults(evidence, CODING_AGENT.id, MERGE_STAGE, true).filter((r) => !(r.failure !== undefined && stale(r.record))).at(-1);
    if (result === undefined) {
      const s = config.summarizer;
      const harnessOptions = s.model !== undefined || s.effort !== undefined ? { ...(s.model !== undefined ? { model: s.model } : {}), ...(s.effort !== undefined ? { effort: s.effort } : {}) } : undefined;
      return {
        kind: "summarize",
        request: {
          stageId: MERGE_STAGE,
          assignment: summarizeAssignment({
            project: `${owner}/${repo}`,
            number: p.number,
            title: p.title,
            body: p.body,
            ...(p.bodyCut !== undefined ? { bodyCut: p.bodyCut } : {}),
            commits: commitItems.flatMap((c) => (typeof c.message === "string" ? [c.message.split("\n")[0]!] : [])),
            files: fileItems.flatMap((f) => (typeof f.path === "string" ? [f.path] : [])),
          }),
          harness: s.harness,
          ...(harnessOptions !== undefined ? { harnessOptions } : {}),
          ...(s.timeoutMs !== undefined ? { timeoutMs: s.timeoutMs } : {}),
          summary: `have the summarizer write the squash message of pull request #${p.number}`,
        },
      };
    }
    refs.push(result.record.ref);
    const answer = result.failure !== undefined ? { problem: result.failure } : run === undefined || run.status !== "completed" ? { problem: `the summarizer did not finish (${run?.status ?? "no result"})` } : parseCommitText(run.output, source);
    if ("problem" in answer) note = `the summarizer's answer was not used (${clipped(answer.problem, 200)}): the pull request's own title is the subject`;
    else { text = answer; note = "the summarizer wrote the subject and body"; }
  }
  const trailers = [...closingLines(p.closes, owner, repo), ...coAuthorLines(commitItems.map((c) => ({ login: typeof c.author === "string" ? c.author : null, name: typeof c.authorName === "string" ? c.authorName : null })), p.author, maintainer)];
  const message = composeCommit(text, source, p.number, trailers);

  if (config.dryRun) return { kind: "done", outcome: "merge-dry-run", refs, reason: `would squash-merge pull request #${p.number} at ${head12} (approved by ${maintainer}, clean, every check passed) as "${message.title}"; ${note}; merge.dryRun is on, nothing was written` };

  // (6) The merge itself, bound to the head.
  const tried = jobResults(evidence, MERGE_PULL_REQUEST.id, MERGE_STAGE);
  const merges = tried.filter((r) => !(r.failure !== undefined && stale(r.record)));
  const last = merges.at(-1);
  if (last === undefined) {
    // An attempt before a resume whose outcome is unknown is not "ready to merge" because the grant is gone since.
    const unknown = tried.filter((r) => r.github === undefined || r.github.outcome === "ambiguous").at(-1);
    if (!granted && unknown !== undefined) return { kind: "failed", refs: [...refs, unknown.record.ref], reason: "the outcome of the merge tried before the resume is unknown, and the runner config no longer sets github.mergeTokenEnv, so it is not tried again" };
    if (!granted) return { kind: "done", outcome: "merge-ready", refs, reason: `pull request #${p.number} at ${head12} is ready to merge, and merging is not enabled here: the runner config sets no github.mergeTokenEnv, so graphloom.github/merge-pull-request may not write` };
    return { kind: "job", job: { stageId: MERGE_STAGE, executorId: MERGE_PULL_REQUEST.id, effect: "write", input: { owner, repo, number: p.number, expectedHead: p.headSha, commitTitle: clipped(message.title, 250), commitMessage: message.message, idempotencyKey: `merge-${head12}` }, summary: `squash-merge pull request #${p.number} at ${head12} as "${clipped(message.title, 120)}"` } };
  }
  refs.push(last.record.ref);
  const outcome = (last.github as { outcome?: unknown } | undefined)?.outcome;
  if (last.github === undefined) return { kind: "failed", refs, reason: `the merge's outcome is unknown (${clipped(last.failure ?? "no result")})` };
  if (outcome === "merged" || outcome === "reconciled") return { kind: "done", outcome: "merged", refs, reason: `${outcome === "merged" ? "squash-merged" : "found merged"} pull request #${p.number} at ${head12} as "${message.title}"; ${note}` };
  if (outcome === "superseded") return { kind: "done", outcome: "superseded", refs, reason: `pull request #${p.number} moved after it was judged merge-ready: nothing was merged` };
  if (outcome === "refused") return waiting(`not merged: GitHub refused the merge (${clipped(String((last.github as { error?: unknown }).error ?? last.failure ?? "no reason given"), 200)})`);
  return { kind: "failed", refs, reason: `the merge's outcome is ${String(outcome ?? "unknown")} (${clipped(last.failure ?? "no detail")})` };
}
