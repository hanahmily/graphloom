// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Approve (docs/design-pr-maintain.md §13.7, §22): the workflow runs of a head that wait for a maintainer are approved only under the
 * trust policy, judged on every version of the workflow files a run may use. With `ci.freshRun` (§22.2) a run held only because it is
 * pinned to an older version is replaced: GitHub merges the base into the pull request's branch, the maintainer's approval that push
 * dismisses is restored when the pull request's own diff is exactly the same, and the new head's runs are judged in its place.
 *
 * A state machine over the run's evidence, with no state of its own, so the graph and its validator replay it alike. One executor is read
 * several times here; a question is answered by the first result of that executor that asked it and answered none before (`reader`).
 */
import type { EvidenceRecord } from "@graphloom/sdk";
import {
  APPROVE_PULL,
  APPROVE_RUNS_JOB_TIMEOUT_MS,
  APPROVE_RUNS_POLL_MS,
  APPROVE_RUNS_WAIT_MS,
  APPROVE_STAGE,
  APPROVE_WORKFLOW_RUN,
  COMPARE_COMMITS,
  GET_COMMIT,
  GET_PULL,
  LIST_BRANCH_VERSIONS,
  LIST_CHECK_SUITES,
  LIST_PULL_FILES,
  LIST_PULL_REVIEWS,
  LIST_REVIEW_DISMISSALS,
  LIST_WORKFLOW_RUNS,
  UPDATE_PULL_BRANCH,
} from "./constants.js";
import { changedFiles, isFork, MAX_UPDATE_ATTEMPTS, NOT_ENABLED, REVIEW_PAGES, type HoldReason, type NextJob, type Stale } from "./contributor.js";
import { answers, jobResults, short, withoutRetried, type JobResult, type PullSnapshot } from "./evidence.js";
import { pendingReviewLabel, type Profile } from "./profile.js";
import { heldText, queueMode, queueRead, queueReadJob } from "./queue.js";
import { dismissalsOf, MAX_REAPPROVE_ATTEMPTS, reviewsOf, type Review } from "./reapprove.js";
import { awaitsApproval, type Suite } from "./suites.js";
import { diffProblem } from "./trust.js";
import { baseWorkflow, candidates, commitOf, exactlySame, inForceAt, judgeVersion, leftover, MAX_VERSIONS, VERSION_MARGIN_MS, versionsOf, WORKFLOWS_DIRECTORY, type CommitRead } from "./versions.js";

export type Approving =
  | { kind: "job"; job: NextJob }
  /** `pull`: the pull request as a fresh run's branch update left it, when the hold is of that head. */
  | { kind: "hold"; hold: HoldReason; refs: string[]; reason: string; pull?: PullSnapshot }
  /** `fresh`: a fresh run's branch update gave the pull request a new head, which this is the outcome of. */
  | { kind: "done"; outcome: "approved" | "nothing-to-approve" | "no-runs" | "superseded"; reason: string; refs: string[]; fresh?: true }
  | { kind: "failed"; reason: string; refs: string[] };

/** Whether the runner config grants the two writes of a fresh run (`github.pushTokenEnv`, `github.approveTokenEnv`). A validator does not see it. */
export interface FreshGrants {
  update: boolean;
  approve: boolean;
}
const NO_GRANTS: FreshGrants = { update: false, approve: false };

/** A workflow run as `list-workflow-runs` reads it. */
interface WorkflowRun {
  id: number;
  name: string;
  event: string;
  path: string;
  headSha: string;
  waiting: boolean;
  createdAt: number | undefined;
  checkSuiteId: number | undefined;
  /** The commits its reusable workflows were taken from. */
  referenced: Array<{ repository: string; sha: string; ref: string | null }>;
}

/** Approve jobs per run whose outcome stayed unknown before the run stops for the operator (the executor re-reads the run first). */
export const MAX_APPROVE_ATTEMPTS = 2;
/** Reads of the pull request a fresh run makes for GitHub's test merge, which it computes in its own time. */
const MAX_TEST_MERGE_READS = 3;
/** Waits for the first run of a fresh run's new head, each of up to `APPROVE_RUNS_WAIT_MS`. */
const MAX_RUN_WAITS = 2;
/** A failure that says the approve executor may not write: the write grant or its credential missing, or not served. */
const APPROVE_NOT_ENABLED = /is not granted|credential binding|does not serve executor|no executor|allowWrites/i;

const never: Stale = () => false;
const lower = (s: string): string => s.toLowerCase();
const clipped = (text: string): string => (text.length <= 300 ? text : `${text.slice(0, 299)}…`);

const runOf = (r: Record<string, unknown>): WorkflowRun | undefined =>
  typeof r.id === "number"
    ? {
        id: r.id,
        name: typeof r.name === "string" ? r.name : "",
        event: typeof r.event === "string" ? r.event : "",
        path: typeof r.path === "string" ? r.path : "",
        headSha: typeof r.headSha === "string" ? r.headSha : "",
        waiting: r.conclusion === "action_required" || r.status === "action_required",
        createdAt: typeof r.createdAt === "string" && !Number.isNaN(Date.parse(r.createdAt)) ? Date.parse(r.createdAt) : undefined,
        checkSuiteId: typeof r.checkSuiteId === "number" ? r.checkSuiteId : undefined,
        referenced: (Array.isArray(r.referencedCommits) ? (r.referencedCommits as Array<Record<string, unknown>>) : []).flatMap((c) => (typeof c?.repository === "string" && typeof c.sha === "string" ? [{ repository: c.repository, sha: c.sha, ref: typeof c.ref === "string" ? c.ref : null }] : [])),
      }
    : undefined;
const named = (r: WorkflowRun): string => `workflow run ${r.id} (${r.name || "unnamed"}, ${r.path || "no path"})`;
const iso = (ms: number): string => new Date(ms).toISOString().replace(".000Z", "Z");

type Read = (executorId: string, about: Record<string, unknown>) => JobResult | undefined;

/** Approve's results in the order their jobs were asked for: each call returns the next of its executor that asked what `about` says. */
function reader(evidence: readonly EvidenceRecord[], { owner, repo }: Ctx, stale: Stale): Read {
  const results = new Map<string, JobResult[]>();
  return (executorId, about) => {
    const left = results.get(executorId) ?? withoutRetried(jobResults(evidence, executorId, APPROVE_STAGE), stale);
    results.set(executorId, left);
    const at = left.findIndex((r) => answers(r, { owner, repo, ...about }));
    return at < 0 ? undefined : left.splice(at, 1)[0];
  };
}

