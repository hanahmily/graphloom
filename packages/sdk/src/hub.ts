// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { ApprovalDeclaration, RunOutcome } from "./types.js";

/** Hub scheduling contracts. These describe observations, never controller authority. */
export interface HubRetryPolicy {
  automatic: boolean;
  maxAutomaticResumes: number;
  maxElapsedMs: number;
  baseDelayMs: number;
  maxDelayMs: number;
}
export interface HubConfig {
  maxConcurrentRuns: number;
  retry: HubRetryPolicy;
  pollIntervalMs: number;
  shutdownGraceMs: number;
  /** The launch watchdog's thresholds (docs/design-run-hub.md §6.3); absent: the defaults. */
  watchdog?: HubWatchdogConfig;
  /**
   * The hub starts no launch while the volume holding the run's state, checkout or temp directory has fewer GiB free
   * (docs/design-run-hub.md §6.4). 0 turns the check off; absent: off here, and hub.json's loader sets 10.
   */
  minFreeDiskGiB?: number;
  /**
   * Names of loops whose submissions the free-disk gate never holds (docs/design-run-hub.md §6.4): the housekeeping loop that
   * reclaims the space must be able to start when space is short. Default none.
   */
  diskGateExemptLoops?: string[];
  /**
   * Minutes a submission may stay blocked before the hub raises one `submission.long-blocked` attention event for that block
   * (docs/design-run-hub.md §8.1). 0 turns it off; absent: off here, and hub.json's loader sets 120.
   */
  longBlockedMinutes?: number;
}
/**
 * When the hub stops a launch on its own (docs/design-run-hub.md §6.3). A duration
 * of 0 turns that check off.
 */
export interface HubWatchdogConfig {
  /**
   * How long a launch's processes may outlive its run's final state (stopped, succeeded, failed), counted from the
   * launch's durable `runEndedAt`. Default 2 minutes.
   */
  ownerExitGraceMs: number;
  /** How long a launch cgroup may stay under memory pressure (see below) before the hub stops it. Default 10 minutes. */
  memoryPressureMs: number;
  /**
   * A poll counts as under pressure when the cgroup is at or above `memory.high` and its
   * `memory.events` `high` count rose since the last poll, or when its `memory.pressure`
   * `full avg60` is at least this percentage. Default 50.
   */
  memoryPressureFullPercent: number;
}
/** Why the hub's watchdog stopped a launch, and what it saw. */
export interface HubLaunchWatchdog {
  kind: "owner-outlived-run" | "memory-pressure";
  detectedAt: string;
  detail: string;
}
export type HubAutomaticCause = "provider-cooldown" | "executor-retry" | "transient-provider" | "transient-launch" | "controller-crash" | "service-interruption" | "initialization-failed";
export type HubOperatorCause = "approval" | "authority" | "budget" | "pin-drift" | "question" | "reconciliation" | "unknown" | "operator-stop" | "plugin-defect" | "environment" | "possible-defect" | "decision";
export type HubContinuation =
  | { kind: "complete" }
  | { kind: "automatic"; cause: HubAutomaticCause; notBefore?: string; fingerprint: string; stateRevision: number; interruptionCommandId?: string }
  | { kind: "operator"; cause: HubOperatorCause; evidenceRefs: string[] }
  | { kind: "terminal"; cause: "failed" | "initialization-failed" };
export interface HubObservation {
  protocolVersion: 1;
  observedAt: string;
  stateRevision: number;
  /** Changes only when the controller accepts progress, not on polling/retry timestamps. */
  progressRevision: number;
  status: string;
  continuation?: HubContinuation;
  blocker?: string;
  /**
   * A succeeded run's plugin-defined outcome (`StopSpec.outcome`): its label and
   * result, the summary at most `HUB_OUTCOME_SUMMARY_CHARS`. The hub shows the
   * state as `succeeded (<label>)` and never reads either.
   */
  outcome?: RunOutcome;
  /**
   * The declared approvals a stopped run's blocker names, as their declarations
   * say them (id, description, each input's name, pattern, description and
   * required flag), so the hub shows and builds the commands that answer the
   * stop from data, not from the blocker's text. Absent from an owning runtime
   * that predates it.
   */
  approvals?: ApprovalDeclaration[];
  /**
   * The run's current base commit when a refresh moved it since intake
   * (`runBase.commit`, docs/design-typescript-core.md §21): what the run's own
   * commits sit on, so the hub's `git log` of a success starts there instead
   * of at the captured base. Absent when the base never moved.
   */
  runBase?: string;
  /**
   * What the run cost so far, from its durable cost ledger (docs/design-run-hub.md
   * §8.3): flat numbers a digest can sum. Absent from an owning
   * runtime that predates it.
   */
  cost?: HubRunCost;
}
/**
 * A run's cost as `hub list --json` carries it (`submissions[].observation.cost`).
 * Every figure is the run's whole history when its `complete` flag says so; `null`
 * is unknown (a run that predates the cost ledger), never zero.
 */
