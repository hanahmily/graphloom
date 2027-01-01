// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFile, lstat, mkdir, readFile, readdir, readlink, realpath, rmdir, symlink, unlink } from "node:fs/promises";
import { userInfo } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { graphloomHome } from "./auto-update.js";
import { IntakeError, isToolchainDeclaration, parseTaskYaml, TOOLCHAIN_NAME, toolchainFromFile } from "@graphloom/controller";
import { atomicWrite, expandTaskRequest, hasControlCharacter, LoopDefinitionError, LoopStore, LoopStoreError, holdReleasable, interruptedNextTick, mapHubState, nextDue, nextTickAfter, parseLoopDefinition, blockedSubjects, retickPlan, runKey, scanOutcomes, TaskRequestError, tickDecisions, type Decision, type EvaluateOutcome, type KeyView, type LoopDefinition, type LoopHold, type LoopHoldMode, type LoopRelease, type LoopState, type TickResult } from "@graphloom/loop";
import type { HubInput, HubKeyLookup, HubRehearsal, HubSubjectHolder, LoopNotice } from "@graphloom/sdk";
import { HubClosingError, HubSubjectHeldError } from "@graphloom/hub";
import { HubHttpError } from "./hub-client.js";
import { appendDecisionLog, clip, KEPT_TICK_FILES, MAX_LOG_LINE_BYTES, MAX_LOGGED_DECISIONS, prepareTicksDirectory, readDecisionLog, readTickFile, removeTickFile, TICK_ID, UnsafeLoopDirectoryError, writeTickFile } from "./loop-log.js";
import { loopManifest } from "./loop-cli.js";
import { resolveTaskToolchains, ToolchainError } from "./toolchains.js";
import { versionlessDigest } from "./bundle-versionless.js";
import { readRegularFile, UnreadableFileError } from "./safe-read.js";
import { composeTask, loadBundle, Refused, resolveProfile } from "./task-new.js";

/**
 * The hub's loop definitions (docs/design-loop.md section 4, mode A): captured, stored, reported, ticked on request and ticked
 * on a schedule (one 30 s poll over the enabled loops, see `startScheduler`). One directory per loop under `<hub dir>/loops/<name>/`:
 *
 * - `definition.json`: the capture record (the definition as written, the digest of its source bytes, the profile's
 *   digest, the loop directory, the unresolved plugin link and the bundle's manifest digest, version and version-independent
 *   digest, and the version-only move a tick last accepted);
 * - `profile.json`: the profile's bytes as they were at `loop add`;
 * - `loop.json`: the control file (enabled, mode, and the schedule: when the last tick started, when the next is due, a
 *   deferral, the last tick's result);
 * - `state.json`: the loop store (generations, run ledger), and `rehearsal/state.json` for a loop in rehearsal mode; `rm` keeps them.
 *
 * A capture is written in the order profile, definition, control. A loop is complete only when the definition record
 * parses, `profile.json` hashes to the digest the record names and the control file parses, so a crash between files
 * leaves a directory that reads as incomplete (never a loop with a missing or mismatched profile), and
 * `loop add --replace` repairs it.
 */

export const LOOP_RECORD_SCHEMA = "graphloom-loop-definition-v1";
export const LOOP_CONTROL_SCHEMA = "graphloom-loop-control-v1";
export const LOOP_LEDGER_SCHEMA = "graphloom-loop-ledger-v1";
export const MAX_LOOP_DEFINITION_BYTES = 64 * 1024;
export const MAX_LOOP_PROFILE_BYTES = 256 * 1024;
const MAX_RECORD_BYTES = 320 * 1024;
const MAX_CONTROL_BYTES = 16 * 1024;
const MAX_LEDGER_BYTES = 4 * 1024;
/** Loops a hub holds; a new name beyond this is refused. */
export const MAX_LOOPS = 256;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const HEX = /^[0-9a-f]{64}$/;
const MODES = ["live", "dry-run", "rehearsal"] as const;
const FILES = ["definition.json", "profile.json", "loop.json"] as const;
/** Every file this module writes; the last is the ledger sidecar, which `loop rm` keeps. */
const WRITTEN = [...FILES, "ledger.json"] as const;
type CaptureFile = typeof WRITTEN[number];

export type LoopMode = typeof MODES[number];

/** The latest tick that counted for the schedule (scheduled, or live): what became of it. */
export interface LastTick { tickId: string; at: string; dryRun: boolean; result: string; reason?: string }
export interface LoopControl {
  schema: typeof LOOP_CONTROL_SCHEMA;
  enabled: boolean;
  mode: LoopMode;
  /** When the latest scheduled or live tick started; absent for a loop that never ticked (it is due at once when enabled). */
  lastTickStartedAt?: string;
  /** When the next scheduled tick is due: `lastTickStartedAt` plus the interval plus jitter, fixed when that tick started. */
  nextTickAt?: string;
  /** A tick's `deferred` outcome: scheduled ticks before this instant do not run. */
  deferredUntil?: string;
  lastTick?: LastTick;
}

interface CaptureRecord {
  schema: typeof LOOP_RECORD_SCHEMA;
  /** The definition as written in the source file (validated again on every read). */
  definition: Record<string, unknown>;
  /** sha256 of the source file's bytes. */
  definitionDigest: string;
  source: string;
  loopDir: string;
  /** `<loopDir>/plugins/<graph>`, never resolved here: a tick follows it to the bundle it names then. */
  pluginLink: string;
  profile: { name: string; source: string; digest: string };
  bundle: CapturedBundle;
  /** The task repository as resolved at add (a graph that needs one); absent for a graph with no repository. */
  repository?: LoopRepository;
  capturedAt: string;
}

/**
 * The bundle a loop captured (docs/design-loop.md section 11). `versionlessDigest` is the bundle's version-independent digest
 * (`bundle-versionless.ts`); a capture written before it existed has none, and any manifest change then blocks as before.
 * `previous` is the version-only move a tick accepted automatically: the version and manifest it moved from, and when.
 */
export interface CapturedBundle {
  manifestDigest: string;
  version: string;
  versionlessDigest?: string;
  previous?: { version: string; manifestDigest: string; acceptedAt: string; /** The installed release the move came from (a move that is not version-only); absent for a version-only move. */ release?: string };
}

/** Where a loop's task repository came from (docs/design-loop.md section 6). */
export type LoopRepositorySource = "definition" | "runner-config" | "loop-directory";
/** The resolved task repository: the git top level, as an absolute real path. */
export interface LoopRepository { path: string; source: LoopRepositorySource; /** The runner config key (the profile's `project`) when the source is the map. */ project?: string }

const execFileAsync = promisify(execFile);
/** The name of the link in a loop's task directory that `repo:` names; intake takes `repo:` relative to the task. */
export const TASK_REPOSITORY_LINK = "repo";

async function gitOutput(dir: string, args: string[]): Promise<string> {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (name.startsWith("GIT_")) delete env[name];
  const { stdout } = await execFileAsync("git", args, { cwd: dir, env, timeout: 30_000 });
  return stdout.trim();
}

/**
 * A candidate task repository, checked as intake checks one: the directory exists, is inside a git repository (the top level is
 * taken, unless `mustBeTopLevel`: then the directory must be that top level), which has a commit, and is not inside the hub's own directories. Returns the top level's real path.
 */
async function checkRepository(candidate: string, what: string, hubDirectories: string[], mustBeTopLevel = false): Promise<string> {
  let real: string;
  try {
    real = await realpath(candidate);
    if (!(await lstat(real)).isDirectory()) throw new Error("not a directory");
  } catch { throw new Refused(`${what} ${candidate} does not exist or is not a directory`); }
  let top: string;
  try { top = await realpath(await gitOutput(real, ["rev-parse", "--show-toplevel"])); }
  catch { throw new Refused(`${what} ${candidate} is not inside a git repository`); }
  if (mustBeTopLevel && top !== real) throw new Refused(`${what} ${candidate} is inside repository ${top} but is not its top level`);
  try { await gitOutput(top, ["rev-parse", "--verify", "HEAD^{commit}"]); }
  catch { throw new Refused(`${what} ${candidate}: the repository ${top} has no commit`); }
  for (const hub of hubDirectories) {
    const protectedReal = await realpath(hub).catch(() => path.resolve(hub));
    if (top === protectedReal || top.startsWith(protectedReal + path.sep) || real === protectedReal || real.startsWith(protectedReal + path.sep)) {
      throw new Refused(`${what} ${candidate} is inside the hub's own directory ${protectedReal}`);
    }
  }
  return top;
}

export interface LoopSummaryComplete {
  name: string;
  complete: true;
  graph: string;
  profile: string;
  every: string;
  enabled: boolean;
  mode: LoopMode;
  definitionDigest: string;
  /** Present while the loop is held (docs/design-loop.md section 8.1): it starts nothing until `graphloom loop release`. */
  held?: LoopHeld;
  /** Present while a run of the loop is blocked: its subjects, read from the hub. With `hold: "subject"` they are skipped and nothing else waits; with `hold: "loop"` the loop is held as well. */
  blockedSubjects?: LoopBlockedSubject[];
  /** Present while the latest live tick of today skipped subjects for the loop's daily cap. */
  dailyCap?: LoopDailyCap;
  /** Present while an enabled loop's latest tick was blocked: it starts nothing until the reason is dealt with (docs/design-loop.md section 11.1). */
  blocked?: { reason: string; at: string };
}
/**
 * A loop's hold as shown: the run that caused it. `recorded` is false for a bad outcome no tick has recorded yet (the loop is
 * held all the same: the next tick records it, and a release lifts it).
 */
export interface LoopHeld { subject: string; key: string; runId: string; submissionId?: string; outcome: string; at?: string; recorded: boolean }
/** A subject whose run is blocked (the hub needs the operator): the run is skipped on later ticks until the operator resolves it. */
export interface LoopBlockedSubject { subject: string; key: string; runId: string; submissionId?: string }
/** A loop with a daily cap that skipped candidates for it in its latest live tick of today (docs/design-loop.md section 8): the subjects wait until the cap resets at 00:00 UTC or is raised or removed. */
export interface LoopDailyCap { cap: number; startsToday: number; skipped: number; tickId: string; at: string }
export interface LoopSummaryIncomplete { name: string; complete: false; reason: string }
export type LoopSummary = LoopSummaryComplete | LoopSummaryIncomplete;

/** `version-only`: the manifest differs from the captured one, but the bundle only in its version; the next tick accepts it. */
export type LoopBundleState = "unchanged" | "version-only" | "release" | "changed" | "missing";

export interface LoopStatus extends LoopSummaryComplete {
  definition: LoopDefinition;
  source: string;
  loopDir: string;
  pluginLink: string;
  profileDigest: string;
  profileSource: string;
  capturedAt: string;
  /** The task repository resolved at add; absent for a graph with no repository. */
  repository?: LoopRepository;
  bundle: {
    state: LoopBundleState;
    captured: CapturedBundle;
    /** What the link resolves to now; absent when it does not resolve. */
    current?: { manifestDigest: string; version: string };
    reason?: string;
  };
  /** Submissions whose intent was written on today's UTC date (the clock's); null when state.json could not be read. */
  startsToday: number | null;
  generations: Record<string, number>;
  stateError?: string;
  /** Live hub submissions whose key starts with `loop:<name>:`; null when this host has no hub to ask. */
  liveRuns: number | null;
  /** Submissions of this loop blocked on a plugin defect (a final stop no resume changes until the plugin is fixed); absent when none. */
  pluginDefects?: string[];
  /** The newest decision per subject, from the tail of the decision log (at most 100 subjects, newest first). */
  latest: Record<string, LatestDecision>;
  schedule: LoopSchedule;
  /** The operator's last release of a hold: who, when, and the hold it lifted. */
  lastRelease?: LoopRelease;
}
/** Where a loop is in its schedule; `nextTickAt` is absent for a disabled loop. */
export interface LoopSchedule {
  nextTickAt?: string;
  lastTickStartedAt?: string;
  deferredUntil?: string;
  lastTick?: LastTick;
  /** A tick is in flight and the kill switch asked for the loop to be disabled when it finishes. */
  disablePending: boolean;
}
export interface LatestDecision { tickId: string; at: string; action: "start" | "skip"; key: string; generation: number; reason?: string }
export type LoopStatusReply = LoopStatus | LoopSummaryIncomplete;

export interface LoopAddReply {
  loop: LoopStatus;
  created: boolean;
  replaced: boolean;
  unchanged: boolean;
  /** What a replace changed (`maxLiveRuns 2 -> 3`, `the bundle's manifest`); absent for a new loop. */
  changes?: string[];
  /** A replace that changed more than the schedule and the limits went back to disabled (and the default mode); `reason` says what changed. */
  disabled?: true;
  reason?: string;
}
export interface LoopRemoveReply { name: string; removed: true; stateKept: boolean }

export interface HubLoopsOptions {
  /** The hub's directory; loops live under `<directory>/loops`. */
  directory: string;
  /** GraphLoom's install home (`$GRAPHLOOM_HOME`): where `versions/<v>/release.json` vouch for the bundles a release installed (docs/design-loop.md section 11.1). Default: the install home of this process. */
  installHome?: string;
  now?: () => Date;
  /** More reasons `loop rm` is refused for this loop (the host's own in-flight tick is always one). */
  busy?: (name: string) => boolean;
  /** The hub's key view: what a run key is in the hub, and how many of a loop's submissions are live. Without it a tick is refused. */
  hub?: {
    lookupKey(key: string, rehearsal: boolean): HubKeyLookup | undefined; countLive(prefix: string, rehearsal?: boolean, options?: { excludeBlocked?: boolean }): number;
    /** The loop's blocked submissions that stopped final as their plugin's defect. */
    pluginDefects?(prefix: string, rehearsal?: boolean): string[];
    /** The hub's subject lock (docs/design-run-hub.md §3.4): a candidate whose subject another submission holds is skipped. Absent: no lock is consulted. */
    lookupSubject?(subject: string, rehearsal: boolean): HubSubjectHolder | undefined;
  };
  /**
   * The evaluator: what one tick asks the loop's bundle for. Slice 3 supplies the real one (a contained child); until then a
   * host built without it answers a tick with 503, and tests inject a stand-in.
   */
  evaluate?: (loop: LoopEvaluationRequest, now: string) => Promise<EvaluateOutcome>;
  /**
   * What a live tick does with a start (docs/design-loop.md section 7): `captureInput` reads a composed task as `hub submit`
   * does, `preflight` is the hub's submit preflight for a task (it answers the failing checks, or a passing note), and
   * `submit` is the hub's own submit with the loop's key (in process). A host without all three answers a live tick with 503.
   */
  captureInput?: (taskFile: string, rehearsal?: HubRehearsal) => Promise<HubInput>;
  preflight?: (taskFile: string, rehearsal?: HubRehearsal) => Promise<{ ok: true; note: string } | { ok: false; failures: string[] }>;
  submit?: (input: HubInput, key: string, subject?: string) => Promise<{ id: string; runId: string }>;
  /**
   * The runner config's per-machine `repositories` map (slug to absolute path), read when a loop for a graph that needs a repository
   * has no `repo` of its own (docs/design-loop.md section 6). Read again at every tick. Absent: no map.
   */
  repositories?: () => Promise<Record<string, string>>;
  /** The environment the toolchains config is found in (its `HOME` and `GRAPHLOOM_TOOLCHAINS_CONFIG`); the hub's own by default. */
  env?: NodeJS.ProcessEnv;
  /** Directories no task repository may be inside, besides `directory` (the hub's own, e.g. its socket's). */
  protectedDirectories?: string[];
  /** Test seam: called after each step of a live start (`intent`, `task`, `captured`, `submitted`, `started`); a throw there stops the tick as a crash at that point would. */
  afterStep?: (step: LiveStep, key: string) => void | Promise<void>;
  /** Test seam for the tick id's random part. */
  random?: () => string;
  /** The scheduler's jitter source, in [0, 1); defaults to Math.random. */
  jitter?: () => number;
  /** The scheduler's timer: `every(poll, ms)` repeats `poll` and returns the function that stops it. Defaults to an unref'd setInterval. */
  timer?: { every(poll: () => void, ms: number): () => void };
  /** False while the hub is closing or has a fault: no scheduled tick starts then. Defaults to true. */
  canTick?: () => boolean;
  /**
   * Aborted when the host starts to close (docs/design-loop.md section 6.1): a tick in flight then starts nothing more and ends
   * `interrupted`. Absent: the host never says so.
   */
  closing?: AbortSignal;
  /** Test seam: called after each capture file is durable, so a test can stop the capture between files. */
  afterWrite?: (file: CaptureFile, name: string) => void | Promise<void>;
  /**
   * Told each tick's end (docs/design-run-hub.md §8.1): its report, or the error it failed with. The hub records its events from
   * it. Never changes the tick: a throw here is ignored.
   */
  onTick?: (tick: LoopTickNotice) => void | Promise<void>;
  /** Told each release of a hold, after it is durable; a throw here is ignored. */
  onRelease?: (reply: LoopReleaseReply) => void | Promise<void>;
}

/** A finished tick as `HubLoopsOptions.onTick` is told it: its loop's definition file (`source`), and its report or its error. */
export interface LoopTickNotice { name: string; tickId: string; live: boolean; rehearsal: boolean; source: string; report?: TickReport; error?: string }

export type LiveStep = "intent" | "task" | "captured" | "submitted" | "started";

