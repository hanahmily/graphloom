// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Whether a pull request's head that moved while a review ran is still the same change (docs/design-pr-triage-loop.md §6.1). An
 * author who merges the base branch into the pull request moves the head without touching the change: the files the pull request
 * changes hold the same added and removed lines. Such a move must not make the review stale (the trigger label would stay and the
 * loop would review the same change again); a real push must.
 *
 * The identity is the pull request's own diff, as GitHub serves it for each head: for every changed file its path, previous path,
 * status and its added and removed lines in order, with no context line, hunk header or line number (a base merge shifts those).
 * Two heads are the same change when the two file lists are equal under that identity. It FAILS CLOSED: a patch GitHub omitted
 * (binary, too large), a list that was not read whole, a head that moved again while the files were read, or any read that failed
 * says "changed", never "same". A rebase or force-push whose diff carries the same lines is the same change too (the identity is
 * content, not ancestry); one that edits a line is not.
 *
 * The check is the plugin's: the transition executor stays strict about the head it is given. A same-change move hands it the new
 * head as `expectedHead`, so a push after this check still leaves the label alone.
 */
import type { EvidenceRecord } from "@graphloom/sdk";
import { isObject, producer } from "./evidence.js";
import { PUBLISH_STAGE } from "./constants.js";
import type { PullRequest } from "./request.js";
import { pullFile, READS, readResult, type PullFile, type ReadSpec } from "./snapshot.js";

const PULL = READS.find((r) => r.key === "pull")!;
const FILES = READS.find((r) => r.key === "files")!;

/** A read that failed this often is not tried again: the move is then treated as a change. */
const MAX_FAILED_READS = 2;

/** One file of a pull request's diff reduced to what the change is: path, rename, status and the added and removed lines. */
function identity(f: PullFile): string | undefined {
  // No patch, or one GitHub cut: the lines are not known, so nothing can be said of the file.
  if (f.patch === null || f.patchOmitted) return undefined;
  const lines = f.parsed.lines.filter((l) => l.kind !== "ctx").map((l) => `${l.kind === "add" ? "+" : "-"}${l.text}`);
  return JSON.stringify([f.path, f.previousPath, f.status, lines]);
}

/** Whether `live` (the files of the pull request at its current head) are the change `reviewed` (at the reviewed head) was. */
export function sameChange(reviewed: readonly PullFile[], live: readonly PullFile[]): { same: boolean; reason: string } {
  if (reviewed.length === 0 || live.length === 0) return { same: false, reason: "a file list is empty, so there is nothing to compare" };
  if (reviewed.length !== live.length) return { same: false, reason: `the pull request changes ${live.length} files now and changed ${reviewed.length} when it was reviewed` };
  const ids = (files: readonly PullFile[]): string[] | undefined => {
    const out: string[] = [];
    for (const f of files) {
      const id = identity(f);
      if (id === undefined) return undefined;
      out.push(id);
    }
    return out.sort();
  };
  const a = ids(reviewed);
  const b = ids(live);
  if (a === undefined || b === undefined) return { same: false, reason: "GitHub gave no patch for a changed file, so its lines cannot be compared" };
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return { same: false, reason: "the added and removed lines of the changed files differ" };
  return { same: true, reason: "every changed file holds the same added and removed lines" };
}

export type HeadMove =
  /** The next read the check needs (the pull request's metadata, or a page of its files). */
  | { state: "read"; spec: ReadSpec; cursor?: string; why: string }
  /**
   * The check is done. `head` is the head to bind a write to: the live head when the move is a same change, else the reviewed one
   * (a write bound to it finds the pull request elsewhere and leaves it alone).
   */
  | { state: "settled"; head: string; moved: boolean; same: boolean; reason: string; refs: string[] };

const HEAD = /^[0-9a-f]{40}$/;

/** The Publish stage's own reads: the Fetch ones are the snapshot's, and other pages (reviews) are another flow. */
const publishReads = (evidence: readonly EvidenceRecord[]): EvidenceRecord[] => evidence.filter((e) => producer(e)?.stageId === PUBLISH_STAGE);