export interface HubRunCost {
  /**
   * Tokens summed over every agent job and supervisor turn that reported usage;
   * `total` is the four kinds summed. Covers only what ran since the ledger began
   * when `since` is not `intake`; `null` when the run kept no ledger.
   */
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number } | null;
  /** Every agent job and supervisor turn since intake reported its usage. */
  tokensComplete: boolean;
  /** Dollars the harnesses themselves reported, summed; `null` when none did. Never an estimate. */
  costUsd: number | null;
  /** Every agent job and supervisor turn since intake reported a cost. */
  costComplete: boolean;
  /** Times the operator stepped in (resumes, answers, approvals, rechecks, stops...); `null` when not recorded. */
  interventions: number | null;
  /** Wall-clock time from intake to the run's end (or now while it runs); `null` when unknown. */
  wallMs: number | null;
  /** Of it, time the controller ran the graph (the active clock; while it runs, as of its last save); `null` when unknown. */
  runningMs: number | null;
  /** `intake` when the ledger covers the whole run, else when it began (ISO 8601); `null` without one. */
  since: string | null;
}
/** The most characters of an outcome's summary an observation carries. */
export const HUB_OUTCOME_SUMMARY_CHARS = 500;
/** The most UTF-8 bytes of one observation the hub accepts (it was 4 KiB before approvals and longer blockers). */
export const HUB_OBSERVATION_BYTES = 8_192;
/** The most UTF-8 bytes of a run's blocker an observation carries, cut at a line boundary. */
export const HUB_BLOCKER_BYTES = 4_096;
/** The most UTF-8 bytes of a run's stop the hub's own record of a blocked submission keeps (hub list, events), cut at a line boundary. */
export const HUB_STOP_BLOCKER_BYTES = 3_072;

/** The hub's record of a run's stop: the run's blocker within `HUB_STOP_BLOCKER_BYTES`, cut at a line boundary, naming where the rest is. */
export function hubStopBlocker(submissionId: string, blocker: string, maxBytes = HUB_STOP_BLOCKER_BYTES): string {
  return clipLines(blocker, Math.min(maxBytes, HUB_STOP_BLOCKER_BYTES), `…(clipped; graphloom hub inspect ${submissionId} shows the whole blocker)`);
}

/**
 * `text` within `maxBytes` UTF-8 bytes as a JSON string, cut at a line boundary (never inside a
 * line, so a command on its own line is whole or absent), with `marker` on its
 * own line saying it was clipped. A single first line longer than the bound
 * is cut inside it, marked the same way.
 */
export function clipLines(text: string, maxBytes: number, marker = "…(clipped; graphloom hub inspect shows the whole text)"): string {
  // Measured as the text is stored, a JSON string (quotes, backslashes and newlines escaped), so a bound holds in a record.
  const size = (value: string) => Buffer.byteLength(JSON.stringify(value)) - 2;
  if (size(text) <= maxBytes) return text;
  const room = Math.max(0, maxBytes - size(marker) - 2);
  const lines = text.split("\n");
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    const bytes = size(line) + (kept.length > 0 ? 2 : 0);
    if (used + bytes > room) break;
    kept.push(line);
    used += bytes;
  }
  if (kept.length === 0) {
    let first = lines[0] ?? "";
    while (first.length > 0 && size(first) > room) first = first.slice(0, Math.max(0, Math.min(first.length - 1, Math.floor(first.length * 0.9))));
    return `${first}\n${marker}`;
  }
  return `${kept.join("\n")}\n${marker}`;
}

/**
 * `text` within `maxChars` characters, never cut inside a sentence when it can
 * help it: kept up to the last line break or sentence end (`.`, `?` or `!` before
 * white space) that leaves at least half the room, else the last `:` or `;`, else
 * the last word boundary, then `marker` (which says it was clipped and where the whole text
 * is) on its own line. Text that fits is returned as it is.
 */
export function clipSentences(text: string, maxChars: number, marker: string): string {
  if (text.length <= maxChars) return text;
  const room = Math.max(0, maxChars - marker.length - 1);
  const head = text.slice(0, room);
  // The last sentence end or line break that keeps at least half the room; else the last `:` or `;`; else a word boundary.
  const last = (pattern: RegExp) => {
    let at = -1;
    for (const match of head.matchAll(pattern)) {
      const end = match.index + (match[0] === "\n" ? 0 : 1);
      if (end >= room / 2) at = end;
    }
    return at;
  };
  let cut = last(/\n|[.?!](?=\s)/g);
  if (cut < 0) cut = last(/[:;](?=\s)/g);
  if (cut < 0) {
    const space = head.search(/\s\S*$/);
    cut = space >= room / 2 ? space : room;
  }
  return `${head.slice(0, cut).trimEnd()}\n${marker}`;
}

/**
 * The commands that answer a declared approval, built from its declaration
 * (never from a blocker's text): an approve naming every input, required ones
 * as `--input <name>=<pattern>` and optional ones in brackets, and a decline.
 * `resume` is the run's own resume command (`graphloom hub resume <s>`).
 */
