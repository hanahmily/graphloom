// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

export type * from "./hub.js";
export { HUB_BLOCKER_BYTES, HUB_OBSERVATION_BYTES, HUB_STOP_BLOCKER_BYTES, hubStopBlocker, HUB_OUTCOME_SUMMARY_CHARS, HUB_REHEARSAL_KEY_PREFIX, HUB_REHEARSAL_STOP_AT, RequestRefusedError, approvalCommands, clipLines, clipSentences, describeApproval, describeBaseMoves, describeRunBase } from "./hub.js";
export type * from "./monitor.js";

export type { TeardownTrigger } from "./types.js";
export type {
  ContractCheck,
  ReferenceSet,
  ResultContract,
} from "./result-contract.js";
export { applyReferenceEnums, checkContract, checkReferences, unsupportedSchemaKeywords, validateResultShape } from "./result-contract.js";

export type {
  AdversarialMutation,
  AdversarialResult,
  GraphRehearsal,
  GraphRehearsalExport,
  RehearsalAnswer,
  RehearsalBudgets,
  RehearsalCommandResult,
  RehearsalExpectation,
  RehearsalFailure,
  RehearsalReply,
  RehearsalScenario,
} from "./rehearsal.js";
export {
  assignmentNamesField,
  checkAssignmentFidelity,
  continueRehearsalScenario,
  isRehearsalRunId,
  matchRehearsalAnswer,
  mutateAdversarially,
  REHEARSAL_RUN_ID_PREFIX,
  rehearsalBranchScope,
  synthesizeFromSchema,
} from "./rehearsal.js";

export type { RecordedAssignment, RecordedCall } from "./rehearsal-client.js";
export {
  adversarialMutationOnly,
  nextCommandOutcome,
  nextReply,
  nextRead,
  readCallLog,
  readRecordedAssignment,
  readUnverifiedReads,
  recordAssignment,
  recordCall,
  recordUnverifiedRead,
  rehearsalHomeDir,
  REHEARSAL_ADVERSARIAL_ENV,
  REHEARSAL_GITHUB_TOKEN_ENV,
  REHEARSAL_HOME_ENV,
  REHEARSAL_ONLY_ENV,
  REHEARSAL_SCENARIO_ENV,
  REHEARSAL_SYNTHESIZED_ENV,
  requireScenario,
  resetRehearsalScenarioCache,
  restartReplies,
  synthesizedRepliesOnly,
  withoutRehearsalEnv,
} from "./rehearsal-client.js";

export type {
  ActivateRepairSpec,
  AgentSessionView,
  ApprovalDeclaration,
  ApprovalInputDeclaration,
  ExecutorView,
  BudgetRemaining,
  BwrapBind,
  BwrapConfinement,
  CheckoutSpec,
  CheckoutWrite,
  ConfinementSpec,
  CorrectionHandoff,
  DockerConfinement,
  EdgeDefinition,
  EnterSpec,
  EntryOffer,
  EnvironmentCommand,
  EnvironmentDeclaration,
  EvidenceOrigin,
  EvidenceOriginBy,
  EvidenceRecord,
  ExternalizedPart,
  EvidenceRef,
  Fingerprint,
  GraphAction,
  GraphDecision,
  GraphBudgetDefaults,
  AgentRoleDeclaration,
  SupervisorHarnessId,
  SupervisorPreference,
  GraphDefinition,
  GraphPlugin,
  GraphTopology,
  JobFailureHandling,
  JobId,
  JobKind,
  JobPurpose,
  JobSpec,
  ObserveSpec,
  OutstandingOperation,
  QualifyRepairSpec,
  QualifyTarget,
  RecheckSpec,
  RepairAuthorityView,
  RepairTarget,
  Receipt,
  ReenterSpec,
  RefreshBaseSpec,
  BaseRefreshConflict,
  BaseRefreshRecord,
  Requirement,
  RequirementId,
  ResumeView,
  RecheckableJob,
  ReturnSpec,
  RunView,
  OperatorAnswerView,
  StageAttempt,
  StageDefinition,
  StageId,
  StopSpec,
  StopQuestionSpec,
  StopNeed,
  RunOutcome,
  RunDelivery,
  SuperviseSpec,
  SupervisorRepeatEntry,
  TaskInputs,
  TopologyView,
  ValidateSpec,
  ValidationInput,
  ValidationResult,
  ValidationStatus,
  Validator,
  ValidatorBinding,
  WireEnvelope,
  WireRequest,
  WireResponse,
} from "./types.js";

