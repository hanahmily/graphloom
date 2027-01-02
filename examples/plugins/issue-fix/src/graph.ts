// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { existsSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import {
  dispatch,
  dispatchBatch,
  RUN_ID_ENV,
  executorFailureOf,
  MAX_EXECUTOR_INPUT_BYTES,
  isStaleFailure,
  jsonSchemaProblem,
  observe,
  reenter,
  refreshBase,
  stop,
  supervise,
  validate,
  isRehearsalRunId,
  rehearsalBranchScope,
  type EntryOffer,
  type EnvironmentCommand,
  type EnvironmentDeclaration,
  type EvidenceRecord,
  type ExecutorFailureEvidence,
  type GraphDecision,
  type AgentRoleDeclaration,
  type GraphDefinition,
  type GraphPlugin,
  type JobSpec,
  type Requirement,
  type RunView,
  type SuperviseSpec,
  type ValidationResult,
  type ValidatorBinding,
} from "@graphloom/sdk";
import { splitInOrder, verificationConcurrency, verificationTag } from "./verify-split.js";
import {
  ARBITER_JOB,
  ARBITRATE_STAGE,
  CODING_AGENT,
  COMMAND,
  DELIVERED_OUTCOME,
  DESIGN_RULING_APPROVAL,
  REGRESSION_TEST_APPROVAL,
  FIX_STAGE,
  INTEGRATE_STAGE,
  REQUIREMENT_INTEGRATED,
  LIST_ISSUE_TIMELINE,
  LIST_ISSUE_CLOSING_PULLS,
  LIST_PULLS,
  OPERATOR_VISITS,
  REQUIREMENT_RULING,
  REQUIREMENT_TRIAGE,
  TRIAGE_READ_CONTRACT,
  TRIAGE_STAGE,
  DEFAULT_MAX_REVIEW_REENTRIES,
  GET_FILE,
  GET_ISSUE,
  IMPLEMENTER_JOB,
  LIST_ISSUE_COMMENTS,
  MAX_DISCOVERY_ROUNDS,
  MAX_FIX_CORRECTIONS,
  CREATE_PULL,
  PUBLISH_BRANCH,
  MAX_REPRODUCTION_RUNS,
  MAX_SWEEP_PASSES,
  REQUIREMENT_BENCH,
  REQUIREMENT_BUILDS,
  REQUIREMENT_CHANGELOG,
  REQUIREMENT_DECISIONS,
  REQUIREMENT_FINAL,
  REQUIREMENT_PASSES,
  REQUIREMENT_REPRODUCES,
  REQUIREMENT_REVIEW,
  REQUIREMENT_SCOPE,
  REVIEW_STAGE,
} from "./constants.js";
import { acceptanceSummary, checkAcceptance, checkLine, unverifiedSection, type ExclusionSource } from "./acceptance-evidence.js";
import { acceptanceItems, coverageEntries, coverageFeedback, coverageFiles, coverageProblems, MAX_COVERAGE_FILES, observableCoverageFiles } from "./acceptance.js";
import { contextCommandId, contextDocumentPaths, contextDocuments, CONTEXT_CHECK_SCRIPT, contextInline, contextPath, describeContext, MAX_CONTEXT_BYTES, readContext, type ContextDocument } from "./context.js";
import { formatJob } from "./format.js";
import { pinConflictCommand, pinDecisionAfter, pinDemands, pinnedFindings, sameDemands, type PinDemand } from "./pin-conflict.js";
import { pinFormJob } from "./pin-lint.js";
import { allowedEdits, operatorAnswers, quotesAnswer, standingAnswers, type OperatorAnswer } from "./answers.js";
import { githubResults, MAX_PUBLISH_ATTEMPTS, NOT_ENABLED, pullOf, PUBLISHED, splitRepo, type GithubResult } from "./publish.js";
import { cutBlocker, cutQuestionText, requirementCuts, TEXT_CUT_QUESTION, unansweredCuts, type RequirementCut } from "./cuts.js";
import { PROOF_RULES_CONTRACT, PROOF_RULES_SCHEMA, proofRulesInstruction, proofRulesJob } from "./proof-rules.js";
import { DECISION_RECORD_SCHEMA, lintConfigEdits, parseDecisionRecord, writeScopeFor, type CoverageEntry, type DecisionRecord } from "./decision-record.js";
import {
  agentRuns,
  producer,
  commandRuns,
  describeCommand,
  environmentOutput,
  environmentStdout,
  forIdentity,
  issueComments,
  issueSnapshot,
  latestCheckoutRun,
  ranArgv,
  latestFile,
  latestRevertFailure,
  revertFailureOf,
  latestRevertedCheckoutRun,
  outputTail,
  sameCheckoutJob,
  succeeded,
  type AgentRun,
  type CommandRun,
} from "./evidence.js";
import {
  describeConflict,
  describeFinding,
  describeFollowUp,
  designConflicts,
  findingById,
  findingLedger,
  fixerRaised,
  parseVerification,
  holdingRulings,
  isOpen,
  nextAspect,
  knownFindings,
  holdingRuling,
  needsReproduction,
  type Reproduction,
  pointCases,
  regressionSectionLines,
  passUsable,
  pathsToObserve,
  reviewPhase,
  reviewRound,
  passYields,
  roundSummary,
  severityWords,
  shortDigest,
  stillPresentNote,
  toVerify,
  unreproducedInFix,
  VERIFICATION_SCHEMA,
  verificationInstruction,
  type Finding,
  type FindingLedger,
  type ReviewPass,
} from "./findings.js";
import {
  issueById,
  reopenCount,
  issueCommand,
  issueFileJson,
  issueIdOf,
  isUnsettled,
  issueMarkdown,
  ISSUES_COMMAND,
  ISSUES_FILE,
  fitsOneJob,
  writeTextFileCommand,
  writtenText,
  ISSUES_MARKDOWN,
  issueTableRows,
  readIssuesCommand,
  writeIssuesCommand,
  writtenJson,
  ISSUES_DIR,
  type IssueTable,
  type Rejection,
} from "./issues.js";
import { CODE_REVIEW_CONTRACT, CODE_REVIEW_SCHEMA, clip, codeReviewInstruction, describeComment, describeCoverage, isBlocking, type PassAspect } from "./ocr.js";
import { ASPECTS, type Aspect, type RuleGroup } from "./kit/aspects.js";
import { fitJob } from "./kit/bounds.js";
import { REVIEW_DIR } from "./kit/constants.js";
import { ASSIGNMENT_BUDGET_CHARS, reviewFile, type FileSpill, type Fitted } from "./kit/fit.js";
import { feedbackText, fitParts, fitWhole, type FeedbackItem } from "./fit-assignment.js";
import type { Lead } from "./kit/leads.js";
import { staticBaseCommand, staticCommand } from "./kit/measurements.js";
import { changeFilesCommand, givenLeads, leadsState, recordedRuleGroups, rulesFile, ruleWriteCommands, testGaps } from "./review-aspects.js";
import {
  checkCommands,
  commandLabel,
  commandsFor,
  commandsInTier,
  describeFormatters,
  formattersFor,
  lintersFor,
  isTiered,
  type ProfileCommand,
  commandSummary,
  commandStatement,
  enforcedProtectedPaths,
  finalCommands,
  finalReusable,
  harnessName,
  isTestPath,
  contextName,
  contextRefs,
  issueRef,
  listAnd,
  parseProfile,
  pinnedRefs,
  requestedIssue,
  principlesRef,
  ProfileError,
  type Profile,
  runnerGuidance,
  testingGuidance,
} from "./profile.js";
import {
  candidateCommands,
  commitMessage,
  deliverCommands,
  finalJobCommands,
  classFixNote,
  implementInstruction,
  planInstruction,
  planRevisionInstruction,
  pullRequestDescription,
  releaseNoteOf,
  redCommands,
  snapshotText,
  withoutPrivateReferences,
} from "./prompts.js";
import { BENCH_SCHEMA } from "./bench.js";
import {
  ACCEPTANCE_CONTRACT,
  ACCEPTANCE_SCHEMA,
  acceptanceFeedback,
  acceptanceInstruction,
  acceptanceTag,
  BODY_CORRECTION_TAG,
  bodyCorrectionFeedback,
  bodyProblems,
  checkFeedback,
  MAX_BODY_CORRECTIONS,
  onlyBodyMisses,
  checkProblems,
  closingLine,
  DELIVERY_CHECK,
  deliveredCommit,
  deliveryCheckCommands,
  deliveryOptions,
  inconclusive,
  MAX_ACCEPTANCE_ATTEMPTS,
  parseAcceptance,
  releaseNoteResult,
  unmet,
  writtenBody,
} from "./delivery-acceptance.js";
import type { ReleaseNote } from "./release-note.js";
import { finalSections } from "./final.js";
import { freshNote, freshSessionPolicy, implementerSessionChoice, type FreshSessionPolicy, type SessionChain, type SessionChoice } from "./fresh-session.js";
import { handoffLines, type Handoff } from "./handoff.js";
import { CHANGE_DIFF, changeDiffCommand, writtenDiff, type ChangeDiff } from "./change-diff.js";
import { contextPart, reviewBackground, type RunContext } from "./run-context.js";
import { arbitration, judgeArbiterRun, type Arbitration } from "./arbitration.js";
import { fileIndex, VERIFICATION_CONTRACT } from "./review-common.js";
import {
  asFindingId,
  deferredSectionLines,
  describeRuling,
  designPointCommand,
  pinnedTexts,
  proofContent,
  proofTools,
  proofResult,
  proofRun,
  proofTestRef,
  rulingSectionLines,
  RULING_CONTRACT,
  RULING_SCHEMA,
  type ProofTest,
  type Undecidable,
} from "./rulings.js";
import { arbiterInstruction, arbiterRevisionInstruction } from "./arbiter.js";
import {
  describeAttempt,
  describeTest,
  findingTestBatchJob,
  greenRun,
  parseReproduction,
  pinRedJob,
  ranInBatch,
  regressionState,
  REPRODUCTION_CONTRACT,
  REPRODUCTION_SCHEMA,
  reproductionInstruction,
  reproductionRuns,
  TEST_BATCH_TAG,
  testBatch,
  type FindingTest,
  type WaitingTest,
} from "./test-first.js";
import { describeReuse, inputsComputed, inputsJob } from "./final-reuse.js";
import { answeredAsImplementer, cleanRun, codeReview, finalRun, hasContractBoundWork, implementerRecord, latestImplementerRecord, observedChecks, plannerRecord, reportText, resolvedFinalRun, validatorById, verifiedChecks } from "./validators.js";
import { roleInput } from "./roles.js";
import { MAX_FAILED_REVERT_READS, REVERT_PATCH_FILE, revertPatchReadJob, revertPatchState, type RevertPatchState } from "./revert-patch.js";
import type { PassYield } from "./review-yield.js";
import { loopCandidates } from "./loop.js";
import {
  baseMoves,
  changelogAfterMove,
  changelogSettledStep,
  hasConflictMarkers,
  incomingLines,
  integrationLine,
  INTEGRATION_QUESTION,
  MAX_BASE_MOVES,
  MAX_RESOLUTIONS,
  parseResolution,
  refreshes,
  RESOLUTION_CONTRACT,
  RESOLUTION_SCHEMA,
  resolutionInstruction,
  sourceName,
  type Refresh,
} from "./integrate.js";
import type { ChangelogStep } from "./kit/changelog.js";
import { CLOSING_MAX_PAGES, CLOSING_PER_PAGE, failedReads, PULLS_MAX_PAGES, PULLS_PER_PAGE, requestWithoutOverride, SKIPPED_OUTCOME, TIMELINE_MAX_PAGES, TIMELINE_PER_PAGE, MAX_FAILED_TRIAGE_READS, triageOf, triageOverride, triageQueries, type TriageOverride } from "./triage.js";

export const GRAPH_ID = "issue-fix";
export const GRAPH_VERSION = "0.51.0";

/** Graph bookkeeping; everything else is read back from recorded evidence. */
export interface FixPrivateState {
  /** `view.current.attempt` as of the last call: unchanged by a resume, only by a reentry of Fix. */
  attempt: number;
  /** The generation this attempt actually started at (design-run-convergence.md
   * §4.1): no longer a fence on which evidence is visible — evidence is scoped
   * by candidate identity (`forIdentity`) so a reentry does not re-earn what an
   * unchanged candidate already earned — only a marker of when *this* attempt
   * began, to tell an implementer run that predates a reentry (stale: it ran
   * before the reentry asked for anything new) from one that answers it. */
  attemptGeneration: number;
  /** Corrections the graph dispatched in Fix in this attempt. */
  corrections: number;
  /**
   * The candidate digest on which the graph last asked the implementer to restate its decision record with the
   * acceptance coverage, because the record on hand came from recovery work (`acceptanceStep`): once per candidate.
   */
  coverageRestated?: string;
}

const asSchema = (text: string): Record<string, unknown> => JSON.parse(text) as Record<string, unknown>;

/** What one advance call works from: the run's profile and the definition it gives. */
interface Context {
  profile: Profile;
  definition: GraphDefinition;
  /** The request's override of Triage for this run (`triageOverride`). */
  override: TriageOverride;
}

/**
 * The graph definition for a profile. The step set and requirement ids are
 * fixed by the profile: `builds` exists when the profile has build commands,
 * `changelog-entry` when it names a changelog. Statements are generated from
 * the profile, so they say what is checked for this repository.
 */
export function definitionFor(profile: Profile): GraphDefinition {
  const further = commandsFor(profile, "passes");
  const buildCommands = commandsFor(profile, "builds");
  const requirements: Requirement[] = [
    // Triage's one requirement (docs/design-issue-fix-graph.md, "The delivery step").
    {
      id: REQUIREMENT_TRIAGE,
      statement: `The issue's state, its timeline's pull request cross-references with the issues each closes (up to ${TIMELINE_PER_PAGE * TIMELINE_MAX_PAGES} events, read to the last page unless a pull request closes the issue), the pull requests GitHub records as closing it (up to ${CLOSING_PER_PAGE * CLOSING_MAX_PAGES}) and the ${PULLS_PER_PAGE * PULLS_MAX_PAGES} newest pull requests of every state of ${profile.issues.owner}/${profile.issues.repo} (for the head branch fix/<issue> the graph delivers) were read for the one issue the request names, and the decision recomputes from them and the request's override (ignorePullRequests, force): the run is skipped, as a success with the outcome skipped naming the pull request, when the issue is closed or any pull request, open, merged or closed, closes it (a closing keyword in its title or body, a GitHub closing reference, or that head branch), and goes on to Fix otherwise; a pull request that only mentions the issue never skips it.`,
      evidenceSchema: "github-read-v1",
      // The receipt rests on what was read, not on the workspace: Fix's changes never invalidate it.
      identityArtifactSchema: TRIAGE_READ_CONTRACT,
    },
    {
      id: REQUIREMENT_DECISIONS,
      statement:
        "The implementer's decision record is ready, names the regression test and the production caller, gives every unclear point a tier and a basis, takes an option for every behaviour point, and marks no product point chosen.",
      evidenceSchema: "decision-record-v2",
      identityArtifactSchema: "decision-record-v2",
    },
    {
      id: REQUIREMENT_REPRODUCES,
      statement: `In a prepared checkout of the base commit with only the change's test files applied, the named regression test fails by assertion (${profile.runner.reproducesEvidence}), and the check changed no file. When that checkout cannot even build the test alone, a prepared checkout of the full candidate with the implementer's own patch reverting just the behavioral change applied instead — the revert touching no test file — stands in, and the same build-and-fail-by-assertion rule applies there.`,
      evidenceSchema: "checkout-command-v1",
    },
    {
      id: REQUIREMENT_PASSES,
      statement: `In a prepared checkout of the full change, the named regression test passes${further.length > 0 ? ` and ${listAnd(further.map(commandStatement))}` : ""}, and the checks changed no file.`,
      evidenceSchema: "checkout-command-v1",
    },
    ...(buildCommands.length > 0
      ? [
          {
            id: REQUIREMENT_BUILDS,
            statement: `In the same checkout of the full change, ${listAnd(buildCommands.map(commandLabel))} all pass and change no file.`,
            evidenceSchema: "checkout-command-v1",
          },
        ]
      : []),
    {
      id: REQUIREMENT_SCOPE,
      statement:
        (enforcedProtectedPaths(profile).length > 0
          ? `Every changed path is inside the repository and outside ${listAnd(enforcedProtectedPaths(profile))}, except those the decision record names with a reason.`
          : "Every changed path is inside the repository.") +
        (profile.lintConfig !== undefined ? ` ${listAnd(profile.lintConfig)}, which configure the repository's linters, are unchanged unless an answer of the operator in this run allows the edit.` : ""),
      evidenceSchema: "checkout-command-v1",
    },
    ...(profile.changelog !== undefined
      ? [
          {
            id: REQUIREMENT_CHANGELOG,
            statement: `The change adds a list entry to ${profile.changelog.path} inside its first "## " release section.`,
            evidenceSchema: "workspace-bytes-v1",
          },
        ]
      : []),
    {
      id: REQUIREMENT_REVIEW,
      statement: `In each discovery round the current change was reviewed by read-only ${harnessName(profile.roles.reviewer)} passes for the correctness, maintainability and security aspects in turn, each with the aspect's rule file (the shipped aspect rules with the project's rules over them, the profile's own review rules for correctness) and its own sweep; the maintainability reviewer's first pass judged each lead the graph computed from the change's static measurements, test map and whole-repository searches, and a confirmed finding raised from a reuse, split-function, crap or weak-test lead is critical; a verify-only round's one pass gave every open finding of every aspect its status. The latest review pass on the current change, following open-code-review's delegation workflow in this generation, reviewed every changed file, test files included, skipped none, and gave a status for every open finding it owed; every critical or high finding it raised was refuted by an independent read-only verifier with quotes that match the change, dismissed by a design ruling that holds, or deferred by the operator; and no finding of the run, medium ones of the last discovery round included, is confirmed and unfixed, disputed, contested as a design conflict without a ruling, or awaiting verification.`,
      evidenceSchema: CODE_REVIEW_CONTRACT,
      // A qualified replacement of the ruling validator invalidates code review receipts that relied on rulings.
      prerequisiteRequirementIds: [REQUIREMENT_RULING],
    },
    // Review's further requirements: the profile's `final` tier, run once after code review converged.
    ...(commandsFor(profile, "final-checks").length > 0
      ? [
          {
            id: REQUIREMENT_FINAL,
            statement: `In a prepared checkout of the reviewed change, ${listAnd(commandsFor(profile, "final-checks").map(commandLabel))} all pass and change no file.`,
            evidenceSchema: "checkout-command-v1",
          },
        ]
      : []),
    ...(commandsFor(profile, "bench-gates").length > 0
      ? [
          {
            id: REQUIREMENT_BENCH,
            statement: `In a prepared checkout of the reviewed change, ${listAnd(commandsFor(profile, "bench-gates").map(commandLabel))} succeed${commandsFor(profile, "bench-gates").length === 1 ? "s" : ""} and change${commandsFor(profile, "bench-gates").length === 1 ? "s" : ""} no file, and the benchmark report it writes (${BENCH_SCHEMA}) is complete and every hard gate holds in it: results exact, no failed timed call, accounted memory within its budget, no outstanding owned resource, and a preflight that fits both sizes. Timings are reported only, never judged.`,
            evidenceSchema: "checkout-command-v1",
          },
        ]
      : []),
    // Integrate's one requirement (docs/design-issue-fix-graph.md, "Integrate").
    {
      id: REQUIREMENT_INTEGRATED,
      statement: `After Review accepted the change, the run's base was refreshed from where it came from (the remote's branch fetched by GraphLoom outside every job, or the clone's checked-out HEAD) and the change sits on what the latest refresh on the current change found: the base had not moved, or the change was carried onto the new head with every conflict resolved and no conflict marker left in the files that conflicted, after which Fix's and Review's checks were accepted again on the change as integrated; after ${MAX_BASE_MOVES} moves of the base in a run, the base it last moved to stands.`,
      evidenceSchema: "run-base-refresh-v1",
    },
    // Arbitrate's one requirement (docs/design-issue-fix-graph.md, "Requirements and validators").
    {
      id: REQUIREMENT_RULING,
      statement:
        "An arbiter that neither wrote nor reviewed the change ruled on the design point with statements quoted from the issue, its thread or the pinned documents, code citations that match the candidate and proof tests whose recorded runs behave as claimed; or the operator ruled on the point or declined it.",
      evidenceSchema: RULING_CONTRACT,
      // A ruling is an artifact: its receipt holds while the ruling and the files it observed stand, not only while the
      // whole candidate does, so a later edit elsewhere (the fixer's, after review-stands) leaves it valid.
      identityArtifactSchema: RULING_CONTRACT,
    },
  ];
  const bindings: Record<string, ValidatorBinding> = {
    [REQUIREMENT_TRIAGE]: { requirementId: REQUIREMENT_TRIAGE, validatorId: "triage-decision", version: "1" },
    [REQUIREMENT_INTEGRATED]: { requirementId: REQUIREMENT_INTEGRATED, validatorId: "integrated-base", version: "1" },
    [REQUIREMENT_RULING]: { requirementId: REQUIREMENT_RULING, validatorId: "design-ruling", version: "1" },
    [REQUIREMENT_BENCH]: { requirementId: REQUIREMENT_BENCH, validatorId: "bench-gates", version: "1" },
    [REQUIREMENT_FINAL]: { requirementId: REQUIREMENT_FINAL, validatorId: "final-checks", version: "1" },
    [REQUIREMENT_DECISIONS]: { requirementId: REQUIREMENT_DECISIONS, validatorId: "decisions-recorded", version: "1" },
    [REQUIREMENT_REPRODUCES]: { requirementId: REQUIREMENT_REPRODUCES, validatorId: "red-reproduces", version: "1" },
    [REQUIREMENT_PASSES]: { requirementId: REQUIREMENT_PASSES, validatorId: "green-passes", version: "1" },
    [REQUIREMENT_BUILDS]: { requirementId: REQUIREMENT_BUILDS, validatorId: "build-checks", version: "1" },
    [REQUIREMENT_SCOPE]: { requirementId: REQUIREMENT_SCOPE, validatorId: "write-scope", version: "1" },
    [REQUIREMENT_CHANGELOG]: { requirementId: REQUIREMENT_CHANGELOG, validatorId: "changes-entry", version: "1" },
    // v3: honours design rulings and deferred points, and a design conflict without a ruling blocks. v4: aspects and leads.
    [REQUIREMENT_REVIEW]: { requirementId: REQUIREMENT_REVIEW, validatorId: "open-code-review", version: "4" },
  };
  const reviewRequirements: string[] = requirements.map((r) => r.id).filter((id) => id === REQUIREMENT_REVIEW || id === REQUIREMENT_FINAL || id === REQUIREMENT_BENCH);
  const fixRequirements = requirements.map((r) => r.id).filter((id) => !reviewRequirements.includes(id) && id !== REQUIREMENT_RULING && id !== REQUIREMENT_TRIAGE && id !== REQUIREMENT_INTEGRATED);
  return {
    graphId: GRAPH_ID,
    version: GRAPH_VERSION,
    privateStateSchema: "issue-fix-private-v1",
    resultContracts: [
      // Anchors Triage's receipt to its last read (no agent answers under it).
      { name: TRIAGE_READ_CONTRACT, schema: { type: "object" }, evidenceKind: "other" },
      { name: "decision-record-v2", schema: asSchema(DECISION_RECORD_SCHEMA), evidenceKind: "other" },
      { name: VERIFICATION_CONTRACT, schema: asSchema(VERIFICATION_SCHEMA), evidenceKind: "other" },
      // "other", not "review": the controller shows a validator only the latest review-kind record of a candidate, and the
      // code review validator must see every aspect's passes on it, as the graph does (each pass owes only its aspect's statuses).
      { name: CODE_REVIEW_CONTRACT, schema: asSchema(CODE_REVIEW_SCHEMA), evidenceKind: "other" },
      // "other", so an arbiter's ruling never counts as the code review's independent review evidence.
      { name: RULING_CONTRACT, schema: asSchema(RULING_SCHEMA), evidenceKind: "other" },
      // The implementer's failing tests for behavioral findings, before it fixes them (test-first.ts).
      { name: REPRODUCTION_CONTRACT, schema: asSchema(REPRODUCTION_SCHEMA), evidenceKind: "other" },
      // The independent check of an arbiter's proof tests against the profile's testing rules (proof-rules.ts).
      { name: PROOF_RULES_CONTRACT, schema: asSchema(PROOF_RULES_SCHEMA), evidenceKind: "other" },
      // How the resolver settled the conflicts of carrying the change onto a moved base (integrate.ts).
      { name: RESOLUTION_CONTRACT, schema: asSchema(RESOLUTION_SCHEMA), evidenceKind: "other" },
      // The independent reader's judgement of the delivered change against the issue's own words (delivery-acceptance.ts).
      { name: ACCEPTANCE_CONTRACT, schema: asSchema(ACCEPTANCE_SCHEMA), evidenceKind: "other" },
    ],
    // Triage, then Fix ⇄ Review, then Integrate, and Arbitrate, which only the supervisor enters and leaves (docs/design-issue-fix-graph.md, "The graph's topology").
    stages: [
      { id: TRIAGE_STAGE, name: "Triage", requirementIds: [REQUIREMENT_TRIAGE] },
      { id: FIX_STAGE, name: "Fix", requirementIds: fixRequirements },
      { id: REVIEW_STAGE, name: "Review", requirementIds: reviewRequirements },
      { id: INTEGRATE_STAGE, name: "Integrate", requirementIds: [REQUIREMENT_INTEGRATED] },
      // Entered only on the graph's offer: a handover naming a design conflict without a ruling (arbitrationOffer).
      { id: ARBITRATE_STAGE, name: "Arbitrate", requirementIds: [REQUIREMENT_RULING], entry: "supervisor", maxVisits: profile.maxRulings + OPERATOR_VISITS, enterWhenOffered: true },
    ],
    edges: [
      { from: TRIAGE_STAGE, to: FIX_STAGE },
      { from: FIX_STAGE, to: REVIEW_STAGE },
      { from: REVIEW_STAGE, to: FIX_STAGE },
      { from: REVIEW_STAGE, to: INTEGRATE_STAGE },
      { from: INTEGRATE_STAGE, to: FIX_STAGE },
      { from: ARBITRATE_STAGE, to: FIX_STAGE },
      { from: ARBITRATE_STAGE, to: REVIEW_STAGE },
    ],
    start: TRIAGE_STAGE,
    // Triage ends a run that skips an issue with a pull request; Integrate ends one that delivers.
    terminal: [TRIAGE_STAGE, INTEGRATE_STAGE],
    approvals: [
      {
        id: DESIGN_RULING_APPROVAL,
        stageId: ARBITRATE_STAGE,
        description: "Rule on a design question the arbiter could not decide",
        inputs: [
          { name: "finding", pattern: "[FI][0-9]+", required: true, description: "The design point the blocker names (F<n> or I<n>)" },
          { name: "ruling", pattern: "implementation-stands|review-stands", required: true, description: "Which design stands" },
          { name: "note", description: "The design basis, in a sentence or two" },
        ],
      },
      {
        id: REGRESSION_TEST_APPROVAL,
        stageId: FIX_STAGE,
        description: "Take the change's version of a pinned regression test the change cannot keep together with the repository's checks, once it fails by assertion with the finding's fix reverted and passes with it (decline: keep the pinned bytes)",
        inputs: [
          { name: "finding", pattern: "[FI][0-9]+(,[FI][0-9]+)*", required: true, description: "The finding(s) whose regression test the blocker names (F<n> or I<n>), several separated by commas" },
          { name: "note", description: "Why, in a sentence or two; the implementer and the pull request are told" },
        ],
      },
    ],
    requirements,
    defaultValidators: requirements.map((r) => bindings[r.id]!),
    environment: withGraphCheck(profile),
    ...(profile.budgets !== undefined ? { defaultBudgets: { ...profile.budgets } } : {}),
    // The toolchains this repository's runs need (docs/design-toolchains.md §2); the task's own block overrides them.
    ...(profile.toolchains !== undefined ? { toolchains: { ...profile.toolchains } } : {}),
    agentRoles: agentRoles(profile),
    // The supervisor harness this repository's runs prefer (design-supervisor-harnesses.md §7.6).
    supervisor: structuredClone(profile.supervisorPreference),
  };
}

/**
 * The profile's environment declaration, plus the graph's own check after the
 * profile's (`graphCheck`).
 */
function withGraphCheck(profile: Profile): EnvironmentDeclaration {
  const environment = structuredClone(profile.environment);
  return { ...environment, checks: [...(environment.checks ?? []), graphCheck(profile)] };
}

/**
 * The id of the graph's one environment check. The controller runs a graph's
 * checks and preparation as one command job, and the SDK refuses a declaration
 * of more than 16 commands (MAX_ENVIRONMENT_COMMANDS in profile.ts), so what
 * the graph needs of the environment is one command, not one per need: the
 * profile keeps 15 (MAX_PROFILE_ENVIRONMENT_COMMANDS).
 */
export const GRAPH_CHECK_ID = "issue-fix";
/** The keys of the lines the graph's check prints: the plugin's directory, which the static tools run from, and Go's root, which the confined Go tool binds (empty when there is no Go). */
export const ENV_PLUGIN_ROOT = "plugin-root";
export const ENV_GO_ROOT = "go-root";

/**
 * The graph's environment check: the profile's documents in the target
 * repository exist at the base commit (so a task whose repository dropped one
 * is refused by `graphloom check` and `doctor --task` rather than stopped at
 * the start of Fix), then it prints `plugin-root=<dir>` and `go-root=<dir>`
 * for the review's confined static tools (as pr-review's `plugin-root` check
 * finds the plugin). The documents come first, so a missing one leads the
 * failure's detail.
 */
export function graphCheck(profile: Profile): EnvironmentCommand {
  const script = [
    CONTEXT_CHECK_SCRIPT,
    'r=${GRAPHLOOM_PLUGIN_ROOT:-}; [ -n "$r" ] || { echo "GRAPHLOOM_PLUGIN_ROOT is not set: GraphLoom sets it to the plugin\'s directory for environment checks" >&2; exit 127; }',
    'r=$(cd "$r" && pwd -P) || exit 1',
    // An inherited GOROOT naming a toolchain go cannot find stops go; the root go finds for itself is the one to bind then.
    "g=$(go env GOROOT 2>/dev/null || (unset GOROOT; go env GOROOT) 2>/dev/null || true)",
    `printf '${ENV_PLUGIN_ROOT}=%s\\n${ENV_GO_ROOT}=%s\\n' "$r" "$g"`,
  ].join("\n");
  return { id: GRAPH_CHECK_ID, argv: ["sh", "-c", script, GRAPH_CHECK_ID, ...contextDocumentPaths(profile)] };
}