type Ctx = Pick<Profile, "owner" | "repo" | "maintain" | "fix">;

/** What the run knew of the pull request right before its branch update, which the update is judged against. */
interface Before {
  base: CommitRead;
  /** The pull request's own diff. */
  diff: unknown[];
  approval: Review;
}
/** Everything that can be checked before a fresh run's update holds: `why` names the older version that failed. */
interface Ready {
  kind: "ready";
  before: Before;
  why: string;
  refs: string[];
}

/**
 * Approve: read the head's workflow runs and the base's workflow files; with none of this head waiting for approval there is nothing to
 * approve, and a leftover one (§22.3) does not count. Otherwise every condition of the trust policy is checked, in order, and the first that fails holds
 * the pull request, named: (1) the profile's `ci.autoApprove`; (2) every waiting run's event is `pull_request`; (3) every waiting run's
 * workflow is in `ci.trustedWorkflows` and, in every version of the files it may use (§22.1), provably runs on GitHub-hosted runners;
 * (4) the diff (read whole) changes nothing under `.github/`, a protected path, a local action the workflows use or a file their scripts
 * name; (5) the pull request, read again, is still at the inspected head (else `superseded`), and each approval is bound to it
 * (`approve-workflow-run` with `expectedHead`). Then every waiting run is approved, one job each. Runs of another head are left alone.
 * Every job carries `onFailure: "return"`: a read that failed or an approval GitHub refused holds the pull request; an approval whose
 * outcome stayed unknown goes to recovery and is tried again once.
 */
export function approving(evidence: readonly EvidenceRecord[], p: PullSnapshot, profile: Ctx, stale: Stale = never, granted = false, afterUpdate = false, grants: FreshGrants = NO_GRANTS): Approving {
  const updates = jobResults(evidence, UPDATE_PULL_BRANCH.id, APPROVE_STAGE);
  const refreshed = updates[0];
  const before = judging(refreshed === undefined ? evidence : evidence.slice(0, refreshed.index), p, profile, stale, granted, afterUpdate, reader(refreshed === undefined ? evidence : evidence.slice(0, refreshed.index), profile, stale));
  if (refreshed !== undefined) {
    if (before.kind !== "ready") return { kind: "failed", refs: [refreshed.record.ref], reason: "the reads before the branch update for a fresh run no longer read back" };
    return refreshing(evidence, updates, p, profile, before, stale, granted);
  }
  if (before.kind !== "ready") return before;
  // The queue is read right before the write (§19.6), and the grants last, since a validator does not see them: with no update dispatched, one was missing.
  const queue = updateQueue(evidence, p, profile, stale);
  if (queue.kind === "job") return { kind: "job", job: queue.job };
  const held = (reason: string): Approving => holdOf(p, [...before.refs, ...queue.refs], "approval-version", 3, `${before.why}; no fresh run was made: ${reason}`);
  if (queue.kind === "no") return held(queue.reason);
  if (!grants.update || !grants.approve) return held("it takes the runner config's github.pushTokenEnv, to merge the base into the branch, and github.approveTokenEnv, to restore the approval that push dismisses, and both are not granted");
  return { kind: "job", job: updateJob(p, profile, before.why) };
}

const holdOf = (p: PullSnapshot, refs: string[], id: string, condition: number | undefined, reason: string): Extract<Approving, { kind: "hold" }> => ({
  kind: "hold",
  refs,
  reason: `${condition !== undefined ? `approval condition ${condition} fails: ` : ""}${reason}`,
  hold: { id, reason: `its workflow runs at ${short(p.headSha)} wait for a maintainer's approval, and GraphLoom does not approve them: ${reason}` },
});

const readJob = (profile: Ctx, executorId: string, input: Record<string, unknown>, summary: string, timeoutMs?: number): Extract<Approving, { kind: "job" }> => ({
  kind: "job",
  job: { stageId: APPROVE_STAGE, executorId, effect: "read", input: { owner: profile.owner, repo: profile.repo, ...input }, summary, onFailure: "return", ...(timeoutMs !== undefined ? { timeoutMs } : {}) },
});

/** The head's workflow runs; after an update the head is new and its runs appear a little later, so that read waits for the first (§13.7). */
function runsJob(profile: Ctx, head: string, wait: boolean): Extract<Approving, { kind: "job" }> {
  return wait
    ? readJob(profile, LIST_WORKFLOW_RUNS.id, { headSha: head, perPage: 100, maxPages: 10, waitMs: APPROVE_RUNS_WAIT_MS, pollMs: APPROVE_RUNS_POLL_MS }, `read the workflow runs of ${short(head)}, waiting up to ${APPROVE_RUNS_WAIT_MS / 1000} s for the first: are runs waiting for approval?`, APPROVE_RUNS_JOB_TIMEOUT_MS)
    : readJob(profile, LIST_WORKFLOW_RUNS.id, { headSha: head, perPage: 100, maxPages: 10 }, `read the workflow runs of ${short(head)}: are runs waiting for approval?`);
}

const itemsOf = (r: JobResult): unknown[] | undefined => (r.failure === undefined && Array.isArray(r.github?.items) ? (r.github.items as unknown[]) : undefined);
const wholeOf = (r: JobResult): boolean => (r.github?.page as { complete?: unknown } | undefined)?.complete === true;
/** Whether `compare-commits` of `<commit>...<later>` says that `later` holds `commit`. */
const holds = (r: JobResult): boolean => r.failure === undefined && (r.github?.status === "ahead" || r.github?.status === "identical");

