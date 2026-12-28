// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";
import type {
  ConfinementSpec,
  EntryOffer,
  EvidenceRecord,
  ExecutorInputShape,
  GraphDefinition,
  JobSpec,
  OutstandingOperation,
  Receipt,
  RunOutcome,
  StageAttempt,
  StopNeed,
  ValidatorBinding,
} from "@graphloom/sdk";
import type { SupervisorEpisodeRecord } from "@graphloom/supervisor";
import type { IntakePin } from "./intake.js";
import { sweepEvidence } from "./evidence.js";
import { bookBudgetUsage, rebaseBudgetUsage, type BudgetUsage } from "./budget-usage.js";
import { bookRunClock, type RunCostLedger } from "./run-cost.js";
import { withDirectoryLock } from "./lock.js";

export type RunStatus = "running" | "succeeded" | "stopped" | "failed";

/**
 * A remedy the controller or the supervisor host applied without a model
 * decision: what failed, what was done about it, and any wait it charged.
 */
export interface RemedyRecord {
  at: string;
  /** What failed, e.g. `supervisor provider quota`, `executor acme/x failed`, `stalled`. */
  condition: string;
  /** What was done, e.g. `waited 30s and retried the turn`. */
  remedy: string;
  /** The provider's or executor's own message, bounded. */
  detail?: string;
  episodeId?: string;
  /** Milliseconds charged to the run's waitMs budget. */
  waitedMs?: number;
}

/**
 * The stop reason of the controller's own pause after a bounded number of loop
 * steps: nothing failed, and resume continues where the run was.
 */
export const STEP_LIMIT_STOP_REASON = "step limit";

/**
 * The stop reason of the controller's guard against a loop that spends nothing:
 * consecutive steps that charged no finite budget. Retryable; resume starts over.
 */
export const NO_PROGRESS_STOP_REASON = "no-progress loop";

/** Remedy records kept in run state; older ones are dropped. */
export const MAX_REMEDY_RECORDS = 100;

export function recordRemedy(state: DurableRunState, record: Omit<RemedyRecord, "at"> & { at?: string }): DurableRunState {
  const entry: RemedyRecord = { ...record, at: record.at ?? new Date().toISOString() };
  return { ...state, remedies: [...(state.remedies ?? []), entry].slice(-MAX_REMEDY_RECORDS) };
}

export interface PendingDispatch {
  operationId: string;
  generation: number;
  stageId: string;
  job: JobSpec;
  /** `waiting` from admission until the job is handed to the runner (after any `notBefore`); then `pending`. */
  status: "waiting" | "pending" | "completed" | "failed";
  /** Durable pin recorded at admission (before effects). */
  executor?: import("@graphloom/sdk").ExecutorPin;
  /** Model requests the job reserved against the run's agent-invocation budget. */
  modelCalls?: number;
  /** The job starts no earlier than this (an executor asked for a wait before retrying). */
  notBefore?: string;
  /** When the job was last handed to the runner (ISO 8601); an agent job's session records it as its `startedAt`. */
  startedAt?: string;
  /** Session directory given to an agent job, and the session it continues. */
  session?: import("@graphloom/sdk").ExecutorSession;
  /**
   * Set when this dispatch is a controller retry of a failure its executor
   * declared retryable. A retry dropped before it reached the runner (Stop or
   * a crash during its backoff) is queued again on resume, not lost.
   */
  retry?: { attempt: number; limit: number; graphCorrectionTrial: boolean; supervisorWorkDispatch: boolean; origin?: import("@graphloom/sdk").EvidenceOriginBy; reason?: string; timeoutChain?: string };
  /** Who dispatched the job (`EvidenceRecord.origin.by`), fixed at admission so a retry or a resume keeps it. Absent on a dispatch recorded before it was kept. */
  origin?: import("@graphloom/sdk").EvidenceOriginBy;
  /** Set when this dispatch re-runs a requirement's check (`PendingRecheck`); its stage is validated once it settles. */
  recheck?: RecheckRequest & { confined: boolean };
}

/**
 * One job of an admitted `dispatch_batch`, its own operation (`<decision>#<index>`)
 * with the record a single dispatch keeps, until it settles.
 */
export interface PendingBatchEntry extends PendingDispatch {
  index: number;
}

/**
 * A `dispatch_batch` admitted whole and not yet settled in full. Entries leave
 * as they settle, in index order; a job that finished early waits (in memory
 * only) for every earlier index.
 */
export interface PendingBatch {
  /** The decision's operation id, the prefix of every entry's own. */
  decisionId: string;
  stageId: string;
  /** Most jobs run at once: the decision's limit under the runner's maximum. */
  limit: number;
  /** Jobs the batch held, settled or not. */
  size: number;
  entries: PendingBatchEntry[];
}

/** The unsettled operation `operationId` names: the run's single dispatch or an entry of its batch. */
export function pendingRecord(state: DurableRunState, operationId: string): PendingDispatch | undefined {
  if (state.pendingDispatch?.operationId === operationId) return state.pendingDispatch;
  return state.pendingBatch?.entries.find((e) => e.operationId === operationId);
}

/** `state` with the record `pendingRecord` finds replaced by `update` of it. */
export function updatePendingRecord(state: DurableRunState, operationId: string, update: (p: PendingDispatch) => PendingDispatch): DurableRunState {
  if (state.pendingDispatch?.operationId === operationId) return { ...state, pendingDispatch: update(state.pendingDispatch) };
  const batch = state.pendingBatch;
  if (batch === undefined) return state;
  return {
    ...state,
    pendingBatch: { ...batch, entries: batch.entries.map((e) => (e.operationId === operationId ? { ...e, ...update(e), index: e.index } : e)) },
  };
}

