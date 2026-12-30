// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Where each node stands, computed from the evidence alone (docs/design-pr-maintain.md §3): the graph routes on it and
 * the validators judge it, so a requirement holds exactly when the graph would move on. Pure.
 */
import type { EvidenceRecord } from "@graphloom/sdk";
import { succeeded } from "./kit/evidence.js";
import { commandTier, finalCommands, type ProfileCommand } from "./kit/fixprofile.js";
import { changelogStep, type ChangelogStep } from "./kit/changelog.js";
import { hasConflictMarkers, type ConflictSource } from "./kit/integration.js";
import type { HoldReason } from "./contributor.js";
import { CHECK_STAGE, INSPECT_STAGE, INTEGRATE_STAGE, MAX_BASE_MOVES, PUSH_STAGE, TEST_COMMAND_PREFIX } from "./constants.js";
import { applyRuns, composeRuns, observedFile, pullSnapshot, pushResults, refreshes, runs, statusRuns, type ApplyRun, type PullSnapshot, type PushResult, type Refresh, type Run } from "./evidence.js";
import type { ApplyReport, ComposeReport } from "./scripts.js";
import type { Profile } from "./profile.js";
import { heldText, queueRead } from "./queue.js";
import type { PullRef } from "./request.js";
import { pullTests, type PullTest } from "./tests.js";

// ---------------------------------------------------------------------------
// Inspect

/** `needs-rebase` (the author loop) and `describe` (the contributor loop) go on to Describe; the rest end the run at Inspect. */
export type Verdict = "closed" | "superseded" | "up-to-date" | "mergeable" | "needs-rebase" | "not-listed" | "describe";

export type Inspection =
  | { kind: "read" }
  | { kind: "head-refresh"; pull: PullSnapshot }
  | { kind: "base-refresh"; pull: PullSnapshot }
  | { kind: "status"; pull: PullSnapshot; base: Refresh }
  | { kind: "failed"; pull?: PullSnapshot; reason: string; refs: string[]; retryable: boolean; record?: EvidenceRecord }
  | { kind: "done"; verdict: Verdict; pull: PullSnapshot; reason: string; refs: string[]; base?: Refresh; mergeBase?: string };

/** Whether the pull request's head is a branch of its base repository, which a refresh can fetch by name. */
export const sameRepository = (p: PullSnapshot): boolean => p.headRepository !== null && p.baseRepository !== null && p.headRepository.toLowerCase() === p.baseRepository.toLowerCase();

/**
 * Inspect: read the pull request; with its head a branch of the base repository (and `fetchHead`), fetch it; fetch the
 * base branch; then `pr-status` tells whether the head is behind its base's head and what a rebase would conflict.
 */
/** Whether a recorded failure predates the operator's latest resume, so the step that failed runs again (validators: never). */
export type Stale = (record: EvidenceRecord) => boolean;
const never: Stale = () => false;

/**
 * `fetchHead`: the graph fetches a same-repository head first (`true`); a validator judges a head fetch only when one was made (`"if-present"`).
 */