/** Approve at one head, from its runs to their approval; `ready` when a fresh run is the way on and everything known before it holds. */
function judging(evidence: readonly EvidenceRecord[], p: PullSnapshot, profile: Ctx, stale: Stale, granted: boolean, afterUpdate: boolean, next: Read, again = false): Approving | Ready {
  const { owner, repo } = profile;
  const head12 = short(p.headSha);
  const read = (executorId: string, input: Record<string, unknown>, summary: string): Approving => readJob(profile, executorId, input, summary);
  const refs: string[] = [];
  const hold = (id: string, condition: number | undefined, reason: string): Approving => holdOf(p, refs, id, condition, reason);

  const runsRead = next(LIST_WORKFLOW_RUNS.id, { headSha: p.headSha });
  if (runsRead === undefined) return runsJob(profile, p.headSha, afterUpdate);
  refs.push(runsRead.record.ref);
  const runItems = itemsOf(runsRead) as Array<Record<string, unknown>> | undefined;
  if (runItems === undefined) return hold("approval-unread", undefined, `its workflow runs could not be read (${clipped(runsRead.failure ?? "no items")})`);
  const totalCount = runsRead.github!.totalCount;
  // GitHub caps a filtered run list (1,000 runs): the pages alone may end early, so the count must agree too.
  if (!wholeOf(runsRead) || (typeof totalCount === "number" && totalCount !== runItems.length)) {
    return hold("approval-unread", 5, "it has more workflow runs than one read returns, so not every run can be bound to its head");
  }
  const runs = runItems.flatMap((r) => runOf(r) ?? []);
  // No run of the new head within the wait: nothing was started or is waiting yet; the run ends as the update did, and the next tick decides.
  if (afterUpdate && !runs.some((r) => r.headSha === p.headSha)) return { kind: "done", outcome: "no-runs", refs, reason: `no workflow run of ${head12} appeared within ${APPROVE_RUNS_WAIT_MS / 1000} s of the update: nothing was approved; a later tick decides` };
  const waiting = runs.filter((r) => r.waiting && r.headSha === p.headSha).sort((a, b) => a.id - b.id);
  const elsewhere = runs.filter((r) => r.waiting && r.headSha !== p.headSha).length;
  const othersLeft = elsewhere > 0 ? `; ${elsewhere} waiting run(s) of another head left alone` : "";
  if (waiting.length === 0) return { kind: "done", outcome: "nothing-to-approve", refs, reason: `no workflow run of ${head12} awaits approval${othersLeft}` };

  // The base's workflow files as they are now: what a leftover is judged by, and the version every waiting run is checked against whatever it uses.
  const baseRead = next(GET_COMMIT.id, { branch: p.baseRef, directory: WORKFLOWS_DIRECTORY });
  if (baseRead === undefined) return read(GET_COMMIT.id, { branch: p.baseRef, directory: WORKFLOWS_DIRECTORY }, `read the workflow files of ${p.baseRef}: do the waiting runs' workflows still run for pull requests, and on GitHub-hosted runners only?`);
  refs.push(baseRead.record.ref);
  const base = baseRead.failure === undefined ? commitOf(baseRead.github) : undefined;
  // A leftover has said nothing yet: a run whose suite has check runs, of an earlier attempt, counts as any other.
  const obsolete = waiting.filter((r) => leftover(r, (path) => baseWorkflow(base?.files, path)));
  let leftovers: WorkflowRun[] = [];
  if (obsolete.length > 0) {
    const suitesRead = next(LIST_CHECK_SUITES.id, { sha: p.headSha });
    if (suitesRead === undefined) return read(LIST_CHECK_SUITES.id, { sha: p.headSha, perPage: 100 }, `read the check suites of ${head12}: has any of the ${obsolete.length} waiting run(s) whose workflow ${p.baseRef} no longer runs for pull requests said anything before?`);
    refs.push(suitesRead.record.ref);
    const silent = ((itemsOf(suitesRead) ?? []) as Suite[]).filter(awaitsApproval).map((c) => c.id);
    leftovers = obsolete.filter((r) => r.checkSuiteId !== undefined && silent.includes(r.checkSuiteId));
  }
  const pending = waiting.filter((r) => !leftovers.includes(r));
  const leftAlone = `${leftovers.length > 0 ? `; ${leftovers.length} waiting run(s) ignored, whose workflow ${p.baseRef} no longer runs for pull requests (${[...new Set(leftovers.map((r) => r.path))].join(", ")})` : ""}${othersLeft}`;
  if (pending.length === 0) return { kind: "done", outcome: "nothing-to-approve", refs, reason: `no workflow run of ${head12} awaits an approval it needs${leftAlone}` };

  // (1) The operator's statement that the repository's CI is safe to run on untrusted code.
  const ci = profile.maintain.ci;
  if (ci?.autoApprove !== true) return hold("approval", 1, `${pending.length} run(s) wait, and the profile does not enable approving (ci.autoApprove is off)`);
  // (2) Only pull_request runs: any other event runs with the base repository's secrets.
  const event = pending.find((r) => r.event !== "pull_request");
  if (event !== undefined) return hold("approval-event", 2, `${named(event)} was triggered by ${event.event || "an unknown event"}, and only pull_request runs are approved`);
  // (3) Trusted workflows, provably on GitHub-hosted runners, as the base branch has them now and in every version a run may use.
  const untrusted = pending.find((r) => !ci.trustedWorkflows.includes(r.path));
  if (untrusted !== undefined) return hold("approval-workflow", 3, `${named(untrusted)} is not one of the profile's ci.trustedWorkflows`);
  if (base?.files === undefined) return hold("approval-unread", 3, `the workflow files of ${p.baseRef} could not be read (${clipped(baseRead.failure ?? "not all of them")})`);
  const pathsOf = (of: readonly WorkflowRun[]): string[] => [...new Set(of.map((r) => r.path))].sort();
  const current = judgeVersion(pathsOf(pending), base.files, `on ${p.baseRef}`);
  if (!current.ok) return hold(current.unread ? "approval-unread" : "approval-runner", 3, current.reason);

  // The version each run uses (§22.1): the test merge it names, else every one the base had since it was created.
  const own = `${owner}/${repo}`.toLowerCase();
  const exact = new Map<string, WorkflowRun[]>();
  const dated: WorkflowRun[] = [];
  for (const run of pending) {
    const shas = [...new Set(run.referenced.filter((c) => lower(c.repository) === own && c.ref === `refs/pull/${p.number}/merge`).map((c) => c.sha))];
    if (shas.length > 1) return hold("approval-version", 3, `${named(run)} names ${shas.length} merge commits, so which workflow files it runs is not certain`);
    if (shas.length === 1) exact.set(shas[0]!, [...(exact.get(shas[0]!) ?? []), run]);
    else dated.push(run);
  }
  if (exact.size > MAX_VERSIONS) return hold("approval-version", 3, `its waiting runs name ${exact.size} merge commits, more than the ${MAX_VERSIONS} that are checked`);
  const scripts = [...current.scripts];
  const localActions = [...current.localActions];
  /** Why a version other than the base's current one fails; the first. */
  let older: string | undefined;
  const judge = (paths: string[], files: NonNullable<CommitRead["files"]>, where: string): Approving | undefined => {
    const judged = judgeVersion(paths, files, where);
    if (judged.ok) { scripts.push(...judged.scripts); localActions.push(...judged.localActions); }
    else if (judged.unread) return hold("approval-unread", 3, judged.reason);
    else older ??= judged.reason;
    return undefined;
  };
  for (const [sha, of] of exact) {
    const which = of.map(named).join(", ");
    const commitRead = next(GET_COMMIT.id, { commit: sha, directory: WORKFLOWS_DIRECTORY });
    if (commitRead === undefined) return read(GET_COMMIT.id, { commit: sha, directory: WORKFLOWS_DIRECTORY }, `read the workflow files of ${short(sha)}, the merge commit ${which} uses`);
    refs.push(commitRead.record.ref);
    const commit = commitRead.failure === undefined ? commitOf(commitRead.github) : undefined;
    if (commit?.sha !== sha || commit.files === undefined) return hold("approval-unread", 3, `the workflow files of ${short(sha)}, the merge commit ${which} uses, could not be read (${clipped(commitRead.failure ?? (commit === undefined ? "no such commit" : "not all of them"))})`);
    if (commit.parentCount !== 2 || commit.parents[1] !== p.headSha) return hold("approval-version", 3, `${short(sha)}, the merge commit ${which} names, is not the merge of ${head12} into ${p.baseRef} (its parents: ${commit.parents.map(short).join(", ") || "none"})`);
    if (commit.parents[0] !== base.sha) {
      const inBase = next(COMPARE_COMMITS.id, { base: commit.parents[0], head: p.baseRef });
      if (inBase === undefined) return read(COMPARE_COMMITS.id, { base: commit.parents[0]!, head: p.baseRef, perPage: 1, maxPages: 1 }, `is ${short(commit.parents[0]!)}, which ${short(sha)} merges ${head12} into, a commit of ${p.baseRef}?`);
      refs.push(inBase.record.ref);
      if (!holds(inBase)) return hold("approval-version", 3, `${short(sha)}, the merge commit ${which} names, merges ${head12} into ${short(commit.parents[0]!)}, which is not shown to be a commit of ${p.baseRef} (${clipped(inBase.failure ?? String(inBase.github?.status ?? "no status"))})`);
    }
    const stop = judge(pathsOf(of), commit.files, `at ${short(sha)}, the merge commit ${which} uses`);
    if (stop !== undefined) return stop;
  }
  let diffRead: JobResult | undefined;
  // With a fresh run in view the diff is compared exactly later, file modes included.
  const diffOf = { base: p.baseRef, head: p.headSha, ...(ci.freshRun === true ? { modes: true } : {}) };
  const headDiff = (): Approving => read(COMPARE_COMMITS.id, { ...diffOf, perPage: 100, maxPages: 4 }, `compare ${head12} with ${p.baseRef}: what does it change, and since which commit?`);
  if (dated.length > 0) {
    const undated = dated.find((r) => r.createdAt === undefined);
    if (undated !== undefined) return hold("approval-version", 3, `${named(undated)} has no creation time and names no merge commit, so the workflow files it runs are not known`);
    const oldest = Math.min(...dated.map((r) => r.createdAt!));
    const since = iso(oldest - VERSION_MARGIN_MS);
    const landed = next(LIST_BRANCH_VERSIONS.id, { branch: p.baseRef, since, path: ".github" });
    if (landed === undefined) return read(LIST_BRANCH_VERSIONS.id, { branch: p.baseRef, since, path: ".github", maxPages: 2 }, `read which versions of .github/ ${p.baseRef} has had since the oldest waiting run was created (${iso(oldest)})`);
    refs.push(landed.record.ref);
    const versions = landed.failure === undefined ? versionsOf(landed.github) : ({ ok: false, reason: landed.failure } as const);
    if (!versions.ok) return hold("approval-unread", 3, `which versions of .github/ ${p.baseRef} has had since ${iso(oldest)} could not be read (${clipped(versions.reason)}), so the workflow files ${named(dated[0]!)} runs are not known`);
    const { items } = versions;
    // A head that holds a commit of the base makes a merge with that commit or an older one the head's own files, so no older version is used.
    diffRead = next(COMPARE_COMMITS.id, diffOf);
    if (diffRead === undefined) return headDiff();
    refs.push(diffRead.record.ref);
    const mergeBase = diffRead.failure === undefined && typeof diffRead.github?.mergeBase === "string" ? diffRead.github.mergeBase : undefined;
    if (mergeBase === undefined) return hold("approval-unread", 3, `which commit of ${p.baseRef} ${head12} starts from could not be read (${clipped(diffRead.failure ?? "no merge base")})`);
    const at = items.findIndex((v) => v.commit === mergeBase);
    if (at < 0) {
      // Not itself a version: it must be older than the ones judged, or the head brought base commits that landed later in some other form.
      const first = items[inForceAt(items, oldest)]!.commit;
      const holdsIt = next(COMPARE_COMMITS.id, { base: mergeBase, head: first });
      if (holdsIt === undefined) return read(COMPARE_COMMITS.id, { base: mergeBase, head: first, perPage: 1, maxPages: 1 }, `did ${p.baseRef} hold ${short(mergeBase)}, which ${head12} starts from, when the oldest waiting run was created (at ${short(first)})?`);
      refs.push(holdsIt.record.ref);
      if (!holds(holdsIt)) return hold("approval-version", 3, `${head12} holds commits of ${p.baseRef} that are not shown to have landed when ${named(dated[0]!)} was created, so the workflow files it runs are not certain`);
    }
    const used = candidates(items, dated.map((r) => ({ path: r.path, created: r.createdAt! })), items.find((v) => v.commit === base.sha)?.github, at < 0 ? undefined : at);
    if (used.length > MAX_VERSIONS) return hold("approval-version", 3, `${p.baseRef} has had ${used.length} other versions of .github/ since ${named(dated[0]!)} was created, more than the ${MAX_VERSIONS} that are checked`);
    for (const c of used) {
      const where = `at ${short(c.commit)}, ${p.baseRef}${c.landedAt !== undefined ? ` from ${iso(c.landedAt)}` : ""}, which a waiting run may use`;
      const commitRead = next(GET_COMMIT.id, { commit: c.commit, directory: WORKFLOWS_DIRECTORY });
      if (commitRead === undefined) return read(GET_COMMIT.id, { commit: c.commit, directory: WORKFLOWS_DIRECTORY }, `read the workflow files ${where}`);
      refs.push(commitRead.record.ref);
      const commit = commitRead.failure === undefined ? commitOf(commitRead.github) : undefined;
      if (commit?.sha !== c.commit || commit.files === undefined) return hold("approval-unread", 3, `the workflow files ${where}, could not be read (${clipped(commitRead.failure ?? (commit === undefined ? "no such commit" : "not all of them"))})`);
      const stop = judge(c.paths, commit.files, where);
      if (stop !== undefined) return stop;
    }
  }

  // (4) The diff, read whole: nothing the trusted workflows run, in any version, or any workflow, changes.
  const filesRead = next(LIST_PULL_FILES.id, { number: p.number });
  if (filesRead === undefined) return read(LIST_PULL_FILES.id, { number: p.number, perPage: 100, maxPages: 10 }, `read every file pull request #${p.number} changes: does it touch .github/ or a protected path?`);
  refs.push(filesRead.record.ref);
  const files = changedFiles(filesRead);
  if (files === undefined) return hold("approval-unread", 4, `its changed files could not be read (${clipped(filesRead.failure ?? "no items")})`);
  if (!wholeOf(filesRead)) return hold("approval-diff", 4, "it changes more files than one read returns, so its diff cannot be checked whole");
  const protectedPaths = ci.protectedPaths ?? profile.fix.protectedPaths;
  const changed = diffProblem(files.paths, protectedPaths, current.scripts, current.localActions);
  if (changed !== undefined) return hold("approval-diff", 4, changed);
  const changedOlder = diffProblem(files.paths, protectedPaths, scripts, localActions);
  if (older === undefined && changedOlder !== undefined) older = `${changedOlder}, in an older version of the workflow files a waiting run may use`;
  if (older !== undefined) return again || afterUpdate ? hold("approval-version", 3, older) : fresh(evidence, p, profile, stale, next, refs, { base, older, diffRead, diffOf, headDiff });

  // (5) Bound to the inspected head: the pull request, read again now, and each run, read again by its approval.
  const pullRead = next(GET_PULL.id, { number: p.number });
  if (pullRead === undefined) return read(GET_PULL.id, { number: p.number }, `read pull request #${p.number} again: is it still at ${head12}?`);
  refs.push(pullRead.record.ref);
  const now = pullRead.failure === undefined ? (pullRead.github?.item as { state?: unknown; head?: { sha?: unknown } } | undefined) : undefined;
  if (now === undefined) return hold("approval-unread", 5, `pull request #${p.number} could not be read again (${clipped(pullRead.failure ?? "no item")})`);
  if (now.state !== "open" || now.head?.sha !== p.headSha) return { kind: "done", outcome: "superseded", refs, reason: `${movedText(p, now)}: nothing was approved` };

  // Every condition holds: approve each waiting run, bound to the head.
  const attempts = jobResults(evidence, APPROVE_WORKFLOW_RUN.id, APPROVE_STAGE);
  const approvals = attempts.filter((r) => !(r.failure !== undefined && stale(r.record)));
  refs.push(...approvals.map((r) => r.record.ref));
  // A failure with no outcome ends Approve, so one that something follows was tried again after a resume (#585).
  const orphan = approvals.slice(-1).find((r) => r.failure !== undefined && r.github === undefined);
  if (orphan !== undefined) {
    return APPROVE_NOT_ENABLED.test(orphan.failure!)
      ? hold("approval-not-enabled", undefined, `approving workflow runs is not enabled for GraphLoom here (${clipped(orphan.failure!)})`)
      : hold("approval-refused", undefined, `approving failed: ${clipped(orphan.failure!)}`);
  }
  const done: string[] = [];
  for (const run of pending) {
    const mine = approvals.filter((r) => (r.github?.target as { runId?: unknown } | undefined)?.runId === run.id);
    const last = mine.at(-1);
    const approve: Approving = { kind: "job", job: { stageId: APPROVE_STAGE, executorId: APPROVE_WORKFLOW_RUN.id, effect: "write", input: { owner, repo, runId: run.id, expectedHead: p.headSha, idempotencyKey: `approve-${run.id}` }, summary: `approve ${named(run)} of ${head12}`, onFailure: "return" } };
    if (last === undefined) {
      // An attempt before a resume whose outcome is unknown is not "nothing was approved" because the grant is gone since.
      if (!granted && attempts.some((r) => r.failure !== undefined && (r.github?.target as { runId?: unknown } | undefined)?.runId === run.id && r.github?.outcome === "ambiguous")) return { kind: "failed", refs, reason: `whether ${named(run)} was approved is unknown, and the runner config no longer grants GitHub writes, so it is not tried again` };
      if (!granted) return hold("approval-not-enabled", undefined, "approving workflow runs is not enabled for GraphLoom here (the runner config grants no GitHub writes)");
      return approve;
    }
    const outcome = typeof last.github?.outcome === "string" ? last.github.outcome : undefined;
    if (last.failure === undefined && (outcome === "approved" || outcome === "reconciled")) {
      done.push(`${run.id}${outcome === "reconciled" ? " (approved already)" : ""}`);
      continue;
    }
    if (last.failure === undefined && outcome === "superseded") {
      return { kind: "done", outcome: "superseded", refs, reason: `${named(run)} is no longer of ${head12}: nothing more was approved${done.length > 0 ? ` (approved before: ${done.join(", ")})` : ""}` };
    }
    if (outcome === "ambiguous") {
      if (mine.length < MAX_APPROVE_ATTEMPTS) return approve;
      return { kind: "failed", refs, reason: `the approval of ${named(run)} stayed unknown ${mine.length} times: ${clipped(last.failure ?? "")}` };
    }
    return hold("approval-refused", undefined, `GitHub refused approving ${named(run)}: ${clipped(String(last.github?.error ?? last.failure ?? outcome ?? "refused"))}${done.length > 0 ? ` (approved before: ${done.join(", ")})` : ""}`);
  }
  return { kind: "done", outcome: "approved", refs, reason: `approved the ${pending.length} waiting workflow run(s) of ${head12} (${done.join(", ")}) under the trust policy: ci.autoApprove, pull_request only, trusted workflows on GitHub-hosted runners in every version they may use, no protected change, bound to the head${leftAlone}` };
}