/**
 * A settled read-only command job a recheck may run again (docs/design-typescript-core.md §6,
 * "Re-running a check"): the job as admitted, minus its executor digest, which a re-run
 * resolves again against the run's current pins.
 */
export interface CheckJobRecord {
  operationId: string;
  stageId: string;
  job: JobSpec;
  /** Whether it ran confined to the run's scope (a supervisor's job without `hostRepair`); a re-run keeps it. */
  confined: boolean;
  settledAt: string;
  /** The workspace change it ran against. */
  candidateDigest?: string;
  /** The evidence its run recorded. */
  evidenceRefs: string[];
}

/** Most check jobs a run keeps for re-running; older ones are dropped. */
export const MAX_CHECK_JOB_RECORDS = 8;

/** Who asked a requirement's check to run again, and which. */
export interface RecheckRequest {
  requirementId: string;
  stageId: string;
  /** `supervisor`: `validate` with `rerun`; `operator`: `resume --recheck`. */
  by: "supervisor" | "operator";
  /** The check job run again. */
  sourceOperationId: string;
  /** A digest of that job as it is dispatched again: two rechecks of the same job share it. */
  jobKey?: string;
  at: string;
}

/** A recheck queued to run before the graph or the supervisor is asked anything. */
export interface PendingRecheck extends RecheckRequest {
  job: JobSpec;
  confined: boolean;
}

/** What one recheck did: the job it ran and what validating its stage then found. */
export interface RecheckRecord extends RecheckRequest {
  operationId?: string;
  settledAt: string;
  /** `ok`/`failed`: the job's status; `not-run`: it was refused before it ran. */
  job: "ok" | "failed" | "not-run";
  evidenceRefs: string[];
  /** The validation of the stage after the job; absent when the job did not run or its run stopped. */
  validation?: { accepted: boolean; reason: string; requirements?: Array<{ requirementId: string; status: string; reason: string }> };
  /** What could change the outcome when it ran: the candidate plus everything else the check reads (see `recheckEpoch`). */
  basis?: string;
  /** The part of `basis` other than the candidate: plugin version and bytes, generation, host build, environment re-pins, host changes. */
  epoch?: string;
}

/** Most recheck records a run keeps. */
export const MAX_RECHECK_RECORDS = 20;

/** A supervisor-originated job that was allowed to change the host beyond the run's scope. */
export interface HostChangeRecord {
  operationId: string;
  stageId: string;
  executorId?: string;
  at: string;
  /** Why it was unconfined: the grant that allowed it. */
  reason: string;
}

/** Most host-change records a run keeps. */
export const MAX_HOST_CHANGE_RECORDS = 50;

/**
 * An agent session a settled dispatch returned. A later dispatch of the same
 * stage and dispatch key may continue it with `continueFrom`.
 */
export interface AgentSessionRecord {
  operationId: string;
  stageId: string;
  attempt: number;
  generation: number;
  dispatchKey: string;
  executorId: string;
  status: "ok" | "failed" | "conflict";
  /** Executor-defined identity of the saved session inside `sessionDir`. */
  sessionRef: string;
  sessionDir: string;
  continuedFrom?: string;
  /** The job ran out of its wall clock; a continuation tells the agent so. */
  timedOut?: true;
  settledAt: string;
  /** The harness that ran the session, from the session ref's own prefix (`claude-`, `codex-`, `pi-`). */
  harness?: "claude-code" | "codex" | "pi";
  /** The job's own confinement, copied at admission; an opened session runs under the same kind. */
  confinement?: ConfinementSpec;
  /** One line of what the job reported, for the opening note and `session list`. */
  summary?: string;
  /**
   * `operator`: an operator conversation (`graphloom session open`), recorded when the agent exited.
   * Absent: a job's session. A conversation's `operationId` is its record id.
   */
  origin?: "operator";
  /** A conversation's parent: the record id (`operationId`) of the session it forked. */
  parent?: string;
  /**
   * When the session's turn began: a job's dispatch handed to the runner, a conversation's start (ISO 8601).
   * Absent on a job session recorded before it was kept.
   */
  startedAt?: string;
  /** When a conversation's agent exited (`settledAt` is the same moment). */
  endedAt?: string;
  /** The stored transcript's digest and size; `omitted` when it was over the bound and not copied. */
  transcript?: { sha256: string; bytes: number; omitted?: true };
  /** The input context of the transcript's last model call (a conversation's; generic data). */
  contextTokens?: number;
}

/**
 * An executor the run pinned at intake: identity plus the digest of the code
 * it runs. Dispatches carry the digest, and resume checks it still matches.
 */
export interface ExecutorCatalogEntry {
  id: string;
  digest: string;
  /** Package root, module file, or `in-process` the digest covers. */
  source: string;
  /** Present when `source` is a package root that can be copied for repair. */
  entryModule?: string;
  isolation: "sandbox" | "unrestricted" | "in-process";
  builtin: boolean;
  /** The input shape the executor declared at intake, carried as data for the supervisor; never read by the controller. */
  inputShape?: ExecutorInputShape;
  /** Set once a qualified repair of this executor's package is activated; `digest` is then the copy's. */
  repair?: { artifactId: string; root: string; entryModule: string; baseDigest: string };
}

