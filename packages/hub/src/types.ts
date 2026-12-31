// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { HubLaunchMemory, HubLaunchPressure } from "./memory.js";
import type { HubArchiveEntry, HubConfig, HubInput, HubLaunch, HubLaunchReport, HubObservation, HubProcessIdentity, HubSubmission } from "@graphloom/sdk";

export interface HubExecutionObservation {
  execution: "live" | "drained" | "uncertain";
  /** All three conditions must be affirmative before a reservation is released. */
  ownerGone: boolean;
  externalStopped: boolean;
  observation?: HubObservation;
  /** What the launch reported about its own end (docs/design-run-hub.md §6.1); absent when it wrote nothing (it was killed). */
  report?: HubLaunchReport;
  /**
   * What the launch cgroup recorded about memory when the launch drained
   * (docs/design-run-hub.md §6.2): an OOM kill there settles as a memory
   * outcome, never as a plain crash.
   */
  memory?: HubLaunchMemory;
  /** A live launch cgroup's memory pressure, which the hub's watchdog follows (docs/design-run-hub.md §6.3). */
  pressure?: HubLaunchPressure;
  reason?: string;
}
/** A one-shot child the hub runs in its own cgroup (docs/design-run-hub.md section 6.2, "contained one-shot children"). */
export interface HubContainedSpec {
  /** A fixed absolute executable; the arguments never go through a shell. */
  executable: string;
  args: string[];
  cwd?: string;
  /** The child's whole environment. */
  env: NodeJS.ProcessEnv;
  /**
   * The one line written to the child's stdin once it is inside its cgroup, and then stdin ends. The child waits for it
   * before doing any work (the same gated start as a launch's bootstrap), so nothing it does is outside the cgroup.
   */
  startLine: string;
  /** The cgroup's `memory.max` in bytes (with `memory.oom.group=1`); null: no memory limit, and a host without the memory controller still runs it. */
  memoryMax: number | null;
  /** Wall clock after which the whole cgroup is killed (`cgroup.kill`). */
  timeoutMs: number;
  /** More stdout than this kills the cgroup and reports `outputTooLarge`. */
  maxStdoutBytes: number;
  /** The last this many bytes of stderr are kept. */
  maxStderrBytes: number;
}
export interface HubContainedResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  /** Empty when `outputTooLarge`. */
  stdout: string;
  stderrTail: string;
  timedOut: boolean;
  outputTooLarge: boolean;
  /** The cgroup's `memory.events` `oom_kill` or `oom_group_kill` counted a kill. */
  oomKilled: boolean;
}
/** The host cannot contain a one-shot child (no delegated cgroup, or no memory controller when a limit is asked): it is not run. */
export class HubContainmentUnavailable extends Error {
  constructor(message: string) { super(`containment unavailable: ${message}`); this.name = "HubContainmentUnavailable"; }
}
/**
 * The hub is closing, and that is why this did not happen: a submission it no longer takes, a contained child it did not start,
 * or one it killed itself while closing. Never thrown for a child that ended for another reason (its own exit, a timeout, too
 * much output, an OOM kill, somebody else's signal): the caller may take it as "ask again after the restart".
 */
export class HubClosingError extends Error {
  constructor(message = "hub is shutting down") { super(message); this.name = "HubClosingError"; }
}

/**
 * What starting a launch returns: the bootstrap's process identity, and, for a systemd unit, the `InvocationID` and cgroup
 * systemd reported (docs/design-hub-run-separation.md §3.5), which the hub records before it grants.
 */
