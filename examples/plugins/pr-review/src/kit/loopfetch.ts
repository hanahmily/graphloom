// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * What a review graph's Fetch does itself when a loop started the run (docs/design-pr-triage-loop.md §2). `graphloom task new`
 * fetches the head, pins it and writes the task with the merge base as its base; a loop's task has only the request, and its run
 * starts at the remote's default branch head. So the guard (kit/commands.ts) reports what is missing, and this module plans the
 * answer from the evidence:
 *
 * - the head commit is not in the repository (guard exit 4): `refresh_base` with `ref: refs/pull/<N>/head` fetches it (read only,
 *   the base does not move) and records where the ref stands. A review pins the commit it started on (docs/design-pr-triage-loop.md
 *   §6.1): a ref that stands at another commit is no reason to stop, because the pinned commit came with the fetch when the head only
 *   moved forward. The run ends `superseded`, a successful no-op, only when the guard, run again after the fetch, still finds the
 *   pinned commit missing (a force-push replaced it);
 * - the run's base is not the head's merge base (guard exit 5, the pull request is behind its base branch): the worktree's HEAD is
 *   moved to the merge base with a soft reset (the run's branch follows, the index and files stay), so `HEAD` means what every prompt and measurement says it means (the base the change
 *   is read against) and the head's tree is then checked out over it as always.
 */
import { BASE_REFRESH_SCHEMA, type BaseRefreshRecord, type EnvironmentCommand, type EvidenceRecord } from "@graphloom/sdk";
import { GUARD_BEHIND, GUARD_NO_HEAD, GUARD_UNRELATED } from "./commands.js";
import { COMMAND, FETCH_STAGE } from "./constants.js";
import { commandRuns, isObject, outputTail, type CommandRun } from "./evidence.js";
import type { ProfileGraph } from "./profile.js";
import { requestedPull } from "./request.js";

export const ALIGN_ID = "base-align";

/** The most refreshes or realignments one Fetch makes before it asks the supervisor. */
const MAX_TRIES = 2;

const ALIGN = 'set -eu; mb="$1"; git -c core.hooksPath=/dev/null cat-file -e "$mb^{commit}"; git -c core.hooksPath=/dev/null reset --soft "$mb"; echo "base=$(git rev-parse --verify HEAD)"';

/** Moves the worktree's HEAD (not its files) to the head's merge base. */
export const alignCommand = (mergeBase: string): EnvironmentCommand => ({ id: ALIGN_ID, argv: ["sh", "-c", ALIGN, ALIGN_ID, mergeBase] });

/** The ref GitHub serves a pull request's head under. */
export const pullRef = (number: number): string => `refs/pull/${number}/head`;

export type LoopFetch =
  /** The guard found nothing for the loop to do (it passed, or failed for another reason). */
  | { state: "none" }
  | { state: "refresh"; ref: string; why: string }
  | { state: "align"; command: EnvironmentCommand; why: string }
  /** What the guard failed on is now done: run it, and the checkout after it, again. */
  | { state: "again"; why: string }
  | { state: "superseded"; reason: string; refs: string[] }
  | { state: "failed"; reason: string; refs: string[]; retryable: boolean };

const index = (evidence: readonly EvidenceRecord[], record: EvidenceRecord): number => evidence.indexOf(record);

/** The pull request's `refresh_base` records, oldest first. */
function refreshes(evidence: readonly EvidenceRecord[], ref: string): Array<{ record: EvidenceRecord; payload: BaseRefreshRecord }> {
  return evidence.flatMap((record) => (isObject(record.payload) && record.payload.schema === BASE_REFRESH_SCHEMA && record.payload.stageId === FETCH_STAGE && record.payload.ref === ref ? [{ record, payload: record.payload as unknown as BaseRefreshRecord }] : []));
}