/** An operator re-pin of an executor to its installed bytes, at the generation it took effect. */
/** How the run's supervisor harness was chosen (design-supervisor-harnesses.md §7.3, §7.4). */
export interface SupervisorSelectionRecord {
  /** The pinned harness (`pi`, `claude-code`, `codex`). */
  harness: string;
  /**
   * Which rule chose it: `flag` (`run`/`resume --supervisor`), `operator`
   * (the operator's `select`, or the flat Pi form), `plugin` (the graph's
   * preference), `fallback` (the operator's order), or `binding` (a run
   * started before selection existed, pinned at its first recovery episode).
   */
  source: string;
  /** Why, in the operator's words; `inspect` shows it. */
  reason: string;
  /** The graph's `GraphDefinition.supervisor` as intake read it; opaque here. */
  preference?: GraphDefinition["supervisor"];
  generation: number;
  at: string;
}

/** One `resume --supervisor` move (design-supervisor-harnesses.md §7.4). */
export interface SupervisorTransitionRecord {
  from: string;
  to: string;
  reason: string;
  generation: number;
  at: string;
  /** The `supervisorUpdate` evidence record. */
  evidenceRef: string;
}

/**
 * A toolchain the run's processes get first on `PATH` (docs/design-toolchains.md):
 * the name and exact version the task asked for, and the directory the
 * operator's toolchains config resolved it to. The controller pins and compares
 * these; it never resolves or interprets one.
 */
export interface ToolchainPin {
  name: string;
  version: string;
  dir: string;
  /**
   * Where the version came from when the run declared it as `from:<file>`
   * (docs/design-toolchains.md §2.1): the file and the base commit it was read
   * at. Absent for a literal version and for one an operator moved with
   * `resume --toolchain`.
   */
  source?: ToolchainSource;
}

/** The repository file a toolchain's version was read from, and the commit it was read at. */
export interface ToolchainSource {
  file: string;
  commit: string;
}

/** One operator move of the run's toolchains (`resume --toolchain <name>=<version>`). */
export interface ToolchainTransitionRecord {
  from: ToolchainPin[];
  to: ToolchainPin[];
  generation: number;
  at: string;
}

export interface ExecutorTransitionRecord {
  id: string;
  fromDigest: string;
  toDigest: string;
  /** Where it was served from before and after (absent in records made before location moves were recorded). */
  fromSource?: string;
  toSource?: string;
  generation: number;
  at: string;
}

/**
 * A tool call an agent job made, admitted as a child operation. Recorded
 * before the child runs; settled results are replayed for the same stage
 * attempt and tool-call id instead of running again.
 */
export interface ChildOperationRecord {
  childOperationId: string;
  parentOperationId: string;
  toolCallId: string;
  tool: string;
  stageId: string;
  attempt: number;
  generation: number;
  executor: import("@graphloom/sdk").ExecutorPin;
  effect: import("@graphloom/sdk").ExecutorEffect;
  input: unknown;
  /**
   * `fenced`: settled after the run stopped or the parent ended; not delivered.
   *   Keeps `result` when the child finished, so a retry replays it.
   * `abandoned`: a read interrupted by a crash; the call may run again.
   * `ambiguous`: a write interrupted by a crash or stop; never replayed.
   */
  status: "pending" | "ok" | "failed" | "conflict" | "fenced" | "abandoned" | "ambiguous";
  result?: import("@graphloom/sdk").ToolCallResult;
  admittedAt: string;
  settledAt?: string;
}

/** One executor's declared effect and whether the operator's grants allowed it. */
export interface ExecutorGrant {
  effect: import("@graphloom/sdk").ExecutorEffect;
  granted: boolean;
}

/** The state a final stop depends on, recorded when the run stopped (stop-class.ts). */
/** A question a supervisor stop asked the operator, as recorded with the stop (docs/design-typescript-core.md §19). */
export interface StopQuestion {
  id: string;
  text: string;
  /** When the stop asked it. */
  askedAt: string;
  /** The recovery episode that asked. */
  episodeId?: string;
  /** The run's resume command when it stopped (`RunView.resumeCommand`), opaque: the answer and decline commands start with it. */
  resumeCommand: string;
  /** The operator declined it (`--decline <id>`): the stop is an ordinary final stop now, waiting for nothing. */
  declined?: { at: string; evidenceRef: string };
}

export interface StopMark {
  /** The stop reason it was recorded for; a different current reason ignores it. */
  stopReason?: string;
  activeVersion: string;
  manifestDigest: string;
  entryDigest: string;
  /** The live workspace change when the run stopped. */
  candidateDigest?: string;
  budgets: IntakePin["budgets"];
  /** The GraphLoom build that ran the run when it stopped (product version and commit). */
  hostBuild?: string;
  /**
   * The effects each executor was granted when the run stopped, by executor id
   * (an empty list: declared but withheld). Absent on a mark from before grants
   * were recorded.
   */
  executorGrants?: Record<string, string[]>;
}

/**
 * The installed GraphLoom that owns a run (docs/design-release.md §5.1):
 * its product version and the real path of its tree. A release version is
 * `MAJOR.MINOR.PATCH`; a clone records `<version>-dev[+<sha>]` and its
 * checkout, which no installed version dispatches to.
 */
export interface InstallRecord {
  version: string;
  root: string;
}