/** A value the graph's environment check printed (`plugin-root`, `go-root`), from its latest passing run; undefined when empty or absent. */
function graphEnvironment(evidence: EvidenceRecord[], key: string): string | undefined {
  const lines = (environmentStdout(evidence, GRAPH_CHECK_ID) ?? "").split("\n");
  const value = lines.filter((l) => l.startsWith(`${key}=`)).at(-1)?.slice(key.length + 1).trim();
  return value || undefined;
}

/**
 * The roles the profile assigns harnesses to, for `graphloom doctor --task`:
 * the implementer writes; the reviewer, the verifier and the arbiter read,
 * and the verifier must not share the reviewer's harness (parseProfile
 * refuses that). The arbiter's independence is its session's, not its
 * harness's, so it names no `distinctFrom`.
 */
export function agentRoles(profile: Profile): AgentRoleDeclaration[] {
  return [
    { role: "implementer", harness: profile.roles.implementer, access: "write", setting: "harnesses.implementer" },
    { role: "reviewer", harness: profile.roles.reviewer, access: "read", setting: "harnesses.reviewer" },
    { role: "verifier", harness: profile.roles.verifier, access: "read", distinctFrom: ["reviewer"], setting: "harnesses.verifier" },
    { role: "arbiter", harness: profile.roles.arbiter, access: "read", setting: "harnesses.arbiter" },
  ];
}

/** The graph: its definition and routing both come from the task's profile (`config`). */
export function createGraph(): GraphPlugin {
  return {
    describe: (config?: unknown) => {
      const profile = parseProfile(config);
      const delivery = deliveryOptions(profile);
      if ("problem" in delivery) throw new ProfileError(delivery.problem);
      const fresh = freshSessionPolicy(profile);
      if ("problem" in fresh) throw new ProfileError(fresh.problem);
      return definitionFor(profile);
    },
    advance: advanceFix,
    loopCandidates,
  };
}

export { requestedIssue };

export function advanceFix(view: RunView): GraphDecision {
  let profile: Profile;
  try {
    profile = parseProfile(view.config);
  } catch (err) {
    if (!(err instanceof ProfileError)) throw err;
    return stop({ needs: "environment", reason: "incompatible task", blocker: err.message, retryable: false }, "reject a task without a usable profile");
  }
  const delivery = deliveryOptions(profile);
  if ("problem" in delivery) return stop({ needs: "environment", reason: "incompatible task", blocker: delivery.problem, retryable: false }, "reject a task whose profile has an unusable delivery section");
  const fresh = freshSessionPolicy(profile);
  if ("problem" in fresh) return stop({ needs: "environment", reason: "incompatible task", blocker: fresh.problem, retryable: false }, "reject a task whose profile has an unusable implementer section");
  const issue = requestedIssue(view.task.request, profile);
  if (issue === undefined) {
    return stop({ needs: "environment", reason: "incompatible task", blocker: `the request names no ${profile.issues.owner}/${profile.issues.repo} issue`, retryable: false }, "reject a request without an issue");
  }
  // The request's override of Triage for this run (ignorePullRequests, force), data only the plugin reads.
  const overridden = triageOverride(view.task.request);
  if ("problem" in overridden) return stop({ needs: "environment", reason: "incompatible task", blocker: overridden.problem, retryable: false }, "reject a request with a malformed Triage override");
  const ctx: Context = { profile, definition: definitionFor(profile), override: overridden.override };
  const state = readPrivate(view);
  // Once Integrate moved the run's base, a receipt bound to the candidate before the move no longer holds: the
  // controller invalidates it when it next validates, and the graph earns it again on the integrated change first.
  const moved = baseMoves(view.evidence) > 0;
  const stale = (x: RunView["receipts"][number]): boolean => moved && x.acceptedIdentity?.candidate !== undefined && x.acceptedIdentity.candidate !== view.candidateDigest;
  const accepted = (id: string): boolean => {
    const stage = ctx.definition.stages.find((s) => s.id === id)!;
    return stage.requirementIds.every((r) => view.receipts.some((x) => x.stageId === id && x.requirementId === r && x.valid && !stale(x))) && view.openAttempt?.[id] !== true;
  };
  const work = (id: string): GraphDecision =>
    id === TRIAGE_STAGE ? triage(ctx, view, issue, state)
    : id === INTEGRATE_STAGE ? integrate(ctx, view, issue, state)
    : withConflictOffer(ctx, view, id === FIX_STAGE ? fix(ctx, view, issue, state) : review(ctx, view, issue, state));
  // A skipped issue ends here, on the evidence Triage was accepted on, and Triage is never read again.
  if (accepted(TRIAGE_STAGE)) {
    // From the accepted receipt's own evidence: a later read (a supervisor's) cannot turn a proceed into a skip.
    const refs = new Set(view.receipts.filter((x) => x.stageId === TRIAGE_STAGE && x.valid).flatMap((x) => x.evidenceRefs));
    const decided = triageOf(view.evidence.filter((e) => refs.has(e.ref)), profile, issue, ctx.override);
    if ("triage" in decided && decided.triage.kind === "decided" && decided.triage.outcome === "skip") {
      // The run's result: a success with the outcome `skipped`, whose blocker field, "none" for a delivery, says
      // what was skipped and why, so no operator surface reads it as delivered work.
      return stop({ reason: "complete", blocker: clip(decided.triage.message, 500), evidenceRefs: decided.triage.refs, outcome: SKIPPED_OUTCOME }, decided.triage.message);
    }
  }
  const topology = view.topology;
  // Arbitrate's work while the supervisor's side visit of it is open.
  if (topology?.sideVisit?.stageId === ARBITRATE_STAGE) return arbitrate(ctx, view, issue, state, topology.sideVisit.attempt);
  if (topology !== undefined && topology.path.length > 0) {
    // An integration whose conflicts or changelog are not yet settled is Integrate's own work, before the checks run again.
    if (integrating(view) && ((refreshes(view.evidence).at(-1)?.payload.conflictTotal ?? 0) > 0 || changelogWork(ctx, view, state) !== undefined)) return work(INTEGRATE_STAGE);
    // The first live-path node that is open or lacks a receipt.
    const open = topology.path.find((v) => !accepted(v.stageId));
    if (open !== undefined) return work(open.stageId);
    // Triage is accepted and decided to proceed: Fix is the next node.
    if (topology.path.at(-1)!.stageId === TRIAGE_STAGE) return work(FIX_STAGE);
    if (topology.path.at(-1)!.stageId === FIX_STAGE) {
      // Fix is the path's last node and accepted: the fixer's design conflicts go to the supervisor first, then on to Review.
      const contested = fixerHandover(ctx, view, state);
      if (contested !== undefined) return contested;
      return !accepted(REVIEW_STAGE) ? work(REVIEW_STAGE) : accepted(INTEGRATE_STAGE) ? deliver(ctx, view, issue, state) : work(INTEGRATE_STAGE);
    }
    // Review accepted at the tail: on to Integrate along review → integrate, and delivery once Integrate is accepted.
    if (topology.path.at(-1)!.stageId === REVIEW_STAGE && !accepted(INTEGRATE_STAGE)) return work(INTEGRATE_STAGE);
    return deliver(ctx, view, issue, state);
  }
  // A caller that shows no topology: the first graph-entered stage that is incomplete or open.
  if (integrating(view) && ((refreshes(view.evidence).at(-1)?.payload.conflictTotal ?? 0) > 0 || changelogWork(ctx, view, state) !== undefined)) return work(INTEGRATE_STAGE);
  const stage = ctx.definition.stages.find((s) => s.entry !== "supervisor" && !accepted(s.id));
  if (stage === undefined) return deliver(ctx, view, issue, state);
  if (stage.id === REVIEW_STAGE) {
    const contested = fixerHandover(ctx, view, state);
    if (contested !== undefined) return contested;
  }
  return work(stage.id);
}

/** The findings ledger as the graph reads it: rulings count on Arbitrate's receipts under the bindings admitted now. */
function ledgerOf(view: RunView, profile: Profile, evidence: EvidenceRecord[] = view.evidence): FindingLedger {
  return findingLedger(evidence, { receipts: view.receipts, bindings: view.validatorBindings, profile });
}

/**
 * Fix is accepted on its other work and the fixer contests findings no ruling
 * holds for: the graph hands the run to the supervisor from Fix, naming each,
 * instead of moving to Review. Undefined when there is none.
 */
function fixerHandover(ctx: Context, view: RunView, state: FixPrivateState): GraphDecision | undefined {
  const ledger = ledgerOf(view, ctx.profile);
  // The fixer's conflicts, and the behavioral findings the implementer could not reproduce with a failing test.
  const contested = designConflicts(ledger).filter((f) => fixerRaised(ledger, f) || unreproducedInFix(f));
  if (contested.length === 0) return undefined;
  const named = contested.slice(0, 3).map((f) => describeConflict(ledger, f));
  const more = contested.length > named.length ? `; and ${contested.length - named.length} more` : "";
  const reads = view.evidence.filter((e) => issueCommand(e, ISSUES_COMMAND.read)?.ok === true).map((e) => e.ref).slice(-1);
  const fixer = contested.filter((f) => fixerRaised(ledger, f)).length;
  const unreproduced = contested.length - fixer;
  const what = [
    ...(fixer > 0 ? [`the fixer contests ${fixer} finding(s) as contradicting the project's design`] : []),
    ...(unreproduced > 0 ? [`the implementer could not reproduce ${unreproduced} behavioral finding(s) with a test that fails on the reviewed change, so it changed no code for them`] : []),
  ].join(", and ");
  return supervise(
    {
      reason: `${conflictLead(contested, "Fix")} A review-stands ruling leaves along ${ARBITRATE_STAGE} → ${FIX_STAGE} (one correction), implementation-stands along ${ARBITRATE_STAGE} → ${REVIEW_STAGE} (a forward move). If the implementer is avoiding work, reenter Fix with your own instruction instead. Details: Fix is accepted on its other work, and ${what}, with no ruling for them: ${named.join("; ")}${more}.`,
      evidenceRefs: reads,
      offers: [arbitrationOffer(contested)],
    },
    "hand the fixer's design conflict to the supervisor from the accepted Fix",
    JSON.stringify(state),
  );
}

/**
 * The lead of a design-conflict handover: the instruction first, so a reader
 * that clips the reason keeps it (docs/design-issue-fix-graph.md, "The
 * supervisor judges").
 */
function conflictLead(conflicts: Finding[], from: "Fix" | "Review"): string {
  const ids = conflicts.map((f) => issueIdOf(f.id));
  const shown = ids.slice(0, 5).join(", ") + (ids.length > 5 ? `, and ${ids.length - 5} more` : "");
  return `Design conflict without a ruling (${shown}): enter ${ARBITRATE_STAGE} from ${from} so the independent arbiter rules on ${ids[0]}, then return. A stop is refused while ${ARBITRATE_STAGE} can be entered; the graph asks the operator itself when the arbiter cannot decide or the ruling cap is reached.`;
}

/**
 * The graph's offer of Arbitrate (docs/design-graph-topology.md §5.6): the
 * node is entered only on it, and only from a handover that names a design
 * conflict without a ruling; the supervisor must enter it before stopping.
 */
function arbitrationOffer(conflicts: Finding[]): EntryOffer {
  const ids = conflicts.map((f) => issueIdOf(f.id));
  return {
    stageId: ARBITRATE_STAGE,
    reason: `${ids.length} design conflict(s) without a ruling (${ids.slice(0, 5).join(", ")}${ids.length > 5 ? ", …" : ""}): the independent arbiter rules on them; the operator is asked only when it cannot decide or the ruling cap is reached`,
    requiredBeforeStop: true,
  };
}

/**
 * Every handover from Fix or Review offers Arbitrate while a design conflict
 * has no ruling, not only the handovers about the conflict: a supervisor
 * handed a failing check can still send the conflict to the arbiter, and a
 * question it asks the operator keeps the offer for the episode that starts
 * with the answer (the controller carries the asking episode's offers), so an
 * answer that asks for a ruling can be carried out. The offer is required
 * before a stop only on the conflict's own handovers.
 */
function withConflictOffer(ctx: Context, view: RunView, decision: GraphDecision): GraphDecision {
  if (decision.action.type !== "supervise") return decision;
  const spec = decision.action.supervise;
  if ((spec.offers ?? []).some((o) => o.stageId === ARBITRATE_STAGE)) return decision;
  const conflicts = designConflicts(ledgerOf(view, ctx.profile));
  if (conflicts.length === 0) return decision;
  return { ...decision, action: { type: "supervise", supervise: { ...spec, offers: [...(spec.offers ?? []), { ...arbitrationOffer(conflicts), requiredBeforeStop: false }] } } };
}

/**
 * Triage: the issue, its timeline and the repository's pull requests are read,
 * each once, then the decision is validated. A read that failed is retried and,
 * after MAX_FAILED_TRIAGE_READS failures since the last resume, handed to the
 * supervisor: Triage never proceeds, or skips, on a read it did not get. Fix
 * reuses the issue read as its snapshot.
 */
function triage(ctx: Context, view: RunView, issue: number, state: FixPrivateState): GraphDecision {
  const { profile } = ctx;
  // The reads of the current candidate identity, as Fix and Review take theirs: a restart at Triage reads again.
  const decided = triageOf(view.candidateDigest === undefined ? view.evidence : forIdentity(view.evidence, view.candidateDigest), profile, issue, ctx.override);
  const queries = triageQueries(profile, issue);
  if ("missing" in decided) {
    const failed = failedReads(view.evidence, decided.missing, (r) => isStaleFailure(r, view));
    if (failed.length >= MAX_FAILED_TRIAGE_READS) {
      const last = executorFailureOf(failed.at(-1)!);
      return supervise(
        { reason: `Triage could not read ${decided.missing} for ${issueRef(profile, issue)} (${failed.length} failed reads${last !== undefined ? `, the last: ${last.summary}` : ""}); it will not skip or proceed on a read it did not get`, evidenceRefs: failed.map((r) => r.ref) },
        "escalate a failed Triage read",
        JSON.stringify(state),
      );
    }
    const retry = failed.length > 0 ? "retry " : "";
    const job =
      decided.missing === GET_ISSUE.id
        ? triageJob(GET_ISSUE, "Fetch the issue", queries.issue)
        : decided.missing === LIST_ISSUE_TIMELINE.id
        ? triageJob(LIST_ISSUE_TIMELINE, "Fetch the issue's cross-references", queries.timeline)
        : decided.missing === LIST_ISSUE_CLOSING_PULLS.id
        ? triageJob(LIST_ISSUE_CLOSING_PULLS, "Fetch the pull requests GitHub records as closing the issue", queries.closing)
        : { ...triageJob(LIST_PULLS, "Fetch the repository's pull requests", queries.pulls), resultSchema: TRIAGE_READ_CONTRACT };
    const what =
      decided.missing === GET_ISSUE.id
        ? `read ${issueRef(profile, issue)}`
        : decided.missing === LIST_ISSUE_TIMELINE.id
        ? `read the pull requests that cross-reference ${issueRef(profile, issue)}`
        : decided.missing === LIST_ISSUE_CLOSING_PULLS.id
        ? `read the pull requests GitHub records as closing ${issueRef(profile, issue)}`
        : "list the repository's pull requests of every state";
    return withPrivate(dispatch(job, `${retry}${what} (Triage)`), state);
  }
  if (decided.triage.kind === "unresolved") {
    return supervise({ reason: `Triage cannot decide: ${decided.triage.problem}`, evidenceRefs: decided.triage.refs }, "escalate a Triage read that does not settle the decision", JSON.stringify(state));
  }
  // An issue the run goes on with must have reached it whole: a body the read cut is a question, never a plan from its start.
  if (decided.triage.outcome === "proceed") {
    const snapshot = issueSnapshot(view.candidateDigest === undefined ? view.evidence : forIdentity(view.evidence, view.candidateDigest), issue);
    const cut = snapshot !== undefined ? cutStop(view, issueRef(profile, issue), requirementCuts(issueRef(profile, issue), snapshot), "Triage") : undefined;
    if (cut !== undefined) return cut;
  }
  return withPrivate(validate({ stageId: TRIAGE_STAGE }, `validate Triage: ${decided.triage.outcome === "skip" ? "skip" : "proceed"}`), state);
}

function fix(ctx: Context, view: RunView, issue: number, state: FixPrivateState): GraphDecision {
  const { profile } = ctx;
  const snapshot = issueSnapshot(view.evidence, issue);
  if (snapshot === undefined) {
    return withPrivate(dispatch(githubJob(GET_ISSUE, "Fetch the issue", { owner: profile.issues.owner, repo: profile.issues.repo, number: issue }), `fetch ${issueRef(profile, issue)}`), state);
  }
  const comments = issueComments(view.evidence);
  if (comments === undefined) {
    return withPrivate(
      dispatch(
        githubJob(LIST_ISSUE_COMMENTS, "Fetch the issue comments", { owner: profile.issues.owner, repo: profile.issues.repo, number: issue, perPage: 100, maxPages: 5 }),
        `fetch the comments on ${issueRef(profile, issue)}`,
      ),
      state,
    );
  }
  // The comments are requirements too (later ones take precedence): one the read cut stops the run with the same question.
  const cut = cutStop(view, issueRef(profile, issue), requirementCuts(issueRef(profile, issue), snapshot, comments), "Fix");
  if (cut !== undefined) return cut;
  const snapshotResult = snapshotText(profile, snapshot.issue, comments.comments, comments.complete);
  if ("problem" in snapshotResult) return partialSnapshot(snapshotResult.problem, [snapshot.record.ref, comments.record.ref]);
  const snapshotBody = snapshotResult.text;
  // The context documents are read in this same step, once; every later step finds them in the evidence.
  const context = contextStep(profile, view, state);
  if ("decision" in context) return context.decision;
  const filed = contextRestore(view, context.docs, FIX_STAGE, state);
  if (filed !== undefined) return filed;
  // The plan and the implementer's decision record are their own artifacts,
  // not workspace bytes (design-run-convergence.md §4.1): they stay on
  // record, unscoped by generation or candidate, until an explicit new
  // diagnostic or work dispatch supersedes them — a reentry alone does not
  // invalidate either, so it does not re-earn a plan or implementation that
  // is already right.
  const reopened = view.openAttempt?.[FIX_STAGE] === true;

  // The operator's answers to the run's questions: every planner and implementer assignment quotes them as binding.
  const answers = operatorAnswers(view.evidence);
  const planRun = agentRuns(view.evidence, FIX_STAGE, "diagnostic").filter((r) => r.status === "completed").at(-1);
  // A plan continues the implementer's session, or, past the profile's fresh-session bounds, starts a fresh one; a
  // revision then gets the hand-off, the plan it revises and the context documents (a first plan's assignment is whole).
  const session = implementerSessionChoice(view, sessionPolicy(profile));
  if (planRun === undefined) {
    const revisit = agentRuns(view.evidence, FIX_STAGE, "diagnostic").some((r) => r.status === "completed");
    const changed = agentRuns(view.evidence, FIX_STAGE, "work").length > 0;
    const fitted: Fitted = revisit
      ? planRevision(ctx, view, issue, session, reentryFeedback(ctx, view), changed)
      : { text: planInstruction(profile, { issue, request: requestWithoutOverride(view.task.request), snapshot: snapshotBody, context: context.docs, answers }), spills: [] };
    const sections: AssignmentSections = revisit ? [] : [["the issue snapshot (the issue and its comments)", snapshotBody.length]];
    return dispatchAgent(view, { job: planJob(ctx, fitted.text, session), spills: fitted.spills, sections, ...freshOf(session) }, revisit ? "revisit the plan after returning to Fix (read-only)" : "plan the fix (read-only)", state);
  }
  const plan = parseDecisionRecord(planRun.output);
  if ("problem" in plan) {
    return supervise({ reason: `the plan returned no valid decision record: ${plan.problem}`, evidenceRefs: [planRun.record.ref] }, "escalate an invalid plan", JSON.stringify(state));
  }
  const planAnswered = answeredStep(view, answers, planRun, plan.record, agentRuns(view.evidence, FIX_STAGE, "diagnostic"), "the plan");
  if (planAnswered !== undefined && "feedback" in planAnswered) {
    const changed = agentRuns(view.evidence, FIX_STAGE, "work").length > 0;
    const fitted = planRevision(ctx, view, issue, session, items(planAnswered.feedback), changed, plan.record);
    return dispatchAgent(view, { job: planJob(ctx, fitted.text, session), spills: fitted.spills, sections: [], ...freshOf(session) }, "revise the plan with the operator's answer (read-only)", state);
  }
  if (planAnswered !== undefined) return supervise(planAnswered.escalate, planAnswered.summary, JSON.stringify(state));
  const blocked = notReady(plan.record, [planRun.record.ref], "the plan");
  if (blocked !== undefined) return blocked;

  const implemented = agentRuns(view.evidence, FIX_STAGE, "work").at(-1);
  // A reentry whose own implementer run predates it answers nothing new:
  // the same candidate that sent Fix back here is still the one on record.
  const stalePreReentry = reopened && implemented !== undefined && (implemented.record.generation ?? 0) < state.attemptGeneration;
  // The fixer may have marked issues fixed: read the file back before anything else.
  if (implemented !== undefined) {
    const read = issuesReadStep(view, FIX_STAGE, state);
    if (read !== undefined) return read;
    // A record naming the revert patch file: RED applies the bytes in the file, read back before anything judges them.
    const revert = revertPatchState(view.evidence);
    if (revert.kind === "unread" && revert.failedReads < MAX_FAILED_REVERT_READS) {
      return withPrivate(
        dispatch(revertPatchReadJob(), revert.failedReads > 0 ? `retry reading back the implementer's revert patch (${REVERT_PATCH_FILE})` : `read back the implementer's revert patch (${REVERT_PATCH_FILE})`),
        state,
      );
    }
  }
  // Every implementer job starts from the file as the graph last accepted it.
  const ledger = ledgerOf(view, profile);
  const restore = issuesRestore(view, ledger, FIX_STAGE, state, passYields(ledger));
  const implementer = (job: AgentJob, summary: string, next: FixPrivateState): GraphDecision => restore ?? dispatchAgent(view, job, summary, next);
  // Behavioral findings Review sent back are fixed test-first: their failing tests come before the implementer changes code.
  if (stalePreReentry) {
    // A finding that can only be fixed by changing a pinned test is the operator's decision, before any round is spent on it.
    const demand = pinDemandStep(view, state, ledgerOf(view, profile));
    if (demand !== undefined) return demand;
    const first = testFirstStep(ctx, view, state, restore);
    if (first !== undefined) return first;
  }
  if (implemented === undefined || implemented.status !== "completed" || stalePreReentry) {
    const job = implementJob(ctx, view, issue, plan.record, stalePreReentry ? reentryFeedback(ctx, view) : undefined);
    return implementer(
      job,
      implemented === undefined ? `implement the reviewed plan${job.fresh === undefined ? ", continuing the plan session" : ""}` : stalePreReentry ? "answer why Fix was re-entered with a fresh implementation pass" : "retry the implementation",
      state,
    );
  }
  const { record, run: recordRun } = implementerRecord(view.evidence);
  if (record !== undefined) {
    // A pinned regression test the implementer cannot keep with the checks goes to the operator as an approval, not prose.
    const pin = pinConflictStep(ctx, view, issue, state, record, implemented, implementer);
    if (pin !== undefined) return pin;
    // Dated by the run that gave the record: a later free-form work run (a supervisor's) answers nothing.
    const answered = answeredStep(view, answers, recordRun ?? implemented, record, agentRuns(view.evidence, FIX_STAGE, "work"), "the implementer");
    if (answered !== undefined && "feedback" in answered) {
      return implementer(implementJob(ctx, view, issue, plan.record, answered.feedback), "continue the implementation with the operator's answer", state);
    }
    if (answered !== undefined) return supervise(answered.escalate, answered.summary, JSON.stringify(state));
    const stopped = notReady(record, [implemented.record.ref], "the implementer");
    if (stopped !== undefined) return stopped;
  }

  const digest = view.candidateDigest;
  if (digest === undefined) {
    return supervise({ reason: "the controller reports no candidate digest for the worktree" }, "escalate a missing candidate digest", JSON.stringify(state));
  }
  // The checks below are genuinely candidate-anchored: RED, GREEN, the build
  // suite and the changelog entry are all earned once per workspace change
  // and stay valid, unscoped by generation, until the candidate changes again.
  // A check that failed (or, for RED, could not run) before the operator's latest
  // resume is the exception: the operator resumed because something changed
  // (often the environment), so it runs again, once. A failure recorded since
  // the resume is acted on below, so a failing check cannot loop.
  const current = forIdentity(view.evidence, digest);
  const test = record?.test;
  const results = evaluateFix(ctx, view, current, digest);
  const decisions = results.find((r) => r.requirementId === REQUIREMENT_DECISIONS)!;
  // The implementer's record is an earlier candidate's, and only free-form work (a supervisor's repair job, which
  // carries no result contract) has run on this one: no implementer answered for it. Ask it to confirm or update its
  // record for the change as it is. That is not a correction (nothing failed), so it spends none; the answer is bound
  // to the contract and dated by the digest it ends on, so it cannot repeat for the same candidate.
  if (record !== undefined && decisions.result.status === "inconclusive" && !hasContractBoundWork(current) && agentRuns(current, FIX_STAGE, "work").length > 0) {
    return implementer(implementJob(ctx, view, issue, record, [confirmRecordAsk(record)]), "ask the implementer to confirm or update its decision record: recovery work changed the change after it", state);
  }
  if (record !== undefined && test !== undefined && decisions.result.status === "passed") {
    const changes = profile.changelog?.path;
    if (changes !== undefined && latestFile(current, changes, digest) === undefined) {
      return withPrivate(observe({ paths: [changes] }, `observe ${changes} for the current change`), state);
    }
    // Runs of this test only: the record may rename it without changing the candidate.
    const argv = profile.runner.argv(test);
    const green = latestCheckoutRun(current, COMMAND.regression, "candidate", digest, argv);
    // A profile with cheap commands checks in two jobs: GREEN and the cheap
    // commands first, the full commands only once those passed.
    const tiered = isTiered(profile);
    const first = tiered ? "cheap" : undefined;
    const firstCommands = tiered ? commandsInTier(profile, "cheap") : checkCommands(profile);
    if (green === undefined || failedBeforeResume(current, green, firstCommands, view)) {
      return withPrivate(
        dispatch(
          checkJob(tiered ? "Cheap candidate checks" : "Candidate checks", { from: "candidate" }, candidateCommands(profile, test, first), true),
          green === undefined
            ? tiered ? "run GREEN and the cheap checks on the committed change" : "run GREEN and the build checks on the committed change"
            : "run GREEN and the " + (tiered ? "cheap" : "build") + " checks again: they failed before the operator's resume",
        ),
        state,
      );
    }
    // The cheap tier failing sends the correction back with that evidence; neither RED nor the full tier is paid for.
    const cheapFailed = tiered && !tierPassed(current, green, firstCommands, profile, test);
    const tests = green.checkout!.paths.filter((p) => isTestPath(profile, p));
    if (!cheapFailed && tests.length > 0) {
      const baseRed = latestCheckoutRun(current, COMMAND.regression, "base", digest, argv);
      if (baseRed === undefined || blockedBeforeResume(profile, baseRed, test, view)) {
        return withPrivate(
          dispatch(
            checkJob("RED check", { from: "base", paths: tests }, redCommands(profile, test), false),
            baseRed === undefined ? "run RED on the base commit with only the test files" : "run RED on the base commit again: it could not run before the operator's resume",
          ),
          state,
        );
      }
      // The base commit plus only the test files could not even build it:
      // the test depends on something this round's change added. Ask for a
      // patch undoing just the behavioral fix, then retry RED against the
      // full candidate with that patch reverted, instead of looping the
      // implementer on a generic "fix your code" correction that misdiagnoses
      // a structurally unfair check as a real defect.
      if (regressionBlocked(profile, baseRed, test)) {
        // A patch is only good for the candidate it was written against: the
        // implementer's record names a digest, and a patch the controller
        // already reported as not applying is dead until replaced.
        const revert = revertPatchState(view.evidence);
        const stalePatch = staleRevertPatch(revert, implemented.record.candidateDigest, digest, current);
        if (revert.kind !== "patch" || stalePatch !== undefined) {
          // Bounded exactly like a generic correction, so an implementer that
          // never supplies a working patch still lands on the supervisor
          // instead of looping forever: once exhausted, fall through below.
          if (state.corrections < MAX_FIX_CORRECTIONS && view.budgets.corrections > 0) {
            return implementer(
              implementJob(ctx, view, issue, record, revertPatchAsk(test, stalePatch)),
              stalePatch === undefined
                ? "ask the implementer for a patch reverting just this round's behavioral fix, since RED's base-commit checkout cannot build the test alone"
                : "ask the implementer for a fresh revert patch, since the recorded one does not fit the current candidate",
              { ...state, corrections: state.corrections + 1 },
            );
          }
        } else {
          // A record that replaced its patch leaves the candidate, and so its
          // digest, unchanged: only a RED run since the current patch counts.
          const reverted = latestRevertedCheckoutRun(current, COMMAND.regression, digest, argv, revert.since);
          if (reverted === undefined || blockedBeforeResume(profile, reverted, test, view)) {
            const replaced = reverted === undefined && latestRevertedCheckoutRun(current, COMMAND.regression, digest, argv) !== undefined;
            return withPrivate(
              dispatch(
                checkJob("RED check (reverted)", { from: "candidate", revertPatch: revert.patch }, redCommands(profile, test), false),
                reverted === undefined
                  ? replaced
                    ? "run RED against the candidate with the decision record's new revert patch reverted"
                    : "run RED against the candidate with this round's behavioral fix reverted"
                  : "run RED against the reverted candidate again: it could not run before the operator's resume",
              ),
              state,
            );
          }
        }
      }
    }
  }

  // The full tier runs once, on a candidate whose cheap tier passed and whose
  // other requirements do not already fail; Fix is accepted only when the
  // validators find both tiers' commands passed on this same digest.
  let skipped: string[] = [];
  if (record !== undefined && test !== undefined && decisions.result.status === "passed" && isTiered(profile)) {
    const green = latestCheckoutRun(current, COMMAND.regression, "candidate", digest, profile.runner.argv(test));
    const full = commandsInTier(profile, "full");
    if (green !== undefined && full.length > 0) {
      const runs = full.map((c) => sameCheckoutJob(current, green, c.id));
      // `passes` and `builds` judge commands of both tiers: they fail while the full tier has not run, which is no reason to hold it back.
      const failedElsewhere = results.some((r) => r.requirementId !== REQUIREMENT_BUILDS && r.requirementId !== REQUIREMENT_PASSES && r.result.status === "failed");
      if (!tierPassed(current, green, commandsInTier(profile, "cheap"), profile, test) || failedElsewhere) {
        skipped = full.filter((_, i) => runs[i] === undefined).map((c) => c.id);
      } else if (runs.some((r) => r === undefined) || failedBeforeResume(current, green, full, view)) {
        return withPrivate(
          dispatch(
            checkJob("Full candidate checks", { from: "candidate" }, candidateCommands(profile, test, "full"), true),
            runs.some((r) => r === undefined) ? "run the full checks: the cheap tier passed on this change" : "run the full checks again: they failed before the operator's resume",
          ),
          state,
        );
      }
    }
  }

  if (results.every((r) => r.result.status === "passed")) {
    // Every behavioral finding's regression test is part of the change, byte for byte, and passes on it.
    const regression = regressionStep(ctx, view, issue, state, record ?? plan.record, digest, implementer);
    if (regression !== undefined) return regression;
    // Before the change is accepted, and so before code review is paid for: every acceptance item is covered.
    const uncovered = acceptanceStep(ctx, view, issue, state, plan.record, record, recordRun, current, digest, implementer);
    if (uncovered !== undefined) return uncovered;
    return withPrivate(validate({ stageId: FIX_STAGE }, "validate Fix from the checks bound to the current change"), state);
  }
  const feedback = correctionFeedback(profile, current, digest, skipped.length > 0 ? results.filter((r) => r.result.status === "failed") : results);
  const pins = pinnedFindings(ledgerOf(view, profile).findings);
  const changedPaths = latestCheckoutRun(current, COMMAND.regression, "candidate", digest)?.checkout?.paths ?? [];
  if (pins.length > 0 && lintConfigEdits(changedPaths, profile, allowedEdits(view.evidence)).length > 0) feedback.push(`the pinned regression tests are ${pins.map((f) => `${f.reproduction!.test.path} (${issueIdOf(f.id)})`).join(", ")}`);
  if (skipped.length > 0) feedback.push(`the full checks (${skipped.join(", ")}) did not run, because the cheap checks or another requirement failed on this change; they run once those pass`);
  // On a change Integrate carried onto a moved base, a failing check is a clash with what the base brought: Fix's
  // normal reentry from Integrate, with the failure as its task, within the reentry cap and the corrections budget.
  if (integrating(view)) {
    const lastMove = refreshes(view.evidence).filter((r) => r.payload.moved).at(-1);
    const onto = lastMove !== undefined ? `${sourceName(lastMove.payload)} at ${lastMove.payload.base.slice(0, 12)}` : "the refreshed base";
    const reason = `the checks fail on the change as integrated onto ${onto}: ${feedback.slice(0, 3).map((f) => clip(f, 300)).join("; ")}`;
    const refs = current.map((e) => e.ref).slice(-10);
    return integrationReentry(ctx, view, state, reason, refs) ?? supervise({ reason: `${reason}; the reentry cap or the corrections budget leaves Fix no further pass`, evidenceRefs: refs }, "hand the integrated change's failing checks to the supervisor", JSON.stringify(state));
  }
  if (state.corrections < MAX_FIX_CORRECTIONS && view.budgets.corrections > 0) {
    return implementer(
      implementJob(ctx, view, issue, record ?? plan.record, feedback),
      "correct the change with the failing evidence",
      { ...state, corrections: state.corrections + 1 },
    );
  }
  return supervise(
    { reason: `Fix still fails after ${state.corrections} corrections: ${feedback.slice(0, 3).join("; ")}`, evidenceRefs: current.map((e) => e.ref).slice(-10) },
    "hand the unresolved Fix stage to the supervisor",
    JSON.stringify(state),
  );
}