export function inspection(evidence: readonly EvidenceRecord[], ref: PullRef, profile: Profile, fetchHead: boolean | "if-present", stale: Stale = never): Inspection {
  const snap = pullSnapshot(evidence, ref.number);
  if (snap === undefined) return { kind: "read" };
  const p = snap.pull;
  const refs = [snap.record.ref];
  if (p.state !== "open") return { kind: "done", verdict: "closed", pull: p, refs, reason: `pull request #${p.number} is ${p.merged ? "merged" : p.state}: nothing to keep current` };
  if (ref.head !== undefined && ref.head !== p.headSha) {
    return { kind: "done", verdict: "superseded", pull: p, refs, reason: `pull request #${p.number} moved to ${p.headSha.slice(0, 12)} since the task was written for ${ref.head.slice(0, 12)}: this task's head is not its head any more` };
  }
  if (p.headRef === "" || !/^[0-9a-f]{40,64}$/.test(p.headSha) || p.baseRef === "") {
    return { kind: "failed", pull: p, refs, retryable: false, reason: `the read of pull request #${p.number} names no head branch, head commit or base branch` };
  }
  if (profile.maintain.holds === "label") {
    // The contributor loop (docs/design-pr-maintain.md §13.1) fetches nothing: GitHub's merge state in the read says where the branch stands.
    const maintainer = profile.maintain.loop?.includeAuthor === true ? undefined : profile.maintain.loop?.author;
    if (p.draft) return { kind: "done", verdict: "not-listed", pull: p, refs, reason: `pull request #${p.number} is a draft, which the contributor loop leaves alone` };
    if (maintainer !== undefined && p.author !== null && p.author.toLowerCase() === maintainer.toLowerCase()) {
      return { kind: "done", verdict: "not-listed", pull: p, refs, reason: `pull request #${p.number} is ${p.author}'s, the maintainer's, which the author loop keeps (holds: stop)` };
    }
    const state = p.mergeable === false || p.mergeableState === "dirty" ? "conflicts with its base" : p.mergeable === null ? "GitHub has not computed whether it merges" : `GitHub's merge state is ${p.mergeableState}`;
    return { kind: "done", verdict: "describe", pull: p, refs, reason: `pull request #${p.number} by ${p.author ?? "a deleted account"} at ${p.headSha.slice(0, 12)} into ${p.baseRef}: ${state}` };
  }
  const after = refreshes(evidence, INSPECT_STAGE).filter((r) => r.index > evidence.indexOf(snap.record));
  const isHead = (r: Refresh): boolean => r.payload.branch === p.headRef && p.headRef !== p.baseRef;
  const fetched = after.filter(isHead).at(-1);
  if ((fetchHead === true && sameRepository(p)) || (fetchHead === "if-present" && fetched !== undefined)) {
    const head = fetched;
    if (head === undefined || (head.payload.error !== undefined && stale(head.record))) return { kind: "head-refresh", pull: p };
    if (head.payload.error !== undefined) return { kind: "failed", pull: p, refs: [...refs, head.record.ref], retryable: true, record: head.record, reason: `the pull request's head branch ${p.headRef} could not be fetched: ${head.payload.error}` };
    if (head.payload.head !== p.headSha) {
      return { kind: "done", verdict: "superseded", pull: p, refs: [...refs, head.record.ref], reason: `${p.headRef} moved to ${head.payload.head.slice(0, 12)} while pull request #${p.number} was read at ${p.headSha.slice(0, 12)}` };
    }
  }
  const base = after.filter((r) => !isHead(r)).at(-1);
  if (base === undefined || (base.payload.error !== undefined && stale(base.record))) return { kind: "base-refresh", pull: p };
  if (base.payload.error !== undefined) return { kind: "failed", pull: p, refs: [...refs, base.record.ref], retryable: true, record: base.record, reason: `the base branch ${p.baseRef} could not be fetched: ${base.payload.error}` };
  const status = statusRuns(evidence).filter((s) => s.run.index > base.index && s.base === base.payload.head && s.head === p.headSha).at(-1);
  if (status === undefined || (status.report === undefined && stale(status.run.record))) return { kind: "status", pull: p, base };
  const all = [...refs, base.record.ref, status.run.record.ref];
  const r = status.report;
  if (r === undefined) return { kind: "failed", pull: p, refs: all, retryable: true, record: status.run.record, reason: `pr-status did not report where the head stands (${status.run.command.stderrTail.trim().slice(-300) || `exit ${status.run.command.exitCode}`})` };
  if (r.kind === "head-missing") {
    return { kind: "failed", pull: p, refs: all, retryable: false, record: status.run.record, reason: `the pull request's head ${p.headSha.slice(0, 12)} is not in the repository: for a pull request from a fork, write the task with graphloom task new pr-maintain ${profile.owner}/${profile.repo}#${p.number}, which fetches refs/pull/${p.number}/head` };
  }
  if (r.kind !== "status") return { kind: "failed", pull: p, refs: all, retryable: false, record: status.run.record, reason: `the pull request's head ${p.headSha.slice(0, 12)} and its base ${base.payload.head.slice(0, 12)} ${r.kind === "unrelated" ? "share no history" : "cannot be read"}` };
  const where = `${p.baseRef} at ${base.payload.head.slice(0, 12)}`;
  if (!r.behind) return { kind: "done", verdict: "up-to-date", pull: p, refs: all, base, mergeBase: r.mergeBase, reason: `pull request #${p.number} at ${p.headSha.slice(0, 12)} already contains ${where}: nothing to do` };
  if (r.conflictTotal === 0 && profile.maintain.when === "conflicting") {
    return { kind: "done", verdict: "mergeable", pull: p, refs: all, base, mergeBase: r.mergeBase, reason: `pull request #${p.number} is ${r.incoming} commit(s) behind ${where} but merges without a conflict, and the profile keeps pull requests current only when they conflict (when: conflicting)` };
  }
  const conflicts = r.conflictTotal > 0 ? `; a rebase conflicts in ${r.conflictTotal} file(s): ${r.conflicts.slice(0, 5).join(", ")}${r.conflictTotal > 5 ? ", …" : ""}` : "";
  return { kind: "done", verdict: "needs-rebase", pull: p, refs: all, base, mergeBase: r.mergeBase, reason: `pull request #${p.number} at ${p.headSha.slice(0, 12)} is ${r.incoming} commit(s) behind ${where}${conflicts}` };
}

