// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * What a run's evidence says, in one place for the graph and the validators:
 * the profile, the observations, the plan recomputed from them, the write
 * results and the records. Everything here is recomputed from evidence, never
 * trusted from a record, so the validators and the graph cannot disagree.
 */
import { isDeepStrictEqual } from "node:util";
import type { EvidenceRecord } from "@graphloom/sdk";
import { HOUSEKEEPING_STAGE, WRITE_OPERATIONS } from "./constants.js";
import { inspectState, observationPayloads, parseObservations, stagePayloads, type Observations, type Payload, isRecord } from "./observations.js";
import { plan as makePlan, type Plan } from "./plan.js";
import { ProfileError, parseProfile, type Profile } from "./profile.js";
import { batchesOf, parseWrite, type Batch, type WriteResult } from "./writes.js";

export type Loaded<T> = { ok: true; value: T } | { ok: false; status: "failed" | "inconclusive"; reason: string };

export function loadProfile(config: unknown): Loaded<Profile> {
  try {
    return { ok: true, value: parseProfile(config) };
  } catch (err) {
    if (err instanceof ProfileError) return { ok: false, status: config === undefined ? "inconclusive" : "failed", reason: err.message };
    throw err;
  }
}

export interface Inspected { profile: Profile; observations: Observations; plan: Plan }

/** The profile, the completed observations's observations and the plan they make. */
export function loadInspected(evidence: readonly EvidenceRecord[], config: unknown): Loaded<Inspected> {
  const profile = loadProfile(config);
  if (!profile.ok) return profile;
  const payloads = observationPayloads(evidence, HOUSEKEEPING_STAGE);
  const state = inspectState(profile.value, payloads);
  if (state.kind === "problem") return { ok: false, status: "failed", reason: state.problem };
  if (state.kind === "next") return { ok: false, status: "inconclusive", reason: `the inspection has run ${payloads.length} job(s) and still needs ${state.step.key}` };
  const observations = parseObservations(payloads, profile.value);
  return { ok: true, value: { profile: profile.value, observations, plan: makePlan(observations, profile.value) } };
}

/** Everything the node's `record` jobs wrote under `label`, in order: a long plan is recorded in parts. */
export const recordedParts = (evidence: readonly EvidenceRecord[], label: string): unknown[] =>
  stagePayloads(evidence, HOUSEKEEPING_STAGE).filter((p) => p["operation"] === "record" && p["label"] === label).map((p) => p["data"]);

/** What the node's `record` job wrote under `label`, the newest. */
export const recordedData = (evidence: readonly EvidenceRecord[], label: string): unknown => recordedParts(evidence, label).at(-1);

export const hasRecord = (evidence: readonly EvidenceRecord[], label: string): boolean =>
  stagePayloads(evidence, HOUSEKEEPING_STAGE).some((p) => p["operation"] === "record" && p["label"] === label);

/** What `value` is once it has been through JSON, as a record carries it. */
export const asRecorded = (value: unknown): unknown => JSON.parse(JSON.stringify(value)) as unknown;

/** The first top-level key two recorded objects differ on, for a message. */
export function firstDifference(expected: unknown, actual: unknown): string {
  if (!isRecord(expected) || !isRecord(actual)) return "the recorded value is not an object";
  for (const key of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
    if (!isDeepStrictEqual(expected[key], actual[key])) return key;
  }
  return "none";
}

export interface Applied {
  batches: Batch[];
  /** The write payloads, in order. */
  payloads: Payload[];
  /** Each parsed in order; a payload that does not parse is a problem. */
  results: WriteResult[];
  problems: string[];
}

/** The write results the apply stage has recorded, against the batches the plan means. */
export function loadApplied(evidence: readonly EvidenceRecord[], plan: Plan): Applied {
  const payloads = stagePayloads(evidence, HOUSEKEEPING_STAGE, { recovery: true }).filter((p) => (WRITE_OPERATIONS as readonly string[]).includes(String(p["operation"])));
  const results: WriteResult[] = [];
  const problems: string[] = [];
  for (const payload of payloads) {
    const parsed = parseWrite(payload);
    if (parsed.ok) results.push(parsed.value);
    else problems.push(parsed.problem);
  }
  return { batches: batchesOf(plan), payloads, results, problems };
}