const movedText = (p: PullSnapshot, now: { state?: unknown; head?: { sha?: unknown } }): string => `pull request #${p.number} is ${now.state !== "open" ? String(now.state ?? "not open") : `at ${short(String(now.head?.sha ?? ""))}`} now, not open at ${short(p.headSha)}`;

// ---------------------------------------------------------------------------
// A fresh run (§22.2)

/**
 * An older version of the workflow files fails and the base's current one passes: whether the branch may be brought up to date to get a
 * run that uses the current one. Everything that can be known before the merge is checked here, and the first that fails holds the pull
 * request, as without `ci.freshRun`.
 */
function fresh(evidence: readonly EvidenceRecord[], p: PullSnapshot, profile: Ctx, stale: Stale, next: Read, refs: string[], at: { base: CommitRead; older: string; diffRead: JobResult | undefined; diffOf: Record<string, unknown>; headDiff: () => Approving }): Approving | Ready {
  const m = profile.maintain;
  const head12 = short(p.headSha);
  const maintainer = m.loop?.author;
  const held = (reason: string): Approving => holdOf(p, refs, "approval-version", 3, `${at.older}; no fresh run was made: ${reason}`);
  const read = (executorId: string, input: Record<string, unknown>, summary: string): Approving => readJob(profile, executorId, input, summary);
  if (m.ci?.freshRun !== true) return holdOf(p, refs, "approval-version", 3, at.older);
  if (m.merge?.reapproveBaseMerge !== true || maintainer === undefined) return held("merging the base into the branch would dismiss the maintainer's approval, and merge.reapproveBaseMerge, which restores it, is off");
  if (isFork(p) && !p.maintainerCanModify) return held("its author does not allow edits from maintainers, so GraphLoom cannot update the branch");
  const pending = pendingReviewLabel(m, p.labels);
  if (pending !== undefined) return held(`a review is pending (${pending}), which a new head would supersede`);

  // GitHub's test merge says whether the base merges, and its diff is the one the pull request would have after.
  let testMerge: string | undefined;
  for (let n = 0; testMerge === undefined; n += 1) {
    if (n === MAX_TEST_MERGE_READS) return held("GitHub has not said whether the base merges into it");
    const r = next(GET_PULL.id, { number: p.number });
    if (r === undefined) return read(GET_PULL.id, { number: p.number }, `read pull request #${p.number} again${n > 0 ? ` (${n + 1})` : ""}: is it still at ${head12}, and does ${p.baseRef} merge into it?`);
    refs.push(r.record.ref);
    const now = r.failure === undefined ? (r.github?.item as { state?: unknown; draft?: unknown; head?: { sha?: unknown }; mergeable?: unknown; mergeCommitSha?: unknown } | undefined) : undefined;
    if (now === undefined) return held(`the pull request could not be read again (${clipped(r.failure ?? "no item")})`);
    if (now.state !== "open" || now.head?.sha !== p.headSha) return { kind: "done", outcome: "superseded", refs, reason: `${movedText(p, now)}: nothing was approved` };
    if (now.draft === true) return held("it is a draft");
    if (now.mergeable === false) return held(`${p.baseRef} conflicts with it`);
    if (now.mergeable === true && typeof now.mergeCommitSha === "string") testMerge = now.mergeCommitSha;
  }

  // The approval the push dismisses must be one that may be restored: the maintainer's own, on this very head, with nobody against it.
  const reviewsRead = next(LIST_PULL_REVIEWS.id, { number: p.number });
  if (reviewsRead === undefined) return read(LIST_PULL_REVIEWS.id, { number: p.number, perPage: 100, maxPages: REVIEW_PAGES }, `read the reviews of pull request #${p.number}: did ${maintainer} approve ${head12} itself?`);
  refs.push(reviewsRead.record.ref);
  const reviews = itemsOf(reviewsRead);
  if (reviews === undefined || !wholeOf(reviewsRead)) return held(`its reviews could not all be read (${clipped(reviewsRead.failure ?? "more than one read returns")})`);
  const decisions = latestDecisions(reviewsOf(reviews));
  const against = [...decisions.values()].find((r) => r.state === "changes_requested");
  if (against !== undefined) return held(`${against.user} requests changes`);
  const approval = decisions.get(lower(maintainer));
  if (approval?.state !== "approved" || approval.commit !== p.headSha) return held(`only ${maintainer}'s own approval of this very head is restored after the merge, and ${approval?.state !== "approved" ? "there is none" : `theirs is of ${short(approval.commit ?? "")}`}`);

  // The pull request's own diff, now and as GitHub's test merge has it.
  const diffRead = at.diffRead ?? next(COMPARE_COMMITS.id, at.diffOf);
  if (diffRead === undefined) return at.headDiff();
  if (at.diffRead === undefined) refs.push(diffRead.record.ref);
  const diff = itemsOf(diffRead);
  if (diff === undefined || !wholeOf(diffRead)) return held(`its diff could not be read whole (${clipped(diffRead.failure ?? "too many files")})`);
  const mergeRead = next(GET_COMMIT.id, { commit: testMerge });
  if (mergeRead === undefined) return read(GET_COMMIT.id, { commit: testMerge }, `read ${short(testMerge)}, GitHub's test merge of ${head12} into ${p.baseRef}`);
  refs.push(mergeRead.record.ref);
  const merge = mergeRead.failure === undefined ? commitOf(mergeRead.github) : undefined;
  if (merge?.sha !== testMerge || merge.parentCount !== 2 || merge.parents[1] !== p.headSha) return held(`GitHub's test merge ${short(testMerge)} could not be read as the merge of ${head12} (${clipped(mergeRead.failure ?? "other parents")})`);
  const mergedRead = next(COMPARE_COMMITS.id, { base: merge.parents[0], head: testMerge, modes: true });
  if (mergedRead === undefined) return read(COMPARE_COMMITS.id, { base: merge.parents[0]!, head: testMerge, modes: true, perPage: 100, maxPages: 4 }, `compare ${short(testMerge)} with ${short(merge.parents[0]!)}: would pull request #${p.number} change the same after the merge?`);
  refs.push(mergedRead.record.ref);
  const merged = itemsOf(mergedRead);
  if (merged === undefined || !wholeOf(mergedRead)) return held(`its diff after the merge could not be read whole (${clipped(mergedRead.failure ?? "too many files")})`);
  const same = exactlySame(diff, merged);
  if (!same.same) return held(`its own diff would not be exactly the same after the merge (${same.reason})`);
  return { kind: "ready", before: { base: at.base, diff, approval }, why: at.older, refs };
}