/** One state-format step `resume --upgrade` applied, and where it kept the original files. */
export interface StateMigrationRecord {
  from: number;
  to: number;
  /** `<stateDir>/migrations/<from>-<to>`: a copy of the files as they were before this step. */
  backup: string;
  generation: number;
  at: string;
}

/** A run moved from one installed GraphLoom to another with `resume --upgrade`. */
export interface InstallTransitionRecord {
  /** Absent for a run created before ownership was recorded. */
  from?: InstallRecord;
  to: InstallRecord;
  fromStateFormat: number;
  toStateFormat: number;
  generation: number;
  at: string;
}

/** One pinned file the supervisor re-pinned to the digest it has at the pinned base commit. */
export interface EnvironmentRepin {
  path: string;
  /** The digest the declaration pinned. */
  from: string;
  /** The digest observed at the pinned base commit. */
  to: string;
  /** The supervisor's reason. */
  reason: string;
  /** The evidence recording the drift and the checks that passed against the re-pinned declaration. */
  evidenceRefs: string[];
  activeVersion: string;
  episodeId?: string;
  at: string;
}

/** How a visit entered its node (docs/design-graph-topology.md §7.4). */
export type VisitEntry = "start" | "edge" | "carried" | "reenter" | "enter" | "migrated";

/** One entry of a node: kept for good, so the run's history stays acyclic when its walk is not. */
export interface VisitRecord {
  /** 1-based, in the order visits were made. */
  seq: number;
  stageId: string;
  /** The attempt the node ran under in this visit. */
  attempt: number;
  entered: VisitEntry;
  /** The visit it came from: the tail when it was entered. Absent for the first visit. */
  from?: number;
  /** The generation when it was entered. */
  generation: number;
  /** What made it: `intake`, `dispatch`, `validate`, `stop`, `reenter`, `resume`, `activate_repair`, `migration`. */
  operation: string;
  /**
   * How a visit that left the live path ended, e.g. `replaced by reentry of fix`;
   * for a side visit, `routed to X`, `left without receipt` or `closed by activation`.
   */
  ended?: string;
  /**
   * A side visit's settlement (docs/design-graph-topology.md §5.2): the
   * receipts the node's latest validation in this visit minted, one per
   * requirement, and each requirement's validation reason as the validator
   * gave it. The visit is settled while those receipts stay valid.
   */
  settlement?: { receipts: string[]; reasons: Array<{ requirementId: string; reason: string }> };
}

/** One run-end teardown (docs/design-typescript-core.md §20): when, why, and each command's outcome. */
export interface TeardownRecord {
  /** The run's generation when it ran: a resume starts a new one, which owes a teardown again. */
  generation: number;
  trigger: import("@graphloom/sdk").TeardownTrigger;
  at: string;
  status: "ok" | "failed";
  /** The job's summary when it did not finish (an executor failure, a stale identity). */
  summary?: string;
  commands: Array<{ id: string; exitCode: number | null; timedOut?: boolean; spawnError?: string; stderrTail?: string }>;
}

/** One move of a run's base (`DurableRunState.runBase`). */
export interface RunBaseMove {
  from: string;
  to: string;
  source: "remote" | "local" | "task";
  remote?: string;
  branch?: string;
  fetchedAt?: string;
  movedAt: string;
  generation: number;
  /** Files the move left with conflict markers. */
  conflicts: number;
  /** The evidence record of the refresh that moved it. */
  evidenceRef: string;
}

export interface RunBaseState {
  /** The current base commit. */
  commit: string;
  moves: RunBaseMove[];
}

/** A base move journaled before the worktree is touched, so a crash between its git steps is finished, not guessed. */
export interface PendingBaseMove {
  from: string;
  to: string;
  /** The commit the worktree's branch pointed at before the move (the base, or a commit an agent made on it). */
  branchTip: string;
  /** The tree the worktree's index held before (`branchTip`'s), and the merged tree it is updated to. */
  fromTree: string;
  mergedTree: string;
  /** The `run-base-refresh-v1` payload recorded once the move is done. */
  record: import("@graphloom/sdk").BaseRefreshRecord;
}

