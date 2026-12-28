// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { hydrateEvidence, type DurableRunState } from "@graphloom/controller";
import type { EvidenceRecord, Receipt } from "@graphloom/sdk";
import { FIXTURE_FILE, FIXTURE_FORMAT, type ReplayFixture } from "./fixture.js";
import { createSanitizer, type SanitizeOptions } from "./sanitize.js";

/**
 * The export (docs/design-typescript-core.md §11.2): a stopped run's directory in, a neutralized fixture out. Test tooling,
 * never part of a release: nothing here ships.
 */

/** Top-level state fields no view reads (the supervisor's episodes and case file, bulky bookkeeping): dropped. */
export const DROPPED_FIELDS = [
  "supervisorEpisodes",
  "caseFile",
  "caseFileSeq",
  "pendingDispatch",
  "sourceDirtyBefore",
  "probeLog",
  "remedies",
  "supervisorMark",
  "lastEpisodeMark",
  "supervisorBinding",
  "supervisorSelection",
  "repeatedProposals",
  "versionHistory",
  "toolchains",
  "install",
  "noProgress",
  "managedExecution",
] as const;

export interface ExportOptions {
  name: string;
  description?: string;
  /** Cut the evidence at this ref, inclusive: the state at the moment a decision was made on it. */
  at?: string;
  /**
   * `ep-...` or `ep-...:<turn>`: the supervisor episode whose recorded view gives the run's counters at the cut (budgets,
   * generation, receipts, private state, escalation). The durable state holds only the run's latest values, so a fixture cut
   * in the past takes them from the first episode the decision started; without one they are the latest values, filtered.
   */
  episode?: string;
  sanitize?: SanitizeOptions;
  /** Fields to drop besides DROPPED_FIELDS. */
  drop?: readonly string[];
}

export interface ExportReport {
  evidenceKept: number;
  evidenceDropped: number;
  cutGeneration: number | undefined;
  /** How often each literal replacement matched. */
  replaced: Record<string, number>;
  /** Bytes of the fixture file. */
  bytes: number;
}

/** A run's `state.json`, its `stateDir` pointing at the directory read (so its evidence blobs resolve). */
export function readRunState(runDir: string): DurableRunState {
  const state = JSON.parse(readFileSync(path.join(runDir, "state.json"), "utf8")) as DurableRunState;
  return { ...state, stateDir: path.resolve(runDir) };
}

const opSeq = (id: string | undefined): number | undefined => {
  const m = /^(?:op|env)-(\d+)(?:-|$)/.exec(id ?? "");
  return m === null ? undefined : Number(m[1]);
};

/** The view an episode recorded when it started: what the controller gave the supervisor at the decision. */
interface RecordedView {
  current?: DurableRunState["current"];
  budgets?: DurableRunState["budgets"];
  generation?: number;
  activeVersion?: string;
  stateRevision?: number;
  candidateDigest?: string;
  privateState?: string;
  outstanding?: DurableRunState["outstanding"];
  receipts?: Receipt[];
  openAttempt?: Record<string, boolean>;
  resume?: DurableRunState["lastResume"];
  escalation?: { correctionTrials?: Record<string, number>; handoff?: DurableRunState["handoff"] };
  agentSessions?: Array<{ operationId: string }>;
  validatorBindings?: DurableRunState["validatorBindings"];
}

function recordedView(state: DurableRunState, episode: string): RecordedView {
  const [id, turn] = episode.split(":");
  const episodes = (state.supervisorEpisodes ?? []) as unknown as Array<{ episodeId: string; turn: number; input?: { view?: RecordedView } }>;
  const found = episodes.find((e) => e.episodeId === id && (turn === undefined ? e.turn === 1 : e.turn === Number(turn)));
  if (found?.input?.view === undefined) throw new Error(`no recorded view for episode ${episode}`);
  return found.input.view;
}