/**
 * The acceptance-coverage check (acceptance.ts): when the plan lists the
 * issue's acceptance items, the implementer's record must cover each with
 * files and tests that exist in the candidate. Reads the named files into the
 * evidence first, then judges without a model; a gap is a normal correction.
 * A gap in a record that recovery work gave (a supervisor's work job, not the
 * implementer's) is first a request to restate it, once per candidate, which
 * spends no correction. Undefined when the plan lists nothing or the change is covered.
 */
function acceptanceStep(
  ctx: Context,
  view: RunView,
  issue: number,
  state: FixPrivateState,
  plan: DecisionRecord,
  record: DecisionRecord | undefined,
  recordRun: AgentRun | undefined,
  current: EvidenceRecord[],
  digest: string,
  implementer: (job: AgentJob, summary: string, next: FixPrivateState) => GraphDecision,
): GraphDecision | undefined {
  const items = acceptanceItems(plan);
  if (items.length === 0 || record === undefined) return undefined;
  const entries = coverageEntries(record);
  const unread = coverageFiles(entries).length > MAX_COVERAGE_FILES ? [] : observableCoverageFiles(entries).filter((p) => latestFile(current, p, digest) === undefined);
  if (unread.length > 0) return withPrivate(observe({ paths: unread }, "observe the files the implementer's coverage map names, for the acceptance-coverage check"), state);
  const read = (path: string) => {
    const file = latestFile(current, path, digest);
    if (file === undefined) return undefined;
    return file.record.fingerprint === "missing" ? { exists: false as const } : { exists: true as const, bytes: file.bytes };
  };
  const green = latestCheckoutRun(current, COMMAND.regression, "candidate", digest);
  const problems = coverageProblems(items, entries, read, green?.checkout?.paths ?? []);
  if (problems.length === 0) return undefined;
  // The record on hand came from recovery work (a supervisor's work job, even one held to the decision-record
  // contract), not from the implementer: the gap is in a record the implementer never gave, so nothing it did failed.
  // Ask it to restate its record for the change as it is, with the coverage, spending no correction (as for
  // decisions-recorded after a supervisor's repair). Once per candidate: its own record then decides, as before.
  if (recordRun !== undefined && !answeredAsImplementer(recordRun, view.agentSessions) && state.coverageRestated !== digest) {
    const own = [...agentRuns(view.evidence, FIX_STAGE, "work")].reverse().find((r) => answeredAsImplementer(r, view.agentSessions) && "record" in parseDecisionRecord(r.output));
    const ownRecord = own === undefined ? undefined : (parseDecisionRecord(own.output) as { record: DecisionRecord }).record;
    return implementer(
      implementJob(ctx, view, issue, record, [restateCoverageAsk(record, problems, coverageEntries(ownRecord))]),
      "ask the implementer to restate its decision record with the acceptance coverage for the current change: the record on hand came from recovery work, not from the implementer",
      // The assignment's files are written first when it does not fit inline: the mark waits for the job itself (dispatchAgent).
      { ...state, coverageRestated: digest },
    );
  }
  const feedback = [coverageFeedback(problems)];
  if (state.corrections < MAX_FIX_CORRECTIONS && view.budgets.corrections > 0) {
    return implementer(implementJob(ctx, view, issue, record, feedback), "send the change back: the acceptance items are not all covered, so code review does not run", { ...state, corrections: state.corrections + 1 });
  }
  return supervise(
    { reason: `the change still does not cover every acceptance item after ${state.corrections} corrections: ${problems.slice(0, 3).join("; ")}`, evidenceRefs: current.map((e) => e.ref).slice(-10) },
    "hand the unresolved acceptance coverage to the supervisor",
    JSON.stringify(state),
  );
}

/**
 * Test-first (docs/design-issue-fix-graph.md, "Test-first fixes of behavioral
 * findings"): before the implementer changes code for the findings Review
 * sent back, each confirmed behavioral finding without a regression test on
 * the reviewed change gets one. The implementer returns the tests in a
 * read-only job (the worktree stays the reviewed change), and each runs on the
 * reviewed change with only the findings' tests added (testRun), where it must fail by assertion; the
 * ledger judges the runs. Undefined when nothing needs a test, or every
 * finding has its test or its failed attempt.
 */
function testFirstStep(ctx: Context, view: RunView, state: FixPrivateState, restore: GraphDecision | undefined): GraphDecision | undefined {
  const { profile } = ctx;
  const digest = view.candidateDigest;
  if (digest === undefined) return undefined;
  const ledger = ledgerOf(view, profile);
  const due = ledger.findings.filter(needsReproduction);
  if (due.length === 0) return undefined;
  // This attempt's reproduction jobs since the last review: a supervisor's reentry starts the count over.
  const lastReview = lastIndexWhere(view.evidence, (e) => agentRuns([e], REVIEW_STAGE, "review").length > 0);
  const runs = reproductionRuns(view.evidence).filter((r) => indexOf(view, r.record) > lastReview && (r.record.generation ?? 0) >= state.attemptGeneration);
  const here = due.filter((f) => f.confirmedOn === digest);
  const ids = (list: Finding[]) => list.map((f) => issueIdOf(f.id)).join(", ");
  if (here.length < due.length && runs.length > 0) {
    // A reproduction job wrote to the worktree: the change the tests must fail on is gone.
    return supervise(
      { reason: `the behavioral finding(s) ${ids(due.filter((f) => f.confirmedOn !== digest))} are fixed test-first on the reviewed change, but the worktree changed after the implementer's reproduction (now ${shortDigest(digest)}); a reproduction must not write to the worktree. Restore the reviewed change and reenter Fix, or stop for a maintainer.`, evidenceRefs: runs.map((r) => r.record.ref).slice(-3) },
      "escalate a reproduction that changed the worktree",
      JSON.stringify(state),
    );
  }
  // A finding confirmed on a change the worktree has since left (a supervisor's own work) keeps the handling it had.
  if (here.length === 0) return undefined;
  const since = runs.length > 0 ? indexOf(view, runs.at(-1)!.record) : lastReview;
  const claimed = here.filter((f) => f.claim !== undefined);
  if (claimed.length > 0) {
    const { failures, batchFailed } = checkFailures(view, since);
    if (failures.length > 0) {
      return supervise(
        { reason: `a behavioral finding's regression test could not run on the reviewed change with only it added: ${failures.map((x) => clip(x.failure.summary, 300)).join("; ")}`, evidenceRefs: failures.map((x) => x.e.ref).slice(-3) },
        "escalate a regression test that could not run on the reviewed change",
        JSON.stringify(state),
      );
    }
    // Formatted and linted before it runs, so the bytes that fail are the bytes that are pinned (pin-lint.ts).
    const raw = claimed.find((f) => f.claim!.prepare === true);
    if (raw !== undefined) {
      const { path, content } = raw.claim!.test;
      return withPrivate(dispatch(pinFormJob(profile, FIX_STAGE, path, content), `format and lint ${issueIdOf(raw.id)}'s regression test ${path} with the repository's own tools, before it is run and pinned`), state);
    }
    return withPrivate(testRun(view, profile, claimed.map((f) => ({ id: issueIdOf(f.id), test: f.claim!.test })), digest, batchFailed, since), state);
  }
  if (runs.length >= MAX_REPRODUCTION_RUNS) {
    return supervise(
      {
        reason: `the implementer returned no usable test-first reproduction for ${ids(here)} after ${runs.length} reproduction job(s) on the reviewed change: ${reproductionProblems(runs.at(-1)!, here).map((p) => clip(p, 600)).join("; ") || "no answer for them"}. Reenter Fix with your own instruction, or stop for a maintainer.`,
        evidenceRefs: runs.map((r) => r.record.ref),
      },
      "escalate a missing reproduction",
      JSON.stringify(state),
    );
  }
  if (restore !== undefined) return restore;
  const written = changeDiff(view, FIX_STAGE, state);
  if ("decision" in written) return written.decision;
  const changed = latestCheckoutRun(view.evidence, COMMAND.regression, "candidate", digest)?.checkout?.paths ?? [];
  const session = implementerSessionChoice(view, sessionPolicy(profile));
  const record = session.fresh !== undefined ? latestImplementerRecord(view.evidence) : undefined;
  const context = contextPart(runContext(view, profile, requestedIssue(view.task.request, profile)!));
  const assignment = reproductionInstruction(profile, {
    findings: here.map((f) => ({ id: issueIdOf(f.id), text: describeFinding(f, digest) })),
    changed,
    diff: written.diff,
    ...(runs.length > 0 ? { problems: reproductionProblems(runs.at(-1)!, here) } : {}),
    context: context.lines,
    // A fresh session is handed the run's state whole; the assignment is fitted
    // whole if that makes it too long.
    ...(session.fresh !== undefined
      ? {
          handoff: handoffLines({ ...handoffFor(ctx, view, session.fresh), readOnly: true, diff: written.diff.path }),
        }
      : {}),
    ...(record !== undefined ? { record: JSON.stringify(record, null, 2) } : {}),
  });
  return dispatchAgent(view, { job: reproductionJob(ctx, assignment, session), spills: context.spills, ...freshOf(session) }, `ask the implementer for tests of ${ids(here)} that fail on the reviewed change, before it fixes them (read-only)`, state);
}

/** Fix's check jobs that failed after the record at `since`, a batch of regression tests (`batchFailed`) apart: its tests run alone next. */
function checkFailures(view: RunView, since: number): { failures: Array<{ e: EvidenceRecord; failure: ExecutorFailureEvidence }>; batchFailed: boolean } {
  const all = view.evidence.slice(since + 1).flatMap((e) => {
    const failure = executorFailureOf(e);
    return failure !== undefined && failure.stageId === FIX_STAGE && failure.purpose === "check" && !isStaleFailure(e, view) ? [{ e, failure }] : [];
  });
  const failures = all.filter((x) => producer(x.e)?.tag !== TEST_BATCH_TAG);
  return { failures, batchFailed: failures.length < all.length };
}

/**
 * The next job for the regression tests still waiting for a run: as many as fit in one checkout (a checkout job costs
 * two of the run's jobs), then, alone, each test a batch ran without settling it, or every one after a batch's job
 * failed. `redAfter` is the record the failing half's runs follow; without it the tests run on the change as it is.
 */
function testRun(view: RunView, profile: Profile, waiting: WaitingTest[], digest: string, batchFailed: boolean, redAfter?: number): GraphDecision {
  const red = redAfter !== undefined;
  const fresh = batchFailed ? [] : waiting.filter((w) => !ranInBatch(view.evidence, profile, w.test, digest, redAfter));
  const batch = fresh.length > 0 ? testBatch(profile, fresh, red) : waiting.slice(0, 1);
  const one = batch.length === 1;
  const names = one ? `${batch[0]!.id}'s regression test ${batch[0]!.test.name} (${batch[0]!.test.path})` : `the regression tests of ${batch.map((w) => w.id).join(", ")} in one checkout`;
  return dispatch(findingTestBatchJob(profile, batch, red), `run ${names} on ${red ? `the reviewed change with only ${one ? "it" : "them"} added: ${one ? "it" : "each"} must fail by assertion` : `the current change: ${one ? "it" : "each"} must pass`}`);
}

/** Why the last reproduction left findings without an answer. */
function reproductionProblems(run: AgentRun, findings: Finding[]): string[] {
  if (run.status !== "completed") return [`the reproduction job did not finish (${run.status})`];
  const parsed = parseReproduction(run.output);
  if ("problem" in parsed) return [parsed.problem];
  return findings.flatMap((f) => {
    if (!parsed.entries.some((e) => e.finding === f.id)) return [`no entry for ${issueIdOf(f.id)}`];
    return f.refusedTest !== undefined ? [`${issueIdOf(f.id)}'s test was not run or pinned: ${f.refusedTest.why}`] : [];
  });
}

/** The implementer's reproduction: a read-only job continuing its own session (or a fresh one, `session`), on its harness. */
function reproductionJob(ctx: Context, assignment: string, session: SessionChoice): JobSpec {
  const from = session.continueFrom;
  return {
    jobId: IMPLEMENTER_JOB,
    stageId: FIX_STAGE,
    kind: "agent",
    purpose: "verify",
    readOnly: true,
    instruction: "Write failing tests for the behavioral findings",
    resultSchema: REPRODUCTION_CONTRACT,
    executor: CODING_AGENT,
    input: roleInput(ctx.profile, "implementer", assignment),
    ...agentClock(ctx.profile),
    ...(from !== undefined ? { continueFrom: from } : {}),
  };
}

/**
 * Every behavioral finding's regression test holds on the change: its file is
 * part of the change with exactly the bytes that failed on the reviewed
 * change, and it passes there. Fixed findings keep theirs, so the delivered
 * change carries every one. Undefined when each holds; otherwise the
 * observation or run still needed, or a correction like any failing check.
 */
function regressionStep(
  ctx: Context,
  view: RunView,
  issue: number,
  state: FixPrivateState,
  record: DecisionRecord,
  digest: string,
  implementer: (job: AgentJob, summary: string, next: FixPrivateState) => GraphDecision,
): GraphDecision | undefined {
  const { profile } = ctx;
  const ledger = ledgerOf(view, profile);
  const pinned = ledger.findings.filter((f) => f.reproduction !== undefined && (f.state === "confirmed" || f.state === "fixed"));
  if (pinned.length === 0) return undefined;
  const states = pinned.map((f) => ({ f, t: f.reproduction!.test, s: regressionState(view.evidence, profile, f.reproduction!.test, digest) }));
  const unobserved = [...new Set(states.filter((x) => x.s.kind === "observe").map((x) => x.t.path))];
  if (unobserved.length > 0) return withPrivate(observe({ paths: unobserved }, "observe the behavioral findings' regression tests on the current change"), state);
  // A file that differs from its pin is compared by the formatter's output (format.ts): format both first.
  const toFormat = states.find((x) => x.s.kind === "format");
  if (toFormat !== undefined) {
    const content = (toFormat.s as { contents: string[] }).contents[0]!;
    return withPrivate(dispatch(formatJob(profile, FIX_STAGE, toFormat.t.path, content), `format ${issueIdOf(toFormat.f.id)}'s regression test ${toFormat.t.path} (${content === toFormat.t.content ? "as pinned" : "as the change has it"}) with the repository's formatter, to compare them`), state);
  }
  const toRun = states.filter((x) => x.s.kind === "run");
  // A file the operator approved replacing is proven before its pin moves: it must fail with the finding's fix reverted.
  const proving = states.filter((x) => x.f.reproduction!.pending !== undefined && x.s.kind === "problem" && (x.s as { differs?: boolean }).differs === true);
  // A check job that failed since the implementer's last run (a checkout that could not be prepared) is not retried here.
  const { failures, batchFailed } = checkFailures(view, lastWork(view));
  if ((toRun.length > 0 || proving.length > 0) && failures.length > 0) {
    return supervise(
      { reason: `a behavioral finding's regression test could not run on the current change: ${failures.map((x) => clip(x.failure.summary, 300)).join("; ")}`, evidenceRefs: failures.map((x) => x.e.ref).slice(-3) },
      "escalate a regression test that could not run on the current change",
      JSON.stringify(state),
    );
  }
  // Changed for a confirmed finding that lies in the pinned file: the operator decides, not a round of restoring and changing it again.
  const unasked = states.filter((x) => x.f.reproduction!.pending === undefined && x.s.kind === "problem" && (x.s as { differs?: boolean }).differs === true);
  const demand = proving.length === 0 && unasked.length > 0 ? pinDemandStep(view, state, ledger, unasked.map((x) => x.t.path)) : undefined;
  if (demand !== undefined) return demand;
  if (proving.length > 0) return pinProofStep(ctx, view, issue, state, record, digest, proving.map((x) => x.f), implementer);
  if (toRun.length > 0) {
    return withPrivate(testRun(view, profile, toRun.map((x) => ({ id: issueIdOf(x.f.id), test: x.t })), digest, batchFailed), state);
  }
  const failing = states.filter((x) => x.s.kind === "problem");
  if (failing.length === 0) return undefined;
  const feedback = failing.map((x) => {
    const run = greenRun(view.evidence, profile, x.t, digest);
    const output = run !== undefined && !succeeded(run.command) ? `:\n${outputTail(run.command, 2_000, profile.runner.reportOutput)}` : "";
    const keep = formattersFor(profile, x.t.path).length > 0 ? "Keep that file's tokens and values as they failed on the reviewed change (the repository's formatter may change its layout)" : "Keep that file byte for byte as it failed on the reviewed change";
    return `${issueIdOf(x.f.id)}'s regression test ${describeTest(x.t)}: ${(x.s as { problem: string }).problem}. ${keep}, and make it pass. If the repository's checks cannot pass with it as pinned, keep the file as pinned, return status blocked and name the file and the failing check in your decision record: the operator then decides${output}`;
  });
  // The pin and the checks cannot both hold after every correction: the operator decides, through the declared approval.
  const differing = failing.filter((x) => (x.s as { differs?: boolean }).differs === true);
  if (state.corrections < MAX_FIX_CORRECTIONS && view.budgets.corrections > 0) {
    return implementer(implementJob(ctx, view, issue, record, feedback), "send the change back: a behavioral finding's regression test does not hold on it", { ...state, corrections: state.corrections + 1 });
  }
  if (differing.length > 0) {
    return pinStop(view, differing.map((x) => x.f), `the change still does not keep the pinned regression test(s) after ${state.corrections} corrections: ${differing.map((x) => clip((x.s as { problem: string }).problem, 400)).join("; ")}`);
  }
  return supervise(
    { reason: `a behavioral finding's regression test still does not hold after ${state.corrections} corrections: ${feedback.slice(0, 3).map((f) => clip(f, 400)).join("; ")}`, evidenceRefs: view.evidence.filter((e) => e.candidateDigest === digest).map((e) => e.ref).slice(-10) },
    "hand the failing regression tests to the supervisor",
    JSON.stringify(state),
  );
}

/**
 * Review convergence on the current change: review passes until one raises
 * nothing that survives verification, then the acceptance rule.
 */
function review(ctx: Context, view: RunView, issue: number, state: FixPrivateState): GraphDecision {
  const { profile, definition } = ctx;
  const digest = view.candidateDigest;
  if (digest === undefined) {
    return supervise({ reason: "the controller reports no candidate digest for the worktree" }, "escalate a missing candidate digest", JSON.stringify(state));
  }
  const current = forIdentity(view.evidence, view.candidateDigest);
  const currentRefs = new Set(current.map((e) => e.ref));
  // An implementer run the graph has not read the issues file after (a resume onto this version, a recovery dispatch).
  const unread = issuesReadStep(view, REVIEW_STAGE, state);
  if (unread !== undefined) return unread;
  const filed = contextRestore(view, contextDocuments(view.evidence, profile), REVIEW_STAGE, state);
  if (filed !== undefined) return filed;
  const ledger = ledgerOf(view, profile);
  const passes = ledger.passes.filter((p) => p.digest === digest && currentRefs.has(p.run.record.ref));
  const last = passes.at(-1);
  // Rounds 1..MAX_DISCOVERY_ROUNDS may raise new findings; later rounds only verify the known ones.
  const { round, phase } = reviewPhase(ledger, digest);
  const verifying = phase === "verify-only";
  // Fix was accepted for this candidate, possibly before a resume moved the generation on.
  const record = latestImplementerRecord(view.evidence);
  if (record === undefined) {
    return supervise({ reason: "no work run recorded a valid decision record to review against; one is needed before code review" }, "ask for the implementer's decision record", JSON.stringify(state));
  }
  const background = reviewBackground({
    ref: issueRef(profile, issue),
    title: issueSnapshot(view.evidence, issue)!.issue.title,
    context: runContext(view, profile, issue),
    checks: observedChecks(view.evidence, profile, digest, record.test).map(checkLine),
    record,
  });
  const green = latestCheckoutRun(view.evidence, COMMAND.regression, "candidate", digest);
  const reviewer = harnessName(profile.roles.reviewer);

  const ocrPath = environmentOutput(view.evidence, "ocr");
  if (ocrPath === undefined) {
    return supervise({ reason: "the environment check recorded no open-code-review path for the code reviewer" }, "escalate a missing ocr path", JSON.stringify(state));
  }
  // Discovery rounds: the change is listed, the aspects' rule files written, and the leads' groundwork read, once per candidate.
  const reentered = view.openAttempt?.[REVIEW_STAGE] === true && last !== undefined && (last.run.record.generation ?? 0) < view.generation;
  const lastRound = !verifying && round === ledger.lastDiscovery;
  let leads: Lead[] = [];
  let changed: string[] = [];
  if (!verifying) {
    const ground = reviewGroundwork(profile, view, current, state);
    if ("decision" in ground) return ground.decision;
    leads = ground.leads;
    changed = ground.changed;
  }
  // The aspects' rule groups, from the rule files as written: over the changed files, or, when the change could not be listed
  // whole, every entry for the reviewer to apply by glob.
  const groups = new Map<Aspect, RuleGroup[]>();
  if (!verifying) {
    for (const a of ASPECTS) {
      const g = recordedRuleGroups(current, profile, a, changed);
      if ("problem" in g) return supervise({ reason: `${g.problem}; no review runs with a generic rule` }, "escalate a rule file that does not cover the change", JSON.stringify(state));
      groups.set(a, g.groups);
    }
  }

  const pass = (aspect: PassAspect, sweep: boolean): GraphDecision => {
    const ocr = ocrPath;
    const base = green?.checkout?.base ?? "the run's base commit";
    // The reviewer may read the issues file; it reports in its result, and the graph applies that.
    const restore = issuesRestore(view, ledger, REVIEW_STAGE, state);
    if (restore !== undefined) return restore;
    const items = acceptanceItems(plannerRecord(view.evidence));
    // The maintainability reviewer's first usable pass is given the leads; a sweep or a later pass is not.
    const giveLeads = aspect === "maintainability" && !verifying && !passes.some((p) => p.aspect === "maintainability" && passUsable(p));
    const given = giveLeads ? givenLeads(leads) : [];
    const ruled = aspect !== "all" ? groups.get(aspect) : undefined;
    const assignment = codeReviewInstruction(profile, {
      ocr,
      base,
      background: background.lines.join("\n"),
      context: contextDocuments(view.evidence, profile),
      known: knownFindings(ledger, aspect),
      sweep,
      round,
      lastRound,
      verifying,
      aspect,
      issues: { file: ISSUES_FILE, markdown: ISSUES_MARKDOWN },
      ...(ruled !== undefined ? { rules: { file: rulesFile(aspect as Aspect), groups: ruled } } : {}),
      ...(given.length > 0 ? { leads: { given, total: leads.length } } : {}),
      ...(aspect === "correctness" ? { testGaps: testGaps(leads) } : {}),
      ...(items.length > 0 ? { acceptance: { items, coverage: coverageEntries(record) } } : {}),
    });
    const of = aspect === "all" ? "" : ` for the ${aspect} aspect`;
    const summary = verifying
      ? `verify the known findings of every aspect on the change in review round ${round}, after the discovery rounds (read-only)`
      : sweep
      ? `review the change again${of} for issues the ${passes.filter((p) => p.aspect === aspect).length} earlier pass(es) missed (read-only)`
      : `review the change${of} with ${reviewer} in open-code-review's delegation mode (read-only)${given.length > 0 ? `, with ${given.length} lead(s) to judge` : ""}`;
    return dispatchAgent(view, { job: codeReviewJob(profile, assignment), spills: background.spills }, summary, state);
  };
  // Review was reentered (the supervisor left Arbitrate to it, or retries an aspect): the pass the order gives next runs again on
  // this change, and gets the ruling: one pass of every aspect once each aspect's sweep is done, else that aspect's, which is
  // how the ledger reads it (`nextAspect`).
  if (reentered) return pass(nextAspect(ledger, passes, phase), false);

  const verifyStep = (): GraphDecision | undefined => {
    const paths = pathsToObserve(ledger, digest);
    if (paths.length > 0) return withPrivate(observe({ paths }, "observe the lines a refutation quotes on the current change"), state);
    const pending = toVerify(ledger, digest);
    if (pending.length === 0) return undefined;
    const written = changeDiff(view, REVIEW_STAGE, state);
    if ("decision" in written) return written.decision;
    // Split by finding order alone, never by timing or the runner's capacity: the same pending findings always give the same jobs.
    const groups = splitInOrder(pending, verificationConcurrency(view.config));
    const decisions = groups.map((group) => {
      const assignment = verificationInstruction(profile, {
        findings: group,
        background: background.lines.join("\n"),
        diff: written.diff,
        changed: green?.checkout?.paths ?? [],
        context: contextDocuments(view.evidence, profile),
        rulings: holdingRulings(ledger),
        pins: pinnedFindings(ledger.findings).map((f) => ({ path: f.reproduction!.test.path, finding: f.id })),
        // The criteria a finding may cite (A1, A2, …); the pinned issue they come from is in the background.
        acceptance: acceptanceItems(plannerRecord(view.evidence)),
      });
      return dispatchAgent(
        view,
        { job: verificationJob(profile, assignment, group.map((f) => f.id)), spills: background.spills },
        `verify ${group.map((f) => f.id).join(", ")} with a fresh read-only ${harnessName(profile.roles.verifier)} session`,
        state,
      );
    });
    // One job is today's single dispatch. A job that cannot be sent (its input does not fit, a spill to write) is answered first, whole.
    const first = decisions[0]!;
    if (decisions.length === 1) return first;
    const blocked = decisions.find((d) => d.action.type !== "dispatch" || d.action.job.kind !== "agent");
    if (blocked !== undefined) return blocked;
    const jobs = decisions.map((d) => (d.action as { type: "dispatch"; job: JobSpec }).job);
    const verified = groups.map((g) => g.map((f) => f.id).join(", ")).join("; ");
    return withPrivate(dispatchBatch(jobs, `verify ${pending.length} findings in ${jobs.length} read-only ${harnessName(profile.roles.verifier)} sessions, ${verified}`), state);
  };

  // The aspects in turn (a verify-only round: one pass of every aspect), each with its sweep: a pass, the verification of what it
  // raised, and another pass while one of its findings survived, up to MAX_SWEEP_PASSES. An unusable pass (incomplete coverage, a
  // crash, a non-read-only run, lead statuses that do not read) is run again the same way, bounded by the same cap.
  const order: PassAspect[] = verifying ? ["all"] : [...ASPECTS, ...(passes.some((p) => p.aspect === "all") ? (["all"] as const) : [])];
  for (const aspect of order) {
    const mine = passes.filter((p) => p.aspect === aspect);
    const latest = mine.at(-1);
    if (latest === undefined) return verifyStep() ?? pass(aspect, false);
    if (!passUsable(latest) && mine.length < MAX_SWEEP_PASSES) return pass(aspect, false);
    const verify = verifyStep();
    if (verify !== undefined) return verify;
    const survived = latest.raised.some((id) => {
      const s = findingById(ledger, id)?.state;
      return s === "confirmed" || s === "disputed";
    });
    // A verification round makes one usable pass per candidate: there is nothing new to sweep for.
    if (passUsable(latest) && survived && !verifying && mine.length < MAX_SWEEP_PASSES) return pass(aspect, true);
    if (!passUsable(latest)) break;
  }
  // The medium comments of a round that passed became findings: they are verified before the review is judged.
  const verify = verifyStep();
  if (verify !== undefined) return verify;
  // An aspect whose passes stayed unusable up to the cap leaves the review unjudged: the supervisor decides.
  const stuck = order.map((aspect) => ({ aspect, latest: passes.filter((p) => p.aspect === aspect).at(-1) })).find((x) => x.latest !== undefined && !passUsable(x.latest));
  if (stuck !== undefined) {
    const why = stuck.latest!.report === undefined ? (stuck.latest!.problem ?? "no result") : (stuck.latest!.leadProblems ?? []).length > 0 ? `its lead statuses do not read: ${stuck.latest!.leadProblems!.slice(0, 3).join("; ")}` : describeCoverage(stuck.latest!.report);
    return supervise(
      { reason: `the ${stuck.aspect === "all" ? "" : `${stuck.aspect} `}review pass is still unusable after ${MAX_SWEEP_PASSES} passes (${why}). ${roundSummary(ledger, digest, passes)}`, evidenceRefs: [stuck.latest!.run.record.ref] },
      "hand an unusable review pass to the supervisor",
      JSON.stringify(state),
    );
  }

  const statement = definition.requirements.find((r) => r.id === REQUIREMENT_REVIEW)!.statement;
  const history = view.evidence.filter((e) => e.candidateDigest !== undefined && e.candidateDigest !== view.candidateDigest);
  const result = codeReview.evaluate({ requirementId: REQUIREMENT_REVIEW, statement, evidence: current, history, candidateDigest: digest, receipts: view.receipts, validatorBindings: view.validatorBindings, config: view.config }) as ValidationResult;
  if (result.status === "passed") {
    // The final tier runs once, here: review converged, delivery has not happened.
    const final = finalStep(ctx, view, state, digest, current);
    if (final !== undefined) return final;
    return withPrivate(validate({ stageId: REVIEW_STAGE }, "validate the reviewed change"), state);
  }
  const refs = [...passes.map((p) => p.run.record.ref), ...ledger.verifications.filter((v) => v.digest === digest && currentRefs.has(v.run.record.ref)).map((v) => v.run.record.ref)];
  // A design conflict the verifier raised, with no ruling, is the supervisor's to take to Arbitrate.
  const conflicts = designConflicts(ledger);
  if (conflicts.length > 0) {
    const named = conflicts.slice(0, 3).map((f) => describeConflict(ledger, f));
    const more = conflicts.length > named.length ? `; and ${conflicts.length - named.length} more` : "";
    return supervise(
      {
        reason: `${conflictLead(conflicts, "Review")} A review-stands ruling leaves along ${ARBITRATE_STAGE} → ${FIX_STAGE}, implementation-stands along ${ARBITRATE_STAGE} → ${REVIEW_STAGE} (each a reentry, one correction). A plain defect: reenter Fix with your own instruction instead. Details: code review did not pass: ${result.reason}. It left ${conflicts.length} design conflict(s) no ruling holds for: ${named.join("; ")}${more}. ${roundSummary(ledger, digest, passes)}; ${view.budgets.agentInvocations} agent invocation(s) left`,
        evidenceRefs: refs.slice(-10),
        offers: [arbitrationOffer(conflicts)],
      },
      "hand the design conflicts of the code review to the supervisor",
      JSON.stringify(state),
    );
  }
  const back = reviewReentry(profile, view, ledger, passes.at(-1)!, digest, state);
  if (back !== undefined) return back;
  return supervise(
    { reason: `code review did not pass: ${result.reason}. ${roundSummary(ledger, digest, passes)}; ${view.budgets.agentInvocations} agent invocation(s) left`, evidenceRefs: refs.slice(-10) },
    "hand the code review findings to the supervisor",
    JSON.stringify(state),
  );
}