export function approvalCommands(resume: string, approval: ApprovalDeclaration): { approve: string; decline: string } {
  const inputs = (approval.inputs ?? []).map((i) => {
    const flag = `--input ${i.name}=<${i.pattern !== undefined && i.pattern.length <= 80 ? i.pattern : i.name}>`;
    return i.required === true ? flag : `[${flag}]`;
  });
  return {
    approve: [`${resume} --approve ${approval.id}`, ...inputs].join(" "),
    decline: `${resume} --decline ${approval.id} [--reason "<why>"]`,
  };
}

/** Lines describing a pending approval and its inputs, for an operator-facing panel. */
export function describeApproval(approval: ApprovalDeclaration): string[] {
  return [
    `Approval ${approval.id}${approval.stageId !== undefined ? ` (stage ${approval.stageId})` : ""}${approval.description !== undefined ? `: ${approval.description}` : ""}${approval.unavailable !== undefined ? ` [unavailable: ${approval.unavailable}]` : ""}`,
    ...(approval.inputs ?? []).map((i) => `  --input ${i.name}=<value>: ${i.required === true ? "required" : "optional"}${i.pattern !== undefined ? `; matches ${i.pattern}` : ""}${i.description !== undefined ? `; ${i.description}` : ""}`),
  ];
}
/**
 * Where a run's base commit (its pinned head) came from (docs/design-run-hub.md
 * §3.5): `remote`, the remote's default branch fetched at intake; `local`, the
 * clone's checked-out `HEAD`; `task`, the commit the task's `base:` names.
 */
export interface RunBase {
  source: "remote" | "local" | "task";
  /** The commit the run is pinned to. */
  commit: string;
  /** `remote`: the remote fetched (`origin`) and its default branch (`main`). */
  remote?: string;
  branch?: string;
  /** `remote`: when the fetch finished (ISO time). */
  fetchedAt?: string;
  /** `task`: what `base:` named. */
  requested?: string;
  /** Why the source is not the one asked for (a repository with no remote starts from its `HEAD`). */
  note?: string;
}

/** One line for an operator surface: `3f1c9e2a7b10 (origin/main, fetched 2026-12-05T10:00:00Z)`. */
export function describeRunBase(base: RunBase): string {
  const where = base.source === "remote" ? `${base.remote}/${base.branch}, fetched ${base.fetchedAt}`
    : base.source === "task" ? `the task's base: ${base.requested ?? base.commit}`
    : "the clone's checked-out HEAD";
  return `${base.commit.slice(0, 12)} (${where})${base.note !== undefined ? `; ${base.note}` : ""}`;
}

/**
 * One line for where a run's base stands after a graph's `refresh_base` moved it (docs/design-typescript-core.md §21):
 * `9ab1c2d3e4f5 (origin/main, fetched 2026-12-06T10:00:00Z; moved 1 time from 3f1c9e2a7b10, 2 file(s) conflicted)`.
 */
export function describeBaseMoves(moves: ReadonlyArray<{ from: string; to: string; remote?: string; branch?: string; fetchedAt?: string; source: string; conflicts: number }>): string | undefined {
  const last = moves.at(-1);
  if (last === undefined) return undefined;
  const where = last.remote !== undefined && last.branch !== undefined ? `${last.remote}/${last.branch}${last.fetchedAt !== undefined ? `, fetched ${last.fetchedAt}` : ""}` : last.source === "local" ? "the clone's checked-out HEAD" : last.source;
  const conflicts = moves.reduce((n, m) => n + m.conflicts, 0);
  return `${last.to.slice(0, 12)} (${where}; moved ${moves.length} time${moves.length === 1 ? "" : "s"} from ${moves[0]!.from.slice(0, 12)}${conflicts > 0 ? `, ${conflicts} file(s) conflicted` : ""})`;
}