/** What the evaluator is given about a loop. */
export interface LoopEvaluationRequest {
  name: string;
  definition: LoopDefinition;
  /** `<hub dir>/loops/<name>`. */
  directory: string;
  loopDir: string;
  /** `<directory>/profile.json`, the profile as captured. */
  profileFile: string;
  /**
   * The bundle this tick checked and pinned: `path` is the plugin link resolved once (realpath) at the start of the tick,
   * `manifestDigest` and `version` are those of the manifest read from that resolved directory, and the digest equals the
   * one captured at `loop add`. An evaluator MUST evaluate this path and never the link: the link may move at any time.
   * The tick resolves the link again when the evaluator returns, and discards the candidates if the path or the digest
   * differs.
   */
  bundle: { path: string; manifestDigest: string; version: string };
}

/** How often the scheduler looks at the enabled loops. */
export const SCHEDULER_POLL_MS = 30_000;
/** The settings a rehearsal-mode loop's submissions carry: the bundle's default scenario on the stand-ins. */
export const LOOP_REHEARSAL: HubRehearsal = {};

export const EVALUATOR_UNWIRED = "the loop evaluator is not wired yet (slice 3)";
const notWired = async (): Promise<EvaluateOutcome> => { throw new Error(EVALUATOR_UNWIRED); };

/**
 * A tick's result as reported and logged (no decisions: they are reported next to it). `interrupted` is a tick the hub's own stop
 * cut off: it says nothing about the loop, so it is no `lastTick` and changes no blocked mark.
 */
export interface TickResultView { kind: TickResult["kind"] | "interrupted"; reason?: string; until?: string }
export interface LoggedDecision { subject: string; action: "start" | "skip"; key: string; generation: number; reason?: string }
export interface TickReport {
  tickId: string;
  dryRun: boolean;
  /** The loop was in rehearsal mode: the tick used the loop's rehearsal store and its submissions were rehearsals. */
  rehearsal?: boolean;
  now: string;
  result: TickResultView;
  /** At most 500 (the evaluator's candidate cap) and shortened to fit a log line; `droppedDecisions` counts the rest. */
  decisions: LoggedDecision[];
  droppedDecisions: number;
  /**
   * What the hook wants the operator to look at (docs/design-loop.md section 14.2), empty when it named nothing; absent when this tick
   * has no answer of the hook, which says nothing about notices raised before.
   */
  notices?: LoopNotice[];
  /** The submissions a live tick created, in order (never present for a dry run). */
  submissions?: LiveSubmission[];
  bundleDigest?: string;
  version?: string;
  /** Why the bundle could not be used, when `result` is the bundle's. */
  detail?: string;
  /** The loop was held when the tick decided (docs/design-loop.md section 8.1): every candidate that would have started was skipped. */
  held?: { subject: string; outcome: string };
  /** The subjects whose run is blocked when the tick decided (docs/design-loop.md section 8.1): each is skipped, and with `hold: "subject"` nothing else waits for it. */
  blockedSubjects?: LoopBlockedSubject[];
  /**
   * The tick read the loop's hold and blocked subjects: `held` and `blockedSubjects` absent then mean none. A tick blocked before it
   * read them (bundle, preflight of the repository or toolchains, recovery, the evaluator, `state.json`) leaves this unset, and its
   * missing `held` says nothing about the hold (the hub keeps the hold's event open).
   */
  holdRead?: true;
  /** This tick lifted the loop's hold by itself: the run that held it had since succeeded, or the operator canceled or archived it (docs/design-loop.md section 8.1). */
  autoReleased?: { subject: string; outcome: string; submissionId?: string; why: string };
  /** The tick found a version-only bundle change and accepted it (docs/design-loop.md section 11): the versions it moved between. */
  versionOnly?: { from: string; to: string };
  /** The tick found a bundle change that came from the installed release (docs/design-loop.md section 11.1) and accepted it. */
  releaseAccepted?: { from: string; to: string; release: string };
}
export interface LiveSubmission { subject: string; key: string; submissionId: string; runId: string }
/** What startup (or pre-tick) recovery decided for one unfinished intent. */
export interface RecoveryEntry { loop: string; key: string; action: "started" | "abandoned"; runId?: string; submissionId?: string }
export interface RecoveryReport { recovered: RecoveryEntry[]; errors: Array<{ loop: string; error: string }> }
export type TickStatusReply = ({ status: "running"; tickId: string; startedAt: string }) | ({ status: "done" } & TickReport) | { status: "failed"; tickId: string; error: string };
/** One scheduler pass: the loops it started a tick for (with the tick's mode), and why a loop's tick could not start. */
export interface ScheduleReport { started: Array<{ loop: string; tickId: string; dryRun: boolean }>; failed: Array<{ loop: string; error: string }>; /** Loops whose next tick moved up because a run of them ended with a `retick` outcome (design-loop.md section 6.2). */ reticked?: Array<{ loop: string; at: string; keys: string[] }> }
export interface DisableAllReply { disabled: string[]; alreadyDisabled: string[]; pending: string[]; incomplete: string[] }
export interface LoopsHealth {
  total: number;
  incomplete: number;
  enabled: number;
  live: number;
  dryRun: number;
  rehearsal: number;
  /** Ticks in flight now. */
  ticking: number;
  scheduler: "running" | "stopped";
  /** The earliest next tick among the enabled loops. */
  next?: { loop: string; at: string };
  /** The loops that are held, with the run that holds each. */
  held?: Array<{ loop: string; subject: string; outcome: string; recorded: boolean }>;
  /** The subjects whose run is blocked, per loop (a loop with `hold: "subject"` skips each; one with `hold: "loop"` is held as well). */
  blockedSubjects?: Array<{ loop: string } & LoopBlockedSubject>;
  /** The loops whose latest live tick of today skipped subjects for their daily cap: quiet skips made visible. */
  dailyCap?: Array<{ loop: string } & LoopDailyCap>;
  /** The enabled loops whose latest tick was blocked, with the reason: `hub status` names each until a tick is not blocked. */
  blocked?: Array<{ loop: string; reason: string; at: string }>;
}
export interface LoopReleaseReply {
  name: string;
  /** The hold lifted. */
  released: LoopHold;
  by: string;
  at: string;
  /** Every other run that had ended badly and is now acknowledged with it, so none of them holds the loop again. */
  acknowledged: Array<{ key: string; outcome: string }>;
}
export interface LoopDecisionsReply { entries: unknown[] }
export interface LoopUnparkReply {
  name: string; subject: string; previousKey: string; key: string; generation: number;
  /** Present when the old key's submission is not finished for good (a blocked run can still be resumed). */
  warnings?: string[];
}

export interface HubLoops {
  addLoop(definitionPath: string, options?: { replace?: boolean }): Promise<LoopAddReply>;
  listLoops(): Promise<{ loops: LoopSummary[] }>;
  loopStatus(name: string): Promise<LoopStatusReply>;
  /** The loop's own plugin link, unresolved (`<loop dir>/plugins/<graph>`); undefined for a loop that is absent or incomplete. */
  pluginLink(name: string): Promise<string | undefined>;
  removeLoop(name: string): Promise<LoopRemoveReply>;
  /** One tick, awaited. A live tick (`dryRun: false`) needs the loop enabled live and recovers its unfinished intents first. */
  tickLoop(name: string, options: { dryRun: boolean; now?: string }): Promise<TickReport>;
  /** Starts a tick and returns its id; the result is read with `tickStatus`. One tick per loop: a second is 409. */
  startTick(name: string, options: { dryRun: boolean }): Promise<{ tickId: string }>;
  /** One scheduler pass (what the 30 s timer runs): starts a tick for every enabled loop that is due; never throws. Resolves when the ticks are started, not finished. */
  pollSchedule(): Promise<ScheduleReport>;
  /** Starts the 30 s timer (a second call does nothing). Call it after `recover()`. */
  startScheduler(): void;
  /** Stops the timer and any further scheduled tick; a tick already in flight finishes on its own (its unfinished intents are recovered at the next start if the hub stops first). */
  stopScheduler(): void;
  /**
   * The kill switch: every loop is disabled. A loop with a tick in flight is not interrupted: it is reported as `pending` and is
   * disabled when that tick finishes (and no scheduled tick starts for it meanwhile). The pending mark is memory only: a hub that
   * restarts first forgets it, and the loop is still enabled; run the switch again.
   */
  disableAll(): Promise<DisableAllReply>;
  /** The loops summary of `/v1/health`. */
  health(): Promise<LoopsHealth>;
  tickStatus(name: string, tickId: string): Promise<TickStatusReply>;
  decisions(name: string, limit: number): Promise<LoopDecisionsReply>;
  /** Bumps a subject's generation so its next run key is new (docs/design-loop.md section 7). */
  unpark(name: string, subject: string): Promise<LoopUnparkReply>;
  /**
   * Lifts the loop's hold (stop the line, docs/design-loop.md section 8.1), recording who and when; every run that had ended
   * badly by then is acknowledged with it. Refused (409) when the loop is not held, while a tick is in flight, or incomplete.
   */
  release(name: string, by?: string): Promise<LoopReleaseReply>;
  /** Flag-only: `live` (plain), `dry-run` or `rehearsal` mode (the last two exclude each other). Refused for an incomplete loop and while a tick is in flight. */
  enableLoop(name: string, options: { dryRun: boolean; rehearsal?: boolean }): Promise<LoopStatusReply>;
  disableLoop(name: string): Promise<LoopStatusReply>;
  /**
   * Startup recovery: for every loop's unfinished intents, a key the hub holds (live or archived) is recorded as started, and a
   * key it does not hold is abandoned. Never submits. Run once when the hub starts, before any tick; a live tick also recovers
   * its own loop first. Never throws: a loop it could not recover is in `errors`.
   */
  recover(): Promise<RecoveryReport>;
}

const MAX_TICK_RECORDS = 200;
const MAX_SUBJECT_CHARS = 512;
/** The most task directories a loop keeps (one per start); past it a live tick is blocked until the operator prunes `tasks/`. */
const MAX_TASK_DIRECTORIES = 5000;

const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const errno = (error: unknown) => (error as NodeJS.ErrnoException).code;
const bad = (message: string, status = 400): never => { throw new HubHttpError(message, status); };

export function validLoopName(name: unknown): name is string { return typeof name === "string" && NAME.test(name); }

/** Who released a hold when the caller did not say: the hub's own user (its socket is owner-only, so the operator). */
function defaultOperator(): string {
  try { return userInfo().username || "operator"; } catch { return "operator"; }
}

/**
 * A regular file's bytes through the non-blocking, bounded reader (safe-read.ts): a FIFO, a device or a file over `max` is
 * a 400 before anything is read. Files this module wrote are not followed through links; ones a caller named are.
 */
async function readBounded(file: string, max: number, what: string, followLinks: boolean): Promise<Buffer> {
  try { return await readRegularFile(file, max, { follow: followLinks, what }); }
  catch (error) {
    if (error instanceof UnreadableFileError) throw new HubHttpError(error.message, 400);
    throw error;
  }
}

/** The bytes as text, refused unless they are UTF-8 without a byte order mark (what is written back must hash the same). */
function utf8(bytes: Buffer, what: string): string {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) bad(`${what} starts with a byte order mark; save it as plain UTF-8`);
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { return bad(`${what} is not valid UTF-8`); }
}

function plain(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }

function parseJson(text: string, what: string): unknown {
  try { return JSON.parse(text) as unknown; } catch { throw new Error(`${what} is not valid JSON`); }
}

function str(value: Record<string, unknown>, key: string, max = 4096): string {
  const v = value[key];
  if (typeof v !== "string" || v === "" || v.length > max || v.includes("\0")) throw new Error(`${key} must be a non-empty string of at most ${max} characters`);
  return v;
}
/** A tick's reason as loop.json stores it: control characters stripped, never empty, at most 1024 characters. */
function sanitizeReason(value: unknown): string {
  const text = (typeof value === "string" ? value : String(value ?? "")).replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  return text === "" ? "no reason given" : text.length > 1024 ? text.slice(0, 1024) : text;
}
function digest(value: Record<string, unknown>, key: string): string {
  const v = value[key];
  if (typeof v !== "string" || !HEX.test(v)) throw new Error(`${key} must be a sha256 digest`);
  return v;
}
function exact(value: Record<string, unknown>, allowed: readonly string[], what: string): void {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new Error(`${what} has an unknown property ${JSON.stringify(key)}`);
}

/** The control file, strictly: a malformed or unknown field is an error, not a default. */
export function parseControl(text: string): LoopControl {
  const value = parseJson(text, "loop.json");
  if (!plain(value)) throw new Error("loop.json must be an object");
  exact(value, ["schema", "enabled", "mode", "lastTickStartedAt", "nextTickAt", "deferredUntil", "lastTick"], "loop.json");
  if (value.schema !== LOOP_CONTROL_SCHEMA) throw new Error(`loop.json has schema ${JSON.stringify(value.schema)}, expected ${LOOP_CONTROL_SCHEMA}`);
  if (typeof value.enabled !== "boolean") throw new Error("loop.json enabled must be a boolean");
  if (!MODES.includes(value.mode as LoopMode)) throw new Error(`loop.json mode must be one of ${MODES.join(", ")}`);
  const control: LoopControl = { schema: LOOP_CONTROL_SCHEMA, enabled: value.enabled, mode: value.mode as LoopMode };
  for (const field of ["lastTickStartedAt", "nextTickAt", "deferredUntil"] as const) {
    if (value[field] === undefined) continue;
    const text = str(value, field, 64);
    if (Number.isNaN(Date.parse(text))) throw new Error(`loop.json ${field} must be an instant`);
    control[field] = text;
  }
  if (value.lastTick !== undefined) {
    const t = value.lastTick;
    if (!plain(t)) throw new Error("loop.json lastTick must be an object");
    exact(t, ["tickId", "at", "dryRun", "result", "reason"], "lastTick");
    if (typeof t.dryRun !== "boolean") throw new Error("loop.json lastTick.dryRun must be a boolean");
    control.lastTick = { tickId: str(t, "tickId", 128), at: str(t, "at", 64), dryRun: t.dryRun, result: str(t, "result", 64), ...(t.reason !== undefined ? { reason: sanitizeReason(t.reason) } : {}) };
  }
  return control;
}

function parseRecord(text: string): CaptureRecord {
  const value = parseJson(text, "definition.json");
  if (!plain(value)) throw new Error("definition.json must be an object");
  exact(value, ["schema", "definition", "definitionDigest", "source", "loopDir", "pluginLink", "profile", "bundle", "repository", "capturedAt"], "definition.json");
  if (value.schema !== LOOP_RECORD_SCHEMA) throw new Error(`definition.json has schema ${JSON.stringify(value.schema)}, expected ${LOOP_RECORD_SCHEMA}`);
  if (!plain(value.definition)) throw new Error("definition must be an object");
  const profile = value.profile;
  const bundle = value.bundle;
  if (!plain(profile)) throw new Error("profile must be an object");
  if (!plain(bundle)) throw new Error("bundle must be an object");
  exact(profile, ["name", "source", "digest"], "profile");
  exact(bundle, ["manifestDigest", "version", "versionlessDigest", "previous"], "bundle");
  let previous: CapturedBundle["previous"];
  if (bundle.previous !== undefined) {
    const p = bundle.previous;
    if (!plain(p)) throw new Error("bundle.previous must be an object");
    exact(p, ["version", "manifestDigest", "acceptedAt", "release"], "bundle.previous");
    previous = { version: str(p, "version", 256), manifestDigest: digest(p, "manifestDigest"), acceptedAt: str(p, "acceptedAt", 64), ...(p.release !== undefined ? { release: str(p, "release", 64) } : {}) };
  }
  let repository: LoopRepository | undefined;
  if (value.repository !== undefined) {
    const r = value.repository;
    if (!plain(r)) throw new Error("repository must be an object");
    exact(r, ["path", "source", "project"], "repository");
    if (r.source !== "definition" && r.source !== "runner-config" && r.source !== "loop-directory") throw new Error("repository.source is not one of definition, runner-config, loop-directory");
    repository = { path: str(r, "path", 4096), source: r.source, ...(r.project !== undefined ? { project: str(r, "project", 1024) } : {}) };
  }
  return {
    schema: LOOP_RECORD_SCHEMA,
    definition: value.definition,
    definitionDigest: digest(value, "definitionDigest"),
    source: str(value, "source"),
    loopDir: str(value, "loopDir"),
    pluginLink: str(value, "pluginLink"),
    profile: { name: str(profile, "name"), source: str(profile, "source"), digest: digest(profile, "digest") },
    bundle: {
      manifestDigest: digest(bundle, "manifestDigest"), version: str(bundle, "version", 256),
      ...(bundle.versionlessDigest !== undefined ? { versionlessDigest: str(bundle, "versionlessDigest", 128) } : {}),
      ...(previous !== undefined ? { previous } : {}),
    },
    ...(repository !== undefined ? { repository } : {}),
    capturedAt: str(value, "capturedAt", 64),
  };
}

type Loaded =
  | { kind: "absent" }
  /** `previous`: what an unfinished capture left that still parses (its definition, and its control file), so a repair can tell what it changes. */
  | { kind: "incomplete"; reason: string; previous?: { record: CaptureRecord; definition: LoopDefinition; control?: LoopControl } }
  | { kind: "complete"; record: CaptureRecord; definition: LoopDefinition; control: LoopControl };

/** One thing a replace changed, and whether the loop may keep its enabled state and mode across it. */
interface ReplaceChange { what: string; keepsEnabled: boolean }

/**
 * What a replace changed (docs/design-loop.md section 6.1). Only the schedule (`every`) and the limits keep an enabled loop
 * enabled; anything else (graph, loop directory, profile, task, base source, sink, version guard, repository, bundle) is
 * something the loop must not do live without passing through disabled again. A definition difference not named below
 * counts as such a change too, so a field added later is never followed silently.
 */
