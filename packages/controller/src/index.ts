// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

export type {
  Controller,
  DeleteReport,
  InspectReport,
  ResumeRequest,
  RunReport,
  RunRequest,
} from "./controller.js";
export {
  createController,
  defaultStateRoot,
  applyGraphDefaultBudgets,
  CONTROLLER_DEFAULT_BUDGETS,
  defaultRecoveryReserve,
  intakeTask,
  parseTaskYaml,
  resolveRunBudgets,
  taskConfigValue,
  MAX_TASK_CONFIG_BYTES,
  resolveUnderBase,
  IntakeError,
  SDK_PROTOCOLS,
  sdkProtocolProblem,
  TOPOLOGY_SDK_PROTOCOL,
  admitValidation,
  freshEvidence,
  toRunView,
  bumpGeneration,
  classifyAgentResult,
  loadRunState,
  saveRunState,
  tryAdmit,
  writeSourceSidecar,
  assertSafeRunId,
  assertSafeGraphId,
  resolveBundleEntry,
  resolveBundleEntryFromManifest,
  resolveBundleRehearsalEntry,
  resolveStateDir,
} from "./controller.js";
export { readInstalledBundlePin } from "./pin.js";
export { manifestRepository, readTaskIntake, repositoryModeChange, type RepositoryMode, type TaskIntakeRead, type TaskRepository } from "./intake.js";
export { createPrivateRepository, PRIVATE_REPOSITORY_COMMIT, PRIVATE_REPOSITORY_DIRECTORY } from "./private-repository.js";
export { deleteManagedRun, type DeleteOptions } from "./delete-run.js";
export { removeTree } from "./remove-tree.js";
export { gitWithCheckoutUmask } from "./tree-modes.js";
export { dropEndedRunScratch } from "./scratch.js";
export { declaredTeardown, describeTeardownFailure, runEndTrigger, teardownEndedRun, teardownOwed } from "./teardown.js";
export type { TeardownRecord } from "./state.js";
export type { DurableRunState, RunStatus, IntakePin, SupervisorOutcomeRecord, TaskConfigPin, ToolchainPin, ToolchainRequest, ToolchainSource, ToolchainTransitionRecord, VersionRecord } from "./controller.js";
export { isToolchainDeclaration, TOOLCHAIN_NAME, TOOLCHAIN_VERSION, toolchainFromFile, type TaskFile } from "./intake.js";
export { declaredToolchains, toolchainDifferences } from "./toolchains.js";
export { sanitizedPluginEnv } from "./plugin-env.js";
export type { ContractOutcome } from "./controller.js";
export type { SupervisorChoice, SupervisorFactory, SupervisorFactoryContext } from "./controller.js";
export type { SupervisorSelectionRecord, SupervisorTransitionRecord } from "./state.js";
export { pinnedSupervisorHarness, type SupervisorPinRequest, type SupervisorSelectionChoice } from "./supervisor-pin.js";
export type { ChildOperationRecord, SupervisorMark } from "./state.js";
export type { ModelSwitchOrder } from "./supervisor-switch.js";
export type {
  RepairDeps,
  RepairPatchAuthor,
  RepairReviewer,
  RepairPreflightResult,
  RecreateHostFn,
} from "./controller.js";
export { defaultRepairPreflight } from "./controller.js";
export { needsReview, DEFAULT_REVIEW_TIMEOUT_MS } from "./proposal-review.js";
export type { ProposalReviewer, ProposalReviewRequest, ProposalVerdict } from "./proposal-review.js";
export type { Boundary, BoundaryResult, BoundaryStatus, EvidenceProducerInfo, RehearsalConvergence, RehearsalReport } from "./rehearsal.js";
export { checkB3, evaluateRehearsal, producerOf } from "./rehearsal.js";
export type { ReclassifiedRecord, ReplayReport, ReplayRequirementResult } from "./replay.js";
export { replayRun } from "./replay.js";
export { CONTROLLER_STOP_CLASSES, classifyStop, FINAL_STOP_HELD_REMEDY, type StopClassification } from "./stop-class.js";
export { budgetGranted, budgetsUsed, METERED_BUDGET_KEYS, type BudgetAmounts, type BudgetUsage, type MeteredBudgetKey } from "./budget-usage.js";
export { hubRunCost, runCostSummary, type CostExactness, type InterventionKind, type RunCostLedger, type RunCostSummary, type TokenCounts, type TokenFigure, type UsageTally } from "./run-cost.js";
export { readOwnerClaim, isClaimStale, type RunOwnerClaim } from "./owner.js";
export { MAX_APPROVAL_REASON, pendingApprovals, type ApprovalRequest, type OperatorApprovalPayload } from "./approvals.js";
export { IMPLICIT_QUESTION_ID, OPERATOR_ANSWER_TRIGGER, openQuestion, questionCommands, validQuestionId, type AnswerRequest, type OpenQuestion, type OperatorAnswerPayload } from "./questions.js";
export {
  DEFAULT_MAX_CONVERSATION_BYTES,
  conversationsDir,
  openRefusal,
  openStatus,
  openingNote,
  recordConversation,
  selectSession,
  sessionRows,
  type ConversationCapture,
  type ConversationOutcome,
  type OpenStatus,
  type SessionRow,
  type SessionSelector,
} from "./conversations.js";
export { harnessOfSessionRef } from "./agent-sessions.js";
export { readManagedBinding, managedCommandApplied, managedObservation, observeContinuation, reconcileManagedRun, assertManagedRunner, releaseManagedRun, type ManagedRunBinding, type ManagedRunGrant } from "./managed.js";
export type { AgentSessionRecord } from "./state.js";
export { TIMEOUT_CONTINUATION_NOTE } from "./agent-sessions.js";
export type { InstallRecord, InstallTransitionRecord, StateMigrationRecord, VisitEntry, VisitRecord } from "./state.js";
export { executorViews } from "./executor-catalog.js";
export { livePath, nodeAccepted, nodeComplete, runTopology, topologyView, withPath } from "./traversal.js";
export {
  CURRENT_STATE_FORMAT,
  STATE_FORMATS,
  formatOneProtectedView,
  migrationBackupDir,
  migrationPath,
  stateFormatOf,
  type ProtectedView,
  type StateFiles,
  type StateFormatRegistry,
  type StateMigrator,
} from "./state-migrations/index.js";
export { compareProductVersions, isReleaseVersion, parseProductVersion, UpgradeRefusedError, type ProductVersion, type UpgradeRequest } from "./upgrade.js";

export { EVIDENCE_DIR, evidenceReaderFor, evidenceStoreDir, externalizeRecord, hydrateEvidence, hydrateEvidenceBestEffort, hydrateOne } from "./evidence.js";
export { citedArtifacts, MAX_ARTIFACT_READ_BYTES, readCitedArtifact, type ArtifactPage, type CitedArtifact } from "./cited-artifacts.js";