/** The state as of an evidence ref: evidence cut, and what a later moment added removed. */
function cutState(state: DurableRunState, at: string, episode: string | undefined): { state: DurableRunState; dropped: number; generation: number } {
  const index = state.evidence.findIndex((e) => e.ref === at);
  if (index < 0) throw new Error(`evidence ref ${at} is not in the run's state`);
  const evidence = hydrateEvidence(state.stateDir, state.evidence.slice(0, index + 1)) as EvidenceRecord[];
  const refs = new Set(evidence.map((e) => e.ref));
  const generation = evidence[index]!.generation ?? 1;
  const lastOp = Math.max(0, ...evidence.map((e) => opSeq((e.payload as { producer?: { operationId?: string } } | undefined)?.producer?.operationId) ?? 0));
  const settledBy = (operationId: string | undefined): boolean => (opSeq(operationId) ?? Infinity) <= lastOp;

  // The live stage at the cut is the one that produced its last evidence: the visits end at that stage's latest visit of a
  // generation the cut reaches (generations are not stages: one generation may hold several transitions).
  const last = (evidence[index]!.payload as { producer?: { stageId?: string; attempt?: number } } | undefined)?.producer;
  const reached = (state.visits ?? []).filter((v) => v.generation <= generation);
  const tailIndex = last === undefined ? -1 : reached.map((v) => v.stageId === last.stageId && v.attempt === last.attempt).lastIndexOf(true);
  const visits = (tailIndex >= 0 ? reached.slice(0, tailIndex + 1) : reached).map((v) => ({ ...v }));
  const tail = visits[visits.length - 1];
  if (tail !== undefined) delete (tail as { ended?: string }).ended;
  const kept = new Set(visits.map((v) => v.seq));
  const base: DurableRunState = {
    ...state,
    evidence,
    generation,
    receipts: state.receipts.filter((r) => r.evidenceRefs.every((ref) => refs.has(ref))),
    visits,
    path: (state.path ?? []).filter((seq) => kept.has(seq)),
    ...(tail !== undefined ? { current: { stageId: tail.stageId, attempt: tail.attempt } } : {}),
    agentSessions: (state.agentSessions ?? []).filter((s) => settledBy(s.operationId)),
    checkJobs: (state.checkJobs ?? []).filter((c) => settledBy(c.operationId)),
    rechecks: (state.rechecks ?? []).filter((c) => c.evidenceRefs.every((ref) => refs.has(ref))),
    outstanding: [],
    evidenceSeq: Number(/^ev-g\d+-(\d+)-/.exec(at)?.[1] ?? evidence.length),
  };
  delete (base as { openAttempt?: unknown }).openAttempt;
  delete (base as { recoveryEpisodeId?: unknown }).recoveryEpisodeId;
  if (episode === undefined) return { state: base, dropped: state.evidence.length - evidence.length, generation };

  const v = recordedView(state, episode);
  const sessions = new Set((v.agentSessions ?? []).map((s) => s.operationId));
  // A field the recorded view lacks was absent then: the run's latest value must not stand in for it.
  const absent = { ...base } as Record<string, unknown>;
  for (const [field, recorded] of [["privateState", v.privateState], ["candidateDigest", v.candidateDigest], ["lastResume", v.resume], ["openAttempt", v.openAttempt]] as const) {
    if (recorded === undefined) delete absent[field];
  }
  const overlaid: DurableRunState = {
    ...(absent as unknown as DurableRunState),
    ...(v.current !== undefined ? { current: v.current } : {}),
    ...(v.budgets !== undefined ? { budgets: v.budgets } : {}),
    ...(v.generation !== undefined ? { generation: v.generation } : {}),
    ...(v.activeVersion !== undefined ? { activeVersion: v.activeVersion } : {}),
    ...(v.stateRevision !== undefined ? { stateRevision: v.stateRevision } : {}),
    ...(v.candidateDigest !== undefined ? { candidateDigest: v.candidateDigest } : {}),
    ...(v.privateState !== undefined ? { privateState: v.privateState } : {}),
    ...(v.outstanding !== undefined ? { outstanding: v.outstanding } : {}),
    ...(v.receipts !== undefined ? { receipts: v.receipts } : {}),
    ...(v.openAttempt !== undefined ? { openAttempt: v.openAttempt } : {}),
    ...(v.resume !== undefined ? { lastResume: v.resume } : {}),
    ...(v.validatorBindings !== undefined ? { validatorBindings: v.validatorBindings } : {}),
    correctionTrials: v.escalation?.correctionTrials ?? {},
    handoff: v.escalation?.handoff ?? {},
    ...(v.agentSessions !== undefined ? { agentSessions: (state.agentSessions ?? []).filter((s) => sessions.has(s.operationId)) } : {}),
  };
  return { state: overlaid, dropped: state.evidence.length - evidence.length, generation: overlaid.generation };
}