/** Files are captured by read-only CLI intake. Relative task paths are resolved before submission. */
export interface HubInput {
  task: string;
  taskDigest?: string;
  config?: string;
  taskPath: string;
  repoPath: string;
  baseCommit: string;
  /** Where `baseCommit` came from; absent on submissions captured before it was recorded. */
  base?: RunBase;
  /**
   * The bundle the run is pinned to (resolved). After a hub `--update-plugin` the
   * controller accepted, the hub records the new bundle here.
   */
  bundlePath: string;
  bundleDigest: string;
  /**
   * The run's plugin source, unresolved: the operator's task's plugin link (`<task dir>/plugins/<graph>`), or for a
   * loop's start the loop's own link (`<loop dir>/plugins/<graph>`). A hub `--update-plugin` re-resolves it; absent on
   * older submissions, which derive it from `taskPath` (docs/design-run-hub.md §4.2).
   */
  pluginLink?: string;
  runtimePath: string;
  runtimeNode?: string;
  runtimeRoot?: string;
  runtimeVersion?: string;
  runtimeDigest: string;
  runtimeConfig?: { runner?: { path: string; digest: string }; supervisor?: { path: string; digest: string } };
  configDigest?: string;
  /**
   * Present on a rehearsal submission only (docs/design-run-hub.md §12): its run
   * runs on `graphloom rehearse`'s stand-ins, never on a real model. Part of the
   * captured input, so of the request digest and the idempotency key's scope.
   */
  rehearsal?: HubRehearsal;
}
/** A rehearsal submission's settings: what `graphloom rehearse` takes for one run. */
export interface HubRehearsal {
  /** The bundle's scenario; `happy` when absent. */
  scenario?: string;
  /** Quick mode (`stub`, the default) answers command jobs from the scenario; `run` runs them. */
  commands?: "stub" | "run";
  /** Replays the scenario's recorded GitHub reads instead of asking GitHub. */
  offline?: boolean;
  /**
   * Stops the run once this node (its id or name) is accepted, as `graphloom
   * rehearse --stop-at` does; the verdict is the stop's. `hub resume` continues
   * the stopped run on the stand-ins.
   */
  stopAt?: string;
}
/** A rehearsal submission's `stopAt`: a node id or name, at most 128 characters. */
export const HUB_REHEARSAL_STOP_AT = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,127}$/;
/** The idempotency-key scope of a rehearsal submission: a rehearsal and a real submission never share a key. */
export const HUB_REHEARSAL_KEY_PREFIX = "rehearsal:";
/**
 * A rehearsal submission's recorded verdict (docs/design-run-hub.md §12.3), written
 * by its managed launch beside the run: the rehearsal's own evaluation, with each
 * boundary check's status.
 */
export interface HubRehearsalVerdict {
  verdict: "ready" | "not-ready" | "inconclusive";
  /** Each boundary check (B1 to B10) and its status. */
  boundaries: Record<string, "passed" | "failed" | "unverified" | "unexercised">;
  blocker?: { boundary: string; reason: string };
  /** Whether the run met the scenario's expectation (under `stopAt`, whether it stopped there). */
  convergence: boolean;
  /** Under the submission's `stopAt`: the node's name, and the verdict is the stop's (`rehearse --stop-at`). */
  stoppedAt?: string;
  /** The run's status and stop reason when the verdict was taken. */
  runStatus: string;
  stopReason?: string;
  /** The launch that took it, and when. */
  launchId: string;
  evaluatedAt: string;
}
export type HubStoredInput = Omit<HubInput, "task" | "config"> & { taskFile: string; configFile?: string };
export interface HubResumeRemedy {
  reconciled?: boolean;
  approve?: string;
  decline?: string;
  inputs?: Record<string, string>;
  /** `--answer <question-id>` with `--text <answer>`: the operator's answer to the question the run's supervisor stop asked. */
  answer?: string;
  text?: string;
  /** `--recheck <requirement>`: run the requirement's check again on the current candidate, then validate its stage (docs/design-typescript-core.md §6). */
  recheck?: string;
  updateExecutors?: boolean;
  updatePlugin?: boolean;
  upgrade?: boolean;
  supervisor?: string;
  reason?: string;
  /** `--toolchain <name>=<version>`: move the run's toolchains (docs/design-toolchains.md). */
  toolchains?: Record<string, string>;
  /**
   * Set by the hub service, never by a client: with `updatePlugin`, the bundle the
   * operator's plugin link resolved to when the hub accepted the resume.
   */
  plugin?: { bundlePath: string; bundleDigest: string };
}
export type HubDesiredAction = "execute" | "hold" | "cancel";
/**
 * `exiting`: the launch still holds its slot, but its run's state is already final (stopped, succeeded or failed)
 * and the hub waits for its processes to exit (docs/design-run-hub.md §6.3).
 */
export type HubSchedulingState = "queued" | "starting" | "running" | "exiting" | "stopping" | "waiting" | "paused" | "blocked" | "succeeded" | "failed" | "canceled";
export interface HubProcessIdentity { bootId: string; pid: number; startTime: string; }
export interface HubCommand {
  id: string;
  kind: "resume" | "pause" | "cancel" | "service-interruption" | "policy";
  acceptedAt: string;
  remedy?: HubResumeRemedy;
}
/**
 * Why a managed launch refused its request before changing the run
 * (docs/design-run-hub.md §6.1): a structured cause, never read from text.
 * Retrying the same request is refused the same way, so the hub blocks at once.
 */
export type HubRefusalCause = "invalid-task" | "invalid-scenario" | "invalid-remedy" | "upgrade-refused";
/**
 * A request refused before it changed the run, with its structured cause: a
 * managed launch reports it as a refusal the hub does not retry.
 */
export class RequestRefusedError extends Error {
  constructor(message: string, readonly refusal: HubRefusalCause) {
    super(message);
    this.name = "RequestRefusedError";
  }
}
/**
 * What a managed launch reports about its own end, written to
 * `<hub>/submissions/<s>/launches/<launchId>.json` before it exits
 * (docs/design-run-hub.md §6.1). A report, never authority: drainage is still
 * verified, and a launch that was killed writes none.
 */