/**
 * The groundwork of a discovery round's review (design, "Review aligned with pr-review"): the change listed with the aspects'
 * rule files written, its files observed, the base read and the static tools run, each a read-only job; then the leads.
 */
function reviewGroundwork(profile: Profile, view: RunView, current: EvidenceRecord[], state: FixPrivateState): { decision: GraphDecision } | { leads: Lead[]; changed: string[] } {
  const root = graphEnvironment(view.evidence, ENV_PLUGIN_ROOT);
  const s = leadsState(current, { retryable: (r) => isStaleFailure(r.record, view), ...(root !== undefined ? { toolRoot: root } : {}) });
  const job = (instruction: string, commands: EnvironmentCommand[], extra: Partial<JobSpec> = {}): JobSpec => ({ stageId: REVIEW_STAGE, kind: "command", purpose: "diagnostic", readOnly: true, instruction, input: { commands, continueOnFailure: true }, ...extra });
  switch (s.state) {
    case "list": {
      const rules = ruleWriteCommands(profile);
      if (rules.unfit.length > 0) return { decision: supervise({ reason: `the ${rules.unfit.join(", ")} rule file does not fit one command` }, "escalate a rule file too large to write", JSON.stringify(state)) };
      return { decision: withPrivate(dispatch(job("List the change and write the aspects' rule files", [...rules.commands, changeFilesCommand()]), "list the changed files and their changed lines, and write the correctness, maintainability and security rule files"), state) };
    }
    case "observe":
      return { decision: withPrivate(observe({ paths: s.paths }, "observe the changed files the leads' symbols and measurements are read from"), state) };
    case "run":
      return { decision: withPrivate(dispatch(job("Read the base commit for the leads (declarations, whole-repository searches)", fitJob(s.commands)), s.why), state) };
    case "baseFiles":
      return { decision: withPrivate(dispatch(job("Read the base versions of the modified files (git show <base>:<path>)", fitJob(s.commands)), "read the modified files at the base, so each modified function is measured at the base too"), state) };
    case "tools":
    case "baseTools": {
      const binds = root === undefined ? undefined : toolBinds(view, root, s.batches);
      if (binds === undefined) return { decision: supervise({ reason: "the environment check recorded no plugin directory, which the static tools run from" }, "escalate a missing plugin path", JSON.stringify(state)) };
      const goRoot = graphEnvironment(view.evidence, ENV_GO_ROOT);
      const goBin = goRoot !== undefined && path.isAbsolute(goRoot) && goRoot !== "/" ? path.join(goRoot, "bin", "go") : "go";
      const commands =
        s.state === "tools"
          ? fitJob(s.batches.map((b) => staticCommand(b, s.hunks, binds[0]!.path, [], process.execPath, goBin)))
          : fitJob(s.batches.map((b) => staticBaseCommand(b, s.base, binds[0]!.path, [], process.execPath, goBin)));
      const what = s.state === "tools" ? "the changed functions" : "the modified functions at the base";
      return {
        decision: withPrivate(
          dispatch(job(`Measure ${what}: complexity and nesting (parse only; no network; no repository code runs)`, commands, { confinement: { kind: "bwrap", network: false, mask: [], binds } }), `measure ${what} with the static metrics tools, confined with no network`),
          state,
        ),
      };
    }
    case "failed":
      return { decision: supervise({ reason: `the review's groundwork failed: ${s.problems.slice(0, 3).join("; ")}`, evidenceRefs: s.refs.slice(-10) }, "hand the failed groundwork to the supervisor", JSON.stringify(state)) };
    case "ready":
      return { leads: s.leads, changed: s.changed };
  }
}

/** Where a tool of the confined static job lives: the plugin's directory, the Go and Node installations and the `typescript` package. */
function toolBinds(view: RunView, root: string, batches: ReadonlyArray<{ language: string }>): Array<{ path: string; readOnly: boolean }> {
  const binds = [{ path: root, readOnly: true }];
  const goRoot = graphEnvironment(view.evidence, ENV_GO_ROOT);
  if (batches.some((b) => b.language === "go") && goRoot !== undefined && path.isAbsolute(goRoot) && goRoot !== "/") binds.push({ path: goRoot, readOnly: true });
  const nodeRoot = path.dirname(path.dirname(process.execPath));
  if (batches.some((b) => b.language === "typescript")) {
    if (nodeRoot !== "/" && nodeRoot !== ".") binds.push({ path: nodeRoot, readOnly: true });
    for (const dir of runtimePackageDirs(root, ["typescript"])) {
      if (!binds.some((b) => dir === b.path || dir.startsWith(`${b.path}${path.sep}`))) binds.push({ path: dir, readOnly: true });
    }
  }
  return binds;
}

/** The directories of the packages the tools import at run time, as Node resolves them from the plugin (as pr-review binds them). */
function runtimePackageDirs(pluginRoot: string, names: readonly string[]): string[] {
  const found = new Set<string>();
  const from = createRequire(path.join(pluginRoot, "package.json"));
  for (const name of names) {
    try {
      let dir = path.dirname(from.resolve(name));
      for (; ; dir = path.dirname(dir)) {
        if (existsSync(path.join(dir, "package.json")) && path.basename(dir) === name.split("/").pop()) break;
        if (path.dirname(dir) === dir) throw new Error("no package directory");
      }
      found.add(dir);
      found.add(realpathSync(dir));
    } catch {
      // not resolvable from here
    }
  }
  return [...found];
}

/**
 * A review that failed only because findings are confirmed is a known
 * correction: the graph sends Fix back itself (design-typescript-core.md,
 * "Reenter"), without a supervisor episode. Judgment cases stay with the
 * supervisor: a disputed or pending finding, a failure that is not about
 * findings (an unusable pass, issues-file state), a loop that is not
 * converging, the reentry cap, or a corrections budget the supervisor needs.
 */
function reviewReentry(profile: Profile, view: RunView, ledger: FindingLedger, last: ReviewPass, digest: string, state: FixPrivateState): GraphDecision | undefined {
  if (!passUsable(last)) return undefined;
  // A design conflict is the supervisor's, through Arbitrate, never a known correction.
  if (designConflicts(ledger).length > 0) return undefined;
  const open = ledger.findings.filter(isOpen);
  const confirmed = open.filter((f) => f.state === "confirmed");
  if (confirmed.length === 0 || confirmed.length !== open.length) return undefined;
  // The issues file must agree: nothing but the confirmed findings' issues is unsettled.
  const ids = new Set(confirmed.map((f) => issueIdOf(f.id)));
  if (ledger.issues.issues.some((i) => isUnsettled(i) && !ids.has(i.id))) return undefined;

  const { corrections, reentries } = reentryCount(view);
  const cap = profile.review.maxReentries ?? DEFAULT_MAX_REVIEW_REENTRIES;
  if (reentries >= cap) return undefined;
  // The supervisor keeps one correction for what the graph cannot settle.
  if (view.budgets.corrections < 2) return undefined;

  // Converging: the first failing round, or fewer confirmed findings than when the last correction was asked for, read
  // from the evidence before that correction. A correction that changed nothing leaves the same findings: not converging.
  const lastCorrection = corrections.at(-1);
  const previous = lastCorrection === undefined ? undefined : ledgerOf(view, profile, view.evidence.slice(0, lastCorrection.i)).findings.filter((f) => f.state === "confirmed").length;
  // A finding that must change a pinned test is no failed correction: Fix first asks the operator about it (pinDemandStep).
  if (previous !== undefined && confirmed.length >= previous && pinDemands(ledger.findings).length === 0) return undefined;

  const named = confirmed.slice(0, 3).map((f) => `${issueIdOf(f.id)} ${f.comment.path}:${f.comment.start_line}-${f.comment.end_line} ${clip(f.comment.content, 100)}`);
  const more = confirmed.length > named.length ? `; and ${confirmed.length - named.length} more` : "";
  const reason = `code review round ${reviewRound(ledger, digest)} confirmed ${confirmed.length} ${severityWords(confirmed)} finding(s)${previous !== undefined ? ` (${previous} before the last correction)` : ""}: ${named.join("; ")}${more}; send Fix back with them (review reentry ${reentries + 1} of ${cap})`;
  return reenter({ stageId: FIX_STAGE, reason, evidenceRefs: [last.run.record.ref] }, `send the confirmed code review findings back to Fix (review reentry ${reentries + 1} of ${cap})`, JSON.stringify(state));
}

/**
 * The reentries so far: implementer work runs after the first review pass,
 * whoever asked for them (graph or supervisor). The count comes from evidence,
 * so a resume keeps it, and a pass that leaves the candidate unchanged still
 * counts. Review failures and final-check failures draw on the same cap. A body-only
 * correction (delivery-acceptance.ts) is not counted.
 */
function reentryCount(view: RunView): { corrections: Array<{ e: EvidenceRecord; i: number }>; reentries: number } {
  const firstReview = view.evidence.findIndex((e) => agentRuns([e], REVIEW_STAGE, "review").length > 0);
  // A body-only correction rewrites the record the pull request body is built from and changes no file: it is no reentry.
  const refs = new Set(agentRuns(view.evidence, FIX_STAGE, "work").filter((r) => r.producer.tag !== BODY_CORRECTION_TAG).map((r) => r.record.ref));
  const corrections = view.evidence.map((e, i) => ({ e, i })).filter(({ e, i }) => i > firstReview && refs.has(e.ref));
  return { corrections, reentries: firstReview < 0 ? 0 : corrections.length };
}

/**
 * The job that runs the final tier's commands, once, in a checkout of the reviewed candidate. Every final command, always:
 * a recheck runs the newest such job again, so it must hold the whole tier (docs/design-issue-fix-graph.md, "Reuse and a
 * recheck"). Each command sees the run's id, which a command that keeps its resources names them by.
 */
function finalJob(profile: Profile, runId: string): JobSpec {
  return {
    stageId: REVIEW_STAGE,
    kind: "command",
    purpose: "check",
    readOnly: true,
    instruction: "Final candidate checks",
    checkout: { from: "candidate" },
    input: { commands: finalJobCommands(profile), continueOnFailure: true, env: { [RUN_ID_ENV]: runId } },
  };
}

/**
 * The final tier, when the profile has one: its commands run once per
 * candidate digest, after code review passed on it. Undefined when there is none or every
 * final requirement holds, so the Review stage can be validated. A failure
 * that predates the operator's latest resume is run again, once (design
 * #154); a failure since then is a defect: the graph sends Fix back with the
 * evidence under the review reentry rules and cap, and the next candidate runs
 * every tier again. Otherwise the supervisor decides.
 */
function finalStep(ctx: Context, view: RunView, state: FixPrivateState, digest: string, current: EvidenceRecord[]): GraphDecision | undefined {
  const { profile } = ctx;
  const finals = finalCommands(profile);
  if (finals.length === 0) return undefined;
  // Reuse (docs/design-issue-fix-graph.md, "Reusing a passed final check"): with no final run on this candidate, its
  // inputs are digested first; when every final command's latest run with the same inputs passed, nothing runs.
  const ownRuns = finals.some((c) => finalRun(current, c.id, digest) !== undefined);
  if (finalReusable(profile) && !ownRuns) {
    if (!inputsComputed(profile, current, digest)) {
      return withPrivate(dispatch(inputsJob(profile), "digest the final checks' declared inputs on the reviewed change, to see whether an earlier round's pass still holds"), state);
    }
    const reused = finals.map((c) => ({ c, resolved: resolvedFinalRun(profile, current, view.evidence, c.id, digest) }));
    if (reused.every((r) => r.resolved.reused !== undefined)) {
      return withPrivate(validate({ stageId: REVIEW_STAGE }, `validate the reviewed change, reusing the final checks: ${reused.map((r) => describeReuse(r.c.id, r.resolved.reused!)).join("; ")}`), state);
    }
  }
  const results = evaluateFinal(ctx, view, current, digest);
  const runs = finals.map((c) => finalRun(current, c.id, digest));
  const missing = runs.some((r) => r === undefined);
  const failed = results.filter((r) => r.result.status !== "passed");
  const stale = !missing && failed.length > 0 && runs.some((r) => r !== undefined && isStaleFailure(r.record, view));
  if (missing || stale) {
    return withPrivate(
      dispatch(finalJob(profile, view.runId), missing ? "run the final checks once on the reviewed change: code review passed" : "run the final checks again: they failed before the operator's resume"),
      state,
    );
  }
  if (failed.length === 0) return undefined;
  const feedback = finalFeedback(profile, current, digest, results);
  const refs = runs.map((r) => r!.record.ref);
  const back = finalReentry(profile, view, state, feedback, refs);
  if (back !== undefined) return back;
  return supervise(
    { reason: `the final checks failed on the reviewed change: ${feedback.slice(0, 3).join("; ")}`, evidenceRefs: refs },
    "hand the failed final checks to the supervisor",
    JSON.stringify(state),
  );
}

/**
 * A final-check failure is a real defect, a known correction like a confirmed
 * review finding: the same cap and corrections budget apply. Not converging,
 * which here means the last implementer pass changed nothing, goes to the
 * supervisor, since the same candidate would fail the same way.
 */
function finalReentry(profile: Profile, view: RunView, state: FixPrivateState, feedback: string[], refs: string[]): GraphDecision | undefined {
  const { reentries } = reentryCount(view);
  const cap = profile.review.maxReentries ?? DEFAULT_MAX_REVIEW_REENTRIES;
  if (reentries >= cap) return undefined;
  if (view.budgets.corrections < 2) return undefined;
  if (lastPassChangedNothing(view)) return undefined;
  const reason = `the final checks failed on the reviewed change: ${feedback.slice(0, 3).map((f) => clip(f, 300)).join("; ")}; send Fix back with them (reentry ${reentries + 1} of ${cap})`;
  return reenter({ stageId: FIX_STAGE, reason, evidenceRefs: refs }, `send the failed final checks back to Fix (reentry ${reentries + 1} of ${cap})`, JSON.stringify(state));
}

/** What the implementer needs to fix after a failed final run: each unmet requirement, with the failing command's output. */
function finalFeedback(profile: Profile, evidence: EvidenceRecord[], digest: string, results: Array<{ requirementId: string; result: ValidationResult }>): string[] {
  const feedback = results.filter((r) => r.result.status !== "passed").map((r) => `${r.requirementId}: ${r.result.reason}`);
  const hint = profile.implementation.cleanCheckHint !== undefined ? ` (${profile.implementation.cleanCheckHint})` : "";
  for (const c of finalCommands(profile)) {
    const run = finalRun(evidence, c.id, digest);
    if (run === undefined) continue;
    if (run.checkout !== undefined && run.checkout.mutations.length > 0) {
      feedback.push(`${c.id} left ${run.checkout.mutations.join(", ")} changed in its checkout${hint}; make the change so the checks leave it unchanged`);
    }
    if (!succeeded(run.command)) feedback.push(`${describeCommand(run.command)} in the candidate checkout:\n${outputTail(run.command, undefined, profile.runner.reportOutput)}`);
  }
  return feedback;
}

/** Why the run is back in Fix when the newest evidence is a failed final run, after the review that passed it; undefined otherwise. */
function latestFinalFailure(ctx: Context, view: RunView): string[] | undefined {
  const { profile } = ctx;
  const runs = finalCommands(profile).flatMap((c) => commandRuns(view.evidence, c.id).filter((r) => r.checkout?.from === "candidate" && r.checkout.phase === "run"));
  const last = runs.reduce<{ run: CommandRun; at: number } | undefined>((best, run) => {
    const at = view.evidence.findIndex((e) => e.ref === run.record.ref);
    return best === undefined || at > best.at ? { run, at } : best;
  }, undefined);
  if (last === undefined) return undefined;
  // A review pass after the final run means the candidate has moved on, and review has not passed it yet.
  if (lastIndexWhere(view.evidence, (e) => agentRuns([e], REVIEW_STAGE, "review").length > 0) > last.at) return undefined;
  const digest = last.run.record.candidateDigest;
  if (digest === undefined) return undefined;
  const evidence = forIdentity(view.evidence, digest);
  const results = evaluateFinal(ctx, view, evidence, digest);
  return results.every((r) => r.result.status === "passed") ? undefined : finalFeedback(profile, evidence, digest, results);
}

/**
 * Arbitrate, while the supervisor's side visit of it is open
 * (docs/design-issue-fix-graph.md, "Inside Arbitrate"): pin the design point,
 * take the operator's answer when there is one, send a capped point to the
 * operator, dispatch the arbiter in a fresh session, observe the lines it
 * cites, run its proof tests, revise once, ask the operator about what stays
 * undecided, and validate. The supervisor leaves the node once it settles.
 */
function arbitrate(ctx: Context, view: RunView, issue: number, state: FixPrivateState, attempt: number): GraphDecision {
  const { profile } = ctx;
  const digest = view.candidateDigest;
  const arb = arbitration(view.evidence, { receipts: view.receipts, bindings: view.validatorBindings, profile, attempt });
  // 1. The point: the first design conflict no ruling holds for, pinned once per visit.
  if (arb.point === undefined) {
    if (arb.next === undefined) {
      return supervise(
        { reason: `nothing to arbitrate: every design conflict has a ruling that holds (${arb.ledger.rulings.map((r) => `${r.id} on ${issueIdOf(r.finding)}`).join(", ") || "none raised"}); leave ${ARBITRATE_STAGE} along ${ARBITRATE_STAGE} → ${FIX_STAGE} or ${ARBITRATE_STAGE} → ${REVIEW_STAGE}` },
        "nothing to arbitrate",
        JSON.stringify(state),
      );
    }
    const job: JobSpec = { stageId: ARBITRATE_STAGE, kind: "command", purpose: "diagnostic", readOnly: true, instruction: `Record the design point ${arb.next.id}`, input: { commands: [designPointCommand(arb.next.id)] } };
    return withPrivate(dispatch(job, `record ${issueIdOf(arb.next.id)} as the design point this visit of ${ARBITRATE_STAGE} settles`), state);
  }
  const point = findingById(arb.ledger, arb.point);
  // 7. The operator's answer to this point settles it; one naming another point stops again.
  const run = arb.runs.at(-1);
  if (arb.approval !== undefined && (run === undefined || arb.approval.index > run.index)) {
    const a = arb.approval;
    // An approve of this point with no ruling (one recorded before the approval declared its inputs required) answers
    // nothing: the operator is asked again, told what was missing, rather than the validator failing on it forever.
    if (a.decision === "approve" && a.finding === arb.point && a.ruling === undefined) {
      return operatorStop(view, arb, point, `the operator's approval of ${DESIGN_RULING_APPROVAL} on ${issueIdOf(arb.point)} gives no ruling (--input ruling=review-stands or --input ruling=implementation-stands)`, undefined, [a.record.ref]);
    }
    if (a.decision === "decline" || a.finding === arb.point) {
      return withPrivate(validate({ stageId: ARBITRATE_STAGE }, `validate the operator's ${a.decision === "decline" ? "decline of" : "ruling on"} ${issueIdOf(arb.point)}`), state);
    }
    return operatorStop(view, arb, point, `the operator's approval names ${a.finding !== undefined ? issueIdOf(a.finding) : "no finding"}, but the design point waiting is ${issueIdOf(arb.point)}`, undefined, [a.record.ref]);
  }
  // 2. The cap: past review.maxRulings arbiter rulings, every point goes to the operator.
  if (arb.capped) {
    return operatorStop(view, arb, point, `the run already holds ${arb.arbiterRulings} arbiter ruling(s), its review.maxRulings of ${profile.maxRulings}`);
  }
  if (point === undefined) {
    return supervise({ reason: `the design point ${arb.point} recorded for this visit is not in the findings ledger` }, "escalate an unknown design point", JSON.stringify(state));
  }
  const docs = arbiterDocuments(view, profile);
  // 3. The arbiter, once per visit, in a fresh session.
  if (run === undefined) {
    const filed = contextRestore(view, docs, ARBITRATE_STAGE, state);
    if (filed !== undefined) return filed;
    const assignment = arbiterInstruction(profile, { ...arbiterInputs(view, issue, arb, point), context: docs });
    return dispatchAgent(view, arbiterJob(profile, assignment), `ask a fresh read-only ${harnessName(profile.roles.arbiter)} arbiter to rule on ${issueIdOf(point.id)}`, state);
  }
  const judged = judgeArbiterRun(arb, run, { profile, evidence: view.evidence, digest });
  switch (judged.kind) {
    case "ruled":
      // 8. Validate: the receipt settles the node, and the supervisor leaves along the out-edge that fits.
      return withPrivate(validate({ stageId: ARBITRATE_STAGE }, `validate the arbiter's ${judged.result.ruling} ruling on ${issueIdOf(point.id)}`), state);
    case "undecidable":
      return operatorStop(view, arb, point, "the arbiter could not decide the design point", judged.result.undecidable, [run.run.record.ref]);
    case "observe":
      // 4. The candidate files its code citations name, in one read-only observation.
      return withPrivate(observe({ paths: judged.paths }, `observe the candidate lines the arbiter's ruling on ${issueIdOf(point.id)} cites`), state);
    case "format": {
      // 5a. The profile's formatter (and, for one a ruling may pin, its linters) on each proof test, so the bytes that run are the bytes a ruling pins.
      const t = judged.tests[0]!;
      return withPrivate(dispatch(pinFormJob(proofTools(profile, t), ARBITRATE_STAGE, t.path, t.content), `format the arbiter's proof test ${t.name} (${t.path}) with the repository's formatter${t.expect === "fail" && lintersFor(profile, t.path).length > 0 ? " and linter" : ""} before it runs`), state);
    }
    case "rules":
      // 5b. An independent check of the proof tests against the repository's testing rules.
      return dispatchAgent(
        view,
        proofRulesJob(profile, proofRulesInstruction(profile, judged.tests.map((t) => ({ ...t, content: proofContent(view.evidence, profile, t, digest) })))),
        `check the arbiter's proof test(s) against the repository's testing rules (${harnessName(profile.roles.verifier)}, read-only)`,
        state,
      );
    case "proofs": {
      // 5. One read-only checkout job per proof test, the test (formatted) added to a checkout of the candidate.
      const t = judged.tests[0]!;
      return withPrivate(dispatch(proofJob(profile, t, proofContent(view.evidence, profile, t, digest)), `run the arbiter's proof test ${t.name} (${t.path}) in a checkout of the candidate, expecting it to ${t.expect}`), state);
    }
    case "problems": {
      // 6. One revision, continuing the arbiter's own session; a second failure goes to the operator.
      if (arb.runs.length >= 2) return operatorStop(view, arb, point, `the arbiter's ruling did not verify after one revision: ${judged.problems.slice(0, 3).join("; ")}`, undefined, [run.run.record.ref]);
      const runs = (judged.result?.proofTests ?? []).map((t) => `${t.path}: ${proofResult(profile, t, proofRun(view.evidence, profile, t, digest, run.index))}`);
      const assignment = arbiterRevisionInstruction({ problems: judged.problems, proofRuns: runs, sources: pinnedSourceNames(view, profile) });
      const from = arbiterSession(view, attempt);
      return dispatchAgent(view, arbiterJob(profile, assignment, from), `ask the arbiter to revise its ruling on ${issueIdOf(point.id)}: ${clip(judged.problems[0] ?? "", 200)}`, state);
    }
  }
}

/** The issue as the run pinned it, with its comments, whole; or why the run does not hold it whole. */
function pinnedIssue(view: RunView, profile: Profile, issue: number): { text: string } | { problem: string } {
  const snapshot = issueSnapshot(view.evidence, issue);
  const comments = issueComments(view.evidence);
  if (snapshot === undefined) return { problem: `${issueRef(profile, issue)} was not recorded` };
  return comments === undefined ? { problem: `the comments of ${issueRef(profile, issue)} were not recorded, and later comments take precedence` } : snapshotText(profile, snapshot.issue, comments.comments, comments.complete);
}

/** The issue and the operator's request, and what the run needs and does not hold: what every agent after the plan is told first. */
function governing(view: RunView, profile: Profile, issue: number): RunContext {
  const pinned = pinnedIssue(view, profile, issue);
  const unread = contextRefs(profile).flatMap((ref) => {
    const read = readContext(view.evidence, ref);
    return read.kind === "read" ? [] : [`the design document ${contextName(ref)}: ${read.kind === "missing" ? read.reason : "it was not read"}`];
  });
  const missing = [...("problem" in pinned ? [`the issue, whole: ${pinned.problem}`] : []), ...unread];
  return { ...("text" in pinned ? { snapshot: pinned.text } : {}), request: requestWithoutOverride(view.task.request), ...(missing.length > 0 ? { missing } : {}) };
}

/** The run's whole context (run-context.ts), for a job whose assignment carries none of it in a place of its own. */
function runContext(view: RunView, profile: Profile, issue: number): RunContext {
  const testing = testingGuidance(profile);
  return {
    ...governing(view, profile, issue),
    documents: contextDocuments(view.evidence, profile),
    answers: standingAnswers(view),
    rulings: holdingRulings(ledgerOf(view, profile)),
    testRules: [...testing, ...(testing.length > 0 ? [""] : []), ...runnerGuidance(profile)],
  };
}

/** What may place an item outside the change: the issue and its comments, the operator's request and answers, and the design rulings that hold. */
function exclusionSources(view: RunView, profile: Profile): ExclusionSource[] {
  const request = requestWithoutOverride(view.task.request);
  return [
    ...pinnedTexts(view.evidence, profile, issueSnapshot(view.evidence)?.issue).filter((t) => t.source === "issue" || t.source.startsWith("comment:")),
    ...(request.trim() !== "" ? [{ source: "request", text: request }] : []),
    ...standingAnswers(view).map((a, i) => ({ source: `answer:${i + 1}`, text: a.answer })),
    ...holdingRulings(ledgerOf(view, profile)).map((text) => ({ source: text.split(" ")[0]!, text })),
  ];
}

/** What the arbiter is handed beside the documents: the issue, the finding with every verdict, the fixer's argument, the issue's history and the holding rulings. */
function arbiterInputs(view: RunView, issue: number, arb: Arbitration, point: Finding) {
  const { ledger } = arb;
  const comments = issueComments(view.evidence);
  const profile = parseProfile(view.config);
  const verdicts = ledger.verifications
    .filter((v) => v.covered.includes(point.id))
    .flatMap((v) => {
      const parsed = v.run.status === "completed" ? parseVerification(v.run.output) : undefined;
      const verdict = parsed !== undefined && "verdicts" in parsed ? parsed.verdicts.get(point.id) : undefined;
      return verdict === undefined ? [] : [{ digest: v.digest, ref: v.run.record.ref, verdict }];
    });
  const issueEntry = issueById(ledger.issues, issueIdOf(point.id));
  const pinned = pinnedIssue(view, profile, issue);
  return {
    issue: issueRef(profile, issue),
    snapshot: "text" in pinned ? pinned.text : `(MISSING CONTEXT: ${pinned.problem}.)\n${issueSnapshot(view.evidence, issue)?.issue.body ?? ""}`,
    commentCount: comments?.comments.length ?? 0,
    finding: point,
    verdicts,
    ...(issueEntry !== undefined ? { issueEntry } : {}),
    rulings: holdingRulings(ledger),
    changed: latestCheckoutRun(view.evidence, COMMAND.regression, "candidate", view.candidateDigest)?.checkout?.paths ?? [],
    sources: pinnedSourceNames(view, profile),
  };
}

/** The source names a design statement may give, as the run pinned them. */
function pinnedSourceNames(view: RunView, profile: Profile): string[] {
  const comments = issueComments(view.evidence)?.comments.length ?? 0;
  const principles = principlesRef(profile);
  return [
    "issue",
    ...Array.from({ length: comments }, (_, i) => `comment:${i + 1}`),
    ...contextDocuments(view.evidence, profile).map((d) => `doc:${d.name}`),
    ...(principles !== undefined && readContext(view.evidence, principles).kind === "read" ? ["principles"] : []),
  ];
}