/** Each reviewer's latest decision, by lower-cased login: an approval, a request for changes or a dismissal; a comment is none. */
function latestDecisions(reviews: readonly Review[]): Map<string, Review> {
  const out = new Map<string, Review>();
  for (const r of reviews) if (r.state === "approved" || r.state === "changes_requested" || r.state === "dismissed") out.set(lower(r.user), r);
  return out;
}

const updateJob = (p: PullSnapshot, profile: Ctx, why: string): NextJob => ({
  stageId: APPROVE_STAGE,
  executorId: UPDATE_PULL_BRANCH.id,
  effect: "write",
  // Always a merge, whatever update.method says: a rebase replaces the commits that were approved.
  input: { owner: profile.owner, repo: profile.repo, number: p.number, expectedHead: p.headSha, method: "merge", idempotencyKey: `fresh-${short(p.headSha)}` },
  summary: `have GitHub merge ${p.baseRef} into pull request #${p.number}'s branch for a fresh run: ${clipped(why)}`,
  onFailure: "return",
});

/** The merge queue, read right before each attempt at the update (§19.6): GitHub would merge the queued head without it. */
function updateQueue(evidence: readonly EvidenceRecord[], p: PullSnapshot, profile: Ctx, stale: Stale, after?: number): { kind: "job"; job: NextJob } | { kind: "no"; reason: string; refs: string[] } | { kind: "free"; refs: string[] } {
  if (!queueMode(profile.maintain)) return { kind: "free", refs: [] };
  const queue = queueRead(evidence, p.number, APPROVE_STAGE, stale, after);
  if (queue.kind === "none") return { kind: "job", job: queueReadJob(profile, p, APPROVE_STAGE, `read whether pull request #${p.number} is in the merge queue right before updating its branch`) };
  if (queue.kind === "failed") return { kind: "no", reason: queue.reason, refs: queue.refs };
  return queue.item.queueEntry !== null ? { kind: "no", reason: heldText(p, queue.item.queueEntry), refs: queue.refs } : { kind: "free", refs: queue.refs };
}