export interface HubLaunchReport {
  protocolVersion: 1;
  launchId: string;
  generation: number;
  /** `completed`: the command returned a run report; `refused`: it refused its request with a structured cause; `error`: it failed otherwise. */
  outcome: "completed" | "refused" | "error";
  refusal?: { cause: HubRefusalCause; reason: string };
  /** The failure's message, for display only (an `error` outcome). */
  error?: string;
  /** The operator command the launch carried, and whether the run applied it. */
  command?: { id: string; applied: boolean };
  endedAt: string;
}
/**
 * What became of a submission's latest operator resume (docs/design-run-hub.md §3.2).
 * `pending`: accepted, not yet launched (or held by a pause); `launched`: the
 * current launch carries it; `applied`: the run took it; `refused`: the run
 * refused it (`reason`); `withdrawn`: it ended unapplied, and resending the
 * same command ID applies it.
 */
export interface HubResumeOutcome {
  commandId: string;
  status: "pending" | "launched" | "applied" | "refused" | "withdrawn";
  reason?: string;
  at: string;
}
/**
 * The systemd user unit a launch runs in (docs/design-hub-run-separation.md §3.1, §3.5): the hub writes the name, socket and
 * secret into the launch record before it starts the unit, and the unit's `InvocationID` once it has. A unit is the same
 * launch only when the boot ID of `identity` and the `InvocationID` both match.
 */
export interface HubLaunchUnit {
  /** `graphloom-launch-<hub id 8>-<launch id>`. */
  name: string;
  /** The launch's control socket, `<hub dir>/launches/<launch id>/control.sock`. */
  socket: string;
  /** The per-launch secret a hub's hello must carry; the record is mode 0600. */
  secret: string;
  /** Read after `systemd-run`, before the grant: absent means the unit was never confirmed started. */
  invocationId?: string;
  /** The unit's cgroup directory, as systemd reported it. */
  cgroup?: string;
}
export interface HubLaunch {
  id: string;
  generation: number;
  unit?: HubLaunchUnit;
  mode: "initial" | "resume" | "reconcile";
  phase: "reserved" | "prepared" | "granted";
  reservedAt: string;
  grantedAt?: string;
  identity?: HubProcessIdentity;
  command?: HubCommand;
  automatic: boolean;
  continuationFingerprint?: string;
  /**
   * What the run stopped on when this launch was reserved, captured then: polling
   * replaces the submission's observation while the launch runs, so a refused remedy
   * (a plugin update the run refused) still names the stop it answered (§3.2).
   */
  priorBlocker?: string;
  /** A failed launch stays authoritative through polling until its reservation drains. */
  failure?: { occurredAt: string; message: string };
  stopRequestedAt?: string;
  stopReason?: "pause" | "cancel" | "service-interruption";
  stopCommandId?: string;
  /** Set when the hub's watchdog requested this launch's stop (docs/design-run-hub.md §6.3). */
  watchdog?: HubLaunchWatchdog;
  /**
   * The run's state revision when this launch was reserved: a final status read at or below it is the run's earlier
   * stop, not this launch's end (a resumed run reads its old stop until its first save).
   */
  priorStateRevision?: number;
  /**
   * When the hub first saw this launch's run in a final state (stopped, succeeded, failed) while the launch had not
   * drained (docs/design-run-hub.md §6.3). Durable: the owner-exit watchdog counts from it across hub restarts.
   */
  runEndedAt?: string;
}
/**
 * What a finished launch's cgroup recorded about memory when the launch drained
 * (docs/design-run-hub.md §6.2), as the hub keeps it with the submission: the
 * peak to tune `launchMemoryMax` by once the live cgroup is gone. Bytes; `null`
 * is no limit (`max`); absent is unknown (a kernel without `memory.peak`, or a
 * record written before `memory.high` was kept).
 */