// ---------------------------------------------------------------------------
// Integrate

/** A carry-over of the change onto a base: `pr-apply`'s, or a later refresh that moved the base. */
export interface Carry {
  index: number;
  record: EvidenceRecord;
  source: ConflictSource;
  /** The base the change sat on before, and the base it sits on now. */
  previous: string;
  base: string;
}

export type Integration =
  | { kind: "head-refresh" }
  | { kind: "refresh"; reason: string; rebase: boolean }
  | { kind: "apply"; base: string }
  | { kind: "failed"; reason: string; refs: string[]; retryable: boolean; record?: EvidenceRecord }
  /** What the rebase left conflicted for a resolver (the changelog left out once its deterministic merge settled it); `changelog` says why that merge does not apply when the resolver gets it. */
  | { kind: "conflicts"; carry: Carry; conflicted: string[]; rebase: boolean; changelog?: string }
  /** The changelog's next step (docs/design-pr-maintain.md §13.5): observe it, or write its deterministic merge. */
  | { kind: "changelog"; step: Extract<ChangelogStep, { kind: "observe" | "write" }> }
  /** The changelog's check fails on the rebased change (the author loop's stop; the contributor loop holds). */
  | { kind: "changelog-failed"; reason: string; refs: string[] }
  /** The contributor loop holds what it may not do: another file conflicts, the merge does not apply, a check fails. */
  | { kind: "held"; hold: HoldReason; reason: string; refs: string[] }
  | { kind: "done"; refresh: Refresh; apply: ApplyRun & { report: ApplyReport }; moves: number; reason: string; changelog?: string };

/** The latest successful apply of the pull request's head, with its report. */
export function latestApply(evidence: readonly EvidenceRecord[], head: string): (ApplyRun & { report: ApplyReport }) | undefined {
  return applyRuns(evidence).filter((a): a is ApplyRun & { report: ApplyReport } => a.head === head && a.report?.kind === "applied").at(-1);
}

/**
 * What fetches the pull request's head: its branch by name when it is a branch of the base repository, else (a fork's)
 * the ref GitHub serves it under in the base repository, `refs/pull/<N>/head`. Only the ref works for a fork whose
 * branch is named like the base's (a fork's `main`), and it needs no knowledge of the fork.
 */
export const headFetch = (pull: PullSnapshot): { branch: string } | { ref: string } => (sameRepository(pull) ? { branch: pull.headRef } : { ref: `refs/pull/${pull.number}/head` });
/** The head's name in a message: the branch, or the ref. */
export const headName = (pull: PullSnapshot): string => { const f = headFetch(pull); return "branch" in f ? `head branch ${f.branch}` : `head ${f.ref}`; };
/** A fetch of the pull request's head (the contributor loop's Integrate, rebase false), not a refresh of the base. */
const isHeadFetch = (r: Refresh, pull: PullSnapshot): boolean => {
  if (r.payload.rebase !== false) return false;
  const f = headFetch(pull);
  return "ref" in f ? r.payload.ref === f.ref : r.payload.branch === f.branch && pull.headRef !== pull.baseRef;
};
/** Integrate's refreshes of the run's base, oldest first: a fetch of the head is not one. */
export const baseRefreshes = (evidence: readonly EvidenceRecord[], pull: PullSnapshot): Refresh[] => refreshes(evidence, INTEGRATE_STAGE).filter((r) => !isHeadFetch(r, pull));

const contributorConflict = (pull: PullSnapshot, detail: string): HoldReason => ({
  id: "conflict",
  reason: `it conflicts with its base branch ${pull.baseRef}${detail}, and GraphLoom's maintenance resolves only a conflict in the changelog alone in contributors' pull requests`,
});

/**
 * Integrate: move the run's base onto the base branch's head (`refresh_base` with `rebase`, the change still empty), carry
 * the pull request's change onto it (`pr-apply`), have what conflicts resolved, and refresh once more, so the change sits
 * on what the latest refresh on it found. Later refreshes carry the change on (the controller's three-way move) when the
 * base moved meanwhile, at most `MAX_BASE_MOVES` times.
 *
 * The profile's changelog (docs/design-pr-maintain.md §13.5) is settled before any resolver: a conflict in it is merged
 * deterministically when both sides only added entries, and after every carry, conflicted or not, the change's entries
 * are checked (moved into the current first section when a release left them under a released one). In the contributor
 * loop (`holds: "label"`) Integrate first fetches the pull request's head branch, resolves nothing but a changelog-only
 * conflict, and holds anything else.
 */