export interface DurableRunState {
  /** A controller-owned safe scheduling yield, never a graph reason string. */
  managedContinuation?: {
    cause: "provider-cooldown" | "executor-retry" | "transient-provider" | "service-interruption" | "controller-crash";
    notBefore?: string;
    interruptionCommandId?: string;
  };
  runId: string;
  status: RunStatus;
  /**
   * The durable state format (state-migrations/). Absent in runs saved before
   * it was recorded, which are format 1.
   */
  stateFormat?: number;
  /** The GraphLoom that owns the run; absent in runs created before R3 or by a caller that names none. */
  install?: InstallRecord;
  /** Moves to another GraphLoom (`resume --upgrade`), oldest first. */
  installHistory?: InstallTransitionRecord[];
  /** State-format steps applied by `resume --upgrade`, oldest first. */
  stateMigrations?: StateMigrationRecord[];
  stopReason?: string;
  blocker?: string;
  /** Recorded evidence the stop cites, such as the failing validation of an opaque gate. */
  stopEvidenceRefs?: string[];
  /**
   * A succeeded run's plugin-defined outcome (`StopSpec.outcome`, such as
   * `skipped`) and its result, the completing stop's blocker. Recorded
   * opaquely; absent for a plain success and for any run that is not succeeded.
   */
  outcome?: RunOutcome;
  /**
   * How the graph or supervisor classified its own stop (`StopSpec.retryable`,
   * default retryable). Absent when the controller stopped the run: its own
   * reasons are classified by stop-class.ts. Cleared when the run runs again.
   */
  stopClass?: {
    by: "graph" | "supervisor";
    retryable: boolean;
    /** The stop reason it classifies; a different current reason ignores it. */
    reason?: string;
    /** The question a supervisor stop asked the operator (questions.ts; docs §19): the stop waits for its answer. */
    question?: StopQuestion;
    /** What only the operator controls, as the stop declared it (`StopSpec.needs`); the stop asks no question. */
    needs?: StopNeed;
    /**
     * The stop repeats the blocker the operator already answered (docs/design-typescript-core.md §8.1): a loop, so a possible
     * defect. It asks no question again. `questionId` and `answerRef` name the answer it repeats.
     */
    loop?: { questionId: string; answerRef: string };
  };
  /**
   * What a final stop depends on, as it was when the run stopped: a resume
   * surfaces the same blocker until one of these changes (stop-class.ts).
   * Absent in runs that stopped before it existed; they are retried.
   */
  stopMark?: StopMark;
  /**
   * The latest run-end teardown (docs/design-typescript-core.md §20) and what it did; absent before one ran.
   * Owed while the graph declares one and no `ok` record exists for the current generation (teardown.ts).
   */
  teardown?: TeardownRecord;
  /**
   * The question a supervisor stop asked, kept while a resume's preflight stopped the run on
   * something else (a pin or worktree mismatch), so it can still be answered (docs §19). Cleared
   * once the run runs again, or when the question is answered or declined.
   */
  pendingQuestion?: import("./questions.js").OpenQuestion;
  /**
   * The GraphLoom build (product version and commit) the controller ran on last,
   * from `RunRequest.hostBuild` / `ResumeRequest.hostBuild`. A fix to GraphLoom
   * itself (its runner, confinement or controller) is a change a final stop
   * depends on.
   */
  hostBuild?: string;
  /** The operator's latest resume, shown to the graph as `RunView.resume`. Absent until the first resume. */
  lastResume?: import("@graphloom/sdk").ResumeView;
  generation: number;
  stateRevision: number;
  activeVersion: string;
  mode: "normal" | "recovery";
  current: StageAttempt;
  /**
   * The live path (docs/design-graph-topology.md §4.1): the sequence numbers
   * of `visits` from a visit of the start node to the tail, no node twice.
   * Every run written in state format 3 carries it; a state without it reads
   * as the path traversal.ts derives (the format 2 migrator's rule).
   */
  path?: number[];
  /** Every visit of a node, oldest first; appended, never removed (§7.4). */
  visits?: VisitRecord[];
  /** The open side visit of a supervisor-only node, by sequence number; never set before supervisor-only nodes. */
  sideVisit?: number;
  receipts: Receipt[];
  evidence: EvidenceRecord[];
  outstanding: OutstandingOperation[];
  pendingDispatch?: PendingDispatch;
  /** A `dispatch_batch` in flight; never together with `pendingDispatch`. */
  pendingBatch?: PendingBatch;
  childOperations?: ChildOperationRecord[];
  agentSessions?: AgentSessionRecord[];
  /** Executors pinned at intake (absent for runs whose runner cannot describe its executors). */
  executorCatalog?: ExecutorCatalogEntry[];
  /**
   * The effect each executor declares and whether the operator's grants allowed it,
   * as the runner reported it when the run last started or resumed. Not pinned: a
   * grant is the operator's to change between resumes.
   */
  executorGrants?: Record<string, ExecutorGrant>;
  /** Executors the operator moved onto installed code with `resume --update-executors`, oldest first. */
  executorTransitions?: ExecutorTransitionRecord[];
  /** The toolchains pinned at intake (docs/design-toolchains.md); absent when the task declared none. */
  toolchains?: ToolchainPin[];
  /** Operator moves of the run's toolchains (`resume --toolchain`), oldest first. */
  toolchainTransitions?: ToolchainTransitionRecord[];
  /**
   * Jobs the supervisor ran with the operator's `hostRepair` grant, outside the
   * run's confinement, oldest first (bounded). Recorded before the job starts.
   */
  hostChanges?: HostChangeRecord[];
  /** Earliest time each executor may run again, from a failure's retry timing. */
  executorRetryAt?: Record<string, string>;
  /** A recovery episode that opens only once this time has passed (a harness quota reset); cleared when it does. */
  quotaHold?: { until: string };
  /**
   * A job a harness usage limit cut off after possible effects, with no
   * session to continue: a resume must not run the graph (which would replay
   * it) until a supervisor episode settled it or the operator acknowledged it
   * (`resume --reconciled`).
   */
  reconciliationRequired?: { operationId: string; stageId: string; reason: string; since: string };
  /**
   * A failed job its executor declared retryable (`retryLimit`), queued to run
   * again unchanged before the graph or supervisor is asked anything.
   */
  executorRetry?: {
    job: JobSpec;
    /** 1-based retry number this dispatch is. */
    attempt: number;
    limit: number;
    graphCorrectionTrial: boolean;
    supervisorWorkDispatch: boolean;
    /** Who dispatched the failed job, kept for the run again (`EvidenceRecord.origin.by`). */
    origin?: import("@graphloom/sdk").EvidenceOriginBy;
    /** Why the controller runs it again, when not a declared-retryable failure (a timed-out session continued). */
    reason?: string;
    /** The attempt whose timeout-continuation allowance this run shares (see `timeoutContinuations`). */
    timeoutChain?: string;
    /** The recheck this job runs for: the retry settles it, validating the stage once the job ran. */
    recheck?: RecheckRequest & { confined: boolean };
  };
  /** Per `${stageId}:${purpose}:${executorId}`, consecutive retryable failures retried so far. */
  executorRetryCounts?: Record<string, number>;
  /** Settled read-only command jobs a recheck may run again, oldest first (at most MAX_CHECK_JOB_RECORDS). */
  checkJobs?: CheckJobRecord[];
  /** A requirement's check to run again before anything else (`validate` with `rerun`, `resume --recheck`). */
  pendingRecheck?: PendingRecheck;
  /** Rechecks run, oldest first (at most MAX_RECHECK_RECORDS); inspect and watch show them. */
  rechecks?: RecheckRecord[];
  /**
   * Per attempt, agent sessions the controller continued after a timeout that
   * changed the worktree (`JobSpec.timeoutContinuations`). Keyed by the
   * operation id of the attempt's first dispatch, the one the graph or
   * supervisor made; the continuations and controller retries chained from it
   * carry that id (`timeoutChain`) and share its allowance.
   */
  timeoutContinuations?: Record<string, number>;
  /**
   * Deterministic remedies applied without asking the model what to do
   * (design-supervisor-robustness.md §4.3), newest last, bounded.
   */
  remedies?: RemedyRecord[];
  /**
   * Progress mark (escalation.ts) at the last recovery episode's decision,
   * whether the supervisor's or a deterministic remedy's. A `stalled` trigger
   * whose run has progressed past it returns to normal without a model call.
   */
  lastEpisodeMark?: string;
  privateState?: string;
  definition: GraphDefinition;
  validatorBindings: ValidatorBinding[];
  /** What the run has left of each budget; an operator raises one by editing it while the run is stopped. */
  budgets: IntakePin["budgets"];
  /**
   * What the run has used of each budget, booked by saveRunState and re-based
   * on operator edits by loadRunState (budget-usage.ts). Absent in runs saved
   * before it existed; loading one estimates it.
   */
  budgetUsage?: BudgetUsage;
  /**
   * What the run cost (run-cost.ts; docs §10.1): tokens and reported cost per
   * agent job and supervisor turn, operator interventions, and when it last
   * stopped. Absent in runs saved before it existed: their cost is unknown.
   */
  runCost?: RunCostLedger;
  intake: IntakePin;
  /**
   * The run's base after a graph's `refresh_base` moved it (docs/design-typescript-core.md §21): the commit the
   * worktree's branch, the candidate change and every checkout are measured from instead of `intake.pinnedHead`, and
   * every move so far, oldest first. Absent while the base is the one pinned at intake.
   */
  runBase?: RunBaseState;
  /** A base move whose worktree update had begun when the controller last saved: finished, or refused, on resume. */
  pendingBaseMove?: PendingBaseMove;
  worktreePath: string;
  worktreeBranch: string;
  artifactDir: string;
  stateDir: string;
  sourceDirtyBefore: string[];
  evidenceSeq: number;
  receiptSeq: number;
  /** Hash of last Observe workspace snapshot; Validate must match live worktree. */
  workspaceRevision?: string;
  /** Digest of the workspace change after the last job or Observe (see `candidateChange`). */
  candidateDigest?: string;
  /**
   * Set when the files the graph's environment declaration pins no longer
   * match: normal jobs stay blocked until a repair changes the active version
   * or re-pins the drifted files (`environmentRepins`).
   */
  environmentBlock?: { activeVersion: string; reason: string };
  /**
   * Pinned files the supervisor re-pinned (`qualify_repair` target
   * `environment`): each file's declared digest, the digest observed at the
   * pinned base commit, and the evidence that admitted it, oldest first. A
   * declaration a later plugin repair or update describes again keeps them
   * wherever it still declares the replaced digest.
   */
  environmentRepins?: EnvironmentRepin[];
  /**
   * Probes the supervisor has run in its current recovery episode, so a proposal
   * may cite one across turns of the episode and after a resume. Replaced when
   * a new episode runs its first probe; never counted in `stateRevision`.
   */
  probeLog?: {
    episodeId: string;
    /** Probes that ran. */
    ids: string[];
    /** Probes started, run or not: the episode cap counts these. */
    attempts: number;
    /**
     * What each probe that ran found, bounded (see inspection.ts), so a
     * proposal citing a probe id carries its result to whoever judges it,
     * such as the independent repair reviewer. Only the latest are kept.
     */
    results?: Record<string, ProbeRecord>;
  };
  /** Last successful work-purpose dispatch; used for separate-reviewer checks. */
  lastWorkOperationId?: string;
  /**
   * The supervisor's memory across recovery episodes (case-file.ts): verified
   * facts, refuted claims, settled attempts, open questions. Absent in runs
   * that never recorded one. (Older runs may also carry a
   * `resumedSinceLastDecision` flag; it is no longer read: every episode, and
   * the first one after resume, starts a fresh supervisor session instead.)
   */
  caseFile?: import("@graphloom/sdk").CaseFile;
  /** Last id number given to a case-file fact or refutation. */
  caseFileSeq?: number;
  /** Per stage, whether a work-purpose dispatch has ever been admitted for it. Never cleared. */
  workDispatched?: Record<string, true>;
  /**
   * Per stage, a graph-authored correction-eligible work dispatch has settled
   * (succeeded or failed) and is awaiting the next validation of that stage
   * to learn whether it resolved anything. Set in applyDispatchResult,
   * consumed (and cleared) by the next validate of that stage.
   */
  correctionPendingTrial?: Record<string, true>;
  /**
   * Normal-mode graph decisions (by action hash) made since the progress mark
   * last changed. A decision made twice without progress starts recovery.
   */
  noProgress?: { mark: string; counts: Record<string, number> };
  /**
   * Per stage: key presence means an unresolved correction streak is open
   * since that stage's last upstream acceptance or supervisor-authorized
   * trial; the value counts trials confirmed-unresolved within it. Settles
   * (key deleted, along with any `handoff` entry) when the stage's target
   * requirement next validates passing, or when a supervisor work dispatch
   * for that stage settles regardless of outcome.
   */
  correctionTrials?: Record<string, number>;
  /** Per stage: the correction-limit handoff the supervisor must clear. */
  handoff?: Record<string, import("@graphloom/sdk").CorrectionHandoff>;
  /**
   * Supervisor proposals (by trigger code, stage, action type, and action
   * spec hash) made since the progress mark last changed. Persists across
   * resume and mode transitions; only progress or acceptance clears it.
   */
  repeatedProposals?: { mark: string; entries: Record<string, import("@graphloom/sdk").SupervisorRepeatEntry> };
  /**
   * Stages reenter() opened that have not yet had a work-purpose dispatch
   * settle in the current attempt. Set unconditionally by reenter, regardless
   * of whether any receipt actually invalidates; cleared on settlement, not
   * on receipt validity, so stage-selection can tell "this stage's execution
   * needs another attempt" apart from "its evidence went stale."
   */
  openAttempt?: Record<string, boolean>;
  /**
   * Per stage, the highest attempt number it has run under. A stage that is
   * re-opened (reentry, or invalidation sending the run back to it) takes the
   * next number even when the run arrives from another stage, so a plugin
   * that tells a fresh attempt by its number sees the change. Absent in runs
   * saved before it existed; see nextStageAttempt for the fallback.
   */
  stageAttempts?: Record<string, number>;
  /**
   * Per stage, dispatches settled since its last receipt (agent dispatches
   * counted separately from the total of every kind). Reset to `{agent: 0,
   * total: 0, since: <now>}` when admit.ts mints a receipt for that stage.
   * Independent of any plugin evidence lookup — unlike a plugin's own round
   * cap, which reads the plugin's ledger and can be fooled by the same
   * mismatch it exists to catch. See docs/design-agent-contract-robustness.md §4.6.
   */
  dispatchesSinceReceipt?: Record<string, { agent: number; total: number; since: string }>;
  /**
   * Per `${stageId}:${purpose}`, consecutive agent results recorded with
   * `contract.status: "invalid"`. Reset to 0 by a valid or repaired result
   * for the same key; never by an unrelated job. See §4.5(b).
   */
  contractViolationStreak?: Record<string, number>;
  /**
   * Per stage, model calls reserved (children.ts's reserveModelCall) by jobs
   * dispatched for it. Never reset — the §4.7 pacing check compares a
   * stage's running total against the run's whole agent budget.
   */
  agentInvocationsByStage?: Record<string, number>;
  /** Recorded active-version transitions (intake + generation fences). */
  versionHistory: VersionRecord[];
  /** Active recovery episode when mode is recovery. */
  recoveryEpisodeId?: string;
  /** Why the controller entered the current recovery episode. */
  recoveryTrigger?: {
    code: string;
    message: string;
    /** Recorded evidence the escalation cited. */
    evidenceRefs?: string[];
    /** The supervisor-only nodes the graph's handover offered (docs/design-graph-topology.md §5.6); only a `supervise` trigger has them. */
    offers?: EntryOffer[];
  };
  /**
   * The supervisor harness the run is pinned to, and why
   * (design-supervisor-harnesses.md §7.4). Recorded at intake from the
   * composition root's selection; a run started before selection existed gets
   * one at its next resume. Only `resume --supervisor` changes it, as a
   * transition. The controller stores the plugin's preference as given and
   * never interprets it.
   */
  supervisorSelection?: SupervisorSelectionRecord;
  /** Operator moves of the run's supervisor to another harness (`resume --supervisor`), oldest first. */
  supervisorTransitions?: SupervisorTransitionRecord[];
  /**
   * Durable supervisor session identity (harness, session file, active model).
   * On resume, when no supervisor is supplied, the controller restores from
   * this binding through ResumeRequest.restoreSupervisor.
   */
  supervisorBinding?: {
    sessionId: string;
    sessionFile?: string;
    provider: string;
    modelId: string;
    switchJournal: Array<{
      at: string;
      from: { provider: string; modelId: string };
      to: { provider: string; modelId: string };
      reason: string;
      status: "intent" | "committed" | "failed";
      error?: string;
    }>;
    configuredModels?: Array<{ provider: string; modelId: string }>;
    /**
     * The supervisor harness the run is pinned to (`pi`, `claude-code`,
     * `codex`). A binding recorded before harnesses existed has none and
     * reads as `pi`.
     */
    harness?: string;
  };
  /**
   * The supervisor's last proposal and the run as it stood when it was taken.
   * The next recovery prompt opens with what changed since (the settlement).
   */
  supervisorMark?: SupervisorMark;
  /** Supervisor turns that ended without an admitted proposal, newest last (bounded). */
  supervisorOutcomes?: SupervisorOutcomeRecord[];
  /**
   * One record per supervisor decide() call: its input, the tool calls and
   * results, the proposal and the admission outcome (see @graphloom/supervisor
   * episode.ts). Newest last, bounded in count and in each record's size; the
   * input of a replay (`replayEpisodes`).
   */
  supervisorEpisodes?: SupervisorEpisodeRecord[];
  /** Isolated repair candidates for this run (never the live install). */
  repairCandidates?: import("./repair.js").QualifiedRepairArtifact[];
  /** Crash-safe activation journal; cleared after successful switch. */
  activationIntent?: {
    artifactId: string;
    fromVersion: string;
    toVersion: string;
    generation: number;
    at: string;
    status: "intent" | "committed" | "aborted";
  };
}

