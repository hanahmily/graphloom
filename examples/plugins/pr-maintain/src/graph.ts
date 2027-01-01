// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * pr-maintain (docs/design-pr-maintain.md): keeps an open pull request current. Inspect reads it and where its head
 * stands; Describe sets its labels and milestone from deterministic sources (the contributor loop; a pass-through in the
 * author loop); Integrate carries its change onto the base branch's head and has what conflicts resolved as its
 * implementer would; Check runs the issue-fix profile's checks again there; Push force-pushes the result with a lease.
 * In the contributor loop (`holds: "label"`, §13) Update has GitHub bring a behind branch up to date (and goes on to Approve with the new head), Approve approves
 * runs awaiting approval under the trust policy (§13.7), and Hold comments on what the graph cannot do (no label), so the loop
 * goes on. It never merges. The author loop stops for the operator only on a conflict it cannot resolve, a failing
 * check, or a push it may not make.
 */
import {
  dispatch,
  executorFailureOf,
  isRehearsalRunId,
  isStaleFailure,
  jsonSchemaProblem,
  observe,
  refreshBase,
  rehearsalBranchScope,
  stop,
  supervise,
  validate,
  type EvidenceRecord,
  type GraphDecision,
  type GraphDefinition,
  type GraphPlugin,
  type JobSpec,
  type Requirement,
  type RunView,
} from "@graphloom/sdk";
import { agentRuns } from "./kit/evidence.js";
import { CLASSIFY_CONTRACT, CLASSIFY_SCHEMA } from "./classify.js";
import { COMMIT_MESSAGE_CONTRACT, COMMIT_MESSAGE_SCHEMA } from "./commitmsg.js";
import { merging, type SummarizeRequest } from "./merge.js";
import { routing } from "./route.js";
import { REREVIEW_CONTRACT, REREVIEW_SCHEMA, rereviewing } from "./rereview.js";
import { REMINDER_CONTRACT, REMINDER_SCHEMA, reminding } from "./remind.js";
import { reapproving, type ReapproveOutcome } from "./reapprove.js";
import { removalToJudge, removalTriaging } from "./removal.js";
import { triaging } from "./triage.js";
import { incomingLines, INTEGRATION_QUESTION, parseResolution, RESOLUTION_CONTRACT, RESOLUTION_SCHEMA, resolutionAssignment, sourceName } from "./kit/integration.js";
import {
  APPROVE_PULL,
  APPROVE_STAGE,
  APPROVE_WORKFLOW_RUN,
  CHECK_STAGE,
  CODING_AGENT,
  COMMAND,
  CREATE_ISSUE_COMMENT,
  DESCRIBE_STAGE,
  ENQUEUE_PULL_REQUEST,
  GET_PULL,
  GRAPH_ID,
  GRAPH_VERSION,
  HOLD_STAGE,
  INSPECT_STAGE,
  INTEGRATE_STAGE,
  MERGE_PULL_REQUEST,
  MERGE_STAGE,
  MAX_CONFLICTS,
  MAX_PUSH_ATTEMPTS,
  MAX_RESOLUTIONS,
  OUTCOME,
  PRIVATE_STATE_SCHEMA,
  PUSH_BRANCH,
  PUSH_STAGE,
  ROUTE_STAGE,
  REAPPROVE_STAGE,
  RERUN_FAILED_JOBS,
  REMIND_STAGE,
  REREVIEW_STAGE,
  TRIAGE_STAGE,
  REQUIREMENT_APPROVED,
  REQUIREMENT_CHECKED,
  REQUIREMENT_DESCRIBED,
  REQUIREMENT_HELD,
  REQUIREMENT_INSPECTED,
  REQUIREMENT_INTEGRATED,
  REQUIREMENT_MERGED,
  REQUIREMENT_PUSHED,
  REQUIREMENT_REAPPROVED,
  REQUIREMENT_REMINDED,
  REQUIREMENT_REREVIEWED,
  REQUIREMENT_ROUTED,
  REQUIREMENT_TRIAGED,
  REQUIREMENT_UPDATED,
  TRANSITION_STAGE_LABEL,
  UPDATE_PULL_BRANCH,
  UPDATE_STAGE,
} from "./constants.js";
import { approving } from "./approve.js";
import { approvalGate, describing, holding, updatedPull, updating, type ApprovalState, type ApprovePath, type ClassifyRequest, type HoldReason, type NextJob } from "./contributor.js";
import { clip, describedBody, observedFile, short, type PullSnapshot } from "./evidence.js";
import { checking, headFetch, headName, inspection, integration, pushHold, pushing, pushedPull, type Carry, type CheckJob } from "./flow.js";
import { loopCandidates } from "./loop.js";
import { approvesCiOnApproval, ignoresCi, loadProfile, parseMaintainProfile, type Profile } from "./profile.js";
import { queueMode, queueRead, queueReadJob } from "./queue.js";
import { requestedPull, type PullRef } from "./request.js";
import { APPLY_SCRIPT, COMPOSE_SCRIPT, STATUS_SCRIPT } from "./scripts.js";
import { prepareTask } from "./taskplan.js";

/** The contract the Inspect status job's result carries: Inspect's receipt rests on what it read, not on the workspace. */
export const INSPECT_CONTRACT = "pr-inspect-v1";
/** Bytes of the conflicted sides' diffs `pr-apply` hands the resolver, in all. */
const DIFF_BUDGET = 16_000;
const RUN_ID_ENV = "GRAPHLOOM_RUN_ID";

