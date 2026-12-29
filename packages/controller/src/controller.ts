// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { randomUUID } from "node:crypto";
import { access, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { beginManagedCommand, checkManagedCommand, finishManagedCommand, markManagedExecutionStarted, managedCommandApplied, authorizeManagedRun, authorizeManagedStop, authorizeManagedResume, assertManagedRunner, assertAutomaticContinuation, releaseManagedRun, type ManagedRunGrant } from "./managed.js";
import {
  emptyCaseFile,
  RequestRefusedError,
  type BudgetRemaining,
  type GraphDefinition,
  type GraphPlugin,
  type RunOutcome,
  type StageAttempt,
} from "@graphloom/sdk";
import type { Runner } from "@graphloom/runner";
import { dropEndedRunScratch } from "./scratch.js";
import { teardownOwed } from "./teardown.js";
import {
  createChildPluginHost,
  createInProcessPluginHost,
  type PluginHost,
} from "@graphloom/plugin-host";
import type { Supervisor, SupervisorBinding } from "@graphloom/supervisor";
import { bindingHarness, reconcileSupervisorBinding } from "@graphloom/supervisor";
import type { ProposalReviewer } from "./proposal-review.js";
import { readBinding, writeSwitchRequest, type ModelSwitchOrder } from "./supervisor-switch.js";
import { refreshCaseFile } from "./case-file.js";
import {
  activeRepairValidators,
  reconcileRepairJournal,
  type RecreateHostFn,
  type RepairDeps,
} from "./repair-lifecycle.js";
import { admitValidation, assertLiveWorkspaceMatchesEvidence, deliveryDrift, invalidateFromNode, liveCandidateDigest, validationContext } from "./admit.js";
import { invalidateNodes, livePath, nodeAccepted, nodeChanges, nodeComplete, pathIndex, reenterPath, tailOf, topologyChanges, topologyView, withPath } from "./traversal.js";
import type { AdmissionValidator } from "./admit.js";
import { resolveBundleEntry } from "./bundle.js";
import { createHostValidators } from "./host-validators.js";
import { applyApproval, approvalRefusal, pendingApprovals, type ApprovalRequest } from "./approvals.js";
import { queueRecheck, recheckRefusal, recheckRequest, recheckTarget } from "./recheck.js";
import { answerRefusal, applyAnswer, applyQuestionDecline, openQuestion, routeQuestionDecline, type AnswerRequest, type OpenQuestion, type StopTextPayload } from "./questions.js";
import type { RunBase } from "@graphloom/sdk";
import { IntakeError } from "./intake-error.js";
import type { BaseSource } from "./run-base.js";
import { applyGraphDefaultBudgets, intakeTask, manifestRepository, protocolLevelChange, repositoryModeChange, sdkProtocolProblem, taskConfigValue, topologyLevelProblem, type IntakePin } from "./intake.js";
import { assertSafeRunId } from "./ids.js";
import { withDirectoryLock } from "./lock.js";
import { deleteRun, type DeleteReport } from "./delete-run.js";
import {
  bumpGeneration,
  completeBaseMove,
  ensureArtifactDir,
  boundText,
  initialState,
  QUOTA_RECONCILE_STOP_REASON,
  runNormalLoop,
} from "./loop.js";
import { sanitizedPluginEnv } from "./plugin-env.js";
import { evidenceReaderFor, evidenceStoreDir, hydrateOne, validatorInput } from "./evidence.js";
import { assertPinnedBundleUnchanged, readInstalledBundlePin } from "./pin.js";
import { createPrivateRepository, PRIVATE_REPOSITORY_DIRECTORY } from "./private-repository.js";
import {
  claimRunOwner,
  clearOwnerClaim,
  isClaimStale,
  readOwnerClaim,
  reapOwnerProcesses,
} from "./owner.js";
import { hasUnsettledDispatch, reconcilePendingDispatch } from "./reconcile.js";
import { reconcileChildOperations } from "./children.js";
import { wipeAgentSessions } from "./agent-sessions.js";
import { applyExecutorRepin, currentExecutorGrants, diagnoseEntryChanged, pinExecutorCatalog, verifyExecutorCatalog, type ExecutorRepin } from "./executor-catalog.js";
import {
  getSession,
  registerSession,
  reapSession,
  type ActiveSession,
} from "./sessions.js";
import {
  clearStopRequest,
  hasStopRequest,
  writeStopRequest,
} from "./stop-request.js";
import {
  loadRunState,
  nextStageAttempt,
  recordRemedy,
  saveRunState,
  type DurableRunState,
  type RemedyRecord,
  type RecheckRecord,
  type RecheckRequest,
  type HostChangeRecord,
  type RunStatus,
  type SupervisorOutcomeRecord,
  type ExecutorCatalogEntry,
  type ExecutorTransitionRecord,
  type InstallRecord,
  type InstallTransitionRecord,
  type StateMigrationRecord,
  type SupervisorSelectionRecord,
  type SupervisorTransitionRecord,
  type ToolchainPin,
  type ToolchainTransitionRecord,
  type VersionRecord,
  type VisitRecord,
  type TeardownRecord,
  type RunBaseState,
} from "./state.js";
import { intakeToolchains, resumeToolchains, type ToolchainRequest } from "./toolchains.js";
import { bookIntervention, type InterventionKind } from "./run-cost.js";
import { returnToGraphOnResume } from "./resume-recovery.js";
import {
  applySupervisorPin,
  selectionRecord,
  supervisorMoved,
  type SupervisorPinRequest,
  type SupervisorSelectionChoice,
} from "./supervisor-pin.js";
import { CURRENT_STATE_FORMAT, STATE_FORMATS, stateFormatOf, type StateFormatRegistry } from "./state-migrations/index.js";
import { withEnvironmentRepins } from "./environment.js";
import { upgradeRun, type UpgradeRequest } from "./upgrade.js";
import { classifyStop, decideResume, FINAL_STOP_HELD_REMEDY, resumeView, stopMarkOf } from "./stop-class.js";
import {
  assertWorktreeMatches,
  createRunWorktree,
  scanSourceDirtyPaths,
  type SourceScan,
} from "./worktree.js";

/** Where a supervisor's transcripts live, and the logical session it continues on another harness. */
export interface SupervisorFactoryContext {
  runId: string;
  stateDir: string;
  /**
   * Set when the run's pin moved to another harness (`resume --supervisor`):
   * the new harness continues this logical session id and switch journal
   * (design-supervisor-harnesses.md §7.4) instead of starting a new one.
   */
  continueSession?: { sessionId: string; switchJournal: NonNullable<DurableRunState["supervisorBinding"]>["switchJournal"] };
}

export type SupervisorFactory = (ctx: SupervisorFactoryContext) => Promise<Supervisor>;

/** The composition root's supervisor for a new run (`RunRequest.selectSupervisor`). */
export interface SupervisorChoice {
  /** Pinned at intake as the run's `supervisorSelection`. */
  selection: SupervisorSelectionChoice;
  supervisorFactory: SupervisorFactory;
  /** The repair hooks for the same harness (§7.5); replace `RunRequest.repair`. */
  repair?: RepairDeps;
}

export interface RunRequest {
  managed?: ManagedRunGrant;
  /**
   * The GraphLoom build running this controller (product version and commit, as
   * `graphloom version` prints it). Recorded on the run; a final stop depends on
   * it, so a resume on a different build may run again.
   */
  hostBuild?: string;
  taskPath: string;
  runner: Runner;
  /**
   * Optional validators. When omitted with a child host, evaluate runs in the
   * plugin child. Required when using an in-process host that cannot evaluate.
   */
  validators?: Record<string, AdmissionValidator>;
  /**
   * Scripted/CI seam: wrapped in an in-process PluginHost.
   * When omitted (and `host` omitted), the controller loads the pinned
   * bundle in an isolated child process.
   */
  plugin?: GraphPlugin;
  /** Optional pre-built host; when set, overrides plugin/child loading. */
  host?: PluginHost;
  /**
   * Recovery decision owner for Supervise / host crash containment.
   * Scripted in CI; Pi-backed sessions in live runs.
   * One session identity is reused for every repair round in the run.
   */
  supervisor?: Supervisor;
  /**
   * Create the run's supervisor once the run id and state directory exist, so
   * its session transcript lives with the run. Ignored when `supervisor` is set.
   */
  supervisorFactory?: SupervisorFactory;
  /**
   * Resolve the run's supervisor harness once the plugin has described its
   * preference (`GraphDefinition.supervisor`, passed as given; design-supervisor-harnesses.md
   * §7.3), before any run state exists: a throw refuses the run. The
   * choice's selection is pinned at intake, and its factory and repair hooks
   * replace `supervisorFactory` and `repair`. Undefined: the run has no
   * supervisor. Ignored when `supervisor` is set.
   */
  selectSupervisor?: (preference: GraphDefinition["supervisor"]) => Promise<SupervisorChoice | undefined>;
  /** Qualified repair patch author + independent reviewer hooks. */
  repair?: RepairDeps;
  /**
   * Independent reviewer of a supervisor `stop` or validator/executor
   * `qualify_repair`: a refute returns the proposal in-turn, no verdict blocks the run.
   */
  proposalReviewer?: ProposalReviewer;
  /**
   * Replace a dead child host after crash/timeout, or after ActivateRepair.
   * Defaults to spawning a fresh child for controller-owned bundles; pass
   * explicitly for custom hosts. Receives the current intake pin so activation
   * can open the candidate bundle. QualifyRepair also calls it for a throwaway
   * host that describes the candidate, then closes that host.
   */
  recreateHost?: RecreateHostFn;
  /** Directory for durable run state (default: <repo>/graphloom-state). */
  stateRoot?: string;
  runId?: string;
  /**
   * The gate in `run` (docs/design-graph-rehearsal.md §3.5): the CLI's own
   * L0+L1 outcome before this run was intaken, pinned onto the run's own
   * `IntakePin` so `inspect` can show whether (and how) it was rehearsed.
   * The controller does not run the gate itself — a caller that skips this
   * runs un-gated, same as always.
   */
  rehearsalGate?: IntakePin["rehearsalGate"];
  /**
   * Where the task's base came from when the caller resolved it before the task
   * pinned it with `base:` (a hub submission captures it, docs/design-run-hub.md
   * §3.5); recorded on the run when its commit is the pinned head. For a task
   * without `base:`, intake starts from it instead of resolving the base again
   * (`graphloom run` passes the base it read `from:<file>` toolchains at).
   * Absent: intake's own.
   */
  base?: RunBase;
  /** Where a task that names neither `base:` nor `baseSource:` starts: `local` (the clone's HEAD) unless the caller says `remote`. */
  defaultBaseSource?: BaseSource;
  /** Called once the run's id and state directory are durable, before the first job. */
  onRunCreated?: (run: { runId: string; stateDir: string }) => void | Promise<void>;
  /**
   * The task's toolchains as the composition root resolved them (docs/design-toolchains.md),
   * pinned on the run. When given, they must be exactly the task's `toolchains` at its versions.
   */
  toolchains?: ToolchainPin[];
  /** The GraphLoom that owns the run (docs/design-release.md §5.1), recorded in its state. */
  install?: InstallRecord;
  /**
   * A test hook (`rehearse --stop-at`): stop the run as an operator stop once
   * every requirement of this node (by id or name) has a valid receipt, the
   * node is on the live path and not open, before the graph is asked for its
   * next step (docs/design-graph-topology.md §9). A supervisor-only node is refused.
   */
  stopAfterStage?: string;
}

export interface ResumeRequest {
  managed?: ManagedRunGrant;
  /**
   * The GraphLoom build running this controller (product version and commit, as
   * `graphloom version` prints it). Recorded on the run; a final stop depends on
   * it, so a resume on a different build may run again.
   */
  hostBuild?: string;
  /**
   * The operator reconciled the job a harness usage limit cut off after possible effects:
   * the run's graph may run again. Without a supervisor, a resume refuses to otherwise.
   */
  reconciled?: boolean;
  /**
   * The operator's decision on an approval the graph declared
   * (`GraphDefinition.approvals`): recorded as `operator-approval` evidence
   * at the new generation, under the run lock, and counted as something that
   * changed since a final stop, so the stopped run advances to read it.
   */
  approval?: ApprovalRequest;
  /**
   * The operator's answer to the question the run's supervisor stop asked
   * (`--answer <id> --text <answer>`), or a decline of it (docs §19). An
   * answer is recorded as `operator-answer` evidence at the new generation and
   * opens a recovery episode that starts with it; a decline is recorded and
   * leaves the run stopped. A `--decline <id>` given as an approval decline is
   * routed here when the id is the open question's and no declared approval's.
   */
  answer?: AnswerRequest;
  /**
   * `--recheck <requirement>` (docs §6, "Re-running a check"): before the
   * graph or the supervisor is asked anything, run again on the current
   * candidate the read-only command job of the requirement's stage that
   * produced its evidence, then validate the stage. Refused, changing
   * nothing, when the run has no such job to run again. Counts as something
   * that changed since a final stop.
   */
  recheck?: { requirementId: string };
  /** Absolute state directory, or runId under stateRoot. */
  runRef: string;
  runner: Runner;
  validators?: Record<string, AdmissionValidator>;
  plugin?: GraphPlugin;
  host?: PluginHost;
  supervisor?: Supervisor;
  repair?: RepairDeps;
  proposalReviewer?: ProposalReviewer;
  /**
   * When `supervisor` is omitted and durable `supervisorBinding` exists,
   * restore the run's logical supervisor on the harness the binding names
   * (`binding.harness`; absent reads as `pi`). The controller has no default:
   * the composition root passes the restore for the bound harness, and a
   * resume with a binding but no restore refuses rather than guess one.
   */
  restoreSupervisor?: (
    binding: NonNullable<DurableRunState["supervisorBinding"]>,
    ctx: { runId: string; stateDir: string },
  ) => Promise<Supervisor>;
  /**
   * A fresh supervisor when there is no session to restore: the run stopped
   * before its supervisor made a decision, or started without one.
   */
  supervisorFactory?: SupervisorFactory;
  /**
   * The run's supervisor pin (design-supervisor-harnesses.md §7.4), as the
   * composition root resolved it: a selection to record for a run that has
   * none, or `resume --supervisor`'s transition, refused unless its `from` is
   * the run's pin. A transition keeps the logical session id, budgets, case
   * file, and episode records, and records `supervisorTransitions` and a
   * `supervisorUpdate` evidence record.
   */
  supervisorPin?: SupervisorPinRequest;
  recreateHost?: RecreateHostFn;
  stateRoot?: string;
  /**
   * Pin the installed plugin bundle when its bytes changed since the run
   * started. Refused unless the graph keeps its stages, requirements,
   * validator bindings and private-state schema. Adopts the updated
   * environment declaration and rechecks accepted receipts with the updated
   * validators.
   */
  updatePlugin?: boolean;
  /**
   * Pin the installed executors whose bytes changed since the run started,
   * recording each old -> new digest. Refused for an executor that is no
   * longer installed, whose isolation or built-in status changed, or whose
   * active repair the installed bytes moved past. Accepted receipts and
   * evidence are not changed.
   */
  updateExecutors?: boolean;
  /**
   * The run's toolchains as the composition root resolved them for this resume
   * (docs/design-toolchains.md). A difference from the pin stops the run
   * (`toolchain pin mismatch`) unless `moved` names it as the operator's move, which
   * is recorded in `toolchainTransitions`. Absent: the pins are not checked.
   */
  toolchains?: ToolchainRequest;
  /**
   * `resume --upgrade` (docs/design-release.md §5.2): move the stopped run to
   * this GraphLoom first, migrating its state format and re-pinning its
   * executors. Refused, with the run unchanged, on a downgrade, a major
   * crossing, an unknown format, a missing migrator, an unsettled repair, a
   * plugin protocol change without `updatePlugin`, or an executor re-pin the
   * update would refuse.
   */
  upgrade?: UpgradeRequest;
  /** The state formats this controller writes and migrates (tests); defaults to the release's own. */
  stateFormats?: StateFormatRegistry;
}

/**
 * What an operator's resume carried, as intervention kinds for the run's cost
 * ledger (run-cost.ts): each remedy it applied, or `resume` for one that
 * carried none. An automatic managed continuation is not the operator's.
 */
function operatorRemedies(
  request: ResumeRequest,
  applied: { toolchainsMoved?: boolean; answered?: boolean; reconciled?: boolean } = {},
): InterventionKind[] {
  const kinds: InterventionKind[] = [];
  if (request.upgrade !== undefined) kinds.push("upgrade");
  if (request.updatePlugin === true) kinds.push("update-plugin");
  if (request.updateExecutors === true) kinds.push("update-executors");
  if (request.supervisorPin?.transition !== undefined) kinds.push("supervisor");
  if (applied.toolchainsMoved === true) kinds.push("toolchain");
  if (applied.reconciled === true) kinds.push("reconciled");
  if (request.approval !== undefined) kinds.push(request.approval.decision === "approve" ? "approve" : "decline");
  if (request.answer?.decision === "decline") kinds.push("decline");
  if (applied.answered === true) kinds.push("answer");
  if (request.recheck !== undefined) kinds.push("recheck");
  if (kinds.length === 0 && request.managed?.automatic !== true) kinds.push("resume");
  return kinds;
}

export interface RunReport {
  runId: string;
  status: RunStatus;
  stopReason?: string;
  blocker?: string;
  /** The stop's class (docs §8): retryable, so a resume runs the graph again, or final, so a resume surfaces the same blocker until something it depends on changes (the operator's own stop is final, and the resume answers it). */
  stopRetryable?: boolean;
  /** Recorded evidence the stop cites. */
  stopEvidenceRefs?: string[];
  /** A succeeded run's plugin-defined outcome (`StopSpec.outcome`, such as `skipped`) and its result; its status reads `succeeded (<label>)`. */
  outcome?: RunOutcome;
  /** The question the run's stop waits on, with the commands that answer and decline it (docs §19). */
  openQuestion?: OpenQuestion;
  /** The declared approvals the stop's blocker names, as declared: what `--approve <id> --input <name>=<value>` takes (docs §17). */
  pendingApprovals?: import("@graphloom/sdk").ApprovalDeclaration[];
  receipts: DurableRunState["receipts"];
  evidence: DurableRunState["evidence"];
  generation: number;
  worktreePath: string;
  pinnedHead: string;
  bundlePath: string;
  sourceDirtyBefore: string[];
  sourceDirtyAfter: string[];
  /** Why `sourceDirtyAfter` is empty without a scan: the bounded scan timed out or failed. */
  sourceDirtyAfterSkipped?: string;
  stateDir: string;
  /** The gate in `run` (docs/design-graph-rehearsal.md §3.5): whether (and how) this run was rehearsed before it was intaken. Absent for runs intaken un-gated. */
  rehearsalGate?: IntakePin["rehearsalGate"];
}

export interface InspectReport {
  runId: string;
  /** The latest run-end teardown (docs §20) and what it did; absent before one ran. */
  teardown?: TeardownRecord;
  /** Set while the graph declares a teardown that has not succeeded in the current generation. */
  teardownOwed?: true;
  status: RunStatus;
  mode: "normal" | "recovery";
  /** The nodes in declared order (docs/design-graph-topology.md §8). */
  stages: Array<{
    id: string;
    name: string;
    requirementIds: string[];
    /** Every requirement has a valid receipt. */
    complete: boolean;
    /** Complete, on the live path, and not opened by a reentry since its last validation. */
    accepted: boolean;
    /** Who enters the node: the graph along edges, or only the supervisor. */
    entry: "graph" | "supervisor";
    /** The node's declared visit cap (supervisor-only nodes). */
    maxVisits?: number;
    /** How many times the run entered the node, carried visits included. */
    visits: number;
    onPath: boolean;
  }>;
  /** The run's topology: the declared one, or the implicit chain of a definition without edges (`implicit`). */
  topology: { start: string; terminal: string[]; edges: Array<{ from: string; to: string }>; implicit: boolean };
  /** The live path from the start node, as `node#attempt`; the last is the tail. */
  path: string[];
  /** The live path's last visit, `node#attempt`. */
  tail: string;
  /** The open side visit of a supervisor-only node, `node#attempt`. */
  sideVisit?: string;
  /** Every visit of the run, oldest first: how each node was entered, from where, and how a visit that left the live path ended. */
  visits: VisitRecord[];
  current: StageAttempt;
  /** Validation receipts; a stage is complete when each of its requirements has a valid one. */
  receipts: Array<{ stageId: string; requirementId: string; validatorId: string; valid: boolean; evidenceRefs: string[] }>;
  evidenceRefs: string[];
  budgets: BudgetRemaining;
  versionHistory: VersionRecord[];
  /** Executors the operator re-pinned to installed code (`resume --update-executors`): old -> new digest at the generation it took effect. */
  executorTransitions: ExecutorTransitionRecord[];
  /** The toolchains the run's processes get first on PATH (docs/design-toolchains.md); absent when the task declared none. */
  toolchains?: ToolchainPin[];
  /** Operator moves of the run's toolchains (`resume --toolchain`), oldest first. */
  toolchainTransitions?: ToolchainTransitionRecord[];
  /** The harness the run's supervisor is pinned to, and why (§7.4); absent until something pinned it. */
  supervisorSelection?: SupervisorSelectionRecord;
  /** Operator moves of the supervisor to another harness (`resume --supervisor`), oldest first. */
  supervisorTransitions: SupervisorTransitionRecord[];
  /** The GraphLoom that owns the run; absent for runs created before ownership was recorded. */
  install?: InstallRecord;
  /** The durable state format (1 for runs saved before it was recorded). */
  stateFormat: number;
  /** Moves to another GraphLoom (`resume --upgrade`), oldest first. */
  installHistory: InstallTransitionRecord[];
  /** State-format migrations `resume --upgrade` applied, oldest first. */
  stateMigrations: StateMigrationRecord[];
  /** Supervisor jobs run with the operator's `hostRepair` grant, outside the run's scope, oldest first. */
  hostChanges: HostChangeRecord[];
  activeVersion: string;
  generation: number;
  worktreePath: string;
  stateDir: string;
  stopReason?: string;
  blocker?: string;
  /** The stop's class (docs §8): retryable, so a resume runs the graph again, or final, so a resume surfaces the same blocker until something it depends on changes (the operator's own stop is final, and the resume answers it). */
  stopRetryable?: boolean;
  /** Recorded evidence the stop cites. */
  stopEvidenceRefs?: string[];
  /** A succeeded run's plugin-defined outcome (`StopSpec.outcome`, such as `skipped`) and its result; its status reads `succeeded (<label>)`. */
  outcome?: RunOutcome;
  /** The question the run's stop waits on, with the commands that answer and decline it (docs §19). */
  openQuestion?: OpenQuestion;
  /** The declared approvals the stop's blocker names, as declared: what `--approve <id> --input <name>=<value>` takes (docs §17). */
  pendingApprovals?: import("@graphloom/sdk").ApprovalDeclaration[];
  /** The operator's latest resume, as the graph sees it (`RunView.resume`). */
  lastResume?: import("@graphloom/sdk").ResumeView;
  /** Agent results checked against a declared result contract (§4.1), by outcome and by contract name. */
  contracts: {
    valid: number;
    invalid: number;
    repaired: number;
    byName: Record<string, { valid: number; invalid: number; repaired: number }>;
  };
  /** Per stage, dispatches settled since its last receipt (§4.6). */
  dispatchesSinceReceipt: Record<string, { agent: number; total: number; since: string }>;
  /**
   * The commit the run started from and where it came from (docs/design-run-hub.md §3.5): the remote's default
   * branch fetched at intake, the clone's HEAD, or the task's `base:` (`requested`). Absent for a graph with no
   * repository, and for a run saved before it was recorded whose task names no `base:`.
   */
  base?: RunBase;
  /**
   * Where the run's base stands after a graph's `refresh_base` moved it (docs/design-typescript-core.md §21): the
   * current commit and every move (from, to, remote and branch, when it was fetched and moved, how many files
   * conflicted, the refresh record). Absent while the base is the one pinned at intake.
   */
  runBase?: RunBaseState;
  /** A base move a crash interrupted, which the next resume finishes (§21). */
  pendingBaseMove?: { from: string; to: string };
  /** A stopped run's whole blocker when the recorded one is a summary (it ends `(clipped at ...; full text: evidence <ref> ...)`). */
  stopText?: { ref: string; text: string; truncated?: true };
  /** The task config intake pinned (path and digest; its content stays with the run). */
  config?: { path: string; sha256: string };
  /** Deterministic remedies applied without a model decision (quota waits, compactions, re-asks, retries), newest last. */
  remedies: RemedyRecord[];
  /** Requirement checks run again on request (`validate` with `rerun`, `resume --recheck`), oldest first (docs §6). */
  rechecks: RecheckRecord[];
  /** A recheck queued to run before the graph or the supervisor is asked anything. */
  pendingRecheck?: RecheckRequest;
  /** The checks a recheck could run again now: per requirement, the job of its stage it would run. */
  recheckable: Array<{ requirementId: string; stageId: string; operationId: string; settledAt: string }>;
  /** Supervisor turns that ended without an admitted proposal (#117), such as `supervisor_inadmissible`. */
  supervisorOutcomes: SupervisorOutcomeRecord[];
  /** The supervisor's case file (#120), stale entries included and marked; empty when none was kept. */
  caseFile: import("@graphloom/sdk").CaseFile;
  /** The gate in `run` (docs/design-graph-rehearsal.md §3.5): whether (and how) this run was rehearsed before it was intaken. Absent for runs intaken un-gated. */
  rehearsalGate?: IntakePin["rehearsalGate"];
}

export interface Controller {
  run(request: RunRequest): Promise<RunReport>;
  stop(runRef: string, options?: { stateRoot?: string; managed?: ManagedRunGrant; interruptionId?: string; managedDisconnect?: boolean }): Promise<InspectReport>;
  /**
   * Ask the run's supervisor to continue on another operator-configured model.
   * Applied before the next supervisor prompt, including after resume.
   */
  switchModel(runRef: string, order: ModelSwitchOrder, options?: { stateRoot?: string }): Promise<void>;
  resume(request: ResumeRequest): Promise<RunReport>;
  inspect(runRef: string, options?: { stateRoot?: string }): Promise<InspectReport>;
  /**
   * Delete a stopped or finished run: its worktree, branch, and state
   * directory. Refuses a run a controller is driving, and discards uncommitted
   * changes or branch commits only with `force`.
   */
  /** `teardown`: what runs the run-end teardown the delete owes (docs §20; `DeleteOptions.teardown`). */
  delete(runRef: string, options?: { stateRoot?: string; force?: boolean; teardown?: { runner: Runner } | "skip" }): Promise<DeleteReport>;
  /** @deprecated Prefer resume(); retained for #25 tests. */
  continueAfterRestart(
    stateDir: string,
    deps: Pick<RunRequest, "plugin" | "host" | "runner" | "validators" | "supervisor" | "proposalReviewer">,
  ): Promise<RunReport>;
}

/** Where durable run state lives when a caller names no `stateRoot` of its own. */
export function defaultStateRoot(repoPath: string): string {
  return path.join(repoPath, "graphloom-state");
}

export function createController(): Controller {
  return {
    async run(request: RunRequest): Promise<RunReport> {
      // A graph that works without a repository gets a private one inside the
      // run's state directory, so its path needs the run id; with no state root
      // there is none (intake refuses). It is made below, once the run is authorized.
      const proposedRunId = request.runId ?? randomUUID().slice(0, 12);
      const intaken = await intakeTask(request.taskPath, {
        ...(request.stateRoot !== undefined ? { privateRepository: path.join(request.stateRoot, proposedRunId, PRIVATE_REPOSITORY_DIRECTORY) } : {}),
        ...(request.defaultBaseSource !== undefined ? { defaultBaseSource: request.defaultBaseSource } : {}),
        // A base the caller already resolved for this task (the CLI does, to read a `from:<file>` toolchain at it) is
        // the one intake pins, so the version read and the run's base are the same commit; `base:` still wins.
        ...(request.base !== undefined ? { resolvedBase: request.base } : {}),
      });
      // The caller's record of where the base came from holds only for the commit intake pinned.
      if (request.base !== undefined && intaken.base !== undefined && request.base.commit !== intaken.pinnedHead) {
        throw new IntakeError(`the recorded base ${request.base.commit} is not the commit the task pins (${intaken.pinnedHead})`);
      }
      const taskIntake = request.base !== undefined && intaken.base !== undefined ? { ...intaken, base: structuredClone(request.base) } : intaken;
      const intake = request.rehearsalGate !== undefined ? { ...taskIntake, rehearsalGate: request.rehearsalGate } : taskIntake;
      const runId = assertSafeRunId(proposedRunId);
      const stateRoot = request.stateRoot ?? defaultStateRoot(intake.repoPath);
      return withDirectoryLock(stateRoot, `intake-${runId}.lock`, async () => {
        const intakeDir = path.join(stateRoot, runId);
        if (request.managed !== undefined) {
          await withDirectoryLock(intakeDir, "run.exec.lock", async () => {
            await authorizeManagedRun(intakeDir, request.managed, intake);
            await assertManagedRunner(request.runner, intakeDir);
          });
        } else {
          // Standalone preflight refusals retain their existing no-run-directory behavior.
          await authorizeManagedRun(intakeDir);
        }
        const stateExists = await access(path.join(intakeDir, "state.json")).then(() => true, (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return false;
          throw error;
        });
        const existing = stateExists ? await loadRunState(intakeDir) : undefined;
        if (existing !== undefined) {
          if (request.managed === undefined) throw new Error(`run ${runId} already exists; resume it instead`);
          return toReport(existing, await reportScan(existing));
        }
        const activeVersion = `${intake.bundle.graphId}@${intake.bundle.version}`;

        const host = await openHost({
          intake,
          activeVersion,
          generation: 1,
          stateDir: path.join(stateRoot, runId),
          ...(request.plugin !== undefined ? { plugin: request.plugin } : {}),
          ...(request.host !== undefined ? { host: request.host } : {}),
        });

        const session: ActiveSession = {
          runId,
          stateDir: path.join(stateRoot, runId),
          host,
          stopRequested: false,
        };
        registerSession(session);
        let supervisor = request.supervisor;

        try {
          const described = await host.describe({
            runId,
            operationId: "describe",
            expectedStateRevision: 0,
          });
          if (!described.ok) {
            throw new Error(`plugin describe failed: ${described.observation.message}`);
          }
          const definition = described.value;
          assertDefinitionMatchesPin(definition, intake);
          // A run that declares toolchains (the task's block over the graph's own) never starts without exactly those.
          const toolchains = request.toolchains !== undefined ? intakeToolchains(intake.task, request.toolchains, definition, intake.pinnedHead) : undefined;
          const stopAfter = request.stopAfterStage !== undefined ? stopNodeNamed(definition, request.stopAfterStage) : undefined;
          // Controller defaults < the graph's declared defaultBudgets < task budgets.
          const budgeted = applyGraphDefaultBudgets(intake, definition);
          // §7.3: resolved once the plugin described its preference, before any run state; a refusal refuses the run.
          const choice = supervisor === undefined && request.selectSupervisor !== undefined ? await request.selectSupervisor(definition.supervisor) : undefined;
          const supervisorFactory = choice !== undefined ? choice.supervisorFactory : request.selectSupervisor !== undefined ? undefined : request.supervisorFactory;
          const repair = choice !== undefined ? choice.repair : request.repair;

          const revisionBridge = { current: 0 };
          const validators = resolveValidators(
            request.validators,
            () => session.host,
            definition.defaultValidators.map((b) => b.validatorId),
            {
              runId,
              stateDir: path.join(stateRoot, runId),
              getStateRevision: () => revisionBridge.current,
            },
          );

          if (manifestRepository(intake.bundle.manifestRaw) === "none") await createPrivateRepository(intake.repoPath);
          const sourceDirtyBefore = (await scanSourceDirtyPaths(intake.repoPath, { exclude: [stateRoot] })).paths;
          const { worktreePath, branchName } = await createRunWorktree(
            intake.repoPath,
            runId,
            intake.pinnedHead,
            session.stateDir,
            request.managed !== undefined,
          );

          let state = initialState({
            runId,
            intake: budgeted,
            definition,
            worktreePath,
            worktreeBranch: branchName,
            stateRoot,
            sourceDirtyBefore,
          });
          state = { ...state, stateFormat: CURRENT_STATE_FORMAT, ...(request.install !== undefined ? { install: { ...request.install } } : {}), ...(request.hostBuild !== undefined ? { hostBuild: request.hostBuild } : {}) };
          // §7.4: the harness is pinned at intake.
          if (choice !== undefined) state = { ...state, supervisorSelection: selectionRecord(choice.selection, state) };
          const executorCatalog = await pinExecutorCatalog(request.runner);
          if (executorCatalog !== undefined) state = { ...state, executorCatalog };
          if (toolchains !== undefined) state = { ...state, toolchains };
          const executorGrants = await currentExecutorGrants(request.runner).catch(() => undefined);
          if (executorGrants !== undefined) state = { ...state, executorGrants };
          revisionBridge.current = state.stateRevision;
          session.stateDir = state.stateDir;
          registerSession(session);
          await ensureArtifactDir(state);
          await clearStopRequest(state.stateDir);
          // Own the run before durable state says `running`, so a reader never sees
          // a running run without a live owner claim, however slow startup is.
          await claimRunOwner(state.stateDir);
          await saveRunState(state);
          if (request.managed !== undefined) await markManagedExecutionStarted(state.stateDir);
          await request.onRunCreated?.({ runId, stateDir: state.stateDir });
          if (supervisor === undefined && supervisorFactory !== undefined) {
            supervisor = await supervisorFactory({ runId, stateDir: state.stateDir });
          }

          state = await runNormalLoop(state, {
            host,
            runner: request.runner,
            validators,
            managed: request.managed !== undefined,
            ...(request.managed?.resumeCommand !== undefined ? { resumeCommand: request.managed.resumeCommand } : {}),
            shouldStop: async () =>
              (await sessionStop(session)) ||
              (stopAfter !== undefined && acceptedOnPath(await loadRunState(session.stateDir), stopAfter)),
            revisionBridge,
            ...(supervisor !== undefined ? { supervisor } : {}),
            ...(repair !== undefined ? { repair } : {}),
            ...(request.proposalReviewer !== undefined ? { proposalReviewer: request.proposalReviewer } : {}),
            ...resolveCandidateHost(request),
            ...resolveRecreateHost(session, {
              intake,
              activeVersion,
              generation: host.generation,
              ...(request.plugin !== undefined ? { plugin: request.plugin } : {}),
              ...(request.host !== undefined ? { host: request.host } : {}),
              ...(request.recreateHost !== undefined
                ? { recreateHost: request.recreateHost }
                : {}),
            }),
          });

          // Bounded: the state is final, and the controller must exit whatever the checkout's scan does.
          return toReport(state, await reportScan(state));
        } finally {
          await clearStopRequest(session.stateDir);
          await supervisor?.close?.().catch(() => undefined);
          await reapSession(session);
          await clearOwnerClaim(session.stateDir);
        }
      }, { createDirectory: false });
    },

    async stop(runRef, options): Promise<InspectReport> {
      const stateDir = await resolveStateDir(runRef, options?.stateRoot);
      await authorizeManagedStop(stateDir, options?.managed);
      if ((options?.managedDisconnect === true || options?.interruptionId !== undefined) && options?.managed === undefined) throw new Error("managed disconnect requires current launch grant");
      const stopIntent = await writeStopRequest(stateDir, options?.interruptionId !== undefined ? { interruptionCommandId: options.interruptionId } : options?.managedDisconnect === true ? { managedDisconnect: true } : undefined);

      const session = getSession(stateDir) ?? getSession(runRef);
      if (session) {
        session.stopRequested = true;
        await session.host.close().catch(() => undefined);
      }

      // Cross-process: the owner handles SIGTERM cooperatively so its abort
      // reaches executor children, including detached agent process groups.
      await reapOwnerProcesses(stateDir);
      if (!session) {
        const deadline = Date.now() + 15_000;
        for (;;) {
          const owner = await readOwnerClaim(stateDir);
          if (!owner || isClaimStale(owner)) break;
          if (Date.now() >= deadline) {
            throw new Error("stop requested, but controller cleanup is still pending; ownership retained, retry stop");
          }
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      }

      // Serialize the final stopped write with the owner loop (lock is not held
      // across runner jobs, so this can proceed during an in-flight dispatch).
      return withDirectoryLock(stateDir, "run.exec.lock", async () => {
        let state = await loadRunState(stateDir);
        if (state.status === "running") {
          state = bumpGeneration(
            {
              ...state,
              status: "stopped",
              stopReason: stopIntent.interruptionCommandId !== undefined || stopIntent.managedDisconnect === true ? "managed scheduling yield" : "operator stop",
              blocker: stopIntent.interruptionCommandId !== undefined ? "hub service interruption" : "stop requested",
              ...(stopIntent.interruptionCommandId !== undefined ? { managedContinuation: { cause: "service-interruption" as const, interruptionCommandId: stopIntent.interruptionCommandId } } : stopIntent.managedDisconnect === true ? { managedContinuation: { cause: "controller-crash" as const } } : {}),
            },
            "operator stop",
          );
          await saveRunState(state);
        }
        await clearStopRequest(stateDir);
        // In-process stop can return before a custom runner observes abort.
        // Its loop retains ownership until all execution has actually ended.
        if (!session) await clearOwnerClaim(stateDir);
        return toInspect(state);
      });
    },

    async delete(runRef, options): Promise<DeleteReport> {
      const stateDir = await resolveStateDir(runRef, options?.stateRoot);
      if (getSession(stateDir) || getSession(runRef)) {
        const { runId } = await loadRunState(stateDir);
        throw new Error(`cannot delete run ${runId}: it has an active controller session; stop it first`);
      }
      return deleteRun(stateDir, { force: options?.force === true, ...(options?.teardown !== undefined ? { teardown: options.teardown } : {}) });
    },

    async switchModel(runRef, order, options): Promise<void> {
      const stateDir = await resolveStateDir(runRef, options?.stateRoot);
      const state = await loadRunState(stateDir);
      if (state.status === "succeeded" || state.status === "failed") {
        throw new Error(`cannot switch model: run ${state.runId} is ${state.status}`);
      }
      await writeSwitchRequest(stateDir, order);
    },

    async resume(request: ResumeRequest): Promise<RunReport> {
      if (request.managed?.automatic === true && (request.reconciled === true || request.approval !== undefined || request.answer !== undefined || request.recheck !== undefined || request.upgrade !== undefined || request.updatePlugin === true || request.updateExecutors === true || request.supervisorPin !== undefined || (request.toolchains?.moved?.length ?? 0) > 0)) {
        throw new Error("automatic managed resume cannot apply operator remedies");
      }
      const stateDir = await resolveStateDir(request.runRef, request.stateRoot);
      if (getSession(stateDir) || getSession(request.runRef)) {
        throw new Error("cannot resume: run has an active controller session; stop first");
      }

      await authorizeManagedResume(stateDir, request.managed);
      const stateFormats = request.stateFormats ?? STATE_FORMATS;
      // An upgrade reads the state in its own format, under the lock, before anything loads it as this release's.
      let state: DurableRunState =
        request.upgrade !== undefined ? (undefined as unknown as DurableRunState) : await loadCurrentFormat(stateDir, stateFormats);
      if ((request.approval !== undefined || request.answer !== undefined) && request.upgrade === undefined && (state.status === "succeeded" || state.status === "failed") && !(request.managed?.commandId !== undefined && await managedCommandApplied(stateDir, request.managed.commandId))) {
        throw new RequestRefusedError(request.answer !== undefined ? answerRefusal(state, request.answer)! : approvalRefusal(state, request.approval!)!, "invalid-remedy");
      }
      if (request.recheck !== undefined && request.upgrade === undefined && (state.status === "succeeded" || state.status === "failed") && !(request.managed?.commandId !== undefined && await managedCommandApplied(stateDir, request.managed.commandId))) {
        throw new RequestRefusedError(`run ${state.runId} is ${state.status}: there is nothing to recheck`, "invalid-remedy");
      }
      if (request.upgrade === undefined && (state.status === "succeeded" || state.status === "failed")) {
        // A crash after the finished state was saved can leave them behind.
        await wipeAgentSessions(state);
        // The hub removes a hub run's scratch itself, once its launch drained (§22).
        const owned = async () => { const owner = await readOwnerClaim(stateDir); return owner !== undefined && !isClaimStale(owner); };
        if (request.managed === undefined) await dropEndedRunScratch(stateDir, owned).catch(() => false);
        return toReport(state, await reportScan(state));
      }

      // Claim the run under the exec lock, then release before the loop
      // (which re-acquires the same lock).
      let session: ActiveSession | undefined;
      let restoredSupervisor: Supervisor | undefined;
      // The operator's plugin update is committed only after the updated graph keeps the pinned contract.
      let pluginUpdate: IntakePin["bundle"] | undefined;
      // Whether `--upgrade` re-pinned executors (they then count as updated for the final-stop decision).
      let upgradeRepinned = false;
      let managedCommandStarted = false;
      let reconciliationAcknowledged = false;
      // A managed command the run already applied, retried under its id: its remedies are stripped, and it is no new intervention.
      let commandReplayed = false;
      // The operator's resume in the run's cost ledger (run-cost.ts), booked at whichever save ends it, once.
      const intervention = (s: DurableRunState, applied: Parameters<typeof operatorRemedies>[1] = {}): DurableRunState =>
        commandReplayed ? s : bookIntervention(s, operatorRemedies(request, applied));
      const verifyManagedExecution = async () => {
        // Preflight may await slow cleanup or filesystem reads while the hub revokes the grant.
        await request.managed?.verify();
        if (request.managed !== undefined) await markManagedExecutionStarted(stateDir);
      };
      const beforeManagedMutation = async () => {
        await verifyManagedExecution();
        if (!managedCommandStarted && request.managed?.commandId !== undefined) {
          await beginManagedCommand(stateDir, request.managed.commandId);
          managedCommandStarted = true;
        }
      };
      // A return (not a throw) after the journal was written leaves a durably saved, consistent state:
      // the remedy applied so far is the command's result, so a retry under its ID must not replay it.
      // A throw leaves the record unsettled, as a crash would, for the operator to reconcile.
      const settleManagedCommand = async () => {
        if (managedCommandStarted && request.managed?.commandId !== undefined) await finishManagedCommand(stateDir, request.managed.commandId);
      };
      await withDirectoryLock(stateDir, "run.exec.lock", async () => {
        if (getSession(stateDir) || getSession(request.runRef)) {
          throw new Error("cannot resume: run has an active controller session; stop first");
        }
        const owner = await readOwnerClaim(stateDir);
        if (owner && !isClaimStale(owner)) {
          throw new Error(
            `cannot resume: run owned by live controller pid ${owner.controllerPid}; stop first`,
          );
        }
        await authorizeManagedRun(stateDir, request.managed);
        if (request.managed !== undefined) await assertManagedRunner(request.runner, stateDir);
        if (request.managed?.commandId !== undefined) {
          const command = await checkManagedCommand(stateDir, request.managed.commandId);
          if (command === "applied") {
            commandReplayed = true;
            const { approval: _approval, answer: _answer, recheck: _recheck, reconciled: _reconciled, upgrade: _upgrade, updatePlugin: _plugin, updateExecutors: _executors, supervisorPin: _supervisor, ...withoutRemedy } = request;
            request = withoutRemedy;
          }
        }
        // Verified drainage is preflight for every managed remedy, including an upgrade.
        if (request.managed !== undefined) {
          const cleanup = await releaseManagedRun(request.runner, request.managed.runId, stateDir);
          if (!cleanup.drained) throw new Error(`managed external cleanup pending: ${cleanup.resources.join(", ")}`);
        }
        if (request.upgrade !== undefined) {
          upgradeRepinned = await upgradeRun(stateDir, request.upgrade, {
            runner: request.runner,
            updatePlugin: request.updatePlugin === true,
            stateFormats,
            checkPluginUpdate: (current) => checkPluginUpdate(current, request),
            assertResumable: (current) => assertSupervisorRestorable(request, current),
            // A remedy the resume would refuse after the move is refused before it, so a wrong approval or pin moves nothing.
            checkRemedies: async (current) => {
              // The switch journal settles provider and model only, so the pinned harness judged here is the one the resume judges.
              applySupervisorPin(current, request.supervisorPin);
              const routed = routeQuestionDecline(current, request);
              if (routed.answer !== undefined) {
                const unanswerable = answerRefusal(current, routed.answer);
                if (unanswerable !== undefined) throw new RequestRefusedError(unanswerable, "invalid-remedy");
              }
              if (routed.recheck !== undefined) {
                const unrunnable = recheckRefusal(current, routed.recheck.requirementId, "operator");
                if (unrunnable !== undefined) throw new RequestRefusedError(unrunnable, "invalid-remedy");
              }
              if (routed.approval === undefined) return;
              const problem = approvalRefusal(current, routed.approval);
              if (problem !== undefined) throw new RequestRefusedError(problem, "invalid-remedy");
              // Reads the declared files the way the resume will; the result is discarded.
              await applyApproval(current, routed.approval);
            },
            beforeCommit: beforeManagedMutation,
          });
        }
        state = await loadCurrentFormat(stateDir, stateFormats);
        // `--decline <id>` of the open question rather than of a declared approval (§19).
        request = routeQuestionDecline(state, request);
        if (state.status === "succeeded" || state.status === "failed") {
          // After an upgrade the state was loaded only now: a decision on a finished run is still refused.
          if (request.answer !== undefined) throw new RequestRefusedError(answerRefusal(state, request.answer)!, "invalid-remedy");
          if (request.approval !== undefined) throw new RequestRefusedError(approvalRefusal(state, request.approval)!, "invalid-remedy");
          if (request.recheck !== undefined) throw new RequestRefusedError(`run ${state.runId} is ${state.status}: there is nothing to recheck`, "invalid-remedy");
          return;
        }
        assertAutomaticContinuation(state, request.managed);
        // Refused before anything changes: an undeclared, unavailable or misplaced decision records nothing.
        const approvalProblem = request.approval !== undefined ? approvalRefusal(state, request.approval) : undefined;
        if (approvalProblem !== undefined) throw new RequestRefusedError(approvalProblem, "invalid-remedy");
        // So is an answer to a question the run does not wait on (§19).
        const answerProblem = request.answer !== undefined ? answerRefusal(state, request.answer) : undefined;
        if (answerProblem !== undefined) throw new RequestRefusedError(answerProblem, "invalid-remedy");
        // And a recheck of a requirement whose check the run cannot run again (docs §6, "Re-running a check").
        if (request.recheck !== undefined && request.answer?.decision === "decline") {
          throw new RequestRefusedError("--recheck runs the run again; a decline leaves it stopped: resume once for each", "invalid-remedy");
        }
        const recheckProblem = request.recheck !== undefined ? recheckRefusal(state, request.recheck.requirementId, "operator") : undefined;
        if (recheckProblem !== undefined) throw new RequestRefusedError(recheckProblem, "invalid-remedy");
        // The question being answered and the episode that asked it, as the run stopped.
        const answering = request.answer?.decision === "answer" ? openQuestion(state) : undefined;
        const askingTrigger = state.recoveryTrigger;
        // No controller owns the run now: whatever sandbox a stopped job left behind is stale.
        if (request.managed === undefined) await request.runner.releaseRun?.(state.runId).catch(() => undefined);
        if (request.answer?.decision === "decline") {
          // A declined question leaves the run stopped, final, on the same stop: nothing runs.
          state = intervention(applyQuestionDecline(state, request.answer));
          await beforeManagedMutation();
          await saveRunState(state);
          return;
        }
        // Evidence belongs to the stop being resumed; any stop from here on is a new one.
        // A pre-#120 run may carry `resumedSinceLastDecision`; nothing reads it
        // now, since the supervisor's first episode after resume starts a fresh
        // session and the case file marks what the resume made stale.
        // So are its class and mark (§8): a stop recorded from here on (a
        // preflight mismatch) is a new one, classified on its own, and they come
        // back only if this resume holds the original final stop.
        const heldStop = { stopEvidenceRefs: state.stopEvidenceRefs, stopClass: state.stopClass, stopMark: state.stopMark };
        const {
          stopEvidenceRefs: _staleEvidence,
          stopClass: _staleClass,
          stopMark: _staleMark,
          outcome: _staleOutcome,
          resumedSinceLastDecision: _resumed,
          ...resumable
        } = state as DurableRunState & { resumedSinceLastDecision?: boolean };
        void _staleEvidence;
        void _staleClass;
        void _staleMark;
        void _staleOutcome;
        void _resumed;
        // The question the stop asked outlives a preflight stop below (a pin or worktree mismatch), so the
        // operator can fix that and still answer it; it goes once the run runs again (§19).
        const pending = openQuestion(state);
        state = { ...resumable, ...(pending !== undefined ? { pendingQuestion: pending } : {}) };

        try {
          await assertWorktreeMatches(
            state.intake.repoPath,
            state.worktreePath,
            state.worktreeBranch,
            state.intake.pinnedHead,
          );
        } catch (err) {
          state = {
            ...state,
            status: "stopped",
            stopReason: "worktree mismatch",
            blocker: err instanceof Error ? err.message : String(err),
          };
          state = intervention(state);
          await saveRunState(state);
          return;
        }

        // A move of the run's base a crash interrupted is finished before anything reads the worktree (§21).
        if (state.pendingBaseMove !== undefined) {
          state = await completeBaseMove(state);
          if (state.pendingBaseMove !== undefined) {
            state = intervention(state);
            await saveRunState(state);
            return;
          }
        }

        try {
          if (request.updatePlugin === true) {
            const { graphId, version } = state.intake.bundle;
            if (state.activeVersion !== `${graphId}@${version}`) {
              throw new Error(`an activated repair (${state.activeVersion}) owns this run's plugin; only the installed bundle can be updated`);
            }
            const installed = await readInstalledBundlePin(state.intake.bundle);
            if (installed.manifestDigest !== state.intake.bundle.manifestDigest || installed.entryDigest !== state.intake.bundle.entryDigest) {
              const levelChange = protocolLevelChange(state.intake.bundle.sdkProtocol, installed.sdkProtocol);
              if (levelChange !== undefined) throw new Error(levelChange);
              const repositoryChange = repositoryModeChange(state.intake.bundle.manifestRaw, installed.manifestRaw);
              if (repositoryChange !== undefined) throw new Error(repositoryChange);
              pluginUpdate = installed;
            }
          }
          await assertPinnedBundleUnchanged(pluginUpdate !== undefined ? { ...state.intake, bundle: pluginUpdate } : state.intake);
          // The pinned config must still match its digest; the file on disk is never reread.
          taskConfigValue(state.intake);
        } catch (err) {
          state = {
            ...state,
            status: "stopped",
            stopReason: "pin mismatch",
            blocker: err instanceof Error ? err.message : String(err),
          };
          state = intervention(state);
          await saveRunState(state);
          return;
        }

        const children = reconcileChildOperations(state);
        state = children.state;
        if (!children.settled) {
          state = { ...state, status: "stopped", stopReason: "reconcile required", blocker: children.reason };
          state = intervention(state);
          await saveRunState(state);
          return;
        }
        if (hasUnsettledDispatch(state)) {
          const reconciled = await reconcilePendingDispatch(state);
          state = reconciled.state;
          if (!reconciled.settled) {
            state = {
              ...state,
              status: "stopped",
              stopReason: "reconcile required",
              blocker: reconciled.reason,
            };
            state = intervention(state);
            await saveRunState(state);
            return;
          }
        }

        state = reconcileRepairJournal(state);
        state = await reconcileSwitchJournal(state);
        // After the switch journal settled on the old harness: a transition moves a settled binding.
        const beforeSupervisorPin = state;
        state = applySupervisorPin(state, request.supervisorPin);
        let supervisorPinChanged = state !== beforeSupervisorPin;
        // The run's toolchains (docs/design-toolchains.md): a difference nobody asked for stops it before it runs again.
        const toolchainCheck = resumeToolchains(state, request.toolchains);
        if ("blocker" in toolchainCheck) {
          state = { ...state, status: "stopped", stopReason: "toolchain pin mismatch", blocker: boundText(toolchainCheck.blocker) };
          state = intervention(state);
          if (supervisorPinChanged) await beforeManagedMutation();
          await saveRunState(state);
          return;
        }
        const toolchainsMoved = toolchainCheck.transition !== undefined;
        if (toolchainCheck.transition !== undefined) {
          const { toolchains: _old, ...rest } = state;
          void _old;
          state = {
            ...rest,
            ...(toolchainCheck.pins !== undefined ? { toolchains: toolchainCheck.pins } : {}),
            toolchainTransitions: [...(state.toolchainTransitions ?? []), toolchainCheck.transition],
          };
          // Saved with the rest of this resume, as an operator change is.
          supervisorPinChanged = true;
        }
        state = await reassessAcceptedWorkspace(state);
        // §8: a retryable stop runs again; a final one surfaces the same
        // blocker until something it depends on changed.
        const pluginUpdated = pluginUpdate !== undefined;
        // An executor update that would re-pin something answers a final stop like a plugin update does.
        // One the check refuses runs on too, so the executor pin mismatch naming the executor surfaces instead of the old stop.
        // An upgrade that re-pinned executors already consumed their differences; it lifts a final stop the same way.
        const executorsUpdated =
          upgradeRepinned ||
          (request.updateExecutors === true &&
          (await verifyExecutorCatalog(state, request.runner, true).then(
            (check) => check !== undefined && ("blocker" in check || check.repins.length > 0),
            () => true,
          )));
        // The grants as the runner states them now: an operator may have granted an effect for this resume.
        const executorGrants = await currentExecutorGrants(request.runner).catch(() => undefined);
        if (executorGrants !== undefined) state = { ...state, executorGrants };
        const live = await liveCandidateDigest(state).catch(() => state.candidateDigest);
        const { pendingQuestion: _held, ...unheld } = state;
        void _held;
        const asStopped: DurableRunState = {
          ...unheld,
          ...(heldStop.stopClass !== undefined ? { stopClass: heldStop.stopClass } : {}),
          ...(heldStop.stopMark !== undefined ? { stopMark: heldStop.stopMark } : {}),
        };
        const decided = decideResume(asStopped, {
          pluginUpdated,
          executorsUpdated,
          ...(toolchainsMoved ? { toolchainsUpdated: true } : {}),
          ...(request.approval !== undefined ? { approval: `the operator recorded ${request.approval.decision === "approve" ? "an approval of" : "a decline of"} ${request.approval.approvalId}` } : {}),
          ...(answering !== undefined ? { answer: `the operator answered question ${answering.id}` } : {}),
          ...(request.recheck !== undefined ? { recheck: `the operator asked to run the check of ${request.recheck.requirementId} again` } : {}),
          mark: stopMarkOf(request.hostBuild !== undefined ? { ...state, hostBuild: request.hostBuild } : state, live),
        });
        if (!decided.run) {
          state = recordRemedy(
            { ...asStopped, ...(heldStop.stopEvidenceRefs !== undefined ? { stopEvidenceRefs: heldStop.stopEvidenceRefs } : {}) },
            {
              condition: `resumed after a final stop (${decided.previous.kind}: ${state.stopReason ?? "stopped"})`,
              remedy: FINAL_STOP_HELD_REMEDY,
              ...(state.blocker !== undefined ? { detail: state.blocker.slice(0, 500) } : {}),
            },
          );
          // The operator stepped in, though the stop holds.
          state = intervention(state, { toolchainsMoved });
          if (supervisorPinChanged) await beforeManagedMutation();
          await saveRunState(state);
          return;
        }
        if (decided.lifted !== undefined && decided.previous !== undefined) {
          state = recordRemedy(state, {
            condition: `resumed after a final stop (${decided.previous.kind}: ${state.stopReason ?? "stopped"})`,
            remedy: `ran the graph again: ${decided.lifted}`,
          });
        }
        // Refused before the run is claimed and marked running again.
        assertSupervisorRestorable(request, state);
        if (state.reconciliationRequired !== undefined) {
          const owed = state.reconciliationRequired;
          if (request.reconciled === true) {
            reconciliationAcknowledged = true;
            const { reconciliationRequired: _owed, ...rest } = state;
            void _owed;
            state = recordRemedy(rest, {
              condition: "harness quota hit after possible effects",
              remedy: `the operator reconciled job ${owed.operationId} (stage ${owed.stageId}) and resumed the graph`,
            });
          } else if (request.supervisor === undefined && request.supervisorFactory === undefined && state.supervisorBinding?.sessionFile === undefined) {
            state = {
              ...state,
              status: "stopped",
              stopReason: QUOTA_RECONCILE_STOP_REASON,
              blocker: boundText(`job ${owed.operationId} (stage ${owed.stageId}) may have had effects before the usage limit; reconcile it, then \`${request.managed?.resumeCommand ?? `graphloom resume ${state.runId}`} --reconciled\`: ${owed.reason}`),
            };
            state = intervention(state, { toolchainsMoved });
            if (supervisorPinChanged) await beforeManagedMutation();
            await saveRunState(state);
            return;
          }
        }
        const stopped = state;
        // A trigger recorded before the stop is not current evidence: the
        // graph retries first, and recovery fires afresh if the failure recurs.
        // An answered question goes to the supervisor that asked it (§19); the episode opens below, at the new generation.
        state = answering !== undefined ? state : returnToGraphOnResume(state);
        // The operator's resume restarts the graph, so its replayed decisions are not repeats.
        // The previous stop's reason and blocker are history once the run runs again (lastResume
        // keeps previousStopReason; remedies keep the condition), so they are not shown as current.
        const {
          noProgress: _repeats,
          stopClass: _class,
          stopMark: _mark,
          stopReason: _stopReason,
          blocker: _blocker,
          managedContinuation: _managedContinuation,
          pendingQuestion: _pendingQuestion,
          ...resumed
        } = state;
        void _pendingQuestion;
        void _stopReason;
        void _blocker;
        void _managedContinuation;
        void _repeats;
        void _class;
        void _mark;
        state = bumpGeneration({ ...resumed, status: "running", ...(request.hostBuild !== undefined ? { hostBuild: request.hostBuild } : {}) }, "resume");
        state = {
          ...state,
          lastResume: resumeView(stopped, {
            generation: state.generation,
            pluginUpdated,
            ...(decided.previous !== undefined ? { previous: decided.previous } : {}),
          }),
        };
        // What the operator's resume carried, in the run's cost ledger (an automatic continuation carries nothing).
        state = intervention(state, { toolchainsMoved, answered: answering !== undefined, reconciled: reconciliationAcknowledged });
        // At the new generation: the decision is current evidence for this run of the graph.
        if (request.approval !== undefined) state = await applyApproval(state, request.approval);
        if (answering !== undefined && request.answer !== undefined) state = applyAnswer(state, answering, request.answer, askingTrigger);
        // Queued at the new generation: its job runs before the graph or the supervisor is asked anything.
        if (request.recheck !== undefined) state = queueRecheck(state, request.recheck.requirementId, "operator");
        if (request.approval !== undefined || answering !== undefined || request.recheck !== undefined || supervisorPinChanged || reconciliationAcknowledged) await beforeManagedMutation();
        else await verifyManagedExecution();
        await clearStopRequest(stateDir);
        // Own the run before durable state says `running` again (see `run`).
        await claimRunOwner(stateDir);
        try {
          await saveRunState(state);
        } catch (err) {
          // No later cleanup scope exists yet; a live claim would fence this process's later resumes.
          await clearOwnerClaim(stateDir);
          throw err;
        }

        // Placeholder host until openHost completes after the lock is released.
        session = {
          runId: state.runId,
          stateDir: state.stateDir,
          host: claimPlaceholderHost(state.activeVersion, state.generation),
          stopRequested: false,
        };
        registerSession(session);
      });

      if (state.status !== "running" || !session) {
        await settleManagedCommand();
        return toReport(state, await reportScan(state));
      }

      try {
        const host = await openHost({
          intake: pluginUpdate !== undefined ? { ...state.intake, bundle: pluginUpdate } : state.intake,
          activeVersion: state.activeVersion,
          generation: state.generation,
          stateDir: state.stateDir,
          ...(request.plugin !== undefined ? { plugin: request.plugin } : {}),
          ...(request.host !== undefined ? { host: request.host } : {}),
        });
        session.host = host;

        const described = await host.describe({
          runId: state.runId,
          operationId: "describe-resume",
          expectedStateRevision: state.stateRevision,
        });
        if (!described.ok) {
          state = {
            ...state,
            status: "stopped",
            stopReason: "pin mismatch",
            blocker: `plugin describe failed on resume: ${described.observation.message}`,
          };
          await saveRunState(state);
          await settleManagedCommand();
          return toReport(state, await reportScan(state));
        }
        try {
          assertDefinitionMatchesPin(described.value, pluginUpdate !== undefined ? { ...state.intake, bundle: pluginUpdate } : state.intake);
          assertDefinitionUnchanged(described.value, state.definition, pluginUpdate !== undefined);
          if (pluginUpdate !== undefined && described.value.privateStateSchema !== state.definition.privateStateSchema) {
            // Saved private state was written for the pinned schema.
            throw new Error("plugin privateStateSchema changed since run start");
          }
        } catch (err) {
          state = {
            ...state,
            status: "stopped",
            stopReason: "pin mismatch",
            blocker: err instanceof Error ? err.message : String(err),
          };
          await saveRunState(state);
          await settleManagedCommand();
          return toReport(state, await reportScan(state));
        }
        const executorCheck = await verifyExecutorCatalog(state, request.runner, request.updateExecutors === true).catch(
          (err: unknown) => ({ blocker: `executor catalog unreadable: ${err instanceof Error ? err.message : String(err)}` }),
        );
        if (executorCheck !== undefined && "blocker" in executorCheck) {
          state = { ...state, status: "stopped", stopReason: "executor pin mismatch", blocker: executorCheck.blocker };
          await saveRunState(state);
          await settleManagedCommand();
          return toReport(state, await reportScan(state));
        }
        const executorUpdate: { catalog: ExecutorCatalogEntry[]; repins: ExecutorRepin[] } | undefined = executorCheck;

        // Host-backed validators already evaluate in the active (repaired) bundle;
        // explicit in-process validators must be rebound to the repaired candidate.
        const rehydrated: ReturnType<typeof activeRepairValidators> =
          request.validators !== undefined
            ? activeRepairValidators(state, request.repair)
            : { ok: true };
        if (!rehydrated.ok) {
          state = {
            ...state,
            status: "stopped",
            stopReason: "repair rehydration required",
            blocker: rehydrated.reason,
          };
          await saveRunState(state);
          await settleManagedCommand();
          return toReport(state, await reportScan(state));
        }

        const revisionBridge = { current: state.stateRevision };
        const baseValidators = resolveValidators(
          request.validators,
          () => session!.host,
          state.definition.defaultValidators.map((b) => b.validatorId),
          {
            runId: state.runId,
            stateDir: state.stateDir,
            getStateRevision: () => revisionBridge.current,
          },
        );
        const validators = rehydrated.validators
          ? { ...baseValidators, ...rehydrated.validators }
          : baseValidators;

        if (pluginUpdate !== undefined) {
          // Same stages, requirements and validator bindings, but the validators' code may differ.
          const { environment: _previous, ...pinned } = state.definition;
          void _previous;
          const { environment } = described.value;
          const updated = await recheckReceipts(
            {
              ...state,
              intake: { ...state.intake, bundle: pluginUpdate },
              definition: environment !== undefined ? { ...pinned, environment: withEnvironmentRepins(environment, state.environmentRepins) } : pinned,
            },
            validators,
          );
          const versionNote =
            pluginUpdate.version !== state.intake.bundle.version ? `, version ${state.intake.bundle.version} -> ${pluginUpdate.version}` : "";
          const reason = `operator plugin update: manifest ${state.intake.bundle.manifestDigest.slice(0, 12)} -> ${pluginUpdate.manifestDigest.slice(0, 12)}${versionNote}${updated.note}`;
          // Findings the supervisor made about the old plugin code go stale here.
          state = refreshCaseFile({
            ...updated.state,
            intake: { ...updated.state.intake, bundle: pluginUpdate },
            activeVersion: `${pluginUpdate.graphId}@${pluginUpdate.version}`,
            definition: { ...updated.state.definition, version: pluginUpdate.version },
            versionHistory: [...(state.versionHistory ?? []), { activeVersion: state.activeVersion, generation: state.generation, reason, at: new Date().toISOString() }],
          });
          revisionBridge.current = state.stateRevision;
          await beforeManagedMutation();
          await saveRunState(state);
        }

        if (executorUpdate !== undefined && executorUpdate.repins.length === 0 && diagnoseEntryChanged(state.executorCatalog, executorUpdate.catalog)) {
          // The always-available diagnostic executor follows what the runner serves; no operator re-pin is involved.
          state = { ...state, executorCatalog: executorUpdate.catalog, stateRevision: state.stateRevision + 1 };
          revisionBridge.current = state.stateRevision;
          await beforeManagedMutation();
          await saveRunState(state);
        }
        if (executorUpdate !== undefined && executorUpdate.repins.length > 0) {
          state = applyExecutorRepin(state, executorUpdate.catalog, executorUpdate.repins);
          revisionBridge.current = state.stateRevision;
          await beforeManagedMutation();
          await saveRunState(state);
        }

        const supervisor = await resolveResumeSupervisor(request, state, stateDir);
        if (supervisor && !request.supervisor) {
          restoredSupervisor = supervisor;
        }
        // A restored supervisor runs in a new episode session with its own
        // transcript. Record it before anything (a pending operator model
        // switch) journals against the binding: reconciling a crash reads the
        // transcript the switch actually changed.
        const restoredBinding = supervisor !== undefined ? readBinding(supervisor) : undefined;
        if (restoredBinding !== undefined && state.supervisorBinding !== undefined) {
          state = {
            ...state,
            supervisorBinding: {
              ...state.supervisorBinding,
              sessionId: restoredBinding.sessionId,
              provider: restoredBinding.provider,
              modelId: restoredBinding.modelId,
              ...(restoredBinding.sessionFile !== undefined ? { sessionFile: restoredBinding.sessionFile } : {}),
              ...(restoredBinding.configuredModels !== undefined ? { configuredModels: restoredBinding.configuredModels } : {}),
              ...(restoredBinding.harness !== undefined ? { harness: restoredBinding.harness } : {}),
            },
          };
          await saveRunState(state);
        }

        if (request.managed?.commandId !== undefined) await finishManagedCommand(stateDir, request.managed.commandId);
        state = await runNormalLoop(state, {
          host,
          runner: request.runner,
          validators,
          managed: request.managed !== undefined,
          ...(request.managed?.resumeCommand !== undefined ? { resumeCommand: request.managed.resumeCommand } : {}),
          shouldStop: () => sessionStop(session!),
          revisionBridge,
          ...(supervisor !== undefined ? { supervisor } : {}),
          ...(request.repair !== undefined ? { repair: request.repair } : {}),
          ...(request.proposalReviewer !== undefined ? { proposalReviewer: request.proposalReviewer } : {}),
          ...resolveCandidateHost(request),
          ...resolveRecreateHost(session, {
            intake: state.intake,
            activeVersion: state.activeVersion,
            generation: host.generation,
            ...(request.plugin !== undefined ? { plugin: request.plugin } : {}),
            ...(request.host !== undefined ? { host: request.host } : {}),
            ...(request.recreateHost !== undefined
              ? { recreateHost: request.recreateHost }
              : {}),
          }),
        });
        return toReport(state, await reportScan(state));
      } finally {
        await clearStopRequest(stateDir);
        await request.supervisor?.close?.().catch(() => undefined);
        await restoredSupervisor?.close?.().catch(() => undefined);
        await reapSession(session);
        await clearOwnerClaim(stateDir);
      }
    },

    async inspect(runRef, options): Promise<InspectReport> {
      const stateDir = await resolveStateDir(runRef, options?.stateRoot);
      const state = await loadRunState(stateDir);
      return toInspect(state);
    },

    async continueAfterRestart(stateDir, deps): Promise<RunReport> {
      const resumeReq: ResumeRequest = {
        runRef: stateDir,
        runner: deps.runner,
      };
      if (deps.validators !== undefined) {
        resumeReq.validators = deps.validators;
      }
      if (deps.plugin !== undefined) {
        resumeReq.plugin = deps.plugin;
      }
      if (deps.host !== undefined) {
        resumeReq.host = deps.host;
      }
      if (deps.supervisor !== undefined) {
        resumeReq.supervisor = deps.supervisor;
      }
      if (deps.proposalReviewer !== undefined) {
        resumeReq.proposalReviewer = deps.proposalReviewer;
      }
      return this.resume(resumeReq);
    },
  };
}

/**
 * Sends the run back to `stageId` on the live path, as a resume does when that
 * node's accepted evidence no longer holds (docs/design-graph-topology.md
 * §7.1): its receipts and those of every node after it are invalidated, the
 * path is truncated there with a new visit of the node under its next attempt,
 * and `current` becomes that visit. No correction is charged. Routing state
 * that may assume the invalidated prerequisites is discarded.
 */
function sendBackTo(state: DurableRunState, stageId: string): DurableRunState {
  const attempt = nextStageAttempt(state, stageId);
  const { privateState: _privateState, ...next } = invalidateFromNode(state, stageId);
  void _privateState;
  return reenterPath(
    { ...next, current: { stageId, attempt }, stageAttempts: { ...state.stageAttempts, [stageId]: attempt } },
    stageId,
    attempt,
    "resume",
  );
}

/** The live path's nodes in order, then the graph-entered nodes off it in `stages` order. */
function resumeWalk(state: DurableRunState): { onPath: string[]; offPath: string[] } {
  const onPath = livePath(state).map((v) => v.stageId);
  const on = new Set(onPath);
  return { onPath, offPath: state.definition.stages.filter((s) => s.entry !== "supervisor" && !on.has(s.id)).map((s) => s.id) };
}

/**
 * Accepted evidence survives restart only while its observed inputs still
 * match. The live path is walked in order: the first node whose accepted
 * evidence drifted sends the run back to it (`sendBackTo`). A drifted receipt
 * of a node off the path invalidates its node's receipts and does not move
 * the run. Delivery drift reads the tail.
 */
async function reassessAcceptedWorkspace(state: DurableRunState): Promise<DurableRunState> {
  // The last Observe revision may belong to a later candidate; each receipt is
  // assessed against its own immutable evidence, not that global revision.
  const { workspaceRevision: _revision, ...snapshot } = state;
  void _revision;
  const drifted = async (stageId: string): Promise<boolean> => {
    for (const receipt of state.receipts.filter((r) => r.valid && r.stageId === stageId)) {
      const evidence = receipt.evidenceRefs.map((ref) => state.evidence.find((e) => e.ref === ref));
      const missing = evidence.some((e) => e === undefined);
      const drift = missing || await assertLiveWorkspaceMatchesEvidence(
        snapshot,
        evidence.filter((e) => e !== undefined),
      ).catch(() => "accepted evidence is no longer readable");
      if (drift) return true;
    }
    return false;
  };
  const { onPath, offPath } = resumeWalk(state);
  for (const stageId of onPath) {
    // Resume's generation fence makes historical observations unavailable to
    // validation while preserving them for audit.
    if (await drifted(stageId)) return sendBackTo(snapshot, stageId);
  }
  let next: DurableRunState = state;
  for (const stageId of offPath) {
    if (await drifted(stageId)) next = invalidateNodes(next, new Set([stageId]));
  }
  if ((await deliveryDrift(snapshot)) !== undefined) {
    const { workspaceRevision: _stale, ...fenced } = next;
    void _stale;
    return sendBackTo(fenced, tailOf(fenced).stageId);
  }
  return next;
}

/**
 * Rechecks each accepted receipt with the current validators on the evidence
 * it was accepted on, walking the live path in order: the first one that no
 * longer passes sends the run back to its node (`sendBackTo`). A receipt of a
 * node off the path that no longer passes invalidates its node's receipts
 * without moving the run.
 */
async function recheckReceipts(
  state: DurableRunState,
  validators: Record<string, AdmissionValidator>,
): Promise<{ state: DurableRunState; note: string }> {
  const failing = async (stageId: string): Promise<string | undefined> => {
    for (const receipt of state.receipts.filter((r) => r.valid && r.stageId === stageId)) {
      const requirement = state.definition.requirements.find((r) => r.id === receipt.requirementId);
      const validator = validators[receipt.validatorBinding.validatorId];
      const evidence = receipt.evidenceRefs.map((ref) => state.evidence.find((e) => e.ref === ref));
      let failure: string | undefined;
      if (requirement === undefined || validator === undefined || evidence.some((e) => e === undefined)) {
        failure = "cannot be rechecked";
      } else {
        const result = await Promise.resolve(
          validator.evaluate(
            validatorInput(validator, state.stateDir, {
              requirementId: receipt.requirementId,
              statement: requirement.statement,
              evidence: evidence.filter((e) => e !== undefined),
              candidateFingerprint: receipt.candidateFingerprint,
              ...(receipt.candidateDigest !== undefined ? { candidateDigest: receipt.candidateDigest } : {}),
              ...validationContext(state),
            }),
          ),
        ).catch((err: unknown) => ({ status: "failed" as const, reason: err instanceof Error ? err.message : String(err) }));
        if (result.status !== "passed") failure = `${result.status}: ${result.reason}`;
      }
      if (failure !== undefined) return `${receipt.requirementId} ${failure}`;
    }
    return undefined;
  };
  const { onPath, offPath } = resumeWalk(state);
  for (const stageId of onPath) {
    const failure = await failing(stageId);
    if (failure !== undefined) return { state: sendBackTo(state, stageId), note: `; invalidated from ${stageId}: ${failure}` };
  }
  let next = state;
  let note = "";
  for (const stageId of offPath) {
    const failure = await failing(stageId);
    if (failure === undefined) continue;
    next = invalidateNodes(next, new Set([stageId]));
    note += `; invalidated ${stageId} off the live path: ${failure}`;
  }
  return { state: next, note };
}

function resolveValidators(
  explicit: Record<string, AdmissionValidator> | undefined,
  getHost: () => PluginHost,
  ids: string[],
  ctx: { runId: string; stateDir: string; getStateRevision: () => number },
): Record<string, AdmissionValidator> {
  if (explicit) {
    // Activation swaps validators in place; never mutate the caller's map.
    return { ...explicit };
  }
  if (getHost().evaluate) {
    return createHostValidators(getHost, ids, ctx);
  }
  throw new Error(
    "validators required when the plugin host cannot evaluate (pass validators or use a child host)",
  );
}

async function resolveResumeSupervisor(
  request: ResumeRequest,
  state: DurableRunState,
  stateDir: string,
): Promise<Supervisor | undefined> {
  if (request.supervisor) {
    return request.supervisor;
  }
  const binding = state.supervisorBinding;
  if (!binding?.sessionFile) {
    return request.supervisorFactory?.({ runId: state.runId, stateDir });
  }
  if (supervisorMoved(state)) {
    // §7.4: the pin moved to another harness, which continues the same logical session.
    return request.supervisorFactory?.({
      runId: state.runId,
      stateDir,
      continueSession: { sessionId: binding.sessionId, switchJournal: structuredClone(binding.switchJournal) },
    });
  }
  assertSupervisorRestorable(request, state);
  return request.restoreSupervisor!(binding, { runId: state.runId, stateDir });
}

/**
 * A run with a supervisor binding resumes only with a supervisor or a restore
 * for the bound harness: the controller has none of its own to fall back on.
 */
function assertSupervisorRestorable(request: ResumeRequest, state: DurableRunState): void {
  const binding = state.supervisorBinding;
  if (request.supervisor !== undefined || binding?.sessionFile === undefined) return;
  if (supervisorMoved(state) || request.supervisorPin?.transition !== undefined) {
    // A moved pin starts its new harness (§7.4); a restore of the old binding cannot serve it.
    if (request.supervisorFactory !== undefined) return;
    const to = request.supervisorPin?.transition?.to ?? state.supervisorSelection?.harness;
    throw new Error(`run ${state.runId}'s supervisor moved from ${bindingHarness(binding)} to ${to}, but no supervisorFactory was given to start it there`);
  }
  if (request.restoreSupervisor !== undefined) return;
  throw new Error(
    `run ${state.runId} has a ${bindingHarness(binding)} supervisor binding (session ${binding.sessionId}) but no restoreSupervisor was given to restore it`,
  );
}

function toSupervisorBinding(b: NonNullable<DurableRunState["supervisorBinding"]>): SupervisorBinding {
  return {
    sessionId: b.sessionId,
    sessionFile: b.sessionFile,
    provider: b.provider,
    modelId: b.modelId,
    switchJournal: b.switchJournal,
    ...(b.configuredModels !== undefined ? { configuredModels: b.configuredModels } : {}),
    ...(b.harness !== undefined ? { harness: b.harness } : {}),
  };
}

/** Settle a model switch interrupted by a crash, from the Pi session file. */
async function reconcileSwitchJournal(state: DurableRunState): Promise<DurableRunState> {
  const binding = state.supervisorBinding;
  if (binding === undefined || !binding.switchJournal.some((r) => r.status === "intent")) return state;
  const settled = await reconcileSupervisorBinding(toSupervisorBinding(binding));
  return {
    ...state,
    supervisorBinding: {
      ...binding,
      provider: settled.provider,
      modelId: settled.modelId,
      switchJournal: settled.switchJournal,
    },
  };
}

async function sessionStop(session: ActiveSession): Promise<boolean> {
  return session.stopRequested || (await hasStopRequest(session.stateDir));
}

function claimPlaceholderHost(activeVersion: string, generation: number): PluginHost {
  const fail = async <T>(): Promise<
    { ok: false; observation: { kind: "child_observation"; code: "internal"; message: string } }
  > => ({
    ok: false,
    observation: {
      kind: "child_observation",
      code: "internal",
      message: "resume claim host is not ready",
    },
  });
  return {
    activeVersion,
    generation,
    describe: async () => fail(),
    advance: async () => fail(),
    close: async () => undefined,
  };
}

async function openHost(args: {
  plugin?: GraphPlugin;
  host?: PluginHost;
  intake: IntakePin;
  activeVersion: string;
  generation: number;
  /** The run's state directory: its `evidence/` is what the plugin worker reads externalized evidence from. */
  stateDir?: string;
}): Promise<PluginHost> {
  if (args.host) {
    return args.host;
  }
  // The pinned copy, never the file on disk: every host this run opens,
  // including on resume and for a repair candidate, sees the same config.
  const config = taskConfigValue(args.intake);
  if (args.plugin) {
    return createInProcessPluginHost(args.plugin, {
      activeVersion: args.activeVersion,
      generation: args.generation,
      ...(args.stateDir !== undefined ? { evidenceReader: evidenceReaderFor(args.stateDir) } : {}),
      ...(config !== undefined ? { config } : {}),
    });
  }
  const entryModule = resolveBundleEntry(args.intake);
  return createChildPluginHost({
    entryModule,
    activeVersion: args.activeVersion,
    generation: args.generation,
    cwd: args.intake.bundle.bundlePath,
    env: sanitizedPluginEnv(args.intake.bundle.bundlePath, args.stateDir !== undefined ? evidenceStoreDir(args.stateDir) : undefined),
    ...(config !== undefined ? { config } : {}),
  });
}

/**
 * Prefer an explicit recreate hook; otherwise spawn a fresh child for
 * controller-owned bundles. Caller-supplied hosts/plugins are left alone
 * unless they pass recreateHost.
 *
 * The returned closure reads intake/version/generation from the call args so
 * ActivateRepair can point the next host at the candidate pin.
 */
function resolveRecreateHost(
  session: ActiveSession,
  args: {
    intake: IntakePin;
    activeVersion: string;
    generation: number;
    plugin?: GraphPlugin;
    host?: PluginHost;
    recreateHost?: (ctx: {
      intake: IntakePin;
      activeVersion: string;
      generation: number;
    }) => Promise<PluginHost>;
  },
): { recreateHost: RecreateHostFn } | Record<string, never> {
  if (args.recreateHost) {
    return {
      recreateHost: async (ctx) => {
        const next = await args.recreateHost!(ctx);
        session.host = next;
        return next;
      },
    };
  }
  if (args.host !== undefined || args.plugin !== undefined) {
    return {};
  }
  return {
    recreateHost: async (ctx) => {
      const next = await openHost({
        intake: ctx.intake,
        activeVersion: ctx.activeVersion,
        generation: ctx.generation,
        stateDir: session.stateDir,
      });
      session.host = next;
      return next;
    },
  };
}

/**
 * Hosts for describing repair candidates at qualification: the explicit
 * recreate hook, else a child for controller-owned bundles. Unlike
 * recreateHost, these never replace the session's live host.
 */
function resolveCandidateHost(request: {
  plugin?: GraphPlugin;
  host?: PluginHost;
  recreateHost?: RecreateHostFn;
}): { openCandidateHost: RecreateHostFn } | Record<string, never> {
  if (request.recreateHost) return { openCandidateHost: request.recreateHost };
  if (request.host !== undefined || request.plugin !== undefined) return {};
  return { openCandidateHost: (ctx) => openHost(ctx) };
}

/** Resolve a run reference (absolute state directory, or bare run id under `stateRoot`) to its state directory. */
export async function resolveStateDir(runRef: string, stateRoot?: string): Promise<string> {
  if (path.isAbsolute(runRef)) {
    await access(path.join(runRef, "state.json"));
    return runRef;
  }
  if (!stateRoot) {
    throw new Error("stateRoot required when runRef is not an absolute state directory");
  }
  const dir = path.join(stateRoot, assertSafeRunId(runRef));
  await access(path.join(dir, "state.json"));
  return dir;
}

/** §4.8: how many agent results checked against a declared contract landed valid, invalid, or repaired — overall and by contract name. */
/** The `stop-text` evidence the current stop cites, read back from the evidence store; undefined when there is none or it cannot be read. */
function currentStopText(state: DurableRunState): InspectReport["stopText"] {
  const cited = new Set(state.stopEvidenceRefs ?? []);
  const record = [...state.evidence].reverse().find((e) => cited.has(e.ref) && (e.payload as { type?: unknown } | null | undefined)?.type === "stop-text");
  if (record === undefined) return undefined;
  try {
    const payload = hydrateOne(state.stateDir, record).payload as StopTextPayload;
    return typeof payload.text === "string" ? { ref: record.ref, text: payload.text, ...(payload.truncated === true ? { truncated: true as const } : {}) } : undefined;
  } catch {
    return undefined;
  }
}

function contractSummary(evidence: DurableRunState["evidence"]): InspectReport["contracts"] {
  const byName: Record<string, { valid: number; invalid: number; repaired: number }> = {};
  const totals = { valid: 0, invalid: 0, repaired: 0 };
  for (const e of evidence) {
    const contract = e.contract;
    if (contract === undefined) continue;
    const bucket = (byName[contract.name] ??= { valid: 0, invalid: 0, repaired: 0 });
    bucket[contract.status] += 1;
    totals[contract.status] += 1;
  }
  return { ...totals, byName };
}

/** Loads run state written in the format this controller writes; any other format is refused, unchanged. */
async function loadCurrentFormat(stateDir: string, formats: StateFormatRegistry): Promise<DurableRunState> {
  const raw = JSON.parse(await readFile(path.join(stateDir, "state.json"), "utf8")) as { runId?: string; stateFormat?: unknown };
  const format = stateFormatOf(raw);
  if (format > formats.current) {
    throw new Error(`run ${raw.runId ?? stateDir} is in state format ${format}, written by a newer GraphLoom; this one writes format ${formats.current}`);
  }
  if (format < formats.current) {
    throw new Error(`run ${raw.runId ?? stateDir} is in state format ${format}; resume it on the GraphLoom that owns it, or move it here with resume --upgrade`);
  }
  return loadRunState(stateDir);
}

/**
 * The node `--stop-at` names, by id or by name; refused when the definition
 * has neither, and for a supervisor-only node, which is never on the live
 * path (docs/design-graph-topology.md §9).
 */
function stopNodeNamed(definition: GraphDefinition, ref: string): GraphDefinition["stages"][number] {
  const stage = definition.stages.find((s) => s.id === ref) ?? definition.stages.find((s) => s.name === ref);
  if (stage === undefined) {
    throw new Error(`no stage ${JSON.stringify(ref)} in graph ${definition.graphId}; its stages are ${definition.stages.map((s) => s.name).join(", ")}`);
  }
  if (stage.entry === "supervisor") {
    throw new Error(`stage ${stage.id} is supervisor-only and never on the live path; stop at a graph-entered node`);
  }
  return stage;
}

/** `--stop-at`'s condition: the node is accepted on the live path. */
function acceptedOnPath(state: DurableRunState, stage: GraphDefinition["stages"][number]): boolean {
  return pathIndex(state, stage.id) >= 0 && nodeAccepted(state, stage.id);
}

/**
 * `--upgrade --update-plugin`: the installed bundle must pass the
 * describe-compatibility checks a plugin update does on resume, decided
 * before the move commits. Returns why not, or undefined.
 */
async function checkPluginUpdate(state: DurableRunState, request: ResumeRequest): Promise<string | undefined> {
  let host: PluginHost | undefined;
  try {
    const installed = await readInstalledBundlePin(state.intake.bundle);
    const manifest = JSON.parse(installed.manifestRaw) as { sdkProtocol?: unknown };
    const protocolProblem = sdkProtocolProblem(manifest.sdkProtocol);
    if (protocolProblem !== undefined) return `the installed bundle: ${protocolProblem}`;
    const levelChange = protocolLevelChange(state.intake.bundle.sdkProtocol, installed.sdkProtocol);
    if (levelChange !== undefined) return levelChange;
    const repositoryChange = repositoryModeChange(state.intake.bundle.manifestRaw, installed.manifestRaw);
    if (repositoryChange !== undefined) return repositoryChange;
    const intake: IntakePin = { ...state.intake, bundle: installed };
    host = await openHost({
      intake,
      activeVersion: state.activeVersion,
      generation: state.generation,
      stateDir: state.stateDir,
      ...(request.plugin !== undefined ? { plugin: request.plugin } : {}),
      ...(request.host !== undefined ? { host: request.host } : {}),
    });
    const described = await host.describe({ runId: state.runId, operationId: "describe-upgrade", expectedStateRevision: state.stateRevision });
    if (!described.ok) return `plugin describe failed: ${described.observation.message}`;
    assertDefinitionMatchesPin(described.value, intake);
    assertDefinitionUnchanged(described.value, state.definition, true);
    if (described.value.privateStateSchema !== state.definition.privateStateSchema) return "plugin privateStateSchema changed since run start";
    return undefined;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  } finally {
    // A caller's own host serves the resume after this; only a host opened here is closed.
    if (host !== undefined && request.host === undefined) await host.close().catch(() => undefined);
  }
}

const visitLabel = (v: StageAttempt): string => `${v.stageId}#${v.attempt}`;

function toInspect(state: DurableRunState): InspectReport {
  const topology = topologyView(state);
  const visits = withPath(state).visits;
  const onPath = new Set(topology.path.map((v) => v.stageId));
  const report: InspectReport = {
    runId: state.runId,
    status: state.status,
    mode: state.mode,
    stages: state.definition.stages.map((s) => ({
      id: s.id,
      name: s.name,
      requirementIds: [...s.requirementIds],
      complete: nodeComplete(state, s.id),
      accepted: onPath.has(s.id) && nodeAccepted(state, s.id),
      entry: s.entry ?? "graph",
      ...(s.maxVisits !== undefined ? { maxVisits: s.maxVisits } : {}),
      visits: visits.filter((v) => v.stageId === s.id).length,
      onPath: onPath.has(s.id),
    })),
    topology: { start: topology.start, terminal: topology.terminal, edges: topology.edges, implicit: topology.implicit },
    path: topology.path.map(visitLabel),
    tail: visitLabel(topology.path.at(-1)!),
    ...(topology.sideVisit !== undefined ? { sideVisit: visitLabel(topology.sideVisit) } : {}),
    visits: structuredClone(visits),
    current: structuredClone(state.current),
    receipts: state.receipts.map((r) => ({
      stageId: r.stageId,
      requirementId: r.requirementId,
      validatorId: r.validatorBinding.validatorId,
      valid: r.valid,
      evidenceRefs: [...r.evidenceRefs],
    })),
    evidenceRefs: state.evidence.map((e) => e.ref),
    budgets: { ...state.budgets },
    versionHistory: structuredClone(state.versionHistory ?? []),
    executorTransitions: structuredClone(state.executorTransitions ?? []),
    ...(state.teardown !== undefined ? { teardown: structuredClone(state.teardown) } : {}),
    ...(teardownOwed(state) ? { teardownOwed: true } : {}),
    ...(state.toolchains !== undefined ? { toolchains: structuredClone(state.toolchains) } : {}),
    ...(state.toolchainTransitions !== undefined ? { toolchainTransitions: structuredClone(state.toolchainTransitions) } : {}),
    ...(state.supervisorSelection !== undefined ? { supervisorSelection: structuredClone(state.supervisorSelection) } : {}),
    supervisorTransitions: structuredClone(state.supervisorTransitions ?? []),
    ...(state.install !== undefined ? { install: { ...state.install } } : {}),
    stateFormat: state.stateFormat ?? 1,
    installHistory: structuredClone(state.installHistory ?? []),
    stateMigrations: structuredClone(state.stateMigrations ?? []),
    hostChanges: structuredClone(state.hostChanges ?? []),
    activeVersion: state.activeVersion,
    generation: state.generation,
    worktreePath: state.worktreePath,
    stateDir: state.stateDir,
    // Where the run's pinned head came from (docs/design-run-hub.md §3.5); a run saved before it was recorded shows its task's base: alone.
    ...(state.intake.base !== undefined ? { base: structuredClone(state.intake.base) }
      : state.intake.task.base !== undefined ? { base: { source: "task" as const, requested: state.intake.task.base, commit: state.intake.pinnedHead } } : {}),
    ...(state.runBase !== undefined ? { runBase: structuredClone(state.runBase) } : {}),
    ...(state.pendingBaseMove !== undefined ? { pendingBaseMove: { from: state.pendingBaseMove.from, to: state.pendingBaseMove.to } } : {}),
    contracts: contractSummary(state.evidence),
    dispatchesSinceReceipt: structuredClone(state.dispatchesSinceReceipt ?? {}),
    remedies: structuredClone(state.remedies ?? []),
    rechecks: structuredClone(state.rechecks ?? []),
    ...(state.pendingRecheck !== undefined ? { pendingRecheck: recheckRequest(state.pendingRecheck) } : {}),
    recheckable: state.definition.requirements.flatMap((r) => {
      const target = recheckTarget(state, r.id);
      return "refusal" in target ? [] : [{ requirementId: r.id, stageId: target.stageId, operationId: target.record.operationId, settledAt: target.record.settledAt }];
    }),
    supervisorOutcomes: structuredClone(state.supervisorOutcomes ?? []),
    caseFile: structuredClone(state.caseFile ?? emptyCaseFile()),
  };
  if (state.status !== "running" && state.stopReason !== undefined) {
    report.stopReason = state.stopReason;
  }
  const stopClass = classifyStop(state);
  if (stopClass !== undefined) {
    report.stopRetryable = stopClass.retryable;
  }
  if (state.status !== "running" && state.blocker !== undefined) {
    report.blocker = state.blocker;
  }
  if (state.stopEvidenceRefs !== undefined) {
    report.stopEvidenceRefs = [...state.stopEvidenceRefs];
  }
  // The whole text of a stop whose blocker the run keeps as a summary (§8): the `stop-text` evidence the stop cites.
  const stopText = state.status === "stopped" ? currentStopText(state) : undefined;
  if (stopText !== undefined) report.stopText = stopText;
  if (state.status === "succeeded" && state.outcome !== undefined) {
    report.outcome = { ...state.outcome };
  }
  const question = openQuestion(state);
  if (question !== undefined) {
    report.openQuestion = question;
  }
  const approvals = pendingApprovals(state);
  if (approvals.length > 0) report.pendingApprovals = approvals;
  if (state.lastResume !== undefined) {
    report.lastResume = { ...state.lastResume };
  }
  if (state.intake.config !== undefined) {
    report.config = { path: state.intake.config.path, sha256: state.intake.config.sha256 };
  }
  if (state.intake.rehearsalGate !== undefined) {
    report.rehearsalGate = structuredClone(state.intake.rehearsalGate);
  }
  return report;
}

function assertDefinitionMatchesPin(definition: GraphDefinition, intake: IntakePin): void {
  if (definition.graphId !== intake.bundle.graphId) {
    throw new Error(
      `plugin graphId ${definition.graphId} != pinned bundle ${intake.bundle.graphId}`,
    );
  }
  if (definition.version !== intake.bundle.version) {
    throw new Error(
      `plugin version ${definition.version} != pinned bundle ${intake.bundle.version}`,
    );
  }
  // A level-1 bundle that describes a topology is refused on every describe() check (§11.1).
  const protocolProblem = sdkProtocolProblem(intake.bundle.sdkProtocol) ?? topologyLevelProblem(definition, intake.bundle.sdkProtocol);
  if (protocolProblem !== undefined) throw new Error(protocolProblem);
  const manifestReqs = (
    JSON.parse(intake.bundle.manifestRaw) as {
      requirements?: Array<{ id: string; statement: string; evidenceSchema: string }>;
    }
  ).requirements;
  if (manifestReqs) {
    if (manifestReqs.length !== definition.requirements.length) {
      throw new Error("plugin requirements length != manifest");
    }
    for (const req of manifestReqs) {
      const live = definition.requirements.find((r) => r.id === req.id);
      if (!live || live.statement !== req.statement || live.evidenceSchema !== req.evidenceSchema) {
        throw new Error(`requirement mismatch for ${req.id}`);
      }
    }
  }
}

function assertDefinitionUnchanged(live: GraphDefinition, pinned: GraphDefinition, updating = false): void {
  // An operator plugin update may move to a new version of the same graph
  // (its version is checked against the newly pinned bundle instead).
  if (live.graphId !== pinned.graphId || (!updating && live.version !== pinned.version)) {
    throw new Error("plugin graphId/version changed since run start");
  }
  // The nodes, each node's entry and visit cap, the edges, start and terminal are fixed for a run (docs/design-graph-topology.md §7.3).
  const nodes = nodeChanges(live, pinned);
  if (nodes.length > 0) {
    throw new Error(`plugin stages changed since run start: ${nodes.join(", ")}`);
  }
  const topology = topologyChanges(live, pinned);
  if (topology.length > 0) {
    throw new Error(`plugin topology changed since run start: ${topology.join(", ")}`);
  }
  if (JSON.stringify(live.stages) !== JSON.stringify(pinned.stages)) {
    throw new Error("plugin stages changed since run start");
  }
  if (JSON.stringify(live.requirements) !== JSON.stringify(pinned.requirements)) {
    throw new Error("plugin requirements changed since run start");
  }
  if (JSON.stringify(live.defaultValidators) !== JSON.stringify(pinned.defaultValidators)) {
    throw new Error("plugin defaultValidators changed since run start");
  }
}

/** The source checkout's dirty paths for a run report: bounded, and without GraphLoom's own trees in it. */
function reportScan(state: DurableRunState): Promise<SourceScan> {
  return scanSourceDirtyPaths(state.intake.repoPath, { exclude: [path.dirname(state.stateDir)] });
}

function toReport(state: DurableRunState, scan: SourceScan): RunReport {
  const report: RunReport = {
    runId: state.runId,
    status: state.status,
    receipts: state.receipts,
    evidence: state.evidence,
    generation: state.generation,
    worktreePath: state.worktreePath,
    pinnedHead: state.intake.pinnedHead,
    bundlePath: state.intake.bundle.bundlePath,
    sourceDirtyBefore: state.sourceDirtyBefore,
    sourceDirtyAfter: scan.paths,
    ...(scan.skipped !== undefined ? { sourceDirtyAfterSkipped: scan.skipped } : {}),
    stateDir: state.stateDir,
  };
  if (state.stopReason !== undefined) {
    report.stopReason = state.stopReason;
  }
  const stopClass = classifyStop(state);
  if (stopClass !== undefined) {
    report.stopRetryable = stopClass.retryable;
  }
  if (state.blocker !== undefined) {
    report.blocker = state.blocker;
  }
  if (state.stopEvidenceRefs !== undefined) {
    report.stopEvidenceRefs = [...state.stopEvidenceRefs];
  }
  if (state.status === "succeeded" && state.outcome !== undefined) {
    report.outcome = { ...state.outcome };
  }
  const question = openQuestion(state);
  if (question !== undefined) {
    report.openQuestion = question;
  }
  const approvals = pendingApprovals(state);
  if (approvals.length > 0) report.pendingApprovals = approvals;
  if (state.intake.rehearsalGate !== undefined) {
    report.rehearsalGate = structuredClone(state.intake.rehearsalGate);
  }
  return report;
}

export { applyGraphDefaultBudgets, CONTROLLER_DEFAULT_BUDGETS, defaultRecoveryReserve, intakeTask, parseTaskYaml, resolveRunBudgets, resolveUnderBase, taskConfigValue, IntakeError, MAX_TASK_CONFIG_BYTES, SDK_PROTOCOLS, sdkProtocolProblem, TOPOLOGY_SDK_PROTOCOL } from "./intake.js";
export { admitValidation, freshEvidence } from "./admit.js";
export { toRunView, bumpGeneration, classifyAgentResult } from "./loop.js";
export type { ContractOutcome } from "./loop.js";
export { loadRunState, saveRunState } from "./state.js";
export type { DurableRunState, RunBaseMove, RunBaseState, ExecutorTransitionRecord, HostChangeRecord, RecheckRecord, RecheckRequest, RemedyRecord, RunStatus, SupervisorOutcomeRecord, ToolchainPin, ToolchainSource, ToolchainTransitionRecord, VersionRecord } from "./state.js";
export type { ToolchainRequest } from "./toolchains.js";
export type { DeleteReport } from "./delete-run.js";
export type { IntakePin, TaskConfigPin } from "./intake.js";
export type {
  RepairDeps,
  RepairPatchAuthor,
  RepairReviewer,
  RepairPreflightResult,
  RecreateHostFn,
} from "./repair-lifecycle.js";
export { defaultRepairPreflight } from "./repair-lifecycle.js";
export { assertSafeRunId, assertSafeGraphId } from "./ids.js";
export { resolveBundleEntry, resolveBundleEntryFromManifest, resolveBundleRehearsalEntry } from "./bundle.js";

/** Test helper: attempt Validate using only current-generation evidence. */
export async function tryAdmit(
  state: DurableRunState,
  stageId: string,
  validators: Record<string, AdmissionValidator>,
) {
  return admitValidation(state, { stageId }, validators);
}

/** Test helper: write a sidecar file beside the source repo without touching worktree. */
export async function writeSourceSidecar(repoPath: string, name: string, body: string): Promise<void> {
  await writeFile(path.join(repoPath, name), body, "utf8");
}