export function integration(evidence: readonly EvidenceRecord[], pull: PullSnapshot, profile: Profile, digest: string | undefined, stale: Stale = never, fetchHead: boolean | "if-present" = "if-present"): Integration {
  const state = integrationOf(evidence, pull, profile, digest, stale, fetchHead);
  // The contributor loop holds a pull request it cannot rebase (its head gone, no shared history); a failure a resume may
  // fix (a fetch, a crashed job) still stops the run.
  if (profile.maintain.holds === "label" && state.kind === "failed" && !state.retryable) return { kind: "held", hold: { id: "integrate", reason: `GraphLoom could not rebase it: ${state.reason}` }, reason: state.reason, refs: state.refs };
  return state;
}

function integrationOf(evidence: readonly EvidenceRecord[], pull: PullSnapshot, profile: Profile, digest: string | undefined, stale: Stale, fetchHead: boolean | "if-present"): Integration {
  const contributor = profile.maintain.holds === "label";
  const clPath = profile.fix.changelog?.path;
  const held = (hold: HoldReason, reason: string, refs: string[]): Integration => ({ kind: "held", hold, reason, refs });
  if (contributor) {
    const fetches = refreshes(evidence, INTEGRATE_STAGE).filter((r) => isHeadFetch(r, pull));
    const head = fetches.at(-1);
    if ((fetchHead === true || (fetchHead === "if-present" && head !== undefined)) && (head === undefined || (head.payload.error !== undefined && stale(head.record)))) return { kind: "head-refresh" };
    if (head?.payload.error !== undefined) return held({ id: "head-fetch", reason: `its ${headName(pull)} could not be fetched to merge its changelog` }, `the ${headName(pull)} could not be fetched: ${head.payload.error}`, [head.record.ref]);
  }
  const all = baseRefreshes(evidence, pull);
  const moves = all.filter((r) => r.payload.moved).length;
  const rebase = moves < MAX_BASE_MOVES;
  const first = all.find((r) => r.payload.error === undefined);
  if (first === undefined) {
    const failed = all.at(-1);
    if (failed !== undefined && !stale(failed.record)) return { kind: "failed", refs: [failed.record.ref], retryable: true, record: failed.record, reason: `the base branch ${pull.baseRef} could not be fetched: ${failed.payload.error}` };
    return { kind: "refresh", rebase: true, reason: `move the run onto ${pull.baseRef}'s current head before carrying the pull request onto it` };
  }
  const applies = applyRuns(evidence).filter((a) => a.run.index > first.index && a.head === pull.headSha);
  const apply = applies.at(-1);
  if (apply === undefined || (apply.report === undefined && stale(apply.run.record))) return { kind: "apply", base: first.payload.base };
  if (apply.report === undefined) {
    return { kind: "failed", refs: [apply.run.record.ref], retryable: true, record: apply.run.record, reason: `pr-apply could not carry the pull request onto ${first.payload.base.slice(0, 12)} (${apply.run.command.stderrTail.trim().slice(-300) || `exit ${apply.run.command.exitCode}`})` };
  }
  if (apply.report.kind !== "applied") {
    return { kind: "failed", refs: [apply.run.record.ref], retryable: false, record: apply.run.record, reason: apply.report.kind === "head-missing" ? `the pull request's head ${pull.headSha.slice(0, 12)} is not in the repository` : `the pull request's head and ${pull.baseRef} share no history` };
  }
  const applied = apply as ApplyRun & { report: ApplyReport };
  if (applied.report.ignoredAdded.length > 0) {
    return { kind: "failed", refs: [applied.run.record.ref], retryable: false, record: applied.run.record, reason: `the pull request adds ${applied.report.ignoredAdded.length === 1 ? "a file" : "files"} the repository ignores (${applied.report.ignoredAdded.slice(0, 5).join(", ")}), which the run cannot carry as its change without dropping ${applied.report.ignoredAdded.length === 1 ? "it" : "them"}: rebase this pull request yourself` };
  }
  // The latest carry-over: a refresh that moved the base after the apply, else the apply itself.
  const lastMove = all.filter((r) => r.payload.moved && r.index > applied.run.index).at(-1);
  const carry: Carry = lastMove !== undefined
    ? { index: lastMove.index, record: lastMove.record, source: lastMove.payload, previous: lastMove.payload.previous, base: lastMove.payload.base }
    : {
        index: applied.run.index,
        record: applied.run.record,
        source: { source: first.payload.source, ...(first.payload.remote !== undefined ? { remote: first.payload.remote } : {}), ...(first.payload.branch !== undefined ? { branch: first.payload.branch } : {}), incoming: applied.report.incoming, incomingTotal: applied.report.incomingTotal, conflicts: applied.report.conflicts, conflictTotal: applied.report.conflictTotal },
        previous: applied.report.mergeBase,
        base: applied.base,
      };
  const conflicted = carry.source.conflicts.map((c) => c.path);
  const clConflicted = clPath !== undefined && conflicted.includes(clPath);
  if (contributor && carry.source.conflictTotal > 0 && (carry.source.conflictTotal > carry.source.conflicts.length || conflicted.some((p) => p !== clPath))) {
    const others = conflicted.filter((p) => p !== clPath);
    return held(contributorConflict(pull, ` in ${others.slice(0, 5).join(", ")}${carry.source.conflictTotal > conflicted.length ? " and more" : ""}`), `rebasing onto ${pull.baseRef} conflicts in ${conflicted.join(", ")}: not the changelog alone`, [carry.record.ref]);
  }
  // The changelog after this carry: its entries as each side's diff since the merge base gives them (pr-apply's report).
  const clDiffs = applied.report.changelog;
  const step = (resolved: boolean): ChangelogStep | undefined =>
    clPath === undefined
      ? undefined
      : changelogStep({
          path: clPath,
          since: evidence.slice(carry.index + 1),
          digest,
          change: clDiffs?.ours,
          changeComplete: clDiffs?.oursComplete ?? true,
          ...(carry.index === applied.run.index && clDiffs !== undefined ? { base: clDiffs.theirs } : {}),
          conflicted: clConflicted,
          resolved,
        });
  const clFailed = (s: Extract<ChangelogStep, { kind: "failed" }>): Integration =>
    contributor ? held({ id: "changelog", reason: `its changelog ${clPath} could not be settled after rebasing it onto ${pull.baseRef}: ${s.problems.slice(0, 3).join("; ")}` }, s.reason, s.refs) : { kind: "changelog-failed", reason: s.reason, refs: s.refs };
  let clNote: string | undefined;
  if (carry.source.conflictTotal > 0) {
    // Settled once every conflicted file was observed on the current change with no marker and a refresh followed it.
    const latest = all.at(-1)!;
    const settledByRefresh = latest.index > carry.index && latest.record.candidateDigest === digest && !latest.payload.moved && latest.payload.conflictTotal === 0;
    const clean = conflicted.every((p) => {
      const f = observedFile(evidence, p, digest);
      return f !== undefined && !hasConflictMarkers(f.bytes);
    });
    if (!(settledByRefresh && clean)) {
      let rest = conflicted;
      if (clConflicted) {
        const s = step(false)!;
        if (s.kind === "observe" || s.kind === "write") return { kind: "changelog", step: s };
        if (s.kind === "failed") return clFailed(s);
        if (s.kind === "not-applicable") {
          if (contributor) return held({ id: "changelog", reason: `its changelog ${clPath} conflicts with ${pull.baseRef} in a way GraphLoom does not merge on its own (${s.reason.replace(/^the deterministic merge of \S+ does not apply: /, "")})` }, s.reason, s.refs);
          clNote = s.reason;
        } else rest = conflicted.filter((p) => p !== clPath);
      }
      if (rest.length === 0) {
        if (settledByRefresh) {
          const f = observedFile(evidence, clPath!, digest);
          if (f === undefined) return { kind: "changelog", step: { kind: "observe", reason: `observe ${clPath} on the current change` } };
        } else return { kind: "refresh", rebase, reason: `${clPath}'s conflict is merged: refresh the base again so the change sits on its current head` };
      } else return { kind: "conflicts", carry, conflicted: rest, rebase, ...(clNote !== undefined ? { changelog: clNote } : {}) };
    }
  }
  // After every carry, conflicted or not: the changelog's entries placed and checked (a resolver's resolution only checked).
  let clReason: string | undefined;
  const s0 = step(false);
  const s = s0?.kind === "not-applicable" ? step(true) : s0;
  if (s !== undefined) {
    if (s.kind === "observe" || s.kind === "write") return { kind: "changelog", step: s };
    if (s.kind === "failed") return clFailed(s);
    if (s.kind === "settled") clReason = s.reason;
  }
  const current = all.filter((r) => r.record.candidateDigest === digest && r.index > applied.run.index).at(-1);
  if (current === undefined) return { kind: "refresh", rebase, reason: `the change moved since the base was last refreshed: refresh it so the change sits on ${pull.baseRef}'s current head` };
  const r = current.payload;
  if (r.error !== undefined) {
    if (stale(current.record)) return { kind: "refresh", rebase, reason: `refresh the base again: it could not be fetched before the operator's resume` };
    return { kind: "failed", refs: [current.record.ref], retryable: true, record: current.record, reason: `the base branch ${pull.baseRef} could not be fetched: ${r.error}` };
  }
  if (r.conflictTotal > 0) {
    if (contributor && r.conflicts.some((c) => c.path !== clPath)) return held(contributorConflict(pull, ` in ${r.conflicts.map((c) => c.path).filter((p) => p !== clPath).slice(0, 5).join(", ")}`), `the base moved during the run and conflicts again`, [current.record.ref]);
    return { kind: "conflicts", carry: { index: current.index, record: current.record, source: r, previous: r.previous, base: r.base }, conflicted: r.conflicts.map((c) => c.path), rebase };
  }
  if (r.behind && rebase) return { kind: "refresh", rebase, reason: `${pull.baseRef} moved to ${r.head.slice(0, 12)}: carry the change onto it` };
  const where = `${pull.baseRef} at ${r.base.slice(0, 12)}`;
  return {
    kind: "done",
    refresh: current,
    apply: applied,
    moves,
    reason: `${r.behind ? `the change sits on ${where}, the base of the last of ${moves} moves this run allows; ${pull.baseRef} has since moved on` : `the pull request's change sits on ${where}${carry.source.conflictTotal > 0 ? `, its conflicts in ${conflicted.join(", ")} resolved` : ""}`}${clReason !== undefined ? `; ${clReason}` : ""}`,
    ...(clReason !== undefined ? { changelog: clReason } : {}),
  };
}