/** The run's definition: the profile's budgets, the nodes, the resolver's contract and, in the author loop, the profile's environment and toolchains. */
export function definitionFor(profile: Profile): GraphDefinition {
  const contributor = profile.maintain.holds === "label";
  // §21, in the statements only when the profile says so: every other profile's definition stays as it was.
  const noCi = ignoresCi(profile.maintain);
  // §23, a node only when the profile asks for it: every other profile's definition, and the runs pinned to it, stay as they were.
  const reminder = contributor && profile.maintain.reminder?.enabled === true ? profile.maintain.reminder : undefined;
  const requirements: Requirement[] = [
    {
      id: REQUIREMENT_INSPECTED,
      statement: contributor
        ? `The pull request the request names, in ${profile.owner}/${profile.repo}, was read with GitHub's merge state; the run ends here when it is closed, moved past the head the task names, a draft, or the maintainer's (${profile.maintain.loop?.author ?? "loop.author"}).`
        : `The pull request the request names, in ${profile.owner}/${profile.repo}, was read; when it is open and still at the head the task names, its head and its base branch's head were fetched and compared: whether the head is behind the base's head and which files a rebase would leave conflicted. The run ends here when there is nothing to do (closed, moved on, up to date${profile.maintain.when === "conflicting" ? ", or behind without a conflict" : ""}).`,
      evidenceSchema: "pr-inspect-v1",
      identityArtifactSchema: INSPECT_CONTRACT,
    },
    {
      id: REQUIREMENT_DESCRIBED,
      statement: contributor
        ? "The pull request's labels and milestone were set from deterministic sources only, adding to what is there and never replacing it: the closing issue's kind labels through the profile's routing, area labels from the profile's areas globs over the changed files, documentation when every changed file is a document, and a milestone (the closing issue's, else milestone.default) when it had none; a read or write that failed is recorded, not a failure of the node."
        : "The author loop sets no labels or milestone (holds: stop): Describe passes the pull request on to Integrate.",
      evidenceSchema: "github-write-v1",
    },
    {
      id: REQUIREMENT_INTEGRATED,
      statement: contributor
        ? `The pull request's head branch was fetched and its change carried onto its base branch's head with a three-way merge, as the latest refresh of the run's base found it; a conflict in the changelog ${profile.fix.changelog?.path ?? "(the profile names none)"} alone was merged deterministically (each side's added entries kept once, in the current first release section) and checked, with no resolver; anything else (another conflicting file, a merge that does not apply, a failed check, a head that cannot be rebased) holds the pull request for the maintainer.`
        : `The pull request's change sits on its base branch's head as the latest refresh of the run's base found it, carried over with a three-way merge; ${profile.fix.changelog !== undefined ? `a conflict in the changelog ${profile.fix.changelog.path} was merged deterministically before any resolver when both sides only added entries, every other` : "every"} file that conflicted was resolved by the resolver keeping both sides' intent and holds no conflict marker${profile.fix.changelog !== undefined ? `, and every entry the pull request and the base added to ${profile.fix.changelog.path} appears exactly once in its current first release section` : ""}.`,
      evidenceSchema: "run-base-refresh-v1",
    },
    {
      id: REQUIREMENT_CHECKED,
      statement: "In prepared checkouts of the rebased change, the pull request's regression tests (each through the runner the issue-fix profile selects for it) and the profile's cheap, full and final commands all pass, and no check changed a file.",
      evidenceSchema: "checkout-command-v1",
    },
    {
      id: REQUIREMENT_PUSHED,
      statement: "The commits composed from the checked change were pushed to the pull request's head branch with a lease on the head Inspect read, and the remote head is the composed commit; or the lease was lost because the head moved on during the run, and nothing was overwritten.",
      evidenceSchema: "github-write-v1",
    },
    {
      id: REQUIREMENT_UPDATED,
      statement: "GitHub brought the pull request's branch up to date with its base (graphloom.github/update-pull-branch on the push grant, with the head Inspect read as the expected head), or found it moved on, or the update may not be made (a fork that does not allow maintainers' edits, no push grant, a conflict, a refusal) and the pull request goes to Hold. An update that made a new head goes on to Approve with it (docs/design-pr-maintain.md §13.7).",
      evidenceSchema: "github-write-v1",
    },
    {
      id: REQUIREMENT_APPROVED,
      statement: "The head's workflow runs (after an update, the new head the update made, waiting up to 120 s for its first run to appear: none within the wait ends the run as the update did) were read at Approve time, but after an update under update.scope \"all\", or a push, only where the reviews, read again first, show the approval still in force: gone, unread or not all read, no run is approved and the run ends as the update or push did. With none of this head awaiting approval there is nothing to approve. Runs awaiting approval were approved, each bound to the inspected head, only when every condition of the trust policy held: the profile's ci.autoApprove; every waiting run a pull_request run; every waiting run's workflow listed in ci.trustedWorkflows and, in every version of the workflow files it may use (docs/design-pr-maintain.md §22: the test merge it names, or each one the base has had since it was created, and always the base's current one), with the reusable workflows of this repository it calls, running every job on a literal GitHub-hosted runner label; no changed file under .github/, a protected path, a local action those workflows use or a file their scripts name, in any of those versions; and the pull request still open at the inspected head (else superseded). Otherwise the first condition that failed, or a refused approval, goes to Hold, named. A waiting run whose workflow file on the base has no pull_request or pull_request_target trigger any more, or is gone, is neither approved nor a reason to hold." +
        (profile.maintain.ci?.freshRun === true ? " With ci.freshRun (§22.2), when only an older version failed, GitHub may have merged the base into the branch: then the maintainer's approval was restored, and a run of the new head approved, only when that head is this merge and nothing else and the pull request's own diff is exactly the same." : "") +
        (approvesCiOnApproval(profile.maintain) ? " With ci.approveWhen \"approved\" (docs/design-pr-maintain.md §21) no run is approved on any path unless the pull request's approval is in force as the reviews show it, read again after an update or a push." : ""),
      evidenceSchema: "github-write-v1",
    },
    {
      id: REQUIREMENT_MERGED,
      statement: queueMode(profile.maintain)
        ? "Merge through GitHub's merge queue (docs/design-pr-maintain.md §19, merge.via: queue): read again at Merge time, the pull request is open, not a draft, at the head Describe judged, carries none of the profile's merge.blockLabels, GitHub calls it clean (or unstable, when waiting runs whose workflow the base no longer runs for pull requests are all that causes it: at least one, every other suite passed, the commit statuses read whole and none pending or failing), its latest review by the maintainer is an approval given on that head, and every check suite of the head completed and passed (but a suite of an app other than github-actions that has no check run and did not complete); its base has a merge queue, its whole queue history shows no removal at this head, or only the one Triage judged unrelated to it in this run, and fewer than merge.queue.maxQueued entries of that queue are the maintainer's account's. Then, the reviews read once more last, one graphloom.github/enqueue-pull-request (on github.mergeTokenEnv) bound to that head and to the history judged added it to the queue, and the run ended without waiting for the queue; under merge.dryRun nothing was written; without the switch or the grant the run records it is merge-ready. A condition that does not hold is recorded, and nothing is queued or merged."
        : "Pull request merge (docs/design-pr-maintain.md §14): read again at Merge time, the pull request is open, not a draft, at the head Describe judged, carries none of the profile's merge.blockLabels, GitHub calls it clean (or unstable, when waiting runs whose workflow the base no longer runs for pull requests are all that causes it: at least one, every other suite passed, the commit statuses read whole and none pending or failing), its latest review by the maintainer is an approval given on that head, and every check suite of the head completed and passed (but a suite of an app other than github-actions that has no check run and did not complete). Then, when merging is enabled and the runner grants it (graphloom.github/merge-pull-request on github.mergeTokenEnv), it was squash-merged at that head with a message composed from the summarizer's checked subject and body plus the closing references and co-author trailers the graph adds (the pull request's own title when the summarizer's answer is not used); under merge.dryRun the message was composed and nothing written; without the switch or the grant the run records it is merge-ready. A condition that does not hold is recorded, and nothing is merged.",
      evidenceSchema: "github-write-v1",
    },
    {
      id: REQUIREMENT_ROUTED,
      statement: "Pull request routing (docs/design-pr-maintain.md §15): read again at Route time, the pull request is open, not a draft, at the head Describe judged and carries no stage label (or only gl:awaiting-author from routing's own CI hold). A documents-only one is not routed and nothing is written; otherwise, with its kind label and its head's check suites (but a suite of an app other than github-actions that has no check run and did not complete) and commit statuses all read and settled, red CI moved it to gl:awaiting-author with one comment (but on a head behind its base, whose failure may come from the old base, nothing is written) and green CI to gl:intake-review (a feature) or gl:code-review (a fix), each by one guarded graphloom.github/transition-stage-label bound to the head. CI not yet settled records route-waiting and writes nothing; with route.dryRun it records what it would do." +
        (noCi ? " With route.ci \"ignore\" (§21), which this profile sets, none of what this says of CI holds: the check suites and commit statuses are not read, no CI state moves or comments on it, and the kind alone decides the target, once the reviews, read whole, show the head neither approved nor reviewed by GraphLoom; a gl:awaiting-author from routing's own earlier CI hold is routed on, or removed when GraphLoom's review of this head was clean, but never when its latest review left open items." : ""),
      evidenceSchema: "github-write-v1",
    },
    {
      id: REQUIREMENT_REREVIEWED,
      statement: "Re-review (docs/design-pr-maintain.md §16), for a run the loop started as a re-review check: read again at Re-review time, the pull request is open, not a draft, at the head Describe judged, with no review pending and no stage label but gl:awaiting-author; GraphLoom's latest review on it (by the reviewer login, its head marker on the second line) left open items; GraphLoom posted fewer code reviews than route.reReview.maxCodeReviews; the author committed since that review (no merge commit counts); every check suite (but a suite of an app other than github-actions that has no check run and did not complete) and commit status of the head is green; every open item was read and none is the intake review's necessity question N1. Then a read-only judge said, for each open item, addressed, answered or not addressed, and when no more than route.reReview.allowOpen are not addressed one guarded graphloom.github/transition-stage-label bound to the head moved it to gl:code-review (with route.reReview.dryRun: recorded, nothing written). A gate that holds, or a judgment short of that, is recorded with its reason and nothing is written." +
        (noCi ? " With route.ci \"ignore\" (§21), which this profile sets, the check suites and commit statuses are not read and need not be green." : ""),
      evidenceSchema: "github-write-v1",
    },
    {
      id: REQUIREMENT_REAPPROVED,
      statement: "Re-approval (docs/design-pr-maintain.md §14.6), for a run the loop started as a re-approval check or after the changelog merge's push, with merge.reapproveAfterUpdate on: read again at Re-approval time, the pull request is open, not a draft, at the head Describe judged (or the head the push made); no reviewer's latest decision is a request for changes; the maintainer's latest decision is a dismissed approval whose timeline event carries the push's dismissal_commit_id (a dismissal by hand never qualifies); and, against the newest approval the maintainer gave themselves (no re-approval marker), the change of the head against its base, outside the changelog, has the same patch ids at both commits and the pull request's own changelog lines are the same set. Then one graphloom.github/approve-pull bound to that head (on github.approveTokenEnv) re-approved it, marker in the body. Any gate that does not hold, an anchored commit GitHub no longer serves included, is recorded with its reason and nothing is written; a missing grant or a refusal by GitHub stops for the operator.",
      evidenceSchema: "github-write-v1",
    },
    {
      id: REQUIREMENT_TRIAGED,
      statement: "CI triage (docs/design-pr-maintain.md §18), with ci.triage on and Route about to take a prepared pull request's red CI to gl:awaiting-author: read again at Triage time, the pull request is open at the head Describe judged with no stage label, and the head's check suites or statuses are red; its workflow runs are all settled and some failed; each failed job's log tail (at most 16 KB, scrubbed) was read, with the pull request's files, and the deterministic signature table judged the failure unrelated to the pull request (an environment failure or a test that also fails on the base) or related (anything else, an unreadable log included). Related, a failure already rerun once at this head with the same fingerprint, a cap reached or a CI that is not red: nothing is written and Route goes on. Unrelated for the first time: one graphloom.github/rerun-failed-jobs per failed run bound to the head and attempt judged, and one comment with the marker; with ci.triage.dryRun: recorded, nothing written. With ci.triage.scope \"approved\" only a head the reviews show approved, read again right before the first rerun, is rerun, whatever stage label it carries; an approved pull request never goes on to Route, and an unrelated failure of one that is not approved ends the run with nothing written." +
        (queueMode(profile.maintain) ? " With merge.via: queue (§19.5), for an approved, clean and green pull request the merge queue removed at this head because its checks failed there: the failed jobs of the queue's run, found by the commit the removal names, were judged by the same table. The first removal at this head with every failed job unrelated, and no comment that returned this head, goes on to Merge. Otherwise (related, not told, a second removal) one comment with the head's marker names the failed jobs, and one guarded graphloom.github/transition-stage-label from no stage label or gl:review-passed moved it to gl:awaiting-author; under merge.dryRun nothing was written." : ""),
      evidenceSchema: "github-write-v1",
    },
    {
      id: REQUIREMENT_HELD,
      statement: "The pull request carries one comment for this head naming why the graph cannot go on (no label is applied; the next head or base starts a new subject).",
      evidenceSchema: "github-write-v1",
    },
    ...(reminder !== undefined
      ? [{
          id: REQUIREMENT_REMINDED,
          statement: `Author reminder (docs/design-pr-maintain.md §23), for a run the loop started as an author reminder check: read again at Remind time, and again after the judge, the pull request is open, not a draft, not the maintainer's, on no hold label, with no review pending; its author has written and committed nothing since the latest review with open items or maintainer's question (a merge of the base or a rebase by us is no answer), the intake review's necessity question N1 is not open, that wait is at least ${reminder.remindDays} days old, and no reminder was posted in it; a maintainer's plain words count only when the judge, a read-only agent, says they ask the author for something. Then one comment, the profile's text with a link to what waits and a marker naming it, was posted; nothing was closed and no label set. Otherwise nothing was written and the run ends with the reason; with reminder.dryRun what would be posted is recorded instead.`,
          evidenceSchema: "github-write-v1",
        }]
      : []),
  ];
  const fix = profile.fix;
  return {
    graphId: GRAPH_ID,
    version: GRAPH_VERSION,
    privateStateSchema: PRIVATE_STATE_SCHEMA,
    resultContracts: [
      { name: INSPECT_CONTRACT, schema: { type: "object" }, evidenceKind: "other" },
      { name: RESOLUTION_CONTRACT, schema: JSON.parse(RESOLUTION_SCHEMA) as Record<string, unknown>, evidenceKind: "other" },
      { name: CLASSIFY_CONTRACT, schema: JSON.parse(CLASSIFY_SCHEMA) as Record<string, unknown>, evidenceKind: "other" },
      { name: COMMIT_MESSAGE_CONTRACT, schema: JSON.parse(COMMIT_MESSAGE_SCHEMA) as Record<string, unknown>, evidenceKind: "other" },
      { name: REREVIEW_CONTRACT, schema: JSON.parse(REREVIEW_SCHEMA) as Record<string, unknown>, evidenceKind: "other" },
      ...(reminder !== undefined ? [{ name: REMINDER_CONTRACT, schema: JSON.parse(REMINDER_SCHEMA) as Record<string, unknown>, evidenceKind: "other" as const }] : []),
    ],
    // The whole cut of docs/design-pr-maintain.md §13.2, the same for both loops and every later slice, so a run is
    // never stranded by a topology change.
    stages: [
      { id: INSPECT_STAGE, name: "Inspect", requirementIds: [REQUIREMENT_INSPECTED] },
      { id: DESCRIBE_STAGE, name: "Describe", requirementIds: [REQUIREMENT_DESCRIBED] },
      { id: INTEGRATE_STAGE, name: "Integrate", requirementIds: [REQUIREMENT_INTEGRATED] },
      { id: CHECK_STAGE, name: "Check", requirementIds: [REQUIREMENT_CHECKED] },
      { id: PUSH_STAGE, name: "Push", requirementIds: [REQUIREMENT_PUSHED] },
      { id: UPDATE_STAGE, name: "Update", requirementIds: [REQUIREMENT_UPDATED] },
      { id: APPROVE_STAGE, name: "Approve", requirementIds: [REQUIREMENT_APPROVED] },
      { id: MERGE_STAGE, name: "Merge", requirementIds: [REQUIREMENT_MERGED] },
      { id: ROUTE_STAGE, name: "Route", requirementIds: [REQUIREMENT_ROUTED] },
      { id: REREVIEW_STAGE, name: "Re-review", requirementIds: [REQUIREMENT_REREVIEWED] },
      { id: REAPPROVE_STAGE, name: "Re-approval", requirementIds: [REQUIREMENT_REAPPROVED] },
      { id: TRIAGE_STAGE, name: "Triage", requirementIds: [REQUIREMENT_TRIAGED] },
      { id: HOLD_STAGE, name: "Hold", requirementIds: [REQUIREMENT_HELD] },
      ...(reminder !== undefined ? [{ id: REMIND_STAGE, name: "Remind", requirementIds: [REQUIREMENT_REMINDED] }] : []),
    ],
    edges: [
      { from: INSPECT_STAGE, to: DESCRIBE_STAGE },
      { from: DESCRIBE_STAGE, to: INTEGRATE_STAGE },
      { from: DESCRIBE_STAGE, to: UPDATE_STAGE },
      { from: DESCRIBE_STAGE, to: APPROVE_STAGE },
      { from: DESCRIBE_STAGE, to: MERGE_STAGE },
      { from: DESCRIBE_STAGE, to: ROUTE_STAGE },
      { from: APPROVE_STAGE, to: ROUTE_STAGE },
      { from: DESCRIBE_STAGE, to: TRIAGE_STAGE },
      { from: APPROVE_STAGE, to: TRIAGE_STAGE },
      { from: TRIAGE_STAGE, to: ROUTE_STAGE },
      // With merge.via: queue only (§19.3), so every other profile's definition, and the runs pinned to it, stay as they were: a head the
      // queue removed for a failure that is not its own is queued once more.
      ...(queueMode(profile.maintain) ? [{ from: TRIAGE_STAGE, to: MERGE_STAGE }] : []),
      { from: DESCRIBE_STAGE, to: REREVIEW_STAGE },
      { from: DESCRIBE_STAGE, to: REAPPROVE_STAGE },
      { from: PUSH_STAGE, to: REAPPROVE_STAGE },
      { from: REAPPROVE_STAGE, to: APPROVE_STAGE },
      { from: DESCRIBE_STAGE, to: HOLD_STAGE },
      { from: INTEGRATE_STAGE, to: CHECK_STAGE },
      { from: INTEGRATE_STAGE, to: PUSH_STAGE },
      { from: CHECK_STAGE, to: PUSH_STAGE },
      { from: INTEGRATE_STAGE, to: HOLD_STAGE },
      { from: CHECK_STAGE, to: HOLD_STAGE },
      { from: PUSH_STAGE, to: HOLD_STAGE },
      { from: UPDATE_STAGE, to: APPROVE_STAGE },
      { from: UPDATE_STAGE, to: INTEGRATE_STAGE },
      { from: UPDATE_STAGE, to: HOLD_STAGE },
      { from: PUSH_STAGE, to: APPROVE_STAGE },
      { from: APPROVE_STAGE, to: HOLD_STAGE },
      // A reminder check does nothing else for the pull request, so it goes past Describe, which sets labels.
      ...(reminder !== undefined ? [{ from: INSPECT_STAGE, to: REMIND_STAGE }] : []),
    ],
    start: INSPECT_STAGE,
    // Inspect ends a run with nothing to do; Describe a documents-only one; Push, Update and Approve one whose work is done
    // (Update when no new head is known or the pull request moved on; otherwise it goes on to Approve); Hold one held for the maintainer.
    terminal: [INSPECT_STAGE, DESCRIBE_STAGE, PUSH_STAGE, UPDATE_STAGE, APPROVE_STAGE, MERGE_STAGE, ROUTE_STAGE, REREVIEW_STAGE, REAPPROVE_STAGE, TRIAGE_STAGE, HOLD_STAGE, ...(reminder !== undefined ? [REMIND_STAGE] : [])],
    requirements,
    defaultValidators: [
      { requirementId: REQUIREMENT_INSPECTED, validatorId: "pr-inspected", version: "1" },
      { requirementId: REQUIREMENT_DESCRIBED, validatorId: "pr-described", version: "1" },
      { requirementId: REQUIREMENT_INTEGRATED, validatorId: "pr-integrated", version: "1" },
      { requirementId: REQUIREMENT_CHECKED, validatorId: "pr-checked", version: "1" },
      { requirementId: REQUIREMENT_PUSHED, validatorId: "pr-pushed", version: "1" },
      { requirementId: REQUIREMENT_UPDATED, validatorId: "pr-updated", version: "1" },
      { requirementId: REQUIREMENT_APPROVED, validatorId: "pr-approved", version: "1" },
      { requirementId: REQUIREMENT_MERGED, validatorId: "pr-merged", version: "1" },
      { requirementId: REQUIREMENT_ROUTED, validatorId: "pr-routed", version: "1" },
      { requirementId: REQUIREMENT_REREVIEWED, validatorId: "pr-rereviewed", version: "1" },
      { requirementId: REQUIREMENT_REAPPROVED, validatorId: "pr-reapproved", version: "1" },
      { requirementId: REQUIREMENT_TRIAGED, validatorId: "pr-triaged", version: "1" },
      { requirementId: REQUIREMENT_HELD, validatorId: "pr-held", version: "1" },
      ...(reminder !== undefined ? [{ requirementId: REQUIREMENT_REMINDED, validatorId: "pr-reminded", version: "1" }] : []),
    ],
    // The author loop: the issue-fix profile's environment (its checks and preparation), as every checkout of the rebased
    // change prepares it, without its `ocr` check (issue-fix's code reviewer's tool, found beside issue-fix's own plugin,
    // which nothing here runs), and its toolchains. The contributor loop builds and runs none of the repository's code
    // (GitHub executors, git and the changelog's plain-code merge only, docs/design-pr-maintain.md §13.1), so it declares
    // neither: no checks, preparation, teardown or pinned files that a change in the base could break, and no toolchain.
    ...(contributor ? {} : { environment: withoutOcr(fix.environment) }),
    defaultBudgets: { agentInvocations: 8, recoveryReserve: 2, jobs: 64, ...(fix.budgets ?? {}) },
    ...(!contributor && fix.toolchains !== undefined ? { toolchains: { ...fix.toolchains } } : {}),
    agentRoles: [
      { role: "implementer", harness: fix.roles.implementer, access: "write", setting: "harnesses.implementer" },
      ...(contributor && profile.maintain.classify !== undefined ? [{ role: "classifier", harness: profile.maintain.classify.harness, access: "read" as const, setting: 'graphs["pr-maintain"].classify.harness' }] : []),
      ...(contributor && profile.maintain.merge?.summarizer !== undefined ? [{ role: "summarizer", harness: profile.maintain.merge.summarizer.harness, access: "read" as const, setting: 'graphs["pr-maintain"].merge.summarizer.harness' }] : []),
      ...(contributor && profile.maintain.route?.reReview?.enabled === true ? [{ role: "judge", harness: profile.maintain.route.reReview.judge.harness ?? fix.roles.reviewer, access: "read" as const, setting: profile.maintain.route.reReview.judge.harness !== undefined ? 'graphs["pr-maintain"].route.reReview.judge.harness' : "harnesses.reviewer" }] : []),
      ...(reminder !== undefined ? [{ role: "reminder judge", harness: reminder.judge.harness ?? fix.roles.reviewer, access: "read" as const, setting: reminder.judge.harness !== undefined ? 'graphs["pr-maintain"].reminder.judge.harness' : "harnesses.reviewer" }] : []),
    ],
    supervisor: structuredClone(fix.supervisorPreference),
  };
}