/**
 * After the branch update of a fresh run was sent: what it did, then, only when the new head is that merge and nothing else and the pull
 * request's own diff is exactly the same, the maintainer's approval restored and the new head's runs judged as usual. Anything else holds
 * the new head, with neither its approval restored nor its CI approved.
 */
function refreshing(evidence: readonly EvidenceRecord[], updates: readonly JobResult[], p: PullSnapshot, profile: Ctx, ready: Ready, stale: Stale, granted: boolean): Approving {
  const head12 = short(p.headSha);
  const last = updates.at(-1)!;
  const refs = [...ready.refs, last.record.ref];
  const after = evidence.slice(last.index + 1);
  const next = reader(after, profile, stale);
  const heldBefore = (reason: string): Approving => holdOf(p, refs, "approval-version", 3, `${ready.why}; no fresh run was made: ${reason}`);
  const outcome = last.failure === undefined && typeof last.github?.outcome === "string" ? last.github.outcome : undefined;
  switch (outcome) {
    case "updated":
      break;
    case "superseded":
      return { kind: "done", outcome: "superseded", refs, reason: `pull request #${p.number} moved past ${head12} before its branch was updated for a fresh run: nothing was approved` };
    case "reconciled":
      return heldBefore(`its branch already holds ${p.baseRef}'s head, so there is nothing to merge`);
    case "requested":
      return heldBefore("GitHub accepted the merge, and its new head was not seen yet; if it still comes, the maintainer's approval is not restored");
    case "conflict":
    case "refused":
      return heldBefore(`GitHub ${outcome === "conflict" ? `reports a conflict with ${p.baseRef}` : `refused the merge (${clipped(String(last.github?.error ?? "no reason given"))})`}`);
    default: {
      if (last.github === undefined && last.failure !== undefined && NOT_ENABLED.test(last.failure)) return heldBefore(`updating branches is not enabled for GraphLoom here (${clipped(last.failure)})`);
      // A failure, or an outcome that stayed unknown: the executor reads the head first, so another attempt cannot merge twice.
      if (!stale(last.record) && updates.length >= MAX_UPDATE_ATTEMPTS) return { kind: "failed", refs, reason: `the branch update of pull request #${p.number} for a fresh run failed or stayed unknown ${updates.length} times: ${clipped(last.failure ?? "no outcome")}` };
      const queue = updateQueue(evidence, p, profile, stale, last.index);
      return queue.kind === "job" ? { kind: "job", job: queue.job } : queue.kind === "no" ? heldBefore(queue.reason) : { kind: "job", job: updateJob(p, profile, ready.why) };
    }
  }
  const newHead = typeof last.github?.newHead === "string" ? last.github.newHead : "";
  if (!/^[0-9a-f]{40}$/.test(newHead) || newHead === p.headSha) return { kind: "failed", refs, reason: `the branch update of pull request #${p.number} names no new head` };
  const pull: PullSnapshot = { ...p, headSha: newHead };
  const new12 = short(newHead);
  const lead = `${ready.why}; for a fresh run GitHub merged ${p.baseRef} into pull request #${p.number} (${head12} → ${new12})`;
  const held = (reason: string): Approving => ({ ...holdOf(pull, refs, "approval-version", 3, `${lead}, and ${reason}: neither ${ready.before.approval.user}'s approval is restored nor its CI approved`), pull });
  const read = (executorId: string, input: Record<string, unknown>, summary: string): Approving => readJob(profile, executorId, input, summary);

  // A merge that was there before this run sent one, or that may be another's, is not its own, however alike.
  if (last.github?.sent !== true) return held(`${new12} was found on the branch, not shown to be the merge this run asked for`);

  // The new head is the merge of the base into the head that was approved, and nothing else.
  const commitRead = next(GET_COMMIT.id, { commit: newHead });
  if (commitRead === undefined) return read(GET_COMMIT.id, { commit: newHead }, `read ${new12}: is it the merge of ${p.baseRef} into ${head12} and nothing else?`);
  refs.push(commitRead.record.ref);
  const commit = commitRead.failure === undefined ? commitOf(commitRead.github) : undefined;
  if (commit?.sha !== newHead) return held(`${new12} could not be read (${clipped(commitRead.failure ?? "no such commit")})`);
  if (commit.parentCount !== 2 || commit.parents[0] !== p.headSha) return held(`${new12} is not the merge of ${p.baseRef} into ${head12} alone`);
  if (commit.parents[1] !== ready.before.base.sha) {
    const inBase = next(COMPARE_COMMITS.id, { base: commit.parents[1], head: p.baseRef });
    if (inBase === undefined) return read(COMPARE_COMMITS.id, { base: commit.parents[1]!, head: p.baseRef, perPage: 1, maxPages: 1 }, `is ${short(commit.parents[1]!)}, which ${new12} merges in, a commit of ${p.baseRef}?`);
    refs.push(inBase.record.ref);
    if (!holds(inBase)) return held(`${short(commit.parents[1]!)}, which ${new12} merges in, is not shown to be a commit of ${p.baseRef} (${clipped(inBase.failure ?? String(inBase.github?.status ?? "no status"))})`);
  }
  // The pull request's own diff is exactly what it was.
  const diffRead = next(COMPARE_COMMITS.id, { base: p.baseRef, head: newHead, modes: true });
  if (diffRead === undefined) return read(COMPARE_COMMITS.id, { base: p.baseRef, head: newHead, modes: true, perPage: 100, maxPages: 4 }, `compare ${new12} with ${p.baseRef}: does pull request #${p.number} change exactly what it did?`);
  refs.push(diffRead.record.ref);
  const diff = itemsOf(diffRead);
  if (diff === undefined || !wholeOf(diffRead)) return held(`its diff could not be read whole (${clipped(diffRead.failure ?? "too many files")})`);
  const same = exactlySame(ready.before.diff, diff);
  if (!same.same) return held(`its own diff is not exactly the same (${same.reason})`);

  // GitHub dismisses a stale approval as it starts the new head's runs: waiting for the first one first, the reviews then show it. A wait
  // that failed or saw none is made once more, since an approval read too early looks as if it stands.
  const waits = jobResults(after, LIST_WORKFLOW_RUNS.id, APPROVE_STAGE).filter((r) => answers(r, { owner: profile.owner, repo: profile.repo, headSha: newHead }));
  const runsRead = waits.find((r) => (itemsOf(r) ?? []).some((run) => (run as { headSha?: unknown }).headSha === newHead)) ?? waits[MAX_RUN_WAITS - 1];
  if (runsRead === undefined) return runsJob(profile, newHead, true);
  const restored = restoring(after, pull, p, profile, ready.before, stale, next, refs, held);
  if (typeof restored !== "string") return restored;
  // The new head's runs, judged as after any update. Its reads follow the ones above; the runs read is the one just made.
  const own: Read = (executorId, about) => (executorId === LIST_WORKFLOW_RUNS.id ? runsRead : next(executorId, about));
  const state = judging(after, pull, profile, stale, granted, true, own, true);
  if (state.kind === "ready") return { kind: "failed", refs, reason: "a fresh run asked for another one" };
  const told = `${lead}; ${restored}. `;
  if (state.kind === "job") return state;
  return { ...state, refs: [...refs, ...state.refs], reason: `${told}${state.reason}`, ...(state.kind === "hold" ? { pull } : state.kind === "done" ? { fresh: true as const } : {}) };
}

