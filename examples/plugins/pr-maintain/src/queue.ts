// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * GitHub's merge queue as the loop and the nodes judge it (docs/design-pr-maintain.md §19), for a profile with `merge.via: "queue"`:
 * where a pull request stands with the queue, from one `list-queue-history` item, and how many entries this loop has in it. Pure: the
 * hook reads the item from its round's results, a node from the run's evidence, and both decide by `standing`.
 */
import type { EvidenceRecord } from "@graphloom/sdk";
import { LIST_QUEUE_HISTORY } from "./constants.js";
import type { NextJob, Stale } from "./contributor.js";
import { jobResults, short, type JobResult, type PullSnapshot } from "./evidence.js";
import type { MaintainSection, Profile } from "./profile.js";

/** Whether the profile merges through the merge queue; without it nothing here is read or judged. */
export const queueMode = (m: Pick<MaintainSection, "merge">): boolean => m.merge?.via === "queue";

export interface QueueEntry {
  state: string | null;
  position: number | null;
  enqueuedAt: string | null;
  enqueuer: string | null;
  /** Whether it was made for the pull request's current head; null (or absent, in the listing) when that is not known. */
  atHead?: boolean | null;
}

export interface QueueEvent {
  id: string;
  event: "added" | "removed";
  createdAt: string | null;
  actor: string | null;
  reason: string | null;
  /** A removal's: the head of the queue's own workflow run (`merge_group`); null when GitHub names none, as for a conflict. */
  beforeCommit: string | null;
}

/** One pull request of `list-queue-history`. */
export interface QueueItem {
  number: number;
  headSha: string | null;
  baseRef: string | null;
  mergeQueueEnabled: boolean;
  queueEntry: QueueEntry | null;
  headSince: string | null;
  /** Oldest first. */
  events: QueueEvent[];
  complete: boolean;
}

export type Standing =
  | { kind: "queued"; entry: QueueEntry }
  | { kind: "no-queue" }
  /**
   * Taken out of the queue at this head (§19.5). `times`: removals at this head; `lastAddition` as below; `settled`: the history was read
   * whole and shows no addition since the last removal, so `times` is all of them.
   */
  | { kind: "removed"; last: QueueEvent; times: number; lastAddition: string | null; settled: boolean }
  /** What the queue did at this head is not known whole: not added either. */
  | { kind: "unknown"; why: string }
  /** Never removed at this head. `lastAddition`: the newest addition's id, whatever head it was of. */
  | { kind: "free"; lastAddition: string | null };

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const obj = (v: unknown): Record<string, unknown> | undefined => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const lower = (s: string): string => s.toLowerCase();

/** A `queueEntry` as GitHub's reads give it (the listing's or the history's); null when the pull request is not queued. */
export function queueEntryOf(raw: unknown): QueueEntry | null {
  const e = obj(raw);
  if (e === undefined) return null;
  return { state: str(e.state), position: typeof e.position === "number" ? e.position : null, enqueuedAt: str(e.enqueuedAt), enqueuer: str(e.enqueuer), ...(typeof e.atHead === "boolean" || e.atHead === null ? { atHead: e.atHead } : {}) };
}

/** An item of `list-queue-history`, or undefined when it does not have the shape of one. */
export function queueItemOf(raw: unknown): QueueItem | undefined {
  const i = obj(raw);
  if (i === undefined || typeof i.number !== "number" || !Array.isArray(i.events)) return undefined;
  const events: QueueEvent[] = [];
  for (const x of i.events) {
    const e = obj(x);
    if (e === undefined || (e.event !== "added" && e.event !== "removed")) return undefined;
    events.push({ id: str(e.id) ?? "", event: e.event, createdAt: str(e.createdAt), actor: str(e.actor), reason: str(e.reason), beforeCommit: str(e.beforeCommit) });
  }
  return { number: i.number, headSha: str(i.headSha), baseRef: str(i.baseRef), mergeQueueEnabled: i.mergeQueueEnabled === true, queueEntry: queueEntryOf(i.queueEntry), headSince: str(i.headSince), events, complete: i.complete === true };
}

/**
 * Where the pull request stands with its base's queue. GitHub names no head on a queue event: an addition is of the current head when
 * it is not older than the head's first sign (`headSince`), and of it too when that time is not known; a removal is of the head its
 * addition was. So an entry of an older head somebody took out does not count against this one.
 */
export function standing(i: QueueItem): Standing {
  if (i.queueEntry !== null) return { kind: "queued", entry: i.queueEntry };
  if (!i.mergeQueueEnabled) return { kind: "no-queue" };
  const since = i.headSince === null ? Number.NaN : Date.parse(i.headSince);
  const ofHead = (e: QueueEvent): boolean => !(e.createdAt !== null && Date.parse(e.createdAt) < since);
  // A removal whose addition was not read counts.
  let addedHere = true;
  let open = false;
  const removals: QueueEvent[] = [];
  for (const e of i.events) {
    if (e.event === "added") {
      addedHere = ofHead(e);
      open = addedHere;
    } else {
      if (addedHere) removals.push(e);
      open = false;
    }
  }
  const lastAddition = i.events.filter((e) => e.event === "added").at(-1)?.id ?? null;
  if (removals.length > 0) return { kind: "removed", last: removals.at(-1)!, times: removals.length, lastAddition, settled: i.complete && !open };
  if (!i.complete) return { kind: "unknown", why: "its merge queue history was not read whole" };
  if (open) return { kind: "unknown", why: "it was added to the merge queue at this head and GitHub shows neither the entry nor its removal yet" };
  return { kind: "free", lastAddition };
}