function withoutOcr(environment: Profile["fix"]["environment"]): Profile["fix"]["environment"] {
  const copy = structuredClone(environment);
  return { ...copy, ...(copy.checks !== undefined ? { checks: copy.checks.filter((c) => c.id !== "ocr") } : {}) };
}

export function createGraph(): GraphPlugin {
  return {
    describe: (config?: unknown) => definitionFor(parseMaintainProfile(config)),
    advance: advanceMaintain,
    prepareTask,
    loopCandidates,
  };
}

interface Context {
  view: RunView;
  profile: Profile;
  ref: PullRef;
  rehearsal: boolean;
}

const accepted = (view: RunView, stageId: string): boolean =>
  view.openAttempt?.[stageId] !== true && view.receipts.some((r) => r.stageId === stageId && r.valid);

export function advanceMaintain(view: RunView): GraphDecision {
  const loaded = loadProfile(view.config);
  if (!loaded.ok) return stop({ needs: "environment", reason: "incompatible task", blocker: loaded.reason, retryable: false }, "reject a task without a usable profile");
  const ref = requestedPull(view.task.request, loaded.value);
  if ("problem" in ref) return stop({ needs: "environment", reason: "incompatible task", blocker: ref.problem, retryable: false }, "reject a request that names no pull request");
  const ctx: Context = { view, profile: loaded.value, ref, rehearsal: isRehearsalRunId(view.runId) };
  const stale = (record: EvidenceRecord): boolean => isStaleFailure(record, view);
  const inspected = inspection(view.evidence, ref, ctx.profile, !ctx.rehearsal, stale);
  if (!accepted(view, INSPECT_STAGE)) return inspect(ctx, inspected);
  if (inspected.kind !== "done") return supervise({ reason: "Inspect is accepted, but its evidence no longer says what the pull request needs" }, "escalate an Inspect that does not read back");
  if (inspected.verdict !== "needs-rebase" && inspected.verdict !== "describe") return complete(inspected.verdict, inspected.reason, inspected.refs);
  const pull = inspected.pull;
  if (ref.reminder === true) return remind(ctx, pull, stale);
  if (ctx.profile.maintain.holds === "label") return contributor(ctx, pull);
  // The author loop sets no labels: Describe passes the pull request on, with no job.
  if (!accepted(view, DESCRIBE_STAGE)) return validate({ stageId: DESCRIBE_STAGE }, "validate Describe: the author loop sets no labels or milestone (holds: stop)");
  if (!accepted(view, INTEGRATE_STAGE)) return integrate(ctx, pull);
  if (!accepted(view, CHECK_STAGE)) return check(ctx, pull);
  if (!accepted(view, PUSH_STAGE)) return push(ctx, pull);
  const pushed = pushing(view.evidence, pull, view.candidateDigest);
  if (pushed.kind === "queued") return complete(OUTCOME.queued, pushed.reason, pushed.refs);
  if (pushed.kind !== "done") return supervise({ reason: "Push is accepted, but its evidence no longer shows the push" }, "escalate a Push that does not read back");
  return complete(pushed.outcome === "pushed" ? OUTCOME.pushed : OUTCOME.superseded, `${pushed.reason}; rebased onto ${pull.baseRef}${pushed.compose.mode === "squashed" ? ` as one commit (the ${pushed.compose.prCommits} commits did not replay as they were)` : ""}`, [pushed.result.record.ref]);
}