/**
 * `merge.reapproveBaseMerge` (§22.2): the maintainer's approval of the exact previous head, which the push of the base merge dismissed, is
 * given again on the new one. In words when the approval stands, by itself or given again.
 */
function restoring(after: readonly EvidenceRecord[], pull: PullSnapshot, p: PullSnapshot, profile: Ctx, before: Before, stale: Stale, next: Read, refs: string[], held: (reason: string) => Approving): string | Approving {
  const { user } = before.approval;
  const new12 = short(pull.headSha);
  const reviewsRead = next(LIST_PULL_REVIEWS.id, { number: p.number });
  if (reviewsRead === undefined) return readJob(profile, LIST_PULL_REVIEWS.id, { number: p.number, perPage: 100, maxPages: REVIEW_PAGES }, `read the reviews of pull request #${p.number} again: did the merge dismiss ${user}'s approval?`);
  refs.push(reviewsRead.record.ref);
  const reviews = itemsOf(reviewsRead);
  if (reviews === undefined || !wholeOf(reviewsRead)) return held(`its reviews could not all be read again (${clipped(reviewsRead.failure ?? "more than one read returns")})`);
  const decisions = latestDecisions(reviewsOf(reviews));
  const against = [...decisions.values()].find((r) => r.state === "changes_requested");
  if (against !== undefined) return held(`${against.user} requests changes`);
  const mine = decisions.get(lower(user));
  if (mine?.id !== before.approval.id) return held(`${user} has decided again since`);
  if (mine.state === "approved") return `${user}'s approval still stands`;
  const dismissalsRead = next(LIST_REVIEW_DISMISSALS.id, { number: p.number });
  if (dismissalsRead === undefined) return readJob(profile, LIST_REVIEW_DISMISSALS.id, { number: p.number, perPage: 100, maxPages: 3 }, `read the review dismissals of pull request #${p.number}: was ${user}'s approval dismissed by the merge itself?`);
  refs.push(dismissalsRead.record.ref);
  const event = dismissalsOf(itemsOf(dismissalsRead) ?? []).filter((d) => d.reviewId === mine.id).at(-1);
  if (event?.state !== "approved" || event.dismissalCommitId !== pull.headSha) return held(`${user}'s approval is not shown to have been dismissed by the merge itself (${clipped(dismissalsRead.failure ?? (event === undefined ? "no such dismissal was read" : event.dismissalCommitId === null ? "it was dismissed by hand" : `by ${short(event.dismissalCommitId)}`))})`);

  const all = jobResults(after, APPROVE_PULL.id, APPROVE_STAGE);
  const last = all.at(-1);
  const approve: Approving = {
    kind: "job",
    job: {
      stageId: APPROVE_STAGE,
      executorId: APPROVE_PULL.id,
      effect: "write",
      input: {
        owner: profile.owner,
        repo: profile.repo,
        number: p.number,
        expectedHead: pull.headSha,
        anchor: p.headSha,
        body: `Automatic re-approval by GraphLoom (merge.reapproveBaseMerge): GraphLoom merged ${p.baseRef} into this branch to get a CI run on the current workflow files, which dismissed ${user}'s approval of ${short(p.headSha)}${before.approval.url !== null ? ` (${before.approval.url})` : ""}. ${new12} is that merge and nothing else, and the pull request's own diff is exactly the same.`,
        idempotencyKey: `fresh-${new12}`,
      },
      summary: `restore ${user}'s approval of pull request #${p.number} on ${new12}: GraphLoom's own merge of ${p.baseRef} dismissed it, and the diff is exactly the same`,
      onFailure: "return",
    },
  };
  if (last === undefined) return approve;
  refs.push(last.record.ref);
  switch (last.failure === undefined ? last.github?.outcome : undefined) {
    case "approved":
    case "reconciled":
      return `${user}'s approval of ${short(p.headSha)}, which that merge dismissed, is restored on it (the diff is exactly the same)`;
    case "stale":
      return { kind: "done", outcome: "superseded", refs, reason: `pull request #${p.number} moved past ${new12} before ${user}'s approval was restored: nothing was approved`, fresh: true };
    case "refused":
      return held(`GitHub refused restoring the approval (${clipped(String(last.github?.error ?? "the pull request is no longer open, or somebody requests changes"))})`);
    default:
      // The executor reads the reviews first, so another attempt cannot approve twice.
      if (stale(last.record) || all.length < MAX_REAPPROVE_ATTEMPTS) return approve;
      return { kind: "failed", refs, reason: `whether ${user}'s approval was restored on ${new12} stayed unknown ${all.length} times: ${clipped(last.failure ?? "no outcome")}` };
  }
}
