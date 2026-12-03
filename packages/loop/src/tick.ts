// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { LoopCandidate } from "@graphloom/sdk";
import type { LoopDefinition } from "./definition.js";
import { decide, runKey, type Decision, type KnownKey, type SubmissionState } from "./engine.js";

/** The longest idempotency key the hub accepts, in bytes (its store and its submit route both enforce it). */
export const MAX_RUN_KEY_BYTES = 256;

/** What the host knows of a key: the hub's scheduling state (absent for an archived entry the index no longer holds) and whether it is archived. */
export interface KeyView { state?: string; archived: boolean }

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
  | { kind: "candidates"; candidates: readonly LoopCandidate[] }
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
 * candidate goes through `decide()` with the keys the hub already knows.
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
  const decided = decide({
    loop, now: input.now, candidates: rest, knownKeys, ...(input.generations !== undefined ? { generations: input.generations } : {}),
    liveRunCount: input.liveRunCount, startsToday: input.startsToday,
  });
  let next = 0;
  const decisions = outcome.candidates.map((candidate, index): Decision => tooLong.has(index)
    ? { action: "skip", subject: candidate.key, key: keys[index]!, generation: generationOf(input.generations, candidate.key), reason: "run key too long" }
    : decided[next++]!);
  return { kind: "decided", decisions };
}