export interface HubLaunchMemoryRecord {
  launchId: string;
  /** When the hub settled the launch (or, for a record found on disk, when the hub wrote it). */
  recordedAt: string;
  /** `memory.peak`: the launch's highest use. */
  peak?: number;
  /** `memory.high`: above it the kernel throttled and reclaimed. */
  high?: number | null;
  /** `memory.max`: at it the kernel OOM-killed the launch. */
  max?: number | null;
  /** `memory.events` `oom`: times the launch reached its own `memory.max`. */
  oom: number;
  /** `memory.events` `oom_kill`: the launch's processes an OOM killer killed. */
  oomKills: number;
}
export interface HubSubmission {
  id: string;
  runId: string;
  hubId: string;
  acceptedAt: string;
  updatedAt: string;
  requestDigest: string;
  contentDigest: string;
  key?: string;
  /**
   * The subject the submission works on (an opaque string such as `github:owner/repo#12`), when its submitter named one: the
   * hub admits no second submission of a subject while this one is live or succeeded and not archived (docs/design-run-hub.md §3.4).
   */
  subject?: string;
  input: HubStoredInput;
  desiredAction: HubDesiredAction;
  state: HubSchedulingState;
  queueSequence: number;
  eligibleAt?: string;
  generation: number;
  automaticResumes: number;
  retry: HubRetryPolicy;
  retryStartedAt?: string;
  failureFingerprint?: string;
  failureRepeats: number;
  progressRevision: number;
  launch?: HubLaunch;
  pendingCommand?: HubCommand;
  observation?: HubObservation;
  blocker?: string;
  /**
   * Set while the hub holds this queued submission's launch for low free disk (docs/design-run-hub.md §6.4); `blocker` carries
   * the same reason. `since` is when the hold began; `freeGiB` is refreshed only when it moves by a GiB or the volume changes.
   */
  diskHold?: { path: string; freeGiB: number; minFreeGiB: number; since: string };
  /**
   * Set when the operator canceled the submission while it was `blocked` (waiting for the operator, no launch to drain), so a
   * loop can tell that cancel, which resolves a blocked run, from a cancel of a run that was running (docs/design-loop.md §8.1).
   * Never read by the hub's own scheduling; a resume clears it.
   */
  canceledWhileBlocked?: true;
  /** The latest operator resume and what became of it. */
  lastResume?: HubResumeOutcome;
  /** The last failure an automatic retry answered: its cause and, when known, what the launch reported. */
  lastFailure?: string;
  /** True until the next reservation; a planned service recovery does not spend failure allowance. */
  automaticPending?: boolean;
  reconciliationPending?: boolean;
  journalBytes: number;
  /** The memory its latest finished launch's cgroup recorded at the launch's end (§6.2). */
  lastLaunchMemory?: HubLaunchMemoryRecord;
  /**
   * Which bounds on the hub's state the launches of the GraphLoom this run is pinned to read by (docs/design-run-hub.md §4.4):
   * 2 is the state's size alone. Absent: an older GraphLoom's, a whole reserve for every retained submission, which the hub
   * keeps to while such a submission is live.
   */
  stateBounds?: 2;
}
/** How full the hub's durable state is, as admission counts it (docs/design-run-hub.md §4.4). */
export interface HubStorage {
  /** The bytes admission has set aside, of `limitBytes`: a full reserve per live submission, a finished one's record, the archived ones' tombstones. */
  reservedBytes: number;
  limitBytes: number;
  /** The share taken of whichever bound is the tightest now, in percent. */
  usedPercent: number;
  /** How many more submissions are admitted now. */
  room: number;
  /** Retained submissions that can still change on their own, and those that ended. */
  live: number;
  finished: number;
  /** Archived submissions, whose tombstones (`archivedBytes`) stay for the life of the hub store. */
  archived: number;
  archivedBytes: number;
  /** Live submissions of an older GraphLoom, whose launches hold the hub to that version's smaller bounds (`HubSubmission.stateBounds`). */
  olderReaders?: number;
}
export interface HubArchivedSubmission {
  archived: true; id: string; runId: string; requestDigest: string; contentDigest: string; key?: string;
  /** When it was archived, so its run files can still be purged by age once the archive index dropped its entry; absent from a tombstone an older GraphLoom wrote. */
  archivedAt?: string;
}
/**
 * The archived submissions not purged yet, as `GET /v1/submissions?archived=true&unpurged=true` answers
 * (docs/design-run-hub.md §4.3): those the archive index holds and does not mark purged, and those it no longer holds
 * whose run directory still exists.
 */
export interface HubUnpurgedArchives {
  total: number;
  /** The ones whose last purge, or dry run of one, the hub refused, and why in a few words. */
  refused: { id: string; reason: string }[];
  /** The ones the archive index no longer holds, longest archived first; at most 10,000, those the hub did not refuse before the others. */
  unindexed: HubUnindexedArchive[];
}
export interface HubUnindexedArchive {
  id: string; runId: string;
  /** It was archived at this time or before it: its own archive time, or for an older GraphLoom's tombstone the next later one the hub knows. */
  archivedBy: string;
}
/**
 * What a key lookup finds (`Hub.lookupKey`): a live submission, or the tombstone of an archived one. `state` is the live
 * submission's scheduling state, or an archived one's final state while the archive index still holds its entry.
 */
export interface HubKeyLookup {
  id: string; runId: string; state?: HubSchedulingState; archived: boolean; purged?: true;
  /** A succeeded run's plugin-defined outcome label (`skipped`), as the hub keeps it. */
  outcome?: string;
  /** Its latest finished launch's cgroup recorded an OOM kill (docs/design-run-hub.md §6.2). */
  memoryKilled?: true;
  /** A canceled run was canceled while it was `blocked` (`HubSubmission.canceledWhileBlocked`), also once archived. */
  canceledWhileBlocked?: true;
}
/** What the subject lock finds (`Hub.lookupSubject`): the submission holding a subject. */
export interface HubSubjectHolder { id: string; runId: string; state: HubSchedulingState; key?: string }
/** What a task asked for, read from its captured task file: never authority, only search text. */
export interface HubRequestSummary {
  /** The task's graph id, when the captured task could be read. */
  graph?: string;
  /** SHA-256 of the task's request text. */
  digest: string;
  /** The request's first nonblank line, at most 200 characters. */
  firstLine: string;
}
/**
 * One archived submission in the bounded archive index (docs/design-run-hub.md §4.1).
 * History only: the idempotency tombstone in the snapshot, not this entry, reserves the key.
 */