/** Whether a bundle whose manifest differs from `captured` and whose version-independent digest is `found` differs only in its version. */
function versionOnlyMove(captured: CapturedBundle, found: string | undefined): boolean {
  return captured.versionlessDigest !== undefined && found !== undefined && found === captured.versionlessDigest;
}

/** The version-independent digest of the bundle at the resolved `directory`, when its manifest still hashes to `manifestDigest`; undefined when it cannot be computed. */
async function versionlessOf(directory: string, manifestDigest: string): Promise<string | undefined> {
  try {
    const found = await versionlessDigest(directory);
    return found.manifestDigest === manifestDigest ? found.versionlessDigest : undefined;
  } catch { return undefined; }
}

function replaceChanges(old: { record: CaptureRecord; definition: LoopDefinition }, next: { record: CaptureRecord; definition: LoopDefinition }): ReplaceChange[] {
  const a = old.definition, b = next.definition;
  const changes: ReplaceChange[] = [];
  const widened = (what: string) => changes.push({ what, keepsEnabled: false });
  if (a.graph !== b.graph) widened("graph");
  if (old.record.loopDir !== next.record.loopDir) widened("the loop directory");
  if (a.profile !== b.profile) widened("the profile name");
  if (old.record.profile.digest !== next.record.profile.digest) widened("the profile contents");
  if (JSON.stringify([a.task?.request, a.task?.grants?.sourceRepair, a.task?.grants?.validatorSubstitution]) !== JSON.stringify([b.task?.request, b.task?.grants?.sourceRepair, b.task?.grants?.validatorSubstitution])) widened("the task");
  if (JSON.stringify(Object.entries(a.task?.toolchains ?? {}).sort()) !== JSON.stringify(Object.entries(b.task?.toolchains ?? {}).sort())) widened("the task's toolchains");
  if ((a.task?.baseSource ?? "remote") !== (b.task?.baseSource ?? "remote")) widened(`the task's baseSource (${a.task?.baseSource ?? "remote"} -> ${b.task?.baseSource ?? "remote"})`);
  if (a.sink !== b.sink) widened("sink");
  if (a.version !== b.version) widened("the version guard");
  if (old.record.bundle.manifestDigest !== next.record.bundle.manifestDigest) {
    // A bundle that differs only in its version is no change of what the loop does (section 11): it keeps an enabled loop enabled.
    if (versionOnlyMove(old.record.bundle, next.record.bundle.versionlessDigest)) changes.push({ what: `the bundle's version ${old.record.bundle.version} -> ${next.record.bundle.version} (code unchanged)`, keepsEnabled: true });
    else widened("the bundle's manifest");
  }
  if (old.record.repository?.path !== next.record.repository?.path || old.record.repository?.source !== next.record.repository?.source || a.repo !== b.repo) widened("the task repository");
  // Anything else the definition holds, apart from the schedule and the limits, is a change of what the loop does.
  const rest = (d: LoopDefinition) => {
    const { every: _e, everyMs: _m, limits: _l, retick: _r, ...others } = d;
    void _e; void _m; void _l; void _r;
    return JSON.stringify(sorted(others), (_key, value: unknown) => (value !== null && typeof value === "object" && !Array.isArray(value) ? sorted(value) : value));
  };
  if (changes.length === 0 && rest(a) !== rest(b)) widened("the definition");
  if (JSON.stringify(a.retick?.on) !== JSON.stringify(b.retick?.on) || a.retick?.afterMs !== b.retick?.afterMs) changes.push({ what: `retick ${a.retick === undefined ? "none" : `${a.retick.on.join(",")} after ${a.retick.after}`} -> ${b.retick === undefined ? "none" : `${b.retick.on.join(",")} after ${b.retick.after}`}`, keepsEnabled: true });
  if (a.everyMs !== b.everyMs) changes.push({ what: `every ${a.every} -> ${b.every}`, keepsEnabled: true });
  for (const limit of ["maxStartsPerTick", "maxLiveRuns", "maxStartsPerDay", "maxLivePerGroup"] as const) {
    if (b.limits[limit] !== a.limits[limit]) changes.push({ what: `${limit} ${a.limits[limit] ?? "none"} -> ${b.limits[limit] ?? "none"}`, keepsEnabled: true });
  }
  return changes;
}