export interface HubPrepared extends HubProcessIdentity { unit?: { invocationId: string; cgroup?: string }; }
export interface HubDriver {
  /** Fail closed when managed execution cannot be contained and verified. */
  probe(context?: { lockPid: number }): Promise<void>;
  /** Start a gated bootstrap in the deterministic launch containment. No graph work yet. */
  prepare(launch: HubLaunch, submission: HubSubmission): Promise<HubPrepared>;
  /**
   * Called once at start, after `probe`, with every launch record the hub holds: units this hub started that have no record,
   * or whose record never reached a grant, are stopped (docs/design-hub-run-separation.md §3.5).
   */
  reconcile?(hubId: string, launches: { launch: HubLaunch; submission: HubSubmission }[]): Promise<void>;
  /** Called only after durable identity and grant intent have been synced. */
  grant(launch: HubLaunch, submission: HubSubmission): Promise<void>;
  inspect(launch: HubLaunch, submission: HubSubmission): Promise<HubExecutionObservation>;
  stop(launch: HubLaunch, submission: HubSubmission, reason: "pause" | "cancel" | "service-interruption", commandId: string): Promise<void>;
  kill(launch: HubLaunch, submission: HubSubmission): Promise<void>;
  /**
   * Called once a launch has drained, before its record settles: reconciles input
   * the launch preparation changed (a plugin update). A returned bundle replaces the
   * submission's recorded plugin; a throw blocks the submission with the reason.
   */
  settleInput?(launch: HubLaunch, submission: HubSubmission): Promise<{ bundlePath: string; bundleDigest: string } | undefined>;
  /**
   * Appends one line to the launch's stderr log: the hub closes the log of a launch
   * that ended without reporting its end (docs/design-run-hub.md §8).
   */
  appendLog?(launch: HubLaunch, submission: HubSubmission, line: string): Promise<void>;
  /**
   * Called, without waiting, once a launch settled and once a submission was canceled with no launch: the driver runs
   * the run-end teardown its run owes (docs/design-typescript-core.md §20) when the run ended (its state says so, or
   * the submission was canceled). Best effort: a failure leaves it owed for the purge; the record is not changed.
   */
  settled?(submission: HubSubmission): Promise<void>;
  /**
   * Runs one child to its end in its own cgroup, killed whole on a timeout or too much output, and reports how it ended. It
   * holds no run slot. Fails closed: a host that cannot contain it throws HubContainmentUnavailable and nothing runs.
   * A child that closing the driver killed, or that was asked for once it was closing, is a HubClosingError, not a result.
   * A driver without this method cannot run one.
   */
  runContained?(spec: HubContainedSpec): Promise<HubContainedResult>;
  close?(): Promise<void>;
}
export interface OpenHubOptions {
  directory: string;
  config?: Partial<Omit<HubConfig, "retry">> & { retry?: Partial<HubConfig["retry"]> };
  driver: HubDriver;
  /** Tests may supply a controlled clock; production uses Date.now/performance.now. */
  now?: () => number;
  monotonic?: () => number;
  random?: () => number;
  autoPoll?: boolean;
  /** Tests supply the free-space reader the launch gate asks (docs/design-run-hub.md §6.4); production reads the volume with statfs. */
  freeDiskBytes?: (dir: string) => Promise<number | undefined>;
  /**
   * What an archive index entry records beyond the queue record: the task's graph and
   * request, read by the caller from the captured task, and the run's state directory.
   * A failure leaves those fields out; it never blocks the archive.
   */
  describeArchive?: (submission: HubSubmission) => Promise<Pick<HubArchiveEntry, "graph" | "request" | "stateDir" | "rehearsalVerdict">>;
  /** Tests shrink the archive index's retention bounds. */
  archiveIndexBounds?: { entries: number; bytes: number };
}
export interface HubSubmitRequest {
  key?: string; requestDigest: string; input: HubInput;
  /** The submission's subject (docs/design-run-hub.md §3.4): refused while another submission holds it, unless `forceSubject`. */
  subject?: string;
  /** The operator's override of the subject lock: admitted beside the holder (the subject is still recorded). */
  forceSubject?: boolean;
}
/** A submission refused because another submission holds its subject (docs/design-run-hub.md §3.4). */
export class HubSubjectHeldError extends Error {
  constructor(readonly subject: string, readonly holder: { id: string; runId: string; state: string; key?: string }, advice = "--force-subject submits anyway") {
    super(`subject ${subject} is already held by submission ${holder.id} (${holder.state}${holder.key !== undefined ? `, key ${holder.key}` : ""}): one submission per subject until it fails, is canceled or is archived; ${advice}`);
    this.name = "HubSubjectHeldError";
  }
}
/** The longest subject the hub records, in bytes. */
export const HUB_SUBJECT_MAX_BYTES = 256;
/** A subject: non-empty, at most 256 bytes, no control character. */
export function validSubject(value: unknown): value is string {
  return typeof value === "string" && value !== "" && Buffer.byteLength(value) <= HUB_SUBJECT_MAX_BYTES && !/[\u0000-\u001f\u007f]/.test(value);
}
