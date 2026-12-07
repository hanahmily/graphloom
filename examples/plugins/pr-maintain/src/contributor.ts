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
 * - **Approve** (§13.7, first slice) approves nothing yet: runs awaiting approval hold the pull request.
 * - **Hold** writes `gl:needs-maintainer` and one comment naming the reason (one per head and reason, by a marker).
 */
import type { EvidenceRecord } from "@graphloom/sdk";
import {
  ADD_LABELS,
  APPROVE_STAGE,
  CREATE_ISSUE_COMMENT,
  DESCRIBE_STAGE,
  DOCUMENTATION_LABEL,
  GET_ISSUE,
  HOLD_LABEL,
  HOLD_STAGE,
  LIST_CHECK_SUITES,
  LIST_ISSUE_COMMENTS,
  LIST_LABELS,
  LIST_MILESTONES,
  LIST_PULL_FILES,
  MAX_DESCRIBE_FILES,
  REVIEW_PASSED_LABEL,
  UPDATE_ISSUE,
  UPDATE_PULL_BRANCH,
  UPDATE_STAGE,
} from "./constants.js";
import { jobResults, short, type JobResult, type PullSnapshot } from "./evidence.js";
import { globToRegExp } from "./kit/metrics/generated.js";
import { kindLabels, type Profile } from "./profile.js";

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
  return { conflict, behind: !conflict && (p.mergeableState === "behind" || p.mergeableState === "blocked"), known: conflict || p.mergeable !== null };
}

// ---------------------------------------------------------------------------
// Describe

export type Route = "end" | "hold" | "update" | "approve" | "integrate";

export interface DescribeChoice {
  /** What was chosen (a label, a milestone) or left alone, and by which rule. */
  text: string;
}

export type Describing =
  | { kind: "job"; job: NextJob }
  | { kind: "done"; documentsOnly: boolean; added: string[]; milestone: string | undefined; choices: string[]; route: Route; hold?: HoldReason; reason: string; refs: string[] };

/** The repository's label names, as `list-labels` read them; undefined when the read failed. */
function repositoryLabels(r: JobResult | undefined): string[] | undefined {
  if (r === undefined || r.failure !== undefined || !Array.isArray(r.github?.items)) return undefined;
  return (r.github.items as Array<{ name?: unknown }>).flatMap((l) => (typeof l.name === "string" ? [l.name] : []));
}