export function createHubLoops(options: HubLoopsOptions): HubLoops {
  const root = path.join(options.directory, "loops");
  const now = options.now ?? (() => new Date());
  const hubDirectories = [options.directory, ...(options.protectedDirectories ?? [])];
  /**
   * The task repository of a loop, in order (docs/design-loop.md section 6): the definition's `repo` (absolute, or relative to the
   * loop's directory); else the runner config's `repositories` entry for the profile's top-level `project` string; else the loop's
   * directory. A source that is named but invalid is refused, never passed over for the next. Refuses naming what was tried.
   */
  async function resolveRepository(definition: LoopDefinition, loopDir: string, profile: unknown): Promise<LoopRepository> {
    if (definition.repo !== undefined) {
      const candidate = path.resolve(loopDir, definition.repo);
      return { path: await checkRepository(candidate, "the loop's repo", hubDirectories), source: "definition" };
    }
    const tried: string[] = ["the loop file has no repo"];
    const project = plain(profile) && typeof profile.project === "string" && profile.project !== "" ? profile.project : undefined;
    if (project === undefined) tried.push("the profile names no top-level project, so the runner config's repositories map has no key to look up");
    else {
      let map: Record<string, string>;
      try { map = await (options.repositories?.() ?? Promise.resolve({})); }
      catch (error) { throw new Refused(`the runner config cannot be read (${clip(error instanceof Error ? error.message : String(error), 300)}); tried: ${tried.join("; ")}`); }
      const mapped = Object.prototype.hasOwnProperty.call(map, project) ? map[project] : undefined;
      if (mapped !== undefined) return { path: await checkRepository(mapped, `the runner config's repositories entry for ${project}`, hubDirectories), source: "runner-config", project };
      tried.push(`the runner config's repositories map has no entry for project ${JSON.stringify(project)}`);
    }
    try { return { path: await checkRepository(loopDir, "the loop file's directory", hubDirectories, true), source: "loop-directory" }; }
    catch (error) {
      if (error instanceof Refused) throw new Refused(`no task repository resolves; tried: ${[...tried, error.message].join("; ")}; set repo in the loop file or the project's path in the runner config's repositories`);
      throw error;
    }
  }
  /**
   * The loop's declared toolchains resolved against the operator's toolchains config, as `graphloom check` does; the message when one does
   * not resolve (an unmapped version lists the mapped ones), undefined when all do or none is declared. Resolved dirs are never stored:
   * the pin is made at the run's intake.
   */
  async function toolchainProblem(definition: LoopDefinition): Promise<string | undefined> {
    // The loop's own only: the ones its bundle declares for the profile are checked by a live tick's submit preflight
    // (`doctor --task`, in a child) and pinned at each run's intake; the hub process never runs bundle code itself.
    // A `from:<file>` one names no version until a run's base commit is known: the live tick's preflight reads it at the
    // remote's default branch, as the run's capture does, and each run reads it again at its own base at intake. A repository
    // that bumps its version therefore needs no `loop add --replace`: the declaration did not change.
    const declared = Object.fromEntries(Object.entries(definition.task?.toolchains ?? {}).filter(([, value]) => toolchainFromFile(value) === undefined));
    if (Object.keys(declared).length === 0) return undefined;
    try { await resolveTaskToolchains(declared, options.env ?? process.env); return undefined; }
    catch (error) {
      if (error instanceof ToolchainError) return `toolchains: ${error.message}`;
      throw error;
    }
  }

  /** The repository again, at a tick: the same source must still resolve to the path recorded at add. Returns the reason the tick is blocked, or undefined. */
  async function checkRecordedRepository(record: CaptureRecord, definition: LoopDefinition, profileText: string): Promise<string | undefined> {
    const recorded = record.repository;
    if (recorded === undefined) return undefined;
    let profile: unknown;
    try { profile = JSON.parse(profileText) as unknown; } catch { return "repository: the captured profile does not parse"; }
    let current: LoopRepository;
    try { current = await resolveRepository(definition, record.loopDir, profile); }
    catch (error) { if (error instanceof Refused) return clip(`repository: ${error.message}`); throw error; }
    if (current.path !== recorded.path || current.source !== recorded.source) {
      return clip(`repository changed since add: now ${current.path} (${current.source}), was ${recorded.path} (${recorded.source}); loop add --replace to accept`);
    }
    return undefined;
  }
  const locks = new Map<string, Promise<unknown>>();
  /** Reads and writes of one loop run one at a time; the hub is the only writer of its loops directory. */
  const withLock = <T>(name: string, run: () => Promise<T>): Promise<T> => {
    const next = (locks.get(name) ?? Promise.resolve()).then(run, run);
    const tail = next.catch(() => undefined);
    locks.set(name, tail);
    void tail.then(() => { if (locks.get(name) === tail) locks.delete(name); });
    return next;
  };

  let globalChain: Promise<unknown> = Promise.resolve();
  /** One short step at a time across all loops (the loop count and the directory that raises it). Never taken while waiting for a name lock. */
  const withGlobal = <T>(run: () => Promise<T>): Promise<T> => {
    const next = globalChain.then(run, run);
    globalChain = next.catch(() => undefined);
    return next;
  };

  /** The ledger sidecar: which graph this loop name's state.json belongs to. Undefined when there is none yet. */
  async function readLedger(directory: string, name: string): Promise<{ graph: string } | undefined> {
    let bytes: Buffer;
    try { bytes = await readBounded(path.join(directory, "ledger.json"), MAX_LEDGER_BYTES, "ledger.json", false); }
    catch (error) {
      if (errno(error) === "ENOENT" || errno(error) === "ENOTDIR") return undefined;
      return bad(`loop ${name}: ${(error as Error).message}; remove ledger.json by hand only if you are sure no other graph used this name`, 409);
    }
    try {
      const value = parseJson(bytes.toString("utf8"), "ledger.json");
      if (!plain(value)) throw new Error("ledger.json must be an object");
      exact(value, ["schema", "graph", "createdAt"], "ledger.json");
      if (value.schema !== LOOP_LEDGER_SCHEMA) throw new Error(`ledger.json has schema ${JSON.stringify(value.schema)}, expected ${LOOP_LEDGER_SCHEMA}`);
      str(value, "createdAt", 64);
      return { graph: str(value, "graph", 64) };
    } catch (error) {
      return bad(`loop ${name}: ledger.json is unreadable (${(error as Error).message}); fix or remove it by hand only if you are sure no other graph used this name`, 409);
    }
  }

  /** The loops directory, a plain directory this user owns with mode 0700 (created when `create`). */
  async function ensureRoot(create: boolean): Promise<boolean> {
    if (create) await mkdir(root, { recursive: true, mode: 0o700 });
    const stat = await lstat(root).catch((error: unknown) => { if (errno(error) === "ENOENT") return undefined; throw error; });
    if (stat === undefined) return false;
    if (!stat.isDirectory() || stat.isSymbolicLink()) bad(`${root} is not a plain directory`, 500);
    return true;
  }

  /** `<root>/<name>` when the name is a plain directory name; a symlink or non-directory there is refused. */
  function checkedName(name: unknown): string {
    if (!validLoopName(name)) return bad(`invalid loop name ${JSON.stringify(typeof name === "string" ? name.slice(0, 80) : name)}: 1 to 64 characters from [A-Za-z0-9._-], starting alphanumeric`);
    const directory = path.join(root, name);
    if (path.dirname(directory) !== root || path.basename(directory) !== name) bad(`invalid loop name ${JSON.stringify(name)}`);
    return directory;
  }
  async function entryKind(directory: string, name: string): Promise<"absent" | "directory"> {
    const stat = await lstat(directory).catch((error: unknown) => { if (errno(error) === "ENOENT") return undefined; throw error; });
    if (stat === undefined) return "absent";
    if (stat.isSymbolicLink() || !stat.isDirectory()) bad(`loop ${name}: ${directory} is not a plain directory (a symbolic link or a file); remove it by hand`, 409);
    return "directory";
  }

  async function load(name: string): Promise<Loaded> {
    const directory = checkedName(name);
    if (!await ensureRoot(false) || await entryKind(directory, name) === "absent") return { kind: "absent" };
    const read = async (file: CaptureFile, max: number): Promise<string | undefined> => {
      try { return (await readBounded(path.join(directory, file), max, file, false)).toString("utf8"); }
      catch (error) {
        if (errno(error) === "ENOENT") return undefined;
        if (error instanceof HubHttpError) throw new Error(error.message);
        throw error;
      }
    };
    let recordText: string | undefined, profileBytes: string | undefined, controlText: string | undefined;
    try {
      recordText = await read("definition.json", MAX_RECORD_BYTES);
      profileBytes = await read("profile.json", MAX_LOOP_PROFILE_BYTES);
      controlText = await read("loop.json", MAX_CONTROL_BYTES);
    } catch (error) { return { kind: "incomplete", reason: (error as Error).message }; }
    if (recordText === undefined && profileBytes === undefined && controlText === undefined) return { kind: "absent" };
    let previous: { record: CaptureRecord; definition: LoopDefinition; control?: LoopControl } | undefined;
    try {
      if (recordText !== undefined) {
        const record = parseRecord(recordText);
        const definition = parseLoopDefinition(record.definition);
        let control: LoopControl | undefined;
        try { control = controlText === undefined ? undefined : parseControl(controlText); } catch { control = undefined; }
        previous = { record, definition, ...(control !== undefined ? { control } : {}) };
      }
    } catch { previous = undefined; }
    const missing = FILES.filter((file) => (file === "definition.json" ? recordText : file === "profile.json" ? profileBytes : controlText) === undefined);
    if (missing.length > 0) return { kind: "incomplete", reason: `${missing.join(", ")} missing: a previous add did not finish`, ...(previous !== undefined ? { previous } : {}) };
    try {
      const record = parseRecord(recordText!);
      const definition = parseLoopDefinition(record.definition);
      if (definition.name !== name) throw new Error(`definition.json names loop ${JSON.stringify(definition.name)}`);
      if (sha256(profileBytes!) !== record.profile.digest) throw new Error("profile.json does not match the digest definition.json recorded: a previous add did not finish");
      return { kind: "complete", record, definition, control: parseControl(controlText!) };
    } catch (error) {
      return { kind: "incomplete", reason: error instanceof LoopDefinitionError || error instanceof Error ? error.message : String(error), ...(previous !== undefined ? { previous } : {}) };
    }
  }

  /** The directory of the loop store (`state.json`): a loop in rehearsal mode keeps its own under `rehearsal/`, apart from the real one. */
  const storeDirectory = (name: string, rehearsal: boolean): string => (rehearsal ? path.join(root, name, "rehearsal") : path.join(root, name));
  /** Loops whose disabling the kill switch deferred to the end of their tick in flight. */
  const pendingDisable = new Set<string>();

  // ---- stop the line (docs/design-loop.md section 8.1) ----
  /** A hub key lookup as the outcome scan reads it. */
  const keyView = (found: HubKeyLookup): KeyView => ({
    ...(found.state !== undefined ? { state: found.state } : {}), archived: found.archived, id: found.id,
    ...(found.outcome !== undefined ? { outcome: found.outcome } : {}), ...(found.memoryKilled === true ? { memoryKilled: true } : {}),
    ...(found.canceledWhileBlocked === true ? { canceledWhileBlocked: true } : {}),
  });
  /** What the loop's runs became since it last looked, by the hub's answer for each key; the first bad one is the hold it triggers. */
  const scan = (state: LoopState, rehearsal: boolean, hold: LoopHoldMode | undefined) => scanOutcomes(state, (key) => {
    const found = options.hub?.lookupKey(key, rehearsal);
    return found === undefined ? undefined : keyView(found);
  }, { hold: hold ?? "loop" });
  /** The subjects of a loop whose run is blocked now, read from the hub (never recorded); shown whether the loop holds by loop or by subject. */
  const blockedOf2 = (state: LoopState, rehearsal: boolean): LoopBlockedSubject[] => options.hub === undefined ? [] : blockedSubjects(state, (key) => {
    const found = options.hub?.lookupKey(key, rehearsal);
    return found === undefined ? undefined : keyView(found);
  });
  /** The hold in force for a loop's state: the recorded one, else the first bad outcome no tick has recorded yet. */
  const heldOf = (state: LoopState, rehearsal: boolean, hold: LoopHoldMode | undefined): LoopHeld | undefined => {
    if (state.hold !== undefined) return { ...state.hold, recorded: true };
    if (options.hub === undefined) return undefined;
    const found = scan(state, rehearsal, hold).first;
    return found === undefined ? undefined : { ...found, recorded: false };
  };
  /** The hold of a loop in `mode`, read without the store's lock; undefined when there is none or the state cannot be read. */
  const heldNow = async (name: string, mode: LoopMode, hold: LoopHoldMode | undefined): Promise<LoopHeld | undefined> => {
    try { return heldOf(await LoopStore.peek(storeDirectory(name, mode === "rehearsal")), mode === "rehearsal", hold); } catch { return undefined; }
  };
  /** The blocked subjects of a loop in `mode`, read without the store's lock; empty when there are none or the state cannot be read. */
  const blockedNow = async (name: string, mode: LoopMode): Promise<LoopBlockedSubject[]> => {
    try { return blockedOf2(await LoopStore.peek(storeDirectory(name, mode === "rehearsal")), mode === "rehearsal"); } catch { return []; }
  };

  /** An enabled loop whose latest tick was blocked: the reason, shown by `loop list`, `loop status` and `hub status` until a tick is not blocked. */
  const blockedOf = (loaded: Extract<Loaded, { kind: "complete" }>): { blocked?: { reason: string; at: string } } => {
    const t = loaded.control.lastTick;
    return loaded.control.enabled && t !== undefined && t.result === "blocked" ? { blocked: { reason: t.reason ?? "blocked", at: t.at } } : {};
  };

  const summary = (name: string, loaded: Loaded): LoopSummary => {
    if (loaded.kind === "complete") {
      return { name, complete: true, graph: loaded.definition.graph, profile: loaded.definition.profile, every: loaded.definition.every, enabled: loaded.control.enabled, mode: loaded.control.mode, definitionDigest: loaded.record.definitionDigest, ...blockedOf(loaded) };
    }
    return { name, complete: false, reason: loaded.kind === "incomplete" ? loaded.reason : "absent" };
  };

  async function statusOf(name: string, loaded: Extract<Loaded, { kind: "complete" }>): Promise<LoopStatus> {
    const { record, definition, control } = loaded;
    const captured = record.bundle;
    let bundle: LoopStatus["bundle"];
    try {
      const current = await loadBundle(record.loopDir, definition.graph);
      const found = { manifestDigest: sha256(current.manifestRaw), version: current.version };
      if (found.manifestDigest === captured.manifestDigest) {
        // A capture a tick accepted must still have the files it accepted (the tick checks the same).
        const stale = captured.previous !== undefined && captured.versionlessDigest !== undefined
          && await realpath(current.bundle).then((dir) => versionlessOf(dir, found.manifestDigest), () => undefined) !== captured.versionlessDigest;
        bundle = stale ? { state: "changed", captured, current: found, reason: "the bundle's files changed since its version-only change was accepted" } : { state: "unchanged", captured, current: found };
      }
      else {
        const versionless = captured.versionlessDigest === undefined ? undefined : await realpath(current.bundle).then((dir) => versionlessOf(dir, found.manifestDigest), () => undefined);
        const release = versionOnlyMove(captured, versionless) ? undefined : await realpath(current.bundle).then((dir) => releaseOf({ path: dir, manifestDigest: found.manifestDigest, version: found.version }, definition.graph), () => undefined);
        bundle = { state: versionOnlyMove(captured, versionless) ? "version-only" : release !== undefined ? "release" : "changed", captured, current: found, ...(release !== undefined ? { reason: `installed with release ${release}; the next tick accepts it` } : {}) };
      }
    } catch (error) {
      bundle = { state: "missing", captured, reason: (error instanceof Error ? error.message : String(error)).slice(0, 1024) };
    }
    let startsToday: number | null = null;
    let generations: Record<string, number> = {};
    let stateError: string | undefined;
    let held: LoopHeld | undefined;
    let blockedSubjectsNow: LoopBlockedSubject[] = [];
    let lastRelease: LoopRelease | undefined;
    try {
      const state = await LoopStore.peek(storeDirectory(name, control.mode === "rehearsal"));
      const today = now().toISOString().slice(0, 10);
      startsToday = Object.values(state.submissions).filter((r) => r.abandonedAt === undefined && r.intentAt.startsWith(today)).length;
      generations = { ...state.generations };
      held = heldOf(state, control.mode === "rehearsal", definition.hold);
      blockedSubjectsNow = blockedOf2(state, control.mode === "rehearsal");
      lastRelease = state.lastRelease;
    } catch (error) { stateError = (error instanceof Error ? error.message : String(error)).slice(0, 1024); }
    let liveRuns: number | null = null;
    try { liveRuns = options.hub?.countLive(`loop:${name}:`, control.mode === "rehearsal", { excludeBlocked: definition.hold === "subject" }) ?? null; } catch { liveRuns = null; }
    let pluginDefects: string[] = [];
    try { pluginDefects = options.hub?.pluginDefects?.(`loop:${name}:`, control.mode === "rehearsal") ?? []; } catch { pluginDefects = []; }
    const dailyCapNow = await dailyCapSkips(path.join(root, name), definition, control.mode === "rehearsal", startsToday);
    const due = nextDue(definition, control, now(), () => 0);
    const schedule: LoopSchedule = {
      ...(due.at !== undefined ? { nextTickAt: due.at } : {}),
      ...(control.lastTickStartedAt !== undefined ? { lastTickStartedAt: control.lastTickStartedAt } : {}),
      ...(control.deferredUntil !== undefined ? { deferredUntil: control.deferredUntil } : {}),
      ...(control.lastTick !== undefined ? { lastTick: control.lastTick } : {}),
      disablePending: pendingDisable.has(name),
    };
    return {
      ...(summary(name, loaded) as LoopSummaryComplete), ...(held !== undefined ? { held } : {}), ...(blockedSubjectsNow.length > 0 ? { blockedSubjects: blockedSubjectsNow } : {}), ...(dailyCapNow !== undefined ? { dailyCap: dailyCapNow } : {}), ...(lastRelease !== undefined ? { lastRelease } : {}), definition, source: record.source, loopDir: record.loopDir, pluginLink: record.pluginLink,
      profileDigest: record.profile.digest, profileSource: record.profile.source, capturedAt: record.capturedAt, ...(record.repository !== undefined ? { repository: record.repository } : {}), bundle, startsToday, generations,
      ...(stateError !== undefined ? { stateError } : {}), liveRuns, ...(pluginDefects.length > 0 ? { pluginDefects } : {}), latest: await latestDecisions(path.join(root, name), control.mode === "rehearsal"), schedule,
    };
  }

  /** The newest decision per subject from the log's tail (the newest 50 entries, at most 1 MiB read); a log that cannot be read shows none. */
  async function latestDecisions(directory: string, rehearsal: boolean): Promise<Record<string, LatestDecision>> {
    const latest: Record<string, LatestDecision> = Object.create(null);
    let entries: unknown[];
    try { entries = await readDecisionLog(directory, 50, 1024 * 1024); } catch { return latest; }
    let subjects = 0;
    for (const entry of entries) {
      if (!plain(entry) || typeof entry.tickId !== "string" || typeof entry.at !== "string" || !Array.isArray(entry.decisions)) continue;
      if ((entry.rehearsal === true) !== rehearsal) continue;
      for (const d of entry.decisions as unknown[]) {
        if (!plain(d) || typeof d.subject !== "string" || (d.action !== "start" && d.action !== "skip") || typeof d.key !== "string" || typeof d.generation !== "number") continue;
        if (d.subject in latest) continue;
        if (subjects >= 100) return latest;
        subjects++;
        latest[d.subject] = { tickId: entry.tickId, at: entry.at, action: d.action, key: d.key, generation: d.generation, ...(typeof d.reason === "string" ? { reason: d.reason } : {}) };
      }
    }
    return latest;
  }

  /**
   * A loop that declares `maxStartsPerDay` and whose latest live tick of today skipped candidates for it: how many (the log's kept
   * decisions), so a quiet skip is never hidden for hours. Undefined for a loop with no daily cap, no such tick today, or an unreadable log.
   */
  async function dailyCapSkips(directory: string, definition: LoopDefinition, rehearsal: boolean, startsToday: number | null): Promise<LoopDailyCap | undefined> {
    const cap = definition.limits.maxStartsPerDay;
    if (cap === undefined) return undefined;
    let entries: unknown[];
    try { entries = await readDecisionLog(directory, 20, 1024 * 1024); } catch { return undefined; }
    const today = now().toISOString().slice(0, 10);
    for (const entry of entries) {
      if (!plain(entry) || entry.dryRun === true || (entry.rehearsal === true) !== rehearsal || typeof entry.tickId !== "string" || typeof entry.at !== "string" || !Array.isArray(entry.decisions) || (plain(entry.result) && entry.result.kind === "interrupted")) continue;
      // The newest live tick decides: a later tick that skipped none (a new day, a raised cap) clears it.
      if (!entry.at.startsWith(today)) return undefined;
      const skipped = typeof entry.cappedSkipped === "number" ? entry.cappedSkipped : 0;
      return skipped > 0 ? { cap, startsToday: startsToday ?? 0, skipped, tickId: entry.tickId, at: entry.at } : undefined;
    }
    return undefined;
  }

  async function strayTemporaries(directory: string): Promise<void> {
    for (const entry of await readdir(directory).catch(() => [] as string[])) {
      if (entry.endsWith(".tmp") && WRITTEN.some((file) => entry.startsWith(`${file}.`))) await unlink(path.join(directory, entry)).catch(() => undefined);
    }
  }

  // ---- ticks (docs/design-loop.md section 6.1): dry-run only in this slice ----
  const evaluator = options.evaluate ?? notWired;
  const wired = options.evaluate !== undefined;
  const random = options.random ?? (() => randomBytes(4).toString("hex"));
  const jitter = options.jitter ?? Math.random;
  /** Loops with a tick in flight, by name: one at a time. */
  const inflight = new Map<string, { tickId: string; startedAt: string }>();
  type TickRecord = { loop: string; value: TickStatusReply };
  /** The newest finished ticks (50 per loop, 200 in all) and the running ones, by `<loop>/<tickId>`; a restart forgets them, the tick files stay. */
  const ticks = new Map<string, TickRecord>();
  const remember = (name: string, value: TickStatusReply) => {
    const id = `${name}/${value.tickId}`;
    ticks.delete(id);
    ticks.set(id, { loop: name, value });
    const own = [...ticks.entries()].filter(([, r]) => r.loop === name && r.value.status !== "running");
    for (const [key] of own.slice(0, Math.max(0, own.length - KEPT_TICK_FILES))) ticks.delete(key);
    const finished = [...ticks.entries()].filter(([, r]) => r.value.status !== "running");
    for (const [key] of finished.slice(0, Math.max(0, finished.length - MAX_TICK_RECORDS))) ticks.delete(key);
  };
  const instant = (date: Date): string => date.toISOString().replace(/\.\d{3}Z$/, "Z");

  /** A decision as logged: bounded strings, no task arguments. */
  const logged = (d: Decision): LoggedDecision => ({ subject: clip(d.subject, MAX_SUBJECT_CHARS), action: d.action, key: clip(d.key, 600), generation: d.generation, ...(d.action === "skip" ? { reason: clip(d.reason) } : {}) });

  /** The plugin link resolved to a directory, with the manifest read from that directory (bounded, not through a link). */
  type PinnedBundle = { path: string; manifestDigest: string; version: string };
  /**
   * Whether a bundle was installed by a GraphLoom release (docs/design-loop.md section 11.1): its resolved directory is
   * `<install home>/versions/<v>/examples/plugins/<graph>` and that release's own `release.json` lists the graph with the very
   * manifest digest found. A bundle changed on disk by anything else (an edit in place, a link to another tree) is not vouched for.
   */
  async function releaseOf(bundle: PinnedBundle, graph: string): Promise<string | undefined> {
    const home = path.resolve(options.installHome ?? graphloomHome());
    const real = await realpath(home).catch(() => undefined);
    if (real === undefined) return undefined;
    const rel = path.relative(path.join(real, "versions"), bundle.path).split(path.sep);
    if (rel.length !== 4 || rel[1] !== "examples" || rel[2] !== "plugins" || rel[3] !== graph || rel[0] === "" || rel[0] === ".." || rel[0] === ".") return undefined;
    try {
      const raw = (await readRegularFile(path.join(real, "versions", rel[0]!, "release.json"), 4 * 1024 * 1024, { follow: false, what: "release.json" })).toString("utf8");
      const listed = (JSON.parse(raw) as { version?: unknown; plugins?: unknown }).plugins;
      if (!Array.isArray(listed)) return undefined;
      const hit = listed.find((x) => plain(x) && x.graphId === graph && x.manifestSha256 === bundle.manifestDigest);
      return hit !== undefined ? rel[0] : undefined;
    } catch { return undefined; }
  }

  async function pinBundle(link: string, graph: string): Promise<PinnedBundle> {
    const resolved = await realpath(link).catch(() => { throw new Error(`no graph bundle ${graph}: ${link} does not resolve`); });
    let manifest: string;
    try { manifest = (await readRegularFile(path.join(resolved, "graphloom.manifest.json"), 1024 * 1024, { follow: false, what: "manifest" })).toString("utf8"); }
    catch (error) { throw new Error(error instanceof UnreadableFileError ? error.message : `no graph bundle ${graph}: ${path.join(resolved, "graphloom.manifest.json")} was not found`); }
    let parsed: unknown;
    try { parsed = JSON.parse(manifest); } catch { throw new Error("the bundle's manifest is not valid JSON"); }
    if (!plain(parsed) || parsed.graphId !== graph || typeof parsed.version !== "string") throw new Error(`the bundle's manifest does not name graph ${graph} with a version`);
    return { path: resolved, manifestDigest: sha256(manifest), version: parsed.version };
  }

  /** Claims the loop's one tick slot, checks the loop can tick, and returns the tick's id and its run. */
  async function begin(name: string, tickOptions: { dryRun: boolean; now?: string; scheduled?: boolean }): Promise<{ tickId: string; startedAt: string; run: () => Promise<TickReport> }> {
    checkedName(name);
    const live = tickOptions.dryRun !== true;
    if (inflight.has(name)) bad(`loop ${name} already has a tick in flight (${inflight.get(name)!.tickId})`, 409);
    const startedAt = tickOptions.now ?? instant(now());
    const tickId = `t-${startedAt.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")}-${random()}`;
    // Held from before the first lookup through the last `started`: nothing else (unpark, rm, enable, disable) touches the loop meanwhile.
    inflight.set(name, { tickId, startedAt });
    let loaded: Loaded;
    try {
      loaded = await withLock(name, () => load(name));
      if (loaded.kind === "absent") bad(`unknown loop ${name}`, 404);
      if (loaded.kind === "incomplete") bad(`loop ${name} is incomplete (${loaded.reason}); add it again with --replace to repair it`, 409);
      if (!wired) bad(EVALUATOR_UNWIRED, 503);
      if (options.hub === undefined) bad("this host has no hub to look run keys up in", 503);
      if (live) {
        const control = (loaded as Extract<Loaded, { kind: "complete" }>).control;
        if (!control.enabled) bad(`loop ${name} is disabled: a live tick needs graphloom loop enable ${name} (graphloom loop tick --dry-run ${name} works on a disabled loop)`, 409);
        if (control.mode !== "live" && control.mode !== "rehearsal") bad(`loop ${name} is enabled in ${control.mode} mode, which only records decisions: a live tick needs graphloom loop enable ${name} without --dry-run`, 409);
        if (options.submit === undefined || options.captureInput === undefined || options.preflight === undefined) bad("this host cannot submit runs, so it cannot run a live tick", 503);
      }
      const control = (loaded as Extract<Loaded, { kind: "complete" }>).control;
      // A scheduled tick runs the mode the loop is in now; a loop changed since the scheduler looked at it waits for the next pass.
      if (tickOptions.scheduled === true && (!control.enabled || (control.mode === "dry-run") !== !live)) bad(`loop ${name} was changed (disabled or switched mode) since the scheduler looked at it`, 409);
    } catch (error) { await release(name); throw error; }
    const complete = loaded as Extract<Loaded, { kind: "complete" }>;
    const rehearsal = complete.control.mode === "rehearsal";
    // Scheduled and live ticks count for the schedule (a manual dry run does not move it): the start is recorded first, so a hub that
    // stops mid-tick does not start the tick again at once.
    const counts = tickOptions.scheduled === true || live;
    return {
      tickId, startedAt,
      run: async () => {
        let record: ((control: LoopControl) => LoopControl) | undefined;
        let notice: LoopTickNotice | undefined;
        try {
          if (counts) await updateControl(name, (c) => ({ ...c, lastTickStartedAt: startedAt, nextTickAt: nextTickAfter(complete.definition, startedAt, jitter) }));
          const report = await runTick(name, complete, tickId, startedAt, live, rehearsal);
          if (report.result.kind === "interrupted") {
            // Cut off by the hub's stop: the loop's last result and deferral stay, and the next tick moves up. Not after a tick that
            // did start something: the next one would then start up to maxStartsPerTick more within the same interval.
            if (counts && (report.submissions ?? []).length === 0) record = (c) => ({ ...c, nextTickAt: interruptedNextTick(complete.definition, startedAt, c.nextTickAt) });
          } else if (counts) record = (c) => finished(c, { tickId, at: startedAt, dryRun: !live, result: report.result.kind, ...(report.result.reason !== undefined ? { reason: clip(report.result.reason, 1024) } : {}) }, report.result.until);
          notice = { name, tickId, live, rehearsal, source: complete.record.source, report };
          return report;
        } catch (error) {
          if (counts) record = (c) => finished(c, { tickId, at: startedAt, dryRun: !live, result: "failed", reason: clip(error instanceof Error ? error.message : String(error), 1024) }, undefined);
          notice = { name, tickId, live, rehearsal, source: complete.record.source, error: clip(error instanceof Error ? error.message : String(error), 1024) };
          throw error;
        } finally {
          await release(name, record);
          if (notice !== undefined) await Promise.resolve().then(() => options.onTick?.(notice!)).catch(() => undefined);
        }
      },
    };
  }

  /** `control` with the tick recorded: its last result, and a deferral when the tick was deferred (a later tick that was not clears it). */
  function finished(control: LoopControl, last: LastTick, until: string | undefined): LoopControl {
    const { deferredUntil: _old, ...rest } = control;
    const { reason, ...bare } = last;
    return { ...rest, lastTick: { ...bare, ...(reason !== undefined ? { reason: sanitizeReason(reason) } : {}) }, ...(until !== undefined ? { deferredUntil: until } : {}) };
  }

  async function writeControl(name: string, control: LoopControl): Promise<void> {
    await atomicWrite(path.join(root, name, "loop.json"), `${JSON.stringify(control, null, 2)}\n`);
  }

  /** The control file changed by `change`, under the loop's lock, whether or not a tick is in flight (the tick's own bookkeeping; `setControl` is the operator's). */
  async function updateControl(name: string, change: (control: LoopControl) => LoopControl): Promise<void> {
    await withLock(name, async () => {
      const loaded = await load(name);
      if (loaded.kind !== "complete") return;
      const next = change(loaded.control);
      if (JSON.stringify(next) !== JSON.stringify(loaded.control)) await writeControl(name, next);
    });
  }

  /**
   * Ends a tick's hold on the loop: its result is recorded and a kill switch that arrived meanwhile is applied, and only then is the
   * slot freed, all under the loop's lock, so `disableAll` sees either the slot (and marks the loop pending) or the finished write.
   * A write that fails leaves the pending mark for the next release.
   */
  async function release(name: string, record?: (control: LoopControl) => LoopControl): Promise<void> {
    try {
      await withLock(name, async () => {
        try {
          const loaded = await load(name);
          if (loaded.kind === "complete") {
            let next = record !== undefined ? record(loaded.control) : loaded.control;
            if (pendingDisable.has(name)) next = { ...next, enabled: false };
            if (JSON.stringify(next) !== JSON.stringify(loaded.control)) await writeControl(name, next);
          }
        } finally {
          // A failed write must not leave the mark behind: the scheduler skips a pending loop, which would then read enabled yet never tick.
          pendingDisable.delete(name);
          inflight.delete(name);
        }
      });
    } catch { pendingDisable.delete(name); inflight.delete(name); }
  }

  /** The request and the task.yaml text for one start, checked and not written: a candidate with a control character (or an oversized request) is `unsafe`. */
  function planTask(definition: LoopDefinition, record: CaptureRecord, decision: Extract<Decision, { action: "start" }>): { ok: true; text: string } | { ok: false; reason: string } {
    const task = definition.task!;
    try {
      const request = expandTaskRequest(task.request, { key: decision.subject, args: decision.taskArgs });
      return { ok: true, text: composeLoopTask({ graph: definition.graph, request, config: "profile.json", ...(record.repository !== undefined ? { repo: TASK_REPOSITORY_LINK } : {}), ...(task.grants !== undefined ? { grants: task.grants } : {}), ...(task.toolchains !== undefined ? { toolchains: task.toolchains } : {}), ...(task.baseSource !== undefined ? { baseSource: task.baseSource } : {}) }) };
    } catch (error) {
      if (error instanceof TaskRequestError || error instanceof Refused) return { ok: false, reason: clip(`unsafe candidate: ${error.message}`) };
      throw error;
    }
  }

  /**
   * `loops/<name>/tasks/<sha256(key)[:16]>/`: task.yaml, a copy of the profile and `plugins/<graph>` linked to the pinned bundle,
   * so intake reads the task like any other (a graph with no repository takes the directory as its input). Written again to
   * the same bytes when a retry builds it twice.
   */
  async function writeTask(name: string, definition: LoopDefinition, bundle: PinnedBundle, key: string, text: string, rehearsal: boolean, repository?: LoopRepository): Promise<string> {
    const directory = path.join(root, name);
    const tasks = path.join(storeDirectory(name, rehearsal), "tasks");
    await mkdir(tasks, { recursive: true, mode: 0o700 });
    const stat = await lstat(tasks);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`${tasks} is not a plain directory`);
    const dir = path.join(tasks, sha256(key).slice(0, 16));
    if (await lstat(dir).then(() => false, () => true) && (await readdir(tasks)).length >= MAX_TASK_DIRECTORIES) throw new Error(`the loop keeps ${MAX_TASK_DIRECTORIES} task directories, the most; remove old ones under ${tasks}`);
    await mkdir(path.join(dir, "plugins"), { recursive: true, mode: 0o700 });
    const link = path.join(dir, "plugins", definition.graph);
    const current = await readlink(link).catch(() => undefined);
    if (current !== bundle.path) {
      if (current !== undefined) await unlink(link);
      await symlink(bundle.path, link, "dir");
    }
    if (repository !== undefined) {
      // `repo: repo` in the task names this link; intake takes `repo:` relative to the task, as `task new` does.
      const repoLink = path.join(dir, TASK_REPOSITORY_LINK);
      const target = await readlink(repoLink).catch(() => undefined);
      if (target !== repository.path) {
        if (target !== undefined) await unlink(repoLink);
        await symlink(repository.path, repoLink, "dir");
      }
    }
    await copyFile(path.join(directory, "profile.json"), path.join(dir, "profile.json"));
    const file = path.join(dir, "task.yaml");
    await atomicWrite(file, text);
    return file;
  }

  /**
   * What recovery found for each unfinished intent of `name`, with the store already open: a key the hub holds is recorded as
   * started, a key it does not hold is abandoned (its submit never landed). Never submits.
   */
  async function recoverStore(name: string, store: LoopStore, at: string, rehearsal: boolean): Promise<RecoveryEntry[]> {
    const hub = options.hub!;
    const entries: RecoveryEntry[] = [];
    for (const intent of store.recover()) {
      const found = hub.lookupKey(intent.key, rehearsal);
      if (found !== undefined) {
        await store.started(intent.key, found.runId);
        entries.push({ loop: name, key: intent.key, action: "started", runId: found.runId, submissionId: found.id });
      } else {
        await store.abandon(intent.key, at);
        entries.push({ loop: name, key: intent.key, action: "abandoned" });
      }
    }
    return entries;
  }
  async function logRecovery(name: string, at: string, entries: RecoveryEntry[], rehearsal: boolean): Promise<void> {
    const tickId = `t-${at.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")}-${random()}`;
    await appendDecisionLog(path.join(root, name), {
      tickId, at, dryRun: false, ...(rehearsal ? { rehearsal: true } : {}), result: { kind: "recovered" }, candidates: 0, started: 0, skipped: 0, decisions: [], droppedDecisions: 0,
      recovery: entries.slice(0, 200).map((e) => ({ key: clip(e.key, 600), action: e.action, ...(e.runId !== undefined ? { runId: e.runId } : {}) })),
    });
  }

  const closing = (): boolean => options.closing?.aborted === true;
  /** `work`, or a HubClosingError as soon as the hub starts to close. Only for work that submits nothing: it is left to end by itself. */
  async function unlessClosing<T>(work: Promise<T>): Promise<T> {
    const signal = options.closing;
    if (signal === undefined) return work;
    let abort = () => {};
    const cut = new Promise<never>((_resolve, reject) => { abort = () => reject(new HubClosingError()); });
    if (signal.aborted) abort(); else signal.addEventListener("abort", abort, { once: true });
    try { return await Promise.race([work, cut]); } finally { signal.removeEventListener("abort", abort); }
  }

  /** Starts turned into skips with `reason`: the tick did not get as far as starting them. */
  const skipStarts = (decisions: Decision[], reason: string): Decision[] => decisions.map((d): Decision => d.action === "start" ? { action: "skip", subject: d.subject, key: d.key, generation: d.generation, reason } : d);

  /**
   * The live half of a tick (docs/design-loop.md section 7), for decisions that are already made: validate every candidate's
   * task text, preflight the first start once, then for each start intent (fsynced) -> task files -> captured input -> the hub's
   * submit with the loop's key -> started. A failure after an intent leaves it for recovery and ends the tick; nothing is
   * submitted after a failed preflight or a blocked tick.
   */
  async function liveStarts(args: { name: string; loaded: Extract<Loaded, { kind: "complete" }>; bundle: PinnedBundle; store: LoopStore; decisions: Decision[]; at: string; rehearsal: boolean }): Promise<{ decisions: Decision[]; result: TickResultView; submissions: LiveSubmission[] }> {
    const { name, loaded, bundle, store, at, rehearsal } = args;
    const { definition, record } = loaded;
    const blocked = (reason: string, decisions: Decision[], why: string): { decisions: Decision[]; result: TickResultView; submissions: LiveSubmission[] } => ({ decisions: skipStarts(decisions, why), result: { kind: "blocked", reason: clip(reason) }, submissions: [] });
    let decisions = args.decisions;
    if (decisions.every((d) => d.action === "skip")) return { decisions, result: { kind: "decided" }, submissions: [] };
    if (definition.task === undefined) return blocked("the loop's definition has no task template (task.request), so a live tick cannot build a submission", decisions, "not started: the loop has no task template");
    // Checked before anything is written: a candidate whose text cannot be a safe task is skipped, never half-started.
    const texts = new Map<string, string>();
    decisions = decisions.map((d): Decision => {
      if (d.action !== "start") return d;
      const plan = planTask(definition, record, d);
      if (!plan.ok) return { action: "skip", subject: d.subject, key: d.key, generation: d.generation, reason: plan.reason };
      texts.set(d.key, plan.text);
      return d;
    });
    const starts = decisions.filter((d): d is Extract<Decision, { action: "start" }> => d.action === "start");
    if (starts.length === 0) return { decisions, result: { kind: "decided" }, submissions: [] };

    const interrupted = (): { decisions: Decision[]; result: TickResultView; submissions: LiveSubmission[] } => ({ decisions: skipStarts(decisions, "not started: the hub stopped"), result: { kind: "interrupted", reason: "the hub stopped before anything was started" }, submissions: [] });
    if (closing()) return interrupted();
    // Preflight, once, against the first start's task, before any intent.
    let firstFile: string;
    try { firstFile = await writeTask(name, definition, bundle, starts[0]!.key, texts.get(starts[0]!.key)!, rehearsal, record.repository); }
    catch (error) { return blocked(`could not write the task: ${error instanceof Error ? error.message : String(error)}`, decisions, "not started: the task could not be written"); }
    let verdict: Awaited<ReturnType<NonNullable<HubLoopsOptions["preflight"]>>>;
    try { verdict = await unlessClosing(options.preflight!(firstFile, rehearsal ? LOOP_REHEARSAL : undefined)); }
    catch (error) { return error instanceof HubClosingError ? interrupted() : blocked(`preflight: ${error instanceof Error ? error.message : String(error)}`, decisions, "not started: preflight could not run"); }
    if (!verdict.ok) return blocked(`preflight: ${verdict.failures.join("; ")}`, decisions, "not started: preflight failed");

    const created: LiveSubmission[] = [];
    const out: Decision[] = [];
    let failure: string | undefined;
    /** The hub began to close: no further start is begun, and one between its intent and its submit is left to recovery, as after a crash. */
    let cut = false;
    const step = async (point: LiveStep, key: string) => { await options.afterStep?.(point, key); };
    for (const d of decisions) {
      if (d.action !== "start") { out.push(d); continue; }
      if (failure !== undefined) { out.push({ action: "skip", subject: d.subject, key: d.key, generation: d.generation, reason: "not attempted: an earlier start failed" }); continue; }
      cut ||= closing();
      if (cut) { out.push({ action: "skip", subject: d.subject, key: d.key, generation: d.generation, reason: "not started: the hub stopped" }); continue; }
      // The subject lock again, just before the intent: a submission that took the subject since the decision (a hand submit,
      // another loop) wins, and this candidate is skipped, not failed.
      const holder = options.hub?.lookupSubject?.(d.subject, rehearsal);
      if (holder !== undefined) { out.push({ action: "skip", subject: d.subject, key: d.key, generation: d.generation, reason: `held by ${holder.id} (${holder.state})` }); continue; }
      let submitted: { id: string; runId: string } | undefined;
      try {
        await store.intent(d.subject, d.key, at, d.group);
        await step("intent", d.key);
        const file = await writeTask(name, definition, bundle, d.key, texts.get(d.key)!, rehearsal, record.repository);
        await step("task", d.key);
        const captured = await unlessClosing(options.captureInput!(file, rehearsal ? LOOP_REHEARSAL : undefined));
        // What the hub captured must be the repository recorded at add, never another one a link or a task edit would reach.
        if (record.repository !== undefined && captured.repoPath !== record.repository.path) throw new Error(`the captured repository ${captured.repoPath} is not the loop's ${record.repository.path}`);
        // The run is pinned to the bundle the tick checked (the task's link names it, resolved), and the submission records the
        // loop's own link, unresolved, as its plugin source: an explicit hub resume --update-plugin follows it to the plugin the
        // loop names then, as it follows a hand-written task's link (docs/design-run-hub.md section 4.2).
        const sourced: HubInput = { ...captured, pluginLink: record.pluginLink };
        const input: HubInput = rehearsal ? { ...sourced, rehearsal: LOOP_REHEARSAL } : sourced;
        await step("captured", d.key);
        // The submit itself is always waited for: it may land. A hub that began to close first refuses it.
        if (closing()) throw new HubClosingError();
        try { submitted = await options.submit!(input, d.key, d.subject); }
        catch (error) {
          if (!(error instanceof HubSubjectHeldError)) throw error;
          // The hub refused it for the lock, so nothing landed: the intent is finished as abandoned and the candidate skipped.
          await store.abandon(d.key, at);
          out.push({ action: "skip", subject: d.subject, key: d.key, generation: d.generation, reason: `held by ${error.holder.id} (${error.holder.state})` });
          continue;
        }
        await step("submitted", d.key);
        await store.started(d.key, submitted.runId);
        created.push({ subject: d.subject, key: d.key, submissionId: submitted.id, runId: submitted.runId });
        out.push(d);
        await step("started", d.key);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (error instanceof HubClosingError) cut = true; else failure ??= `${d.key}: ${message}`;
        // A submission that landed is reported as submitted even when what came after it failed (recovery settles its ledger entry); otherwise the intent stays for recovery.
        if (submitted !== undefined && !created.some((c) => c.key === d.key)) created.push({ subject: d.subject, key: d.key, submissionId: submitted.id, runId: submitted.runId });
        if (out.some((o) => o.key === d.key)) continue;
        out.push(submitted !== undefined ? d : { action: "skip", subject: d.subject, key: d.key, generation: d.generation, reason: clip(`start failed: ${message}; its intent is kept and recovery decides`) });
      }
    }
    const result: TickResultView = failure !== undefined ? { kind: "blocked", reason: clip(`start failed for ${failure}`) }
      : cut ? { kind: "interrupted", reason: created.length === 0 ? "the hub stopped before anything was started" : `the hub stopped after ${created.length} of ${starts.length} starts` } : { kind: "decided" };
    return { decisions: out, result, submissions: created };
  }

  /**
   * Records a version-only bundle change a tick found (docs/design-loop.md section 11): the capture's bundle becomes the one the
   * link resolves to now, with the move it accepted, under the loop's lock. Refused when the capture changed since the tick read it.
   */
  async function acceptVersionOnly(name: string, record: CaptureRecord, bundle: PinnedBundle, versionless: string, at: string): Promise<CaptureRecord> {
    return withLock(name, async () => {
      const loaded = await load(name);
      if (loaded.kind !== "complete" || loaded.record.definitionDigest !== record.definitionDigest || loaded.record.bundle.manifestDigest !== record.bundle.manifestDigest) {
        throw new Error("the loop's capture changed during the tick");
      }
      const next: CaptureRecord = {
        ...loaded.record,
        bundle: { manifestDigest: bundle.manifestDigest, version: bundle.version, versionlessDigest: versionless, previous: { version: record.bundle.version, manifestDigest: record.bundle.manifestDigest, acceptedAt: at } },
      };
      await atomicWrite(path.join(root, name, "definition.json"), `${JSON.stringify(next, null, 2)}\n`);
      return next;
    });
  }

  /**
   * Records a bundle change that came from an installed release (docs/design-loop.md section 11.1): the capture's bundle becomes
   * the one the link resolves to now, with the release it came from, under the loop's lock. The loop's enabled state and mode are
   * not touched. Refused when the capture changed since the tick read it.
   */
  async function acceptRelease(name: string, record: CaptureRecord, bundle: PinnedBundle, versionless: string | undefined, release: string, at: string): Promise<CaptureRecord> {
    return withLock(name, async () => {
      const loaded = await load(name);
      if (loaded.kind !== "complete" || loaded.record.definitionDigest !== record.definitionDigest || loaded.record.bundle.manifestDigest !== record.bundle.manifestDigest) {
        throw new Error("the loop's capture changed during the tick");
      }
      const next: CaptureRecord = {
        ...loaded.record,
        bundle: { manifestDigest: bundle.manifestDigest, version: bundle.version, ...(versionless !== undefined ? { versionlessDigest: versionless } : {}), previous: { version: record.bundle.version, manifestDigest: record.bundle.manifestDigest, acceptedAt: at, release } },
      };
      await atomicWrite(path.join(root, name, "definition.json"), `${JSON.stringify(next, null, 2)}\n`);
      return next;
    });
  }

  async function runTick(name: string, complete: Extract<Loaded, { kind: "complete" }>, tickId: string, at: string, live: boolean, rehearsal: boolean): Promise<TickReport> {
    let loaded = complete;
    let record = loaded.record;
    const definition = loaded.definition;
    const directory = path.join(root, name);
    /** Where this tick's store and task directories live: the loop's own, or `rehearsal/` apart from it. */
    const base = storeDirectory(name, rehearsal);
    const hub = options.hub!;
    let unsafe: string | undefined;
    try { await prepareTicksDirectory(directory); }
    catch (error) { if (error instanceof UnsafeLoopDirectoryError) unsafe = clip(error.message); else throw error; }
    // The plugin link is resolved once per tick (realpath) and what is checked here is what the evaluator is handed: the
    // resolved directory, whose manifest must hash to the captured digest. It is resolved again after the evaluator.
    let bundle: PinnedBundle | undefined;
    let detail: string | undefined;
    try { bundle = await pinBundle(record.pluginLink, definition.graph); }
    catch (error) { detail = clip(error instanceof Error ? error.message : String(error)); }
    // A manifest that differs from the captured one only by the bundle's version is accepted: the capture moves to it, and the
    // tick goes on with it. Any other difference, or a capture without a version-independent digest, blocks below as before.
    let versionOnly: { from: string; to: string } | undefined;
    let acceptFailed: string | undefined;
    let filesChanged = false;
    if (unsafe === undefined && bundle !== undefined && bundle.manifestDigest !== record.bundle.manifestDigest && record.bundle.versionlessDigest !== undefined) {
      const found = await versionlessOf(bundle.path, bundle.manifestDigest);
      if (versionOnlyMove(record.bundle, found)) {
        try {
          const from = record.bundle.version;
          record = await acceptVersionOnly(name, record, bundle, found!, at);
          loaded = { ...loaded, record };
          versionOnly = { from, to: bundle.version };
        } catch (error) { acceptFailed = clip(`a version-only bundle change could not be recorded: ${error instanceof Error ? error.message : String(error)}`); }
      }
    } else if (unsafe === undefined && bundle !== undefined && bundle.manifestDigest === record.bundle.manifestDigest && record.bundle.previous !== undefined && record.bundle.versionlessDigest !== undefined) {
      // A capture a tick accepted is checked again every tick: the bundle's files must still be the ones accepted, so a bundle
      // edited in place (its new manifest written before the rest) cannot pass as version-only and then change under it.
      if (await versionlessOf(bundle.path, bundle.manifestDigest) !== record.bundle.versionlessDigest) {
        filesChanged = true;
        detail = clip(`the bundle's files changed since its version-only change ${record.bundle.previous.version} -> ${record.bundle.version} was accepted`);
      }
    }
    // A bundle that is not the captured one and is not a version-only move, but is one an installed release vouches for (its
    // release.json lists this graph with this very manifest), is the user's own install: the capture moves to it and the loop keeps
    // its enabled state. Anything else, an edit in place included, blocks below.
    let releaseAccepted: { from: string; to: string; release: string } | undefined;
    if (unsafe === undefined && bundle !== undefined && versionOnly === undefined && acceptFailed === undefined && bundle.manifestDigest !== record.bundle.manifestDigest) {
      const release = await releaseOf(bundle, definition.graph);
      if (release !== undefined) {
        try {
          const from = record.bundle.version;
          const versionless = await versionlessOf(bundle.path, bundle.manifestDigest);
          record = await acceptRelease(name, record, bundle, versionless, release, at);
          loaded = { ...loaded, record };
          releaseAccepted = { from, to: bundle.version, release };
        } catch (error) { acceptFailed = clip(`a bundle change from release ${release} could not be recorded: ${error instanceof Error ? error.message : String(error)}`); }
      }
    }
    /** The bundle the link resolves to is the captured one: same manifest and, for an accepted capture, the same files. */
    const captured = bundle !== undefined && bundle.manifestDigest === record.bundle.manifestDigest && !filesChanged;
    let result: TickResultView = { kind: "blocked", reason: "no result" };
    let decisions: Decision[] = [];
    let submissions: LiveSubmission[] = [];
    let transcript: unknown;
    let candidates = 0;
    let notices: LoopNotice[] | undefined;
    /** The loop's hold when the tick decided (docs/design-loop.md section 8.1). */
    let held: { subject: string; outcome: string } | undefined;
    let blockedSubjectsTick: LoopBlockedSubject[] = [];
    let holdRead = false;
    let autoReleased: TickReport["autoReleased"];
    let pendingRelease: LoopReleaseReply | undefined;
    // A live tick starts from a recovered loop: unfinished intents of an earlier tick are settled before anything is looked up.
    let recoveryFailed: string | undefined;
    if (live && unsafe === undefined && captured) {
      try {
        const store = await LoopStore.open(base);
        try {
          const entries = await recoverStore(name, store, at, rehearsal);
          if (entries.length > 0) await logRecovery(name, at, entries, rehearsal).catch(() => undefined);
        } finally { await store.close(); }
      } catch (error) { recoveryFailed = clip(`recovery failed: ${error instanceof Error ? error.message : String(error)}`); }
    }
    // A graph that needs a repository: what it resolves to now must be what was recorded at add (checked after recovery, so a blocked tick still settles its intents).
    let repositoryBlock: string | undefined;
    if (unsafe === undefined && captured && recoveryFailed === undefined && record.repository !== undefined) {
      repositoryBlock = await readFile(path.join(directory, "profile.json"), "utf8").then((text) => checkRecordedRepository(record, definition, text), (error: unknown) => `repository: the captured profile cannot be read: ${error instanceof Error ? error.message : String(error)}`);
    }
    // The declared toolchains must still resolve: every tick, dry-run included, asks again (the pin itself is made at each run's intake).
    let toolchainBlock: string | undefined;
    if (unsafe === undefined && captured && recoveryFailed === undefined && repositoryBlock === undefined) {
      toolchainBlock = await toolchainProblem(definition);
    }
    if (unsafe !== undefined) result = { kind: "blocked", reason: unsafe };
    else if (bundle === undefined) result = { kind: "blocked", reason: "bundle missing" };
    else if (acceptFailed !== undefined) result = { kind: "blocked", reason: acceptFailed };
    else if (!captured) result = { kind: "blocked", reason: "bundle changed since add (loop add --replace to accept)" };
    else if (recoveryFailed !== undefined) result = { kind: "blocked", reason: recoveryFailed };
    else if (repositoryBlock !== undefined) result = { kind: "blocked", reason: repositoryBlock };
    else if (toolchainBlock !== undefined) result = { kind: "blocked", reason: clip(toolchainBlock) };
    else if (closing()) result = { kind: "interrupted", reason: "the hub stopped before the evaluation" };
    else {
      let outcome: EvaluateOutcome | undefined;
      try {
        outcome = await evaluator({ name, definition, directory, loopDir: record.loopDir, profileFile: path.join(directory, "profile.json"), bundle }, at);
      } catch (error) {
        // Only the hub's own word that it killed (or did not start) the child: a child killed by anything else is a blocked tick.
        result = error instanceof HubClosingError ? { kind: "interrupted", reason: "the hub stopped during the evaluation" }
          : { kind: "blocked", reason: clip(`evaluator failed: ${error instanceof Error ? error.message : String(error)}`) };
      }
      if (outcome !== undefined) {
        // Candidates found under another bundle than the one approved are never decided.
        const again = await pinBundle(record.pluginLink, definition.graph).catch(() => undefined);
        if (again === undefined || again.path !== bundle.path || again.manifestDigest !== bundle.manifestDigest) {
          outcome = undefined;
          result = { kind: "blocked", reason: "bundle changed during the tick" };
          detail = clip(again === undefined ? "the plugin link no longer resolves" : `the plugin link now resolves to ${again.path} (manifest ${again.manifestDigest.slice(0, 12)}), was ${bundle.path} (manifest ${bundle.manifestDigest.slice(0, 12)})`);
        } else if (record.bundle.previous !== undefined && record.bundle.versionlessDigest !== undefined && await versionlessOf(bundle.path, bundle.manifestDigest) !== record.bundle.versionlessDigest) {
          // An accepted capture's files are checked again too, so code that lands during the evaluation is never started.
          outcome = undefined;
          result = { kind: "blocked", reason: "bundle changed during the tick" };
          detail = clip(`the bundle's files changed during the tick, after its version-only change ${record.bundle.previous.version} -> ${record.bundle.version} was accepted`);
        }
      }
      if (outcome !== undefined) {
        transcript = outcome.transcript;
        if (outcome.kind === "candidates") { candidates = outcome.candidates.length; notices = outcome.notices ?? []; }
        // A live tick holds the loop's writer lock from its lookups through its last `started`; a dry run only reads.
        let store: LoopStore | undefined;
        try {
          const read = live
            ? await LoopStore.open(base).then((opened) => { store = opened; return { state: opened.snapshot() }; }, (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }))
            : await LoopStore.peek(base).then((state) => ({ state }), (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }));
          // Stop the line: what the loop's runs became since it last looked is recorded (a live tick), and the first bad one holds it.
          let holdError: string | undefined;
          if (!("error" in read)) {
            if (store !== undefined) {
              const found = scan(read.state, rehearsal, definition.hold);
              try {
                const hold = await store.observe(found.settled, at, found.first);
                if (hold !== undefined) held = { subject: hold.subject, outcome: hold.outcome };
                // The hold outlives neither its cause nor the operator's look: lift it when its run has since succeeded, or was canceled or archived.
                if (hold !== undefined && found.first === undefined) {
                  const why = holdReleasable(hold.outcome, ((view) => (view === undefined ? undefined : keyView(view)))(hub.lookupKey(hold.key, rehearsal)));
                  const state = store.snapshot();
                  // Another run that ended badly during the hold is one the operator has not seen: the hold stays.
                  const another = Object.values(state.submissions).some((r) => r.settled?.bad === true && r.settled.at >= hold.at && r.key !== hold.key);
                  if (why !== undefined && !another) {
                    const by = `hub (auto: held submission ${hold.submissionId ?? hold.runId} ${why})`.slice(0, 128);
                    const released = await store.release(by, at, [], undefined);
                    autoReleased = { subject: hold.subject, outcome: hold.outcome, ...(hold.submissionId !== undefined ? { submissionId: hold.submissionId } : {}), why };
                    held = undefined;
                    pendingRelease = { name, released: released.hold, by: released.by, at: released.at, acknowledged: [] };
                  }
                }
              } catch (error) { holdError = clip(`state.json: recording what the loop's runs became failed: ${error instanceof Error ? error.message : String(error)}`); }
            } else {
              const found = heldOf(read.state, rehearsal, definition.hold);
              if (found !== undefined) held = { subject: found.subject, outcome: found.outcome };
            }
          }
          if ("error" in read) result = { kind: "blocked", reason: clip(`state.json unreadable: ${read.error}`) };
          else if (holdError !== undefined) result = { kind: "blocked", reason: holdError };
          else {
            blockedSubjectsTick = blockedOf2(store !== undefined ? store.snapshot() : read.state, rehearsal);
            holdRead = true;
            const today = at.slice(0, 10);
            const startsToday = Object.values(read.state.submissions).filter((r) => r.abandonedAt === undefined && r.intentAt.startsWith(today)).length;
            const decided: TickResult = tickDecisions({
              loop: definition, now: at, outcome,
              lookup: (key) => { const found = hub.lookupKey(key, rehearsal); return found === undefined ? undefined : keyView(found); },
              generations: read.state.generations, submissions: read.state.submissions, liveRunCount: hub.countLive(`loop:${name}:`, rehearsal, { excludeBlocked: definition.hold === "subject" }), startsToday,
              ...(hub.lookupSubject !== undefined ? { lookupSubject: (subject: string) => { const holder = hub.lookupSubject!(subject, rehearsal); return holder === undefined ? undefined : { id: holder.id, state: holder.state }; } } : {}),
              ...(held !== undefined ? { held } : {}),
            });
            if (decided.kind === "decided") {
              decisions = decided.decisions;
              result = { kind: "decided" };
              if (store !== undefined) {
                const done = await liveStarts({ name, loaded, bundle, store, decisions, at, rehearsal });
                decisions = done.decisions; result = done.result; submissions = done.submissions;
              } else if (definition.task !== undefined) {
                // A dry run reports a candidate that a live tick would skip as unsafe, with nothing written.
                decisions = decisions.map((d): Decision => {
                  if (d.action !== "start") return d;
                  const plan = planTask(definition, record, d);
                  return plan.ok ? d : { action: "skip", subject: d.subject, key: d.key, generation: d.generation, reason: plan.reason };
                });
              }
            }
            else if (decided.kind === "deferred") result = { kind: "deferred", reason: clip(decided.reason), until: decided.until };
            else result = { kind: decided.kind, reason: clip(decided.reason) };
          }
        } finally { await store?.close(); }
      }
    }
    // The log line stays within 64 KiB: at most 500 decisions, fewer when their text is long.
    // Counted over every decision, before the line is cut to its size: the daily-cap warning must not depend on what was kept.
    const cappedSkipped = decisions.filter((d) => d.action === "skip" && d.reason.startsWith("maxStartsPerDay reached")).length;
    const all = decisions.map(logged);
    let kept = all.slice(0, MAX_LOGGED_DECISIONS);
    let noticed = notices !== undefined && notices.length > 0 ? { notices } : {};
    const entry = (shown: LoggedDecision[]) => ({
      tickId, at, dryRun: !live, ...(rehearsal ? { rehearsal: true } : {}), result, candidates, started: decisions.filter((d) => d.action === "start").length, skipped: decisions.filter((d) => d.action === "skip").length, ...(cappedSkipped > 0 ? { cappedSkipped } : {}),
      decisions: shown, droppedDecisions: all.length - shown.length, ...noticed, ...(live ? { submissions: submissions.slice(0, 100) } : {}),
      ...(bundle !== undefined ? { bundleDigest: bundle.manifestDigest, version: bundle.version } : {}), ...(detail !== undefined ? { detail } : {}),
      ...(held !== undefined ? { held: { subject: clip(held.subject, MAX_SUBJECT_CHARS), outcome: held.outcome } } : {}),
      ...(blockedSubjectsTick.length > 0 ? { blockedSubjects: blockedSubjectsTick.slice(0, 50).map((b) => ({ ...b, subject: clip(b.subject, MAX_SUBJECT_CHARS) })) } : {}),
      ...(autoReleased !== undefined ? { autoReleased: { subject: clip(autoReleased.subject, MAX_SUBJECT_CHARS), outcome: autoReleased.outcome, why: autoReleased.why, ...(autoReleased.submissionId !== undefined ? { submissionId: autoReleased.submissionId } : {}) } } : {}),
      ...(versionOnly !== undefined ? { versionOnly } : {}),
      ...(releaseAccepted !== undefined ? { releaseAccepted } : {}),
    });
    while (kept.length > 0 && Buffer.byteLength(JSON.stringify(entry(kept))) + 1 > MAX_LOG_LINE_BYTES) kept = kept.slice(0, Math.floor(kept.length / 2));
    // The tick file's transcript holds the notices too.
    if (Buffer.byteLength(JSON.stringify(entry(kept))) + 1 > MAX_LOG_LINE_BYTES) noticed = {};
    const line = entry(kept);
    // The tick's file first, so the log never names a transcript that is not there.
    let file: unknown = { ...line, decisions: all, droppedDecisions: 0, ...(transcript !== undefined ? { transcript } : {}) };
    if (Buffer.byteLength(JSON.stringify(file)) > 1024 * 1024) file = { ...line, transcript: { omitted: "over 1 MiB" } };
    const wroteFile = unsafe === undefined;
    if (wroteFile) await writeTickFile(directory, tickId, file);
    // A tick whose log line could not be written did not happen: its file goes too, so a restart never reads it back as done.
    try { await appendDecisionLog(directory, line); }
    catch (error) { if (wroteFile && !live) await removeTickFile(directory, tickId); throw error; }
    const report: TickReport = {
      tickId, dryRun: !live, ...(rehearsal ? { rehearsal: true } : {}), now: at, result, decisions: kept, droppedDecisions: all.length - kept.length, ...(notices !== undefined ? { notices } : {}), ...(live ? { submissions } : {}),
      ...(bundle !== undefined ? { bundleDigest: bundle.manifestDigest, version: bundle.version } : {}), ...(detail !== undefined ? { detail } : {}),
      ...(held !== undefined ? { held } : {}),
      ...(blockedSubjectsTick.length > 0 ? { blockedSubjects: blockedSubjectsTick } : {}),
      ...(holdRead ? { holdRead: true as const } : {}),
      ...(autoReleased !== undefined ? { autoReleased } : {}),
      ...(versionOnly !== undefined ? { versionOnly } : {}),
      ...(releaseAccepted !== undefined ? { releaseAccepted } : {}),
    };
    // Told once the lift is durable and the tick's record is written, as an operator's release is.
    if (pendingRelease !== undefined) await Promise.resolve().then(() => options.onRelease?.(pendingRelease!)).catch(() => undefined);
    return report;
  }

  /** The control file rewritten (atomically) when `change` returns a new control; refused for an incomplete loop and while a tick is in flight. */
  async function setControl(name: string, change: (loaded: Extract<Loaded, { kind: "complete" }>) => LoopControl | Promise<LoopControl>): Promise<LoopStatusReply> {
    const directory = checkedName(name);
    return withLock(name, async () => {
      const loaded = await load(name);
      if (loaded.kind === "absent") return bad(`unknown loop ${name}`, 404);
      if (loaded.kind === "incomplete") return bad(`loop ${name} is incomplete (${loaded.reason}); add it again with --replace to repair it`, 409);
      // Refused, not waited for: a tick can take minutes, and a change that lands halfway would not be the one the tick started under.
      if (inflight.has(name)) return bad(`loop ${name} has a tick in flight (${inflight.get(name)!.tickId}); change it when the tick has finished`, 409);
      pendingDisable.delete(name);
      const control = await change(loaded);
      if (control.enabled !== loaded.control.enabled || control.mode !== loaded.control.mode) await atomicWrite(path.join(directory, "loop.json"), `${JSON.stringify(control, null, 2)}\n`);
      const stored = await load(name);
      if (stored.kind !== "complete") return bad(`loop ${name} was written but does not read back: ${stored.kind === "incomplete" ? stored.reason : "absent"}`, 500);
      return statusOf(name, stored);
    });
  }

  async function recoverAll(): Promise<RecoveryReport> {
    const report: RecoveryReport = { recovered: [], errors: [] };
    if (options.hub === undefined || !await ensureRoot(false)) return report;
    for (const name of (await readdir(root)).filter((entry) => NAME.test(entry)).sort()) {
      try {
        await withLock(name, async () => {
          if (inflight.has(name)) return;
          const directory = path.join(root, name);
          if (await entryKind(directory, name) === "absent") return;
          // The loop's own store and its rehearsal store: whichever mode the loop is in now, both may hold an unfinished intent.
          for (const rehearsal of [false, true]) {
            const base = storeDirectory(name, rehearsal);
            const state = await LoopStore.peek(base);
            if (Object.values(state.submissions).every((r) => r.runId !== undefined || r.abandonedAt !== undefined)) continue;
            const store = await LoopStore.open(base);
            let entries: RecoveryEntry[];
            const at = instant(now());
            try { entries = await recoverStore(name, store, at, rehearsal); } finally { await store.close(); }
            report.recovered.push(...entries);
            if (entries.length > 0) await logRecovery(name, at, entries, rehearsal).catch(() => undefined);
          }
        });
      } catch (error) { report.errors.push({ loop: name, error: clip(error instanceof Error ? error.message : String(error), 1024) }); }
    }
    return report;
}

  // ---- the schedule (docs/design-loop.md section 6.1) ----
  /** Settled when startup recovery has; a scheduled tick waits for it. */
  let recovering: Promise<void> | undefined;
  let stopTimer: (() => void) | undefined;
  let stopped = false;
  let polling = false;
  /** Per loop, the keys of ended runs whose outcome already asked for an extra tick (`retick`), until a tick records them. */
  const retickSeen = new Map<string, Set<string>>();
  const canTick = options.canTick ?? (() => true);
  const loopNames = async (): Promise<string[]> => (await ensureRoot(false) ? (await readdir(root)).filter((entry) => NAME.test(entry)).sort() : []);

  /** What a tick of `name` would be, started now: the tick runs in the background and is read back with `tickStatus` like a manual one. */
  async function startScheduled(name: string, dryRun: boolean): Promise<string> {
    const { tickId, startedAt, run } = await begin(name, { dryRun, scheduled: true });
    remember(name, { status: "running", tickId, startedAt });
    void run().then(
      (report) => remember(name, { status: "done", ...report }),
      (error: unknown) => remember(name, { status: "failed", tickId, error: clip(error instanceof Error ? error.message : String(error), 1024) }),
    );
    return tickId;
  }

  async function pollSchedule(): Promise<ScheduleReport> {
    const report: ScheduleReport = { started: [], failed: [] };
    // One pass at a time; a slow pass is not overlapped by the next timer beat.
    if (polling || stopped) return report;
    polling = true;
    try {
      // Recovery settles every unfinished intent first: a tick never looks up keys a crashed tick left half done.
      await recovering;
      for (const name of await loopNames()) {
        if (stopped || !canTick()) break;
        if (inflight.has(name) || pendingDisable.has(name)) continue;
        try {
          const loaded = await withLock(name, () => load(name));
          if (loaded.kind !== "complete" || !loaded.control.enabled) continue;
          const dryRun = loaded.control.mode === "dry-run";
          let due = nextDue(loaded.definition, loaded.control, now(), jitter);
          // A loop that asks for it (retick) ticks again soon after a run of it ended with one of its outcomes: the next tick moves up,
          // never before `after` past the last tick, and one ended run asks once (the tick records it); a dry-run loop records nothing, so asks never.
          if (!due.due && loaded.definition.retick !== undefined && loaded.control.mode !== "dry-run") {
            const rehearsal = loaded.control.mode === "rehearsal";
            const state = await LoopStore.peek(storeDirectory(name, rehearsal)).catch(() => undefined);
            if (state !== undefined) {
              const settled = scan(state, rehearsal, loaded.definition.hold).settled;
              const seen = retickSeen.get(name) ?? new Set<string>();
              const plan = retickPlan(loaded.definition, settled, seen, loaded.control, due.at, now());
              // Only keys still unrecorded are kept, so the memory is as large as the runs ended since the last tick.
              retickSeen.set(name, new Set([...seen, ...(plan?.keys ?? [])].filter((key) => settled.some((o) => o.key === key))));
              if (plan?.at !== undefined) {
                await updateControl(name, (c) => ({ ...c, nextTickAt: plan.at! }));
                (report.reticked ??= []).push({ loop: name, at: plan.at, keys: plan.keys });
                due = nextDue(loaded.definition, { ...loaded.control, nextTickAt: plan.at }, now(), jitter);
              }
            }
          }
          if (!due.due) continue;
          if (stopped || !canTick() || inflight.has(name) || pendingDisable.has(name)) continue;
          try {
            report.started.push({ loop: name, tickId: await startScheduled(name, dryRun), dryRun });
          } catch (error) {
            // A tick that could not even start is recorded and the schedule moves on, so it is not retried every 30 seconds.
            const message = clip(error instanceof Error ? error.message : String(error), 1024);
            report.failed.push({ loop: name, error: message });
            if (inflight.has(name)) continue;
            const at = instant(now());
            await updateControl(name, (c) => ({ ...c, lastTickStartedAt: at, nextTickAt: nextTickAfter(loaded.definition, at, jitter), lastTick: { tickId: "none", at, dryRun, result: "failed", reason: sanitizeReason(message) } }));
          }
        } catch (error) { report.failed.push({ loop: name, error: clip(error instanceof Error ? error.message : String(error), 1024) }); }
      }
    } finally { polling = false; }
    return report;
  }

  async function disableAll(): Promise<DisableAllReply> {
    const reply: DisableAllReply = { disabled: [], alreadyDisabled: [], pending: [], incomplete: [] };
    for (const name of await loopNames()) {
      await withLock(name, async () => {
        const loaded = await load(name);
        if (loaded.kind !== "complete") { if (loaded.kind === "incomplete") reply.incomplete.push(name); return; }
        if (!loaded.control.enabled) { reply.alreadyDisabled.push(name); return; }
        // Not interrupted: the tick finishes, and `release` disables the loop under this same lock.
        if (inflight.has(name)) { pendingDisable.add(name); reply.pending.push(name); return; }
        await writeControl(name, { ...loaded.control, enabled: false });
        reply.disabled.push(name);
      });
    }
    return reply;
  }

  async function health(): Promise<LoopsHealth> {
    const out: LoopsHealth = { total: 0, incomplete: 0, enabled: 0, live: 0, dryRun: 0, rehearsal: 0, ticking: inflight.size, scheduler: stopTimer !== undefined ? "running" : "stopped" };
    for (const name of await loopNames()) {
      const loaded = await withLock(name, () => load(name)).catch(() => ({ kind: "incomplete" }) as Loaded);
      if (loaded.kind === "absent") continue;
      out.total++;
      if (loaded.kind !== "complete") { out.incomplete++; continue; }
      const held = await heldNow(name, loaded.control.mode, loaded.definition.hold);
      const subjects = await blockedNow(name, loaded.control.mode);
      if (loaded.control.enabled) {
        const rehearsal = loaded.control.mode === "rehearsal";
        const state = await LoopStore.peek(storeDirectory(name, rehearsal)).catch(() => undefined);
        const today = now().toISOString().slice(0, 10);
        const starts = state === undefined ? null : Object.values(state.submissions).filter((r) => r.abandonedAt === undefined && r.intentAt.startsWith(today)).length;
        const capped = await dailyCapSkips(path.join(root, name), loaded.definition, rehearsal, starts);
        if (capped !== undefined) (out.dailyCap ??= []).push({ loop: name, ...capped });
      }
      if (subjects.length > 0) (out.blockedSubjects ??= []).push(...subjects.map((b) => ({ loop: name, ...b })));
      if (held !== undefined) (out.held ??= []).push({ loop: name, subject: held.subject, outcome: held.outcome, recorded: held.recorded });
      if (!loaded.control.enabled) continue;
      const stuck = blockedOf(loaded).blocked;
      if (stuck !== undefined) (out.blocked ??= []).push({ loop: name, ...stuck });
      out.enabled++;
      if (loaded.control.mode === "live") out.live++; else if (loaded.control.mode === "dry-run") out.dryRun++; else out.rehearsal++;
      const due = nextDue(loaded.definition, loaded.control, now(), () => 0);
      if (due.at !== undefined && (out.next === undefined || due.at < out.next.at)) out.next = { loop: name, at: due.at };
    }
    return out;
  }

  return {
    async tickLoop(name, tickOptions) {
      const { tickId, startedAt, run } = await begin(name, tickOptions);
      remember(name, { status: "running", tickId, startedAt });
      try {
        const report = await run();
        remember(name, { status: "done", ...report });
        return report;
      } catch (error) {
        remember(name, { status: "failed", tickId, error: clip(error instanceof Error ? error.message : String(error), 1024) });
        throw error;
      }
    },

    async startTick(name, tickOptions) {
      const { tickId, startedAt, run } = await begin(name, tickOptions);
      remember(name, { status: "running", tickId, startedAt });
      void run().then(
        (report) => remember(name, { status: "done", ...report }),
        (error: unknown) => remember(name, { status: "failed", tickId, error: clip(error instanceof Error ? error.message : String(error), 1024) }),
      );
      return { tickId };
    },

    async tickStatus(name, tickId) {
      checkedName(name);
      if (!TICK_ID.test(tickId)) return bad("invalid tick id", 400);
      const known = ticks.get(`${name}/${tickId}`);
      if (known !== undefined) return known.value;
      // A restart forgets the memory, not the file.
      const stored = await readTickFile(path.join(root, name), tickId).catch(() => undefined);
      if (plain(stored) && stored.tickId === tickId) {
        const { transcript: _transcript, ...report } = stored;
        return { status: "done", ...report } as unknown as TickStatusReply;
      }
      return bad(`unknown tick ${tickId} for loop ${name}`, 404);
    },

    async decisions(name, limit) {
      checkedName(name);
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) bad("limit must be an integer from 1 to 50");
      return withLock(name, async () => {
        if ((await load(name)).kind === "absent") return bad(`unknown loop ${name}`, 404);
        return { entries: await readDecisionLog(path.join(root, name), limit) };
      });
    },

    async unpark(name, subject) {
      checkedName(name);
      if (typeof subject !== "string" || subject === "" || subject.length > MAX_SUBJECT_CHARS || subject.includes("\0")) bad(`subject must be a non-empty string of at most ${MAX_SUBJECT_CHARS} characters`);
      if (options.hub === undefined) bad("this host has no hub to look run keys up in", 503);
      const hub = options.hub!;
      return withLock(name, async () => {
        const loaded = await load(name);
        if (loaded.kind === "absent") return bad(`unknown loop ${name}`, 404);
        if (loaded.kind === "incomplete") return bad(`loop ${name} is incomplete (${loaded.reason}); add it again with --replace to repair it`, 409);
        if (inflight.has(name)) return bad(`loop ${name} has a tick in flight; unpark when it has finished`, 409);
        // A loop in rehearsal mode keeps its generations apart from the real ones, and so does its unpark.
        const rehearsal = loaded.control.mode === "rehearsal";
        let store: LoopStore;
        try { store = await LoopStore.open(storeDirectory(name, rehearsal)); }
        catch (error) { return bad(`loop ${name}: its state cannot be opened: ${error instanceof Error ? error.message : String(error)}`, 409); }
        try {
          // A dangling intent (a crash or a failed submit) would block the unpark; settling it never submits.
          const at = instant(now());
          const recovered = await recoverStore(name, store, at, rehearsal);
          if (recovered.length > 0) await logRecovery(name, at, recovered, rehearsal).catch(() => undefined);
          const state = store.snapshot();
          if (!(subject in state.generations) && !Object.values(state.submissions).some((r) => r.subject === subject)) return bad(`unknown subject ${JSON.stringify(subject)} for loop ${name}: the loop has never recorded it`, 404);
          const previousKey = runKey(name, subject, store.generation(subject));
          const previous = hub.lookupKey(previousKey, rehearsal);
          if (previous !== undefined) {
            const mapped = mapHubState(previous.state, { archived: previous.archived });
            if (mapped === "queued" || mapped === "running" || mapped === "waiting") return bad(`${previousKey} is still live (${previous.state ?? mapped}); unpark applies to a blocked, failed or finished key`, 409);
          }
          // A bad outcome no tick has recorded yet is recorded now, so the unpark (which hides the old generation from the scan)
          // cannot lift the hold it causes: only a release does.
          const outcomes = scan(state, rehearsal, loaded.definition.hold);
          if (outcomes.settled.length > 0) await store.observe(outcomes.settled, at, outcomes.first);
          let generation: number;
          try { generation = await store.unpark(subject); }
          catch (error) { return bad(error instanceof Error ? error.message : String(error), 409); }
          // A blocked run is not finished: the operator can still resume it. While it (or a succeeded one not archived) holds the
          // subject in the hub, the new key does not start.
          const holder = hub.lookupSubject?.(subject, rehearsal);
          const holds = previous !== undefined && holder !== undefined && holder.id === previous.id;
          const warnings = previous === undefined || previous.archived || previous.state !== "blocked" && !holds ? []
            : previous.state === "blocked" ? [`${previousKey} is blocked in the hub and can still be resumed; ${holds ? `it holds the subject, so the new key does not start until hub cancel ${previous.id}` : `run hub cancel ${previous.id} first if it should not continue beside the new key`}`]
              : [`${previousKey} is ${previous.state} and holds the subject in the hub, so the new key does not start until ${previous.state === "succeeded" ? "hub archive" : "hub cancel"} ${previous.id}`];
          return { name, subject, previousKey, key: runKey(name, subject, generation), generation, ...(warnings.length > 0 ? { warnings } : {}) };
        } finally { await store.close(); }
      });
    },

    async release(name, by) {
      checkedName(name);
      const who = by ?? defaultOperator();
      if (typeof who !== "string" || who === "" || who.length > 128 || hasControlCharacter(who)) bad("by must be one line of at most 128 characters");
      if (options.hub === undefined) bad("this host has no hub to look run keys up in", 503);
      const reply = await withLock(name, async (): Promise<LoopReleaseReply> => {
        const loaded = await load(name);
        if (loaded.kind === "absent") return bad(`unknown loop ${name}`, 404);
        if (loaded.kind === "incomplete") return bad(`loop ${name} is incomplete (${loaded.reason}); add it again with --replace to repair it`, 409);
        if (inflight.has(name)) return bad(`loop ${name} has a tick in flight; release it when the tick has finished`, 409);
        // The hold of the store the loop's mode uses, as `loop status` shows it.
        const rehearsal = loaded.control.mode === "rehearsal";
        let store: LoopStore;
        try { store = await LoopStore.open(storeDirectory(name, rehearsal)); }
        catch (error) { return bad(`loop ${name}: its state cannot be opened: ${error instanceof Error ? error.message : String(error)}`, 409); }
        try {
          const at = instant(now());
          const recovered = await recoverStore(name, store, at, rehearsal);
          if (recovered.length > 0) await logRecovery(name, at, recovered, rehearsal).catch(() => undefined);
          const state = store.snapshot();
          const outcomes = scan(state, rehearsal, loaded.definition.hold);
          if (state.hold === undefined && outcomes.first === undefined) return bad(`loop ${name} is not held: none of its runs ended other than in success since it was last released`, 409);
          let released: LoopRelease;
          try { released = await store.release(who, at, outcomes.settled, outcomes.first); }
          catch (error) { if (error instanceof LoopStoreError) return bad(`loop ${name}: ${error.message}`, 409); throw error; }
          // Every bad outcome the release acknowledges: those ticks recorded since the hold, and those found now.
          const recorded = Object.values(state.submissions)
            .filter((r) => r.settled?.bad === true && state.hold !== undefined && r.settled.at >= state.hold.at)
            .map((r) => ({ key: r.key, outcome: r.settled!.outcome }));
          const acknowledged = [...recorded, ...outcomes.settled.filter((o) => o.bad).map((o) => ({ key: o.key, outcome: o.outcome }))].filter((o) => o.key !== released.hold.key);
          return { name, released: released.hold, by: released.by, at: released.at, acknowledged };
        } finally { await store.close(); }
      });
      await Promise.resolve().then(() => options.onRelease?.(reply)).catch(() => undefined);
      return reply;
    },

    async enableLoop(name, enableOptions) {
      return setControl(name, async ({ definition, control }) => {
        if (enableOptions.dryRun && enableOptions.rehearsal === true) bad("--dry-run and --rehearsal exclude each other: a loop is live, dry-run or rehearsal");
        if (!enableOptions.dryRun && definition.task === undefined) bad(`loop ${name} has no task template (task.request in its definition), so it cannot run live or as a rehearsal; enable it with --dry-run, or add a task and add the loop again with --replace`, 409);
        const unresolved = await toolchainProblem(definition);
        if (unresolved !== undefined) bad(`loop ${name} cannot be enabled: ${unresolved}`, 409);
        return { ...control, enabled: true, mode: enableOptions.dryRun ? "dry-run" : enableOptions.rehearsal === true ? "rehearsal" : "live" };
      });
    },

    async disableLoop(name) {
      return setControl(name, ({ control }) => ({ ...control, enabled: false }));
    },

    pollSchedule,
    disableAll,
    health,

    startScheduler() {
      if (stopTimer !== undefined) return;
      stopped = false;
      const poll = () => { void pollSchedule().catch(() => undefined); };
      stopTimer = options.timer !== undefined ? options.timer.every(poll, SCHEDULER_POLL_MS) : (() => { const handle = setInterval(poll, SCHEDULER_POLL_MS); handle.unref(); return () => clearInterval(handle); })();
    },

    stopScheduler() {
      stopped = true;
      stopTimer?.();
      stopTimer = undefined;
    },

    async recover() {
      const done = recoverAll();
      recovering = done.then(() => undefined, () => undefined);
      return done;
    },

    async addLoop(definitionPath, addOptions = {}) {
      if (typeof definitionPath !== "string" || !path.isAbsolute(definitionPath)) bad("definitionPath must be absolute on the hub's machine");
      const replace = addOptions.replace === true;
      // The source: read once, bounded, as bytes, before any lock, so the digest is of exactly what was parsed.
      let bytes: Buffer;
      try { bytes = await readBounded(definitionPath, MAX_LOOP_DEFINITION_BYTES, "loop definition", true); }
      catch (error) { if (errno(error) === "ENOENT") return bad(`loop definition ${definitionPath} was not found`, 404); throw error; }
      let written: unknown;
      try { written = JSON.parse(utf8(bytes, `loop definition ${definitionPath}`)) as unknown; }
      catch (error) { if (error instanceof HubHttpError) throw error; return bad(`loop definition ${definitionPath} is not valid JSON (a definition is a JSON file in this release)`); }
      let definition: LoopDefinition;
      try { definition = parseLoopDefinition(written); }
      catch (error) { return bad(error instanceof LoopDefinitionError ? error.message : String(error)); }
      const name = definition.name;
      const definitionDigest = sha256(bytes);
      const directory = checkedName(name);

      return withLock(name, async () => {
        await ensureRoot(true);
        const existing = await load(name);
        if (inflight.has(name)) bad(`loop ${name} has a tick in flight (${inflight.get(name)!.tickId}); add it again when the tick has finished`, 409);
        if (existing.kind === "complete" && !replace && existing.record.definitionDigest === definitionDigest) {
          return { loop: await statusOf(name, existing), created: false, replaced: false, unchanged: true };
        }
        if (existing.kind === "complete" && !replace) bad(`loop ${name} exists with a different definition (digest ${existing.record.definitionDigest.slice(0, 12)}, this file ${definitionDigest.slice(0, 12)}); add it again with --replace to change it`, 409);
        if (existing.kind === "incomplete" && !replace) bad(`loop ${name} is incomplete (${existing.reason}); add it again with --replace to repair it`, 409);
        // The ledger (state.json) belongs to the graph that created it: a name is never handed to another graph.
        const ledger = await readLedger(directory, name);
        if (ledger !== undefined && ledger.graph !== definition.graph) {
          bad(`loop ${name}: its ledger belongs to graph ${ledger.graph} (it kept the keys and generations of that graph's runs), and this definition is for graph ${definition.graph}; pick a new loop name`, 409);
        }

        // Everything that can refuse is checked before the first byte is written.
        const loopDir = path.dirname(definitionPath);
        let bundle: Awaited<ReturnType<typeof loadBundle>>;
        let profileBytes: Buffer;
        let profileFile: string;
        try {
          bundle = await loadBundle(loopDir, definition.graph);
          loopManifest(bundle, definition.graph);
          profileFile = await resolveProfile(definition.profile, loopDir, loopDir, bundle.bundle);
          profileBytes = await readBounded(profileFile, MAX_LOOP_PROFILE_BYTES, "profile", true).catch((error: unknown) => {
            if (errno(error) === "ENOENT") throw new Refused(`profile ${profileFile} was not found`);
            throw error;
          });
        } catch (error) {
          if (error instanceof Refused || error instanceof IntakeError) return bad(error.message);
          throw error;
        }
        const profileText = utf8(profileBytes, `profile ${profileFile}`);
        let profileValue: unknown;
        try { profileValue = JSON.parse(profileText) as unknown; } catch { return bad(`profile ${profileFile} is not valid JSON`); }
        if (!plain(profileValue)) bad(`profile ${profileFile} must be a JSON object`);
        // A graph that needs a repository gets one resolved now (the loop's `repo`, the runner config's map, the loop's directory); none, no loop.
        let repository: LoopRepository | undefined;
        if (bundle.repository !== "required" && definition.task?.baseSource !== undefined) return bad(`graph ${definition.graph} works without a repository, so task.baseSource names nothing; remove it`);
        if (bundle.repository === "required") {
          try { repository = await resolveRepository(definition, loopDir, profileValue); }
          catch (error) { if (error instanceof Refused) return bad(`graph ${definition.graph} needs a repository: ${error.message}`); throw error; }
        }

        const unresolved = await toolchainProblem(definition);
        if (unresolved !== undefined) return bad(`loop ${name}: ${unresolved}`);
        // The version-independent digest of the bundle whose manifest was just read; none (a bundle it cannot walk) means a later
        // manifest change blocks as before.
        const versionless = await realpath(bundle.bundle).then((dir) => versionlessOf(dir, sha256(bundle.manifestRaw)), () => undefined);

        const record: CaptureRecord = {
          schema: LOOP_RECORD_SCHEMA,
          definition: written as Record<string, unknown>,
          definitionDigest,
          source: definitionPath,
          loopDir,
          pluginLink: path.join(loopDir, "plugins", definition.graph),
          profile: { name: definition.profile, source: profileFile, digest: sha256(profileBytes) },
          bundle: { manifestDigest: sha256(bundle.manifestRaw), version: bundle.version, ...(versionless !== undefined ? { versionlessDigest: versionless } : {}) },
          ...(repository !== undefined ? { repository } : {}),
          capturedAt: now().toISOString(),
        };
        // What a replace changed beyond the schedule and the limits (graph, task, profile, bundle ...) sends the loop back to disabled.
        const old = existing.kind === "complete" ? existing : existing.kind === "incomplete" ? existing.previous : undefined;
        const kept = existing.kind === "complete" ? existing.control : existing.kind === "incomplete" ? existing.previous?.control : undefined;
        const changes = old !== undefined ? replaceChanges(old, { record, definition }) : [];
        const widened = changes.filter((change) => !change.keepsEnabled).map((change) => change.what);
        const control: LoopControl = { schema: LOOP_CONTROL_SCHEMA, enabled: false, mode: "live" };
        // A changed interval starts the schedule afresh, enabled or not, so a shortened interval is not held back by the old next time.
        const everyChanged = kept !== undefined && old !== undefined && old.definition.everyMs !== definition.everyMs
          && (kept.nextTickAt !== undefined || kept.lastTickStartedAt !== undefined || kept.deferredUntil !== undefined);
        const reset = kept !== undefined && widened.length > 0 && (kept.enabled || kept.mode !== "live");

        // The count of loops and the directory that raises it are one step, so concurrent adds cannot pass the cap together.
        await withGlobal(async () => {
          if (await entryKind(directory, name) !== "absent") return;
          if ((await readdir(root)).filter((entry) => NAME.test(entry)).length >= MAX_LOOPS) bad(`the hub holds ${MAX_LOOPS} loops, the most it keeps; remove one first`, 409);
          await mkdir(directory, { mode: 0o700 });
        });
        await strayTemporaries(directory);
        const write = async (file: CaptureFile, text: string) => {
          await atomicWrite(path.join(directory, file), text);
          await options.afterWrite?.(file, name);
        };
        if (ledger === undefined) await write("ledger.json", `${JSON.stringify({ schema: LOOP_LEDGER_SCHEMA, graph: definition.graph, createdAt: now().toISOString() }, null, 2)}\n`);
        // Disabled first: a crash after this leaves the old, disabled loop, never the old enabled loop on a new definition.
        if (reset) await write("loop.json", `${JSON.stringify(control, null, 2)}\n`);
        await write("profile.json", profileText);
        await write("definition.json", `${JSON.stringify(record, null, 2)}\n`);
        // A replace keeps the control file (enabled, mode, later the schedule), also when it repairs an unfinished add; it is written only when there is none that parses.
        if (kept === undefined) await write("loop.json", `${JSON.stringify(control, null, 2)}\n`);
        else if (everyChanged && !reset) {
          const { nextTickAt: _n, lastTickStartedAt: _l, deferredUntil: _d, ...fresh } = kept;
          await write("loop.json", `${JSON.stringify(fresh, null, 2)}\n`);
        }
        const stored = await load(name);
        if (stored.kind !== "complete") return bad(`loop ${name} was written but does not read back: ${stored.kind === "incomplete" ? stored.reason : "absent"}`, 500);
        return {
          loop: await statusOf(name, stored), created: existing.kind === "absent", replaced: existing.kind !== "absent", unchanged: false,
          ...(old !== undefined ? { changes: changes.map((change) => change.what) } : {}),
          ...(reset ? { disabled: true as const, reason: `the replace changed ${widened.join(", ")}, so the loop is disabled again (mode live); enable it when you have checked the change` } : {}),
        };
      });
    },

    async listLoops() {
      if (!await ensureRoot(false)) return { loops: [] };
      const names = (await readdir(root)).filter((entry) => NAME.test(entry)).sort();
      const loops: LoopSummary[] = [];
      for (const name of names) {
        const loaded = await withLock(name, async () => {
          try { return await load(name); } catch (error) { return { kind: "incomplete", reason: error instanceof Error ? error.message : String(error) } as Loaded; }
        });
        if (loaded.kind === "absent") continue;
        const held = loaded.kind === "complete" ? await heldNow(name, loaded.control.mode, loaded.definition.hold) : undefined;
        const subjects = loaded.kind === "complete" ? await blockedNow(name, loaded.control.mode) : [];
        loops.push({ ...summary(name, loaded), ...(held !== undefined ? { held } : {}), ...(subjects.length > 0 ? { blockedSubjects: subjects } : {}) } as LoopSummary);
      }
      return { loops };
    },

    async pluginLink(name) {
      checkedName(name);
      const loaded = await withLock(name, () => load(name)).catch(() => undefined);
      return loaded?.kind === "complete" ? loaded.record.pluginLink : undefined;
    },

    async loopStatus(name) {
      checkedName(name);
      return withLock(name, async () => {
        const loaded = await load(name);
        if (loaded.kind === "absent") return bad(`unknown loop ${name}`, 404);
        return loaded.kind === "complete" ? statusOf(name, loaded) : (summary(name, loaded) as LoopSummaryIncomplete);
      });
    },

    async removeLoop(name) {
      const directory = checkedName(name);
      return withLock(name, async () => {
        const loaded = await load(name);
        if (loaded.kind === "absent") return bad(`unknown loop ${name}`, 404);
        if (inflight.has(name) || options.busy?.(name) === true) bad(`loop ${name} has a tick in flight; remove it when the tick has finished`, 409);
        // The control file goes first and the definition record second: from then on the directory reads as incomplete, never as a loop.
        for (const file of ["loop.json", "definition.json", "profile.json"] as const) await unlink(path.join(directory, file)).catch((error: unknown) => { if (errno(error) !== "ENOENT") throw error; });
        await strayTemporaries(directory);
        const stateKept = await lstat(path.join(directory, "state.json")).then(() => true, () => false);
        // state.json stays, so a loop added again does not reuse a generation; a directory with nothing else in it goes.
        await rmdir(directory).catch(() => undefined);
        return { name, removed: true as const, stateKept };
      });
    },
  };
}