/** Reads of an executor that produced no result: a failure. */
function failedReads(evidence: readonly EvidenceRecord[], spec: ReadSpec): number {
  return evidence.filter((e) => {
    if (producer(e)?.executorId !== spec.pin.id) return false;
    const github = isObject(e.payload) ? e.payload.github : undefined;
    return !(isObject(github) && (isObject(github.item) || Array.isArray(github.items)));
  }).length;
}

const failed = (pr: Pick<PullRequest, "head">, reason: string, refs: string[] = []): HeadMove => ({ state: "settled", head: pr.head, moved: true, same: false, reason, refs });

/**
 * Where the head stands, from the Publish stage's reads: the pull request's metadata, and when its head is not the reviewed one,
 * its files at that head and its metadata once more (the head must have held while the files were read). `reviewed` is the file
 * list the review's snapshot holds.
 */
export function headMove(allEvidence: readonly EvidenceRecord[], pr: Pick<PullRequest, "head">, reviewed: readonly PullFile[]): HeadMove {
  const evidence = publishReads(allEvidence);
  const pull = readResult(evidence, PULL);
  const headOf = (item: Record<string, unknown> | undefined): string | undefined => {
    const sha = isObject(item?.head) ? (item!.head as { sha?: unknown }).sha : undefined;
    return typeof sha === "string" && HEAD.test(sha) ? sha : undefined;
  };
  if (pull === undefined) {
    if (failedReads(evidence, PULL) >= MAX_FAILED_READS) return failed(pr, "the pull request's current head could not be read");
    return { state: "read", spec: PULL, why: "read where the pull request's head stands now: a base merge moves it without changing the change" };
  }
  const live = headOf(pull.item);
  if (live === undefined) return failed(pr, "the pull request's current head is not a commit id", pull.refs);
  if (live === pr.head) return { state: "settled", head: pr.head, moved: false, same: true, reason: "the head did not move", refs: pull.refs };
  const files = readResult(evidence, FILES);
  if (files === undefined) {
    if (failedReads(evidence, FILES) >= MAX_FAILED_READS) return failed(pr, "the pull request's files at its current head could not be read", pull.refs);
    return { state: "read", spec: FILES, why: `the head moved to ${live.slice(0, 12)}: read the files it changes, to see whether the change is the reviewed one` };
  }
  if (!files.complete) {
    if (files.nextCursor === null) return failed(pr, "the pull request's files could not be read whole", files.refs);
    if (failedReads(evidence, FILES) >= MAX_FAILED_READS + 8) return failed(pr, "the pull request's files could not be read whole", files.refs);
    return { state: "read", spec: FILES, cursor: files.nextCursor, why: "read the next page of the changed files at the new head" };
  }
  // The head must be the same before the files were read and after: every metadata read of this stage names `live`, and the latest comes after the last page of files.
  const at = (ref: string): number => evidence.findIndex((e) => e.ref === ref);
  const pulls = evidence.filter((e) => producer(e)?.executorId === PULL.pin.id && isObject(e.payload) && isObject(e.payload.github) && isObject(e.payload.github.item));
  if (pulls.some((e) => headOf((e.payload as { github: { item: Record<string, unknown> } }).github.item) !== live)) return failed(pr, "the pull request's head moved again while its files were read", [...pull.refs, ...files.refs]);
  if (Math.max(...pull.refs.map(at)) < Math.max(...files.refs.map(at))) {
    if (failedReads(evidence, PULL) >= MAX_FAILED_READS) return failed(pr, "the pull request's head could not be confirmed after its files were read", [...pull.refs, ...files.refs]);
    return { state: "read", spec: PULL, why: "read the pull request's head again: it must not have moved while its files were read" };
  }
  const refs = [...pull.refs, ...files.refs];
  const liveFiles = files.items.flatMap((raw) => pullFile(raw) ?? []);
  if (liveFiles.length !== files.items.length) return failed(pr, "a changed file of the current head could not be read", refs);
  const verdict = sameChange(reviewed, liveFiles);
  const why = `the head moved to ${live.slice(0, 12)} and ${verdict.reason}`;
  return verdict.same ? { state: "settled", head: live, moved: true, same: true, reason: why, refs } : failed(pr, why, refs);
}