/** The changed files' paths (a rename by both its paths) and whether they are all of them; undefined when the read failed. */
function changedFiles(r: JobResult | undefined): { paths: string[]; count: number; complete: boolean } | undefined {
  if (r === undefined || r.failure !== undefined || !Array.isArray(r.github?.items)) return undefined;
  const items = r.github.items as Array<{ path?: unknown; previousPath?: unknown }>;
  const page = r.github.page as { complete?: unknown } | undefined;
  const paths = items.flatMap((f) => [f.path, f.previousPath].filter((p): p is string => typeof p === "string" && p !== ""));
  return { paths, count: items.length, complete: page?.complete === true && items.length <= MAX_DESCRIBE_FILES };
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

  const labelsRead = latest(evidence, LIST_LABELS.id, DESCRIBE_STAGE, stale);
  if (labelsRead === undefined) return read(LIST_LABELS.id, { perPage: 100, maxPages: 3 }, "read the repository's labels: Describe adds only existing ones");
  const filesRead = latest(evidence, LIST_PULL_FILES.id, DESCRIBE_STAGE, stale);
  if (filesRead === undefined) return read(LIST_PULL_FILES.id, { number: p.number, perPage: MAX_DESCRIBE_FILES, maxPages: 1 }, `read the files pull request #${p.number} changes`);

  const choices: string[] = [];
  const refs = [labelsRead.record.ref, filesRead.record.ref];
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
  const kinds = kindLabels(m);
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
    if (fromIssue.length > 0) for (const l of fromIssue) add(l, `the kind of issue #${issueNumber}, which it closes (routing)`);
    else choices.push(issueNumber === undefined ? "no kind label: it closes no issue of this repository (the classifier is a later slice)" : `no kind label: issue #${issueNumber} carries none of the routing lists' labels`);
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
  if (documentsOnly) route = "end";
  else if (state.conflict) {
    // A conflict that may be the changelog's alone goes to Integrate (docs/design-pr-maintain.md §13.5): the profile names
    // a changelog, the pull request changes it (its whole file list read), and its head is a branch of this repository,
    // which the run can fetch (a fork's head cannot be fetched yet). Integrate holds any other conflict it finds.
    const changelog = profile.fix.changelog?.path;
    const touches = changelog !== undefined && files !== undefined && files.complete && files.paths.includes(changelog);
    if (touches && !isFork(p)) route = "integrate";
    else {
      route = "hold";
      hold = touches
        ? { id: "conflict", reason: `it conflicts with its base branch ${p.baseRef}, and its head is in a fork, whose branch GraphLoom cannot fetch to merge its changelog yet` }
        : { id: "conflict", reason: `it conflicts with its base branch ${p.baseRef}, and GraphLoom's maintenance does not resolve conflicts in contributors' pull requests` };
    }
  } else if (state.behind && has(p.labels, REVIEW_PASSED_LABEL)) route = "update";
  else route = "approve";
  const where = route === "end" ? "documents-only: nothing else to do" : route === "hold" ? "it conflicts with its base: hold" : route === "integrate" ? `it conflicts with its base and changes the changelog ${profile.fix.changelog!.path}: on to Integrate, which merges a changelog-only conflict` : route === "update" ? `behind ${p.baseRef} and about to merge (${REVIEW_PASSED_LABEL}): update its branch` : "no branch work due: on to Approve";
  return {
    kind: "done",
    documentsOnly,
    added: toAdd,
    milestone: milestone?.title,
    choices,
    route,
    ...(hold !== undefined ? { hold } : {}),
    reason: `described pull request #${p.number}: ${choices.join("; ") || "nothing to set"}; ${where}`,
    refs,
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
  | { kind: "done"; outcome: "updated" | "superseded"; reason: string; refs: string[] }
  | { kind: "failed"; reason: string; refs: string[] };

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
  if (last === undefined) return granted ? job(1) : notEnabled("the runner config sets no github.pushTokenEnv, so graphloom.github/update-pull-branch may not write", []);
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
  if (stale(last.record) || all.length < MAX_UPDATE_ATTEMPTS) return job(all.length + 1);
  return { kind: "failed", refs, reason: `updating pull request #${p.number}'s branch failed or its outcome stayed unknown ${all.length} times: ${(last.failure ?? summary).slice(0, 600)}` };
}

// ---------------------------------------------------------------------------
// Approve

export type Approving =
  | { kind: "job"; job: NextJob }
  | { kind: "hold"; hold: HoldReason; refs: string[]; reason: string }
  | { kind: "done"; reason: string; refs: string[] }
  | { kind: "failed"; reason: string; refs: string[] };

/** Approve, first slice: the head's check suites; one awaiting approval (`action_required`) holds for the maintainer, else nothing to approve. */
export function approving(evidence: readonly EvidenceRecord[], p: PullSnapshot, profile: Pick<Profile, "owner" | "repo">, stale: Stale = never): Approving {
  const r = latest(evidence, LIST_CHECK_SUITES.id, APPROVE_STAGE, stale);
  if (r === undefined) return { kind: "job", job: { stageId: APPROVE_STAGE, executorId: LIST_CHECK_SUITES.id, effect: "read", input: { owner: profile.owner, repo: profile.repo, sha: p.headSha, perPage: 100 }, summary: `read the check suites of ${short(p.headSha)}: are runs waiting for approval?` } };
  const refs = [r.record.ref];
  if (r.failure !== undefined || !Array.isArray(r.github?.items)) return { kind: "failed", refs, reason: `the check suites of ${short(p.headSha)} could not be read: ${r.failure ?? "no items"}` };
  const waiting = (r.github.items as Array<{ conclusion?: unknown }>).filter((s) => typeof s.conclusion === "string" && lower(s.conclusion) === "action_required").length;
  if (waiting > 0) {
    return { kind: "hold", refs, reason: `${waiting} check suite(s) of ${short(p.headSha)} await a maintainer's approval`, hold: { id: "approval", reason: `its workflow runs at ${short(p.headSha)} are waiting for a maintainer to approve them, which GraphLoom does not do yet` } };
  }
  return { kind: "done", refs, reason: `no workflow run of ${short(p.headSha)} awaits approval` };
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
    `It labelled this pull request \`${HOLD_LABEL}\` for a maintainer, and leaves it alone until the label is removed.`,
  ].join("\n");
}

