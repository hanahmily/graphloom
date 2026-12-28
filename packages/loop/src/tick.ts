// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { LoopCandidate, LoopSkipped } from "@graphloom/sdk";
import type { LoopDefinition } from "./definition.js";
import { decide, runKey, type Decision, type KnownKey, type SubmissionState } from "./engine.js";

/** The longest idempotency key the hub accepts, in bytes (its store and its submit route both enforce it). */
export const MAX_RUN_KEY_BYTES = 256;

/**
 * What the host knows of a key: the hub's scheduling state (absent for an archived entry the index no longer holds) and whether
 * it is archived; for the outcome scan also its submission id, a succeeded run's plugin outcome label (`skipped`) and whether
 * its last launch was killed for memory.
 */
export interface KeyView { state?: string; archived: boolean; id?: string; outcome?: string; memoryKilled?: boolean; canceledWhileBlocked?: boolean }

/** What the hub's subject lock says of a subject: the submission holding it and its state. */
export interface SubjectView { id: string; state: string }

/**
 * What a loop's run became, as the loop's stop-the-line rule reads it (docs/design-loop.md section 8.1): undefined while it is
 * live (queued, starting, running, exiting, stopping, waiting, paused); otherwise its outcome text and whether it is bad. Bad
 * is `blocked` (the hub needs the operator), `failed` and `canceled`, live or archived; a succeeded run (`succeeded (skipped)`
 * included) is not, nor an archived one whose final state the archive index no longer holds. With `hold: "subject"`, a run
 * canceled while it was blocked is not bad either: the operator's cancel resolved that subject.
 */
export function runOutcome(view: KeyView, hold: "loop" | "subject" = "loop"): { outcome: string; bad: boolean } | undefined {
  const memory = view.memoryKilled === true ? " (killed for memory)" : "";
  // Under `hold: "subject"` an operator's cancel of a run that was blocked is how the blocked subject is resolved (§8.1): not a fault.
  if (hold === "subject" && view.state === "canceled" && view.canceledWhileBlocked === true) return { outcome: `canceled while blocked${view.archived ? " (archived)" : ""}`, bad: false };
  if (view.archived) {
    if (view.state === "failed" || view.state === "canceled") return { outcome: `${view.state}${memory} (archived)`, bad: true };
    if (view.state === "succeeded") return { outcome: `succeeded${view.outcome !== undefined ? ` (${view.outcome})` : ""} (archived)`, bad: false };
    return { outcome: "archived", bad: false };
  }
  if (view.state === "blocked" || view.state === "failed" || view.state === "canceled") return { outcome: `${view.state}${memory}`, bad: true };
  if (view.state === "succeeded") return { outcome: `succeeded${view.outcome !== undefined ? ` (${view.outcome})` : ""}`, bad: false };
  return undefined;
}

/**
 * Whether the hold on the loop has outlived its cause (docs/design-loop.md section 8.1). Only a hold from a run that was
 * `blocked` can: that run waits for the operator, and when it later succeeded (the operator resumed it and it finished), was
 * canceled or was archived, the operator has acted on it. A hold from a run that ended `failed` or `canceled` is the operator's
 * to look at and stays until `loop release`, as does a run still live or still blocked, and a key the hub does not know.
 * Undefined when the hold stays, else why it may be lifted.
 */
export function holdReleasable(heldOutcome: string, view: KeyView | undefined): string | undefined {
  if (view === undefined || !heldOutcome.startsWith("blocked")) return undefined;
  if (view.archived) {
    if (view.state === "failed") return undefined;
    return view.state === "succeeded" ? "succeeded (archived)" : view.state === "canceled" ? "canceled (archived)" : "archived";
  }
  if (view.state === "succeeded") return `succeeded${view.outcome !== undefined ? ` (${view.outcome})` : ""}`;
  if (view.state === "canceled") return "canceled";
  return undefined;
}

/** The plugin's outcome label of a succeeded run as `runOutcome` words it (`succeeded (merged)`), or undefined for any other outcome. */
export function succeededLabel(outcome: string): string | undefined {
  return /^succeeded \(([^()]*)\)(?: \(archived\))?$/.exec(outcome)?.[1];
}

/** A loop's run records as the outcome scan needs them (the loop store's `LoopState`). */
export interface ScanState {
  generations: Readonly<Record<string, number>>;
  submissions: Readonly<Record<string, { subject: string; key: string; generation: number; intentAt: string; runId?: string; group?: string; abandonedAt?: string; settled?: unknown }>>;
}

/**
 * Pure: the outcomes the loop has not recorded yet, oldest intent first, and the first bad one (the hold it triggers). Only a
 * started, unsettled run of its subject's current generation is looked at: an older generation was unparked, so the operator
 * has seen it. A key the hub does not know, or a live one, is left for a later scan.
 */