export interface SupervisorMark {
  action: string;
  reason: string;
  episodeId?: string;
  stageId: string;
  attempt: number;
  generation: number;
  evidenceRefs: string[];
  receiptIds: string[];
  candidates: Record<string, string>;
  /** Outcomes the controller recorded directly, such as a refused model switch. */
  notes: string[];
  /** Set when this proposal repeated an earlier one with no progress since. */
  repeat?: { count: number; triggerCode: string };
  /** The recovery trigger the proposal answered. */
  triggerCode?: string;
  /** The run's candidate digest when it was taken (`null`: no candidate change yet). */
  candidateDigest?: string | null;
  /** Set once its settlement was written to the case file's attempts. */
  attemptRecorded?: true;
}

/**
 * A supervisor outcome the operator can see. `supervisor_inadmissible`: a turn
 * reached the inadmissible-proposal limit and the controller applied the
 * trigger's safe default. `inadmissible`: a proposal that passed the
 * pre-admission check failed a precondition only admission could see (such as
 * a candidate digest on disk); the run stayed in recovery.
 */
export interface SupervisorOutcomeRecord {
  at: string;
  episodeId?: string;
  triggerCode?: string;
  outcome: "supervisor_inadmissible" | "inadmissible";
  /** Each rejection as `<precondition>: <current value>`, oldest first. */
  rejections: string[];
  /** What the controller did: returned to the graph, stopped, or stayed in recovery. */
  applied: "return" | "stop" | "recovery";
}