/** The run's success: a label, its result, and never anything left on the run's branch to deliver. */
function complete(outcome: string, summary: string, refs: string[]): GraphDecision {
  return stop({ reason: "complete", blocker: clip(summary, 900), evidenceRefs: refs.slice(-10), outcome, nothingToDeliver: true }, summary);
}

/** Dispatches a job, or says why it cannot be: no jobs left, or an input its executor's declared shape refuses. */
function send(view: RunView, job: JobSpec, summary: string): GraphDecision {
  if (view.budgets.jobs <= 0) return stop({ reason: "budgets exhausted", blocker: "no jobs left", retryable: false }, `cannot ${summary}`);
  const known = job.executor !== undefined ? view.executors?.find((e) => e.id === job.executor!.id) : undefined;
  const problem = known?.inputShape !== undefined ? jsonSchemaProblem(known.inputShape.schema, job.input) : undefined;
  if (problem !== undefined) return stop({ reason: "incompatible task", blocker: `the input to ${summary} does not fit what ${job.executor!.id} declares: ${problem}`, retryable: false }, `stop: the input to ${summary} does not fit`);
  return dispatch(job, summary);
}

/** A failure since the operator's latest resume stops the run (one it predates was already tried again by the flow). */
function failedStop(failure: { reason: string; refs: string[]; retryable: boolean }, title: string): GraphDecision {
  return stop({ reason: title, blocker: clip(failure.reason, 2_000), evidenceRefs: failure.refs.slice(-10), retryable: failure.retryable, ...(failure.retryable ? { needs: "environment" as const } : {}) }, `stop: ${title}`);
}

const gitJob = (stageId: string, instruction: string, id: string, script: string, args: string[], extra: Partial<JobSpec> = {}): JobSpec => ({
  stageId,
  kind: "command",
  purpose: "diagnostic",
  readOnly: true,
  instruction,
  input: { commands: [{ id, argv: ["sh", "-c", script, id, ...args], timeoutMs: 120_000 }] },
  ...extra,
});

// ---------------------------------------------------------------------------
// Inspect

function inspect(ctx: Context, state: ReturnType<typeof inspection>): GraphDecision {
  const { view, profile, ref } = ctx;
  const failed = lastJobFailure(view, INSPECT_STAGE);
  if (failed !== undefined) return failed;
  switch (state.kind) {
    case "read":
      return send(view, { stageId: INSPECT_STAGE, kind: "command", purpose: "diagnostic", readOnly: true, effect: "read", instruction: `Read pull request #${ref.number}`, executor: GET_PULL, input: { owner: profile.owner, repo: profile.repo, number: ref.number } }, `read ${profile.owner}/${profile.repo}#${ref.number}`);
    case "head-refresh":
      return refreshBase({ stageId: INSPECT_STAGE, branch: state.pull.headRef, rebase: false }, `fetch the pull request's head branch ${state.pull.headRef}`);
    case "base-refresh":
      return refreshBase({ stageId: INSPECT_STAGE, ...(ctx.rehearsal ? {} : { branch: state.pull.baseRef }), rebase: false }, `fetch the base branch ${state.pull.baseRef} to see where the head stands against it`);
    case "status":
      return send(view, gitJob(INSPECT_STAGE, "Where the pull request's head stands against its base", COMMAND.status, STATUS_SCRIPT, [state.base.payload.head, state.pull.headSha], { resultSchema: INSPECT_CONTRACT }), `compare ${short(state.pull.headSha)} with ${state.pull.baseRef} at ${short(state.base.payload.head)}`);
    case "failed":
      return failedStop(state, "pull request cannot be inspected");
    case "done":
      return validate({ stageId: INSPECT_STAGE }, `validate Inspect: ${state.reason}`);
  }
}

/** A job of the node that failed outright (an unserved executor, a crash) since the operator's latest resume, before anything after it. */
function lastJobFailure(view: RunView, stageId: string): GraphDecision | undefined {
  const last = view.evidence.at(-1);
  if (last === undefined) return undefined;
  const failure = executorFailureOf(last);
  if (failure === undefined || failure.stageId !== stageId || isStaleFailure(last, view)) return undefined;
  // Command jobs report their commands' exits as evidence of their own; the graph reads those. A job with nothing else to read is a failure here.
  const sameOp = view.evidence.filter((e) => e !== last && (e.payload as { producer?: { operationId?: string } } | undefined)?.producer?.operationId === failure.operationId);
  if (sameOp.length > 0) return undefined;
  return supervise({ reason: `a ${stageId} job failed: ${clip(failure.summary, 600)}`, evidenceRefs: [last.ref] }, `escalate a failed ${stageId} job`);
}

// ---------------------------------------------------------------------------
// Integrate

function integrate(ctx: Context, pull: PullSnapshot): GraphDecision {
  const { view } = ctx;
  const failed = lastJobFailure(view, INTEGRATE_STAGE);
  if (failed !== undefined) return failed;
  const state = integration(view.evidence, pull, ctx.profile, view.candidateDigest, (record) => isStaleFailure(record, view), !ctx.rehearsal);
  const refresh = (reason: string, rebase: boolean): GraphDecision => refreshBase({ stageId: INTEGRATE_STAGE, ...(ctx.rehearsal ? {} : { branch: pull.baseRef }), rebase }, rebase ? reason : `${reason}; the base moved its bound of times this run, so only report where it stands`);
  switch (state.kind) {
    case "head-refresh":
      return refreshBase({ stageId: INTEGRATE_STAGE, ...headFetch(pull), rebase: false }, `fetch the pull request's ${headName(pull)} to carry it onto ${pull.baseRef}`);
    case "refresh":
      return refresh(state.reason, state.rebase);
    case "apply":
      return send(
        view,
        gitJob(INTEGRATE_STAGE, `Carry pull request #${pull.number} onto ${pull.baseRef}`, COMMAND.apply, APPLY_SCRIPT, [state.base, pull.headSha, String(DIFF_BUDGET), ctx.profile.fix.changelog?.path ?? "", "--", ...ctx.profile.fix.testPaths.suffixes], { readOnly: false, writeScope: ["."] }),
        `carry ${short(pull.headSha)} onto ${pull.baseRef} at ${short(state.base)}`,
      );
    case "failed":
      return failedStop(state, "pull request cannot be integrated");
    case "changelog":
      if (state.step.kind === "observe") return observe({ paths: [ctx.profile.fix.changelog!.path] }, state.step.reason);
      return send(view, changelogJob(ctx.profile.fix.changelog!.path, state.step.command), state.step.reason);
    case "changelog-failed":
      return stop(
        {
          needs: "decision", reason: "changelog check fails on the rebased pull request",
          blocker: clip(`${state.reason}. The rebase put the changelog's entries where the check does not accept them. Nothing was pushed: ${pull.headRef} still points at ${short(pull.headSha)}. The rebased change is in the run's worktree. Fix the changelog in the pull request and push it yourself, or resume once the cause is fixed.`, 3_500),
          evidenceRefs: state.refs.slice(-10),
          retryable: false,
        },
        "stop: the changelog check fails on the rebased pull request",
      );
    case "held":
      return validate({ stageId: INTEGRATE_STAGE }, `validate Integrate: ${state.reason}; it holds`);
    case "conflicts":
      return resolve(ctx, pull, state.carry, state.conflicted, (reason) => refresh(reason, state.rebase), state.changelog);
    case "done":
      return validate({ stageId: INTEGRATE_STAGE }, `validate Integrate: ${state.reason}`);
  }
}

/** The job that writes the changelog's deterministic merge: one command, writing only the changelog. */
function changelogJob(path: string, command: { id: string; argv: string[] }): JobSpec {
  return { stageId: INTEGRATE_STAGE, kind: "command", purpose: "work", readOnly: false, writeScope: [path], instruction: `Write ${path} as its deterministic merge`, input: { commands: [{ ...command, timeoutMs: 60_000 }] } };
}

/**
 * What a carry-over left conflicted: a resolver (a fresh session on the issue-fix profile's implementer harness, writing
 * only the conflicted files) resolves it as the implementer would; the files are observed for markers; once none is
 * left and the resolver said resolved, the base is refreshed again. A resolver that cannot resolve it with confidence,
 * markers left after `MAX_RESOLUTIONS` resolvers, or more conflicted files than a resolver is handed, ask the operator.
 */