// ---------------------------------------------------------------------------
// Check

export interface CheckJob {
  tier: "first" | "full" | "final";
  instruction: string;
  commands: Array<{ id: string; argv: string[]; timeoutMs?: number }>;
}

const plain = (c: ProfileCommand) => ({ id: c.id, argv: [...c.argv], ...(c.timeoutMs !== undefined ? { timeoutMs: c.timeoutMs } : {}) });

/** What a final command that keeps its resources sees set to `1` (issue-fix's `GRAPHLOOM_KEEP_RESOURCES`). */
export const KEEP_RESOURCES_ENV = "GRAPHLOOM_KEEP_RESOURCES";

/**
 * The checks on the rebased change, in issue-fix's tiers (docs/design-issue-fix-graph.md, "The final command tier"): the
 * pull request's regression tests, each through the runner the profile selects for it, with the cheap commands (every
 * non-final command when the profile declares no cheap one); the full commands once those pass; the final commands last.
 */
export function checkJobs(profile: Profile, tests: readonly PullTest[]): CheckJob[] {
  const fix = profile.fix;
  const tiered = fix.commands.some((c) => commandTier(c) === "cheap");
  const testCommands = tests.map((t, i) => ({ id: `${TEST_COMMAND_PREFIX}${i + 1}`, argv: fix.runner.argv(t.ref), timeoutMs: fix.regressionTimeoutMs }));
  const first = fix.commands.filter((c) => (tiered ? commandTier(c) === "cheap" : commandTier(c) !== "final")).map(plain);
  const full = tiered ? fix.commands.filter((c) => commandTier(c) === "full").map(plain) : [];
  const final = finalCommands(fix).map((c) => ({ id: c.id, argv: [...(c.keepResources === true ? ["env", `${KEEP_RESOURCES_ENV}=1`] : []), ...c.argv], ...(c.timeoutMs !== undefined ? { timeoutMs: c.timeoutMs } : {}) }));
  return [
    ...(testCommands.length + first.length > 0 ? [{ tier: "first" as const, instruction: tiered ? "Cheap checks of the rebased pull request" : "Checks of the rebased pull request", commands: [...testCommands, ...first] }] : []),
    ...(full.length > 0 ? [{ tier: "full" as const, instruction: "Full checks of the rebased pull request", commands: full }] : []),
    ...(final.length > 0 ? [{ tier: "final" as const, instruction: "Final checks of the rebased pull request", commands: final }] : []),
  ];
}