/** What a failed guard asks of Fetch in a loop start, from the evidence after it. */
export function loopFetch(evidence: readonly EvidenceRecord[], pull: { number: number; head: string }, guard: CommandRun): LoopFetch {
  const code = guard.command.exitCode;
  const at = index(evidence, guard.record);
  if (code === GUARD_UNRELATED) return { state: "failed", reason: "the pull request's head shares no history with the run's base, so there is no merge base to review it against", refs: [guard.record.ref], retryable: false };
  if (code === GUARD_NO_HEAD) {
    const ref = pullRef(pull.number);
    const made = refreshes(evidence, ref);
    const after = made.filter((r) => index(evidence, r.record) > at);
    if (after.length === 0) {
      // The pinned commit is still missing after a fetch that succeeded before this guard run: GitHub's ref no longer leads to it
      // (the head was force-pushed away), so there is nothing to review.
      const done = made.filter((r) => index(evidence, r.record) < at && r.payload.error === undefined);
      if (done.length > 0) {
        const seen = done.at(-1)!;
        return { state: "superseded", reason: `the pinned commit ${pull.head.slice(0, 12)} cannot be fetched: it is not in the repository after fetching ${ref}, which stands at ${seen.payload.head.slice(0, 12)} (the head was replaced, not merged into)`, refs: [seen.record.ref] };
      }
      if (made.length >= MAX_TRIES) return { state: "failed", reason: `the head ${pull.head.slice(0, 12)} is still not in the repository after ${made.length} fetches of ${ref}`, refs: made.map((r) => r.record.ref), retryable: true };
      return { state: "refresh", ref, why: `the head ${pull.head.slice(0, 12)} is not in the repository: fetch ${ref}` };
    }
    const last = after.at(-1)!;
    if (last.payload.error !== undefined) return { state: "failed", reason: `${ref} could not be fetched: ${last.payload.error}`, refs: [last.record.ref], retryable: true };
    // The ref may stand at another commit than the pinned one (the head moved since the request was written): the pinned commit is
    // reviewed all the same when the fetch brought it, which the guard, run again, decides.
    return { state: "again", why: last.payload.head === pull.head ? `${ref} was fetched at the head the request names` : `${ref} was fetched; it stands at ${last.payload.head.slice(0, 12)}, so check whether the pinned commit ${pull.head.slice(0, 12)} came with it` };
  }
  if (code === GUARD_BEHIND) {
    const mergeBase = outputTail(guard.command, 200).trim().split(/\s+/).find((w) => /^[0-9a-f]{40}$/.test(w));
    if (mergeBase === undefined) return { state: "failed", reason: `the guard found the run's base is not the head's merge base but did not name it: ${outputTail(guard.command, 300)}`, refs: [guard.record.ref], retryable: false };
    const aligns = commandRuns(evidence, ALIGN_ID);
    const after = aligns.filter((r) => index(evidence, r.record) > at);
    if (after.length === 0) {
      if (aligns.length >= MAX_TRIES) return { state: "failed", reason: `the run's base is still not the head's merge base after ${aligns.length} moves of HEAD`, refs: aligns.map((r) => r.record.ref), retryable: true };
      return { state: "align", command: alignCommand(mergeBase), why: `the pull request is behind its base branch: move HEAD to the merge base ${mergeBase.slice(0, 12)}, so the change is read against it` };
    }
    const last = after.at(-1)!;
    if (last.command.exitCode !== 0) return { state: "failed", reason: `moving HEAD to the merge base failed: ${outputTail(last.command, 300)}`, refs: [last.record.ref], retryable: true };
    return { state: "again", why: `HEAD is at the merge base ${mergeBase.slice(0, 12)}` };
  }
  return { state: "none" };
}

/** The outcome label of a run that ended because the pull request moved past the head its request names, before anything was read. */
export const SUPERSEDED_OUTCOME = "superseded";

/**
 * Whether Fetch ended the run superseded: the latest head guard found the head not in the repository, and the pull ref, read
 * again, stands at another commit. Nothing was read, checked out, reviewed or posted. The graph stops `complete` with the
 * outcome `superseded` on it, and Fetch's validators accept the same evidence, so the run's path ends at an accepted terminal
 * Fetch (a skipped success, as issue-fix's Triage ends) and the loop treats the subject as done for that head.
 */
export function supersededFetch(evidence: readonly EvidenceRecord[], pull: { number: number; head: string }): Extract<LoopFetch, { state: "superseded" }> | undefined {
  const guard = commandRuns(evidence, COMMAND.guard).at(-1);
  if (guard === undefined || guard.command.exitCode !== GUARD_NO_HEAD) return undefined;
  const lf = loopFetch(evidence, pull, guard);
  return lf.state === "superseded" ? lf : undefined;
}

/**
 * What Fetch's validators say when the run is superseded (undefined when it is not): the pull request the request names, read
 * from the request itself because nothing was read from GitHub, and the evidence of `supersededFetch`.
 */
export function supersededPass(evidence: readonly EvidenceRecord[], request: string | undefined, profile: { project: string }, graph: ProfileGraph): string | undefined {
  const pull = requestedPull(request ?? "", profile, graph);
  if ("problem" in pull) return undefined;
  const moved = supersededFetch(evidence, pull);
  return moved === undefined ? undefined : `superseded before anything was read: ${moved.reason}; nothing was reviewed or posted`;
}

/** Appended to each of Fetch's requirement statements: the one case in which none of it is read (`supersededFetch`). */
export const SUPERSEDED_CLAUSE = " Alternative: when the head the request names is not in the repository and stays absent after the pull request's ref is fetched read-only (the head was replaced by a force-push and is no longer served), nothing is read, checked out or reviewed and the requirement holds as superseded: the run ends successful with the outcome `superseded`. A head that merely moved on (a merge of the base, a later push) is not that: the commit the request names is reviewed, whatever the head is now.";