/** The documents the arbiter reads: the context documents, then the principles file. */
function arbiterDocuments(view: RunView, profile: Profile): ContextDocument[] {
  const principles = principlesRef(profile);
  const read = principles !== undefined ? readContext(view.evidence, principles) : undefined;
  const docs = contextDocuments(view.evidence, profile);
  return read?.kind === "read" && !docs.some((d) => d.name === read.doc.name) ? [...docs, read.doc] : docs;
}

/**
 * The run waits for the operator: a final stop, lifted by the `design-ruling`
 * approval, whose blocker states the question, the two commands that answer
 * it, and both cases with their citations.
 */
function operatorStop(view: RunView, arb: Arbitration, point: Finding | undefined, why: string, undecided?: Undecidable, refs: string[] = []): GraphDecision {
  const id = arb.point ?? point?.id ?? "F?";
  const cases = undecided ?? (point !== undefined ? pointCases(arb.ledger, point) : { question: `Does ${issueIdOf(id)} hold against the project's design?`, implementation: "", review: "" });
  // The run's own resume command: `graphloom hub resume <submission>` for a hub run, which `graphloom resume` refuses.
  const resume = view.resumeCommand ?? `graphloom resume ${view.runId}`;
  // The commands come before the cases, so a view that bounds the blocker (the hub's) keeps them whole.
  const blocker = [
    `${why}. The design point is ${issueIdOf(id)}.`,
    `Question: ${clip(cases.question, 800)}`,
    `Rule on it: ${resume} --approve ${DESIGN_RULING_APPROVAL} --input finding=${id} --input ruling=review-stands --input note="…" (or ruling=implementation-stands)`,
    `Or leave it open, as an open design question in the pull request: ${resume} --decline ${DESIGN_RULING_APPROVAL} --reason "…"`,
    `The implementation's case: ${clip(cases.implementation, 1_200)}`,
    `The review's case: ${clip(cases.review, 1_200)}`,
  ].join("\n");
  return stop({ reason: "design ruling needs the operator", blocker, evidenceRefs: refs, retryable: false }, `wait for the operator's design ruling on ${issueIdOf(id)}`);
}

/** The arbiter's job: a read-only review job in a fresh session (or its own, revising), on the profile's arbiter harness and model. */
function arbiterJob(profile: Profile, assignment: string, continueFrom?: string): JobSpec {
  return {
    jobId: ARBITER_JOB,
    stageId: ARBITRATE_STAGE,
    kind: "agent",
    purpose: "review",
    readOnly: true,
    instruction: "Rule on a design conflict",
    resultSchema: RULING_CONTRACT,
    executor: CODING_AGENT,
    input: roleInput(profile, "arbiter", assignment),
    ...agentClock(profile),
    ...(continueFrom !== undefined ? { continueFrom } : {}),
  };
}

/** The arbiter's own session of this visit, which only its revision continues. */
function arbiterSession(view: RunView, attempt: number): string | undefined {
  const sessions = (view.agentSessions ?? []).filter((s) => s.stageId === ARBITRATE_STAGE && s.dispatchKey === ARBITER_JOB && s.attempt === attempt);
  return sessions.at(-1)?.operationId;
}

/** A proof test's run: the profile's regression runner on the named test, in a prepared checkout of the candidate with the test added (`content`, formatted). */
function proofJob(profile: Profile, t: ProofTest, content: string): JobSpec {
  return {
    stageId: ARBITRATE_STAGE,
    kind: "command",
    purpose: "check",
    readOnly: true,
    instruction: `Proof test ${t.name}`,
    checkout: { from: "candidate", write: [{ path: t.path, content }] },
    input: { commands: [{ id: COMMAND.proof, argv: profile.runner.argv(proofTestRef(profile, t)), timeoutMs: profile.regressionTimeoutMs }] },
  };
}

/**
 * Integrate (docs/design-issue-fix-graph.md, "Integrate"): refresh the run's base once Review accepted the change,
 * resolve what the move left conflicted, and validate once the change sits on what the latest refresh on it found.
 * A move that changed the candidate sends the run back through Fix's and Review's checks first: stage selection reads
 * their receipts bound to the old candidate as stale. The base moves at most `MAX_BASE_MOVES` times in a run.
 */
function integrate(ctx: Context, view: RunView, issue: number, state: FixPrivateState): GraphDecision {
  const all = refreshes(view.evidence);
  const latest = all.at(-1);
  const moves = all.filter((r) => r.payload.moved).length;
  const refresh = (why: string): GraphDecision =>
    withPrivate(refreshBase({ stageId: INTEGRATE_STAGE, rebase: moves < MAX_BASE_MOVES }, moves < MAX_BASE_MOVES ? why : `${why}; the base moved ${moves} times this run, so only report where it stands`), state);
  if (latest !== undefined && latest.payload.conflictTotal > 0) return resolveStep(ctx, view, issue, state, latest, refresh);
  const changelog = changelogWork(ctx, view, state);
  if (changelog !== undefined) return changelog;
  const current = all.filter((r) => r.record.candidateDigest === view.candidateDigest).at(-1);
  if (current === undefined) {
    return refresh(latest === undefined
      ? "Review accepted the change: refresh the run's base and carry the change onto its current head"
      : "the change moved since the base was last refreshed: refresh it again so the change sits on its current head");
  }
  const r = current.payload;
  if (r.error !== undefined) {
    // A failure recorded before the operator's latest resume is tried once more; one since then stops the run.
    if (isStaleFailure(current.record, view)) return refresh("refresh the run's base again: it could not be read before the operator's resume");
    return stop(
      { needs: "environment", reason: "base refresh failed", blocker: `the run's base could not be refreshed from ${sourceName(r)}, so the change cannot be integrated onto its current head: ${clip(r.error, 1_500)}`, evidenceRefs: [current.record.ref], retryable: true },
      `could not refresh the run's base from ${sourceName(r)}`,
    );
  }
  const what = r.moved ? `the change sits on ${sourceName(r)} at ${r.base.slice(0, 12)} and its checks passed there` : r.behind ? `the base moved ${moves} times this run; the change stays on ${r.base.slice(0, 12)}` : `${sourceName(r)} has not moved: nothing to integrate`;
  return withPrivate(validate({ stageId: INTEGRATE_STAGE }, `validate Integrate: ${what}`), state);
}

/**
 * The conflicts a move left: a resolver (a fresh session on the implementer's harness, writing only the conflicted
 * files) resolves them; the files are observed for conflict markers; once none is left the base is refreshed again,
 * so the change sits on its head with no conflict. A resolver that says it cannot resolve them with confidence asks the
 * operator; markers left after `MAX_RESOLUTIONS` resolvers send Fix back with the conflict as its task, within the
 * reentry cap and the corrections budget, and past them the operator decides.
 */
function resolveStep(ctx: Context, view: RunView, issue: number, state: FixPrivateState, move: Refresh, refresh: (why: string) => GraphDecision): GraphDecision {
  const { profile } = ctx;
  const r = move.payload;
  const conflicted = r.conflicts.map((c) => c.path);
  const where = `${sourceName(r)} at ${r.base.slice(0, 12)}`;
  if (r.conflictTotal > r.conflicts.length) {
    return integrationQuestion(view, move, `Carrying the change onto ${where} conflicts in ${r.conflictTotal} files, more than the ${r.conflicts.length} the graph hands a resolver. How should the change be integrated?`);
  }
  // The changelog first (docs/design-issue-fix-graph.md, "The changelog after an integration"): a conflict in it that
  // only adds entries on both sides is merged by the graph itself, and the resolver gets only the rest.
  const clPath = profile.changelog?.path;
  let rest = conflicted;
  let clNote: string | undefined;
  if (clPath !== undefined && conflicted.includes(clPath)) {
    const s = changelogAfterMove(view.evidence, clPath, view.candidateDigest)?.step;
    if (s?.kind === "observe" || s?.kind === "write") return changelogDecision(view, clPath, s, state);
    if (s?.kind === "failed") return changelogFailed(ctx, view, state, move, s);
    if (s?.kind === "settled") rest = conflicted.filter((p) => p !== clPath);
    if (s?.kind === "not-applicable") clNote = s.reason;
  }
  if (rest.length === 0) return refresh(`${clPath}'s conflict is merged: refresh the base again so the change sits on its current head`);
  const resolvers = agentRuns(view.evidence.slice(move.index + 1), INTEGRATE_STAGE, "work");
  const last = resolvers.at(-1);
  // Fix took the conflict over (a reentry with it as the task, or the supervisor's after the operator answered): an
  // implementer pass after the last resolver supersedes that resolver's answer.
  const lastFix = lastIndexWhere(view.evidence, (e) => agentRuns([e], FIX_STAGE, "work").length > 0);
  const byFix = lastFix > move.index && (last === undefined || lastFix > indexOf(view, last.record));
  const answer = last === undefined || byFix ? undefined : last.status === "completed" ? parseResolution(last.output) : { problem: `the resolver did not finish (${last.status})` };
  if (answer !== undefined && !("problem" in answer) && answer.status === "unresolvable") {
    return integrationQuestion(view, move, `Carrying the change onto ${where} conflicts in ${conflicted.join(", ")}, and the resolver could not resolve it with confidence: ${answer.question ?? answer.summary}`, [last!.record.ref]);
  }
  const resolver = (retry?: string[]): GraphDecision => {
    const record = latestImplementerRecord(view.evidence);
    if (record === undefined) return supervise({ reason: "no work run recorded a valid decision record to resolve the integration's conflicts with" }, "ask for the implementer's decision record", JSON.stringify(state));
    const restore = contextRestore(view, contextDocuments(view.evidence, profile), INTEGRATE_STAGE, state);
    if (restore !== undefined) return restore;
    const context = contextPart(runContext(view, profile, issue));
    const assignment = resolutionInstruction({
      project: profile.project,
      issue: issueRef(profile, issue),
      issueTitle: issueSnapshot(view.evidence, issue)?.issue.title ?? issueRef(profile, issue),
      record,
      refresh: rest.length === conflicted.length ? r : { ...r, conflicts: r.conflicts.filter((c) => rest.includes(c.path)), conflictTotal: r.conflictTotal - (conflicted.length - rest.length) },
      context: context.lines,
      ...(retry !== undefined ? { retry } : {}),
      ...(clNote !== undefined ? { changelog: clNote } : {}),
    });
    const job: JobSpec = {
      stageId: INTEGRATE_STAGE,
      kind: "agent",
      purpose: "work",
      instruction: "Resolve the conflicts of integrating the change",
      resultSchema: RESOLUTION_CONTRACT,
      writeScope: rest,
      executor: CODING_AGENT,
      input: roleInput(profile, "implementer", assignment),
      ...agentClock(profile),
    };
    return dispatchAgent(view, { job, spills: context.spills }, `resolve the conflicts of carrying the change onto ${where} (${rest.join(", ")})${retry !== undefined ? `, attempt ${resolvers.length + 1} of ${MAX_RESOLUTIONS}` : ""}`, state);
  };
  if (last === undefined && !byFix) return resolver();
  // The conflicted files as they stand now: observed once per candidate, then read for markers.
  const digest = view.candidateDigest;
  const seen = conflicted.map((p) => latestFile(view.evidence, p, digest));
  if (seen.some((f) => f === undefined)) return withPrivate(observe({ paths: conflicted }, "observe the files the integration left conflicted, on the current change"), state);
  const remaining = conflicted.filter((_, i) => hasConflictMarkers(seen[i]!.bytes));
  // Settled only by someone who resolved it: a resolver that answered resolved, or Fix after it. A conflict without
  // markers (a modify/delete, a binary file) is never taken as resolved because nothing marks it.
  const settled = byFix || (answer !== undefined && !("problem" in answer) && answer.status === "resolved");
  if (remaining.length === 0 && settled) {
    // The resolver had the changelog too: its resolution is checked like the graph's own merge.
    if (clNote !== undefined && !byFix) {
      const s = changelogAfterMove(view.evidence, clPath, digest, true)?.step;
      if (s?.kind === "observe") return changelogDecision(view, clPath!, s, state);
      if (s?.kind === "failed") return changelogFailed(ctx, view, state, move, s);
    }
    return refresh("the integration's conflicts are resolved: refresh the base again so the change sits on its current head");
  }
  const why = [
    ...(remaining.length > 0 ? [`${remaining.join(", ")} still hold${remaining.length === 1 ? "s" : ""} conflict markers`] : []),
    ...(answer !== undefined && "problem" in answer ? [answer.problem] : []),
  ];
  if (!byFix && resolvers.length < MAX_RESOLUTIONS) return resolver(why);
  const refs = [move.record.ref, ...(last !== undefined ? [last.record.ref] : [])];
  const reason = `carrying the change onto ${where} left conflicts in ${conflicted.join(", ")} that ${byFix ? "Fix" : `${MAX_RESOLUTIONS} resolver(s)`} did not settle (${why.join("; ")})`;
  return integrationReentry(ctx, view, state, reason, refs) ?? integrationQuestion(view, move, `${reason[0]!.toUpperCase()}${reason.slice(1)}, and Fix cannot be sent back again within the reentry cap and the corrections budget. How should the change be integrated?`, refs);
}

/**
 * The changelog after an integration (docs/design-issue-fix-graph.md, "The changelog after an integration"), once the
 * move's conflicts are settled, conflicted or not: observed as the move left it, its entries placed by the graph (moved
 * into the current first section when a release on the base left them under a released one), and checked. Undefined
 * when there is nothing to do here; a failed check sends Fix back with it as the task.
 */
function changelogWork(ctx: Context, view: RunView, state: FixPrivateState): GraphDecision | undefined {
  const path = ctx.profile.changelog?.path;
  if (path === undefined || !integrating(view)) return undefined;
  const latest = refreshes(view.evidence).at(-1);
  if (latest === undefined || latest.payload.conflictTotal > 0) return undefined;
  const s = changelogSettledStep(view.evidence, path, view.candidateDigest);
  if (s === undefined || s.kind === "settled" || s.kind === "not-applicable") return undefined;
  if (s.kind === "failed") return changelogFailed(ctx, view, state, refreshes(view.evidence).filter((r) => r.payload.moved).at(-1)!, s);
  return changelogDecision(view, path, s, state);
}

/** Observe the changelog, or write its deterministic merge (one command job of Integrate, writing only the changelog). */
function changelogDecision(view: RunView, path: string, s: Extract<ChangelogStep, { kind: "observe" | "write" }>, state: FixPrivateState): GraphDecision {
  if (s.kind === "observe") return withPrivate(observe({ paths: [path] }, s.reason), state);
  const job: JobSpec = { stageId: INTEGRATE_STAGE, kind: "command", purpose: "work", readOnly: false, writeScope: [path], instruction: `Write ${path} as its deterministic merge`, input: { commands: [{ ...s.command, timeoutMs: 60_000 }] } };
  if (view.budgets.jobs <= 0) return stop({ reason: "budgets exhausted", blocker: `no jobs left to write ${path}`, retryable: false }, `cannot write ${path}`, JSON.stringify(state));
  return withPrivate(dispatch(job, s.reason), state);
}

/** The changelog's check fails on the integrated change: Fix is sent back with it as the task, within the reentry cap and the budget; past them, the operator is asked. */
function changelogFailed(ctx: Context, view: RunView, state: FixPrivateState, move: Refresh, s: Extract<ChangelogStep, { kind: "failed" }>): GraphDecision {
  const reason = `the changelog check fails on the change as integrated onto ${sourceName(move.payload)} at ${move.payload.base.slice(0, 12)}: ${s.reason}`;
  return integrationReentry(ctx, view, state, reason, [move.record.ref, ...s.refs]) ?? integrationQuestion(view, move, `${reason[0]!.toUpperCase()}${reason.slice(1)}, and Fix cannot be sent back again within the reentry cap and the corrections budget. How should the changelog read?`, s.refs);
}

/** The operator decides an integration the graph cannot settle: a formal question the answer to which goes to the supervisor. */
function integrationQuestion(view: RunView, move: Refresh, text: string, refs: string[] = []): GraphDecision {
  const r = move.payload;
  const blocker = [
    text,
    "",
    `The run's base moved from ${r.previous.slice(0, 12)} to ${r.base.slice(0, 12)} (${sourceName(r)}); the commits it brought:`,
    ...incomingLines(r).map((l) => `- ${l}`),
    "",
    "The worktree holds the change carried onto the new base, with conflict markers in the files named. Answer with how to resolve them; the supervisor then sends Fix back with the answer.",
  ].join("\n");
  return stop(
    { reason: "integration needs the maintainer", blocker, evidenceRefs: [move.record.ref, ...refs], retryable: false, question: { id: INTEGRATION_QUESTION, text: questionText(text) } },
    `stop: integrating onto ${sourceName(r)} needs the maintainer`,
  );
}

/**
 * The checks or the conflicts of an integrated change send Fix back along integrate → fix, a known correction like a
 * failed final check: the same reentry cap and corrections budget apply. Undefined past them.
 */
function integrationReentry(ctx: Context, view: RunView, state: FixPrivateState, reason: string, refs: string[]): GraphDecision | undefined {
  const { reentries } = reentryCount(view);
  const cap = ctx.profile.review.maxReentries ?? DEFAULT_MAX_REVIEW_REENTRIES;
  if (reentries >= cap) return undefined;
  if (view.budgets.corrections < 2) return undefined;
  return reenter({ stageId: FIX_STAGE, reason: `${clip(reason, 1_200)}; send Fix back with it (reentry ${reentries + 1} of ${cap})`, evidenceRefs: refs.slice(-10) }, `send the integrated change back to Fix (reentry ${reentries + 1} of ${cap})`, JSON.stringify(state));
}

/**
 * Whether the run's tail is Integrate: Fix's and Review's checks then run on an integrated change. A caller that shows
 * no topology (a unit simulation) is read from the evidence: Integrate refreshed the base after the last implementer pass,
 * and Fix is not reopened.
 */
function integrating(view: RunView): boolean {
  if (view.topology !== undefined && view.topology.path.length > 0) return view.topology.path.at(-1)!.stageId === INTEGRATE_STAGE;
  if (view.openAttempt?.[FIX_STAGE] === true) return false;
  const last = refreshes(view.evidence).at(-1);
  return last !== undefined && last.index > lastIndexWhere(view.evidence, (e) => agentRuns([e], FIX_STAGE, "work").length > 0);
}

/**
 * What the implementer is told when Integrate sent Fix back: the base the change now sits on, what is left of the
 * conflicts, and the checks that fail on the integrated change. Undefined unless the base moved and no implementer
 * has run since.
 */
function integrationFeedback(ctx: Context, view: RunView): string[] | undefined {
  const lastMove = refreshes(view.evidence).filter((r) => r.payload.moved).at(-1);
  if (lastMove === undefined) return undefined;
  const r = lastMove.payload;
  const digest = view.candidateDigest;
  // Conflict markers still in the change are the task whenever they are there; the rest only until an implementer ran.
  const markers = r.conflicts.map((c) => c.path).filter((p) => {
    const f = latestFile(view.evidence, p, digest);
    return f === undefined || hasConflictMarkers(f.bytes);
  });
  if (markers.length === 0 && agentRuns(view.evidence.slice(lastMove.index + 1), FIX_STAGE, "work").length > 0) return undefined;
  const lines = [`Code review passed, and the run then carried your change onto ${sourceName(r)} at ${r.base.slice(0, 12)}, which other changes had moved on since your change was written (${r.incomingTotal} commit(s), newest first: ${incomingLines(r, 10).join("; ")}). Work on the change as it sits on the new base, keeping both your fix and what the new base changed:`];
  if (markers.length > 0) lines.push(`${markers.join(", ")} still hold${markers.length === 1 ? "s" : ""} conflict markers from carrying the change over; resolve them keeping both sides' intent (what the new base changed in each: ${r.conflicts.filter((c) => markers.includes(c.path)).map((c) => `${c.path}:\n${clip(c.theirs, 1_500)}`).join("\n")})`);
  const changelog = changelogSettledStep(view.evidence, ctx.profile.changelog?.path, digest);
  if (changelog?.kind === "failed") lines.push(`${changelog.reason}. Put each entry your change adds into the current (first) release section of ${ctx.profile.changelog!.path}, once, and keep every entry the new base added there.`);
  if (digest !== undefined) {
    const current = forIdentity(view.evidence, digest);
    const failing = evaluateFix(ctx, view, current, digest).filter((x) => x.result.status !== "passed");
    if (failing.length > 0) lines.push(...correctionFeedback(ctx.profile, current, digest, failing));
  }
  return lines;
}

/** The pull request body the deliver command writes for the change as it stands: the record, the checks and the review's own sections. */
function pullRequestBody(view: RunView, profile: Profile, issue: number, issueTitle: string, record: DecisionRecord, plan: DecisionRecord | undefined, ledger: FindingLedger): string {
  const green = latestCheckoutRun(view.evidence, COMMAND.regression, "candidate", view.candidateDigest);
  return pullRequestDescription(profile, {
    issue,
    issueTitle,
    record,
    ...(plan !== undefined ? { plan } : {}),
    verified: verifiedChecks(view.evidence, profile, view.candidateDigest).map((c) =>
      resolvedFinalRun(profile, forIdentity(view.evidence, view.candidateDigest), view.evidence, c.id, view.candidateDigest).reused !== undefined ? `${commandSummary(c)} (reused from an earlier review round: its inputs are unchanged)` : commandSummary(c),
    ),
    base: green?.checkout?.base ?? "",
    ...(integrationLine(view.evidence, view.candidateDigest) !== undefined ? { integration: integrationLine(view.evidence, view.candidateDigest)! } : {}),
    ...reviewSummary(profile, view),
    sections: finalSections(profile, view.evidence, view.candidateDigest),
    ...(ledger.issues.issues.length > 0 ? { issues: issueTableRows(ledger.issues.issues) } : {}),
    ...(ledger.rulings.length > 0 ? { rulings: ledger.rulings.flatMap((r) => rulingSectionLines(r, issueIdOf(r.finding))) } : {}),
    ...(ledger.deferred.length > 0 ? { openDesignQuestions: ledger.deferred.flatMap((d) => deferredSectionLines(d, issueIdOf(d.finding))) } : {}),
    ...(regressionSectionLines(ledger).length > 0 ? { regressionTests: regressionSectionLines(ledger) } : {}),
  });
}

/** The release note of the body the deliver command writes, from the record it is built from; undefined when the profile asks for none. */
function deliveryNote(view: RunView, profile: Profile, issue: number): ReleaseNote | undefined {
  const record = latestImplementerRecord(view.evidence);
  return record === undefined ? undefined : releaseNoteOf(profile, { issue, issueTitle: issueSnapshot(view.evidence, issue)?.issue.title ?? issueRef(profile, issue), record });
}

function deliver(ctx: Context, view: RunView, issue: number, state: FixPrivateState): GraphDecision {
  const { profile } = ctx;
  const current = forIdentity(view.evidence, view.candidateDigest);
  // A resume retries what failed (design-typescript-core.md §8): a delivery that failed before the
  // operator's latest resume is tried again, since the operator resumed because something changed
  // (the deliver command, the repository, its environment). A failure since the resume stops the
  // run, so a failing delivery cannot loop.
  // A delivery Fix's later work supersedes (the acceptance steps sent the run back to Fix) is made again, over its own branch.
  const lastWork = lastIndexWhere(view.evidence, (e) => agentRuns([e], FIX_STAGE, "work").length > 0);
  const delivered = commandRuns(current, COMMAND.deliver)
    .filter((r) => r.record.candidateDigest === view.candidateDigest && (succeeded(r.command) ? indexOf(view, r.record) > lastWork : !isStaleFailure(r.record, view)))
    .at(-1);
  // The branch this run made earlier, at `earlier`: a new delivery replaces it only while it still stands there.
  const earlier = commandRuns(view.evidence, COMMAND.deliver).filter((r) => succeeded(r.command)).map(deliveredCommit).filter((c): c is string => c !== undefined).at(-1);
  // A rehearsal delivers under its own run's namespace: it never takes the real run's `fix/<issue>`, and a rerun finds its branch free.
  const branch = isRehearsalRunId(view.runId) ? `${rehearsalBranchScope(view.runId)}/fix-${issue}` : `fix/${issue}`;
  const record = latestImplementerRecord(view.evidence);
  const issueTitle = issueSnapshot(view.evidence, issue)?.issue.title ?? issueRef(profile, issue);
  const plan = plannerRecord(view.evidence);
  const message = record !== undefined ? commitMessage(profile, { issue, issueTitle, record, ...(plan !== undefined ? { plan } : {}) }) : undefined;
  if (delivered === undefined) {
    // Leave the final table in the worktree for the operator; it stays out of the commit.
    const ledger = ledgerOf(view, profile);
    const restore = issuesRestore(view, ledger, REVIEW_STAGE, state, passYields(ledger));
    if (restore !== undefined) return restore;
    if (record === undefined || message === undefined) {
      return supervise({ reason: "no work run recorded a valid decision record for the pull request description; one is needed before delivery" }, "ask for the implementer's decision record", JSON.stringify(state));
    }
    const body = pullRequestBody(view, profile, issue, issueTitle, record, plan, ledger);
    return withPrivate(
      dispatch(
        {
          stageId: REVIEW_STAGE,
          kind: "command",
          purpose: "diagnostic",
          readOnly: true,
          instruction: `Put the change on ${branch}`,
          input: { commands: deliverCommands(branch, message, body, earlier) },
        },
        earlier !== undefined ? `put the change on the local branch ${branch} again, replacing the delivery Fix's later work supersedes, and write the pull request body` : `put the change on the local branch ${branch} and write the pull request body`,
      ),
      state,
    );
  }
  if (!succeeded(delivered.command)) {
    return stop(
      {
        needs: "environment", reason: "delivery failed",
        blocker: `${describeCommand(delivered.command)}: ${outputTail(delivered.command, 500, profile.runner.reportOutput)}`,
        evidenceRefs: [delivered.record.ref],
        retryable: true,
      },
      `could not create ${branch}`,
    );
  }
  // Step 1 of the delivery's acceptance (delivery-acceptance.ts): the delivery is whole, checked without a model.
  const commit = deliveredCommit(delivered);
  const deliveredAt = indexOf(view, delivered.record);
  if (commit === undefined) {
    return supervise({ reason: `the deliver command printed no commit id, so the delivery cannot be checked: ${outputTail(delivered.command, 300)}`, evidenceRefs: [delivered.record.ref] }, "hand an unreadable delivery to the supervisor", JSON.stringify(state));
  }
  const check = commandRuns(current, DELIVERY_CHECK).filter((r) => r.record.candidateDigest === view.candidateDigest && indexOf(view, r.record) > deliveredAt).at(-1);
  if (check === undefined) {
    const changed = latestCheckoutRun(view.evidence, COMMAND.regression, "candidate", view.candidateDigest)?.checkout?.paths ?? [];
    const paths = [...changed, ...(profile.changelog !== undefined ? [profile.changelog.path] : [])];
    return withPrivate(
      dispatch(
        {
          stageId: REVIEW_STAGE,
          kind: "command",
          purpose: "diagnostic",
          readOnly: true,
          instruction: `Check the delivery on ${branch}`,
          input: { commands: deliveryCheckCommands({ branch, commit, trailer: message !== undefined ? closingLine(message) : "", paths }) },
        },
        `check the delivery: ${branch} holds the change over the integrated base, with no ${ISSUES_DIR} file, and the pull request body carries its closing reference`,
      ),
      state,
    );
  }
  const note = deliveryNote(view, profile, issue);
  const problems = [...(checkProblems(check) ?? []), ...bodyProblems(profile, issue, delivered, note)];
  if (problems.length > 0) {
    return deliveryReentry(ctx, view, state, `the delivery check failed: ${problems.slice(0, 5).join("; ")}`, [delivered.record.ref, check.record.ref]);
  }
  // Step 2: an independent read-only agent judges the delivered change against the issue's own words.
  let summary = "delivery checked";
  const refs = [delivered.record.ref, check.record.ref];
  let unverified: string[] = [];
  if (acceptanceCheckOn(profile)) {
    const tag = acceptanceTag(commit);
    const runs = agentRuns(view.evidence, INTEGRATE_STAGE, "diagnostic").filter((r) => r.producer.tag === tag);
    const last = runs.at(-1);
    // The report keeps only the body's end; a longer body is built again, whole, from the record the deliver command used.
    const report = delivered.command.report;
    const body = report === undefined ? undefined : report.truncated === true && record !== undefined ? pullRequestBody(view, profile, issue, issueTitle, record, plan, ledgerOf(view, profile)) : report.text;
    const checks = observedChecks(view.evidence, profile, view.candidateDigest, record?.test);
    const exclusions = exclusionSources(view, profile);
    const parsed = last !== undefined && last.status === "completed" ? parseAcceptance(last.output) : undefined;
    // What the reader cites is checked before its judgement counts (acceptance-evidence.ts).
    const proven = parsed !== undefined && "items" in parsed ? checkAcceptance(parsed.items, { digest: view.candidateDigest, files: fileIndex(view.evidence), checks, exclusions, ...(body !== undefined ? { body } : {}) }) : undefined;
    if (proven !== undefined && proven.observe.length > 0) {
      return withPrivate(observe({ paths: proven.observe }, "observe the files the acceptance reader cites, on the delivered change"), state);
    }
    const judged = proven ?? parsed;
    const unsound = (proven?.items ?? []).flatMap((i) => (i.problem !== undefined ? [`"${clip(i.requirement, 120)}": ${i.problem}`] : []));
    const missing = proven !== undefined ? unmet(proven.items).filter((i) => i.problem === undefined) : [];
    // An item whose evidence could not be read, or does not hold, leaves the read unusable; what it did find missing goes back first.
    const unread = [...inconclusive(proven?.items ?? []).map((i) => `the evidence could not be read: ${clip(i.requirement, 120)} (${clip(i.evidence, 200)})`), ...unsound.map((p) => `the evidence does not hold: ${clip(p, 500)}`)];
    if (judged !== undefined && "items" in judged && (missing.length > 0 || unread.length === 0)) {
      // The change is whole and only the body's words fall short: the implementer rewrites its record, with no code change.
      // It is no reentry and no correction (neither cap, nor the corrections budget, is spent): a body-only miss is never
      // the reason a run escalates; its own bound is MAX_BODY_CORRECTIONS.
      const bodyRuns = agentRuns(view.evidence, FIX_STAGE, "work").filter((r) => r.producer.tag === BODY_CORRECTION_TAG).length;
      if (onlyBodyMisses(missing) && bodyRuns < MAX_BODY_CORRECTIONS && record !== undefined) {
        const ledger = ledgerOf(view, profile);
        const restore = issuesRestore(view, ledger, REVIEW_STAGE, state, passYields(ledger));
        if (restore !== undefined) return restore;
        const given = implementJob(ctx, view, issue, record, bodyCorrectionFeedback(missing, profile.pullRequest.releaseNote?.heading));
        return dispatchAgent(
          view,
          { ...given, job: { ...given.job, tag: BODY_CORRECTION_TAG } },
          `send the pull request body back to the implementer: the reader found ${missing.length} item(s) the body does not state (body-only correction ${bodyRuns + 1} of ${MAX_BODY_CORRECTIONS}; no code change, no correction spent)`,
          state,
        );
      }
      if (missing.length > 0) {
        return deliveryReentry(
          ctx, view, state,
          `the independent acceptance reader found ${missing.length} required item(s) of the issue not met by the delivered change: ${missing.slice(0, 3).map((i) => clip(i.requirement, 160)).join("; ")}`,
          [...refs, last!.record.ref],
        );
      }
      refs.push(last!.record.ref);
      summary = acceptanceSummary(judged.items);
      unverified = unverifiedSection(judged.items);
    } else if (runs.length >= MAX_ACCEPTANCE_ATTEMPTS) {
      const why = last === undefined ? "none" : judged !== undefined ? ("problem" in judged ? judged.problem : `inconclusive, ${unread.slice(0, 3).join("; ")}`) : `the reader did not finish (${last.status})`;
      return supervise({ reason: `the acceptance reader returned no usable judgement of ${branch} in ${runs.length} tries (${why}); judge the delivered change against the issue yourself, or send Fix back`, evidenceRefs: runs.map((r) => r.record.ref).slice(-3) }, "hand an unusable acceptance judgement to the supervisor", JSON.stringify(state));
    } else {
      const pinned = pinnedIssue(view, profile, issue);
      if ("problem" in pinned) {
        return supervise({ reason: `the delivered change cannot be judged against the issue: ${pinned.problem}` }, "hand a delivery without the issue's text to the supervisor", JSON.stringify(state));
      }
      const restore = contextRestore(view, contextDocuments(view.evidence, profile), INTEGRATE_STAGE, state);
      if (restore !== undefined) return restore;
      const context = contextPart(runContext(view, profile, issue));
      const base = integrationBase(view) ?? "HEAD";
      const written = changeDiff(view, INTEGRATE_STAGE, state, { base, commit });
      if ("decision" in written) return written.decision;
      const job: JobSpec = {
        stageId: INTEGRATE_STAGE,
        kind: "agent",
        purpose: "diagnostic",
        readOnly: true,
        instruction: "Judge the delivered change against the issue",
        tag,
        resultSchema: ACCEPTANCE_CONTRACT,
        executor: CODING_AGENT,
        input: roleInput(
          profile,
          "verifier",
          acceptanceInstruction({
            ref: issueRef(profile, issue),
            context: context.lines,
            branch,
            commit,
            base,
            diff: written.diff,
            answered: standingAnswers(view).length > 0,
            ...(body !== undefined ? { body: { text: body } } : {}),
            checks,
            exclusions,
            problems: unsound,
          }),
        ),
        ...agentClock(profile),
      };
      return dispatchAgent(view, { job, spills: context.spills }, runs.length > 0 ? `retry the independent acceptance read of ${branch}` : `have an independent reader judge ${branch} against the issue's own words (read-only)`, state);
    }
  }
  // With `delivery.openPullRequest`, the accepted delivery is pushed and its pull request opened before the run ends.
  let pull: { number: number; url: string } | undefined;
  let openedWith: string | undefined;
  if (publishOn(profile)) {
    const published = publishStep(ctx, view, issue, state, { branch, commit, deliveredAt, message, record, plan, issueTitle, delivered: delivered.record.ref, unverified });
    if ("decision" in published) return published.decision;
    pull = published.pull;
    refs.push(...published.refs);
    summary = `${summary}; opened ${pull.url}`;
    // A pull request opened before this delivery keeps the body it was opened with: the last one delivered before it.
    if (published.openedAt < deliveredAt) {
      const sent = commandRuns(view.evidence, COMMAND.deliver).filter((r) => succeeded(r.command) && indexOf(view, r.record) < published.openedAt).at(-1);
      openedWith = sent !== undefined ? writtenBody(sent) : undefined;
    }
  }
  if (note !== undefined) summary = `${summary}; ${releaseNoteResult(profile.pullRequest.releaseNote!.heading, note, writtenBody(delivered), openedWith)}`;
  const op = producer(delivered.record)?.operationId;
  return stop(
    {
      reason: "complete",
      blocker: summary,
      evidenceRefs: refs,
      outcome: DELIVERED_OUTCOME,
      delivery: { branch, commit, bodyArtifact: op !== undefined ? `artifacts/reports/${op}/deliver.out` : `evidence ${delivered.record.ref}`, ...(pull !== undefined ? { url: pull.url, number: pull.number } : {}) },
    },
    `the change is on ${branch} at ${commit.slice(0, 12)} (${summary}); the pull request body is the report of evidence ${delivered.record.ref}`,
  );
}