export interface CommandResult { id: string; run?: Run; problem?: string }

export type Checking =
  | { kind: "run"; job: CheckJob; tests: PullTest[] }
  | { kind: "failed"; job: CheckJob; failures: Array<{ id: string; run: Run; problem: string }>; tests: PullTest[] }
  | { kind: "done"; tests: PullTest[]; ran: string[]; refs: string[] };

/** A run of `id` in a checkout of candidate `digest`, after preparation. */
function candidateRun(evidence: readonly EvidenceRecord[], id: string, digest: string | undefined): Run | undefined {
  return runs(evidence, id).filter((r) => r.checkout?.from === "candidate" && r.checkout.phase === "run" && digest !== undefined && r.record.candidateDigest === digest).at(-1);
}

/** Why a check's run does not pass, or undefined when it does: it failed, changed files, or (a test) its report does not show it passed. */
function problemOf(profile: Profile, run: Run, test: PullTest | undefined): string | undefined {
  if (!succeeded(run.command)) return `${run.command.id} ${run.command.timedOut === true ? "timed out" : `exited ${run.command.exitCode ?? "on a signal"}`}`;
  if (run.checkout !== undefined && run.checkout.mutations.length > 0) return `${run.command.id} changed ${run.checkout.mutations.join(", ")} in its checkout`;
  if (test !== undefined) {
    const outcome = profile.fix.runner.outcome(run.command.report?.text ?? "", test.ref);
    if (outcome !== "passed") return `${test.name} (${test.path}) ${outcome} in the report of ${run.command.id}`;
  }
  return undefined;
}

