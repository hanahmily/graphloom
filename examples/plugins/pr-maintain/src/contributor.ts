// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The contributor loop's nodes (docs/design-pr-maintain.md §13): Describe, Update, Approve and Hold, each computed from
 * the evidence alone, so the graph routes on it and the validators judge it the same way. Pure.
 *
 * - **Describe** (§13.3) sets what a maintainer would set by hand, from deterministic sources only: the closing issue's
 *   kind labels through the profile's `routing`, area labels from `areas` globs over the changed files, `documentation`
 *   on a documents-only pull request, and a milestone (the closing issue's, else `milestone.default`) on one that has
 *   none. It only adds, from the repository's existing labels, and never fails the run: its jobs carry
 *   `onFailure: "return"`, so a read or write that fails definitely comes back as the job's result, is recorded, and the
 *   node goes on. A write whose outcome is unknown still goes to recovery: it is reconciled, never guessed.
 * - **Update** (§13.4) has GitHub bring a behind branch up to date (`update-pull-branch`).
 * - A conflicting pull request that changes the profile's changelog, with its head in this repository, goes to Integrate
 *   (flow.ts), which merges a changelog-only conflict deterministically and pushes it; any other conflict holds.
 * - **Approve** (§13.7) approves the head's workflow runs waiting for a maintainer only under the trust policy
 *   (`ci.autoApprove`, `pull_request` runs, trusted workflows provably on GitHub-hosted runners, no protected change,
 *   bound to the head); the first condition that fails holds the pull request, named.
 * - **Hold** writes one comment naming the reason (one per head and reason, by a marker) and no label.
 */
import type { EvidenceRecord } from "@graphloom/sdk";
import {
  CODING_AGENT,
  ADD_LABELS,
  APPROVE_RUNS_JOB_TIMEOUT_MS,
  APPROVE_RUNS_POLL_MS,
  APPROVE_RUNS_WAIT_MS,
  APPROVE_STAGE,
  CREATE_ISSUE_COMMENT,
  DESCRIBE_STAGE,
  DOCUMENTATION_LABEL,
  GET_ISSUE,
  HOLD_STAGE,
  APPROVE_WORKFLOW_RUN,
  GET_FILE,
  GET_PULL,
  LIST_COMMITS,
  LIST_WORKFLOW_RUNS,
  LIST_ISSUE_COMMENTS,
  LIST_LABELS,
  LIST_MILESTONES,
  LIST_PULL_FILES,
  LIST_PULL_REVIEWS,
  MAX_DESCRIBE_FILES,
  REVIEW_PASSED_LABEL,
  UPDATE_ISSUE,
  UPDATE_PULL_BRANCH,
  UPDATE_STAGE,
} from "./constants.js";
import { agentRuns } from "./kit/evidence.js";
import { classifyAssignment, CLASSIFY_CONTRACT, diffText, parseClassification, type DiffFile } from "./classify.js";
import { jobResults, short, withoutRetried, type JobResult, type PullSnapshot } from "./evidence.js";
import { globToRegExp } from "./kit/metrics/generated.js";
import { approvesCiOnApproval, kindLabels, pendingReviewLabel, titleLabels, type MaintainSection, type Profile } from "./profile.js";
import { heldText, queueMode, queueRead, queueReadJob } from "./queue.js";
import { parseTitlePrefix, titleTypeTarget } from "./titlekind.js";
import { diffProblem, judgeWorkflow, MAX_WORKFLOW_DEPTH, MAX_WORKFLOW_FILES, parseWorkflow, type ParsedWorkflow } from "./trust.js";
import type { YamlMap } from "./yaml.js";

/** Whether a recorded failure predates the operator's latest resume, so the step runs again (validators: never). */
export type Stale = (record: EvidenceRecord) => boolean;
const never: Stale = () => false;

/** A job the graph dispatches next: its executor, node, input and what it is for. */
export interface NextJob {
  stageId: string;
  executorId: string;
  effect: "read" | "write";
  input: Record<string, unknown>;
  summary: string;
  /**
   * `return` for Describe's jobs: a definite failure (the executor declared it changed nothing) comes back to the graph
   * as the job's result, which Describe records and goes on from, instead of starting recovery (JobSpec `onFailure`).
   */
  onFailure?: "return";
  /** The job's own wall clock (JobSpec `timeoutMs`), for a job that waits. */
  timeoutMs?: number;
}

/** Why the graph holds a pull request: a short id (the comment marker's) and the reason, in words a contributor reads. */
export interface HoldReason {
  id: string;
  reason: string;
}

const lower = (s: string): string => s.toLowerCase();
const has = (list: readonly string[], label: string): boolean => list.some((l) => lower(l) === lower(label));
const isFork = (p: PullSnapshot): boolean => p.headRepository === null || p.baseRepository === null || lower(p.headRepository) !== lower(p.baseRepository);
const matches = (globs: readonly string[], path: string): boolean => globs.some((g) => globToRegExp(g).test(path));

/** The latest result of `executorId` in `stageId`, unless it is a failure the operator's latest resume predates (then the step runs again). */
function latest(evidence: readonly EvidenceRecord[], executorId: string, stageId: string, stale: Stale): JobResult | undefined {
  const last = jobResults(evidence, executorId, stageId).at(-1);
  return last !== undefined && last.failure !== undefined && stale(last.record) ? undefined : last;
}

/** Where GitHub says the pull request's branch stands against its base (the run fetches nothing in the contributor loop). */
export function branchState(p: PullSnapshot): { conflict: boolean; behind: boolean; known: boolean } {
  const conflict = p.mergeable === false || p.mergeableState === "dirty";
  return { conflict, // `blocked` is not behind: it is what GitHub says while checks are pending or await approval, and an update then finds nothing to do.
    behind: !conflict && p.mergeableState === "behind", known: conflict || p.mergeable !== null };
}

// ---------------------------------------------------------------------------
// Describe

/** `queued`: the pull request is in the merge queue (§19.6), so the run ends at Describe. */
export type Route = "end" | "hold" | "update" | "approve" | "integrate" | "merge" | "queued";

/** Pages of 100 reviews one read returns; a pull request with more has no approval taken as in force. */
const REVIEW_PAGES = 3;

/** What Describe found of the maintainer's approval (§13.4): whether CI may be approved after the branch work, and why not. */
export interface ApprovalState {
  inForce: boolean;
  /** Whether the reviews were read at all (`update.scope: "all"` or a changelog conflict reads them). */
  read: boolean;
  /** In words, for the outcome's evidence. */
  text: string;
}

export interface DescribeChoice {
  /** What was chosen (a label, a milestone) or left alone, and by which rule. */
  text: string;
}

/** The classifier's agent job, as Describe asks for it; the graph builds the job (§13.3). */
export interface ClassifyRequest {
  stageId: string;
  assignment: string;
  harness: string;
  harnessOptions?: { model?: string; effort?: string };
  timeoutMs?: number;
  summary: string;
}

export type Describing =
  | { kind: "job"; job: NextJob }
  | { kind: "classify"; request: ClassifyRequest }
  | { kind: "done"; documentsOnly: boolean; added: string[]; milestone: string | undefined; choices: string[]; route: Route; /** Whether the reviews, when Describe read them, show this head approved, as Merge counts it. */ headApproved: boolean; hold?: HoldReason; reason: string; refs: string[]; approval: ApprovalState; changelogConflict: boolean; /** With `queued`: whether the entry is of this head. */ queuedHere?: boolean };

/** The repository's label names, as `list-labels` read them; undefined when the read failed. */
function repositoryLabels(r: JobResult | undefined): string[] | undefined {
  if (r === undefined || r.failure !== undefined || !Array.isArray(r.github?.items)) return undefined;
  return (r.github.items as Array<{ name?: unknown }>).flatMap((l) => (typeof l.name === "string" ? [l.name] : []));
}

/** The changed files with their patches, as `list-pull-files` read them (empty when the read failed). */
function diffFilesOf(r: JobResult | undefined): DiffFile[] {
  if (r === undefined || r.failure !== undefined || !Array.isArray(r.github?.items)) return [];
  return (r.github.items as Array<Record<string, unknown>>).flatMap((f) =>
    typeof f.path === "string"
      ? [{ path: f.path, status: typeof f.status === "string" ? f.status : "modified", additions: typeof f.additions === "number" ? f.additions : 0, deletions: typeof f.deletions === "number" ? f.deletions : 0, patch: typeof f.patch === "string" ? f.patch : null }]
      : [],
  );
}

/** The changed files' paths (a rename by both its paths) and whether they are all of them; undefined when the read failed. */
function changedFiles(r: JobResult | undefined): { paths: string[]; count: number; complete: boolean } | undefined {
  if (r === undefined || r.failure !== undefined || !Array.isArray(r.github?.items)) return undefined;
  const items = r.github.items as Array<{ path?: unknown; previousPath?: unknown }>;
  const page = r.github.page as { complete?: unknown } | undefined;
  const paths = items.flatMap((f) => [f.path, f.previousPath].filter((p): p is string => typeof p === "string" && p !== ""));
  return { paths, count: items.length, complete: page?.complete === true && items.length <= MAX_DESCRIBE_FILES };
}

/**
 * Whether the maintainer's latest decision on the pull request (an approval, a request for changes or a dismissal; a plain
 * comment decides nothing) is an approval given on `head`: a push after it makes the new commits unreviewed.
 */
export function maintainerApproves(reviews: readonly unknown[], maintainer: string, head: string): boolean {
  let decision: { state: string; commit: string | null } | undefined;
  for (const r of reviews) {
    if (r === null || typeof r !== "object") continue;
    const x = r as { user?: unknown; state?: unknown; commitId?: unknown; commit?: unknown };
    if (typeof x.user !== "string" || lower(x.user) !== lower(maintainer) || typeof x.state !== "string") continue;
    const state = lower(x.state);
    // `list-pull-reviews` names the commit `commitId`, `list-pull-states` `commit`.
    if (state === "approved" || state === "changes_requested" || state === "dismissed") decision = { state, commit: typeof x.commitId === "string" ? x.commitId : typeof x.commit === "string" ? x.commit : null };
  }
  return decision?.state === "approved" && decision.commit === head;
}

/**
 * Whether the maintainer's approval is in force on the pull request, whatever commit it was given on: GitHub's own state, in which
 * the latest decision (an approval, a request for changes or a dismissal; a plain comment decides nothing) of the maintainer is an
 * approval. A push does not withdraw it unless the repository dismisses stale approvals, which GitHub then records as a dismissal.
 * This is what keeps a pull request current and its CI approved (§13.4); merging still needs the head's own approval (`headApproved`).
 */
export function maintainerApprovalInForce(reviews: readonly unknown[], maintainer: string): { inForce: boolean; decision: string | undefined; commit: string | null } {
  let decision: { state: string; commit: string | null } | undefined;
  for (const r of reviews) {
    if (r === null || typeof r !== "object") continue;
    const x = r as { user?: unknown; state?: unknown; commitId?: unknown; commit?: unknown };
    if (typeof x.user !== "string" || lower(x.user) !== lower(maintainer) || typeof x.state !== "string") continue;
    const state = lower(x.state);
    if (state === "approved" || state === "changes_requested" || state === "dismissed") decision = { state, commit: typeof x.commitId === "string" ? x.commitId : typeof x.commit === "string" ? x.commit : null };
  }
  return { inForce: decision?.state === "approved", decision: decision?.state, commit: decision?.commit ?? null };
}

/** Each reviewer's latest decision on the pull request (an approval, a request for changes or a dismissal), keyed by lower-cased login. */
function latestDecisions(reviews: readonly unknown[]): Map<string, { user: string; state: string; commit: string | null; committer: boolean }> {
  const latest = new Map<string, { user: string; state: string; commit: string | null; committer: boolean }>();
  for (const r of reviews) {
    if (r === null || typeof r !== "object") continue;
    const x = r as { user?: unknown; state?: unknown; commitId?: unknown; commit?: unknown; authorAssociation?: unknown; association?: unknown };
    if (typeof x.user !== "string" || typeof x.state !== "string") continue;
    const state = lower(x.state);
    if (state !== "approved" && state !== "changes_requested" && state !== "dismissed") continue;
    const assoc = typeof x.authorAssociation === "string" ? x.authorAssociation : typeof x.association === "string" ? x.association : "";
    const commit = typeof x.commitId === "string" ? x.commitId : typeof x.commit === "string" ? x.commit : null;
    latest.set(lower(x.user), { user: x.user, state, commit, committer: COMMITTER_ASSOCIATIONS.includes(lower(assoc)) });
  }
  return latest;
}

/** The associations of a repository's committers: GitHub's `author_association` of a reviewer who may approve a merge. */
const COMMITTER_ASSOCIATIONS = ["owner", "member", "collaborator"];

/**
 * Whether the pull request's head is approved by a committer other than its author (`merge.selfApproval: "committer"`, for a
 * pull request the maintainer wrote and so cannot approve): the latest decision of one such reviewer on it is an approval given
 * on `head`, and no reviewer's latest decision is a request for changes. A review lists its reviewer's association as
 * `authorAssociation` (`list-pull-reviews`) or `association` (`list-pull-states`).
 */
export function committerApproves(reviews: readonly unknown[], author: string, head: string | undefined): boolean {
  let approved = false;
  for (const [user, d] of latestDecisions(reviews)) {
    if (d.state === "changes_requested") return false;
    if (d.state === "approved" && (head === undefined || d.commit === head) && d.committer && user !== lower(author)) approved = true;
  }
  return approved;
}

/**
 * Whether the head counts as approved for updating and merging: the maintainer approved it, or, with `selfApproval:
 * "committer"` and a pull request the maintainer wrote, a committer other than the author did.
 */
export function headApproved(reviews: readonly unknown[], maintainer: string, author: string | null, head: string, selfApproval: "committer" | undefined): boolean {
  if (maintainerApproves(reviews, maintainer, head)) return true;
  return selfApproval === "committer" && author !== null && lower(author) === lower(maintainer) && committerApproves(reviews, author, head);
}

/**
 * Whether the pull request's approval is in force for keeping it current and approving its CI (§13.4): the maintainer's latest
 * decision is an approval on any commit (`maintainerApprovalInForce`), or, with `selfApproval: "committer"` and a pull request the
 * maintainer wrote, another committer's approval (and nobody's request for changes) is.
 */
export function approvalInForce(reviews: readonly unknown[], maintainer: string, author: string | null, selfApproval: "committer" | undefined): boolean {
  if (maintainerApprovalInForce(reviews, maintainer).inForce) return true;
  return selfApproval === "committer" && author !== null && lower(author) === lower(maintainer) && committerApproves(reviews, author, undefined);
}

/**
 * The kind the title's conventional-commit type states (§13.3): the label to add, or why none (an unknown type, or a label
 * the repository lacks, which leaves the decision to the classifier). `feature` and `fix` resolve to the first label of that
 * routing list the repository has; any other target is a label name. A `!` is noted, never a different kind.
 */
function titleKind(title: string, m: MaintainSection, existing: (label: string) => string | undefined): { label?: string; rule: string; note: string } | undefined {
  const prefix = parseTitlePrefix(title);
  if (prefix === undefined) return undefined;
  const target = titleTypeTarget(prefix.type, m.routing?.titleTypes);
  const breaking = prefix.breaking ? " (marked breaking with !, which does not change the kind)" : "";
  if (target === undefined) return { rule: "", note: `the title's type ${prefix.type} maps to no kind` };
  const label = target.kind === undefined ? target.target : (m.routing?.[target.kind] ?? []).find((l) => existing(l) !== undefined);
  if (label === undefined || existing(label) === undefined) {
    return { rule: "", note: `the title's type ${prefix.type} maps to ${target.kind ?? target.target}, which the repository has no label for${breaking}` };
  }
  return { label, rule: `the title's conventional-commit type ${prefix.type}${breaking}`, note: "" };
}

/** The closing issue of the pull request's own repository, the first its text names. */
export function closingIssue(p: PullSnapshot, profile: Pick<Profile, "owner" | "repo">): number | undefined {
  const own = `${lower(profile.owner)}/${lower(profile.repo)}#`;
  const ref = p.closes.find((c) => c.startsWith(own));
  const n = ref === undefined ? NaN : Number(ref.slice(own.length));
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

/**
 * Describe in the contributor loop: read the repository's labels and the changed files (and the closing issue, and the
 * open milestones for `milestone.default`, when a source is still needed); add what the deterministic sources give;
 * set a milestone when there is none; then route: documents-only ends here, a conflict holds, a behind pull request
 * about to merge is updated, anything else goes to Approve.
 */
export function describing(evidence: readonly EvidenceRecord[], p: PullSnapshot, profile: Profile, stale: Stale = never): Describing {
  const { owner, repo } = profile;
  const m = profile.maintain;
  const head12 = short(p.headSha);
  const read = (executorId: string, input: Record<string, unknown>, summary: string): Describing => ({ kind: "job", job: { stageId: DESCRIBE_STAGE, executorId, effect: "read", input: { owner, repo, ...input }, summary, onFailure: "return" } });

  // With `merge.via: "queue"` (§19.6) a queued pull request is left alone: read first, before anything is written.
  const queue = queueMode(m) ? queueRead(evidence, p.number, DESCRIBE_STAGE, stale) : undefined;
  if (queue?.kind === "none") return { kind: "job", job: queueReadJob(profile, p, DESCRIBE_STAGE, `read whether pull request #${p.number} is in the merge queue`) };
  if (queue?.kind === "read" && queue.item.queueEntry !== null) {
    const entry = queue.item.queueEntry;
    return { kind: "done", documentsOnly: false, added: [], milestone: undefined, choices: [], route: "queued", headApproved: false, queuedHere: entry.atHead === true && queue.item.headSha === p.headSha, reason: heldText(p, entry), refs: queue.refs, approval: { inForce: false, read: false, text: "the maintainer's reviews were not read" }, changelogConflict: false };
  }

  const labelsRead = latest(evidence, LIST_LABELS.id, DESCRIBE_STAGE, stale);
  if (labelsRead === undefined) return read(LIST_LABELS.id, { perPage: 100, maxPages: 3 }, "read the repository's labels: Describe adds only existing ones");
  const filesRead = latest(evidence, LIST_PULL_FILES.id, DESCRIBE_STAGE, stale);
  if (filesRead === undefined) return read(LIST_PULL_FILES.id, { number: p.number, perPage: 100, maxPages: MAX_DESCRIBE_FILES / 100 }, `read the files pull request #${p.number} changes`);

  const choices: string[] = [];
  const refs = [...(queue?.refs ?? []), labelsRead.record.ref, filesRead.record.ref];
  // Update, Push and Merge read the queue again and write nothing without it.
  if (queue?.kind === "failed") choices.push(queue.reason);
  const known = repositoryLabels(labelsRead);
  if (known === undefined) choices.push(`no label set: the repository's labels could not be read (${labelsRead.failure ?? "no items"})`);
  const files = changedFiles(filesRead);
  if (files === undefined) choices.push(`no area label or documents-only: the changed files could not be read (${filesRead.failure ?? "no items"})`);
  const existing = (label: string): string | undefined => known?.find((l) => lower(l) === lower(label));
  const toAdd: string[] = [];
  const add = (label: string, rule: string): void => {
    const name = existing(label);
    if (known === undefined) return;
    if (name === undefined) { choices.push(`not ${label}: the repository has no such label (${rule})`); return; }
    if (has(p.labels, name) || has(toAdd, name)) return;
    toAdd.push(name);
    choices.push(`${name}: ${rule}`);
  };

  // Documents-only: every changed file (a rename by both paths) matches the profile's `documents` globs; never with more files than one read returns.
  const documentsOnly = m.documents !== undefined && files !== undefined && files.complete && files.count > 0 && files.paths.every((path) => matches(m.documents!, path));
  if (m.documents !== undefined && files !== undefined && !files.complete) choices.push(`not documents-only: more than the ${MAX_DESCRIBE_FILES} files one read returns`);

  // Kind: one already present; else the closing issue's labels the profile's routing lists name.
  const kinds = [...new Set([...kindLabels(m), ...titleLabels(m)])];
  const kindPresent = p.labels.find((l) => kinds.includes(lower(l)));
  if (kindPresent !== undefined) choices.push(`kind ${kindPresent}: already set, kept`);
  const issueNumber = closingIssue(p, profile);
  const needIssue = issueNumber !== undefined && ((kindPresent === undefined && kinds.length > 0) || p.milestone === null);
  let issue: { labels: string[]; milestone: { number: number; title: string } | null } | undefined;
  if (needIssue) {
    const issueRead = latest(evidence, GET_ISSUE.id, DESCRIBE_STAGE, stale);
    if (issueRead === undefined) return read(GET_ISSUE.id, { number: issueNumber }, `read issue #${issueNumber}, which pull request #${p.number} closes, for its kind labels and milestone`);
    refs.push(issueRead.record.ref);
    const item = issueRead.failure === undefined ? (issueRead.github?.item as { labels?: unknown; milestone?: unknown } | undefined) : undefined;
    if (item === undefined) choices.push(`closing issue #${issueNumber} could not be read (${issueRead.failure ?? "no item"})`);
    else {
      const ms = item.milestone as { number?: unknown; title?: unknown } | null | undefined;
      issue = {
        labels: Array.isArray(item.labels) ? item.labels.filter((l): l is string => typeof l === "string") : [],
        milestone: ms !== null && ms !== undefined && typeof ms.number === "number" ? { number: ms.number, title: typeof ms.title === "string" ? ms.title : "" } : null,
      };
    }
  }
  if (kindPresent === undefined && kinds.length > 0) {
    const fromIssue = issue?.labels.filter((l) => kinds.includes(lower(l))) ?? [];
    // The title's conventional-commit type (§13.3) comes after the closing issue and before the classifier.
    const fromTitle = fromIssue.length > 0 ? undefined : titleKind(p.title, m, existing);
    if (fromIssue.length > 0) for (const l of fromIssue) add(l, `the kind of issue #${issueNumber}, which it closes (routing)`);
    else if (fromTitle?.label !== undefined) add(fromTitle.label, fromTitle.rule);
    else {
      if (fromTitle !== undefined) choices.push(fromTitle.note);
      const why = issueNumber === undefined ? "it closes no issue of this repository" : `issue #${issueNumber} carries none of the routing lists' labels`;
      // The classifier (§13.3) picks among the routing lists' labels the repository has, when the profile turns it on.
      const classify = m.classify;
      const choose = (list: readonly string[] | undefined): string[] => (list ?? []).flatMap((l) => (existing(l) !== undefined ? [existing(l)!] : []));
      const feature = choose(m.routing?.feature);
      const fix = choose(m.routing?.fix);
      if (classify === undefined) choices.push(`no kind label: ${why}`);
      else if (known === undefined || files === undefined || feature.length + fix.length === 0) choices.push(`no kind label: ${why}, and the classifier has no labels to choose among or no files to read`);
      else {
        const result = jobResults(evidence, CODING_AGENT.id, DESCRIBE_STAGE, true).filter((r) => !(r.failure !== undefined && stale(r.record))).at(-1);
        if (result === undefined) {
          const diff = diffText(diffFilesOf(filesRead), classify.maxPatchBytes);
          const harnessOptions = classify.model !== undefined || classify.effort !== undefined ? { ...(classify.model !== undefined ? { model: classify.model } : {}), ...(classify.effort !== undefined ? { effort: classify.effort } : {}) } : undefined;
          return {
            kind: "classify",
            request: {
              stageId: DESCRIBE_STAGE,
              assignment: classifyAssignment({ project: `${owner}/${repo}`, number: p.number, title: p.title, body: p.body, ...(p.bodyCut !== undefined ? { bodyCut: p.bodyCut } : {}), feature, fix, diff }),
              harness: classify.harness,
              ...(harnessOptions !== undefined ? { harnessOptions } : {}),
              ...(classify.timeoutMs !== undefined ? { timeoutMs: classify.timeoutMs } : {}),
              summary: `classify pull request #${p.number}'s kind: ${why}`,
            },
          };
        }
        refs.push(result.record.ref);
        const run = agentRuns(evidence, CLASSIFY_CONTRACT).filter((r) => r.producer.stageId === DESCRIBE_STAGE).at(-1);
        const answer = result.failure !== undefined ? { problem: result.failure } : run === undefined || run.status !== "completed" ? { problem: `the classifier did not finish (${run?.status ?? "no result"})` } : parseClassification(run.output);
        if ("problem" in answer) choices.push(`no kind label: ${why}, and the classifier gave none (${answer.problem})`);
        else if (answer.label === null) choices.push(`no kind label: ${why}, and the classifier named none (${answer.reason})`);
        else if (answer.confidence !== "high") choices.push(`no kind label: the classifier leaned to ${answer.label} but with ${answer.confidence} confidence (${answer.reason})`);
        else if (![...feature, ...fix].some((l) => lower(l) === lower(answer.label!))) choices.push(`no kind label: the classifier named ${answer.label}, which is not one of ${[...feature, ...fix].join(", ")}`);
        else add(answer.label, `the classifier's pick, high confidence: ${answer.reason}`);
      }
    }
  }
  // Areas: each glob that matches a changed file.
  if (files !== undefined) for (const a of m.areas ?? []) if (files.paths.some((path) => matches([a.glob], path))) add(a.label, `a changed file matches ${a.glob} (areas)`);
  if (documentsOnly) add(DOCUMENTATION_LABEL, `every changed file matches the documents globs ${m.documents!.join(", ")}`);

  // Milestone: one already set is kept; else the closing issue's; else milestone.default among the open ones.
  let milestone: { number: number; title: string; rule: string } | undefined;
  if (p.milestone !== null) choices.push(`milestone ${p.milestone.title}: already set, kept`);
  else if (issue?.milestone !== null && issue?.milestone !== undefined) milestone = { ...issue.milestone, rule: `the milestone of issue #${issueNumber}, which it closes` };
  else if (m.milestone?.default !== undefined) {
    const msRead = latest(evidence, LIST_MILESTONES.id, DESCRIBE_STAGE, stale);
    if (msRead === undefined) return read(LIST_MILESTONES.id, { state: "open", perPage: 100, maxPages: 3 }, `read the open milestones for milestone.default ${JSON.stringify(m.milestone.default)}`);
    refs.push(msRead.record.ref);
    const items = msRead.failure === undefined && Array.isArray(msRead.github?.items) ? (msRead.github.items as Array<{ number?: unknown; title?: unknown }>) : undefined;
    const found = items?.find((x) => typeof x.title === "string" && x.title.trim() === m.milestone!.default!.trim() && typeof x.number === "number");
    if (found !== undefined) milestone = { number: found.number as number, title: found.title as string, rule: "the profile's milestone.default" };
    else choices.push(items === undefined ? `no milestone: the open milestones could not be read (${msRead.failure ?? "no items"})` : `no milestone: milestone.default ${JSON.stringify(m.milestone.default)} is not an open milestone`);
  } else choices.push("no milestone: none fits");
  if (milestone !== undefined) choices.push(`milestone ${milestone.title}: ${milestone.rule}`);

  // A behind pull request is brought up to date once the maintainer approved its head (or it carries `gl:review-passed`):
  // read the reviews only then, since nothing else needs them.
  const early = branchState(p);
  let approvedByMaintainer = false;
  const maintainer = m.loop?.author;
  // The same read serves Merge (§14): a clean pull request, with merging configured, is merge-ready only if approved.
  const mergeCandidate = m.merge !== undefined && !early.conflict && p.mergeableState === "clean";
  // A conflict that may be the changelog's alone (§13.5): the profile names a changelog, the pull request changes it (its whole
  // file list read), and GraphLoom may push to its head (a branch of this repository, or a fork that allows maintainers' edits).
  const changelogPath = profile.fix.changelog?.path;
  const touchesChangelog = changelogPath !== undefined && files !== undefined && files.complete && files.paths.includes(changelogPath);
  const changelogConflict = touchesChangelog && !(isFork(p) && !p.maintainerCanModify);
  const scopeAll = m.update?.scope === "all";
  // The maintainer's approval in force (§13.4) decides whether CI is approved after the branch work (and, with `update.scope:
  // "all"` or `ci.approveWhen: "approved"`, at all): the reviews are read for it when a run may update or push, or approves under either.
  let approval: ApprovalState = { inForce: false, read: false, text: maintainer === undefined ? "the profile names no maintainer (loop.author)" : "the maintainer's reviews were not read" };
  const wantsReviews = (!early.conflict && ((early.behind && !has(p.labels, REVIEW_PASSED_LABEL)) || mergeCandidate || documentsOnly)) || (early.conflict && changelogConflict) || scopeAll || approvesCiOnApproval(m);
  if (wantsReviews && maintainer !== undefined) {
    const reviewsRead = latest(evidence, LIST_PULL_REVIEWS.id, DESCRIBE_STAGE, stale);
    if (reviewsRead === undefined) return read(LIST_PULL_REVIEWS.id, { number: p.number, perPage: 100, maxPages: REVIEW_PAGES }, `read the reviews of pull request #${p.number}: is its head approved by ${maintainer}?`);
    refs.push(reviewsRead.record.ref);
    const items = reviewsRead.failure === undefined && Array.isArray(reviewsRead.github?.items) ? (reviewsRead.github.items as unknown[]) : undefined;
    if (items === undefined) {
      choices.push(`not updated: the reviews could not be read (${reviewsRead.failure ?? "no items"})`);
      approval = { inForce: false, read: false, text: `the reviews could not be read (${clipped(reviewsRead.failure ?? "no items")})` };
    } else {
      const inForce = maintainerApprovalInForce(items, maintainer);
      const byCommitter = !inForce.inForce && approvalInForce(items, maintainer, p.author, m.merge?.selfApproval);
      // An approval is in force only when every review was read: a later request for changes may sit on a page not read.
      const complete = (reviewsRead.github?.page as { complete?: unknown } | undefined)?.complete === true;
      approval = {
        inForce: complete && (inForce.inForce || byCommitter),
        read: true,
        text: !complete ? `the reviews were not all read (more than ${REVIEW_PAGES * 100}), so no approval can be taken as in force`
          : inForce.inForce
          ? `${maintainer}'s approval is in force${inForce.commit === p.headSha ? ", given on this head" : inForce.commit !== null ? `, given on the older head ${short(inForce.commit)}, which GitHub keeps unless it dismisses it` : ""}`
          : byCommitter ? "a committer other than its author approved it (merge.selfApproval), and the approval is in force"
          : inForce.decision === undefined ? `${maintainer} has not approved it` : `${maintainer}'s latest decision is ${inForce.decision.replace("_", " ")}, not an approval`,
      };
      approvedByMaintainer = headApproved(items, maintainer, p.author, p.headSha, m.merge?.selfApproval);
      choices.push(approvedByMaintainer ? (maintainerApproves(items, maintainer, p.headSha) ? `approved by ${maintainer} at this head` : `approved at this head by a committer other than its author (merge.selfApproval)`) : `not approved by ${maintainer} at this head`);
    }
  }

  // The writes, each once; a failure is recorded and Describe goes on.
  if (toAdd.length > 0) {
    const w = latest(evidence, ADD_LABELS.id, DESCRIBE_STAGE, stale);
    if (w === undefined) return { kind: "job", job: { stageId: DESCRIBE_STAGE, executorId: ADD_LABELS.id, effect: "write", input: { owner, repo, number: p.number, labels: toAdd, idempotencyKey: `describe-labels-${head12}` }, summary: `label pull request #${p.number} ${toAdd.join(", ")}`, onFailure: "return" } };
    refs.push(w.record.ref);
    if (w.failure !== undefined) choices.push(`the labels ${toAdd.join(", ")} could not be added: ${w.failure}`);
  }
  if (milestone !== undefined) {
    const w = latest(evidence, UPDATE_ISSUE.id, DESCRIBE_STAGE, stale);
    if (w === undefined) return { kind: "job", job: { stageId: DESCRIBE_STAGE, executorId: UPDATE_ISSUE.id, effect: "write", input: { owner, repo, number: p.number, milestone: milestone.number, expectedMilestone: null, idempotencyKey: `describe-milestone-${head12}` }, summary: `set pull request #${p.number}'s milestone to ${milestone.title}`, onFailure: "return" } };
    refs.push(w.record.ref);
    if (w.failure !== undefined) choices.push(`the milestone ${milestone.title} could not be set: ${w.failure}`);
    else if (w.github?.outcome === "skipped") choices.push(`milestone ${milestone.title} not set: somebody set one meanwhile, left alone`);
  }

  const state = branchState(p);
  let route: Route;
  let hold: HoldReason | undefined;
  // A clean, approved pull request goes to Merge when the profile configures it (§14: whoever wrote it, documents included).
  const mergeable = mergeCandidate && approvedByMaintainer;
  // A documents-only pull request ends here, unless the maintainer approved its head (or it is behind and review-passed): it
  // is then kept current like any other, its CI approved and, when clean and green, merged (§14, whoever wrote it).
  if (mergeable) route = "merge";
  else if (documentsOnly && !(!state.conflict && (approvedByMaintainer || (state.behind && (has(p.labels, REVIEW_PASSED_LABEL) || scopeAll))))) route = "end";
  else if (state.conflict) {
    // A conflict that may be the changelog's alone goes to Integrate (docs/design-pr-maintain.md §13.5): the profile names
    // a changelog, the pull request changes it (its whole file list read), and its head is a branch of this repository,
    // which the run fetches by branch name, or, for a fork, by the ref GitHub serves its head under. The merge is pushed to
    // the head branch, so a fork whose author does not allow maintainers' edits holds before anything is fetched.
    // Integrate holds any other conflict it finds.
    const touches = touchesChangelog;
    if (touches && isFork(p) && !p.maintainerCanModify) {
      route = "hold";
      hold = { id: "maintainer-edits", reason: `it conflicts with its base branch ${p.baseRef}, and its head is in a fork whose author does not allow edits from maintainers, so GraphLoom cannot push the merge of its changelog` };
    } else if (touches) route = "integrate";
    else {
      route = "hold";
      hold = { id: "conflict", reason: `it conflicts with its base branch ${p.baseRef}, and GraphLoom's maintenance does not resolve conflicts in contributors' pull requests` };
    }
  } else if (state.behind && (has(p.labels, REVIEW_PASSED_LABEL) || approvedByMaintainer || scopeAll)) route = "update";
  else route = "approve";
  // A review pending on the pull request (its trigger label) holds the branch work back: a new head now would supersede it (§13.4.1).
  // Neither GitHub's update nor the changelog merge runs; an unresolvable conflict is still held for its author, and Merge is untouched.
  const pending = pendingReviewLabel(m, p.labels);
  const paused = pending !== undefined && (route === "update" || route === "integrate");
  if (paused) route = "approve";
  const where = paused ? `not updated: a review is pending (${pending}); updated after it posts` : route === "end" ? "documents-only: nothing else to do" : route === "hold" ? "it conflicts with its base: hold" : route === "integrate" ? `it conflicts with its base and changes the changelog ${profile.fix.changelog!.path}: on to Integrate, which merges a changelog-only conflict` : route === "merge" ? `clean and approved by ${maintainer}: on to Merge` : route === "update" ? `behind ${p.baseRef}${scopeAll && !approvedByMaintainer && !has(p.labels, REVIEW_PASSED_LABEL) ? " (update.scope: all keeps every pull request current)" : ` and about to merge (${approvedByMaintainer ? `approved by ${maintainer}` : REVIEW_PASSED_LABEL})`}: update its branch` : "no branch work due: on to Approve";
  return {
    kind: "done",
    documentsOnly,
    added: toAdd,
    milestone: milestone?.title,
    choices,
    route,
    headApproved: approvedByMaintainer,
    ...(hold !== undefined ? { hold } : {}),
    reason: `described pull request #${p.number}: ${choices.join("; ") || "nothing to set"}; ${where}${approval.read ? `; CI approval: ${approval.text}` : ""}`,
    refs,
    approval,
    changelogConflict,
  };
}

// ---------------------------------------------------------------------------
// Update

/** A failure that says the update executor may not write: no push token, or the push package not served. */
const NOT_ENABLED = /is not granted|github\.pushTokenEnv|does not serve executor|github-push credential|no executor/i;
/** Update jobs whose outcome stayed unknown before the run stops for the operator. */
export const MAX_UPDATE_ATTEMPTS = 2;

export type Updating =
  | { kind: "job"; job: NextJob; attempt: number }
  | { kind: "hold"; hold: HoldReason; refs: string[]; reason: string }
  /** `queued` (§19.6): it is in the merge queue, read right before the write, and nothing was updated. */
  | { kind: "done"; outcome: "updated" | "superseded" | "queued"; reason: string; refs: string[]; newHead?: string }
  | { kind: "failed"; reason: string; refs: string[]; /** The merge queue could not be read, so nothing was written. */ unread?: true };

/**
 * The pull request as its branch update left it, for Approve to go on with (§13.7): Describe routed it to Update, and
 * Update settled `updated` with a new head GitHub made (not `reconciled`, nothing to update, nor `requested`, no head seen).
 * Everything but the head is what Inspect read; Approve reads what it needs again.
 */
export function updatedPull(evidence: readonly EvidenceRecord[], p: PullSnapshot, profile: Profile): PullSnapshot | undefined {
  const u = updating(evidence, p, profile);
  return u.kind === "done" && u.newHead !== undefined ? { ...p, headSha: u.newHead } : undefined;
}

/**
 * Update: a fork whose author does not allow maintainers' edits holds before anything is written; otherwise GitHub's
 * branch update (`update-pull-branch`, on the push token) settles it: `updated` (also `requested`, accepted but its new
 * head not seen yet, and `reconciled`, already up to date), `superseded`, or a hold for `conflict`, `refused` and an
 * update that may not be made (no push grant).
 */
export function updating(evidence: readonly EvidenceRecord[], p: PullSnapshot, profile: Profile, stale: Stale = never, granted = false): Updating {
  if (isFork(p) && !p.maintainerCanModify) {
    return { kind: "hold", refs: [], reason: "the head is in a fork whose author does not allow edits from maintainers", hold: { id: "maintainer-edits", reason: `its branch is behind ${p.baseRef} and should be updated before it merges, but its author does not allow edits from maintainers, so GraphLoom cannot update it` } };
  }
  const method = profile.maintain.update?.method ?? "merge";
  const all = jobResults(evidence, UPDATE_PULL_BRANCH.id, UPDATE_STAGE);
  const job = (attempt: number): Updating => ({ kind: "job", attempt, job: { stageId: UPDATE_STAGE, executorId: UPDATE_PULL_BRANCH.id, effect: "write", input: { owner: profile.owner, repo: profile.repo, number: p.number, expectedHead: p.headSha, method, idempotencyKey: `update-${short(p.headSha)}` }, summary: `have GitHub update pull request #${p.number}'s branch with ${p.baseRef} by ${method}` } });
  const last = all.at(-1);
  const notEnabled = (detail: string, refs: string[]): Updating => ({ kind: "hold", refs, reason: `updating branches is not enabled (${detail})`, hold: { id: "update-not-enabled", reason: `its branch is behind ${p.baseRef} and should be updated before it merges, but updating branches is not enabled for GraphLoom here` } });
  // The push grant is the run view's (`executors[].effectGranted`), which a validator does not see: with no update
  // dispatched, the graph held because the grant was missing (it dispatches whenever the grant is there).
  // With the merge queue (§19.6) the queue is read right before each attempt: GitHub would merge the queued head without the update.
  const queue = queueMode(profile.maintain) ? queueRead(evidence, p.number, UPDATE_STAGE, stale, last?.index) : undefined;
  if (queue?.kind === "read" && queue.item.queueEntry !== null) return { kind: "done", outcome: "queued", refs: queue.refs, reason: `not updated: ${heldText(p, queue.item.queueEntry)}` };
  const next = (attempt: number): Updating => {
    if (queue?.kind === "none") return { kind: "job", attempt, job: queueReadJob(profile, p, UPDATE_STAGE, `read whether pull request #${p.number} is in the merge queue right before updating its branch`) };
    if (queue?.kind === "failed") return { kind: "failed", unread: true, refs: queue.refs, reason: `pull request #${p.number}'s branch was not updated: ${queue.reason}` };
    return job(attempt);
  };
  if (last === undefined) return granted ? next(1) : notEnabled("the runner config sets no github.pushTokenEnv, so graphloom.github/update-pull-branch may not write", []);
  const refs = [last.record.ref];
  const outcome = typeof last.github?.outcome === "string" ? last.github.outcome : undefined;
  const summary = typeof (last.record.payload as { summary?: unknown } | undefined)?.summary === "string" ? String((last.record.payload as { summary: string }).summary) : "";
  const newHead = typeof last.github?.newHead === "string" ? last.github.newHead : undefined;
  switch (last.failure === undefined ? outcome : undefined) {
    case "updated":
    case "reconciled":
    case "requested":
      return {
        kind: "done",
        outcome: "updated",
        refs,
        ...(outcome === "updated" && newHead !== undefined && /^[0-9a-f]{40}$/.test(newHead) && newHead !== p.headSha ? { newHead } : {}),
        reason: outcome === "requested" ? `GitHub accepted the update of pull request #${p.number} by ${method}; its new head was not seen yet` : outcome === "reconciled" ? `pull request #${p.number} at ${short(p.headSha)} already contains ${p.baseRef}'s head: nothing to update` : `GitHub updated pull request #${p.number} with ${p.baseRef} by ${method}: ${short(p.headSha)} → ${short(newHead ?? "")}`,
      };
    case "superseded":
      return { kind: "done", outcome: "superseded", refs, reason: `pull request #${p.number} moved${newHead !== undefined ? ` to ${short(newHead)}` : ""} past ${short(p.headSha)}: this run's head is not its head any more; nothing was updated` };
    case "conflict":
      return { kind: "hold", refs, reason: `GitHub could not update the branch: a conflict`, hold: { id: "update-conflict", reason: `its branch is behind ${p.baseRef} and GitHub's branch update reports a conflict with it` } };
    case "refused":
      return { kind: "hold", refs, reason: `GitHub refused the update: ${last.github?.error ?? summary}`, hold: { id: "update-refused", reason: `its branch is behind ${p.baseRef}, and GitHub refused to update it (${String(last.github?.error ?? "refused").slice(0, 300)})` } };
    default:
      break;
  }
  if (last.failure !== undefined && last.github === undefined && NOT_ENABLED.test(last.failure)) return notEnabled(last.failure.slice(0, 300), refs);
  // A failure, or an outcome that stayed unknown: the executor re-reads the head first, so another attempt cannot apply twice.
  if (stale(last.record) || all.length < MAX_UPDATE_ATTEMPTS) return next(all.length + 1);
  return { kind: "failed", refs, reason: `updating pull request #${p.number}'s branch failed or its outcome stayed unknown ${all.length} times: ${(last.failure ?? summary).slice(0, 600)}` };
}

// ---------------------------------------------------------------------------
// The approval gate (§13.4)

/**
 * Whose approval is gone after the branch write, from the reviews read again: the maintainer's own, or, for the maintainer's own pull
 * request under `selfApproval: "committer"`, the requests for changes in force, else the other committers' dismissed reviews.
 */
function approvalGone(reviews: readonly unknown[], maintainer: string, author: string | null, selfApproval: "committer" | undefined): string {
  const says = (d: { user: string; state: string }): string => `${d.user}'s latest decision is ${d.state.replace("_", " ")}`;
  const latest = latestDecisions(reviews);
  const after = "after the branch write";
  if (selfApproval === "committer" && author !== null && lower(author) === lower(maintainer)) {
    const others = [...latest].filter(([user]) => user !== lower(author)).map(([, d]) => d);
    const against = others.filter((d) => d.state === "changes_requested");
    const lost = against.length > 0 ? against : others.filter((d) => d.committer && d.state === "dismissed");
    return lost.length > 0 ? `${lost.slice(0, 3).map(says).join(", ")} ${after} (merge.selfApproval: another committer's approval counts)` : `no committer's approval is in force ${after} (merge.selfApproval)`;
  }
  const own = latest.get(lower(maintainer));
  return own === undefined ? `${maintainer}'s approval is gone ${after}` : `${says(own)} ${after}`;
}

/** Where Approve is reached from: Describe's own route, an update that made a new head, or a push of the changelog merge. */
export type ApprovePath = "plain" | "update" | "push";

export type Gate =
  | { kind: "open" }
  | { kind: "job"; job: NextJob }
  /** `refs` names the reviews read again in Approve; empty when the gate closed on what Describe read, so Approve was not entered. */
  | { kind: "closed"; text: string; refs: string[] };

/**
 * Whether CI may be approved on this path (§13.4). By default only a push is gated (the maintainer's approval is in force); an
 * update goes on to Approve as it always did (it ran because the pull request was about to merge) and a plain Approve is the trust
 * policy's alone. With `update.scope: "all"` or `ci.approveWhen: "approved"` (§21) every path needs the maintainer's approval in force. An update or a push replaces the
 * head, which a repository's setting may answer by dismissing approvals, so after one the reviews are read again at Approve time
 * (`pull` is the pull request as that write left it) and GitHub's state then decides; a failed or partial read is no approval.
 */
export function approvalGate(evidence: readonly EvidenceRecord[], pull: PullSnapshot, profile: Pick<Profile, "owner" | "repo" | "maintain">, path: ApprovePath, before: ApprovalState, stale: Stale = never): Gate {
  const m = profile.maintain;
  const scopeAll = m.update?.scope === "all";
  if (!scopeAll && !approvesCiOnApproval(m) && path !== "push") return { kind: "open" };
  // 0.17.0 (§17.3): a new pull request's CI runs before any review, so a plain Approve is the trust policy's alone even under `update.scope: "all"`.
  if (path === "plain" && m.ci?.approveBeforeReview === true) return { kind: "open" };
  const closed = (text: string, refs: string[] = []): Gate => ({ kind: "closed", text, refs });
  if (!before.inForce) return closed(before.text);
  if (path === "plain") return { kind: "open" };
  const maintainer = m.loop?.author;
  if (maintainer === undefined) return closed("the profile names no maintainer (loop.author)");
  const again = latest(evidence, LIST_PULL_REVIEWS.id, APPROVE_STAGE, stale);
  if (again === undefined) return { kind: "job", job: { stageId: APPROVE_STAGE, executorId: LIST_PULL_REVIEWS.id, effect: "read", input: { owner: profile.owner, repo: profile.repo, number: pull.number, perPage: 100, maxPages: REVIEW_PAGES }, summary: `read the reviews of pull request #${pull.number} again after the branch write: is ${maintainer}'s approval still in force?`, onFailure: "return" } };
  const refs = [again.record.ref];
  const items = again.failure === undefined && Array.isArray(again.github?.items) ? (again.github.items as unknown[]) : undefined;
  if (items === undefined) return closed(`the reviews could not be read again after the branch write (${clipped(again.failure ?? "no items")})`, refs);
  if ((again.github?.page as { complete?: unknown } | undefined)?.complete !== true) return closed("the reviews were not all read again after the branch write", refs);
  if (approvalInForce(items, maintainer, pull.author, m.merge?.selfApproval)) return { kind: "open" };
  return closed(approvalGone(items, maintainer, pull.author, m.merge?.selfApproval), refs);
}

/** Whether an Approve job approved a workflow run, or may have (its outcome stayed unknown): then "CI not approved" is not what happened. */
export function ciApprovalWritten(evidence: readonly EvidenceRecord[]): boolean {
  return jobResults(evidence, APPROVE_WORKFLOW_RUN.id, APPROVE_STAGE).some((r) => r.github?.outcome !== "refused" && r.github?.outcome !== "superseded");
}

// ---------------------------------------------------------------------------
// Approve

export type Approving =
  | { kind: "job"; job: NextJob }
  | { kind: "hold"; hold: HoldReason; refs: string[]; reason: string }
  | { kind: "done"; outcome: "approved" | "nothing-to-approve" | "no-runs" | "superseded"; reason: string; refs: string[] }
  | { kind: "failed"; reason: string; refs: string[] };

/** A workflow run as `list-workflow-runs` reads it. */
interface WorkflowRun {
  id: number;
  name: string;
  event: string;
  path: string;
  headSha: string;
  waiting: boolean;
  createdAt: string | undefined;
}

/** Approve jobs per run whose outcome stayed unknown before the run stops for the operator (the executor re-reads the run first). */
export const MAX_APPROVE_ATTEMPTS = 2;
/** A failure that says the approve executor may not write: the write grant or its credential missing, or not served. */
const APPROVE_NOT_ENABLED = /is not granted|credential binding|does not serve executor|no executor|allowWrites/i;

const runOf = (r: Record<string, unknown>): WorkflowRun | undefined =>
  typeof r.id === "number"
    ? {
        id: r.id,
        name: typeof r.name === "string" ? r.name : "",
        event: typeof r.event === "string" ? r.event : "",
        path: typeof r.path === "string" ? r.path : "",
        headSha: typeof r.headSha === "string" ? r.headSha : "",
        waiting: r.conclusion === "action_required" || r.status === "action_required",
        createdAt: typeof r.createdAt === "string" && !Number.isNaN(Date.parse(r.createdAt)) ? r.createdAt : undefined,
      }
    : undefined;
const named = (r: WorkflowRun): string => `workflow run ${r.id} (${r.name || "unnamed"}, ${r.path || "no path"})`;

/**
 * Approve (docs/design-pr-maintain.md §13.7): read the head's workflow runs; with none of this head waiting for approval
 * there is nothing to approve. Otherwise every condition of the trust policy is checked, in order, and the first that
 * fails holds the pull request, named: (1) the profile's `ci.autoApprove`; (2) every waiting run's event is
 * `pull_request`; (3) every waiting run's workflow is in `ci.trustedWorkflows` and, read from the base branch with the
 * reusable workflows of this repository it calls, provably runs on GitHub-hosted runners; (4) the diff (read whole)
 * changes nothing under `.github/`, a protected path, a local action the workflows use or a file their scripts name;
 * (5) the pull request, read again, is still at the inspected head (else `superseded`), and each approval is bound to
 * it (`approve-workflow-run` with `expectedHead`). Then every waiting run is approved, one job each. Runs of another
 * head are left alone. Every job carries `onFailure: "return"`: a read that failed or an approval GitHub refused holds
 * the pull request; an approval whose outcome stayed unknown goes to recovery and is tried again once.
 */
export function approving(evidence: readonly EvidenceRecord[], p: PullSnapshot, profile: Pick<Profile, "owner" | "repo" | "maintain" | "fix">, stale: Stale = never, granted = false, afterUpdate = false): Approving {
  const { owner, repo } = profile;
  const head12 = short(p.headSha);
  const read = (executorId: string, input: Record<string, unknown>, summary: string, timeoutMs?: number): Approving => ({ kind: "job", job: { stageId: APPROVE_STAGE, executorId, effect: "read", input: { owner, repo, ...input }, summary, onFailure: "return", ...(timeoutMs !== undefined ? { timeoutMs } : {}) } });
  const refs: string[] = [];
  const hold = (id: string, condition: number | undefined, reason: string): Approving => ({
    kind: "hold",
    refs,
    reason: `${condition !== undefined ? `approval condition ${condition} fails: ` : ""}${reason}`,
    hold: { id, reason: `its workflow runs at ${head12} wait for a maintainer's approval, and GraphLoom does not approve them: ${reason}` },
  });

  const runsRead = latest(evidence, LIST_WORKFLOW_RUNS.id, APPROVE_STAGE, stale);
  // After Update the head is new and its runs appear a little later: that one read waits for the first (§13.7).
  if (runsRead === undefined) {
    return afterUpdate
      ? read(LIST_WORKFLOW_RUNS.id, { headSha: p.headSha, perPage: 100, maxPages: 10, waitMs: APPROVE_RUNS_WAIT_MS, pollMs: APPROVE_RUNS_POLL_MS }, `read the workflow runs of ${head12}, waiting up to ${APPROVE_RUNS_WAIT_MS / 1000} s for the first: are runs waiting for approval?`, APPROVE_RUNS_JOB_TIMEOUT_MS)
      : read(LIST_WORKFLOW_RUNS.id, { headSha: p.headSha, perPage: 100, maxPages: 10 }, `read the workflow runs of ${head12}: are runs waiting for approval?`);
  }
  refs.push(runsRead.record.ref);
  if (runsRead.failure !== undefined || !Array.isArray(runsRead.github?.items)) return hold("approval-unread", undefined, `its workflow runs could not be read (${clipped(runsRead.failure ?? "no items")})`);
  const runItems = runsRead.github.items as Array<Record<string, unknown>>;
  const totalCount = runsRead.github.totalCount;
  // GitHub caps a filtered run list (1,000 runs): the pages alone may end early, so the count must agree too.
  if ((runsRead.github.page as { complete?: unknown } | undefined)?.complete !== true || (typeof totalCount === "number" && totalCount !== runItems.length)) {
    return hold("approval-unread", 5, "it has more workflow runs than one read returns, so not every run can be bound to its head");
  }
  const runs = runItems.flatMap((r) => runOf(r) ?? []);
  // No run of the new head within the wait: nothing was started or is waiting yet; the run ends as the update did, and the next tick decides.
  if (afterUpdate && !runs.some((r) => r.headSha === p.headSha)) return { kind: "done", outcome: "no-runs", refs, reason: `no workflow run of ${head12} appeared within ${APPROVE_RUNS_WAIT_MS / 1000} s of the update: nothing was approved; a later tick decides` };
  const pending = runs.filter((r) => r.waiting && r.headSha === p.headSha).sort((a, b) => a.id - b.id);
  const elsewhere = runs.filter((r) => r.waiting && r.headSha !== p.headSha).length;
  const leftAlone = elsewhere > 0 ? `; ${elsewhere} waiting run(s) of another head left alone` : "";
  if (pending.length === 0) return { kind: "done", outcome: "nothing-to-approve", refs, reason: `no workflow run of ${head12} awaits approval${leftAlone}` };

  // (1) The operator's statement that the repository's CI is safe to run on untrusted code.
  const ci = profile.maintain.ci;
  if (ci?.autoApprove !== true) return hold("approval", 1, `${pending.length} run(s) wait, and the profile does not enable approving (ci.autoApprove is off)`);
  // (2) Only pull_request runs: any other event runs with the base repository's secrets.
  const event = pending.find((r) => r.event !== "pull_request");
  if (event !== undefined) return hold("approval-event", 2, `${named(event)} was triggered by ${event.event || "an unknown event"}, and only pull_request runs are approved`);
  // (3) Trusted workflows, provably on GitHub-hosted runners, as the base branch has them.
  const untrusted = pending.find((r) => !ci.trustedWorkflows.includes(r.path));
  if (untrusted !== undefined) return hold("approval-workflow", 3, `${named(untrusted)} is not one of the profile's ci.trustedWorkflows`);
  const walked = walkWorkflows(evidence, p, [...new Set(pending.map((r) => r.path))].sort(), stale, refs);
  if (walked.kind === "job") return read(GET_FILE.id, { path: walked.path, ref: p.baseRef }, `read ${walked.path} from ${p.baseRef}: does it run on GitHub-hosted runners only?`);
  if (walked.kind === "problem") return hold(walked.unread ? "approval-unread" : "approval-runner", 3, walked.reason);
  // A waiting run runs the workflow as its event found it (the merge ref then), not as the base has it now: nothing under
  // .github/ may have changed on the base since the oldest waiting run was created, or what was read is not what runs.
  const undated = pending.find((r) => r.createdAt === undefined);
  if (undated !== undefined) return hold("approval-runner", 3, `${named(undated)} has no creation time, so the workflow it runs cannot be bound to what was read`);
  const oldest = pending.map((r) => r.createdAt!).sort((a, b) => Date.parse(a) - Date.parse(b))[0]!;
  const since = latest(evidence, LIST_COMMITS.id, APPROVE_STAGE, stale);
  if (since === undefined) return read(LIST_COMMITS.id, { ref: p.baseRef, path: ".github", since: oldest, perPage: 100, maxPages: 1 }, `read ${p.baseRef}'s commits touching .github/ since ${oldest}: are the workflows read the ones the waiting runs run?`);
  refs.push(since.record.ref);
  if (since.failure !== undefined || !Array.isArray(since.github?.items)) return hold("approval-unread", 3, `${p.baseRef}'s commits touching .github/ could not be read (${clipped(since.failure ?? "no items")})`);
  const moved = (since.github.items as Array<{ sha?: unknown }>)[0];
  if (moved !== undefined) return hold("approval-runner", 3, `${p.baseRef} changed .github/ (${short(String(moved.sha ?? ""))}) after the oldest waiting run was created (${oldest}), so the workflows read may not be the ones it runs`);

  // (4) The diff, read whole: nothing the trusted workflows run, or any workflow, changes.
  const filesRead = latest(evidence, LIST_PULL_FILES.id, APPROVE_STAGE, stale);
  if (filesRead === undefined) return read(LIST_PULL_FILES.id, { number: p.number, perPage: 100, maxPages: 10 }, `read every file pull request #${p.number} changes: does it touch .github/ or a protected path?`);
  refs.push(filesRead.record.ref);
  const files = changedFiles(filesRead);
  if (files === undefined) return hold("approval-unread", 4, `its changed files could not be read (${clipped(filesRead.failure ?? "no items")})`);
  if ((filesRead.github?.page as { complete?: unknown } | undefined)?.complete !== true) return hold("approval-diff", 4, "it changes more files than one read returns, so its diff cannot be checked whole");
  const changed = diffProblem(files.paths, ci?.protectedPaths ?? profile.fix.protectedPaths, walked.scripts, walked.localActions);
  if (changed !== undefined) return hold("approval-diff", 4, changed);

  // (5) Bound to the inspected head: the pull request, read again now, and each run, read again by its approval.
  const pullRead = latest(evidence, GET_PULL.id, APPROVE_STAGE, stale);
  if (pullRead === undefined) return read(GET_PULL.id, { number: p.number }, `read pull request #${p.number} again: is it still at ${head12}?`);
  refs.push(pullRead.record.ref);
  const now = pullRead.failure === undefined ? (pullRead.github?.item as { state?: unknown; head?: { sha?: unknown } } | undefined) : undefined;
  if (now === undefined) return hold("approval-unread", 5, `pull request #${p.number} could not be read again (${clipped(pullRead.failure ?? "no item")})`);
  if (now.state !== "open" || now.head?.sha !== p.headSha) {
    return { kind: "done", outcome: "superseded", refs, reason: `pull request #${p.number} is ${now.state !== "open" ? `${String(now.state ?? "not open")}` : `at ${short(String(now.head?.sha ?? ""))}`} now, not open at ${head12}: nothing was approved` };
  }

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
  return { kind: "done", outcome: "approved", refs, reason: `approved the ${pending.length} waiting workflow run(s) of ${head12} (${done.join(", ")}) under the trust policy: ci.autoApprove, pull_request only, trusted workflows on GitHub-hosted runners, no protected change, bound to the head${leftAlone}` };
}

const clipped = (text: string): string => (text.length <= 300 ? text : `${text.slice(0, 299)}…`);

type Walk =
  | { kind: "job"; path: string }
  | { kind: "problem"; reason: string; unread: boolean }
  | { kind: "done"; scripts: string[]; localActions: string[] };

/**
 * The trusted workflows and the reusable workflows of this repository they call, read from the base branch one
 * `get-file` at a time, breadth first; the reads come back in the order they were asked for, so the n-th result is the
 * n-th file of the walk. Every file is read (and its calls followed) before any is judged, since a reusable workflow's
 * `runs-on` may take its value from the inputs every caller passes; a trusted workflow run by its own event is judged
 * with no inputs.
 */
function walkWorkflows(evidence: readonly EvidenceRecord[], p: PullSnapshot, start: string[], stale: Stale, refs: string[]): Walk {
  if (start.length > MAX_WORKFLOW_FILES) return { kind: "problem", unread: false, reason: `the waiting runs use more than ${MAX_WORKFLOW_FILES} workflow files, which are not all read` };
  const reads = withoutRetried(jobResults(evidence, GET_FILE.id, APPROVE_STAGE), stale);
  const queue = start.map((path) => ({ path, depth: 1 }));
  const seen = new Set(start);
  const parsed: Array<Extract<ParsedWorkflow, { ok: true }>> = [];
  for (let n = 0; n < queue.length; n += 1) {
    const { path, depth } = queue[n]!;
    const r = reads[n];
    if (r === undefined) return { kind: "job", path };
    refs.push(r.record.ref);
    if (r.failure !== undefined) return { kind: "problem", unread: true, reason: `${path} could not be read from ${p.baseRef} (${clipped(r.failure)})` };
    const item = r.github?.item as { found?: unknown; path?: unknown; text?: unknown; reason?: unknown } | undefined;
    if (item?.path !== path) return { kind: "problem", unread: true, reason: `the read of ${path} from ${p.baseRef} answered for ${String(item?.path ?? "nothing")}` };
    if (item.found !== true || typeof item.text !== "string") return { kind: "problem", unread: false, reason: `${path} is not a workflow file on ${p.baseRef} (${String(item.reason ?? "not found")}), so where it runs is not provable` };
    const reading = parseWorkflow(path, item.text);
    if (!reading.ok) return { kind: "problem", unread: false, reason: reading.reason };
    parsed.push(reading);
    for (const call of reading.calls) {
      // The depth bound holds on every call chain, also one reaching a file read already by a shorter chain.
      if (depth + 1 > MAX_WORKFLOW_DEPTH) return { kind: "problem", unread: false, reason: `${path} calls ${call.path}, nested deeper than ${MAX_WORKFLOW_DEPTH} levels, which is not followed` };
      if (seen.has(call.path)) continue;
      if (seen.size >= MAX_WORKFLOW_FILES) return { kind: "problem", unread: false, reason: `the trusted workflows call more than ${MAX_WORKFLOW_FILES} workflow files, which are not all read` };
      seen.add(call.path);
      queue.push({ path: call.path, depth: depth + 1 });
    }
  }
  const scripts: string[] = [];
  const localActions: string[] = [];
  for (const wf of parsed) {
    const callers: YamlMap[] = parsed.flatMap((caller) => caller.calls.filter((c) => c.path === wf.path).map((c) => c.with));
    if (start.includes(wf.path)) callers.push(Object.create(null) as YamlMap);
    const judged = judgeWorkflow(wf, callers);
    if (!judged.ok) return { kind: "problem", unread: false, reason: judged.reason };
    scripts.push(...judged.scripts);
    localActions.push(...judged.localActions);
  }
  return { kind: "done", scripts, localActions };
}

// ---------------------------------------------------------------------------
// Hold

/** The marker of the hold comment for one head and reason: a later run finds it and does not comment again. */
export const holdMarker = (head: string, id: string): string => `<!-- graphloom-pr-maintain-hold: ${short(head)} ${id} -->`;

export function holdComment(p: PullSnapshot, hold: HoldReason): string {
  return [
    holdMarker(p.headSha, hold.id),
    `GraphLoom's pull request maintenance stopped at ${short(p.headSha)}: ${hold.reason}.`,
    "",
    "It applied no label. It looks at this pull request again when its head or its base branch moves; a maintainer may also resolve it by hand.",
  ].join("\n");
}

/** Reads of a pull request's comments (10 pages of 100 each) Hold makes looking for its marker before it comments anyway. */
export const MAX_COMMENT_READS = 5;

export type Holding =
  | { kind: "job"; job: NextJob }
  | { kind: "done"; reason: string; refs: string[] }
  | { kind: "failed"; reason: string; refs: string[] };

/** Hold: one comment naming the reason (no label), unless this head's comment for it is there. */
export function holding(evidence: readonly EvidenceRecord[], p: PullSnapshot, profile: Pick<Profile, "owner" | "repo">, hold: HoldReason, stale: Stale = never): Holding {
  const { owner, repo } = profile;
  const refs: string[] = [];
  const marker = holdMarker(p.headSha, hold.id);
  // Every comment, page by page (a later run's marker may be far down), up to MAX_COMMENT_READS reads.
  const reads = jobResults(evidence, LIST_ISSUE_COMMENTS.id, HOLD_STAGE).filter((r) => !(r.failure !== undefined && stale(r.record)));
  const lastRead = reads.at(-1);
  const readComments = (cursor?: string): Holding => ({ kind: "job", job: { stageId: HOLD_STAGE, executorId: LIST_ISSUE_COMMENTS.id, effect: "read", input: { owner, repo, number: p.number, perPage: 100, maxPages: 10, ...(cursor !== undefined ? { cursor } : {}) }, summary: `read pull request #${p.number}'s comments${cursor !== undefined ? ` from page ${cursor}` : ""}: is this hold's comment already there?` } });
  if (lastRead === undefined) return readComments();
  refs.push(...reads.map((r) => r.record.ref));
  const bodies = reads.flatMap((r) => (r.failure === undefined && Array.isArray(r.github?.items) ? (r.github.items as Array<{ body?: unknown }>) : []));
  if (bodies.some((c) => typeof c.body === "string" && c.body.includes(marker))) return { kind: "done", refs, reason: `held pull request #${p.number} (its comment for this head and reason was already there; no label): ${hold.reason}` };
  const page = lastRead.failure === undefined ? (lastRead.github?.page as { complete?: unknown; nextCursor?: unknown } | undefined) : undefined;
  if (page?.complete === false && typeof page.nextCursor === "string" && reads.length < MAX_COMMENT_READS) return readComments(page.nextCursor);
  const comment = latest(evidence, CREATE_ISSUE_COMMENT.id, HOLD_STAGE, stale);
  if (comment === undefined) return { kind: "job", job: { stageId: HOLD_STAGE, executorId: CREATE_ISSUE_COMMENT.id, effect: "write", input: { owner, repo, issueNumber: p.number, body: holdComment(p, hold), idempotencyKey: `hold-${hold.id}-${short(p.headSha)}` }, summary: `comment on pull request #${p.number} why it is held` } };
  refs.push(comment.record.ref);
  if (comment.failure !== undefined) return { kind: "failed", refs, reason: `the hold's comment could not be posted on pull request #${p.number}: ${comment.failure}` };
  return { kind: "done", refs, reason: `held pull request #${p.number} (a comment, no label): ${hold.reason}` };
}