function resolve(ctx: Context, pull: PullSnapshot, carry: Carry, conflicted: string[], refresh: (reason: string) => GraphDecision, changelog?: string): GraphDecision {
  const { view, profile } = ctx;
  const where = `${pull.baseRef} at ${short(carry.base)}`;
  if (carry.source.conflictTotal > carry.source.conflicts.length || carry.source.conflictTotal > MAX_CONFLICTS) {
    return question(ctx, pull, carry, `Rebasing pull request #${pull.number} onto ${where} conflicts in ${carry.source.conflictTotal} files, more than the ${carry.source.conflicts.length} the graph hands a resolver. How should it be rebased?`);
  }
  const resolvers = agentRuns(view.evidence.slice(carry.index + 1), RESOLUTION_CONTRACT);
  const last = resolvers.at(-1);
  const answer = last === undefined ? undefined : last.status === "completed" ? parseResolution(last.output) : { problem: `the resolver did not finish (${last.status})` };
  if (answer !== undefined && !("problem" in answer) && answer.status === "unresolvable") {
    return question(ctx, pull, carry, `Rebasing pull request #${pull.number} onto ${where} conflicts in ${conflicted.join(", ")}, and the resolver could not resolve it with confidence: ${answer.question ?? answer.summary}`, [last!.record.ref]);
  }
  const resolver = (retry?: string[]): GraphDecision => {
    if (view.budgets.agentInvocations <= 0) return stop({ reason: "budgets exhausted", blocker: "no agent invocations left for the conflict resolver", retryable: false }, "cannot resolve the conflicts");
    const assignment = resolutionAssignment({
      intro: `You work in ${profile.fix.project}. The change below is pull request #${pull.number} (${pull.title}), which was written on ${short(carry.previous)}; since then ${sourceName(carry.source)} moved to ${short(carry.base)}, and the run carried the pull request's change onto it.`,
      refresh: { ...carry.source, conflicts: carry.source.conflicts.filter((c) => conflicted.includes(c.path)), conflictTotal: carry.source.conflictTotal - carry.source.conflicts.filter((c) => !conflicted.includes(c.path)).length },
      about: [
        "The pull request's description:",
        clip(pull.title, 300),
        "",
        describedBody(pull.body, 4_000, pull.bodyCut),
        ...(changelog !== undefined ? ["", `The changelog's conflict is yours too: ${changelog}. Keep every entry both sides added, once each, in the current (first) release section.`] : []),
      ],
      ...(retry !== undefined ? { retry } : {}),
    });
    const job: JobSpec = {
      stageId: INTEGRATE_STAGE,
      kind: "agent",
      purpose: "work",
      instruction: "Resolve the conflicts of rebasing the pull request",
      resultSchema: RESOLUTION_CONTRACT,
      writeScope: conflicted,
      executor: CODING_AGENT,
      input: { assignment, harness: profile.fix.roles.implementer },
      ...(profile.fix.agent?.timeoutMs !== undefined ? { timeoutMs: profile.fix.agent.timeoutMs } : {}),
    };
    return send(view, job, `resolve the conflicts of rebasing onto ${where} (${conflicted.join(", ")})${retry !== undefined ? `, attempt ${resolvers.length + 1} of ${MAX_RESOLUTIONS}` : ""}`);
  };
  if (last === undefined) return resolver();
  const seen = conflicted.map((p) => observedFile(view.evidence, p, view.candidateDigest));
  if (seen.some((f) => f === undefined)) return observe({ paths: conflicted }, "observe the files the rebase left conflicted, on the current change");
  const remaining = conflicted.filter((_, i) => /^(?:<{7}|>{7})(?: |$)/m.test(seen[i]!.bytes));
  const settled = answer !== undefined && !("problem" in answer) && answer.status === "resolved";
  if (remaining.length === 0 && settled) return refresh("the rebase's conflicts are resolved: refresh the base again so the change sits on its current head");
  const why = [
    ...(remaining.length > 0 ? [`${remaining.join(", ")} still hold${remaining.length === 1 ? "s" : ""} conflict markers`] : []),
    ...(answer !== undefined && "problem" in answer ? [answer.problem] : []),
  ];
  if (resolvers.length < MAX_RESOLUTIONS) return resolver(why);
  return question(ctx, pull, carry, `Rebasing pull request #${pull.number} onto ${where} left conflicts in ${conflicted.join(", ")} that ${MAX_RESOLUTIONS} resolvers did not settle (${why.join("; ")}). How should it be rebased?`, [last.record.ref]);
}

/** The operator decides a rebase the graph cannot settle: the formal question `integration-conflict`, as issue-fix's Integrate asks it. */
function question(ctx: Context, pull: PullSnapshot, carry: Carry, text: string, refs: string[] = []): GraphDecision {
  const blocker = [
    text,
    "",
    `The pull request's change moved from ${short(carry.previous)} onto ${short(carry.base)} (${sourceName(carry.source)}); the commits it brought:`,
    ...incomingLines(carry.source).map((l) => `- ${l}`),
    "",
    `The run's worktree holds the change carried onto the new base, with conflict markers in the files named. Nothing was pushed: ${pull.headRef} still points at ${short(pull.headSha)}. Answer with how to resolve them, or decline and rebase the pull request yourself.`,
  ].join("\n");
  return stop(
    { reason: "rebase needs the maintainer", blocker, evidenceRefs: [carry.record.ref, ...refs].slice(-10), retryable: false, question: { id: INTEGRATION_QUESTION, text: clip(text, 1_900) } },
    `stop: rebasing #${pull.number} onto ${pull.baseRef} needs the maintainer`,
  );
}

// ---------------------------------------------------------------------------
// Check

function checkJob(ctx: Context, job: CheckJob): JobSpec {
  return {
    stageId: CHECK_STAGE,
    kind: "command",
    purpose: "check",
    readOnly: true,
    instruction: job.instruction,
    checkout: { from: "candidate" },
    input: { commands: job.commands, continueOnFailure: true, ...(job.tier === "final" ? { env: { [RUN_ID_ENV]: ctx.view.runId } } : {}) },
  };
}