export interface HubArchiveEntry {
  archived: true;
  id: string;
  runId: string;
  key?: string;
  graph?: string;
  repoPath: string;
  taskPath: string;
  /** The submission's request digest (its captured inputs), as in its tombstone. */
  requestDigest: string;
  request?: HubRequestSummary;
  acceptedAt: string;
  /** The terminal record's last update. */
  settledAt: string;
  archivedAt: string;
  state: "succeeded" | "failed" | "canceled";
  /** The run's state directory, when the hub runtime knows it. */
  stateDir?: string;
  blocker?: string;
  /** A rehearsal submission's settings and its verdict, when one was recorded. */
  rehearsal?: HubRehearsal;
  rehearsalVerdict?: HubRehearsalVerdict["verdict"];
  /** A succeeded submission's plugin-defined outcome, kept from its last observation. */
  outcome?: RunOutcome;
  /** What the run cost (`HubRunCost`), kept from its last observation; absent when it carried none. */
  cost?: HubRunCost;
  /** The memory its latest finished launch recorded at its end, kept from the submission. */
  lastLaunchMemory?: HubLaunchMemoryRecord;
  /** A canceled submission was canceled while it was `blocked`, kept from the submission. */
  canceledWhileBlocked?: true;
  /** When `hub purge` removed the run's files (state directory, worktree, branch) (docs/design-run-hub.md §4.3). */
  purgedAt?: string;
}
/**
 * `POST /v1/submissions/:id/purge`: what purging one archived submission's run files
 * removed, or with `dryRun` would remove (docs/design-run-hub.md §4.3).
 */
export interface HubPurgeReport {
  id: string;
  runId: string;
  /** `<hub directory>/runs/<runId>`. */
  stateDir: string;
  /** The run's worktree, when its state names one. */
  worktreePath?: string;
  /** The run's branch, deleted with its worktree. */
  branch?: string;
  /** Disk use of what is (or would be) removed: the state directory and the worktree. */
  bytes: number;
  dryRun?: boolean;
  /** Nothing was left to remove: an earlier purge removed it. */
  alreadyPurged?: boolean;
  /** When the archive index records the purge; absent for a dry run or a submission the index no longer lists. */
  purgedAt?: string;
  /** Ownership records (`<install home>/runs/<runId>.json`) removed with the run. */
  ownershipRecords?: string[];
  /** Why the archive index could not record the purge (the files are removed). */
  indexError?: string;
}
/**
 * What the hub knows about a blocked submission's block, from times and blocker text only (docs/design-run-hub.md §8.1):
 * when it began, how many times the submission has blocked on this same blocker text (after a resume or an answer), and
 * whether it crossed the long-block threshold.
 */
export interface HubBlockMark {
  /** When the current block began (first seen by the hub). */
  since: string;
  /** How many blocks of this submission carried this blocker text, this one included. */
  occurrences: number;
  /** `occurrences` is 2 or more. */
  repeated?: true;
  /** The block crossed `longBlockedMinutes`, so the hub raised its `submission.long-blocked` event. */
  longBlocked?: true;
}
export interface HubStatus {
  hubId: string;
  maxConcurrentRuns: number;
  occupiedSlots: number;
  submissions: HubSubmission[];
  fault?: string;
  /** Search replies only: what each listed live submission asked for, by submission id. */
  summaries?: Record<string, HubRequestSummary>;
  /** Search replies with archived entries requested: matching archive index entries. */
  archived?: HubArchiveEntry[];
  /** Search replies that asked for them (`unpurged=true`): the archived submissions not purged yet, whatever the other filters. */
  unpurged?: HubUnpurgedArchives;
  /** Search replies only: matches before `limit` applied. */
  matched?: number;
  /** Each listed rehearsal submission's recorded verdict, by submission id. */
  rehearsals?: Record<string, HubRehearsalVerdict>;
  /** Each listed blocked submission's block (when it began, repeats, long), by submission id; present once the hub has seen the block. */
  blocks?: Record<string, HubBlockMark>;
  /** Why the hub starts no new launch until it restarts (docs/design-run-hub.md §9.2); absent: it admits as usual. */
  launchesHeld?: string;
  /** How full the hub's durable state is; absent from a hub older than the figure. */
  storage?: HubStorage;
}
/** `GET /v1/health`: the hub's status with aggregate counts and service health. */
export interface HubHealth extends HubStatus {
  /** The running hub's GraphLoom version, when its installation records one. */
  version?: string;
  socket?: string;
  counts?: Partial<Record<HubSchedulingState, number>>;
  /** The rehearsal submissions among `counts`, by state (docs/design-run-hub.md §12). */
  rehearsalCounts?: Partial<Record<HubSchedulingState, number>>;
  archivedEntries?: number;
  archiveIndexError?: string;
  monitoringError?: string;
  retentionError?: string;
  closing?: boolean;
  /** The hub process's environment, which its runs inherit (docs/design-run-hub.md §9). */
  environment?: HubEnvironmentSummary;
  /** The service's and each launch's memory limits and use (docs/design-run-hub.md §9.1). */
  memory?: HubMemorySummary;
  /** Set while `hub drain` is interrupting the launches (docs/design-hub-run-separation.md §3.4). */
  draining?: boolean;
  /** The hub's loops (docs/design-loop.md section 6.1): how many, in which mode, and the earliest next scheduled tick. */
  loops?: HubLoopsSummary;
}
/** The `loops` summary of `GET /v1/health`. */
export interface HubLoopsSummary {
  total: number;
  incomplete: number;
  enabled: number;
  live: number;
  dryRun: number;
  rehearsal: number;
  /** Ticks in flight now. */
  ticking: number;
  scheduler: "running" | "stopped";
  next?: { loop: string; at: string };
  /** Loops held by a run that ended other than in success (docs/design-loop.md section 8.1), until `graphloom loop release`. */
  held?: Array<{ loop: string; subject: string; outcome: string; recorded: boolean }>;
  /** Subjects whose run is blocked, per loop (docs/design-loop.md section 8.1): skipped until the operator resolves the run; a loop with `hold: "subject"` goes on with the others. */
  blockedSubjects?: Array<{ loop: string; subject: string; key: string; runId: string; submissionId?: string }>;
  /** Enabled loops whose latest tick was blocked, with the reason (docs/design-loop.md section 11.1): named by `hub status` until a tick is not blocked. */
  blocked?: Array<{ loop: string; reason: string; at: string }>;
}
/**
 * Memory containment as the hub reads it from its cgroups (docs/design-run-hub.md
 * §6.2, §9.1). Bytes; `null` is no limit (`max`/`infinity`); absent is unreadable.
 */
