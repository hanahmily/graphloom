// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { LoopCandidate } from "@graphloom/sdk";
import type { LoopDefinition } from "./definition.js";

export type SubmissionState = "queued" | "running" | "waiting" | "blocked" | "failed" | "succeeded" | "canceled" | "archived";

export interface KnownKey { state: SubmissionState; generation: number }

export interface DecideInput {
  loop: LoopDefinition;
  /** One UTC instant; informational, the engine reads no clock. */
  now: string;
  candidates: readonly LoopCandidate[];
  /** Run key to the latest known submission of that key. */
  knownKeys: ReadonlyMap<string, KnownKey> | Readonly<Record<string, KnownKey>>;
  /** Current generation per subject (the store's); a subject absent here is at 0. */
  generations?: ReadonlyMap<string, number> | Readonly<Record<string, number>>;
  liveRunCount: number;
  startsToday: number;
  /**
   * The hub's subject lock (docs/design-run-hub.md): a subject another submission holds, with the reason to show (`held by
   * s-... (running)`). Such a candidate is skipped; it is not a stop of the line.
   */
  subjectLocks?: ReadonlyMap<string, string>;
  /** The loop is held (stop the line, docs/design-loop.md section 8.1): no candidate starts, each is skipped with this. */
  held?: { subject: string; outcome: string };
  /**
   * Group name (`LoopCandidate.group`) to the runs of this loop that are live or queued in it now, each as the reason shows it
   * (`s-... (running)`). Read only with `limits.maxLivePerGroup`.
   */
  liveGroups?: ReadonlyMap<string, readonly string[]>;
}

export type Decision =
  | { action: "start"; subject: string; key: string; generation: number; taskArgs: string[]; group?: string }
  | { action: "skip"; subject: string; key: string; generation: number; reason: string };

export function runKey(loopName: string, subject: string, generation: number): string {
  return `loop:${loopName}:${subject}:${generation}`;
}

function lookup<V>(m: ReadonlyMap<string, V> | Readonly<Record<string, V>> | undefined, key: string): V | undefined {
  if (m === undefined) return undefined;
  if (m instanceof Map) return m.get(key);
  const r = m as Readonly<Record<string, V>>;
  return Object.hasOwn(r, key) ? r[key] : undefined;
}

function existingReason(state: SubmissionState): string {
  switch (state) {
    case "queued":
    case "running":
    case "waiting":
      return `live: already ${state}`;
    case "blocked":
      return "blocked: waiting for the operator, subject skipped (resume or cancel the run, or unpark the subject)";
    case "failed":
      return `${state}: needs the operator (unpark)`;
    case "succeeded":
    case "canceled":
      return `already ${state}; not restarted`;
    case "archived":
      return "archived; not restarted";
  }
}

/**
 * Pure: which candidates to start this tick, and why each other one is skipped. In order: a duplicate, a key the hub knows, a
 * subject another submission holds, a held loop, then the caps.
 */
export function decide(input: DecideInput): Decision[] {
  const { loop, candidates, liveRunCount, startsToday } = input;
  const caps = [
    { name: "maxStartsPerTick", room: loop.limits.maxStartsPerTick },
    { name: "maxLiveRuns", room: loop.limits.maxLiveRuns - liveRunCount },
    { name: "maxStartsPerDay", room: loop.limits.maxStartsPerDay === undefined ? Number.POSITIVE_INFINITY : loop.limits.maxStartsPerDay - startsToday },
  ];
  let started = 0;
  const seen = new Set<string>();
  // An exclusivity group's one start per tick (LoopCandidate.exclusive): the subject that took it.
  const groupStarted = new Map<string, string>();
  // Starts this tick per `group`, which count against `maxLivePerGroup` beside the runs already live.
  const groupLimit = loop.limits.maxLivePerGroup;
  const groupStartedNow = new Map<string, string[]>();
  return candidates.map((candidate): Decision => {
    const subject = candidate.key;
    const duplicate = seen.has(subject);
    seen.add(subject);
    const generation = lookup(input.generations, subject) ?? 0;
    const key = runKey(loop.name, subject, generation);
    if (duplicate) return { action: "skip", subject, key, generation, reason: "duplicate subject in this tick" };
    const known = lookup(input.knownKeys, key);
    if (known) return { action: "skip", subject, key, generation, reason: existingReason(known.state) };
    const locked = input.subjectLocks?.get(subject);
    if (locked !== undefined) return { action: "skip", subject, key, generation, reason: locked };
    if (input.held !== undefined) return { action: "skip", subject, key, generation, reason: `held by ${input.held.subject} (${input.held.outcome})` };
    if (groupLimit !== undefined && candidate.group !== undefined) {
      const live = [...(input.liveGroups?.get(candidate.group) ?? []), ...(groupStartedNow.get(candidate.group) ?? [])];
      if (live.length >= groupLimit) return { action: "skip", subject, key, generation, reason: `waiting: ${live.length} run${live.length === 1 ? "" : "s"} of group ${JSON.stringify(candidate.group)} ${live.length === 1 ? "is" : "are"} live (${live.join(", ")}); maxLivePerGroup ${groupLimit}; offered again when it has ended` };
    }
    const taken = candidate.exclusive !== undefined ? groupStarted.get(candidate.exclusive) : undefined;
    if (taken !== undefined) return { action: "skip", subject, key, generation, reason: `deferred: one ${JSON.stringify(candidate.exclusive)} start per tick (${taken} started first); offered again next tick` };
    const blocking = caps.find((c) => c.room - started <= 0);
    if (blocking) return { action: "skip", subject, key, generation, reason: `${blocking.name} reached` };
    started += 1;
    if (candidate.exclusive !== undefined) groupStarted.set(candidate.exclusive, subject);
    if (groupLimit !== undefined && candidate.group !== undefined) groupStartedNow.set(candidate.group, [...(groupStartedNow.get(candidate.group) ?? []), `${subject} (starting this tick)`]);
    return { action: "start", subject, key, generation, taskArgs: [...candidate.taskArgs], ...(candidate.group !== undefined ? { group: candidate.group } : {}) };
  });
}