/**
 * The task.yaml text for a loop's submission: graph, an optional config, the grants, the toolchains and the request, written so that
 * intake reads back exactly these fields. The request is one line of printable text (a control character is refused), and
 * it is quoted or written as a block scalar by `composeTask`; the result is parsed again and must hold the expected
 * fields and nothing else, with the request equal to the input. Never build a task by string concatenation.
 */
export function composeLoopTask(input: { graph: string; request: string; config?: string; repo?: string; grants?: { sourceRepair?: boolean; validatorSubstitution?: boolean }; toolchains?: Record<string, string>; baseSource?: "remote" | "local" }): string {
  const { graph, request, config, repo, grants, toolchains, baseSource } = input;
  if (baseSource !== undefined && baseSource !== "remote" && baseSource !== "local") throw new Refused("baseSource must be remote or local");
  if (baseSource !== undefined && repo === undefined) throw new Refused("baseSource names where a repository's base comes from, and this graph has no repository");
  if (!NAME.test(graph)) throw new Refused(`graph ${JSON.stringify(graph)} is not a plain graph id`);
  if (hasControlCharacter(request)) throw new Refused("the request contains a control character (a newline would let it write task fields)");
  if (config !== undefined && (config === "" || config.trim() !== config || hasControlCharacter(config))) throw new Refused("the config must name one file, as plain text");
  if (repo !== undefined && repo !== TASK_REPOSITORY_LINK) throw new Refused(`the repository must be the task's own link ${JSON.stringify(TASK_REPOSITORY_LINK)}`);
  let text = composeTask(graph, repo, config, { request });
  // The blocks go before `request`, which is last; nothing a candidate supplies is in them.
  const blocks: string[] = [];
  if (grants !== undefined) {
    const lines = ["grants:", ...(["sourceRepair", "validatorSubstitution"] as const).filter((key) => grants[key] !== undefined).map((key) => `  ${key}: ${grants[key] === true}`)];
    if (lines.length > 1) blocks.push(...lines);
  }
  if (toolchains !== undefined) {
    const names = Object.keys(toolchains).sort();
    if (names.length === 0) throw new Refused("toolchains names none");
    for (const name of names) if (!TOOLCHAIN_NAME.test(name) || !isToolchainDeclaration(toolchains[name])) throw new Refused(`toolchain ${JSON.stringify(name)} is not a name with an exact version or from:<file>`);
    blocks.push("toolchains:", ...names.map((name) => `  ${name}: ${toolchains[name]}`));
  }
  if (baseSource !== undefined) blocks.push(`baseSource: ${baseSource}`);
  if (blocks.length > 0) {
    const at = text.indexOf("\nrequest:");
    text = `${text.slice(0, at + 1)}${blocks.join("\n")}\n${text.slice(at + 1)}`;
  }
  const parsed = parseTaskYaml(text);
  const expected: Record<string, unknown> = {
    graph, ...(repo !== undefined ? { repo } : {}), ...(config !== undefined ? { config } : {}), request,
    ...(grants !== undefined && (grants.sourceRepair !== undefined || grants.validatorSubstitution !== undefined) ? { grants: { sourceRepair: grants.sourceRepair ?? false, validatorSubstitution: grants.validatorSubstitution ?? false } } : {}),
    ...(toolchains !== undefined ? { toolchains: sorted(toolchains) } : {}),
    ...(baseSource !== undefined ? { baseSource } : {}),
  };
  const a = parsed as unknown as Record<string, unknown>;
  if (Object.keys(a).sort().join() !== Object.keys(expected).sort().join() || Object.keys(expected).some((key) => JSON.stringify(key === "toolchains" ? sorted(a[key]) : a[key]) !== JSON.stringify(expected[key]))) {
    throw new Refused("the task cannot be written so that intake reads back exactly the graph, repository link, config, grants, toolchains, base source and request given");
  }
  return text;
}