export function scanOutcomes(state: ScanState, lookup: (key: string) => KeyView | undefined, options: { hold?: "loop" | "subject" } = {}): { settled: Array<{ key: string; outcome: string; bad: boolean }>; first?: { subject: string; key: string; runId: string; submissionId?: string; outcome: string } } {
  const records = Object.values(state.submissions)
    .filter((r) => r.runId !== undefined && r.abandonedAt === undefined && r.settled === undefined && r.generation === (Object.hasOwn(state.generations, r.subject) ? state.generations[r.subject]! : 0))
    .sort((a, b) => (a.intentAt < b.intentAt ? -1 : a.intentAt > b.intentAt ? 1 : a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const settled: Array<{ key: string; outcome: string; bad: boolean }> = [];
  let first: ReturnType<typeof scanOutcomes>["first"];
  for (const r of records) {
    const view = lookup(r.key);
    if (view === undefined) continue;
    const end = runOutcome(view, options.hold ?? "loop");
    if (end === undefined) continue;
    // A loop that holds by subject leaves a blocked run unrecorded and unheld: only its own subject waits (the engine skips its key),
    // and its later end (resumed and succeeded, failed, canceled) is read when it comes.
    if (options.hold === "subject" && !view.archived && view.state === "blocked") continue;
    settled.push({ key: r.key, ...end });
    if (end.bad && first === undefined) first = { subject: r.subject, key: r.key, runId: r.runId!, ...(view.id !== undefined ? { submissionId: view.id } : {}), outcome: end.outcome };
  }
  return { settled, ...(first !== undefined ? { first } : {}) };
}

/**
 * Pure: the subjects whose run is blocked now (a live, non-final run the hub needs the operator for), oldest intent first. Read
 * from the hub's answer at each call, never recorded: a resumed, canceled or archived run drops out by itself. Only a started run
 * of its subject's current generation counts (an older one was unparked, so the operator has seen it).
 */
export function blockedSubjects(state: ScanState, lookup: (key: string) => KeyView | undefined): Array<{ subject: string; key: string; runId: string; submissionId?: string }> {
  const out: Array<{ subject: string; key: string; runId: string; submissionId?: string }> = [];
  const records = Object.values(state.submissions)
    .filter((r) => r.runId !== undefined && r.abandonedAt === undefined && r.generation === (Object.hasOwn(state.generations, r.subject) ? state.generations[r.subject]! : 0))
    .sort((a, b) => (a.intentAt < b.intentAt ? -1 : a.intentAt > b.intentAt ? 1 : a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  for (const r of records) {
    const view = lookup(r.key);
    if (view === undefined || view.archived || view.state !== "blocked") continue;
    out.push({ subject: r.subject, key: r.key, runId: r.runId!, ...(view.id !== undefined ? { submissionId: view.id } : {}) });
  }
  return out;
}

/**
 * The engine's state for a hub submission. A tombstone is `archived` whatever its final state was; starting, exiting and
 * stopping are running (each holds a slot), paused is waiting. A state this code does not know is treated as live (never restarted).
 */
export function mapHubState(hubState: string | undefined, options: { archived: boolean }): SubmissionState {
  if (options.archived) return "archived";
  switch (hubState) {
    case "queued": return "queued";
    case "starting":
    case "running":
    case "exiting":
    case "stopping": return "running";
    case "paused":
    case "waiting": return "waiting";
    case "blocked":
    case "failed":
    case "succeeded":
    case "canceled": return hubState;
    default: return "running";
  }
}

/** The evaluator's outcome without its transcript (what a tick needs of it). */
export type TickOutcome =
  | { kind: "candidates"; candidates: readonly LoopCandidate[]; skipped?: readonly LoopSkipped[] }
  | { kind: "refused"; reason: string }
  | { kind: "blocked"; reason: string }
  | { kind: "deferred"; until: string; reason: string };

export type TickResult =
  | { kind: "decided"; decisions: Decision[] }
  | { kind: "refused"; reason: string }
  | { kind: "blocked"; reason: string }
  | { kind: "deferred"; until: string; reason: string };

export interface TickDecisionsInput {
  loop: LoopDefinition;
  /** One UTC instant; informational. */
  now: string;
  outcome: TickOutcome;
  /** The hub's answer for a run key (its real scope), or undefined when the hub has no submission or tombstone for it. */
  lookup: (key: string) => KeyView | undefined;
  /** The store's current generation per subject; absent means 0. */
  generations?: ReadonlyMap<string, number> | Readonly<Record<string, number>>;
  /** Live hub submissions whose key starts with `loop:<name>:`. */
  liveRunCount: number;
  startsToday: number;
  /** The hub's subject lock: the submission holding a subject, or undefined when none does (scoped as the loop's submissions are). */
  lookupSubject?: (subject: string) => SubjectView | undefined;
  /** The loop is held (docs/design-loop.md section 8.1): nothing starts. */
  held?: { subject: string; outcome: string };
  /**
   * The loop's recorded submissions (its store's), read only when the definition sets `limits.maxLivePerGroup`: a record with a
   * `group` that has not ended counts toward its group while the hub says its key is live or queued.
   */
  submissions?: ScanState["submissions"];
}

/**
 * Pure: the runs of this loop that are live or queued now, by group. A record counts while the hub knows its key as queued,
 * running or waiting, or while its submit is still unresolved (an intent with no run id that was not abandoned); a blocked run
 * waits for the operator and holds nothing (as in `liveRunCount` under `hold: "subject"`), and an ended or archived one is over. A recorded settlement does not matter: a blocked run the operator resumed is live again.
 */
export function liveGroupRuns(submissions: ScanState["submissions"] | undefined, lookup: (key: string) => KeyView | undefined): Map<string, string[]> {
  const live = new Map<string, string[]>();
  if (submissions === undefined) return live;
  const records = Object.values(submissions)
    .filter((r) => r.group !== undefined && r.abandonedAt === undefined)
    .sort((a, b) => (a.intentAt < b.intentAt ? -1 : a.intentAt > b.intentAt ? 1 : a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  for (const r of records) {
    const view = lookup(r.key);
    let holder: string;
    if (view === undefined) {
      if (r.runId !== undefined) continue;
      holder = `${r.subject} (submit pending)`;
    } else {
      if (view.archived) continue;
      const state = mapHubState(view.state, { archived: false });
      if (state !== "queued" && state !== "running" && state !== "waiting") continue;
      holder = `${view.id ?? r.subject} (${view.state ?? "live"})`;
    }
    const list = live.get(r.group!) ?? [];
    list.push(holder);
    live.set(r.group!, list);
  }
  return live;
}

function generationOf(generations: TickDecisionsInput["generations"], subject: string): number {
  if (generations === undefined) return 0;
  if (generations instanceof Map) return generations.get(subject) ?? 0;
  const record = generations as Readonly<Record<string, number>>;
  return Object.hasOwn(record, subject) ? record[subject]! : 0;
}

/**
 * Pure: the engine's decisions for one tick, and the evaluator's outcome as a tick result. A candidate whose run key would
 * exceed the hub's key limit is skipped with `run key too long` (never truncated, and it uses none of the caps); every other
 * candidate goes through `decide()` with the keys the hub already knows. Each subject the hook skipped (its `skipped`, with its
 * reason) follows as a skip decision with that reason; it is never started and uses none of the caps.
 */
export function tickDecisions(input: TickDecisionsInput): TickResult {
  const { outcome } = input;
  if (outcome.kind === "refused") return { kind: "refused", reason: outcome.reason };
  if (outcome.kind === "blocked") return { kind: "blocked", reason: outcome.reason };
  if (outcome.kind === "deferred") return { kind: "deferred", until: outcome.until, reason: outcome.reason };

  const { loop } = input;
  const tooLong = new Set<number>();
  const keys: string[] = [];
  outcome.candidates.forEach((candidate, index) => {
    const key = runKey(loop.name, candidate.key, generationOf(input.generations, candidate.key));
    keys.push(key);
    if (Buffer.byteLength(key) > MAX_RUN_KEY_BYTES) tooLong.add(index);
  });
  const knownKeys = new Map<string, KnownKey>();
  outcome.candidates.forEach((candidate, index) => {
    if (tooLong.has(index)) return;
    const key = keys[index]!;
    if (knownKeys.has(key)) return;
    const found = input.lookup(key);
    if (found !== undefined) knownKeys.set(key, { state: mapHubState(found.state, { archived: found.archived }), generation: generationOf(input.generations, candidate.key) });
  });
  const rest = outcome.candidates.filter((_, index) => !tooLong.has(index));
  const subjectLocks = new Map<string, string>();
  if (input.lookupSubject !== undefined) {
    for (const candidate of rest) {
      if (subjectLocks.has(candidate.key)) continue;
      const holder = input.lookupSubject(candidate.key);
      if (holder !== undefined) subjectLocks.set(candidate.key, `held by ${holder.id} (${holder.state})`);
    }
  }
  const decided = decide({
    loop, now: input.now, candidates: rest, knownKeys, ...(input.generations !== undefined ? { generations: input.generations } : {}),
    liveRunCount: input.liveRunCount, startsToday: input.startsToday, subjectLocks,
    ...(loop.limits.maxLivePerGroup !== undefined && outcome.candidates.some((c) => c.group !== undefined) ? { liveGroups: liveGroupRuns(input.submissions, input.lookup) } : {}),
    ...(input.held !== undefined ? { held: input.held } : {}),
  });
  let next = 0;
  const decisions = outcome.candidates.map((candidate, index): Decision => tooLong.has(index)
    ? { action: "skip", subject: candidate.key, key: keys[index]!, generation: generationOf(input.generations, candidate.key), reason: "run key too long" }
    : decided[next++]!);
  const offered = new Set(outcome.candidates.map((c) => c.key));
  const seen = new Set<string>();
  for (const skip of outcome.skipped ?? []) {
    // The reply was validated (no key twice, none also a candidate); this keeps the decisions sound for any caller.
    if (offered.has(skip.key) || seen.has(skip.key)) continue;
    seen.add(skip.key);
    const generation = generationOf(input.generations, skip.key);
    decisions.push({ action: "skip", subject: skip.key, key: runKey(loop.name, skip.key, generation), generation, reason: skip.reason });
  }
  return { kind: "decided", decisions };
}