/** Check: each tier's job runs once on the candidate; every command must pass, change nothing, and every test pass in its report. */
export function checking(evidence: readonly EvidenceRecord[], history: readonly EvidenceRecord[], profile: Profile, pull: PullSnapshot, digest: string | undefined): Checking {
  const apply = latestApply([...history, ...evidence], pull.headSha);
  const tests = apply === undefined ? [] : pullTests(profile.fix, apply.report.added);
  const jobs = checkJobs(profile, tests);
  const ran: string[] = [];
  const refs: string[] = [];
  for (const job of jobs) {
    const results = job.commands.map((c) => ({ c, run: candidateRun(evidence, c.id, digest) }));
    if (results.some((r) => r.run === undefined)) return { kind: "run", job, tests };
    const failures = results.flatMap(({ c, run }) => {
      const test = c.id.startsWith(TEST_COMMAND_PREFIX) ? tests[Number(c.id.slice(TEST_COMMAND_PREFIX.length)) - 1] : undefined;
      const problem = problemOf(profile, run!, test);
      return problem === undefined ? [] : [{ id: c.id, run: run!, problem }];
    });
    if (failures.length > 0) return { kind: "failed", job, failures, tests };
    ran.push(...job.commands.map((c) => c.id));
    refs.push(...results.map((r) => r.run!.record.ref));
  }
  return { kind: "done", tests, ran, refs };
}

// ---------------------------------------------------------------------------
// Push

export type Pushing =
  | { kind: "compose"; base: string }
  | { kind: "failed"; reason: string; refs: string[]; retryable: boolean; record?: EvidenceRecord }
  | { kind: "push"; compose: ComposeReport & { kind: "composed" }; attempts: number; last?: PushResult; /** The evidence index of the last attempt, or of the compose: a merge queue read counts only after it. */ since: number }
  /** In the merge queue (docs/design-pr-maintain.md §19.6), read right before the push, which was not made. */
  | { kind: "queued"; reason: string; refs: string[] }
  | { kind: "done"; outcome: "pushed" | "superseded"; compose: ComposeReport & { kind: "composed" }; result: PushResult; reason: string };

/** The run's current base: the latest Integrate refresh's, else the pull request's apply base. */
export function currentBase(evidence: readonly EvidenceRecord[]): string | undefined {
  return refreshes(evidence, INTEGRATE_STAGE).filter((r) => r.payload.error === undefined).at(-1)?.payload.base;
}

/**
 * Push: compose the commits on the run's base with the checked tree (`pr-compose`), then push them to the pull request's
 * head branch with the lease the pull request's head at Inspect (`push-branch`). Done when the remote head is the
 * composed commit (pushed, or found there), or when the lease was lost (the head moved on; nothing was overwritten).
 */