export interface HubMemorySummary {
  /** The hub service's own cgroup (the delegated `cgroupRoot`): its MemoryHigh/MemoryMax and use. It holds the hub process, not the launches. */
  service: { cgroup: string; high?: number | null; max?: number | null; current?: number; peak?: number; error?: string };
  /**
   * The slice every launch unit runs in (`graphloom-launches.slice`): the aggregate MemoryHigh/MemoryMax of all launches and their
   * use. Absent when the hub does not read it (no systemd driver); `error` when systemd could not be asked.
   */
  slice?: { name: string; cgroup?: string; high?: number | null; max?: number | null; current?: number; peak?: number; error?: string };
  /** What the hub writes on each launch cgroup (hub.json `launchMemoryHigh`/`launchMemoryMax`). */
  launch: { high: number | null; max: number | null };
  maxConcurrentRuns: number;
  /** Each live launch's cgroup. */
  launches: Array<{ submissionId: string; launchId: string; current?: number; peak?: number; max?: number | null; oomKills?: number }>;
  /**
   * The peaks finished launches recorded at their end (each live and archived
   * submission's latest launch): how close launches come to `launchMemoryMax`.
   */
  recorded?: HubRecordedMemory;
  /** Unset or infinite limits, and launch limits the launches slice's limit cannot hold together. */
  warnings: string[];
}
/** The distribution of recorded launch peaks `hub status` reports, for tuning `launchMemoryMax`. */
export interface HubRecordedMemory {
  /** Submissions (live and archived) with a recorded launch. */
  launches: number;
  /** Of those, the ones whose record has a peak. */
  withPeak: number;
  /** The highest recorded peak and where. */
  highest?: { submissionId: string; launchId: string; recordedAt: string; peak: number; max?: number | null };
  /** Peaks at or above 80% of the current `launchMemoryMax`; absent when it is `max`. */
  nearMax?: number;
  /** Records with an OOM-killed process. */
  oomKilled: number;
}
/**
 * What the hub's own environment provides to its runs: the head of `PATH`,
 * where each tool resolves, and whether each named variable is set. Names
 * only: no variable's value but `PATH` is ever reported.
 */
export interface HubEnvironmentSummary {
  /** The first `PATH` entries, in order. */
  pathHead: string[];
  /** How many entries `PATH` has. */
  pathEntries: number;
  tools: HubEnvironmentTool[];
  /** Variables runs read, by name: the runner config's token variables and the agents' login locations. */
  variables: HubEnvironmentVariable[];
  /** One line per tool a configured harness needs but the hub cannot find. */
  warnings: string[];
  /** Why part of the summary could not be read (an unreadable runner config, say). */
  error?: string;
}
export interface HubEnvironmentTool {
  name: string;
  /** The command looked up: a name on `PATH`, or a configured path. */
  command: string;
  /** The absolute path it resolves to; null when not found. */
  path: string | null;
  /** What needs it, when something configured does (`runner config enables claude-code`). */
  neededBy?: string[];
}
export interface HubEnvironmentVariable {
  name: string;
  set: boolean;
  /** Where the name comes from (`github.tokenEnv`, `Claude Code login`). */
  source: string;
}
