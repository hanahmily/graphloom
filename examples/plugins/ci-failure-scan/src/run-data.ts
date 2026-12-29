// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * What a run's evidence says, in one place for the graph and the validators: the profile, the window, the scan, the excerpts,
 * the clusters and the summary recomputed from them. Everything is recomputed from evidence, never trusted from a record, so the
 * validators and the graph cannot disagree.
 */
import type { EvidenceRecord } from "@graphloom/sdk";
import { isDeepStrictEqual } from "node:util";
import { clusterFailures, groupFailures, type Cluster } from "./cluster.js";
import { COMMAND } from "./constants.js";
import { commandRuns, isObject } from "./evidence.js";
import type { Excerpt } from "./extract.js";
import { extractState } from "./extraction.js";
import type { LedgerState } from "./ledger.js";
import type { Scan } from "./model.js";
import { ProfileError, parseProfile, type Profile } from "./profile.js";
import { scanState } from "./scan.js";
import { buildSummary, type Summary } from "./summary.js";
import { windowOfRequest, type Window } from "./window.js";

export type Loaded<T> = { ok: true; value: T } | { ok: false; status: "failed" | "inconclusive"; reason: string };

export interface Task {
  profile: Profile;
  window: Window;
}

export function loadTask(config: unknown, request: string | undefined): Loaded<Task> {
  let profile: Profile;
  try {
    profile = parseProfile(config);
  } catch (err) {
    if (err instanceof ProfileError) return { ok: false, status: config === undefined ? "inconclusive" : "failed", reason: err.message };
    throw err;
  }
  const window = windowOfRequest(request);
  if (window === undefined) return { ok: false, status: "failed", reason: "the task's request names no window: it must contain window:<yyyy-mm-ddThhZ>, for example \"Scan CI failures for window:2026-12-28T14Z.\"" };
  return { ok: true, value: { profile, window } };
}

export interface Scanned extends Task {
  scan: Scan;
  ledger: LedgerState;
}

/** The scan the evidence completes, or why it does not yet. */
export function loadScan(task: Task, evidence: readonly EvidenceRecord[]): Loaded<Scanned> {
  const state = scanState(task.profile, task.window, evidence);
  if (state.kind === "problem") return { ok: false, status: "failed", reason: state.problem };
  if (state.kind !== "done") return { ok: false, status: "inconclusive", reason: state.kind === "ledger" ? "the ledger has not been read" : `the scan still needs ${state.reads.length}${state.reads.length === 8 ? " or more" : ""} ${state.phase} read(s): ${state.reads[0]!.label}` };
  return { ok: true, value: { ...task, scan: state.scan, ledger: state.ledger } };
}

export interface Extracted extends Scanned {
  excerpts: ReadonlyMap<string, Excerpt>;
}

export function loadExtracted(scanned: Scanned, evidence: readonly EvidenceRecord[]): Loaded<Extracted> {
  const state = extractState(scanned.profile, scanned.scan, evidence);
  if (state.kind === "problem") return { ok: false, status: "failed", reason: state.problem };
  if (state.kind === "reads") return { ok: false, status: "inconclusive", reason: `the extraction still needs ${state.reads.length}${state.reads.length === 8 ? " or more" : ""} log read(s): ${state.reads[0]!.label}` };
  return { ok: true, value: { ...scanned, excerpts: state.excerpts } };
}

export interface Clustered extends Extracted {
  clusters: Cluster[];
  summary: Summary;
  /** The headlines of the day's earlier scans, from the ledger (the page's list). */
  earlier: ReadonlyMap<string, string>;
}

export function loadClustered(extracted: Extracted): Clustered {
  const clusters = clusterFailures(extracted.profile, extracted.scan, extracted.excerpts);
  return { ...extracted, clusters, summary: buildSummary(extracted.profile, extracted.window, extracted.scan, clusters, extracted.ledger), earlier: extracted.ledger.headlines };
}

/** Scan, extraction and clustering from the evidence, or the first step that has not completed. */
export function loadAll(config: unknown, request: string | undefined, evidence: readonly EvidenceRecord[]): Loaded<Clustered> {
  const task = loadTask(config, request);
  if (!task.ok) return task;
  const scanned = loadScan(task.value, evidence);
  if (!scanned.ok) return scanned;
  const extracted = loadExtracted(scanned.value, evidence);
  if (!extracted.ok) return extracted;
  return { ok: true, value: loadClustered(extracted.value) };
}

/** What the summary record command wrote, the newest: the parsed JSON, or why there is none. */
export function recordedSummary(evidence: readonly EvidenceRecord[]): { found: false } | { found: true; ok: boolean; data: unknown; text: string } {
  const run = commandRuns(evidence, COMMAND.summaryRecord).at(-1);
  if (run === undefined) return { found: false };
  if (!run.ok) return { found: true, ok: false, data: undefined, text: run.text };
  try {
    return { found: true, ok: true, data: JSON.parse(run.text) as unknown, text: run.text };
  } catch {
    return { found: true, ok: false, data: undefined, text: run.text };
  }
}

/** What `value` is once it has been through JSON, as a record carries it. */
export const asRecorded = (value: unknown): unknown => JSON.parse(JSON.stringify(value)) as unknown;

/** The first top-level key two recorded objects differ on, for a message. */
export function firstDifference(expected: unknown, actual: unknown): string {
  if (!isObject(expected) || !isObject(actual)) return "the recorded value is not an object";
  for (const key of new Set([...Object.keys(expected), ...Object.keys(actual)])) if (!isDeepStrictEqual(expected[key], actual[key])) return key;
  return "none";
}

/** The entries a scan writes to the ledger's history: one per failed job, `<fingerprint>-<runId>-<attempt>-<jobId>`, so a rescan unions and the read counts distinct runs. */
export const histEntries = (scan: Scan, excerpts: ReadonlyMap<string, Excerpt>): string[] =>
  [...new Set([...groupFailures(scan, excerpts)].flatMap(([fp, g]) => g.failures.map((f) => `${fp}-${f.runId}-${f.attempt}-${f.jobId}`)))].sort();

/** The ledger entries a scan writes: one per failed job it read (`<runId>-<attempt>-<jobId>`). */
export const ledgerEntries = (scan: Scan): string[] => [...new Set(scan.failures.map((f) => `${f.runId}-${f.attempt}-${f.jobId}`))].sort();