/** The fixture for a run's state: cut, hydrated, trimmed and neutralized. */
export function exportReplayFixture(runState: DurableRunState, options: ExportOptions): { fixture: ReplayFixture; report: ExportReport } {
  const cut = options.at !== undefined ? cutState(runState, options.at, options.episode) : undefined;
  if (options.at === undefined && options.episode !== undefined) throw new Error("--episode needs --at: it names the counters at the cut");
  let state = cut?.state ?? { ...runState, evidence: hydrateEvidence(runState.stateDir, runState.evidence) as EvidenceRecord[] };

  const dropped = [...DROPPED_FIELDS, ...(options.drop ?? [])];
  const trimmed: Record<string, unknown> = { ...state };
  for (const key of dropped) delete trimmed[key];
  state = trimmed as unknown as DurableRunState;

  // The run's own identifiers locate the real run: neutral ones keep every reference between them consistent.
  const identifiers: Array<[string, string]> = [[runState.runId, "replay-run"]];
  const submission = /\/(s-[0-9a-f-]{36})(?:\/|$)/.exec(JSON.stringify(runState.intake))?.[1];
  if (submission !== undefined) identifiers.push([submission, "s-replay"]);
  const sanitizer = createSanitizer({ ...options.sanitize, replace: [...identifiers, ...(options.sanitize?.replace ?? [])] });
  const neutral = sanitizer.value(state);

  // The pinned config's digest is checked when the controller reads it back (`taskConfigValue`): it follows the text.
  if (neutral.intake.config !== undefined) {
    neutral.intake = { ...neutral.intake, config: { ...neutral.intake.config, sha256: createHash("sha256").update(neutral.intake.config.text).digest("hex") } };
  }

  const fixture: ReplayFixture = {
    format: FIXTURE_FORMAT,
    name: options.name,
    description: options.description ?? "",
    source: {
      graphId: runState.intake.bundle.graphId,
      activeVersion: neutral.activeVersion,
      ...(options.at !== undefined ? { cutRef: options.at } : {}),
      ...(options.episode !== undefined ? { episode: options.episode } : {}),
      dropped,
      redactedKeys: sanitizer.redactedKeys(),
      renamedTo: sanitizer.renamedTo(),
    },
    state: neutral,
  };
  const bytes = Buffer.byteLength(JSON.stringify(fixture, null, 1));
  return {
    fixture,
    report: {
      evidenceKept: neutral.evidence.length,
      evidenceDropped: cut?.dropped ?? 0,
      cutGeneration: cut?.generation,
      replaced: sanitizer.counts(),
      bytes,
    },
  };
}

/** Writes `<outDir>/<name>/fixture.json`; returns its path. */
export function writeReplayFixture(fixture: ReplayFixture, outDir: string): string {
  const dir = path.join(outDir, fixture.name);
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, FIXTURE_FILE);
  writeFileSync(file, `${JSON.stringify(fixture, null, 1)}\n`);
  return file;
}