export type {
  DefineExecutorOptions,
  ExecutorBinding,
  ExecutorContext,
  ExecutorCredentials,
  ExecutorDefinition,
  ExecutorEffect,
  ExecutorId,
  ExecutorInputShape,
  ExecutorPackageManifest,
  ExecutorPin,
  ExecutorScope,
  ExecutorSession,
  ExecutorTokenUsage,
  ExecutorTools,
  ExecutorUsage,
  ModelCallRefusal,
  JsonSchemaValidator,
  ToolBinding,
  ToolCallEvidence,
  ToolCallRequest,
  ToolCallResult,
} from "./executor.js";

export { BASE_REFRESH_SCHEMA, MAX_DELIVERY_FIELD_CHARS, MAX_OUTCOME_SUMMARY_CHARS, STOP_OUTCOME, STOP_NEEDS, isRunDelivery, statusWithOutcome } from "./types.js";
export { BASE_COMMIT_ENV, DEFAULT_TEARDOWN_TIMEOUT_MS, MAX_TEARDOWN_COMMANDS, MAX_TEARDOWN_TIMEOUT_MS, RUN_ID_ENV, TEARDOWN_TRIGGER_ENV, GRAPH_BUDGET_KEYS, MAX_GRAPH_TOOLCHAINS, PLUGIN_ROOT_ENV, PROTOCOL_VERSION, SUPERVISOR_HARNESSES, TOOLCHAIN_FROM, TOOLCHAIN_NAME, TOOLCHAIN_VERSION, isToolchainDeclaration, toolchainFromFile } from "./types.js";

export {
  BUILTIN_AGENT_EXECUTOR_ID,
  BUILTIN_COMMAND_EXECUTOR_ID,
  BUILTIN_DIAGNOSE_EXECUTOR_ID,
  MAX_EXECUTOR_INPUT_BYTES,
  MAX_SESSION_REF_CHARS,
  MAX_JOB_TIMEOUT_MS,
  MAX_TIMEOUT_CONTINUATIONS,
  MAX_JOB_TAG_CHARS,
  MAX_JOB_JUSTIFICATION_CHARS,
  MAX_TOOL_BINDINGS,
  assertBoundedJson,
  assertToolBindings,
  assertExecutorId,
  assertExecutorPin,
  builtinPinForKind,
  defineExecutor,
  pinJobExecutor,
  validateExecutorInput,
  checkExecutorInput,
  boundedInputShape,
  MAX_INPUT_SHAPE_BYTES,
  tokenUsageOf,
} from "./executor.js";
export { jsonSchemaProblem } from "./input-problem.js";
export { assertConfinement, confinementProblem, READONLY_SANDBOX_ENV, SCRATCH_MOUNT_PREFIX } from "./confinement.js";

export {
  activateRepair,
  dispatch,
  dispatchBatch,
  enter,
  observe,
  qualifyRepair,
  reenter,
  refreshBase,
  returnToNormal,
  stop,
  supervise,
  validate,
} from "./operations.js";

export {
  ACTION_SPEC_KEYS,
  MAX_DISPATCH_BATCH_JOBS,
  batchProblem,
  WireValidationError,
  assertGraphAction,
  assertGraphDecision,
  assertGraphDefinition,
  assertGraphRehearsal,
  assertRunView,
  assertWireRequest,
  assertWireResponse,
  MAX_APPROVAL_FILE_BYTES,
  MAX_APPROVAL_INPUT_CHARS,
  MAX_APPROVAL_INPUTS,
  MAX_ANSWER_CHARS,
  MAX_QUESTION_CHARS,
  QUESTION_ID,
  assertValidationInput,
  assertValidationResult,
  maxWireBytes,
  parseJsonBounded,
} from "./validate.js";