/** An entry in words: its place, its state and since when. */
export function entryText(e: QueueEntry): string {
  return `${e.position !== null ? `position ${e.position}, ` : ""}${e.state ?? "state unknown"}${e.enqueuedAt !== null ? `, since ${e.enqueuedAt}` : ""}${e.enqueuer !== null ? `, added by ${e.enqueuer}` : ""}${e.atHead === false ? "; made for an older head: GitHub will merge the queued head, without the newer commits" : ""}`;
}

export type Removed = Extract<Standing, { kind: "removed" }>;

/** The queue's own checks failed on the pull request: the one reason Triage judges (§19.5). Any other, and one not known, is a person's or GitHub's. */
export const checksFailed = (s: Removed): boolean => lower(s.last.reason ?? "") === "failed_checks";

/** A removal in words: the reason as GitHub spells it, who and when. */
export const removalText = ({ last, times }: Removed): string =>
  `removed from the merge queue at this head${times > 1 ? ` ${times} times, last` : ""} (${last.reason ?? "no reason given"}${last.actor !== null ? `, by ${last.actor}` : ""}${last.createdAt !== null ? `, ${last.createdAt}` : ""})`;

/** Why a pull request the queue removed at this head is not added again. */
export function removedText(s: Removed): string {
  if (checksFailed(s) && !s.settled) return `${removalText(s)}, and its history was not read whole, or shows an addition since that GitHub lists neither as an entry nor as removed: looked at again next tick`;
  return `${removalText(s)}: not added again; push a new head, or add it by hand`;
}

/** The removal's time as a subject key names it: base-36 seconds, so each removal is judged by a run of its own. */
export function removalStamp(e: QueueEvent): string {
  const at = e.createdAt === null ? Number.NaN : Date.parse(e.createdAt);
  return Number.isNaN(at) ? "0" : Math.floor(at / 1000).toString(36);
}

/** The pull requests whose entry `author` made (compared without case): what `merge.queue.maxQueued` counts. */
export function queuedBy(entries: readonly { number: number; enqueuer: string | null }[], author: string): number[] {
  return entries.filter((e) => e.enqueuer !== null && lower(e.enqueuer) === lower(author)).map((e) => e.number);
}

export const fullText = (numbers: readonly number[], max: number): string => `queue full: ${numbers.length} of ${max} (${numbers.map((n) => `#${n}`).join(", ")})`;

/** Queries one history read may send: the newest 100 events of each pull request, and older ones of the few that have them. */
export const QUEUE_HISTORY_PAGES = 3;

export type QueueRead =
  | { kind: "none" }
  | { kind: "failed"; reason: string; refs: string[] }
  | { kind: "read"; index: number; item: QueueItem; queue?: { entries: { number: number; enqueuer: string | null }[]; complete: boolean }; refs: string[] };

/** The latest read of the pull request's queue history in `stageId` made after evidence `after`; a failure the operator's resume predates is none. */
export function queueRead(evidence: readonly EvidenceRecord[], number: number, stageId: string, stale: Stale, after = -1): QueueRead {
  const r = jobResults(evidence, LIST_QUEUE_HISTORY.id, stageId).filter((x) => x.index > after).at(-1);
  return r === undefined || (r.failure !== undefined && stale(r.record)) ? { kind: "none" } : queueReadOf(r, number);
}

/** What one `list-queue-history` result says of the pull request. */
export function queueReadOf(r: JobResult, number: number): Exclude<QueueRead, { kind: "none" }> {
  const refs = [r.record.ref];
  const item = r.failure === undefined && Array.isArray(r.github?.items) ? r.github.items.map(queueItemOf).find((i) => i?.number === number) : undefined;
  if (item === undefined) return { kind: "failed", refs, reason: `the merge queue could not be read (${(r.failure ?? "no such item").slice(0, 300)})` };
  const queue = obj(r.github?.queue);
  const entries = queue !== undefined && Array.isArray(queue.entries) ? queue.entries.flatMap((x) => { const e = obj(x); return e !== undefined && typeof e.number === "number" ? [{ number: e.number, enqueuer: str(e.enqueuer) }] : []; }) : undefined;
  return { kind: "read", index: r.index, item, refs, ...(entries !== undefined ? { queue: { entries, complete: queue!.complete === true } } : {}) };
}

/** The read itself; `base` also returns that branch's queue. */
export function queueReadJob(profile: Pick<Profile, "owner" | "repo">, p: PullSnapshot, stageId: string, summary: string, base?: string): NextJob {
  return { stageId, executorId: LIST_QUEUE_HISTORY.id, effect: "read", input: { owner: profile.owner, repo: profile.repo, numbers: [p.number], ...(base !== undefined ? { base } : {}), maxPages: QUEUE_HISTORY_PAGES }, summary, onFailure: "return" };
}

/** Why a queued pull request's branch is left alone, for a run's reason. */
export const heldText = (p: PullSnapshot, entry: QueueEntry): string => `pull request #${p.number} at ${short(p.headSha)} is in the merge queue (${entryText(entry)}): its branch is left alone until GitHub merges or removes it`;