export interface VersionRecord {
  activeVersion: string;
  generation: number;
  reason: string;
  at: string;
}

/** The cited refs that name evidence this run recorded, deduplicated in order. */
/** A probe's durable result: the check it ran and what it found. */
export interface ProbeRecord {
  check: "check_validate" | "check_activation" | "check_checkout";
  accepted: boolean;
  reason: string;
  stateRevision: number;
  evaluated?: boolean;
  requirements?: Array<{ requirementId: string; status: string; reason: string }>;
}

export function citedEvidence(state: DurableRunState, refs: readonly string[] | undefined): string[] {
  const known = new Set(state.evidence.map((e) => e.ref));
  return [...new Set((refs ?? []).filter((ref) => known.has(ref)))];
}

/**
 * Persist `state`. Any change in its remaining budgets since it was loaded or
 * created is booked as the controller's own spending (or refund) in
 * `budgetUsage`; an operator who raises a budget edits state.json instead,
 * which loadRunState books as a raise.
 */
export async function saveRunState(input: DurableRunState): Promise<void> {
  // Any evidence record not yet externalized is, and its blobs are on disk, before state.json references them.
  sweepEvidence(input.stateDir, input.evidence);
  const state = bookRunClock(bookBudgetUsage(input));
  await withDirectoryLock(state.stateDir, "state.lock", async () => {
    await mkdir(state.stateDir, { recursive: true });
    const target = path.join(state.stateDir, "state.json");
    const tmp = path.join(state.stateDir, `state.${process.pid}.${randomUUID()}.tmp`);
    const handle = await open(tmp, "w");
    try {
      await handle.writeFile(JSON.stringify(state, null, 2), "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, target);
    // Best-effort sync of the directory entry after rename.
    const dir = await open(state.stateDir, "r");
    try {
      await dir.sync();
    } catch {
      /* some FS do not support directory fsync */
    } finally {
      await dir.close();
    }
  });
}

export async function loadRunState(stateDir: string): Promise<DurableRunState> {
  return withDirectoryLock(stateDir, "state.lock", async () => {
    const raw = await readFile(path.join(stateDir, "state.json"), "utf8");
    return rebaseBudgetUsage(JSON.parse(raw) as DurableRunState);
  });
}

export async function removeStaleTmp(stateDir: string): Promise<void> {
  // no-op helper reserved for cleanup hooks
  void unlink;
}

/**
 * The attempt number a re-opened stage runs under: one past the highest it
 * has run before. A run saved before `stageAttempts` existed falls back to the
 * attempts its agent sessions recorded for the stage, and to the current
 * attempt when the run is still on that stage. A node's visits count too: the
 * start node's first visit runs under attempt 1 before anything records it.
 */
export function nextStageAttempt(state: DurableRunState, stageId: string): number {
  const recorded = state.stageAttempts?.[stageId] ?? 0;
  const fromSessions = Math.max(0, ...(state.agentSessions ?? []).filter((r) => r.stageId === stageId).map((r) => r.attempt));
  const current = state.current.stageId === stageId ? state.current.attempt : 0;
  const visited = Math.max(0, ...(state.visits ?? []).filter((v) => v.stageId === stageId).map((v) => v.attempt));
  return Math.max(recorded, fromSessions, current, visited) + 1;
}