export function pushing(evidence: readonly EvidenceRecord[], pull: PullSnapshot, digest: string | undefined, stale: Stale = never): Pushing {
  const base = currentBase(evidence);
  if (base === undefined) return { kind: "failed", refs: [], retryable: false, reason: "no refresh of the run's base was recorded, so the commits to push have no base" };
  const compose = composeRuns(evidence).filter((c) => c.base === base && c.head === pull.headSha && c.run.record.candidateDigest === digest).at(-1);
  if (compose === undefined || (compose.report === undefined && stale(compose.run.record))) return { kind: "compose", base };
  if (compose.report === undefined) return { kind: "failed", refs: [compose.run.record.ref], retryable: true, record: compose.run.record, reason: `pr-compose could not compose the commits (${compose.run.command.stderrTail.trim().slice(-300) || `exit ${compose.run.command.exitCode}`})` };
  if (compose.report.kind === "empty") return { kind: "failed", refs: [compose.run.record.ref], retryable: false, reason: `the rebased pull request changes nothing on ${pull.baseRef} at ${base.slice(0, 12)}: the base already holds its change. Close it, or push it yourself` };
  const composed = compose.report;
  const results = pushResults(evidence).filter((r) => r.index > compose.run.index);
  const last = results.at(-1);
  if (last !== undefined && (last.outcome === "pushed" || last.outcome === "reconciled") && last.commit === composed.commit && last.expectedHead === pull.headSha) {
    return { kind: "done", outcome: "pushed", compose: composed, result: last, reason: `pushed ${composed.commit.slice(0, 12)} to ${pull.headRef} (lease ${pull.headSha.slice(0, 12)})${last.outcome === "reconciled" ? ", found already there" : ""}` };
  }
  if (last !== undefined && last.outcome === "lease-lost" && last.expectedHead === pull.headSha && last.remoteHead !== undefined && last.remoteHead !== pull.headSha) {
    return { kind: "done", outcome: "superseded", compose: composed, result: last, reason: `${pull.headRef} moved to ${last.remoteHead.slice(0, 12)} during the run (the lease was ${pull.headSha.slice(0, 12)}): nothing was pushed or overwritten` };
  }
  const since = last?.index ?? compose.run.index;
  // Only a profile with `merge.via: "queue"` has this read made (graph.ts).
  const queue = queueRead(evidence, pull.number, PUSH_STAGE, stale, since);
  if (queue.kind === "read" && queue.item.queueEntry !== null) return { kind: "queued", refs: queue.refs, reason: `not pushed: ${heldText(pull, queue.item.queueEntry)}` };
  return { kind: "push", compose: composed, attempts: results.length, since, ...(last !== undefined ? { last } : {}) };
}

/** The pull request as a push left it, for Approve to go on with (§13.7): the head is the commit the push put there. */
export function pushedPull(evidence: readonly EvidenceRecord[], pull: PullSnapshot, digest: string | undefined): PullSnapshot | undefined {
  const pushed = pushing(evidence, pull, digest);
  return pushed.kind === "done" && pushed.outcome === "pushed" ? { ...pull, headSha: pushed.compose.commit } : undefined;
}

/** A push failure that says pushing may not happen here: no push token, or the push package not served. */
const PUSH_NOT_ENABLED = /is not granted|github\.pushTokenEnv|does not serve executor|github-push credential|no executor/i;

/**
 * Why the contributor loop holds at Push (docs/design-pr-maintain.md §13.5), or undefined when the push goes on: the push
 * grant is missing (`granted` is the run view's; a validator, which does not see it, reads "no push dispatched" as the
 * grant missing, since the graph dispatches whenever it is there), GitHub refused the push, or the rebased change is
 * empty. A failure a resume may fix (an outcome that stayed unknown, a crashed compose) is not a hold.
 */
export function pushHold(state: Pushing, pull: PullSnapshot, granted = false): HoldReason | undefined {
  const notEnabled: HoldReason = { id: "push-not-enabled", reason: `its conflict with ${pull.baseRef} is only in the changelog and GraphLoom merged it, but pushing is not enabled for GraphLoom here` };
  if (state.kind === "failed") return state.retryable ? undefined : { id: "push", reason: `its rebased branch cannot be pushed: ${state.reason}` };
  if (state.kind !== "push") return undefined;
  const last = state.last;
  if (last === undefined) return granted ? undefined : notEnabled;
  if (last.outcome === "failed" && PUSH_NOT_ENABLED.test(last.summary)) return notEnabled;
  if (!["pushed", "reconciled", "lease-lost", "ambiguous", "failed"].includes(last.outcome)) return { id: "push-refused", reason: `GitHub refused the push of its rebased branch (${last.outcome}: ${last.summary.slice(0, 200)})` };
  return undefined;
}

export { CHECK_STAGE, PUSH_STAGE };