/** Reads of a pull request's comments (10 pages of 100 each) Hold makes looking for its marker before it comments anyway. */
export const MAX_COMMENT_READS = 5;

export type Holding =
  | { kind: "job"; job: NextJob }
  | { kind: "done"; reason: string; refs: string[] }
  | { kind: "failed"; reason: string; refs: string[] };

/** Hold: add `gl:needs-maintainer` (created when the repository lacks it), then one comment naming the reason, unless this head's comment for it is there. */
export function holding(evidence: readonly EvidenceRecord[], p: PullSnapshot, profile: Pick<Profile, "owner" | "repo">, hold: HoldReason, stale: Stale = never): Holding {
  const { owner, repo } = profile;
  const label = latest(evidence, ADD_LABELS.id, HOLD_STAGE, stale);
  if (label === undefined) return { kind: "job", job: { stageId: HOLD_STAGE, executorId: ADD_LABELS.id, effect: "write", input: { owner, repo, number: p.number, labels: [HOLD_LABEL], createMissing: true, idempotencyKey: `hold-label-${short(p.headSha)}` }, summary: `label pull request #${p.number} ${HOLD_LABEL}` } };
  if (label.failure !== undefined) return { kind: "failed", refs: [label.record.ref], reason: `${HOLD_LABEL} could not be added to pull request #${p.number}: ${label.failure}` };
  const refs = [label.record.ref];
  const marker = holdMarker(p.headSha, hold.id);
  // Every comment, page by page (a later run's marker may be far down), up to MAX_COMMENT_READS reads.
  const reads = jobResults(evidence, LIST_ISSUE_COMMENTS.id, HOLD_STAGE).filter((r) => !(r.failure !== undefined && stale(r.record)));
  const lastRead = reads.at(-1);
  const readComments = (cursor?: string): Holding => ({ kind: "job", job: { stageId: HOLD_STAGE, executorId: LIST_ISSUE_COMMENTS.id, effect: "read", input: { owner, repo, number: p.number, perPage: 100, maxPages: 10, ...(cursor !== undefined ? { cursor } : {}) }, summary: `read pull request #${p.number}'s comments${cursor !== undefined ? ` from page ${cursor}` : ""}: is this hold's comment already there?` } });
  if (lastRead === undefined) return readComments();
  refs.push(...reads.map((r) => r.record.ref));
  const bodies = reads.flatMap((r) => (r.failure === undefined && Array.isArray(r.github?.items) ? (r.github.items as Array<{ body?: unknown }>) : []));
  if (bodies.some((c) => typeof c.body === "string" && c.body.includes(marker))) return { kind: "done", refs, reason: `held pull request #${p.number} (${HOLD_LABEL}; its comment for this head and reason was already there): ${hold.reason}` };
  const page = lastRead.failure === undefined ? (lastRead.github?.page as { complete?: unknown; nextCursor?: unknown } | undefined) : undefined;
  if (page?.complete === false && typeof page.nextCursor === "string" && reads.length < MAX_COMMENT_READS) return readComments(page.nextCursor);
  const comment = latest(evidence, CREATE_ISSUE_COMMENT.id, HOLD_STAGE, stale);
  if (comment === undefined) return { kind: "job", job: { stageId: HOLD_STAGE, executorId: CREATE_ISSUE_COMMENT.id, effect: "write", input: { owner, repo, issueNumber: p.number, body: holdComment(p, hold), idempotencyKey: `hold-${hold.id}-${short(p.headSha)}` }, summary: `comment on pull request #${p.number} why it is held` } };
  refs.push(comment.record.ref);
  if (comment.failure !== undefined) return { kind: "failed", refs, reason: `the hold's comment could not be posted on pull request #${p.number}: ${comment.failure}` };
  return { kind: "done", refs, reason: `held pull request #${p.number} (${HOLD_LABEL} and a comment): ${hold.reason}` };
}
