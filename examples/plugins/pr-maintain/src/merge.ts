// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Merge (docs/design-pr-maintain.md §14): a pull request the maintainer approved on its current head, GitHub calls clean
 * and whose checks all passed, is squash-merged with a commit message an agent rewrote. Every condition is read again
 * here, at Merge time, whatever Describe saw. The state machine below reads the run's evidence and says what is next; it
 * has no state of its own, so the graph and its validator replay it alike.
 */
import type { EvidenceRecord } from "@graphloom/sdk";
import { agentRuns } from "./kit/evidence.js";
import { closingLines, coAuthorLines, composeCommit, parseCommitText, summarizeAssignment, COMMIT_MESSAGE_CONTRACT, type CommitText } from "./commitmsg.js";
import { ADD_LABELS, CODING_AGENT, DESCRIBE_STAGE, GET_PULL, LIST_CHECK_SUITES, LIST_LABELS, LIST_PULL_COMMITS, LIST_PULL_FILES, LIST_PULL_REVIEWS, MERGE_PULL_REQUEST, MERGE_STAGE, REVIEW_PASSED_LABEL } from "./constants.js";
import { headApproved, maintainerApproves, type NextJob, type Stale } from "./contributor.js";
import { jobResults, short, type JobResult, type PullSnapshot } from "./evidence.js";
import type { Profile } from "./profile.js";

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

export type MergeOutcome = "merged" | "merge-ready" | "merge-waiting" | "merge-dry-run" | "superseded";

export type Merging =
  | { kind: "job"; job: NextJob }
  | { kind: "summarize"; request: SummarizeRequest }
  | { kind: "done"; outcome: MergeOutcome; reason: string; refs: string[] }
  | { kind: "failed"; reason: string; refs: string[] };

function latest(evidence: readonly EvidenceRecord[], executorId: string, stageId: string, stale: Stale): JobResult | undefined {
  const last = jobResults(evidence, executorId, stageId).at(-1);
  return last !== undefined && last.failure !== undefined && stale(last.record) ? undefined : last;
}

const clipped = (text: string, max = 300): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/** A check suite is passing when it completed with a conclusion that blocks nothing. */
const PASSING = new Set(["success", "neutral", "skipped"]);

export function merging(evidence: readonly EvidenceRecord[], p: PullSnapshot, profile: Pick<Profile, "owner" | "repo" | "maintain">, stale: Stale = never, granted = false): Merging {
  const { owner, repo } = profile;
  const config = profile.maintain.merge;
  const head12 = short(p.headSha);
  const maintainer = profile.maintain.loop?.author;
  const refs: string[] = [];
  const read = (executorId: string, input: Record<string, unknown>, summary: string): Merging => ({ kind: "job", job: { stageId: MERGE_STAGE, executorId, effect: "read", input: { owner, repo, ...input }, summary, onFailure: "return" } });
  const waiting = (reason: string): Merging => ({ kind: "done", outcome: "merge-waiting", reason, refs });
  if (config === undefined || maintainer === undefined) return waiting("the profile's pr-maintain section has no merge configuration");

  // (1) The pull request, read again now: open, not a draft, at the head Describe judged, and GitHub calls it clean.
  const pullRead = latest(evidence, GET_PULL.id, MERGE_STAGE, stale);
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
  const reviewsRead = latest(evidence, LIST_PULL_REVIEWS.id, MERGE_STAGE, stale);
  if (reviewsRead === undefined) return read(LIST_PULL_REVIEWS.id, { number: p.number, perPage: 100, maxPages: 1 }, `read the reviews of pull request #${p.number}: is its head approved by ${maintainer}?`);
  refs.push(reviewsRead.record.ref);
  const reviews = reviewsRead.failure === undefined && Array.isArray(reviewsRead.github?.items) ? (reviewsRead.github.items as unknown[]) : undefined;
  if (reviews === undefined) return waiting(`not merged: the reviews could not be read (${clipped(reviewsRead.failure ?? "no items")})`);
  if (!headApproved(reviews, maintainer, p.author, p.headSha, config.selfApproval)) return waiting(`not merged: ${maintainer}${config.selfApproval === "committer" && p.author !== null && p.author.toLowerCase() === maintainer.toLowerCase() ? " (the author) and no other committer have" : " has"} not approved ${head12} (a later request for changes, or a push after the approval, withdraws it)`);

  // (3) Every check of the head completed and none failed.
  const suitesRead = latest(evidence, LIST_CHECK_SUITES.id, MERGE_STAGE, stale);
  if (suitesRead === undefined) return read(LIST_CHECK_SUITES.id, { sha: p.headSha, perPage: 100 }, `read the check suites of ${head12}: have they all passed?`);
  refs.push(suitesRead.record.ref);
  const suites = suitesRead.failure === undefined && Array.isArray(suitesRead.github?.items) ? (suitesRead.github.items as Array<{ status?: unknown; conclusion?: unknown; app?: unknown }>) : undefined;
  if (suites === undefined) return waiting(`not merged: the check suites could not be read (${clipped(suitesRead.failure ?? "no items")})`);
  if (suites.length === 0) return waiting(`not merged: ${head12} has no check suite yet`);
  const open = suites.filter((s) => s.status !== "completed");
  if (open.length > 0) return waiting(`not merged: ${open.length} check suite(s) of ${head12} have not completed`);
  const failed = suites.filter((s) => !PASSING.has(String(s.conclusion)));
  if (failed.length > 0) return waiting(`not merged: ${failed.length} check suite(s) of ${head12} did not pass (${[...new Set(failed.map((s) => String(s.conclusion ?? "none")))].join(", ")})`);

  // Merge-ready. Without the switch it ends here, said plainly.
  if (!config.enabled && !config.dryRun) return { kind: "done", outcome: "merge-ready", refs, reason: `pull request #${p.number} at ${head12} is ready to merge (approved by ${maintainer}, clean, every check passed); merging is not enabled (merge.enabled is false)` };

  // (4) The review-passed label, when the repository has it and the pull request lacks it: the stage label says the review is done.
  const labelsRead = latest(evidence, LIST_LABELS.id, DESCRIBE_STAGE, never);
  const repoLabels = labelsRead !== undefined && labelsRead.failure === undefined && Array.isArray(labelsRead.github?.items) ? (labelsRead.github.items as Array<{ name?: unknown }>).flatMap((l) => (typeof l.name === "string" ? [l.name] : [])) : [];
  const passedLabel = repoLabels.find((l) => lower(l) === lower(REVIEW_PASSED_LABEL));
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
  const merges = jobResults(evidence, MERGE_PULL_REQUEST.id, MERGE_STAGE).filter((r) => !(r.failure !== undefined && stale(r.record)));
  const last = merges.at(-1);
  if (last === undefined) {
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