function check(ctx: Context, pull: PullSnapshot): GraphDecision {
  const { view, profile } = ctx;
  const failed = lastJobFailure(view, CHECK_STAGE);
  if (failed !== undefined) return failed;
  const state = checking(view.evidence, [], profile, pull, view.candidateDigest);
  switch (state.kind) {
    case "run": {
      const tests = state.job.tier === "first" && state.tests.length > 0 ? `; the pull request's tests ${state.tests.map((t) => t.name).join(", ")}` : "";
      return send(view, checkJob(ctx, state.job), `${state.job.instruction.toLowerCase()}${tests}`);
    }
    case "failed": {
      // A failure the operator's latest resume predates runs its tier once more (an environment the operator fixed).
      if (state.failures.every((f) => isStaleFailure(f.run.record, view))) return send(view, checkJob(ctx, state.job), `${state.job.instruction.toLowerCase()} again: they failed before the operator's resume`);
      const lines = state.failures.map((f) => `- ${f.problem}${f.run.command.stderrTail.trim() !== "" || f.run.command.stdoutTail.trim() !== "" ? `:\n${clip([f.run.command.stderrTail, f.run.command.stdoutTail].filter((t) => t.trim() !== "").join("\n").slice(-1_200), 1_200)}` : ""}`);
      const blocker = [
        `The checks fail on pull request #${pull.number} rebased onto ${pull.baseRef}: the rebase is clean as text but not as code, or a check is broken. Nothing was pushed: ${pull.headRef} still points at ${short(pull.headSha)}.`,
        ...lines,
        `The rebased change is in the run's worktree. Fix the pull request (or the check) and push it yourself, or resume once the cause is fixed.`,
      ].join("\n");
      return stop({ needs: "decision", reason: "checks fail on the rebased pull request", blocker: clip(blocker, 3_500), evidenceRefs: state.failures.map((f) => f.run.record.ref).slice(-10), retryable: false }, `stop: ${state.failures.length} check(s) fail on the rebased pull request`);
    }
    case "done":
      return validate({ stageId: CHECK_STAGE }, `validate Check: ${state.ran.length} check(s) passed on the rebased change${state.tests.length > 0 ? `, the pull request's tests ${state.tests.map((t) => t.name).join(", ")} among them` : ""}`);
  }
}

// ---------------------------------------------------------------------------
// Push

/** An executor's grant as the runner reports it: served and its write effect granted, or not; undefined when the view has no catalog. */
function executorGranted(view: RunView, id: string): boolean | undefined {
  if (view.executors === undefined) return undefined;
  const found = view.executors.find((e) => e.id === id);
  return found !== undefined && found.effectGranted !== false;
}
const pushGranted = (view: RunView): boolean | undefined => executorGranted(view, PUSH_BRANCH.id);

function push(ctx: Context, pull: PullSnapshot): GraphDecision {
  const { view, profile } = ctx;
  const state = pushing(view.evidence, pull, view.candidateDigest, (record) => isStaleFailure(record, view));
  const branchPrefix = `${ctx.rehearsal ? `${rehearsalBranchScope(view.runId)}/` : ""}pr-maintain/${pull.number}`;
  switch (state.kind) {
    case "compose": {
      // The committer date is the run's latest base refresh's, so a retry composes the very same commits.
      const when = refreshInstant(view) ?? "2000-01-01T00:00:00Z";
      return send(view, gitJob(PUSH_STAGE, "Compose the commits to push", COMMAND.compose, COMPOSE_SCRIPT, [state.base, pull.headSha, when, branchPrefix, clip(pull.title, 200) || `Pull request #${pull.number}`]), `compose the rebased commits on ${pull.baseRef} at ${short(state.base)}`);
    }
    case "failed":
      return failedStop(state, "rebased commits cannot be composed");
    case "queued":
    case "done":
      return validate({ stageId: PUSH_STAGE }, `validate Push: ${state.reason}`);
    case "push": {
      const { compose, last } = state;
      const manual = `git push --force-with-lease=refs/heads/${pull.headRef}:${pull.headSha} <remote of ${pull.headRepository ?? `${profile.owner}/${profile.repo}`}> ${compose.commit}:refs/heads/${pull.headRef}`;
      const notEnabled = (detail: string): GraphDecision =>
        stop(
          {
            needs: "authority", reason: "pushing not enabled",
            blocker: `Rebased and checked; pushing is not enabled (${detail}). The rebased pull request is the local branch ${compose.branch} (${compose.commit.slice(0, 12)}, ${compose.mode === "replayed" ? `the ${compose.prCommits} commit(s) replayed` : "one commit"}) in the repository the run worked on. Set the runner config's github.pushTokenEnv and resume to push, or push it yourself: ${manual}`,
            retryable: false,
          },
          "stop before pushing: pushing is not enabled",
        );
      if (pushGranted(view) === false) return notEnabled("the runner config sets no github.pushTokenEnv, so graphloom.github/push-branch may not write");
      if (last !== undefined && !isStaleFailure(last.record, view)) {
        if (/github\.pushTokenEnv|does not serve executor|github-push credential/.test(last.summary)) return notEnabled(clip(last.summary, 300));
        if (last.outcome === "ambiguous" || last.outcome === "failed") {
          if (state.attempts >= MAX_PUSH_ATTEMPTS) {
            return stop({ needs: "environment", reason: "push outcome unknown", blocker: `pushing ${compose.commit.slice(0, 12)} to ${pull.headRef} failed or its outcome stayed unknown ${state.attempts} times: ${clip(last.summary, 600)}. A resume reads the remote head first, then pushes only with the lease ${short(pull.headSha)}.`, evidenceRefs: [last.record.ref], retryable: true }, "stop: push outcome unknown");
          }
        } else if (last.outcome !== "pushed" && last.outcome !== "reconciled" && last.outcome !== "lease-lost") {
          return stop({ needs: "authority", reason: "push refused", blocker: `pushing ${compose.commit.slice(0, 12)} to ${pull.headRef} was refused (${last.outcome}): ${clip(last.summary, 1_200)}. Nothing was pushed. Push it yourself if it should be: ${manual}`, evidenceRefs: [last.record.ref], retryable: false }, "stop: the push was refused");
        }
      }
      // With the merge queue (§19.6) the queue is read right before each push: GitHub would merge the queued head without the push. An entry is `queued` above.
      if (queueMode(profile.maintain)) {
        const queue = queueRead(view.evidence, pull.number, PUSH_STAGE, (record) => isStaleFailure(record, view), state.since);
        if (queue.kind === "none") return sendJob(view, queueReadJob(profile, pull, PUSH_STAGE, `read whether pull request #${pull.number} is in the merge queue right before pushing to ${pull.headRef}`));
        if (queue.kind === "failed") return queueUnread(`the rebased pull request #${pull.number} was not pushed: ${queue.reason}`, queue.refs);
      }
      return send(
        view,
        {
          stageId: PUSH_STAGE,
          kind: "command",
          purpose: "diagnostic",
          effect: "write",
          instruction: `Push the rebased pull request #${pull.number} to ${pull.headRef}`,
          executor: PUSH_BRANCH,
          input: { owner: profile.owner, repo: profile.repo, number: pull.number, headRef: pull.headRef, expectedHead: pull.headSha, commit: compose.commit, idempotencyKey: `push-${compose.commit.slice(0, 12)}` },
        },
        `push ${short(compose.commit)} to ${pull.headRef} with the lease ${short(pull.headSha)}`,
      );
    }
  }
}

/** The branch may be written only when it is known that no merge queue entry is of it; a resume reads again. */
const queueUnread = (reason: string, refs: string[]): GraphDecision => stop({ needs: "environment", reason: "merge queue cannot be read", blocker: `${reason}. A push to a queued pull request is left out of its merge, so nothing is written until the queue is read. A resume reads it again.`, evidenceRefs: refs.slice(-10), retryable: true }, "stop: the merge queue cannot be read before writing to the branch");

// ---------------------------------------------------------------------------
// The contributor loop (docs/design-pr-maintain.md §13): Describe, then Update, Approve or Hold

/** A GitHub job of the contributor loop's nodes. */
function sendJob(view: RunView, job: NextJob): GraphDecision {
  return send(
    view,
    { stageId: job.stageId, kind: "command", purpose: "diagnostic", readOnly: job.effect === "read", effect: job.effect, instruction: job.summary.charAt(0).toUpperCase() + job.summary.slice(1), executor: { id: job.executorId, version: "1" }, input: job.input, ...(job.onFailure !== undefined ? { onFailure: job.onFailure } : {}), ...(job.timeoutMs !== undefined ? { timeoutMs: job.timeoutMs } : {}) },
    job.summary,
  );
}

/**
 * Describe's classifier: a read-only agent job with no GitHub token, in a confined sandbox (home hidden, no write scope),
 * which reads the assignment only. A definite failure comes back to Describe (`onFailure: "return"`), which records it and goes on.
 */
function classifyJob(view: RunView, r: ClassifyRequest, contract: string = CLASSIFY_CONTRACT, instruction = "Choose the pull request's kind label"): GraphDecision {
  return send(
    view,
    {
      stageId: r.stageId,
      kind: "agent",
      purpose: "diagnostic",
      readOnly: true,
      instruction,
      resultSchema: contract,
      executor: CODING_AGENT,
      input: { assignment: r.assignment, harness: r.harness, ...(r.harnessOptions !== undefined ? { harnessOptions: r.harnessOptions } : {}) },
      confinement: { kind: "bwrap", network: true, mask: [], binds: [] },
      onFailure: "return",
      ...(r.timeoutMs !== undefined ? { timeoutMs: r.timeoutMs } : {}),
    },
    r.summary,
  );
}

function contributor(ctx: Context, pull: PullSnapshot): GraphDecision {
  const { view, profile } = ctx;
  // A failure the operator's latest resume predates runs again, but only in a node not yet accepted: an accepted node's
  // result (a failure it recorded and went on from included) stands, as its validator judged it.
  const staleUnless = (stageId: string) => (record: EvidenceRecord): boolean => !accepted(view, stageId) && isStaleFailure(record, view);
  const described = describing(view.evidence, pull, profile, staleUnless(DESCRIBE_STAGE));
  if (!accepted(view, DESCRIBE_STAGE)) {
    if (described.kind === "job") return sendJob(view, described.job);
    if (described.kind === "classify") return classifyJob(view, described.request);
    return validate({ stageId: DESCRIBE_STAGE }, `validate Describe: ${described.reason}`);
  }
  if (described.kind !== "done") return supervise({ reason: "Describe is accepted, but its evidence no longer reads back" }, "escalate a Describe that does not read back");
  const told = (summary: string): string => `${summary}. ${described.reason}`;
  // A re-review check the loop listed (§16): when Describe finds no other work due, Re-review decides; otherwise that work comes
  // first, and the loop lists the pull request again at its next head.
  if (ctx.ref.reReview === true && (profile.maintain.route?.reReview?.enabled === true || profile.maintain.route?.advance?.enabled === true) && described.route === "approve") return rereview(ctx, pull, told, staleUnless(REREVIEW_STAGE));
  // A re-approval check the loop listed (§14.6): the same, for a dismissed approval; Describe's other work comes first (route is then not approve/end).
  if (ctx.ref.reApproval === true && reapprovalOn(profile) && (described.route === "approve" || described.route === "end")) return reapprove(ctx, pull, told, staleUnless(REAPPROVE_STAGE));
  switch (described.route) {
    case "end":
      if (profile.maintain.route?.enabled === true) return route(ctx, pull, told, staleUnless(ROUTE_STAGE));
      return complete(OUTCOME.documentsOnly, told(`pull request #${pull.number} changes documents only: labelled, nothing else to do`), described.refs);
    case "queued":
      return complete(described.queuedHere === true ? OUTCOME.queued : OUTCOME.mergeWaiting, described.reason, described.refs);
    case "hold":
      return hold(ctx, pull, described.hold!, told);
    case "update": {
      const state = updating(view.evidence, pull, profile, staleUnless(UPDATE_STAGE), executorGranted(view, UPDATE_PULL_BRANCH.id) !== false);
      if (!accepted(view, UPDATE_STAGE)) {
        if (state.kind === "job") return sendJob(view, state.job);
        if (state.kind === "failed" && state.unread === true) return queueUnread(state.reason, state.refs);
        if (state.kind === "failed") return stop({ needs: "environment", reason: "update outcome unknown", blocker: `${state.reason}. A resume tries again: the executor reads the head first, so an update that went through is not made twice.`, evidenceRefs: state.refs, retryable: true }, "stop: the branch update's outcome is unknown");
        return validate({ stageId: UPDATE_STAGE }, `validate Update: ${state.reason}`);
      }
      if (state.kind === "done" && state.outcome === "updated" && state.newHead !== undefined) {
        // GitHub made a new head: Approve goes on with it in this run (§13.7), so the new head's runs do not wait for another tick,
        // but under `update.scope: "all"` only where the maintainer's approval is in force (§13.4).
        return approve(ctx, { ...pull, headSha: state.newHead }, (summary) => told(`${state.reason}. ${summary}`), staleUnless, true, state.refs, OUTCOME.updated, { path: "update", approval: described.approval });
      }
      if (state.kind === "done") return complete(state.outcome === "updated" ? OUTCOME.updated : state.outcome === "queued" ? OUTCOME.queued : OUTCOME.superseded, told(state.reason), state.refs);
      // GitHub's branch update reports a conflict (its merge state was not yet computed when the pull request was read): when the
      // conflict can only be the changelog's, the run goes on to Integrate, as for a conflict Inspect already saw (§13.5).
      if (state.kind === "hold" && state.hold.id === "update-conflict" && described.changelogConflict) return integrateAndPush(ctx, pull, described.approval, told, staleUnless);
      if (state.kind === "hold") return hold(ctx, pull, state.hold, told);
      return supervise({ reason: "Update is accepted, but its evidence no longer reads back" }, "escalate an Update that does not read back");
    }
    case "integrate":
      return integrateAndPush(ctx, pull, described.approval, told, staleUnless);
    case "merge": {
      // Merge (docs/design-pr-maintain.md §14): every condition read again, the message composed, the squash merge bound to the head.
      // With `merge.via: "queue"` (§19) the same conditions, and the pull request is added to the merge queue instead.
      const viaQueue = queueMode(profile.maintain);
      let again: { removal: string } | undefined;
      let tell = told;
      if (removalToJudge(view.evidence, pull, profile)) {
        const judged = triageRemoval(ctx, pull, told, staleUnless);
        if ("decision" in judged) return judged.decision;
        again = judged;
        tell = (summary) => told(`${judged.reason}. ${summary}`);
      }
      const state = merging(view.evidence, pull, profile, staleUnless(MERGE_STAGE), executorGranted(view, viaQueue ? ENQUEUE_PULL_REQUEST.id : MERGE_PULL_REQUEST.id) !== false, again);
      if (!accepted(view, MERGE_STAGE)) {
        if (state.kind === "job") return sendJob(view, state.job);
        if (state.kind === "summarize") return classifyJob(view, state.request satisfies SummarizeRequest, COMMIT_MESSAGE_CONTRACT, "Write the squash commit's subject and body");
        if (state.kind === "failed" && viaQueue) return stop({ needs: "environment", reason: "merge queue outcome unknown", blocker: `${state.reason}. A resume judges the pull request again and reads the queue first, so it is not added twice.`, evidenceRefs: state.refs, retryable: true }, "stop: whether the pull request was added to the merge queue is unknown");
        if (state.kind === "failed") return stop({ needs: "environment", reason: "merge outcome unknown", blocker: `${state.reason}. A resume tries again: the executor reads the pull request first, so a merge that went through is not made twice.`, evidenceRefs: state.refs, retryable: true }, "stop: a merge's outcome is unknown");
        return validate({ stageId: MERGE_STAGE }, `validate Merge: ${state.reason}`);
      }
      if (state.kind === "done") return complete(state.outcome === "merged" ? OUTCOME.merged : state.outcome === "queued" ? OUTCOME.queued : state.outcome === "queue-dry-run" ? OUTCOME.queueDryRun : state.outcome === "merge-ready" ? OUTCOME.mergeReady : state.outcome === "merge-dry-run" ? OUTCOME.mergeDryRun : state.outcome === "superseded" ? OUTCOME.superseded : OUTCOME.mergeWaiting, tell(state.reason), state.refs);
      return supervise({ reason: "Merge is accepted, but its evidence no longer reads back" }, "escalate a Merge that does not read back");
    }
    case "approve": {
      // `update.scope: "all"` and `ci.approveWhen: "approved"` are the maintainer's rule: CI is approved only for a pull request the maintainer approved (§13.4, §21).
      const gate = approvalGate(view.evidence, pull, profile, "plain", described.approval);
      if (gate.kind === "closed") {
        const why = `CI not approved: no maintainer approval (${gate.text})`;
        if (profile.maintain.route?.enabled === true) return routeOrTriage(ctx, pull, (summary) => told(`${why}. ${summary}`), staleUnless);
        return complete(OUTCOME.nothingToApprove, told(why), described.refs);
      }
      return approve(ctx, pull, told, staleUnless, false);
    }
  }
}

/**
 * A changelog-only conflict (docs/design-pr-maintain.md §13.5): Integrate merges it deterministically and checks it, then
 * Push; no local check, no resolver. Anything else holds. A pushed head goes on to Approve in this run (§13.7) when the
 * maintainer's approval is in force (§13.4); without it the run ends `pushed`, CI not approved.
 */
function integrateAndPush(ctx: Context, pull: PullSnapshot, approval: ApprovalState, told: (summary: string) => string, staleUnless: (stageId: string) => (record: EvidenceRecord) => boolean): GraphDecision {
  const { view, profile } = ctx;
  const state = integration(view.evidence, pull, profile, view.candidateDigest, staleUnless(INTEGRATE_STAGE), !ctx.rehearsal);
  if (!accepted(view, INTEGRATE_STAGE)) return integrate(ctx, pull);
  if (state.kind === "held") return hold(ctx, pull, state.hold, told);
  if (state.kind !== "done") return supervise({ reason: "Integrate is accepted, but its evidence no longer reads back" }, "escalate an Integrate that does not read back");
  const pushed = pushing(view.evidence, pull, view.candidateDigest, staleUnless(PUSH_STAGE));
  const held = pushHold(pushed, pull, pushGranted(view) !== false);
  if (!accepted(view, PUSH_STAGE)) {
    if (held !== undefined) return validate({ stageId: PUSH_STAGE }, `validate Push: ${held.reason}; it holds`);
    return push(ctx, pull);
  }
  if (held !== undefined) return hold(ctx, pull, held, told);
  if (pushed.kind === "queued") return complete(OUTCOME.queued, told(pushed.reason), pushed.refs);
  if (pushed.kind !== "done") return supervise({ reason: "Push is accepted, but its evidence no longer shows the push" }, "escalate a Push that does not read back");
  const summary = told(`${pushed.reason}; rebased onto ${pull.baseRef}, its changelog's conflict merged deterministically${state.changelog !== undefined ? ` (${state.changelog})` : ""}`);
  if (pushed.outcome !== "pushed") return complete(OUTCOME.superseded, summary, [pushed.result.record.ref]);
  const after = pushedPull(view.evidence, pull, view.candidateDigest);
  if (after === undefined) return supervise({ reason: "Push is accepted, but its evidence no longer shows the pushed head" }, "escalate a Push that does not read back");
  const approveAfter = (before: string[], lead: string, now: ApprovalState = approval): GraphDecision => approve(ctx, after, (text) => `${lead}. ${text}`, staleUnless, true, [pushed.result.record.ref, ...before], OUTCOME.pushed, { path: "push", approval: now });
  // The push replaced the head, which the repository may answer by dismissing the maintainer's approval: with merge.reapproveAfterUpdate
  // Re-approval reads the reviews again, and approves the pushed head when the change is the one a person approved (§14.6), before CI is approved.
  if (reapprovalOn(profile)) return reapprove(ctx, after, (text) => `${summary}. ${text}`, staleUnless(REAPPROVE_STAGE), (state) => approveAfter(state.refs, `${summary}. ${state.reason}`, state.outcome === "reapproved" ? { inForce: true, read: true, text: "the maintainer's approval was re-approved after the push" } : approval));
  return approveAfter([], summary);
}

/** Whether the profile asks for automatic re-approval (merge.reapproveAfterUpdate) and names the maintainer whose approval it restores. */
const reapprovalOn = (profile: Profile): boolean => profile.maintain.merge?.reapproveAfterUpdate === true && profile.maintain.loop?.author !== undefined;

/**
 * Re-approval (docs/design-pr-maintain.md §14.6): the gates, read from GitHub, then one guarded approving review. Ends the run
 * `reapproved` or `not-reapproved` (the reason says which gate), or, after the changelog merge's push, hands over to Approve.
 */
function reapprove(ctx: Context, pull: PullSnapshot, told: (summary: string) => string, stale: (record: EvidenceRecord) => boolean, then?: (state: { outcome: ReapproveOutcome; reason: string; refs: string[] }) => GraphDecision): GraphDecision {
  const { view, profile } = ctx;
  const state = reapproving(view.evidence, pull, profile, stale, executorGranted(view, APPROVE_PULL.id) !== false);
  if (!accepted(view, REAPPROVE_STAGE)) {
    if (state.kind === "job") return sendJob(view, state.job);
    if (state.kind === "not-enabled") return stop({ needs: "authority", reason: "re-approval not enabled", blocker: `${state.reason}. Set the runner config's github.approveTokenEnv and resume to approve it, or approve it yourself.`, evidenceRefs: state.refs.slice(-10), retryable: false }, "stop: the re-approval is due and the runner does not grant its write");
    if (state.kind === "refused") return stop({ needs: "authority", reason: "re-approval refused", blocker: `${state.reason}. Nothing was approved; approve it yourself if it should be.`, evidenceRefs: state.refs.slice(-10), retryable: false }, "stop: GitHub refused the re-approval");
    if (state.kind === "failed") return stop({ needs: "environment", reason: "re-approval outcome unknown", blocker: `${state.reason}. A resume tries again: the executor reads the reviews first, so an approval that went through is not made twice.`, evidenceRefs: state.refs.slice(-10), retryable: true }, "stop: a re-approval's outcome is unknown");
    return validate({ stageId: REAPPROVE_STAGE }, `validate Re-approval: ${state.reason}`);
  }
  if (state.kind !== "done") return supervise({ reason: "Re-approval is accepted, but its evidence no longer reads back" }, "escalate a Re-approval that does not read back");
  if (then !== undefined && state.outcome !== "superseded") return then(state);
  return complete(state.outcome === "reapproved" ? OUTCOME.reapproved : state.outcome === "superseded" ? OUTCOME.superseded : OUTCOME.notReapproved, told(state.reason), state.refs);
}

/**
 * Approve (docs/design-pr-maintain.md §13.7): approve the head's waiting runs only when every condition of the trust
 * policy holds; the first that fails holds the pull request, named. `afterUpdate`: the head is the one Update (or Push) just
 * made, its runs are waited for, and a run with none of them waiting ends as the update or push did, `noRuns` (no Route); so
 * does one whose approval the branch write lost (`gate`), once Approve is accepted on the reviews it read again.
 */
function approve(ctx: Context, pull: PullSnapshot, told: (summary: string) => string, staleUnless: (stageId: string) => (record: EvidenceRecord) => boolean, afterUpdate: boolean, before: string[] = [], noRuns: string = OUTCOME.updated, gate?: { path: ApprovePath; approval: ApprovalState }): GraphDecision {
  const { view, profile } = ctx;
  // After a branch write, CI is approved only where the maintainer's approval is in force (§13.4), read again at Approve time.
  if (gate !== undefined) {
    const g = approvalGate(view.evidence, pull, profile, gate.path, gate.approval, staleUnless(APPROVE_STAGE));
    if (g.kind === "job") return sendJob(view, g.job);
    if (g.kind === "closed") {
      const why = `CI not approved: no maintainer approval (${g.text})`;
      // The reviews were read in Approve, which entered the node: not approving is Approve's own outcome, validated before the run ends (#578).
      if (g.refs.length > 0 && !accepted(view, APPROVE_STAGE)) return validate({ stageId: APPROVE_STAGE }, `validate Approve: ${why}`);
      return complete(noRuns, told(why), [...before, ...g.refs]);
    }
  }
  const state = approving(view.evidence, pull, profile, staleUnless(APPROVE_STAGE), executorGranted(view, APPROVE_WORKFLOW_RUN.id) !== false, afterUpdate, { update: executorGranted(view, UPDATE_PULL_BRANCH.id) !== false, approve: executorGranted(view, APPROVE_PULL.id) !== false });
  if (!accepted(view, APPROVE_STAGE)) {
    if (state.kind === "job") return sendJob(view, state.job);
    if (state.kind === "failed") return stop({ needs: "environment", reason: "approval outcome unknown", blocker: `${state.reason}. A resume tries again: the executor reads GitHub first, so a write that went through is not made twice.`, evidenceRefs: state.refs, retryable: true }, "stop: an approval's outcome is unknown");
    return validate({ stageId: APPROVE_STAGE }, `validate Approve: ${state.reason}`);
  }
  // A fresh run's update gave it a new head (§22.2), which is not the one Describe judged: it is not routed in this run.
  if (state.kind === "done" && state.fresh === true && (state.outcome === "nothing-to-approve" || state.outcome === "no-runs")) return complete(OUTCOME.updated, told(state.reason), [...before, ...state.refs]);
  // Nothing waits for approval: the pull request is prepared, so it goes on to Route (§15) when routing is on.
  if (!afterUpdate && state.kind === "done" && state.outcome === "nothing-to-approve" && profile.maintain.route?.enabled === true) return routeOrTriage(ctx, pull, told, staleUnless);
  if (state.kind === "done" && state.outcome === "no-runs") return complete(noRuns, told(state.reason), [...before, ...state.refs]);
  if (state.kind === "done") return complete(state.outcome === "approved" ? OUTCOME.approved : state.outcome === "superseded" ? OUTCOME.superseded : OUTCOME.nothingToApprove, told(state.reason), [...before, ...state.refs]);
  if (state.kind === "hold") return hold(ctx, state.pull ?? pull, state.hold, told);
  return supervise({ reason: "Approve is accepted, but its evidence no longer reads back" }, "escalate an Approve that does not read back");
}

/** Whether ci.triage is on: a red CI is judged before Route's red path (§18). */
const triageOn = (profile: Profile): boolean => profile.maintain.ci?.triage?.enabled === true && profile.maintain.route?.enabled === true;

/**
 * Route for a code change; with ci.triage on, Triage first, which goes on to Route unless it reruns an unrelated failure (§18). With
 * `route.ci: "ignore"` (§21) only an approved head is triaged: before that a red CI, whoever caused it, does not keep it from its review.
 */
function routeOrTriage(ctx: Context, pull: PullSnapshot, told: (summary: string) => string, staleUnless: (stageId: string) => (record: EvidenceRecord) => boolean): GraphDecision {
  const described = describing(ctx.view.evidence, pull, ctx.profile);
  const reviewFirst = ignoresCi(ctx.profile.maintain) && !(described.kind === "done" && described.headApproved);
  if (!triageOn(ctx.profile) || reviewFirst) return route(ctx, pull, told, staleUnless(ROUTE_STAGE));
  return triage(ctx, pull, told, staleUnless);
}

/**
 * CI triage (docs/design-pr-maintain.md §18): a red CI whose failure is not the pull request's has its failed jobs rerun once, with
 * one marker comment; anything else, and a failure that came back the same, goes on to Route's red path unchanged. With
 * `ci.triage.scope: "approved"` (§18.7) an approved pull request never goes on to Route: the run ends here with the reason.
 */
function triage(ctx: Context, pull: PullSnapshot, told: (summary: string) => string, staleUnless: (stageId: string) => (record: EvidenceRecord) => boolean): GraphDecision {
  const { view, profile } = ctx;
  const state = triaging(view.evidence, pull, profile, staleUnless(TRIAGE_STAGE), executorGranted(view, RERUN_FAILED_JOBS.id) !== false);
  if (!accepted(view, TRIAGE_STAGE)) {
    if (state.kind === "job") return sendJob(view, state.job);
    if (state.kind === "not-enabled") return stop({ needs: "authority", reason: "CI rerun not enabled", blocker: `${state.reason}. Set the runner config's github.writeTokenEnv (Actions: write) and resume, or rerun the failed jobs yourself.`, evidenceRefs: state.refs.slice(-10), retryable: false }, "stop: the CI rerun is due and the runner does not grant its write");
    if (state.kind === "refused") return stop({ needs: "authority", reason: "CI rerun refused", blocker: `${state.reason}. Nothing was rerun; rerun it yourself if it should be.`, evidenceRefs: state.refs.slice(-10), retryable: false }, "stop: GitHub refused the CI rerun");
    if (state.kind === "failed") return stop({ needs: "environment", reason: "CI rerun outcome unknown", blocker: `${state.reason}. A resume tries again: the executor reads the run first, so a rerun that went through is not made twice.`, evidenceRefs: state.refs.slice(-10), retryable: true }, "stop: a CI rerun's outcome is unknown");
    return validate({ stageId: TRIAGE_STAGE }, `validate Triage: ${state.reason}`);
  }
  if (state.kind === "route") return route(ctx, pull, (summary) => told(`${state.reason}. ${summary}`), staleUnless(ROUTE_STAGE));
  if (state.kind === "done") return complete(state.outcome === "ci-rerun" ? OUTCOME.ciRerun : state.outcome === "ci-triage-dry-run" ? OUTCOME.ciTriageDryRun : state.outcome === "superseded" ? OUTCOME.superseded : OUTCOME.routeWaiting, told(state.reason), state.refs);
  return supervise({ reason: "Triage is accepted, but its evidence no longer reads back" }, "escalate a Triage that does not read back");
}

/**
 * Triage for a head the merge queue removed because its checks failed there (docs/design-pr-maintain.md §19.5): Merge queues it once
 * more when the failure is not the pull request's; otherwise it goes back to its author here, with one comment and the stage label.
 */
function triageRemoval(ctx: Context, pull: PullSnapshot, told: (summary: string) => string, staleUnless: (stageId: string) => (record: EvidenceRecord) => boolean): { decision: GraphDecision } | { removal: string; reason: string } {
  const { view, profile } = ctx;
  const granted = [CREATE_ISSUE_COMMENT.id, TRANSITION_STAGE_LABEL.id].every((id) => executorGranted(view, id) !== false);
  const state = removalTriaging(view.evidence, pull, profile, staleUnless(TRIAGE_STAGE), granted);
  const decision = (d: GraphDecision): { decision: GraphDecision } => ({ decision: d });
  if (!accepted(view, TRIAGE_STAGE)) {
    if (state.kind === "job") return decision(sendJob(view, state.job));
    if (state.kind === "not-enabled") return decision(stop({ needs: "authority", reason: "returning to the author not enabled", blocker: `${state.reason}. Set the runner config's github.writeTokenEnv and resume, or tell the author yourself.`, evidenceRefs: state.refs.slice(-10), retryable: false }, "stop: the pull request is due back to its author and the runner does not grant the comment and the label"));
    if (state.kind === "failed") return decision(stop({ needs: "environment", reason: "return to the author unfinished", blocker: `${state.reason}. A resume goes on: a comment that went through is found by its marker and not posted twice.`, evidenceRefs: state.refs.slice(-10), retryable: true }, "stop: the pull request could not be returned to its author"));
    return decision(validate({ stageId: TRIAGE_STAGE }, `validate Triage: ${state.reason}`));
  }
  if (state.kind === "requeue") return { removal: state.removal, reason: state.reason };
  if (state.kind === "done") return decision(complete(state.outcome === "queue-returned" ? OUTCOME.queueReturned : state.outcome === "queue-dry-run" ? OUTCOME.queueDryRun : state.outcome === "queued" ? OUTCOME.queued : state.outcome === "superseded" ? OUTCOME.superseded : OUTCOME.mergeWaiting, told(state.reason), state.refs));
  return decision(supervise({ reason: "Triage is accepted, but its evidence no longer reads back" }, "escalate a Triage that does not read back"));
}

/**
 * Route (docs/design-pr-maintain.md §15): the guarded stage transition for a prepared pull request, after Describe
 * (documents-only) or Approve (nothing waits for approval).
 */
function route(ctx: Context, pull: PullSnapshot, told: (summary: string) => string, stale: (record: EvidenceRecord) => boolean): GraphDecision {
  const { view, profile } = ctx;
  // Describe's verdict, read as Route's validator reads it: an approved documents-only pull request comes here by Approve, not by `end`.
  const described = describing(view.evidence, pull, profile);
  const state = routing(view.evidence, pull, profile, described.kind === "done" && described.documentsOnly, stale);
  if (!accepted(view, ROUTE_STAGE)) {
    if (state.kind === "job") return sendJob(view, state.job);
    if (state.kind === "failed") return stop({ needs: "environment", reason: "stage label cannot be moved", blocker: `${state.reason}. A resume tries again: the executor reads the pull request first, so a transition that went through is not made twice.`, evidenceRefs: state.refs.slice(-10), retryable: true }, "stop: routing failed");
    return validate({ stageId: ROUTE_STAGE }, `validate Route: ${state.reason}`);
  }
  if (state.kind === "done") return complete(state.outcome === "routed" ? OUTCOME.routed : state.outcome === "route-dry-run" ? OUTCOME.routeDryRun : state.outcome === "route-moved" ? OUTCOME.routeMoved : state.outcome === "superseded" ? OUTCOME.superseded : OUTCOME.routeWaiting, told(state.reason), state.refs);
  return supervise({ reason: "Route is accepted, but its evidence no longer reads back" }, "escalate a Route that does not read back");
}

/** Re-review (docs/design-pr-maintain.md §16): the deterministic gates, the judge, then one guarded label write. */
function rereview(ctx: Context, pull: PullSnapshot, told: (summary: string) => string, stale: (record: EvidenceRecord) => boolean): GraphDecision {
  const { view, profile } = ctx;
  const state = rereviewing(view.evidence, pull, profile, stale);
  if (!accepted(view, REREVIEW_STAGE)) {
    if (state.kind === "job") return sendJob(view, state.job);
    if (state.kind === "judge") return classifyJob(view, state.request, REREVIEW_CONTRACT, "Judge whether the author answered the review's open items");
    if (state.kind === "failed") return stop({ needs: "environment", reason: "stage label cannot be moved", blocker: `${state.reason}. A resume tries again: the executor reads the pull request first, so a transition that went through is not made twice.`, evidenceRefs: state.refs.slice(-10), retryable: true }, "stop: asking for the re-review failed");
    return validate({ stageId: REREVIEW_STAGE }, `validate Re-review: ${state.reason}`);
  }
  if (state.kind === "done") return complete(state.outcome === "re-review-requested" ? OUTCOME.reReviewRequested : state.outcome === "re-review-dry-run" ? OUTCOME.reReviewDryRun : state.outcome === "advanced" ? OUTCOME.advanced : state.outcome === "advance-dry-run" ? OUTCOME.advanceDryRun : state.outcome === "round-cap" ? OUTCOME.roundCap : state.outcome === "route-moved" ? OUTCOME.routeMoved : state.outcome === "superseded" ? OUTCOME.superseded : OUTCOME.reReviewWaiting, told(state.reason), state.refs);
  return supervise({ reason: "Re-review is accepted, but its evidence no longer reads back" }, "escalate a Re-review that does not read back");
}

/** Hold: one comment naming the reason (no label), then success `held`; the loop goes on and looks again at a new head or base. */
function hold(ctx: Context, pull: PullSnapshot, reason: HoldReason, told: (summary: string) => string): GraphDecision {
  const { view, profile } = ctx;
  const state = holding(view.evidence, pull, profile, reason, (record) => !accepted(view, HOLD_STAGE) && isStaleFailure(record, view));
  if (!accepted(view, HOLD_STAGE)) {
    if (state.kind === "job") return sendJob(view, state.job);
    if (state.kind === "failed") return stop({ needs: "environment", reason: "pull request cannot be held", blocker: `${state.reason}. The pull request should have a comment because ${reason.reason}. A resume tries again.`, evidenceRefs: state.refs, retryable: true }, "stop: the hold cannot be written");
    return validate({ stageId: HOLD_STAGE }, `validate Hold: ${state.reason}`);
  }
  if (state.kind !== "done") return supervise({ reason: "Hold is accepted, but its evidence no longer reads back" }, "escalate a Hold that does not read back");
  return complete(OUTCOME.held, told(state.reason), state.refs);
}

/** When the run's base was last fetched: the committer date of the composed commits. */
function refreshInstant(view: RunView): string | undefined {
  for (const record of [...view.evidence].reverse()) {
    const p = record.payload as { schema?: unknown; stageId?: unknown; fetchedAt?: unknown } | undefined;
    if (p?.schema === "run-base-refresh-v1" && p.stageId === INTEGRATE_STAGE && typeof p.fetchedAt === "string") return p.fetchedAt;
  }
  return undefined;
}

/** Remind (§23): one comment for an author who left a review or a question without an answer, or why none. The run does nothing else. */
function remind(ctx: Context, pull: PullSnapshot, stale: (record: EvidenceRecord) => boolean): GraphDecision {
  const { view, profile } = ctx;
  if (profile.maintain.reminder?.enabled !== true) return stop({ needs: "environment", reason: "incompatible task", blocker: "the request is an author reminder check, and the profile does not set reminder.enabled", retryable: false }, "reject a reminder check the profile does not ask for");
  const state = reminding(view.evidence, pull, profile, stale);
  if (!accepted(view, REMIND_STAGE)) {
    if (state.kind === "job") return sendJob(view, state.job);
    if (state.kind === "judge") return classifyJob(view, state.request, REMINDER_CONTRACT, "Judge whether the maintainer's message asks the author for something");
    if (state.kind === "failed") return stop({ needs: "environment", reason: "author reminder cannot be settled", blocker: `${state.reason}. A resume reads the pull request again first, so a reminder that went through is not posted twice.`, evidenceRefs: state.refs.slice(-10), retryable: true }, "stop: the author reminder could not be settled");
    return validate({ stageId: REMIND_STAGE }, `validate Remind: ${state.reason}`);
  }
  if (state.kind === "done") return complete(state.outcome, state.reason, state.refs);
  return supervise({ reason: "Remind is accepted, but its evidence no longer reads back" }, "escalate a Remind that does not read back");
}