function sorted(value: unknown): unknown {
  return value !== null && typeof value === "object" ? Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1))) : value;
}

/** `hub doctor`'s check of the loops (docs/design-loop.md section 11.1): a warn for each enabled loop whose latest tick was blocked, else a pass when there are enabled loops. */
export function loopChecks(health: LoopsHealth): Array<{ section: "host"; name: string; status: "pass" | "warn"; detail: string; fix?: string }> {
  const blocked = (health.blocked ?? []).map((b) => ({ section: "host" as const, name: "loop blocked", status: "warn" as const, detail: `loop ${b.loop} has been blocked since ${b.at}: ${b.reason}`, fix: `graphloom loop status ${b.loop}; a bundle change is accepted with graphloom loop add <file> --replace, then graphloom loop enable ${b.loop}` }));
  // A held loop starts nothing: loud in the doctor as in `hub status`, until its run succeeds or is canceled (the next tick lifts it) or the operator releases it.
  const held = (health.held ?? []).map((h) => ({ section: "host" as const, name: "loop held", status: "warn" as const, detail: `loop ${h.loop} is held by ${h.subject} (${h.outcome}) and starts nothing`, fix: `graphloom loop status ${h.loop}; graphloom hub inspect <submission>; once the run is dealt with: graphloom loop release ${h.loop}` }));
  // A loop that holds by subject goes on without a blocked run's subject: loud all the same, so a block is never silent.
  const capped = (health.dailyCap ?? []).map((c) => ({ section: "host" as const, name: "daily cap", status: "warn" as const, detail: `loop ${c.loop} skipped ${c.skipped} subject(s) for maxStartsPerDay (${c.startsToday} of ${c.cap} starts today, tick ${c.tickId}); they wait until 00:00 UTC`, fix: `graphloom loop status ${c.loop}; raise the cap or remove maxStartsPerDay from the loop file, then graphloom loop add <file> --replace` }));
  const heldLoops = new Set((health.held ?? []).map((x) => x.loop));
  const subjects = (health.blockedSubjects ?? []).filter((b) => !heldLoops.has(b.loop)).map((b) => ({ section: "host" as const, name: "subject blocked", status: "warn" as const, detail: `loop ${b.loop}: ${b.subject} is blocked (run ${b.runId}) and skipped; the loop goes on with the other subjects`, fix: `graphloom hub inspect ${b.submissionId ?? b.runId}; resume (graphloom hub resume ...) or cancel it, or archive it; graphloom loop status ${b.loop}` }));
  if (blocked.length > 0 || held.length > 0 || subjects.length > 0 || capped.length > 0) return [...blocked, ...held, ...subjects, ...capped];
  return health.enabled > 0 ? [{ section: "host" as const, name: "loops", status: "pass" as const, detail: `${health.enabled} enabled loop${health.enabled === 1 ? "" : "s"}, none blocked` }] : [];
}