export type { PrepareTaskInput, PrepareTaskReply, TaskPlan, TaskPlanRefusal, TaskPlanStep } from "./task-plan.js";
export {
  isTaskPlanRefusal,
  MAX_TASK_FIELD_BYTES,
  MAX_TASK_PLAN_BYTES,
  MAX_TASK_PLAN_NAMES,
  MAX_TASK_PLAN_STEPS,
  planReferences,
  refFormatProblem,
  substitutePlan,
  TASK_PLAN_FIELDS,
  taskPlanNamespace,
  TaskPlanError,
  validateTaskPlan,
} from "./task-plan.js";

export { evidenceOriginOf, graphEvidence, isGraphOwn } from "./evidence-origin.js";
export { executorFailureOf, failuresSinceResume, isStaleFailure, type ExecutorFailureEvidence } from "./resume.js";
export { keepStartingPrivateState } from "./private-state.js";

export { createScriptedGraph, type ScriptedAdvance, type ScriptedGraphOptions } from "./scripted.js";

export { checkoutWriteDigest, checkoutWritePathProblem, checkoutWriteProblem, MAX_CHECKOUT_WRITE_BYTES, MAX_CHECKOUT_WRITE_FILES } from "./checkout-write.js";

export { writeScopeAllows, writeScopeExceptions, writeScopeExcludes, writeScopeIncludes, writeScopeProblem } from "./scope.js";

export { stableHash, stableJson } from "./stable-hash.js";

export {
  isSupervisorOnly,
  MAX_GRAPH_EDGES,
  MAX_GRAPH_NODES,
  MAX_NODE_VISITS,
  normalizeTopology,
  reachableFrom,
  reachingTo,
  successors,
  topologyProblem,
  type TopologySource,
} from "./topology.js";

export {
  DEFAULT_EXTERNALIZE_THRESHOLD,
  EVIDENCE_STORE_ENV,
  EvidenceUnavailableError,
  evidenceBlobName,
  evidenceBlobPath,
  assertDisjointParts,
  evidenceStoreReader,
  overlappingParts,
  externalizePayload,
  hydrateRecord,
  installLazyPayload,
  isEvidenceUnavailable,
  parseEvidenceBlob,
  readEvidencePart,
  writeEvidenceBlobs,
  type EvidenceBlob,
  type EvidenceFs,
  type EvidencePartReader,
  type ExternalizedPayload,
} from "./evidence-store.js";

export type {
  CaseAnswer,
  CaseAttempt,
  CaseDependency,
  CaseFact,
  CaseFile,
  CaseFinding,
  CaseFindingOutcome,
  CaseOpenQuestion,
  CaseRefutation,
  CaseStaleness,
} from "./case-file.js";
export {
  emptyCaseFile,
  MAX_CASE_ANSWERS,
  MAX_CASE_ATTEMPTS,
  MAX_CASE_FACTS,
  MAX_CASE_OPEN,
  MAX_CASE_REFS,
  MAX_CASE_REFUTED,
  MAX_CASE_TEXT,
} from "./case-file.js";

export type { LoopCandidate, LoopCandidatesInput, LoopCandidatesReply, LoopManifest, LoopNotice, LoopRead, LoopReadResult, LoopReplyLimits, LoopSkipped } from "./loop.js";
export { LoopReplyError, MAX_LOOP_MANIFEST_READS, MAX_LOOP_NOTICE_TEXT, MAX_LOOP_NOTICES, MAX_LOOP_SKIP_REASON, validateLoopManifest, validateLoopNotices, validateLoopReply } from "./loop.js";
export { holdDirBelow, removeIn, writeNewFileIn, type HeldDir } from "./no-follow-dir.js";