/** An executor's grant as the runner reports it: served and its write effect granted, or not; undefined when the view has no catalog. */
function executorGranted(view: RunView, id: string): boolean | undefined {
  if (view.executors === undefined) return undefined;
  const found = view.executors.find((e) => e.id === id);
  return found !== undefined && found.effectGranted !== false;
}

/** The most characters GitHub accepts in a pull request body. */
const MAX_PULL_BODY_CHARS = 65_000;

/** Whether the profile has the run publish the delivery (`delivery.openPullRequest`, default off); the section was checked on entry. */
function publishOn(profile: Profile): boolean {
  const checked = deliveryOptions(profile);
  return "options" in checked && checked.options.openPullRequest;
}

/**
 * Publishing an accepted delivery (docs/design-issue-fix-graph.md, "Opening the pull request"): `publish-branch` puts
 * `fix/<issue>` on the head repository (a branch that does not exist there, or one that stands at the commit this run
 * published earlier; any other branch is refused), then `create-pull` opens the pull request on the project repository, ready
 * for review. Each write is read back before a retry (the executors reconcile), so a resume never pushes or opens twice. A
 * missing grant stops the run `needs: "authority"` with the delivered local branch intact.
 */
function publishStep(
  ctx: Context,
  view: RunView,
  issue: number,
  state: FixPrivateState,
  d: { branch: string; commit: string; deliveredAt: number; message: string | undefined; record: DecisionRecord | undefined; plan: DecisionRecord | undefined; issueTitle: string; delivered: string; unverified: readonly string[] },
): { decision: GraphDecision } | { pull: { number: number; url: string }; openedAt: number; refs: string[] } {
  const { profile } = ctx;
  const { branch, commit } = d;
  const checked = deliveryOptions(profile);
  const headRepository = "options" in checked ? (checked.options.headRepository ?? profile.project) : profile.project;
  const project = splitRepo(profile.project);
  const head = splitRepo(headRepository);
  const manual = `git push <remote of ${headRepository}> ${commit}:refs/heads/${branch}, then open a pull request from ${head.owner}:${branch} on ${profile.project}`;
  const stopFor = (needs: "authority" | "decision" | "environment", reason: string, blocker: string, refs: string[], retryable = false): { decision: GraphDecision } => ({
    decision: stop({ needs, reason, blocker: `The change is delivered and checked on the local branch ${branch} at ${commit.slice(0, 12)}; ${blocker} Without publishing, do it yourself: ${manual}. Or set delivery.openPullRequest to false.`, evidenceRefs: refs.slice(-10), retryable }, `stop: ${reason}`),
  });
  // The grants: the runner reports each executor's write effect as granted or withheld.
  const missing: string[] = [];
  if (executorGranted(view, PUBLISH_BRANCH.id) === false) missing.push(`${PUBLISH_BRANCH.id} (set the runner config's github.pushTokenEnv)`);
  if (executorGranted(view, CREATE_PULL.id) === false) missing.push(`${CREATE_PULL.id} (set the runner config's github.writeTokenEnv)`);
  if (missing.length > 0) {
    return stopFor("authority", "publishing not enabled", `publishing is not enabled here: ${missing.join(" and ")} ${missing.length > 1 ? "are" : "is"} not granted. Set the grant and resume to publish.`, [d.delivered]);
  }
  const base = refreshes(view.evidence).at(-1)?.payload.branch;
  if (base === undefined) {
    return stopFor("environment", "pull request base unknown", "the run's base did not come from a remote branch, so the pull request's base branch is unknown.", [d.delivered]);
  }
  const attempts = (results: GithubResult[]): number => results.length;

  // The branch.
  const pushes = githubResults(view.evidence, PUBLISH_BRANCH, "publish-branch").filter((r) => r.index > d.deliveredAt);
  const pushed = pushes.filter((r) => (PUBLISHED as readonly string[]).includes(r.outcome) && r.github.commit === commit).at(-1);
  if (pushed === undefined) {
    const last = pushes.at(-1);
    if (last !== undefined && !isStaleFailure(last.record, view)) {
      if (NOT_ENABLED.test(last.summary)) return stopFor("authority", "publishing not enabled", `publishing is not enabled here (${clip(last.summary, 300)}). Set the grant and resume to publish.`, [last.record.ref]);
      if (last.outcome === "refused" || last.outcome === "rejected") {
        return stopFor(last.outcome === "refused" ? "decision" : "authority", "branch not published", `pushing ${branch} to ${headRepository} was ${last.outcome}: ${clip(last.summary, 1_200)} Nothing was pushed.`, [last.record.ref]);
      }
      if (attempts(pushes) >= MAX_PUBLISH_ATTEMPTS) {
        return stopFor("environment", "push outcome unknown", `pushing ${branch} to ${headRepository} failed or its outcome stayed unknown ${attempts(pushes)} times: ${clip(last.summary, 600)} A resume reads the remote branch first, then pushes only to a branch that does not exist or stands at the run's own earlier commit.`, [last.record.ref], true);
      }
    }
    // The commit this run left on the branch earlier (a delivery made again): the only branch state it may replace.
    const earlier = githubResults(view.evidence, PUBLISH_BRANCH, "publish-branch")
      .filter((r) => (PUBLISHED as readonly string[]).includes(r.outcome) && typeof r.github.commit === "string" && r.github.commit !== commit)
      .map((r) => r.github.commit as string)
      .at(-1);
    return {
      decision: withPrivate(
        dispatch(
          {
            stageId: INTEGRATE_STAGE,
            kind: "command",
            purpose: "diagnostic",
            effect: "write",
            instruction: `Push ${branch} to ${headRepository}`,
            executor: PUBLISH_BRANCH,
            input: { owner: head.owner, repo: head.repo, branch, commit, ...(earlier !== undefined ? { replaces: earlier } : {}), idempotencyKey: `publish-${issue}-${commit.slice(0, 12)}` },
          },
          `push ${branch} at ${commit.slice(0, 12)} to ${headRepository}: a branch that does not exist there${earlier !== undefined ? `, or stands at the run's earlier ${earlier.slice(0, 12)}` : ""}`,
        ),
        state,
      ),
    };
  }

  // The pull request.
  // A pull request this run opened for the branch stays the run's own: a delivery made again moves the branch, which the pull
  // request follows, so none is opened twice.
  const everyPull = githubResults(view.evidence, CREATE_PULL, "create-pull");
  const pulls = everyPull.filter((r) => r.index > pushed.index);
  const opened = everyPull
    .filter((r) => r.outcome === "created" || r.outcome === "reconciled")
    .map((r) => ({ r, pull: pullOf(r) }))
    .filter((x) => x.pull !== undefined && (x.pull.headRef === undefined || x.pull.headRef === branch))
    .at(-1);
  if (opened !== undefined) return { pull: { number: opened.pull!.number, url: opened.pull!.url }, openedAt: opened.r.index, refs: [pushed.record.ref, opened.r.record.ref] };
  const last = pulls.at(-1);
  if (last !== undefined && !isStaleFailure(last.record, view)) {
    const other = pullOf(last);
    if (last.outcome === "conflict") {
      return stopFor("decision", "pull request already open", `an open pull request${other !== undefined ? ` (#${other.number}, ${other.url})` : ""} already exists from ${head.owner}:${branch} and this run did not open it, so it opened none.`, [last.record.ref]);
    }
    if (NOT_ENABLED.test(last.summary)) return stopFor("authority", "publishing not enabled", `opening the pull request is not enabled here (${clip(last.summary, 300)}). Set the grant and resume to publish.`, [last.record.ref]);
    if (attempts(pulls) >= MAX_PUBLISH_ATTEMPTS) {
      return stopFor("environment", "pull request outcome unknown", `opening the pull request failed or its outcome stayed unknown ${attempts(pulls)} times: ${clip(last.summary, 600)} A resume looks for the pull request before it opens one.`, [last.record.ref], true);
    }
  }
  const ledger = ledgerOf(view, profile);
  const written = d.record !== undefined ? pullRequestBody(view, profile, issue, d.issueTitle, d.record, d.plan, ledger) : "";
  // What the acceptance read left unverified is known only now, after the body was written and checked.
  const body = d.unverified.length > 0 ? `${written.trimEnd()}\n${withoutPrivateReferences(profile, d.unverified.join("\n"))}\n` : written;
  // GitHub takes a body of at most 65,536 characters; a longer one is never cut (it would lose sections the run accepted).
  if (body.length > MAX_PULL_BODY_CHARS) {
    return stopFor("decision", "pull request body too long", `the pull request body is ${body.length} characters, more than the ${MAX_PULL_BODY_CHARS} GitHub accepts, and the run does not cut it.`, [d.delivered]);
  }
  const title = clip((d.message ?? `Fix ${issueRef(profile, issue)}: ${d.issueTitle}`).split("\n")[0]!.trim(), 250);
  return {
    decision: withPrivate(
      dispatch(
        {
          stageId: INTEGRATE_STAGE,
          kind: "command",
          purpose: "diagnostic",
          effect: "write",
          instruction: `Open the pull request for ${branch}`,
          executor: CREATE_PULL,
          input: { owner: project.owner, repo: project.repo, head: `${head.owner}:${branch}`, base, title, body, draft: false, idempotencyKey: `pull-${issue}` },
        },
        `open the pull request from ${head.owner}:${branch} into ${profile.project}:${base}, ready for review`,
      ),
      state,
    ),
  };
}

/** Whether the profile has the independent acceptance read on (`delivery.acceptanceCheck`, default on); the section was checked on entry. */
function acceptanceCheckOn(profile: Profile): boolean {
  const checked = deliveryOptions(profile);
  return "options" in checked && checked.options.acceptanceCheck;
}

/** The commit the run's worktree stands on once the change is integrated: where the delivered commit begins. */
function integrationBase(view: RunView): string | undefined {
  return refreshes(view.evidence).at(-1)?.payload.base;
}

/**
 * The delivery's checks (delivery-acceptance.ts) send Fix back along integrate → fix, a known correction like a failed
 * final check: the same reentry cap and corrections budget apply, and past them the supervisor decides.
 */
function deliveryReentry(ctx: Context, view: RunView, state: FixPrivateState, reason: string, refs: string[]): GraphDecision {
  return (
    integrationReentry(ctx, view, state, reason, refs) ??
    supervise({ reason: `${reason}; the reentry cap or the corrections budget leaves Fix no further pass`, evidenceRefs: refs.slice(-10) }, "hand the failed delivery acceptance to the supervisor", JSON.stringify(state))
  );
}

/** What the delivered branch still lacks, as Fix's task: the check's reasons, or the items of the issue the reader found not met; undefined once Fix worked after the delivery or nothing is wrong. */
function deliveryFailure(ctx: Context, view: RunView, issue: number): string[] | undefined {
  const delivered = commandRuns(view.evidence, COMMAND.deliver).filter((r) => succeeded(r.command)).at(-1);
  if (delivered === undefined) return undefined;
  const at = indexOf(view, delivered.record);
  if (lastIndexWhere(view.evidence, (e) => agentRuns([e], FIX_STAGE, "work").length > 0) > at) return undefined;
  const check = commandRuns(view.evidence, DELIVERY_CHECK).filter((r) => indexOf(view, r.record) > at).at(-1);
  if (check === undefined) return undefined;
  const problems = [...(checkProblems(check) ?? []), ...bodyProblems(ctx.profile, issue, delivered, deliveryNote(view, ctx.profile, issue))];
  if (problems.length > 0) return checkFeedback(problems);
  const commit = deliveredCommit(delivered);
  const tag = commit !== undefined ? acceptanceTag(commit) : undefined;
  const last = agentRuns(view.evidence, INTEGRATE_STAGE, "diagnostic").filter((r) => r.producer.tag === tag).at(-1);
  const judged = last !== undefined && last.status === "completed" ? parseAcceptance(last.output) : undefined;
  const missing = judged !== undefined && "items" in judged ? unmet(judged.items) : [];
  return missing.length > 0 ? acceptanceFeedback(missing) : undefined;
}

/** Agents act only on the whole issue snapshot; when it cannot be supplied, the run stops rather than work from part of it. */
/**
 * The stop for requirement texts a GitHub read cut that no operator answer covers (cuts.ts): the formal question
 * `issue-text-cut`, naming each text and how much is missing, its blocker the evidence. Undefined when every cut is
 * answered, or there is none.
 */
function cutStop(view: RunView, ref: string, cuts: readonly RequirementCut[], where: string): GraphDecision | undefined {
  const open = unansweredCuts(cuts, operatorAnswers(view.evidence), (r) => indexOf(view, r));
  if (open.length === 0) return undefined;
  return stop(
    { reason: "issue text cut", blocker: cutBlocker(ref, open), evidenceRefs: [...new Set(open.map((c) => c.record.ref))], retryable: false, question: { id: TEXT_CUT_QUESTION, text: questionText(cutQuestionText(ref, open)) } },
    `stop (${where}): the GitHub read of ${ref} cut ${open.map((c) => c.source).join(" and ")}`,
  );
}

function partialSnapshot(problem: string, refs: string[]): GraphDecision {
  return stop({ needs: "environment", reason: "incompatible task", blocker: problem, evidenceRefs: refs, retryable: false }, "stop: the issue snapshot cannot be handed to the agents whole");
}

/**
 * The profile's context documents, read into the evidence one step at a time:
 * the target repository's own files in one observation, each file of another
 * repository by its own GitHub read. Once read they are never read again, so
 * a resumed run, or a run whose documents were edited meanwhile, still works
 * from what it first saw. A document that cannot be read whole, or documents
 * that together do not fit an agent's prompt, stop the run before any agent.
 */
function contextStep(profile: Profile, view: RunView, state: FixPrivateState): { docs: ContextDocument[] } | { decision: GraphDecision } {
  // The principles file is read and pinned the same way; only the arbiter is handed it.
  const refs = pinnedRefs(profile);
  if (refs.length === 0) return { docs: [] };
  const principles = principlesRef(profile);
  const forAgents = (docs: ContextDocument[]) => (principles === undefined ? docs : docs.filter((d) => contextRefs(profile).some((r) => contextName(r) === d.name)));
  const reads = refs.map((ref) => ({ ref, read: readContext(view.evidence, ref) }));
  for (const { ref, read } of reads) {
    if (read.kind === "missing") {
      return { decision: stop({ needs: "environment", reason: "incompatible task", blocker: `the context document ${contextName(ref)} cannot be used: ${read.reason}`, evidenceRefs: [read.record.ref], retryable: false }, `stop: the context document ${contextName(ref)} is not available`) };
    }
  }
  const docs = reads.flatMap(({ read }) => (read.kind === "read" ? [read.doc] : []));
  const bytes = docs.reduce((sum, d) => sum + d.bytes, 0);
  if (bytes > MAX_CONTEXT_BYTES) {
    return { decision: stop({ needs: "environment", reason: "incompatible task", blocker: `the context documents are ${bytes} bytes (${describeContext(docs)}), more than the ${MAX_CONTEXT_BYTES} a run carries`, evidenceRefs: docs.map((d) => d.record.ref), retryable: false }, "stop: the context documents are too large") };
  }
  const unread = reads.filter(({ read }) => read.kind === "unread").map(({ ref }) => ref);
  if (unread.length === 0) return { docs: forAgents(docs) };
  const local = unread.filter((ref) => ref.repo === undefined);
  if (local.length > 0) {
    return { decision: withPrivate(observe({ paths: local.map((ref) => ref.path) }, `observe the context documents of the target repository (${local.map((ref) => ref.path).join(", ")})`), state) };
  }
  const next = unread[0]!;
  const [owner, repo] = next.repo!.split("/");
  return {
    decision: withPrivate(
      dispatch(githubJob(GET_FILE, `Read the context document ${contextName(next)}`, { owner, repo, path: next.path, ...(next.ref !== undefined ? { ref: next.ref } : {}) }), `read the context document ${contextName(next)}`),
      state,
    ),
  };
}

/**
 * The pinned context documents as files, when they are too long to go into a
 * prompt (context.ts): each is written, from the evidence and never fetched
 * again, as a read-only file below `.graphloom/context/`, which Git ignores,
 * so the delivered commit leaves it out. Every agent job of the run then reads
 * the same copies. A file is written again after an implementer run (which may
 * have touched it) and after a resume or reentry, like the issues file; a
 * document that cannot be written whole (too long for one command) stops the
 * run, and a write that failed goes to the supervisor. Undefined when the
 * documents are inline, or every file is current.
 */
function contextRestore(view: RunView, docs: ContextDocument[], stageId: string, state: FixPrivateState): GraphDecision | undefined {
  if (docs.length === 0 || contextInline(docs)) return undefined;
  const work = lastWork(view);
  const stale: Array<{ i: number; command: EnvironmentCommand }> = [];
  for (const [i, doc] of docs.entries()) {
    const command = writeTextFileCommand(contextCommandId(i), contextPath(docs, i), doc.text);
    if (command === undefined) {
      return stop(
        { needs: "environment", reason: "incompatible task", blocker: `the context document ${doc.name} (${doc.bytes} bytes) is too long to hand to the agents as a file: one command writes at most about ${MAX_EXECUTOR_INPUT_BYTES} bytes of it once serialized`, evidenceRefs: [doc.record.ref], retryable: false },
        `stop: the context document ${doc.name} cannot be written as a file`,
      );
    }
    const id = contextCommandId(i);
    const at = lastIndexWhere(view.evidence, (e) => issueCommand(e, id) !== undefined);
    const last = at < 0 ? undefined : { record: view.evidence[at]!, run: issueCommand(view.evidence[at]!, id)! };
    const fresh = last !== undefined && at > work && (last.record.generation ?? 0) === view.generation;
    if (fresh && last.run.ok && writtenText(last.run.argv, id)?.text === doc.text) continue;
    if (fresh && !last.run.ok) {
      return supervise({ reason: `the graph could not write the context document file ${contextPath(docs, i)}`, evidenceRefs: [last.record.ref] }, "escalate a failed write of a context document", JSON.stringify(state));
    }
    stale.push({ i, command });
  }
  if (stale.length === 0) return undefined;
  // As many as one command job's input holds; the rest follow on the next call.
  const batch: EnvironmentCommand[] = [];
  for (const { command } of stale) {
    if (batch.length > 0 && !fitsOneJob([...batch, command])) break;
    batch.push(command);
  }
  const job: JobSpec = { stageId, kind: "command", purpose: "diagnostic", readOnly: true, instruction: "Write the pinned context documents", input: { commands: batch } };
  return withPrivate(dispatch(job, `write the pinned context documents as read-only files (${batch.map((c) => c.id).join(", ")})`), state);
}

/** The test plan's line for the code review, and the dismissed findings a maintainer can overrule. */
function reviewSummary(profile: Profile, view: RunView): { review: string; dismissed: string[]; reviewFollowUps: string[] } {
  const ledger = ledgerOf(view, profile);
  const onChange = ledger.passes.filter((p) => p.digest === view.candidateDigest);
  const last = onChange.at(-1);
  if (last?.report === undefined) return { review: "Code review did not produce a result.", dismissed: [], reviewFollowUps: [] };
  const { report } = last;
  // Each aspect's latest pass on the reviewed change: their lower-severity comments are left for the maintainers.
  const latest = [...new Set(onChange.map((p) => p.aspect))].map((a) => onChange.filter((p) => p.aspect === a).at(-1)!);
  const comments = latest.flatMap((p) => p.report?.comments ?? []);
  const dismissed = ledger.findings.filter((f) => f.state === "dismissed");
  const fixed = ledger.findings.filter((f) => f.state === "fixed").length;
  const lower = comments.filter((c) => !isBlocking(c) && !ledger.findings.some((f) => f.comment === c)).length;
  const aspects = ledger.passes.some((p) => p.aspect !== "all") ? " for correctness, maintainability and security" : "";
  const by = `${harnessName(profile.roles.reviewer)}${aspects} in open-code-review's delegation mode (${describeCoverage(report)})`;
  const settled = [
    ...(fixed > 0 ? [`${fixed} fixed during review`] : []),
    ...(dismissed.length > 0 ? [`${dismissed.length} refuted by an independent verifier, listed below`] : []),
  ];
  const later = ledger.followUps.length > 0 ? `; ${ledger.followUps.length} critical or high comment(s) raised after the ${MAX_DISCOVERY_ROUNDS} discovery rounds, listed as follow-ups` : "";
  const open =
    settled.length > 0 ? `no critical or high finding left open (${settled.join("; ")})` : later !== "" ? "no critical or high finding left open" : "no critical or high comments";
  return {
    review: comments.length === 0 && settled.length === 0 && later === "" ? `Reviewed by ${by}: no comments.` : `Reviewed by ${by}: ${open}${later}${lower > 0 ? `; ${lower} lower-severity comment(s) left for the reviewer` : ""}.`,
    dismissed: dismissed.map((f) => describeFinding(f)),
    reviewFollowUps: ledger.followUps.map(describeFollowUp),
  };
}

/** Why the run is back in Fix: the confirmed findings of the code review, when there are any. Dismissed and disputed ones never reach the implementer. */
function reentryFeedback(ctx: Context, view: RunView): FeedbackItem[] {
  const ledger = ledgerOf(view, ctx.profile);
  // Driven by the issues file: open and reopened issues first, then the ones marked fixed that the reviewer has yet to verify.
  const status = (f: Finding) => issueById(ledger.issues, issueIdOf(f.id))?.status ?? "open";
  const unsettled = ledger.findings.filter((f) => f.state === "confirmed");
  const confirmed = [...unsettled.filter((f) => status(f) !== "fixed"), ...unsettled.filter((f) => status(f) === "fixed")];
  // Behavioral findings the implementer could not reproduce with a failing test: no code changes for them; the arbiter rules.
  const unreproduced = ledger.findings
    .filter((f) => unreproducedInFix(f) && f.ruling === undefined)
    .map((f) => `${issueIdOf(f.id)} ${describeComment(f.comment)} You could not reproduce it with a test that fails on the reviewed change (${clip(describeAttempt(f.unreproduced!), 600)}). Change no code for it in this round: an independent arbiter rules on it once Fix is accepted, and you fix it only if the ruling goes against the change.`);
  // The operator's decision on pinned tests since the implementer last ran, asked for before it was sent back.
  const pins = pinDecisionNotes(view, ledger);
  const delivery = confirmed.length === 0 ? deliveryFailure(ctx, view, requestedIssue(view.task.request, ctx.profile) ?? 0) : undefined;
  if (delivery !== undefined) return items(delivery);
  const final = confirmed.length === 0 ? latestFinalFailure(ctx, view) : undefined;
  const integration = confirmed.length === 0 ? integrationFeedback(ctx, view) : undefined;
  if (integration !== undefined) return items([...integration, ...(final !== undefined ? ["The final checks, which run once on the reviewed change, fail on it too:", ...final] : [])]);
  if (final !== undefined) {
    return items(["Code review passed, but the final checks, which run once on the reviewed change, failed. Fix what they report and keep everything that already passes:", ...final]);
  }
  if (confirmed.length === 0 && (unreproduced.length > 0 || pins.length > 0)) {
    return items([
      ...pins,
      ...(unreproduced.length > 0 ? ["Code review confirmed behavioral findings you could not reproduce with a failing test, and nothing else is open:", ...unreproduced] : ["Nothing else is open."]),
      "Return your decision record (status ready) without changing code for them.",
    ]);
  }
  if (confirmed.length === 0) {
    const answered = operatorAnswers(view.evidence).at(-1);
    const lastWork = agentRuns(view.evidence, FIX_STAGE, "work").at(-1);
    if (answered !== undefined && (lastWork === undefined || indexOf(view, lastWork.record) < answered.index)) {
      return items([`The run returned to Fix after the operator answered question ${answered.questionId}. The answer, quoted under Operator decisions, is binding: continue the fix with it, and check the plan against the current code and the change in the working tree.`]);
    }
    return items(["The run returned to Fix after a resume or a supervisor decision. Check the plan against the current code and the change in the working tree."]);
  }
  const current = view.candidateDigest;
  // Every confirmed finding is listed: when they do not fit the assignment, fit-assignment.ts puts them in a file, never drops one.
  const shown = confirmed;
  const tracked = ledger.issues.issues.length > 0;
  const line = (f: Finding): FeedbackItem => {
    const s = status(f);
    const label = s === "fixed" ? "fixed by you, not yet verified by the reviewer" : s;
    const described = tracked ? describeFinding(f, current).replace(/^(I\d+) /, `$1 [${label}] `) : describeFinding(f, current);
    const issue = issueById(ledger.issues, issueIdOf(f.id));
    const classFix = issue !== undefined ? classFixNote(issue.id, reopenCount(issue)) : undefined;
    const text = classFix !== undefined ? `${described} ${classFix}` : described;
    const awaiting = tracked && s === "fixed" ? { awaiting: true } : {};
    if (f.reproduction === undefined) return { text, ...awaiting };
    if (f.reproduction.pending !== undefined) return { text: `${text} Its pinned regression test is ${describeTest(f.reproduction.test)}, which the operator lets you replace: see below.`, ...awaiting };
    const note = testFirstNote(ctx.profile, f.reproduction);
    return { text: `${text} ${note.text}`, ...awaiting, ...(note.attachment !== undefined ? { attachment: { label: `${issueIdOf(f.id)}'s regression test`, ...note.attachment } } : {}) };
  };
  // The implementer's last pass left the candidate byte-identical while the
  // reviewer, reading that very code, still reports findings: repeating the
  // same feedback would get the same "already fixed" answer (live run
  // 4c70ff66-dd9, gens 12 and 14), so say plainly that nothing changed.
  const recheckedHere = current !== undefined && lastPassChangedNothing(view) ? shown.filter((f) => stillPresentNote(f)?.digest === current) : [];
  return [
    ...items([`Code review of your previous change found ${confirmed.length} ${severityWords(confirmed)} defect(s), each confirmed by an independent verifier:`]),
    ...(recheckedHere.length > 0
      ? [
          { text: `Your last pass changed nothing: the candidate is byte-identical (digest ${shortDigest(current!)}) to the code the reviewer re-checked. The reviewer re-checked the current code and still reports ${listAnd(recheckedHere.map((f) => issueIdOf(f.id)))} as present, so its latest note below describes the code in your working tree, not an earlier revision. Fix what that note names; if you are sure a finding is wrong, say why in your decision record with file:line evidence from the current tree.` },
        ]
      : []),
    ...items(tracked ? [`They are the open, reopened and fixed issues in ${ISSUES_FILE}; when you fix one, mark it there as described below.`] : []),
    ...shown.map(line),
    ...items(unreproduced),
    ...items(pins),
  ];
}

const items = (texts: readonly string[]): FeedbackItem[] => texts.map((text) => ({ text }));

/** Test-first, for the implementer: the regression test that failed on the reviewed change goes into the change unchanged and must pass. */
function testFirstNote(profile: Profile, { test: t, by, prepared, unlinted }: Reproduction): { text: string; attachment?: { path: string; content: string } } {
  const formatted = formattersFor(profile, t.path).length > 0;
  const whose = by === "implementer" ? "your test" : `the proof test of design ruling ${by}`;
  const as = prepared === true ? ", as the repository's formatter and linter left it (the pinned file is given here)" : "";
  const lint = unlinted !== undefined ? ` The repository's linter did not judge the file before it was pinned (${clip(unlinted, 300)}): if it refuses the file, keep the file as pinned, return status blocked and name the file.` : "";
  const note = formatted
    ? `Test-first: its regression test is ${whose} ${describeTest(t)}${as}, which failed by assertion on the reviewed change. Add that file to your change; only the repository's formatter (${describeFormatters(formattersFor(profile, t.path))}) may change it, never a token or a value, and fix the code so it passes; the controller compares it with the pinned file through that formatter and runs it on your change.`
    : `Test-first: its regression test is ${whose} ${describeTest(t)}${as}, which failed by assertion on the reviewed change. Add that file to your change byte for byte, do not edit it, and fix the code so it passes; the controller checks its bytes and runs it on your change.`;
  const text = `${note}${lint}`;
  // The implementer's own test is in its session; a long one is not repeated, a ruling's always is (inline, or as a file when the assignment is fitted).
  if (by !== "implementer" || prepared === true || t.content.length <= 12_000) return { text, attachment: { path: t.path, content: t.content } };
  return { text: `${text} Use the file exactly as you returned it.` };
}

/** The newest completed implementer pass left the candidate as the one before it did. */
function lastPassChangedNothing(view: RunView): boolean {
  const work = agentRuns(view.evidence, FIX_STAGE, "work").filter((r) => r.status === "completed");
  const [before, last] = work.slice(-2);
  return before !== undefined && last !== undefined && last.record.candidateDigest !== undefined && last.record.candidateDigest === before.record.candidateDigest;
}

/** The id of the question a blocked plan or implementer asks the operator (not an approval's id). */
export const MAINTAINER_QUESTION = "maintainer-decision";
/** The most characters of a stop question the controller accepts (the SDK's MAX_QUESTION_CHARS). */
const QUESTION_CHARS = 2_000;

/**
 * A plan or implementer that cannot proceed stops the run with its question, whole: the controller keeps a long
 * blocker as evidence and never cuts it silently. A blocked one asks it as a formal question, so the operator answers
 * with `resume --answer maintainer-decision --text ...` and a supervisor episode carries the answer back into the run.
 */
function notReady(record: DecisionRecord, refs: string[], who: string): GraphDecision | undefined {
  if (record.status === "ready") return undefined;
  const reason = record.status === "blocked" ? "needs maintainer decision" : "cannot reproduce";
  const text = askedText(record);
  const question = record.status === "blocked" ? { question: { id: MAINTAINER_QUESTION, text: questionText(text) } } : {};
  return stop({ reason, blocker: text, evidenceRefs: refs, retryable: false, ...question, ...(record.status === "blocked" ? {} : { needs: "decision" as const }) }, `${who} returned ${record.status}: ${record.summary.slice(0, 200)}`);
}

/** What a not-ready record asks the operator: its draft comment, else its first open question, else its summary. */
function askedText(record: DecisionRecord): string {
  return (record.draftComment?.trim() || record.openQuestions[0] || record.summary).trim();
}

/** Blocked records that quote no answer, after the operator's latest answer, the graph sends back before it hands the run to the supervisor. */
export const MAX_ANSWER_REASKS = 1;

/**
 * A blocked plan or implementer record once the operator has answered a question in this run
 * (docs/design-issue-fix-graph.md, "A maintainer's answer binds the run"). A record from before
 * the latest answer is answered by it: the agent continues with the answer. A later record whose
 * question quotes an answer asks something new and stops for the operator as usual. One that
 * quotes none asks an answered question again: the agent is sent back with the answer, at most
 * {@link MAX_ANSWER_REASKS} time(s) after the latest answer, and then the supervisor decides,
 * so the operator is never asked the same question twice. Undefined when no answer bears on it.
 */
function answeredStep(
  view: RunView,
  answers: readonly OperatorAnswer[],
  run: AgentRun,
  record: DecisionRecord,
  runs: readonly AgentRun[],
  who: string,
): { feedback: string[] } | { escalate: SuperviseSpec; summary: string } | undefined {
  // An answer to a cut requirement completes the issue; it answers no question an agent asked.
  answers = answers.filter((a) => a.questionId !== TEXT_CUT_QUESTION);
  const latest = answers.at(-1);
  if (record.status !== "blocked" || latest === undefined) return undefined;
  const quoted = (r: DecisionRecord) => quotesAnswer(askedText(r), answers);
  if (indexOf(view, run.record) < latest.index) {
    return { feedback: [`The operator answered question ${latest.questionId} after ${who} returned blocked. The answer, quoted under Operator decisions, settles that question: continue with it and return the result; do not ask it again.`] };
  }
  if (quoted(record)) return undefined;
  const reasks = runs.filter((r) => r.status === "completed" && indexOf(view, r.record) > latest.index).filter((r) => {
    const parsed = parseDecisionRecord(r.output);
    return !("problem" in parsed) && parsed.record.status === "blocked" && !quoted(parsed.record);
  });
  const asked = clip(askedText(record), 600);
  if (reasks.length <= MAX_ANSWER_REASKS) {
    return {
      feedback: [
        `You returned blocked asking: "${asked}" The operator already answered the run's question; the answers are quoted under Operator decisions and are binding. Continue with them. Only if a point they do not cover blocks the fix, return blocked again with a draftComment that says exactly what is new and quotes the answer it builds on word for word.`,
      ],
    };
  }
  return {
    escalate: {
      reason: `${who} returned blocked ${reasks.length} time(s) after the operator answered question ${latest.questionId} (${latest.record.ref}), each time with a question that quotes no answer, so the graph does not ask the operator again. Its question: ${asked} The operator's answer: ${clip(latest.text, 600)}`,
      evidenceRefs: [run.record.ref, latest.record.ref],
    },
    summary: `escalate ${who} asking an answered question again`,
  };
}

/** The question within the controller's bound, cut at a paragraph or sentence end and saying so; the blocker keeps it whole. */
function questionText(text: string): string {
  if (text.length <= QUESTION_CHARS) return text;
  const marker = "\n(clipped; the stop's blocker holds the whole text)";
  const head = text.slice(0, QUESTION_CHARS - marker.length);
  const ends = [...head.matchAll(/\n|[.?!](?=\s)/g)].map((m) => m.index + (m[0] === "\n" ? 0 : 1)).filter((i) => i >= head.length / 2);
  return `${head.slice(0, ends.at(-1) ?? head.length).trimEnd()}${marker}`;
}

/**
 * A pinned regression test the implementer cannot keep together with the
 * repository's checks (pin-conflict.ts): after the operator's decision the
 * implementer continues with it (a decline's reason, or the approval when its
 * record still says blocked); a blocked record that names a pinned test's file
 * stops for the operator's `regression-test` decision instead of a prose
 * question, the file observed first so an approval has the bytes to take.
 * Undefined when no pinned test is in question.
 */
function pinConflictStep(
  ctx: Context,
  view: RunView,
  issue: number,
  state: FixPrivateState,
  record: DecisionRecord,
  implemented: AgentRun,
  implementer: (job: AgentJob, summary: string, next: FixPrivateState) => GraphDecision,
): GraphDecision | undefined {
  const { profile } = ctx;
  const ledger = ledgerOf(view, profile);
  const pinned = ledger.findings.filter((f) => f.reproduction !== undefined && (f.state === "confirmed" || f.state === "fixed"));
  if (pinned.length === 0) return undefined;
  const decided = pinDecisionAfter(view.evidence, indexOf(view, implemented.record));
  if (decided !== undefined) {
    if (decided.decision === "approve") {
      const approved = pinned.filter((f) => decided.findings.includes(f.id) && (f.reproduction?.pending?.ref === decided.record.ref || f.reproduction?.approved?.ref === decided.record.ref));
      const unknown = decided.findings.filter((id) => !approved.some((f) => f.id === id));
      if (approved.length === 0 || unknown.length > 0) {
        const named = decided.findings.length > 0 ? decided.findings.map(issueIdOf).join(", ") : "no finding";
        const not = unknown.length > 0 ? unknown.map(issueIdOf).join(", ") : named;
        return pinStop(view, pinned, `the operator's ${REGRESSION_TEST_APPROVAL} approval names ${named}; not a pinned regression test: ${not} (pinned: ${pinned.map((x) => issueIdOf(x.id)).join(", ")})`, undefined, [decided.record.ref]);
      }
      // The approval names some of the pins the graph asked about: the rest are still the operator's.
      const asked = ledger.pinQuestion;
      if (asked !== undefined && indexOfRef(view, asked.ref) > indexOf(view, implemented.record)) {
        const rest = pinDemandStep(view, state, ledger, pinPaths(ledger, asked.demands));
        if (rest !== undefined) return rest;
      }
      // Approved and already ready: the checks below prove the change's version before the pin moves to it.
      if (record.status === "ready") return undefined;
      return implementer(implementJob(ctx, view, issue, record, pinDecisionNotes(view, ledger)), `continue the implementation with the operator's approval of ${approved.map((f) => issueIdOf(f.id)).join(", ")}'s regression test(s)`, state);
    }
    return implementer(implementJob(ctx, view, issue, record, pinDecisionNotes(view, ledger)), "continue the implementation with the operator's decline: the pinned regression test stands", state);
  }
  if (record.status !== "blocked") return undefined;
  const said = [record.summary, record.draftComment ?? "", ...record.openQuestions].join("\n");
  const named = pinned.filter((f) => said.includes(f.reproduction!.test.path));
  if (named.length === 0) return undefined;
  const question = record.draftComment?.trim() || record.openQuestions[0] || record.summary;
  // Blocked by a confirmed finding that lies in every pinned file it names: the question names that finding too.
  const paths = named.map((f) => f.reproduction!.test.path);
  const demanded = pinPaths(ledger, pinDemands(ledger.findings, paths));
  if (paths.every((p) => demanded.includes(p))) return pinDemandStep(view, state, ledger, paths, question);
  const digest = view.candidateDigest;
  const unread = named.map((f) => f.reproduction!.test.path).filter((p) => digest === undefined || latestFile(view.evidence, p, digest) === undefined);
  if (unread.length > 0 && digest !== undefined) return withPrivate(observe({ paths: [...new Set(unread)] }, "observe the pinned regression test(s) the implementer cannot keep, before asking the operator"), state);
  return pinStop(view, named, "the implementer cannot keep the pinned regression test(s) together with the repository's checks", question, [implemented.record.ref]);
}

/** The files of the pinned tests `demands` name. */
const pinPaths = (ledger: FindingLedger, demands: readonly PinDemand[]): string[] => demands.flatMap((d) => findingById(ledger, d.pin)?.reproduction?.test.path ?? []);

/** The operator's newest `regression-test` decision since the implementer last ran, as its assignment states it; empty when there is none. */
function pinDecisionNotes(view: RunView, ledger: FindingLedger): string[] {
  const decided = pinDecisionAfter(view.evidence, lastWork(view));
  if (decided === undefined) return [];
  const named = (list: Finding[]) => list.map((f) => `${issueIdOf(f.id)} (${f.reproduction!.test.path})`).join(", ");
  const pinned = pinnedFindings(ledger.findings);
  if (decided.decision === "approve") {
    const approved = pinned.filter((f) => decided.findings.includes(f.id));
    return approved.length === 0 ? [] : [`The operator (${decided.operator}) approved replacing the pinned regression test(s) ${named(approved)} with your version${decided.note !== undefined ? `: ${decided.note}` : "."}`, ...pinProofAsk(approved)];
  }
  const open = [...new Set(ledger.deferred.filter((d) => d.source === decided.record.ref).map((d) => issueIdOf(d.finding)))];
  return [
    `The operator (${decided.operator}) keeps the pinned regression test(s) ${named(pinned)} as pinned${decided.reason !== undefined ? `: ${decided.reason}` : "."} Keep their tokens and values, satisfy the repository's checks as the operator says, and return status ready.`,
    ...(open.length > 0 ? [`${listAnd(open)} would change a pinned test, so the operator leaves ${open.length > 1 ? "them" : "it"} open: do not change the pinned file(s) for ${open.length > 1 ? "them" : "it"}, and restore any such change. The pull request lists ${open.length > 1 ? "them" : "it"}.`] : []),
  ];
}

/**
 * A confirmed finding that can only be fixed by changing another finding's
 * pinned test (pin-conflict.ts `pinDemands`) goes to the operator as the
 * `regression-test` approval at once: the implementer may not change the file,
 * so sending it back only has it change and restore the pinned bytes. What is
 * asked is recorded first, so the ledger knows which findings the answer is
 * about. `changed` names pinned files the implementer changed or reported.
 * Undefined when no finding demands such a change, or the operator allowed it.
 */
function pinDemandStep(view: RunView, state: FixPrivateState, ledger: FindingLedger, changed: readonly string[] = [], said?: string): GraphDecision | undefined {
  const demands = pinDemands(ledger.findings, changed);
  if (demands.length === 0) return undefined;
  const question = ledger.pinQuestion;
  const ids = [...new Set(demands.map((d) => d.finding))];
  const pins = [...new Set(demands.map((d) => d.pin))].map((id) => findingById(ledger, id)!);
  if (question === undefined || !sameDemands(question.demands, demands) || pinDecisionAfter(view.evidence, indexOfRef(view, question.ref)) !== undefined) {
    const job: JobSpec = { stageId: FIX_STAGE, kind: "command", purpose: "diagnostic", readOnly: true, instruction: `Record the pinned tests ${ids.map(issueIdOf).join(", ")} must change`, input: { commands: [pinConflictCommand(demands)] } };
    return withPrivate(dispatch(job, `record that fixing ${ids.map(issueIdOf).join(", ")} changes the pinned regression test(s) of ${pins.map((f) => issueIdOf(f.id)).join(", ")}, before asking the operator`), state);
  }
  const last = pinDecisionAfter(view.evidence, lastWork(view));
  const missing = last?.decision === "approve" ? pins.filter((f) => !last.findings.includes(f.id)) : [];
  const conflicts = ids.map((id) => {
    const f = findingById(ledger, id)!;
    const ruling = holdingRuling(ledger, f);
    const of = demands.filter((d) => d.finding === id).map((d) => `${issueIdOf(d.pin)}'s ${findingById(ledger, d.pin)!.reproduction!.test.path}`);
    return `${issueIdOf(id)} (${f.comment.path}:${f.comment.start_line}, ${ruling !== undefined ? `upheld by design ruling ${ruling.id}` : "confirmed by the verifier"}) needs a change to ${listAnd(of)}: ${clip(f.comment.content, 300)}`;
  });
  const why = [
    ...(missing.length > 0 ? [`the last approval does not name ${missing.map((f) => issueIdOf(f.id)).join(", ")}, whose pinned test is in question`] : []),
    "fixing a confirmed finding means changing a pinned regression test",
  ].join("; ");
  return pinStop(view, pins, why, said, [question.ref], { conflicts, ids: ids.map(issueIdOf) });
}

/** Most implementer runs after a `regression-test` approval that may be asked for its revert patches before the graph stops again. */
const MAX_PIN_PROOF_ASKS = 2;

/** What the implementer is asked for when the operator approved its version of pinned tests: the patches that undo each finding's fix. */
function pinProofAsk(findings: Finding[], why: string[] = []): string[] {
  const ids = findings.map((f) => issueIdOf(f.id));
  return [
    ...why,
    `Keep your version of ${findings.map((f) => f.reproduction!.test.path).join(", ")}, with the same test name${findings.length > 1 ? "s" : ""}; it must pass on the change. Before the pin moves to it, the graph runs it with the finding's fix reverted, where it must fail by assertion (not by a build error), as the pinned version failed on the reviewed change.`,
    `Add "pinReverts" to your decision record: one entry per finding (${ids.join(", ")}), { "finding": "${ids[0]}", "patch": "…" }, the patch a unified diff (\`git diff\` format, applying cleanly in reverse to the full candidate as it is now) that undoes only that finding's fix in the production code and touches no test file. Finish the change and return status ready.`,
  ];
}

/**
 * The operator approved replacing pinned regression tests with the change's
 * versions (pin-conflict.ts): each version is proven like the pinned bytes
 * were, failing by assertion where the finding is not fixed, here the change
 * with the implementer's patch for that finding reverted. The ledger moves
 * the pin once a run shows it; until then the graph runs that check, asks the
 * implementer for a patch it lacks or one that did not prove the version (at
 * most `MAX_PIN_PROOF_ASKS` runs after the approval), and then stops for the
 * operator again, saying why.
 */
function pinProofStep(
  ctx: Context,
  view: RunView,
  issue: number,
  state: FixPrivateState,
  record: DecisionRecord,
  digest: string,
  proving: Finding[],
  implementer: (job: AgentJob, summary: string, next: FixPrivateState) => GraphDecision,
): GraphDecision {
  const { profile } = ctx;
  const implemented = agentRuns(view.evidence, FIX_STAGE, "work").at(-1);
  const since = implemented !== undefined ? indexOf(view, implemented.record) : -1;
  const current = implemented !== undefined && implemented.record.candidateDigest === digest;
  const why: Array<{ f: Finding; why: string }> = [];
  for (const f of proving) {
    const r = f.reproduction!;
    const id = issueIdOf(f.id);
    const patch = current ? record.pinReverts?.find((p) => typeof p?.finding === "string" && asFindingId(p.finding) === f.id && typeof p.patch === "string" && p.patch.trim() !== "")?.patch : undefined;
    if (patch === undefined) {
      why.push({ f, why: `${id}: your decision record ${current ? "gives" : "for the change as it is now gives"} no "pinReverts" patch for it` });
      continue;
    }
    const failed = revertFailureOf(view.evidence.slice(since + 1), digest, patch);
    if (failed !== undefined) {
      why.push({ f, why: `${id}: its revert patch does not apply (in reverse) to the change: ${clip(failed, 300)}` });
      continue;
    }
    const refused = r.pending!.refused;
    if (refused !== undefined && indexOfRef(view, refused.run) > since) {
      why.push({ f, why: `${id}: ${refused.why}` });
      continue;
    }
    return withPrivate(dispatch(pinRedJob(profile, r.test, f.id, patch), `run ${id}'s regression test as the change has it with ${id}'s fix reverted: it must fail by assertion before the operator's approval takes it`), state);
  }
  const approval = Math.max(...proving.map((f) => indexOfRef(view, f.reproduction!.pending!.ref)));
  const asked = agentRuns(view.evidence, FIX_STAGE, "work").filter((r) => indexOf(view, r.record) > approval).length;
  if (asked < MAX_PIN_PROOF_ASKS && view.budgets.agentInvocations > 0) {
    const reasons = [`The operator's approval of your version of a pinned regression test is not proven yet: ${why.map((w) => w.why).join("; ")}.`];
    return implementer(implementJob(ctx, view, issue, record, pinProofAsk(why.map((w) => w.f), reasons)), `ask for the revert patches that prove the approved version(s) of ${why.map((w) => issueIdOf(w.f.id)).join(", ")}`, state);
  }
  return pinStop(view, why.map((w) => w.f), `the operator's approval of the change's version of ${why.map((w) => issueIdOf(w.f.id)).join(", ")} is not proven after ${asked} implementer run(s): ${why.map((w) => w.why).join("; ")}`);
}

/**
 * The run waits for the operator's `regression-test` decision: a final stop
 * whose blocker names the tests and the two commands that answer it, the
 * commands first so a bounded view keeps them.
 */
function pinStop(view: RunView, findings: Finding[], why: string, question?: string, refs: string[] = [], demand?: { conflicts: string[]; ids: string[] }): GraphDecision {
  const resume = view.resumeCommand ?? `graphloom resume ${view.runId}`;
  const tests = findings.map((f) => `${issueIdOf(f.id)}: ${describeTest(f.reproduction!.test)}${f.reproduction!.by !== "implementer" ? `, the proof test of design ruling ${f.reproduction!.by}` : ""}`);
  const blocker = [
    `${clip(why, 600)}.`,
    `Take the change's version of the file(s) as the regression test (it must still fail by assertion with the finding's fix reverted, and pass): ${resume} --approve ${REGRESSION_TEST_APPROVAL} --input finding=${findings.map((f) => issueIdOf(f.id)).join(",")} --input note="…"`,
    `Or keep the pinned bytes${demand !== undefined ? `; ${listAnd(demand.ids)} is then left open and listed in the pull request` : ", and tell the implementer how to satisfy the checks"}: ${resume} --decline ${REGRESSION_TEST_APPROVAL} --reason "…"`,
    ...(demand !== undefined ? demand.conflicts.map((c) => `Conflict: ${c}`) : []),
    `Pinned: ${tests.join("; ")}`,
    ...(question !== undefined && question.trim() !== "" ? [`The implementer: ${clip(question, 1_000)}`] : []),
  ].join("\n");
  return stop({ reason: "regression test pin needs the operator", blocker, evidenceRefs: refs, retryable: false }, `wait for the operator's decision on the pinned regression test(s) of ${findings.map((f) => issueIdOf(f.id)).join(", ")}`);
}

/** RED's checkout did not even run the named test: a reason to ask for a revert patch, not a generic correction. */
function regressionBlocked(profile: Profile, run: CommandRun, test: NonNullable<DecisionRecord["test"]>): boolean {
  const outcome = profile.runner.outcome(reportText(run), test);
  return outcome === "build-failed" || outcome === "setup-failed";
}

/** A RED run that could not run (it did not execute, or the test never ran), from before the operator's latest resume: run it again. */
function blockedBeforeResume(profile: Profile, run: CommandRun, test: NonNullable<DecisionRecord["test"]>, view: RunView): boolean {
  if (!isStaleFailure(run.record, view)) return false;
  // A RED that timed out, was aborted or could not start recorded nothing about the test.
  const { timedOut, aborted, spawnError } = run.command;
  return timedOut === true || aborted === true || spawnError !== undefined || regressionBlocked(profile, run, test) || profile.runner.outcome(reportText(run), test) === "not-run";
}

/**
 * Whether GREEN and every one of `commands` ran clean and succeeded in the same checkout, and the runner's own
 * reading of GREEN's report says the named test passed (an exit 0 that never ran it does not count); a command
 * that did not run did not pass.
 */
function tierPassed(evidence: EvidenceRecord[], green: CommandRun, commands: ProfileCommand[], profile: Profile, test: NonNullable<DecisionRecord["test"]>): boolean {
  const ran = [green, ...commands.map((c) => sameCheckoutJob(evidence, green, c.id))].every((run) => run !== undefined && cleanRun(run) === undefined && succeeded(run.command));
  return ran && profile.runner.outcome(reportText(green), test) === "passed";
}

/** Whether a command of the candidate-checks job that produced `green` failed before the operator's latest resume. */
function failedBeforeResume(evidence: EvidenceRecord[], green: CommandRun, commands: ProfileCommand[], view: RunView): boolean {
  return [green, ...commands.map((c) => sameCheckoutJob(evidence, green, c.id))].some((run) => run !== undefined && !succeeded(run.command) && isStaleFailure(run.record, view));
}

/** Why the record's revertPatch cannot be used for the candidate at `digest`, or undefined when it can (or there is none). */
function staleRevertPatch(revert: RevertPatchState, recordedDigest: string | undefined, digest: string, current: EvidenceRecord[]): string | undefined {
  if (revert.kind === "none") return undefined;
  if (revert.kind === "missing") return revert.reason;
  if (revert.kind === "unread") return `the graph could not read ${REVERT_PATCH_FILE} back (${revert.failedReads} failed reads)`;
  if (recordedDigest !== undefined && recordedDigest !== digest) return "it was written against an earlier version of the candidate, which has changed since";
  const failure = latestRevertFailure(current, digest);
  if (failure !== undefined && failure.patch === revert.patch) {
    return `it does not apply (in reverse) to the current candidate: ${failure.error.slice(0, 300)}`;
  }
  return undefined;
}

/** Feedback asking the implementer to record its decisions for a change that others (recovery work) edited after its record. */
function confirmRecordAsk(record: DecisionRecord): string {
  return [
    "Recovery work changed the files after your last decision record, so the record no longer speaks for the change as it is now.",
    "Read the current change (the diff against the base) and return your decision record for it: keep every decision, the test, and the coverage that still hold and update what the edits made stale (the test's name or package, files, the revert patch).",
    "Change files only if the edits broke something you decided; otherwise change none.",
    record.test !== undefined ? `Your last record named the regression test ${record.test.name}.` : "",
  ]
    .filter((t) => t !== "")
    .join(" ");
}

/**
 * Feedback asking the implementer to restate its decision record, with the acceptance coverage, for a change whose
 * latest record recovery work gave: `problems` are that record's coverage gaps, `earlier` the coverage the
 * implementer's own last record gave (for an earlier version of the change, perhaps).
 */
function restateCoverageAsk(record: DecisionRecord, problems: string[], earlier: CoverageEntry[]): string {
  const entry = (e: CoverageEntry) => `${e.id}: files ${e.files.join(", ") || "none"}; tests ${e.tests.map((t) => `${t.file}: ${t.name}`).join(", ") || "none"}`;
  const listed = earlier.map(entry).join("; ");
  return [
    "Recovery work (a supervisor's job, not yours) gave the latest decision record for the change, and that record does not show every acceptance item covered:",
    `${problems.slice(0, 10).map((p) => clip(p, 300)).join("; ")}.`,
    "Read the current change (the diff against the base) and return your decision record for it as it is now: keep every decision and the test that still hold, list the plan's acceptance items in acceptance, and give each one coverage entry naming the files that implement it and the tests (file and test title) that check it, as they exist in the change.",
    "Change no file: this asks for the record, not for code. Only if an acceptance item is really not implemented or not tested, finish it and say so in the record.",
    listed !== "" ? `Your own last record gave this coverage, perhaps for an earlier version of the change; check each entry against the change as it is: ${clip(listed, 2_000)}.` : "",
    record.test !== undefined ? `The record on hand names the regression test ${record.test.name}.` : "",
  ]
    .filter((t) => t !== "")
    .join(" ");
}

/** Feedback asking the implementer for a patch undoing just this round's behavioral change. */
function revertPatchAsk(test: NonNullable<DecisionRecord["test"]>, stale?: string): string[] {
  return [
    ...(stale !== undefined ? [`Your earlier revertPatch cannot be used: ${stale}. Write a new one against the current candidate (the files as they are now) and include it in your decision record.`] : []),
    `RED could not build ${test.name} on the base commit with only the test file(s) applied: the test depends on something this change added to the production code (e.g. a new parameter, type or helper), which a bare test-file checkout does not have.`,
    'Add a "revertPatch" field to your decision record: a unified diff (`git diff` format, applying cleanly in reverse to the full candidate) that undoes only this round\'s specific behavioral change in the production code, keeping everything else — including anything the test itself depends on. Do not revert the test file; RED will apply this patch in reverse on the full candidate and expect the named test to then fail by assertion.',
    `Write the diff to a file rather than typing it into the record: run \`mkdir -p ${ISSUES_DIR} && printf '*\\n' > ${ISSUES_DIR}/.gitignore\`, save the diff a tool produced (\`git diff\`, \`git diff --no-index\` or \`diff -u\`, never retyped) as ${REVERT_PATCH_FILE}, check that \`git apply -R --check ${REVERT_PATCH_FILE}\` succeeds on the worktree as you leave it, and set "revertPatch" to exactly "${REVERT_PATCH_FILE}". GraphLoom reads the file back and RED applies its bytes, so a copy that differs from the diff you checked cannot reach RED.`,
  ];
}

function evaluateFix(ctx: Context, view: RunView, evidence: EvidenceRecord[], digest: string): Array<{ requirementId: string; result: ValidationResult }> {
  return evaluateStage(ctx, view, ctx.definition.stages.find((s) => s.id === FIX_STAGE)!.requirementIds, evidence, digest);
}

/** The requirements of Review other than code review: the `final` tier's, judged on `evidence`. */
function evaluateFinal(ctx: Context, view: RunView, evidence: EvidenceRecord[], digest: string): Array<{ requirementId: string; result: ValidationResult }> {
  const ids = ctx.definition.stages.find((s) => s.id === REVIEW_STAGE)!.requirementIds.filter((id) => id !== REQUIREMENT_REVIEW);
  return evaluateStage(ctx, view, ids, evidence, digest);
}

function evaluateStage(ctx: Context, view: RunView, requirementIds: string[], evidence: EvidenceRecord[], digest: string): Array<{ requirementId: string; result: ValidationResult }> {
  const { definition } = ctx;
  return requirementIds.map((requirementId) => {
    const binding = definition.defaultValidators.find((b) => b.requirementId === requirementId)!;
    const statement = definition.requirements.find((r) => r.id === requirementId)!.statement;
    // The other candidates' records are history, as the controller gives them: a reused final pass is read from there.
    const history = view.evidence.filter((e) => e.candidateDigest !== undefined && e.candidateDigest !== digest);
    const input = { requirementId, statement, evidence, history, candidateDigest: digest, config: view.config };
    return { requirementId, result: validatorById(binding.validatorId)!.evaluate(input) as ValidationResult };
  });
}

/** What the implementer needs to fix: each unmet requirement, with the failing command's output. */
function correctionFeedback(profile: Profile, evidence: EvidenceRecord[], digest: string, results: Array<{ requirementId: string; result: ValidationResult }>): string[] {
  const feedback = results.filter((r) => r.result.status !== "passed").map((r) => `${r.requirementId}: ${r.result.reason}`);
  const runs = [latestCheckoutRun(evidence, COMMAND.regression, "base", digest), latestCheckoutRun(evidence, COMMAND.regression, "candidate", digest)];
  const green = runs[1];
  if (green !== undefined) {
    for (const c of checkCommands(profile)) runs.push(sameCheckoutJob(evidence, green, c.id));
  }
  const hint = profile.implementation.cleanCheckHint !== undefined ? ` (${profile.implementation.cleanCheckHint})` : "";
  const reported = new Set<string>();
  for (const run of runs) {
    if (run === undefined) continue;
    if (run.checkout !== undefined && run.checkout.mutations.length > 0 && !reported.has(run.checkout.commit)) {
      reported.add(run.checkout.commit);
      feedback.push(`the checks in the ${run.checkout.from} checkout left ${run.checkout.mutations.join(", ")} changed${hint}; make the change so the checks leave it unchanged`);
    }
    if (run.command.id === COMMAND.regression && run.checkout?.from === "base") continue;
    if (!succeeded(run.command)) {
      feedback.push(`${describeCommand(run.command)} in the ${run.checkout?.from ?? "worktree"} checkout:\n${outputTail(run.command, undefined, profile.runner.reportOutput)}`);
    }
  }
  return feedback;
}

/** The wall clock every coding-agent job asks for, when the profile sets one. */
const agentClock = (profile: Profile): Pick<JobSpec, "timeoutMs"> =>
  profile.agent?.timeoutMs !== undefined ? { timeoutMs: profile.agent.timeoutMs } : {};

/** A plan continues the implementer's session when there is one (`session`), so a revision keeps what the planner read. */
function planJob(ctx: Context, assignment: string, session: SessionChoice): JobSpec {
  const from = session.continueFrom;
  return {
    jobId: IMPLEMENTER_JOB,
    stageId: FIX_STAGE,
    kind: "agent",
    purpose: "diagnostic",
    readOnly: true,
    instruction: "Plan the fix",
    resultSchema: "decision-record-v2",
    executor: CODING_AGENT,
    input: roleInput(ctx.profile, "implementer", assignment),
    ...agentClock(ctx.profile),
    ...(from !== undefined ? { continueFrom: from } : {}),
  };
}

/** A fresh read-only session that reviews the change in the run worktree. */
function codeReviewJob(profile: Profile, assignment: string): JobSpec {
  return {
    stageId: REVIEW_STAGE,
    kind: "agent",
    purpose: "review",
    readOnly: true,
    instruction: "Review the code",
    resultSchema: CODE_REVIEW_CONTRACT,
    executor: CODING_AGENT,
    input: roleInput(profile, "reviewer", assignment),
    ...agentClock(profile),
  };
}

/** A fresh read-only session, on another model family than the reviewer, that has never written the change. */
function verificationJob(profile: Profile, assignment: string, findingIds: readonly string[]): JobSpec {
  return {
    stageId: REVIEW_STAGE,
    kind: "agent",
    purpose: "diagnostic",
    readOnly: true,
    instruction: "Verify the code review findings",
    // The ledger reads from the evidence which findings this job judged.
    tag: verificationTag(findingIds),
    resultSchema: VERIFICATION_CONTRACT,
    executor: CODING_AGENT,
    input: roleInput(profile, "verifier", assignment),
    ...agentClock(profile),
  };
}

function implementJob(ctx: Context, view: RunView, issue: number, given: DecisionRecord, feedback: ReadonlyArray<string | FeedbackItem> | undefined): AgentJob {
  const { profile } = ctx;
  // The implementer's own record may have dropped the planner's acceptance list; the list is the planner's.
  const planned = plannerRecord(view.evidence)?.acceptance;
  const record: DecisionRecord = given.acceptance === undefined && planned !== undefined ? { ...given, acceptance: planned } : given;
  // The implementer's own session, or past the profile's bounds a fresh one with the hand-off.
  const session = implementerSessionChoice(view, sessionPolicy(profile));
  const from = session.continueFrom;
  const handoff = session.fresh !== undefined ? handoffFor(ctx, view, session.fresh) : undefined;
  const ledger = ledgerOf(view, profile);
  const table = ledger.issues;
  const rulings = heldRulings(ledger);
  // The fixer's last edits to the issues file the graph refused, so it does not repeat them.
  const rejected = rejectedSinceLastWork(view, table).map((r) => `${ISSUES_FILE}: the graph rejected your edit and restored the file: ${r.note}.`);
  const all: FeedbackItem[] = [...rejected, ...(feedback ?? [])].map((f) => (typeof f === "string" ? { text: f } : f));
  const context = contextDocuments(view.evidence, profile);
  const first = !agentRuns(view.evidence, FIX_STAGE, "work").some((r) => {
    const parsed = parseDecisionRecord(r.output);
    return "record" in parsed && parsed.record.status === "ready";
  });
  const fitted = fitParts({ feedback: all, record, governing: governing(view, profile, issue), ...(rulings.length > 0 ? { rulings } : {}), ...(handoff !== undefined ? { handoff } : {}) }, (parts) =>
    implementInstruction(profile, {
      issue,
      ...(parts.governing !== undefined ? { governing: parts.governing } : {}),
      ...(parts.handoff !== undefined ? { handoff: parts.handoff } : {}),
      plan: record,
      context,
      ...(parts.feedback.length > 0 ? { feedback: parts.feedback } : {}),
      ...(table.issues.length > 0 ? { issues: true } : {}),
      ...(parts.rulings !== undefined && (parts.rulings.length > 0 || parts.rulingsMore !== undefined) ? { rulings: parts.rulings } : {}),
      ...(parts.rulingsMore !== undefined ? { rulingsMore: parts.rulingsMore } : {}),
      ...(parts.record !== undefined ? { record: parts.record } : {}),
      files: parts.files,
      answers: operatorAnswers(view.evidence),
      ...(first ? { first } : {}),
    }),
  );
  const sections: AssignmentSections = [
    ["the feedback to act on (review findings, failing checks)", all.reduce((n, f) => n + feedbackText(f).length + 3, 0)],
    ["the decision record", JSON.stringify(record, null, 2).length],
    ["the design rulings", rulings.reduce((n, r) => n + r.text.length + 80, 0)],
    ...(handoff !== undefined ? [["the fresh session's hand-off", handoffLines(handoff).join("\n").length] as [string, number]] : []),
  ];
  const job: JobSpec = {
    jobId: IMPLEMENTER_JOB,
    stageId: FIX_STAGE,
    kind: "agent",
    purpose: "work",
    instruction: "Implement the fix",
    resultSchema: "decision-record-v2",
    writeScope: writeScopeFor(record, profile),
    executor: CODING_AGENT,
    input: roleInput(profile, "implementer", fitted.text),
    ...agentClock(profile),
    // Out of time after changing the worktree, the implementer's own session is continued before recovery.
    ...(profile.timeoutContinuations > 0 ? { timeoutContinuations: profile.timeoutContinuations } : {}),
    ...(from !== undefined ? { continueFrom: from } : {}),
  };
  return { job, spills: fitted.spills, sections, ...freshOf(session) };
}

/** Where a record sits in the run's evidence, or -1. */
const indexOf = (view: RunView, record: EvidenceRecord | undefined): number => (record === undefined ? -1 : view.evidence.findIndex((e) => e.ref === record.ref));
const indexOfRef = (view: RunView, ref: string): number => view.evidence.findIndex((e) => e.ref === ref);

function lastIndexWhere(evidence: EvidenceRecord[], keep: (e: EvidenceRecord) => boolean): number {
  for (let i = evidence.length - 1; i >= 0; i -= 1) if (keep(evidence[i]!)) return i;
  return -1;
}

/** The newest record of an issues command, with what it says the worktree's file holds. */
function latestIssuesCommand(view: RunView): { record: EvidenceRecord; index: number; kind: "write" | "read"; ok: boolean; content: string | undefined } | undefined {
  for (let i = view.evidence.length - 1; i >= 0; i -= 1) {
    const record = view.evidence[i]!;
    const write = issueCommand(record, ISSUES_COMMAND.write);
    if (write !== undefined) return { record, index: i, kind: "write", ok: write.ok, content: writtenJson(write.argv) };
    const read = issueCommand(record, ISSUES_COMMAND.read);
    if (read !== undefined) {
      const present = read.stdout.trim().split("\n").at(-1)?.trim() === "present";
      return { record, index: i, kind: "read", ok: read.ok, content: present && read.report?.truncated !== true ? read.report?.text : undefined };
    }
  }
  return undefined;
}

const lastWork = (view: RunView): number => indexOf(view, agentRuns(view.evidence, FIX_STAGE, "work").at(-1)?.record);

/**
 * The graph handed the file out and an implementer ran since the last time it
 * read the file back: the fixer may have marked issues fixed.
 */
function issuesReadDue(view: RunView): boolean {
  const written = lastIndexWhere(view.evidence, (e) => issueCommand(e, ISSUES_COMMAND.write)?.ok === true);
  if (written < 0) return false;
  // Only a read that succeeded consumed the fixer's edits; a failed or timed-out one did not.
  const read = lastIndexWhere(view.evidence, (e) => issueCommand(e, ISSUES_COMMAND.read)?.ok === true);
  const work = lastWork(view);
  return work > written && work > read;
}

/** Failed reads after the last implementer run before the graph stops retrying. */
const MAX_FAILED_ISSUE_READS = 2;

/**
 * The read the fixer's last run still needs, or nothing: a failed read is
 * retried, and after MAX_FAILED_ISSUE_READS the supervisor decides, since
 * writing the accepted table over the unread file would lose the fixer's edits.
 */
function issuesReadStep(view: RunView, stageId: string, state: FixPrivateState): GraphDecision | undefined {
  if (!issuesReadDue(view)) return undefined;
  const work = lastWork(view);
  const failed = view.evidence.filter((e, i) => i > work && issueCommand(e, ISSUES_COMMAND.read)?.ok === false);
  if (failed.length >= MAX_FAILED_ISSUE_READS) {
    return supervise(
      { reason: `the graph could not read ${ISSUES_FILE} back after the fixer's last run (${failed.length} failed reads); it will not overwrite the fixer's unread edits`, evidenceRefs: failed.map((e) => e.ref) },
      "escalate an issues file the graph cannot read back",
      JSON.stringify(state),
    );
  }
  return withPrivate(
    dispatch(issuesJob(stageId, "read"), failed.length > 0 ? "retry reading back the fixer's edits to the review issues file" : "read back the fixer's edits to the review issues file"),
    state,
  );
}

/**
 * The job that brings the worktree's issues file in line with the table, before
 * an agent works from it, or undefined when it already is: the newest issues
 * command in this generation, after the last implementer run, shows exactly
 * the table's JSON. A resume or a reentry starts a new generation, so the file
 * is always rewritten from evidence before the next agent job. `passes`, what
 * each review pass produced, is written for Fix and at delivery, not for a
 * reviewer: how much the earlier passes found is no reason to look less.
 */
function issuesRestore(view: RunView, ledger: FindingLedger, stageId: string, state: FixPrivateState, passes: readonly PassYield[] = []): GraphDecision | undefined {
  // Never write over fixer edits the graph has not read back.
  const unread = issuesReadStep(view, stageId, state);
  if (unread !== undefined) return unread;
  if (ledger.issues.issues.length === 0) return undefined;
  const { round, phase } = reviewPhase(ledger, view.candidateDigest ?? "");
  const json = issueFileJson(ledger.issues, { round, phase, passes });
  const last = latestIssuesCommand(view);
  const fresh = last !== undefined && last.index > lastWork(view) && (last.record.generation ?? 0) === view.generation;
  if (fresh && last.ok && last.content === json) return undefined;
  if (fresh && !last.ok && last.kind === "write" && last.content === json) {
    return supervise({ reason: `the graph could not write ${ISSUES_FILE}`, evidenceRefs: [last.record.ref] }, "escalate a failed write of the issues file", JSON.stringify(state));
  }
  const markdown = issueMarkdown(ledger.issues, { round, phase, passes, followUps: ledger.followUps.map(describeFollowUp) });
  const command = writeIssuesCommand(json, markdown);
  if (command === undefined) {
    return supervise({ reason: `${ISSUES_FILE} has grown larger than one command can write` }, "escalate an issues file too large to write", JSON.stringify(state));
  }
  const job = issuesJob(stageId, "write", command);
  const why =
    last === undefined
      ? "write the review issues file"
      : (last.record.generation ?? 0) !== view.generation
      ? "restore the review issues file from evidence after a resume or reentry"
      : "write the review issues file as the graph accepted it";
  return withPrivate(dispatch(job, `${why} (${ISSUES_FILE})`), state);
}

/** A read-only command job in the worktree that writes or reads the issues file; Git ignores the files it touches. */
function issuesJob(stageId: string, what: "write" | "read", command: EnvironmentCommand = readIssuesCommand()): JobSpec {
  return {
    stageId,
    kind: "command",
    purpose: "diagnostic",
    readOnly: true,
    instruction: what === "write" ? "Write the review issues file" : "Read back the review issues file",
    input: { commands: [command] },
  };
}

/** The rejections the latest read recorded, when no implementer has run since. */
function rejectedSinceLastWork(view: RunView, table: IssueTable): Rejection[] {
  const read = lastIndexWhere(view.evidence, (e) => issueCommand(e, ISSUES_COMMAND.read)?.ok === true);
  if (read < 0 || read < lastWork(view)) return [];
  const ref = view.evidence[read]!.ref;
  return table.rejections.filter((r) => r.evidence === ref);
}

/** The design rulings that hold for a finding of the ledger, as an implementer's assignment states them. */
function heldRulings(ledger: FindingLedger): Array<{ text: string; decision: string }> {
  return ledger.rulings.filter((r) => ledger.findings.some((f) => f.ruling === r.id)).map((r) => ({ text: describeRuling(r, issueIdOf(r.finding)), decision: r.decision }));
}

/** The profile's fresh-session policy; the section was checked on entry. */
function sessionPolicy(profile: Profile): FreshSessionPolicy | false {
  const checked = freshSessionPolicy(profile);
  return "policy" in checked ? checked.policy : false;
}

/** An agent job's note for the decision summary when the policy started its session fresh. */
const freshOf = (session: SessionChoice): Pick<AgentJob, "fresh"> => (session.fresh !== undefined ? { fresh: freshNote(session.fresh.why) } : {});

/** A plan revision, with the run's context; a fresh session gets the hand-off and the plan it revises too. */
function planRevision(
  ctx: Context,
  view: RunView,
  issue: number,
  session: SessionChoice,
  feedback: readonly FeedbackItem[],
  changed: boolean,
  given?: DecisionRecord,
): Fitted {
  const { profile } = ctx;
  const handoff = session.fresh !== undefined ? { ...handoffFor(ctx, view, session.fresh), readOnly: true } : undefined;
  const record = handoff !== undefined ? (given ?? plannerRecord(view.evidence)) : undefined;
  const rulings = heldRulings(ledgerOf(view, profile));
  return fitParts({ feedback, governing: governing(view, profile, issue), ...(rulings.length > 0 ? { rulings } : {}), ...(record !== undefined ? { record } : {}), ...(handoff !== undefined ? { handoff } : {}) }, (parts) =>
    planRevisionInstruction(profile, {
      issue,
      feedback: parts.feedback,
      changed,
      files: parts.files,
      answers: operatorAnswers(view.evidence),
      context: contextDocuments(view.evidence, profile),
      ...(parts.governing !== undefined ? { governing: parts.governing } : {}),
      ...(parts.rulings !== undefined ? { rulings: parts.rulings } : {}),
      ...(parts.rulingsMore !== undefined ? { rulingsMore: parts.rulingsMore } : {}),
      ...(parts.handoff !== undefined ? { handoff: parts.handoff } : {}),
      ...(parts.record !== undefined ? { record: parts.record } : {}),
    }),
  );
}

/**
 * What a fresh implementer session is handed from the run's durable state (handoff.ts): the candidate
 * change's files against the base, the predecessor's last report and how its last turn ended, the regression
 * tests pinned to the change and the review issues still open.
 */
function handoffFor(ctx: Context, view: RunView, fresh: { why: string; chain: SessionChain }): Handoff {
  const { profile } = ctx;
  // The candidate's files from its newest checkout; an earlier candidate's when the current one has not been checked yet.
  const current = latestCheckoutRun(view.evidence, COMMAND.regression, "candidate", view.candidateDigest);
  const checkout = current ?? commandRuns(view.evidence, COMMAND.regression).filter((r) => r.checkout?.from === "candidate" && r.checkout.reverted !== true && r.checkout.phase === "run").at(-1);
  const ledger = ledgerOf(view, profile);
  const pinned = ledger.findings
    .filter((f) => f.reproduction !== undefined && (f.state === "confirmed" || f.state === "fixed"))
    .map((f) => `${issueIdOf(f.id)}'s regression test ${describeTest(f.reproduction!.test)}`);
  const open = ledger.issues.issues
    .filter((i) => i.status === "open" || i.status === "reopened" || i.status === "design-conflict")
    .map((i) => `${i.id} [${i.status}] ${i.location.path}:${i.location.startLine} (${i.severity}): ${clip(i.title, 200)}`);
  const last = lastTurn(view, fresh.chain.head);
  return {
    why: fresh.why,
    ...(checkout?.checkout?.base !== undefined ? { base: checkout.checkout.base } : {}),
    changed: checkout?.checkout?.paths ?? [],
    changedCurrent: current !== undefined,
    ...(last.report !== undefined ? { previous: last.report } : {}),
    ...(last.ended !== undefined ? { ended: last.ended } : {}),
    pinned,
    issuesFile: ledger.issues.issues.length > 0,
    issues: open,
  };
}

/** The predecessor's last turn, from the evidence its operation left: what it reported, and, when it gave no result, why. */
function lastTurn(view: RunView, head: SessionChain["head"]): { report?: string; ended?: string } {
  const records = view.evidence.filter((e) => producer(e)?.operationId === head.operationId);
  const kinds: Array<[string, string]> = [["diagnostic", "plan"], ["work", "implement pass"], ["verify", "reproduction"]];
  const run = kinds.flatMap(([purpose, name]) => agentRuns(records, FIX_STAGE, purpose).map((r) => ({ r, name }))).at(-1);
  const parsed = run !== undefined ? parseDecisionRecord(run.r.output) : undefined;
  const report =
    run === undefined
      ? undefined
      : parsed !== undefined && "record" in parsed
      ? `(${run.name}, status ${parsed.record.status}) ${parsed.record.summary}`
      : run.r.status === "completed"
      ? `(${run.name}) it returned its result; the feedback below says what follows from it`
      : undefined;
  const failure = records.map(executorFailureOf).find((f) => f !== undefined);
  const ended = head.status !== "ok" || (run !== undefined && run.r.status !== "completed") ? (failure?.summary ?? `the session's turn ended ${head.status}`) : undefined;
  return { ...(report !== undefined ? { report } : {}), ...(ended !== undefined ? { ended } : {}) };
}

function triageJob(executor: NonNullable<JobSpec["executor"]>, instruction: string, input: Record<string, unknown>): JobSpec {
  return { stageId: TRIAGE_STAGE, kind: "command", purpose: "diagnostic", readOnly: true, instruction, executor, input };
}

function githubJob(executor: NonNullable<JobSpec["executor"]>, instruction: string, input: Record<string, unknown>): JobSpec {
  return { stageId: FIX_STAGE, kind: "command", purpose: "diagnostic", readOnly: true, instruction, executor, input };
}

function checkJob(instruction: string, checkout: NonNullable<JobSpec["checkout"]>, commands: ReturnType<typeof candidateCommands>, continueOnFailure: boolean): JobSpec {
  return {
    stageId: FIX_STAGE,
    kind: "command",
    purpose: "check",
    readOnly: true,
    instruction,
    checkout,
    input: { commands, ...(continueOnFailure ? { continueOnFailure: true } : {}) },
  };
}

function readPrivate(view: RunView): FixPrivateState {
  const blank: FixPrivateState = { attempt: view.current.attempt, attemptGeneration: view.generation, corrections: 0 };
  if (!view.privateState) return blank;
  try {
    const saved = JSON.parse(view.privateState) as Partial<FixPrivateState>;
    // Same attempt as last observed: a resume may have bumped view.generation
    // since, but Fix was not reentered, so attemptGeneration (and corrections
    // count) carry forward unchanged rather than re-pinning to the new one.
    return saved.attempt === view.current.attempt && saved.attemptGeneration !== undefined
      ? {
          attempt: view.current.attempt,
          attemptGeneration: saved.attemptGeneration,
          corrections: saved.corrections ?? 0,
          ...(typeof saved.coverageRestated === "string" ? { coverageRestated: saved.coverageRestated } : {}),
        }
      : blank;
  } catch {
    return blank;
  }
}

/** An agent job with the files its fitted assignment names, and the sizes of the parts it was built from (for a stop). */
interface AgentJob {
  job: JobSpec;
  spills: FileSpill[];
  sections?: AssignmentSections;
  /** Set when the fresh-session policy started the job's session fresh: why, for the decision summary (fresh-session.ts). */
  fresh?: string;
}

/** The parts an assignment is built from, each with its size in characters, as a stop names them. */
type AssignmentSections = Array<[string, number]>;

/**
 * Only agent work spends an invocation; checks and validation stay open after the last one. Every agent job's assignment
 * is fitted to the executor's bound first (fit-assignment.ts): one still over it is fitted whole, and the files a fitted
 * assignment names are written before the job.
 *
 * `state` is the private state the job commits: what the caller changed for this dispatch (a correction counted, the
 * once-per-candidate coverage mark) is bookkeeping of the job itself. A step before it (writing the assignment's files,
 * or escalating a failed write) dispatches no job, so it keeps the state as this call found it: the next call reaches
 * the same branch from that state and changes it once, with the job. Committing it with the write counted one
 * correction twice whenever its assignment did not fit inline (0.41.2).
 */
function dispatchAgent(view: RunView, given: JobSpec | AgentJob, summary: string, state: FixPrivateState): GraphDecision {
  if (view.budgets.agentInvocations <= 0) {
    return stop({ reason: "budgets exhausted", blocker: "no agent invocations left", retryable: false }, `cannot ${summary}`);
  }
  const agentJob: AgentJob = "job" in given ? given : { job: given, spills: [] };
  // The fresh-session policy's choice is recorded in the decision, which `hub inspect` shows.
  if (agentJob.fresh !== undefined) summary = `${summary}; ${agentJob.fresh}`;
  const input = agentJob.job.input as { assignment?: unknown } | undefined;
  const original = typeof input?.assignment === "string" ? input.assignment : undefined;
  const whole = original !== undefined ? fitWhole(original) : { text: "", spills: [] };
  const job: JobSpec = original !== undefined && whole.text !== original ? { ...agentJob.job, input: { ...(agentJob.job.input as Record<string, unknown>), assignment: whole.text } } : agentJob.job;
  const spills = [...agentJob.spills, ...whole.spills];
  // The executor declares what its input may be (an input shape: the coding agent's assignment is at
  // most 64,000 characters); the run hands those declarations to the graph. A job that cannot fit stops
  // here, naming the field, the limit and the parts it was built from, instead of being refused at admission.
  const executorId = job.executor?.id ?? CODING_AGENT.id;
  const shape = view.executors?.find((e) => e.id === executorId)?.inputShape;
  const problem = shape !== undefined ? jsonSchemaProblem(shape.schema, job.input) : undefined;
  if (problem !== undefined) {
    return stop(
      { reason: "incompatible task", blocker: unfitBlocker(summary, executorId, problem, original, agentJob.sections ?? []), retryable: false },
      `stop: the input to ${summary} does not fit ${executorId}'s declared input shape`,
    );
  }
  // And the bound on any executor input, as serialized JSON, where quotes, backslashes and newlines cost extra bytes.
  const sent = Buffer.byteLength(JSON.stringify(job.input ?? null), "utf8");
  if (sent > MAX_EXECUTOR_INPUT_BYTES) {
    return stop(
      { reason: "incompatible task", blocker: `the input to ${summary} is ${sent} bytes once serialized, more than the ${MAX_EXECUTOR_INPUT_BYTES} an executor input carries`, retryable: false },
      `stop: the input to ${summary} does not fit an executor input`,
    );
  }
  const written = spillsWrite(view, job.stageId, spills, summary, readPrivate(view));
  if (written !== undefined) return written;
  return withPrivate(dispatch(job, summary), state);
}

/**
 * Why an agent job's input does not fit what its executor declares, with what the operator can do. The graph fits every
 * assignment to the coding agent's bound, so this is an executor that declares a smaller one, or a field other than
 * the assignment; the parts the assignment was built from are named with their sizes, largest first.
 */
function unfitBlocker(summary: string, executorId: string, problem: string, assignment: string | undefined, sections: AssignmentSections): string {
  const parts = sections.filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
  const size = assignment !== undefined ? ` The assignment as built is ${assignment.length} characters${parts.length > 0 ? `: ${parts.map(([name, n]) => `${name} ${n}`).join(", ")}, and the instructions the rest` : ""}; past ${ASSIGNMENT_BUDGET_CHARS} the graph moves its bulk to files the agent reads.` : "";
  return `the input to ${summary} does not fit what ${executorId} declares: ${problem}.${size} A resume of this run builds the same input: install an issue-fix version or an executor whose bounds agree (then \`graphloom resume <run> --update-plugin\` or \`--update-executors\`), or start a new run.`;
}

/**
 * The exact change as a file for a read-only reader (change-diff.ts): the worktree's change, or the `delivered` commit.
 * Written once for each since the last implementer run in this generation, like the files of an assignment. Without it no
 * reader runs: a judgement that never saw the change is inconclusive, and the supervisor gets why.
 */
function changeDiff(view: RunView, stageId: string, state: FixPrivateState, delivered?: { base: string; commit: string }): { diff: ChangeDiff } | { decision: GraphDecision } {
  const what = delivered !== undefined ? `the delivered commit ${delivered.commit.slice(0, 12)}` : "the change under review";
  const command = changeDiffCommand({ id: delivered?.commit ?? view.candidateDigest ?? "candidate", base: delivered?.base ?? "HEAD", ...(delivered !== undefined ? { commit: delivered.commit } : {}) });
  const run = commandRuns(view.evidence, CHANGE_DIFF).filter((r) => ranArgv(r, command.argv) && indexOf(view, r.record) > lastWork(view) && (r.record.generation ?? 0) === view.generation).at(-1);
  if (run === undefined) {
    const job: JobSpec = { stageId, kind: "command", purpose: "diagnostic", readOnly: true, instruction: "Write the exact change for the read-only readers", input: { commands: [command] } };
    return { decision: withPrivate(dispatch(job, `write the diff of ${what} for the read-only reader, which has no shell`), state) };
  }
  const written = writtenDiff(run);
  if ("diff" in written) return written;
  return { decision: supervise({ reason: `inconclusive: the diff of ${what} could not be produced, so nothing was judged on it: ${written.problem}`, evidenceRefs: [run.record.ref] }, "hand a missing diff to the supervisor", JSON.stringify(state)) };
}

/** The id of the command that writes a spill file. */
const spillCommandId = (spill: FileSpill): string => `input-${spill.name.replace(/[^A-Za-z0-9._-]/g, "-")}`.slice(0, 64);

/** The script that joins a spill's parts into its file, in order, and makes it read-only. */
const JOIN_PARTS = 'set -eu; dest="$1"; shift; mkdir -p "$(dirname "$dest")"; rm -f "$dest"; cat "$@" > "$dest"; chmod a-w "$dest"; echo written';

/**
 * The commands that write a spill: one when the text fits one command; else each part to its own file under
 * `.graphloom/review/.parts/`, then one that joins them, so the file is always whole, however long.
 */
function spillCommands(spill: FileSpill): EnvironmentCommand[] {
  const id = spillCommandId(spill);
  const dest = reviewFile(undefined, spill.name);
  const whole = writeTextFileCommand(id, dest, spill.text);
  if (whole !== undefined) return [whole];
  const parts: EnvironmentCommand[] = [];
  let at = 0;
  while (at < spill.text.length) {
    const n = parts.length + 1;
    const partId = `${id.slice(0, 58)}-p${n}`;
    const partPath = `${REVIEW_DIR}/.parts/${spill.name}.${n}`;
    // The longest piece that fits one command; never splitting a surrogate pair.
    let lo = 1;
    let hi = spill.text.length - at;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (writeTextFileCommand(partId, partPath, spill.text.slice(at, at + mid)) !== undefined) lo = mid;
      else hi = mid - 1;
    }
    const code = spill.text.charCodeAt(at + lo - 1);
    if (at + lo < spill.text.length && code >= 0xd800 && code <= 0xdbff) lo -= 1;
    parts.push(writeTextFileCommand(partId, partPath, spill.text.slice(at, at + lo))!);
    at += lo;
  }
  return [...parts, { id, argv: ["sh", "-c", JOIN_PARTS, id, dest, ...parts.map((p) => p.argv[4]!)] }];
}

/**
 * The write of the files a fitted assignment names, before the agent job (like the context documents, `contextRestore`):
 * each is written once since the last implementer run in this generation, as many commands per job as one job holds;
 * a write that failed goes to the supervisor. A file written in parts is joined after its parts, and again whenever
 * one of them was written again. Undefined when every file is written.
 */
function spillsWrite(view: RunView, stageId: string, spills: readonly FileSpill[], summary: string, state: FixPrivateState): GraphDecision | undefined {
  if (spills.length === 0) return undefined;
  const work = lastWork(view);
  const stale: EnvironmentCommand[] = [];
  const seen = new Set<string>();
  for (const spill of spills) {
    if (seen.has(spill.name)) continue;
    seen.add(spill.name);
    let newest = -1;
    for (const command of spillCommands(spill)) {
      const at = lastIndexWhere(view.evidence, (e) => issueCommand(e, command.id) !== undefined);
      const last = at < 0 ? undefined : { record: view.evidence[at]!, run: issueCommand(view.evidence[at]!, command.id)! };
      const fresh = last !== undefined && at > work && at > newest && (last.record.generation ?? 0) === view.generation;
      const same = last !== undefined && JSON.stringify(last.run.argv) === JSON.stringify(command.argv);
      if (fresh && last.run.ok && same) {
        newest = Math.max(newest, at);
        continue;
      }
      if (fresh && !last.run.ok && same) {
        return supervise({ reason: `the graph could not write ${reviewFile(undefined, spill.name)}, a file the assignment to ${summary} points to`, evidenceRefs: [last.record.ref] }, "escalate a failed write of an assignment's file", JSON.stringify(state));
      }
      stale.push(command);
      // A part written again: the join after it runs again too.
      newest = Number.MAX_SAFE_INTEGER;
    }
  }
  if (stale.length === 0) return undefined;
  // As many as one command job holds (its command count and input bytes); the rest follow on the next call.
  const batch = fitJob(stale);
  const job: JobSpec = { stageId, kind: "command", purpose: "diagnostic", readOnly: true, instruction: "Write the files an agent's assignment points to", input: { commands: batch } };
  return withPrivate(dispatch(job, `write ${batch.length} file(s) under ${REVIEW_DIR}/ that the assignment to ${summary} points to: it does not fit inline whole`), state);
}

function withPrivate(decision: GraphDecision, state: FixPrivateState): GraphDecision {
  return { ...decision, privateState: JSON.stringify(state) };
}
