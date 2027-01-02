// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { triageOverride, triageQueries } from "../src/triage.js";
import { assignedAspect, changeReport, groundworkAnswer, PLUGIN_ROOT, withAspect } from "./review-stub.js";
import { givenLeads, leadsState } from "../src/review-aspects.js";
import { existsSync as existsSyncNode, readFileSync as readFileSyncNode, writeFileSync as writeFileSyncNode } from "node:fs";

/** The review groundwork's command ids (src/review-aspects.ts and the kit's groundwork and measurements). */
const GROUNDWORK = /^(change-files|change-text-|review-rules-|base-defs-|search-|cand-|static-|base-file-)/;
import { checkAcceptance } from "../src/acceptance-evidence.js";
import { fileIndex } from "../src/review-common.js";
import { observedChecks } from "../src/validators.js";
import { patchPaths } from "../src/evidence.js";
import { ASSIGNMENT_BUDGET_CHARS, MAX_ASSIGNMENT_CHARS } from "../src/kit/fit.js";
import { definitionDigest, inputsCommand } from "../src/final-reuse.js";
import type { AgentSessionView, BaseRefreshRecord, EvidenceRecord, GraphDecision, JobSpec, Receipt, RunView, ValidationInput, Validator } from "@graphloom/sdk";
import { integratedBase, MAX_RESOLUTIONS } from "../src/integrate.js";
import {
  acceptanceItems,
  CODE_REVIEW_SCHEMA,
  DECISION_RECORD_SCHEMA,
  parseDecisionRecord,
  WHOLE_CHANGE_CHECK,
  COMMAND,
  candidateCommands,
  commandsFor,
  commandSummary,
  FAILURE_PATHS_NOTE,
  implementInstruction,
  commitMessage,
  deliverableFollowUp,
  withoutBookkeeping,
  listAnd,
  pullRequestDescription,
  parseProfile,
  shippedProfile,
  MAX_SNAPSHOT_CHARS,
  MAX_CONTEXT_BYTES,
  BENCH_GUIDANCE,
  readContext,
  contextDocuments,
  writtenText,
  QUALIFICATION_CASES,
  VERIFICATION_SCHEMA,
  advanceFix,
  blockingComments,
  codeReviewInstruction,
  createGraph,
  describeFinding,
  findingById,
  findingLedger,
  needsReproduction,
  nextAspect,
  ginkgoSpecs,
  MAX_DISCOVERY_ROUNDS,
  MAX_SWEEP_PASSES,
  reviewPhase,
  reviewRound,
  verifyOnly,
  observablePath,
  parseCodeReview,
  parseVerification,
  pathsToObserve,
  quoteMatches,
  qualifyValidators,
  roundSummary,
  contextPart,
  reviewBackground,
  regressionArgv,
  regressionOutcome,
  requestedIssue,
  testOutcome,
  toVerify,
  validatorById,
  implementerRecord,
  latestImplementerRecord,
  verificationInstruction,
  INLINE_ISSUE_CHARS,
  writtenJson,
  type DecisionRecord,
  type GinkgoSpec,
} from "../src/index.js";

// The supervisor-evidence harness is the repository's testkit; a bundle copied alone (a repair qualification's tree) has none beside it.
const supervisorEvidence = existsSyncNode(path.join(PLUGIN_ROOT, "..", "review-kit")) ? await import("@graphloom/testkit/supervisor-evidence") : undefined;

const execFileAsync = promisify(execFile);
const SHIPPED = shippedProfile("banyandb") as { pullRequest: { releaseNote?: { heading: string } } & Record<string, unknown> } & Record<string, unknown>;
const { releaseNote: RELEASE_NOTE, ...PULL_REQUEST } = SHIPPED.pullRequest;
/**
 * The banyandb profile, as a task's config carries it: every test in this file runs issue-fix under it, for a repository
 * that keeps a changelog the change must add to and whose pull requests carry no release note (the shipped profile has it
 * the other way round; "the release note section" below runs that).
 */
const BANYANDB: Record<string, unknown> = { ...SHIPPED, changelog: { path: "CHANGES.md", rule: "first-release-section-entry" }, pullRequest: PULL_REQUEST };
const PROFILE = parseProfile(BANYANDB);
const ENVIRONMENT = PROFILE.environment;
const CHANGES_PATH = "CHANGES.md";
const TEST = "TestSchedulerWarnsWhileRunning";
const ISSUE = 14111;

const PLAN: DecisionRecord = {
  status: "ready",
  summary: "Warn at the timeout while the action is still running, then log its real outcome.",
  title: "Stop reporting long scheduled actions as timed out",
  test: { package: "./pkg/timestamp", name: TEST, expectedValueSource: "the issue: a running action should not be reported as an error" },
  productionCaller: "pkg/timestamp.Scheduler.trigger",
  decisions: [
    { point: "What to do at five minutes", tier: "behaviour", options: ["cancel the action", "configurable timeout", "warn and wait"], chosen: "warn and wait", basis: "the issue says it should not be reported as an error" },
    { point: "Whether TotalTasksTimeout keeps counting these actions", tier: "product", options: ["keep", "stop"], basis: "changes what the metric means for alerting" },
  ],
  openQuestions: ["Should TotalTasksTimeout keep counting actions that are still running?"],
};

const REAL_GO = spawnSync("sh", ["-c", "command -v go"]).stdout.toString().trim();

const events = (...lines: object[]) => lines.map((l) => JSON.stringify(l)).join("\n");
const FAILED = events({ Action: "run", Test: TEST }, { Action: "fail", Test: TEST });
const PASSED = events({ Action: "run", Test: TEST }, { Action: "pass", Test: TEST });

interface CommandResult {
  exitCode?: number;
  report?: string;
  stdout?: string;
  stderr?: string;
  timedOut?: boolean;
  aborted?: boolean;
  spawnError?: string;
}

/** The profile, with the review's reentry cap set; scenarios that do not opt in get 0, so the graph hands every failure over. */
/** The view's `operatorAnswers` as the controller builds them from the recorded answers. */
function operatorAnswersOf(evidence: EvidenceRecord[]): NonNullable<RunView["operatorAnswers"]> {
  return evidence.flatMap((e) => {
    const p = e.payload as { type?: string; decision?: string; questionId: string; question: string; text: string; operator: string; at: string };
    return p?.type === "operator-answer" && p.decision === "answer" ? [{ questionId: p.questionId, question: p.question, answer: p.text, operator: p.operator, at: p.at }] : [];
  });
}

function withReentries(profile: unknown, graphReenters: Scenario["graphReenters"]): unknown {
  const p = structuredClone(profile) as { review: Record<string, unknown> };
  p.review.maxReentries = graphReenters === undefined ? 0 : (graphReenters.maxReentries ?? 4);
  return p;
}

interface Scenario {
  /** Minutes of agent wall time each implementer session's turn runs, recorded as its startedAt and settledAt; absent: no times, as an older controller records. */
  agentMinutes?: number;
  /** Implement passes (0-based) whose job runs out of time: no result, a failed session and the controller's failure record. */
  timedOutWork?: number[];
  /** The planner's result for each plan job, in order; the last repeats. */
  plans?: DecisionRecord[];
  /** The implementer's result for each implement job, in order. */
  implement?: Array<DecisionRecord | undefined>;
  /** Implement passes (1-based) that change nothing: the candidate digest stays as it was. */
  unchangedWork?: number[];
  /** Command outcomes in the candidate checkout for each candidate job, by command id. */
  candidate?: Array<Partial<Record<string, CommandResult>>>;
  candidateMutations?: string[][];
  red?: CommandResult;
  /** The base RED outcome for each RED run, in order; the last repeats. Overrides `red`. */
  reds?: CommandResult[];
  /** Resume (a new generation) right after this candidate-checks run (1-based), as an operator does once the environment is fixed. */
  resumeAfterCandidate?: number;
  /** Outcomes for each full-tier job in order (the last repeats), instead of the round's `candidate` entry. */
  fullChecks?: Array<Partial<Record<string, CommandResult>>>;
  /** The profile config the run uses, instead of the banyandb profile. */
  profile?: unknown;
  /** Outcomes for each final-tier job in order, by command id (the last repeats); a command not listed succeeds. */
  finals?: Array<Partial<Record<string, CommandResult>>>;
  /** Resume right after this final-tier job (1-based). */
  resumeAfterFinal?: number;
  /** Resume after this many full-tier check jobs. */
  resumeAfterFullChecks?: number;
  /** Resume right after this base RED run (1-based). */
  resumeAfterRed?: number;
  /** The regression outcome for a reverted-candidate RED retry, when the base checkout cannot build the test alone. */
  redReverted?: CommandResult;
  /** The reverted RED outcome for each such run, in order; the last repeats. Overrides `redReverted`. */
  revertedReds?: CommandResult[];
  /** Resume right after this reverted RED run (1-based). */
  resumeAfterReverted?: number;
  /** Whether a revert patch applies to the candidate; false reports the controller's failed-apply evidence. */
  revertApplies?: (patch: string) => boolean;
  /** The paths the controller lists for an applied revert patch; default the scheduler source. */
  revertedPaths?: (patch: string) => string[];
  /** The code reviewer's result for each correctness review (or a verify-only round's, of every aspect), in order; the last repeats. */
  codeReviews?: Array<{ output: unknown; status?: string }>;
  /** The maintainability and security reviewers' results, in order (a function answers from the assignment); the last repeats; by default a clean pass. */
  aspectReviews?: Partial<Record<"maintainability" | "security", Array<{ output: unknown; status?: string } | ((assignment: string) => { output: unknown })>>>;
  /**
   * A real Git worktree the review's groundwork commands run in (the change listing, the base reads, the static tools), whose
   * files the observations read; `worktree[i]` is what implement pass `i` writes there (null removes a file).
   */
  repo?: string;
  worktree?: Array<Record<string, string | null>>;
  /** What the change listing reports (src/review-aspects.ts); by default the three changed files, with hunks. */
  changeListing?: string;
  /** The verifier's result for each verification, in order; the last repeats. By default it confirms every finding it is given. */
  verifications?: Array<{ output: unknown; status?: string }>;
  /** Bytes an observation records for each path; CHANGES.md defaults to `changes`, anything else to empty. */
  files?: Record<string, string | null>;
  /** What the environment check printed for ocr; null records no passing check. */
  ocrPath?: string | null;
  changes?: string;
  /** Bump the generation once Fix is accepted, as an operator's resume does. */
  resumeAfterFix?: boolean;
  /**
   * Once Fix is accepted, a supervisor-dispatched work job settles with no
   * decision-record contract: completed, output null, no resultSchema (the
   * shape of op-571 in run 4e89a0e1-a16, issue #191).
   */
  supervisorWorkAfterFix?: boolean;
  /**
   * After the implementer's record and before Fix's first check job, a supervisor's free-form work job changes the
   * candidate (a new digest, no decision-record contract): the live run hub-f1a4ff6e, where the supervisor rewrote
   * test files while the only contract-bound records belonged to the earlier candidate.
   */
  supervisorRepairBeforeChecks?: boolean;
  /**
   * Once this many implement passes settled, before the graph's next decision, a supervisor's work jobs settle in a
   * row, each giving one of `outputs` (the live run hub-a48bc99c: op-111, op-137 and op-150 after the implementer's
   * op-85). The controller keys their sessions `work:graphloom.coding-agent/run` (`unlisted`: it lists none, as a
   * view from before sessions were kept); `contract` holds them to decision-record-v2, as those were; the last one
   * changes the candidate unless `keepCandidate`.
   */
  /** Collects what the readers were handed (the views the graph decided on, the inputs its validators ran on), for the supervisor-evidence harness. */
  capture?: { views: RunView[]; validations: Array<{ validatorId: string; input: ValidationInput }> };
  /** Stamp every job's evidence with its origin (the controller's `EvidenceRecord.origin`), as a state recorded since 0.41.3 has it. */
  origins?: boolean;
  supervisorRecords?: Array<{ afterWork: number; outputs: unknown[]; contract?: boolean; unlisted?: boolean; keepCandidate?: boolean }>;
  issueBody?: string;
  /** Fields the get-issue item carries beside the body (the executor's `bodyTruncated`, `bodyLength`). */
  issueItem?: Record<string, unknown>;
  /** Triage's fake GitHub: the issue's state, its timeline's events and the repository's pull requests (the executors' item shapes). */
  issueState?: string;
  timeline?: Array<Record<string, unknown>>;
  timelineComplete?: boolean;
  /** The pull requests GitHub records as closing the issue (`list-issue-closing-pulls` items). */
  closing?: Array<Record<string, unknown>>;
  pulls?: Array<Record<string, unknown>>;
  pullsComplete?: boolean;
  /** The first this many reads by each executor id fail, as a rate limit or a network error does. */
  failTriageReads?: Record<string, number>;
  /** What a fake GitHub serves for a context document, by "owner/name:path"; a file not listed (or null) is not found. */
  contextFiles?: Record<string, string | null>;
  comments?: Array<{ author: string; createdAt: string; body: string } & Record<string, unknown>>;
  /** Whether the comment listing reached its last page. */
  commentsComplete?: boolean;
  /** Supervise decisions the supervisor answers by re-entering Fix. */
  reenter?: number;
  /**
   * Let the graph reenter Fix itself on a converging review failure (the real
   * routing). Off by default so scenarios written for supervisor reentry keep
   * handing the failure over; `maxReentries` sets the profile's cap.
   */
  graphReenters?: { maxReentries?: number };
  /** The corrections budget the run starts with; default 8. */
  corrections?: number;
  /** What each implement pass (by index) does to the worktree's .graphloom/issues.json. */
  fixerEdits?: Array<((file: string | undefined) => string | undefined) | undefined>;
  /** The first this many issues-read commands fail (exit 1), as a crashed or timed-out read does. */
  failReads?: number;
  /** Every context file write fails (exit 1). */
  failContextWrites?: boolean;
  /** The first this many deliver commands fail (exit 1), as an unusable deliver command does. */
  failDeliveries?: number;
  /** After the run stops on a failed delivery, resume once (a new generation), as an operator does after fixing it. */
  resumeAfterFailedDelivery?: boolean;
  /** The diff written for the read-only readers fails: the worktree's, or the delivered commit's. */
  failDiffs?: "worktree" | "commit";
  /** The independent acceptance reader's result for each read, in order (the last repeats); default every item met. */
  acceptances?: Array<{ output: unknown; status?: string }>;
  /** What each delivery check (by index, the last repeats) answers: a failing one prints its problems on stderr; default it passes. */
  deliveryChecks?: Array<{ exitCode?: number; stderr?: string }>;
  /** The deliver command's report (the pull request body), by delivery, or what it makes of the body its argv carries; default that body. */
  deliveryReports?: Array<string | undefined | ((body: string) => string)>;
  /** The deliver command's report keeps only the end of the body, as the executor's bound does for a long one. */
  truncatedReports?: boolean;
  /** The grants the runner reports for the publishing writes (default both granted): `push` for publish-branch, `write` for create-pull. */
  grants?: { push?: boolean; write?: boolean };
  /** What each publish-branch job (by index, the last repeats) reports; default `created`. A failed one is a failed job with the executor's report. */
  publishes?: Array<{ outcome?: string; status?: "ok" | "failed"; summary?: string }>;
  /** What each create-pull job (by index, the last repeats) reports; default `created` as pull request #4242. */
  opens?: Array<{ outcome?: string; status?: "ok" | "failed" | "conflict"; summary?: string; number?: number; noPull?: boolean }>;
  /** After the first create-pull settles, the supervisor sends Fix back (a later delivery of the same branch). */
  reenterAfterOpen?: boolean;
  /** The run's id; default "run". */
  runId?: string;
  /** What a final command's input digest names on a candidate (hashed into the printed digest); default the candidate digest itself. */
  inputDigests?: (candidate: string, id: string) => string;
  /** The input digest job fails on these candidates. */
  inputsFail?: string[];
  /** After this final job (1-based) passed, the supervisor sends Fix back instead of letting Review validate (a later round). */
  reenterAfterFinal?: number;
  /** The decisions the simulation takes at most; default 100. */
  steps?: number;
  /** The assignment bound the coding agent declares; default its own 64,000. */
  assignmentLimit?: number;
  /** After this write (1-based) of the files an agent's assignment points to settled, the operator resumes (a new generation). */
  resumeAfterSpill?: number;
  /**
   * The controller dies after committing this write (1-based) of an assignment's files, before its job ran; its restart
   * is a resume (a new generation), the job is gone (it left no evidence), and the graph is asked again from the
   * committed private state.
   */
  crashAfterSpill?: number;
  /**
   * What each refresh of the run's base finds, in order (the last repeats); by default the base has not moved. A move
   * makes a new candidate; its conflicts are written into `files` with conflict markers.
   */
  refreshes?: Array<{ moved?: boolean; conflicts?: string[]; error?: string; incoming?: number; files?: Record<string, string>; diffs?: Record<string, { ours: string; theirs: string }> }>;
  /** What each implement pass (by index) writes into `files`, the bytes the graph observes. */
  fixerFiles?: Array<Record<string, string> | undefined>;
  /** What each implement pass (by index) leaves in the worktree's .graphloom/revert.patch: text, null to remove it, undefined to leave it. */
  revertPatchFiles?: Array<string | null | undefined>;
  /** The operator answers this many graph questions; the supervisor then reenters Fix with the answer. */
  answerQuestions?: number;
  /** The operator's answer text for each answered question, in order (the last repeats), recorded as the controller's `operator-answer` evidence. */
  answers?: string[];
  /** After an answer the supervisor's episode returns to the graph without reentering Fix (a resume alone: a new generation, no new attempt). */
  answerReturns?: boolean;
  /** After each answer the supervisor's episode completes a free-form work job (no decision-record contract) before it returns. */
  supervisorWorkAfterAnswer?: boolean;
  /** Each integration resolver's result and the files it writes (into `files`), in order; the last repeats. */
  resolutions?: Array<{ output: unknown; status?: string; files?: Record<string, string> }>;
}

const OCR = "/opt/open code review/bin/ocr";
/** The instruction of the command job that writes the files a fitted agent assignment points to. */
const SPILL_WRITE = "Write the files an agent's assignment points to";
const reviewed = (comments: Array<Record<string, unknown>> = [], summary: object = { total_files: 3, reviewed_files: 3, skipped: [] }): { output: unknown; status?: string } => ({
  output: { comments, summary },
});
const HANG = { path: "pkg/timestamp/scheduler.go", start_line: 88, end_line: 95, category: "bug", severity: "high", content: "Close now waits forever for an action that ignores cancellation." };
const SUMMARY = { total_files: 3, reviewed_files: 3, skipped: [] };
/** A pass that gives each named finding `status` and raises `comments`. */
const priorPass = (statuses: Record<string, string>, comments: Array<Record<string, unknown>> = []): { output: unknown } => ({
  output: { comments, prior: Object.entries(statuses).map(([finding, status]) => ({ finding, status, reason: `${finding} is ${status}` })), summary: SUMMARY },
});
/** A pass that gives `finding` `status` with the reviewer's own `reason`. */
const notedPass = (finding: string, status: string, reason: string): { output: unknown } => ({ output: { comments: [], prior: [{ finding, status, reason }], summary: SUMMARY } });
const FIRST_NOTE = "Close still waits on s.wait(ctx) with no deadline (pkg/timestamp/scheduler.go:88-95).";
const LATEST_NOTE = "Partially fixed: Close now bounds its wait, but trigger still blocks on the action (pkg/timestamp/scheduler.go:101-104).";
const verdicts = (...list: Array<{ finding: string; verdict: string; reason?: string; quotes?: Array<{ path: string; line: number; text: string }> }>) => ({
  output: { verdicts: list.map((v) => ({ reason: `${v.verdict} by the verifier`, quotes: [], ...v })) },
});
const SCHEDULER = ["package timestamp", "", "func (s *Scheduler) Close() {", "\ts.cancel()", "\tctx, done := context.WithTimeout(context.Background(), s.closeTimeout)", "\tdefer done()", "\ts.wait(ctx)", "}"].join("\n");
const BOUNDED = { path: "pkg/timestamp/scheduler.go", line: 5, text: "ctx, done := context.WithTimeout(context.Background(), s.closeTimeout)" };

const CHANGES = "# Changes by Version\n\nRelease Notes.\n\n## 0.12.0\n\n### Bug Fixes\n\n- Warn while a scheduled action is still running.\n\n## 0.11.0\n\n- Older.\n";
const CHANGED = ["CHANGES.md", "pkg/timestamp/scheduler.go", "pkg/timestamp/scheduler_test.go"];
/** The change listing the review's groundwork reads by default: the three changed files, the scheduler's Close among the changed lines. */
const defaultListing = (read: (p: string) => string | undefined): string =>
  changeReport(
    [
      { path: "CHANGES.md", status: "M", hunks: ["@@ -5,0 +6 @@"] },
      { path: "pkg/timestamp/scheduler.go", status: "M", hunks: ["@@ -3,6 +3,6 @@"] },
      { path: "pkg/timestamp/scheduler_test.go", status: "M", hunks: ["@@ -1,4 +1,8 @@"] },
    ],
    read,
  );

/**
 * Plays the controller for the graph: runs each decision against canned job
 * results, stamps evidence with the producer and the change's digest, and
 * mints receipts with the plugin's own validators.
 */
/** The corrections the saved private state holds. */
const counterOf = (saved: string | undefined): number => (saved === undefined ? 0 : (JSON.parse(saved) as { corrections?: number }).corrections ?? 0);

function simulate(scenario: Scenario, request = `Fix apache/skywalking#${ISSUE}.`) {
  const evidence: EvidenceRecord[] = [];
  const receipts: Receipt[] = [];
  const sessions: AgentSessionView[] = [];
  // The controller's clock for agent turns, when the scenario times them.
  let clock = Date.parse("2026-12-20T00:00:00.000Z");
  const jobs: JobSpec[] = [];
  const decisions: GraphDecision[] = [];
  const observed: string[] = [];
  let privateState: string | undefined;
  let digest = "d0";
  let planDigest = "p0";
  // decisions-recorded anchors to the plan's own content (identityArtifactSchema
  // in the real graph), not the workspace candidate — an implementer edit must
  // not invalidate an already-accepted plan.
  // The triage receipt rests on GitHub reads, not the workspace: it never goes stale.
  const identityFor = (requirementId: string): string => (requirementId === "decisions-recorded" ? planDigest : requirementId === "triaged" ? "d0" : digest);
  const failedTriage: Record<string, number> = {};
  let implemented = 0;
  let changed = 0;
  let candidates = 0;
  let fullJobs = 0;
  let finalJobs = 0;
  let redRuns = 0;
  let revertedRuns = 0;
  let planned = 0;
  let codeReviewed = 0;
  let verified = 0;
  let reentries = scenario.reenter ?? 0;
  let reenterDecisions = 0;
  let issuesFile: string | undefined;
  let revertPatchFile: string | undefined;
  let issuesMarkdown: string | undefined;
  let failedReads = 0;
  let failedDeliveries = 0;
  let resumedDelivery = false;
  let reenteredAfterFinal = false;
  let repaired = false;
  let refreshed = 0;
  let answered = 0;
  let resolved = 0;
  let deliveries = 0;
  let deliveryChecks = 0;
  let acceptances = 0;
  let publishedJobs = 0;
  let openedJobs = 0;
  let spillWrites = 0;
  let base = "base-0";
  const files: Record<string, string | null> = { ...(scenario.files ?? {}) };
  let seq = 0;
  let generation = 1;
  // What the controller tells the graph about the operator's latest resume.
  let resume: RunView["resume"];
  const resumeAt = (previousStopReason?: string) => {
    generation += 1;
    resume = { generation, at: "2026-10-19T00:00:00.000Z", pluginUpdated: false, ...(previousStopReason !== undefined ? { previousStopReason, previousStopRetryable: true } : {}) };
  };
  // Only a real reentry of Fix bumps attempt, exactly like the controller
  // (loop.ts's "reenter" case): resumeAfterFix bumps generation alone, the
  // same fence a bare resume applies, to prove the graph tells the two apart.
  let attempt = 1;
  const openAttempt: Record<string, boolean> = {};
  const nth = <T>(list: T[] | undefined, i: number): T | undefined => (list === undefined || list.length === 0 ? undefined : list[Math.min(i, list.length - 1)]);
  const budgets = { agentInvocations: 32, jobs: 64, decisions: 128, corrections: scenario.corrections ?? 8 };
  const config = withReentries(scenario.profile ?? BANYANDB, scenario.graphReenters);

  const record = (kind: EvidenceRecord["kind"], payload: Record<string, unknown>, job: JobSpec | undefined, op: string, by: "graph" | "supervisor" = "graph"): EvidenceRecord => {
    const e: EvidenceRecord = {
      ref: `ev-${++seq}`,
      kind,
      generation,
      ...(scenario.origins === true && job !== undefined ? { origin: { by, dispatchKey: job.jobId ?? `${job.purpose}:${job.executor?.id ?? job.kind}` } } : {}),
      candidateDigest: digest,
      ...(job?.resultSchema !== undefined ? { resultSchema: job.resultSchema } : {}),
      payload: job === undefined ? payload : { ...payload, producer: { operationId: op, stageId: job.stageId, purpose: job.purpose, readOnly: job.readOnly === true, kind: job.kind, ...(job.executor ? { executorId: job.executor.id } : {}), ...(job.tag !== undefined ? { tag: job.tag } : {}) } },
    };
    evidence.push(e);
    return e;
  };
  if (scenario.ocrPath !== null) {
    const stdoutTail = `${scenario.ocrPath ?? OCR}\n`;
    record("command", { command: { id: "ocr", argv: ["sh"], exitCode: 0, stdoutTail, stderrTail: "" }, environment: { phase: "preflight" } }, undefined, "env-0");
  }
  // The plugin's directory, which the review's static tools run from.
  record("command", { command: { id: "issue-fix", argv: ["sh"], exitCode: 0, stdoutTail: `plugin-root=${PLUGIN_ROOT}\ngo-root=\n`, stderrTail: "" }, environment: { phase: "preflight" } }, undefined, "env-0");
  const aspectReviewed: Record<string, number> = {};
  const readFile = (p: string): string | undefined => (p === CHANGES_PATH ? (scenario.changes ?? CHANGES) : (scenario.files?.[p] ?? ""));
  const listing = (): string => scenario.changeListing ?? defaultListing(readFile);
  // The argv the job asked for: a regression run names its test only there.
  const commandPayload = (id: string, r: CommandResult, argv: string[] = [id]) => ({
    command: { id, argv, exitCode: r.exitCode ?? 0, ...(r.timedOut === true ? { timedOut: true } : {}), ...(r.aborted === true ? { aborted: true } : {}), ...(r.spawnError !== undefined ? { spawnError: r.spawnError } : {}), stdoutTail: r.stdout ?? "", stderrTail: r.stderr ?? "", ...(r.report !== undefined ? { report: { text: scenario.truncatedReports === true ? r.report.slice(-200) : r.report, truncated: scenario.truncatedReports === true } } : {}) },
  });

  /** A turn's start and settle times, `agentMinutes` apart, when the scenario times turns. */
  function turnTimes(): Pick<AgentSessionView, "startedAt" | "settledAt"> {
    if (scenario.agentMinutes === undefined) return {};
    const startedAt = new Date(clock).toISOString();
    clock += scenario.agentMinutes * 60_000;
    const settledAt = new Date(clock).toISOString();
    clock += 60_000;
    return { startedAt, settledAt };
  }

  function run(job: JobSpec, op: string): void {
    jobs.push(job);
    const input = job.input as { commands?: Array<{ id: string; argv: string[] }>; number?: number } | undefined;
    const triageId = job.executor?.id;
    if (job.stageId === "triage" && triageId !== undefined && (failedTriage[triageId] ?? 0) < (scenario.failTriageReads?.[triageId] ?? 0)) {
      failedTriage[triageId] = (failedTriage[triageId] ?? 0) + 1;
      record("other", { executorFailure: { operationId: op, stageId: job.stageId, attempt: 1, executor: job.executor, status: "failed", summary: "GitHub answered 403: rate limit exceeded" } }, job, op);
      return;
    }
    if (triageId === "graphloom.github/list-issue-timeline") {
      record("other", { github: { operation: "list-issue-timeline", query: job.input, items: scenario.timeline ?? [], page: { complete: scenario.timelineComplete ?? true } } }, job, op);
      return;
    }
    if (triageId === "graphloom.github/list-issue-closing-pulls") {
      record("other", { github: { operation: "list-issue-closing-pulls", query: job.input, items: scenario.closing ?? [], page: { complete: true } } }, job, op);
      return;
    }
    if (triageId === "graphloom.github/list-pulls") {
      record("other", { github: { operation: "list-pulls", query: job.input, items: scenario.pulls ?? [], page: { complete: scenario.pullsComplete ?? true } } }, job, op);
      return;
    }
    if (job.executor?.id === "graphloom.github/get-issue") {
      record("other", { github: { query: job.input, item: { number: input!.number, title: "Scheduler reports long actions as timed out", state: scenario.issueState ?? "open", url: "u", labels: [], body: scenario.issueBody ?? "Backups longer than five minutes are reported as action timed out.", ...scenario.issueItem } } }, job, op);
      return;
    }
    if (job.executor?.id === "graphloom.github/get-file") {
      // A fake GitHub serving `contextFiles` by "owner/name:path"; a file it does not serve is not found.
      const asked = job.input as { owner: string; repo: string; path: string; ref?: string };
      const served = scenario.contextFiles?.[`${asked.owner}/${asked.repo}:${asked.path}`];
      const query = { owner: asked.owner, repo: asked.repo, path: asked.path, ref: asked.ref ?? null };
      const item =
        served === undefined || served === null
          ? { found: false, path: asked.path, ref: asked.ref ?? null, reason: "not-found" }
          : { found: true, path: asked.path, ref: asked.ref ?? null, sha: `blob-${asked.path}`.padEnd(40, "0"), size: Buffer.byteLength(served), text: served };
      record("other", { github: { operation: "get-file", query, item } }, job, op);
      return;
    }
    if (job.executor?.id === "graphloom.github/publish-branch") {
      const answer = nth(scenario.publishes, publishedJobs++) ?? {};
      const input = job.input as { commit: string; branch: string; owner: string; repo: string };
      const outcome = answer.outcome ?? "created";
      record("other", { github: { operation: "publish-branch", outcome, repository: `${input.owner}/${input.repo}`, branch: input.branch, commit: input.commit } }, job, op);
      if (answer.status === "failed") record("other", { executorFailure: { operationId: op, stageId: job.stageId, attempt: 1, status: "failed", summary: answer.summary ?? "push failed" } }, job, op);
      return;
    }
    if (job.executor?.id === "graphloom.github/create-pull") {
      const answer = nth(scenario.opens, openedJobs++) ?? {};
      const input = job.input as { owner: string; repo: string; head: string; base: string };
      const number = answer.number ?? 4242;
      const pull = { number, url: `https://github.com/${input.owner}/${input.repo}/pull/${number}`, state: "open", draft: false, head: { ref: input.head.split(":")[1], label: input.head }, base: { ref: input.base } };
      record("other", { github: { operation: "create-pull", outcome: answer.outcome ?? "created", ...(answer.noPull === true ? {} : { pull }) } }, job, op);
      if (answer.status === "failed") record("other", { executorFailure: { operationId: op, stageId: job.stageId, attempt: 1, status: "failed", summary: answer.summary ?? "create failed" } }, job, op);
      if (scenario.reenterAfterOpen === true && openedJobs === 1) {
        openAttempt.fix = true;
        generation += 1;
        attempt += 1;
      }
      return;
    }
    if (job.executor?.id === "graphloom.github/list-issue-comments") {
      const items = scenario.comments ?? [{ author: "maintainer", createdAt: "2026-09-01", body: "It should not be an error." }];
      record("other", { github: { items, page: { complete: scenario.commentsComplete ?? true } } }, job, op);
      return;
    }
    if (job.kind === "agent" && job.resultSchema === "issue-acceptance-v1") {
      const answer = nth(scenario.acceptances, acceptances++) ?? { output: { items: [{ requirement: "Backups longer than five minutes are not reported as timed out.", verdict: "met", evidence: "pkg/timestamp/scheduler.go:90 bounds the wait" }] } };
      record("other", { codingAgent: { harness: "claude-code", status: answer.status ?? "completed", output: answer.output } }, job, op);
      return;
    }
    if (job.kind === "agent" && job.stageId === "integrate") {
      const answer = nth(scenario.resolutions, resolved++) ?? { output: { status: "resolved", summary: "kept both sides", files: [] } };
      for (const [p, text] of Object.entries(answer.files ?? {})) files[p] = text;
      if (Object.keys(answer.files ?? {}).length > 0) digest = `d${++changed}`;
      record("other", { codingAgent: { harness: "claude-code", status: answer.status ?? "completed", output: answer.output } }, job, op);
      return;
    }
    if (job.kind === "agent") {
      let output: unknown;
      if (job.purpose === "diagnostic" && job.stageId === "review") {
        const ids = [...assignment(job).matchAll(/^- (F\d+) /gm)].map((m) => m[1]!);
        const confirmAll = verdicts(...ids.map((finding) => ({ finding, verdict: "confirmed", quotes: [{ path: "pkg/timestamp/scheduler.go", line: 7, text: "s.wait(ctx)" }] })));
        const result: { output: unknown; status?: string } = nth(scenario.verifications, verified++) ?? confirmAll;
        record("other", { codingAgent: { harness: "claude-code", status: result.status ?? "completed", output: result.output } }, job, op);
        return;
      }
      if (job.purpose === "diagnostic") {
        output = nth(scenario.plans, planned++) ?? PLAN;
        // The plan's own identity, independent of the workspace candidate:
        // an implementer edit must not invalidate an already-accepted plan.
        planDigest = `p${planned}`;
      } else if (job.purpose === "work" && (scenario.timedOutWork ?? []).includes(implemented)) {
        // Out of time after editing: the worktree changed, no result, and the session is recorded failed.
        implemented += 1;
        digest = `d${++changed}`;
        openAttempt[job.stageId] = false;
        record("other", { codingAgent: { harness: "claude-code", status: "failed", output: null } }, job, op);
        record("other", { executorFailure: { operationId: op, stageId: job.stageId, attempt: 1, status: "failed", summary: "agent job timed out after 3600000 ms" } }, job, op);
        sessions.push({ operationId: op, stageId: job.stageId, attempt: 1, generation, dispatchKey: job.jobId!, executorId: job.executor!.id, status: "failed", ...turnTimes(), ...(job.continueFrom !== undefined ? { continuedFrom: job.continueFrom } : {}) });
        return;
      } else if (job.purpose === "work") {
        output = scenario.implement?.[implemented] ?? nth(scenario.plans, planned - 1) ?? PLAN;
        for (const [p, text] of Object.entries(scenario.fixerFiles?.[implemented] ?? {})) files[p] = text;
        const edit = scenario.fixerEdits?.[implemented];
        const revertText = scenario.revertPatchFiles?.[implemented];
        if (revertText !== undefined) revertPatchFile = revertText ?? undefined;
        if (edit !== undefined) issuesFile = edit(issuesFile);
        for (const [p, text] of Object.entries(scenario.worktree?.[implemented] ?? {})) {
          const at = path.join(scenario.repo!, p);
          if (text === null) spawnSync("rm", ["-f", at]);
          else {
            spawnSync("mkdir", ["-p", path.dirname(at)]);
            writeFileSyncNode(at, text);
          }
        }
        implemented += 1;
        // An implementer pass that edits nothing leaves the candidate byte-identical.
        if (!(scenario.unchangedWork ?? []).includes(implemented)) digest = `d${++changed}`;
        // A work dispatch settling is this attempt's chance at the stage's
        // own work; reentry's openAttempt has done its job once that happens.
        openAttempt[job.stageId] = false;
      } else if (job.purpose === "review" && job.stageId === "review") {
        const aspect = assignedAspect(assignment(job));
        const own = aspect === "maintainability" || aspect === "security" ? scenario.aspectReviews?.[aspect] : undefined;
        const scripted = aspect === "maintainability" || aspect === "security" ? (nth(own, (aspectReviewed[aspect] = (aspectReviewed[aspect] ?? 0) + 1) - 1) ?? reviewed()) : (nth(scenario.codeReviews, codeReviewed++) ?? reviewed());
        const result: { output: unknown; status?: string } = typeof scripted === "function" ? scripted(assignment(job)) : scripted;
        record("other", { codingAgent: { harness: "codex", status: result.status ?? "completed", output: withAspect(result.output, aspect) } }, job, op);
        return;
      }
      record("other", { codingAgent: { harness: "claude-code", status: "completed", output } }, job, op);
      sessions.push({
        operationId: op,
        stageId: job.stageId,
        attempt: 1,
        generation,
        dispatchKey: job.jobId!,
        executorId: job.executor!.id,
        status: "ok",
        ...turnTimes(),
        ...(job.continueFrom !== undefined ? { continuedFrom: job.continueFrom } : {}),
      });
      return;
    }
    if (job.checkout?.from === "candidate" && job.checkout.revertPatch !== undefined && scenario.revertApplies?.(job.checkout.revertPatch) === false) {
      record(
        "other",
        { checkout: { from: "candidate", base: "base-sha", commit: `rc-${op}`, paths: CHANGED, prepared: false, mutations: [], phase: "run", revertError: "error: patch failed: pkg/timestamp/scheduler.go:1", revertPatch: job.checkout.revertPatch } },
        job,
        op,
      );
      return;
    }
    if (job.checkout?.from === "candidate" && job.checkout.revertPatch !== undefined) {
      const outcome = nth(scenario.revertedReds, revertedRuns) ?? scenario.redReverted ?? { exitCode: 1, report: FAILED };
      revertedRuns += 1;
      record(
        "command",
        {
          ...commandPayload(COMMAND.regression, outcome, input!.commands![0]!.argv),
          checkout: { from: "candidate", base: "base-sha", commit: `rc-${op}`, paths: CHANGED, prepared: true, mutations: [], phase: "run", reverted: true, revertedPaths: scenario.revertedPaths?.(job.checkout.revertPatch) ?? ["pkg/timestamp/scheduler.go"] },
        },
        job,
        op,
      );
      if (scenario.resumeAfterReverted === revertedRuns) resumeAt();
      return;
    }
    if (job.checkout?.from === "candidate" && job.stageId === "review") {
      // The final tier: one job in Review, a checkout of the reviewed candidate.
      const results = nth(scenario.finals, finalJobs) ?? {};
      finalJobs += 1;
      for (const c of input!.commands!) {
        record("command", { ...commandPayload(c.id, { ...results[c.id] }, c.argv), checkout: { from: "candidate", base: "base-sha", commit: `f-${op}`, paths: CHANGED, prepared: true, mutations: [], phase: "run" } }, job, op);
      }
      if (scenario.resumeAfterFinal === finalJobs) resumeAt();
      return;
    }
    if (job.checkout?.from === "candidate") {
      // A round of candidate checks is one job, or two when the profile is tiered: the full job belongs to the round the cheap job opened.
      const greenJob = input!.commands!.some((c) => c.id === COMMAND.regression);
      const round = greenJob ? candidates++ : candidates - 1;
      const results = (!greenJob && scenario.fullChecks !== undefined ? nth(scenario.fullChecks, fullJobs) : undefined) ?? scenario.candidate?.[round] ?? {};
      const mutations = scenario.candidateMutations?.[round] ?? [];
      for (const c of input!.commands!) {
        const defaults: CommandResult =
          c.id === COMMAND.regression ? { report: PASSED } : c.id === COMMAND.changesDiff ? { stdout: "+- Warn while a scheduled action is still running.\n" } : {};
        record("command", { ...commandPayload(c.id, { ...defaults, ...results[c.id] }, c.argv), checkout: { from: "candidate", base: "base-sha", commit: `c-${op}`, paths: CHANGED, prepared: true, mutations, phase: "run" } }, job, op);
      }
      if (greenJob && scenario.resumeAfterCandidate === candidates) resumeAt();
      if (!greenJob && scenario.resumeAfterFullChecks === ++fullJobs) resumeAt();
      return;
    }
    if (job.checkout?.from === "base") {
      const red = nth(scenario.reds, redRuns) ?? scenario.red ?? { exitCode: 1, report: FAILED };
      redRuns += 1;
      record("command", { ...commandPayload(COMMAND.regression, red, input!.commands![0]!.argv), checkout: { from: "base", base: "base-sha", commit: `b-${op}`, paths: job.checkout.paths, prepared: true, mutations: [], phase: "run" } }, job, op);
      if (scenario.resumeAfterRed === redRuns) resumeAt();
      return;
    }
    for (const c of input!.commands!) {
      // The worktree's issues file: the write command's JSON, read back as its report.
      if (c.id === "issues-write") {
        issuesFile = writtenJson(c.argv);
        issuesMarkdown = c.argv.slice(5 + Number(c.argv[4])).join("");
        record("command", commandPayload(c.id, { stdout: "written\n" }, c.argv), job, op);
      } else if (c.id === "issues-read" && failedReads < (scenario.failReads ?? 0)) {
        failedReads += 1;
        record("command", commandPayload(c.id, { exitCode: 1, stderr: "sh: cat: I/O error\n" }, c.argv), job, op);
      } else if (c.id === COMMAND.deliver && failedDeliveries < (scenario.failDeliveries ?? 0)) {
        failedDeliveries += 1;
        record("command", commandPayload(c.id, { exitCode: 1, stderr: "The following paths are ignored by one of your .gitignore files:\n.graphloom\n" }, c.argv), job, op);
      } else if (c.id === COMMAND.deliver) {
        // The commit it printed, and the pull request body in its report, as the real command leaves them.
        const n = Number(c.argv[6]);
        const given = c.argv.slice(7 + n).join("");
        const written = nth(scenario.deliveryReports, deliveries);
        const body = typeof written === "function" ? written(given) : (written ?? given);
        deliveries += 1;
        record("command", commandPayload(c.id, { stdout: `cafe${deliveries}000000\n`, report: body }, c.argv), job, op);
      } else if (c.id === "delivery-check") {
        const answer = nth(scenario.deliveryChecks, deliveryChecks++) ?? {};
        record("command", commandPayload(c.id, answer.exitCode !== undefined && answer.exitCode !== 0 ? { exitCode: answer.exitCode, stderr: answer.stderr ?? "" } : { stdout: "ok\n" }, c.argv), job, op);
      } else if (c.id.startsWith("final-inputs-")) {
        // The final checks' input digest, on the candidate as it stands.
        const named = scenario.inputDigests?.(digest, c.id.slice("final-inputs-".length)) ?? digest;
        const hex = createHash("sha256").update(named).digest("hex");
        record("command", commandPayload(c.id, (scenario.inputsFail ?? []).includes(digest) ? { exitCode: 1, stderr: "fatal: not a git repository\n" } : { stdout: `digest=${hex}\nfiles=3\n` }, c.argv), job, op);
      } else if (c.id === "change-diff" && scenario.failDiffs === (c.argv[6] === "-" ? "worktree" : "commit")) {
        record("command", commandPayload(c.id, { exitCode: 128, stderr: "fatal: bad object\n" }, c.argv), job, op);
      } else if (c.id === "changelog-write") {
        // The changelog's deterministic merge, written into the worktree: a new candidate.
        files[c.argv[4]!] = Buffer.from(c.argv.slice(5).join(""), "base64").toString("utf8");
        digest = `d${++changed}`;
        record("command", commandPayload(c.id, {}, c.argv), job, op);
      } else if (c.id.startsWith("input-")) {
        // A file an agent's fitted assignment points to (src/fit-assignment.ts).
        record("command", commandPayload(c.id, { stdout: "written\n" }, c.argv), job, op);
      } else if (c.id.startsWith("context-write-")) {
        record("command", commandPayload(c.id, scenario.failContextWrites === true ? { exitCode: 1, stderr: "chmod: denied\n" } : { stdout: "written\n" }, c.argv), job, op);
      } else if (c.id === "revert-patch-read") {
        record("command", commandPayload(c.id, revertPatchFile === undefined ? { stdout: "missing\n" } : { stdout: "present\n", report: revertPatchFile }, c.argv), job, op);
      } else if (c.id === "issues-read") {
        record("command", commandPayload(c.id, issuesFile === undefined ? { stdout: "missing\n" } : { stdout: "present\n", report: issuesFile }, c.argv), job, op);
      } else if (scenario.repo !== undefined && GROUNDWORK.test(c.id)) {
        // The groundwork's own commands, run for real in the fixture worktree.
        const out = path.join(os.tmpdir(), `issue-fix-report-${process.pid}-${seq}`);
        const r = spawnSync(c.argv[0]!, c.argv.slice(1), { cwd: scenario.repo, encoding: "utf8", env: { ...process.env, GRAPHLOOM_REPORT_FILE: out } });
        const report = existsSyncNode(out) ? readFileSyncNode(out, "utf8") : undefined;
        record("command", commandPayload(c.id, { exitCode: r.status ?? 1, stdout: r.stdout, stderr: r.stderr, ...(report !== undefined ? { report } : {}) }, c.argv), job, op);
      } else if (groundworkAnswer(c, readFile, listing) !== undefined) {
        record("command", commandPayload(c.id, groundworkAnswer(c, readFile, listing)!, c.argv), job, op);
      } else {
        record("command", commandPayload(c.id, { stdout: "abc123\n" }), job, op);
      }
    }
    if (job.instruction === SPILL_WRITE && scenario.resumeAfterSpill === spillWrites) resumeAt();
  }

  const definition = createGraph().describe(config);
  const supervisorRecords = [...(scenario.supervisorRecords ?? [])];
  for (let step = 0; step < (scenario.steps ?? 100); step += 1) {
    const due = supervisorRecords.findIndex((r) => r.afterWork === implemented);
    if (due >= 0) {
      const { outputs, contract, unlisted, keepCandidate } = supervisorRecords.splice(due, 1)[0]!;
      outputs.forEach((output, i) => {
        if (i === outputs.length - 1 && keepCandidate !== true) digest = `d${++changed}`;
        const free: JobSpec = { stageId: "fix", kind: "agent", purpose: "work", instruction: "supervisor work", readOnly: false, executor: { id: "graphloom.coding-agent/run" }, ...(contract === true ? { resultSchema: "decision-record-v2" } : {}) };
        const sop = `op-sup-${step}-${i}`;
        record("other", { codingAgent: { harness: "claude-code", status: "completed", output } }, free, sop, "supervisor");
        if (unlisted !== true) {
          sessions.push({ operationId: sop, stageId: "fix", attempt: 1, generation, dispatchKey: "work:graphloom.coding-agent/run", executorId: "graphloom.coding-agent/run", status: "ok", ...(i > 0 ? { continuedFrom: `op-sup-${step}-${i - 1}` } : {}) });
        }
      });
    }
    const view: RunView = {
      runId: scenario.runId ?? "run",
      task: { request, repo: "../skywalking-banyandb" },
      current: { stageId: "fix", attempt },
      // A receipt is valid only while the candidate it names is still the
      // accepted one — the same identity-match invalidation the controller
      // applies, simplified to one whole-candidate digest since Fix is the
      // only stage that ever edits it (unlike release's incremental Bump
      // then Changelog, nothing here grows the diff stage by stage).
      receipts: structuredClone(receipts).map((r) => (r.candidateDigest === identityFor(r.requirementId) ? r : { ...r, valid: false })),
      evidence: structuredClone(evidence),
      outstanding: [],
      budgets,
      validatorBindings: definition.defaultValidators,
      // What the runner hands a graph: the input shape the coding agent declares (its assignment is at most 64,000 characters).
      executors: [{ id: "graphloom.github/publish-branch", effectGranted: scenario.grants?.push !== false }, { id: "graphloom.github/create-pull", effectGranted: scenario.grants?.write !== false }, { id: "graphloom.coding-agent/run", inputShape: { schema: { type: "object", required: ["assignment"], properties: { assignment: { type: "string", minLength: 1, maxLength: scenario.assignmentLimit ?? 64_000 } } }, example: { assignment: "x" } } }],
      generation,
      stateRevision: step,
      activeVersion: "issue-fix@0.1.0",
      config,
      candidateDigest: digest,
      ...(resume !== undefined ? { resume } : {}),
      // The controller lists the operator's recorded answers in the view (`RunView.operatorAnswers`).
      ...(operatorAnswersOf(evidence).length > 0 ? { operatorAnswers: operatorAnswersOf(evidence) } : {}),
      ...(sessions.length > 0 ? { agentSessions: structuredClone(sessions) } : {}),
      ...(privateState !== undefined ? { privateState } : {}),
      ...(Object.values(openAttempt).some(Boolean) ? { openAttempt: { ...openAttempt } } : {}),
    };
    scenario.capture?.views.push(structuredClone(view));
    const decision = advanceFix(view);
    decisions.push(decision);
    // The rule for a per-run limit in private state (design-typescript-core.md, "counting per-run limits"): a counter rises
    // only in the decision that dispatches the agent job it counts, and by one. A preparatory step (writing files) keeps it.
    if (decision.privateState !== undefined) {
      const was = counterOf(privateState);
      const now = counterOf(decision.privateState);
      const countsJob = decision.action.type === "dispatch" && decision.action.job.kind === "agent";
      if (now > was && !(countsJob && now === was + 1)) throw new Error(`corrections went ${was} -> ${now} in a decision that does not dispatch the agent job it counts: ${decision.reason}`);
    }
    if (decision.privateState !== undefined) privateState = decision.privateState;
    const action = decision.action;
    const op = `op-${step}`;
    if (action.type === "dispatch" && action.job.instruction === SPILL_WRITE && ++spillWrites === scenario.crashAfterSpill) {
      // The decision is committed, its job lost with the controller: nothing settles, and the restart resumes the run.
      resumeAt();
      continue;
    } else if (action.type === "dispatch") {
      if (scenario.supervisorRepairBeforeChecks === true && !repaired && action.job.stageId === "fix" && action.job.purpose === "check") {
        repaired = true;
        digest = `d${++changed}`;
        const free: JobSpec = { stageId: "fix", kind: "agent", purpose: "work", instruction: "supervisor repair", readOnly: false };
        record("other", { codingAgent: { harness: "claude-code", status: "completed", output: null } }, free, `op-sup-${step}`);
      }
      run(action.job, op);
    } else if (action.type === "dispatch_batch") {
      // A batch settles its jobs in index order, as the controller does.
      action.jobs.forEach((job, i) => run(job, `${op}#${i}`));
    } else if (action.type === "observe") {
      for (const p of action.observe.paths ?? []) {
        observed.push(p);
        const inRepo = scenario.repo !== undefined && p !== CHANGES_PATH ? path.join(scenario.repo, p) : undefined;
        const bytes = inRepo !== undefined ? (existsSyncNode(inRepo) ? readFileSyncNode(inRepo, "utf8") : null) : p === CHANGES_PATH ? (files[p] ?? scenario.changes ?? CHANGES) : (files[p] ?? "");
        const file = record("file", { path: p, bytes: bytes ?? "" }, undefined, op);
        // A null file is one the worktree does not have: the controller records it as missing.
        if (files[p] === null || bytes === null) file.fingerprint = "missing";
      }
    } else if (action.type === "refresh_base") {
      // The controller's refresh: where the base's source stands, and with rebase a move that makes a new candidate.
      const step = nth(scenario.refreshes, refreshed++) ?? {};
      const previous = base;
      const head = step.moved === true || step.error === undefined && (step.incoming ?? 0) > 0 ? `base-${refreshed}` : base;
      const moves = step.error === undefined && head !== previous && action.refreshBase.rebase === true;
      const conflicts = moves ? (step.conflicts ?? []) : [];
      if (moves) {
        base = head;
        digest = `d${++changed}`;
        for (const c of conflicts) files[c] = `<<<<<<< ours\nours\n=======\ntheirs\n>>>>>>> theirs\n`;
        for (const [p, text] of Object.entries(step.files ?? {})) files[p] = text;
      }
      const incoming = head === previous ? [] : Array.from({ length: step.incoming ?? 1 }, (_, i) => ({ commit: `${head}-c${i}`.padEnd(40, "0"), subject: `upstream change ${i + 1}` }));
      record("other", {
        schema: "run-base-refresh-v1", stageId: action.refreshBase.stageId, source: "remote", remote: "origin", branch: "main",
        head: step.error !== undefined ? previous : head, previous, base, rebase: action.refreshBase.rebase === true, moved: moves, behind: !moves && head !== previous,
        fastForward: true, incoming, incomingTotal: incoming.length,
        conflicts: conflicts.map((path) => ({ path, ours: step.diffs?.[path]?.ours ?? `+ours ${path}`, theirs: step.diffs?.[path]?.theirs ?? `+theirs ${path}` })), conflictTotal: conflicts.length,
        fetchedAt: "2026-12-06T00:00:00.000Z", ...(step.error !== undefined ? { error: step.error } : {}),
      }, undefined, op);
    } else if (action.type === "validate" && action.validate.stageId === "review" && scenario.reenterAfterFinal !== undefined && scenario.reenterAfterFinal === finalJobs && !reenteredAfterFinal) {
      // The supervisor sends Fix back after the final tier passed: the next round is a new candidate.
      reenteredAfterFinal = true;
      openAttempt.fix = true;
      generation += 1;
      attempt += 1;
    } else if (action.type === "validate") {
      const stage = definition.stages.find((s) => s.id === action.validate.stageId)!;
      const visible = candidateEvidence(evidence, digest);
      const history = evidence.filter((e) => e.candidateDigest !== undefined && e.candidateDigest !== digest);
      const results = stage.requirementIds.map((requirementId) => {
        const binding = definition.defaultValidators.find((b) => b.requirementId === requirementId)!;
        const input: ValidationInput = { requirementId, statement: "s", evidence: visible, history, candidateDigest: digest, config, request };
        scenario.capture?.validations.push({ validatorId: binding.validatorId, input: structuredClone(input) });
        return { requirementId, binding, result: validatorById(binding.validatorId)!.evaluate(input) };
      });
      const failure = results.find((r) => r.result.status !== "passed");
      if (failure !== undefined) throw new Error(`validate ${stage.id} failed: ${failure.requirementId}: ${failure.result.reason}`);
      for (const r of results) receipts.push({ id: `rcpt-${receipts.length + 1}`, stageId: stage.id, requirementId: r.requirementId, validatorBinding: r.binding, candidateFingerprint: "fp", evidenceRefs: stage.id === "triage" ? visible.filter((e) => (e.payload as { producer?: { stageId?: string } }).producer?.stageId === "triage").map((e) => e.ref) : [], valid: true, candidateDigest: identityFor(r.requirementId) });
      if (scenario.resumeAfterFix === true && stage.id === "fix") resumeAt();
      if (scenario.supervisorWorkAfterFix === true && stage.id === "fix") {
        const free: JobSpec = { stageId: "fix", kind: "agent", purpose: "work", instruction: "supervisor work", readOnly: false };
        record("other", { codingAgent: { harness: "claude-code", status: "completed", output: null } }, free, `op-sup-${step}`);
      }
    } else if (action.type === "reenter") {
      // The controller's "reenter": a correction spent, the attempt bumped, Fix's work dispatched again.
      budgets.corrections -= 1;
      reenterDecisions += 1;
      openAttempt.fix = true;
      generation += 1;
      attempt += 1;
    } else if (action.type === "supervise" && reentries > 0) {
      // The supervisor re-enters Fix: its execution needs another attempt,
      // regardless of whether the candidate has changed yet (it has not, so
      // receipts stay valid — openAttempt alone is what sends Fix's work
      // dispatch again instead of skipping past it to Review).
      reentries -= 1;
      openAttempt.fix = true;
      generation += 1;
      attempt += 1;
    } else if (action.type === "stop" && action.stop.question !== undefined && answered < (scenario.answerQuestions ?? 0)) {
      // The operator answers; the supervisor's episode reenters Fix with the answer.
      const text = nth(scenario.answers, answered);
      answered += 1;
      generation += 1;
      if (text !== undefined) {
        const question = action.stop.question;
        evidence.push({ ref: `ev-${++seq}`, kind: "other", generation, payload: { type: "operator-answer", questionId: question.id, question: question.text, decision: "answer", text, stopReason: action.stop.reason, evidenceRefs: action.stop.evidenceRefs ?? [], operator: "maintainer", at: "2026-12-16T02:23:28.000Z", generation } });
      }
      if (scenario.supervisorWorkAfterAnswer === true) {
        const free: JobSpec = { stageId: "fix", kind: "agent", purpose: "work", instruction: "supervisor work", readOnly: false };
        record("other", { codingAgent: { harness: "claude-code", status: "completed", output: null } }, free, `op-sup-${step}`);
      }
      if (scenario.answerReturns !== true) {
        budgets.corrections -= 1;
        openAttempt.fix = true;
        attempt += 1;
      }
    } else if (
      action.type === "stop" && action.stop.reason === "delivery failed" && scenario.resumeAfterFailedDelivery === true && !resumedDelivery
    ) {
      resumedDelivery = true;
      resumeAt("delivery failed");
    } else {
      return { decision, decisions, jobs, evidence, receipts, observed, issuesFile, issuesMarkdown, reenterDecisions, files };
    }
  }
  throw new Error("the graph did not finish in 100 steps");
}

/** What the controller shows validators: this accepted candidate, with only the latest review and the latest observation of each file. */
function candidateEvidence(evidence: EvidenceRecord[], digest: string): EvidenceRecord[] {
  const seen = new Set<string>();
  return evidence
    .filter((e) => e.candidateDigest === undefined || e.candidateDigest === digest)
    .reverse()
    .filter((e) => {
      const key = e.kind === "review" ? "review" : e.kind === "file" ? `file:${String((e.payload as { path?: unknown }).path)}` : undefined;
      if (key === undefined) return true;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .reverse();
}

const deliverArgs = (jobs: JobSpec[]) => {
  const job = jobs.find((j) => (j.input as { commands?: Array<{ id: string }> }).commands?.[0]?.id === COMMAND.deliver)!;
  const argv = (job.input as { commands: Array<{ argv: string[] }> }).commands[0]!.argv;
  const n = Number(argv[6]);
  return { branch: argv[4], replace: argv[5], message: argv.slice(7, 7 + n).join(""), body: argv.slice(7 + n).join("") };
};
/** Candidate-checkout results for `ids`, all successful, bound to `digest`, as separate jobs of one candidate would leave them. */
function candidateEvidenceFor(ids: string[], digest = "d1"): EvidenceRecord[] {
  return ids.map((id, i) => ({
    ref: `t-${digest}-${id}-${i}`,
    kind: "command" as const,
    candidateDigest: digest,
    payload: {
      command: { id, argv: [id], exitCode: 0, stdoutTail: "", stderrTail: "", ...(id === COMMAND.regression ? { report: { text: PASSED, truncated: false } } : {}) },
      checkout: { from: "candidate", base: "base-sha", commit: `c-${id}`, paths: CHANGED, prepared: true, mutations: [], phase: "run" },
      producer: { operationId: `op-${id}`, stageId: "fix", purpose: "check", readOnly: true, kind: "command" },
    },
  }));
}

const assignment = (job: JobSpec | undefined) => (job!.input as { assignment: string }).assignment;
/** The review passes the canned `codeReviews` answer: the correctness aspect's, and a verify-only round's of every aspect. */
const passesOf = (jobs: JobSpec[], aspect = "correctness"): JobSpec[] => jobs.filter((j) => j.stageId === "review" && j.purpose === "review" && [aspect, "all"].includes(assignedAspect(assignment(j))));

describe("issue-fix graph under the banyandb profile", () => {
  it("declares the contributor checklist the controller checks before any job", () => {
    const definition = createGraph().describe(BANYANDB);
    expect(definition.stages.map((s) => s.id)).toEqual(["triage", "fix", "review", "integrate", "arbitrate"]);
    // The profile's environment, and the graph's one check (where the plugin and Go live, for the review's confined static tools).
    expect({ ...definition.environment, checks: definition.environment!.checks!.slice(0, -1) }).toEqual(ENVIRONMENT);
    expect(definition.environment!.checks!.slice(-1).map((c) => c.id)).toEqual(["issue-fix"]);
    expect(ENVIRONMENT.checks!.map((c) => c.id)).toEqual(["go", "git", "ocr", "codex", "claude", "make", "check-req", "node"]);
    // `make generate` split per project so each output is cached on its own inputs (#174).
    expect(ENVIRONMENT.prepare!.map((c) => c.id)).toEqual(["generate-proto", "generate-mcp", "generate-directives", "generate-mocks"]);
    expect(ENVIRONMENT.prepare!.slice(0, 2).map((c) => c.argv.join(" "))).toEqual(["make -C api generate", "make -C mcp generate"]);
    expect(ENVIRONMENT.pinnedFiles![0]!.path).toBe("CONTRIBUTING.md");
  });

  it("checks that Codex and Claude Code are installed and ready before any job", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "bydb-tools-"));
    const bin = path.join(root, "bin");
    await mkdir(bin);
    const check = (id: string) => ENVIRONMENT.checks!.find((c) => c.id === id)!.argv;
    const tool = (name: string, body: string) => writeFile(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    const run = async (id: string, env: Record<string, string> = {}) => {
      const [cmd, ...args] = check(id);
      return execFileAsync(cmd!, args, { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root, ...env } }).then(
        ({ stdout }) => ({ code: 0, stderr: "", stdout: stdout.trim() }),
        (err: { code: number; stderr: string }) => ({ code: err.code, stderr: err.stderr.trim() }),
      );
    };
    try {
      // The plugin bundles open-code-review; its check is covered in profiles.test.ts ("the ocr environment check").
      expect(await run("codex")).toEqual({ code: 127, stderr: "Codex (codex) is not installed" });
      expect(await run("claude")).toEqual({ code: 127, stderr: "Claude Code (claude) is not installed" });

      await tool("codex", `case "$1" in --version) exit 0;; login) [ "$CODEX_HOME" = "${root}/codex" ];; esac`);
      expect(await run("codex")).toEqual({ code: 1, stderr: "Codex is not logged in: run codex login" });
      expect(await run("codex", { CODEX_HOME: `${root}/other` })).toEqual({ code: 1, stderr: `Codex is not logged in for ${root}/other: run codex login` });
      expect((await run("codex", { GRAPHLOOM_CODEX_HOME: `${root}/codex`, CODEX_HOME: `${root}/other` })).code).toBe(0);

      // Logged in only for the config dir the harness would use.
      await tool("claude", `case "$1" in --version) exit 0;; auth) [ "$CLAUDE_CONFIG_DIR" = "${root}/claude" ];; esac`);
      expect(await run("claude")).toEqual({ code: 1, stderr: "Claude Code is not logged in: run claude auth login" });
      expect(await run("claude", { CLAUDE_CONFIG_DIR: `${root}/other` })).toEqual({ code: 1, stderr: `Claude Code is not logged in for ${root}/other: run claude auth login` });
      expect((await run("claude", { GRAPHLOOM_CLAUDE_CONFIG_DIR: `${root}/claude`, CLAUDE_CONFIG_DIR: `${root}/other` })).code).toBe(0);

      await tool("claude-custom", "exit 0");
      expect((await run("claude", { GRAPHLOOM_CLAUDE_BIN: path.join(bin, "claude-custom") })).code).toBe(0);

      // Node.js is required unconditionally: make generate and make build need it for every task.
      await tool("node", "echo v20.0.0");
      expect(await run("node")).toEqual({ code: 1, stderr: "Node.js >= 24.6.0 required, found v20.0.0" });
      await tool("node", "echo v24.6.0");
      expect((await run("node")).code).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("delivers a rehearsal's run to a branch of its own, so a rerun finds fix/<issue> and its own branch free (#199)", () => {
    expect(deliverArgs(simulate({}).jobs).branch).toBe(`fix/${ISSUE}`);
    const first = deliverArgs(simulate({ runId: "rehearsal-0a1b2c3d" }).jobs).branch;
    const second = deliverArgs(simulate({ runId: "rehearsal-4e5f6a7b" }).jobs).branch;
    expect(first).toBe(`rehearsal/rehearsal-0a1b2c3d/fix-${ISSUE}`);
    expect(second).not.toBe(first);
    // A ref cannot also be a directory: the run's worktree branch is graphloom/<runId>, so neither may sit under it.
    expect(first!.startsWith("graphloom/")).toBe(false);
  });

  it("plans, fixes, checks, reviews the code and delivers #14111", () => {
    const { decision, jobs } = simulate({});
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });

    const [issue, timeline, closing, pulls, comments, plan, implement, candidate, red, full] = jobs;
    const deliver = jobs.at(-1);
    // Review: the change listed with the aspects' rule files written, the leads' groundwork, then one pass per aspect in turn.
    const reviews = jobs.filter((j) => j.stageId === "review" && j.purpose === "review");
    expect(reviews.map((j) => assignedAspect(assignment(j)))).toEqual(["correctness", "maintainability", "security"]);
    const codeReview = reviews[0];
    const groundwork = jobs.filter((j) => j.stageId === "review" && j.kind === "command" && j.checkout === undefined);
    expect((groundwork[0]!.input as { commands: Array<{ id: string }> }).commands.map((c) => c.id)).toEqual(["review-rules-correctness", "review-rules-maintainability", "review-rules-security", "change-files"]);
    expect(groundwork.some((j) => j.confinement?.kind === "bwrap" && j.confinement.network === false)).toBe(true);
    expect(issue!.executor!.id).toBe("graphloom.github/get-issue");
    expect(issue!.input).toMatchObject({ owner: "apache", repo: "skywalking", number: ISSUE });
    // Triage reads before Fix: the issue (Fix reuses it), its timeline, GitHub's closing references, and the repository's pull requests of every state.
    expect([issue, timeline, closing, pulls].map((j) => j!.stageId)).toEqual(["triage", "triage", "triage", "triage"]);
    expect(timeline!.executor!.id).toBe("graphloom.github/list-issue-timeline");
    expect(closing!.executor!.id).toBe("graphloom.github/list-issue-closing-pulls");
    expect(pulls!.executor!.id).toBe("graphloom.github/list-pulls");
    expect(pulls!.input).toMatchObject({ state: "all", owner: "apache", repo: "skywalking-banyandb" });
    expect(comments!.executor!.id).toBe("graphloom.github/list-issue-comments");

    expect(plan).toMatchObject({ jobId: "implementer", kind: "agent", purpose: "diagnostic", readOnly: true, input: { harness: "claude-code" } });
    expect(plan!.continueFrom).toBeUndefined();
    expect(assignment(plan)).toContain("It should not be an error.");
    expect(assignment(plan)).toContain("names each caller and lifecycle path that depends on the old behaviour");

    expect(implement).toMatchObject({ jobId: "implementer", purpose: "work", continueFrom: "op-6", input: { harness: "claude-code" } });
    expect(implement!.writeScope).toEqual([".", "!api/proto", "!go.mod", "!go.sum", "!.github"]);

    expect(candidate).toMatchObject({ kind: "command", readOnly: true, checkout: { from: "candidate" } });
    const ids = (candidate!.input as { commands: Array<{ id: string }> }).commands.map((c) => c.id);
    // The cheap tier first (GREEN and the cheap commands), then RED, then the full tier.
    expect(ids).toEqual(["changes-diff", "regression", "test-ci", "lint"]);
    expect(full).toMatchObject({ kind: "command", readOnly: true, checkout: { from: "candidate" } });
    expect((full!.input as { commands: Array<{ id: string }> }).commands.map((c) => c.id)).toEqual(["build", "check"]);
    expect(red).toMatchObject({ checkout: { from: "base", paths: ["pkg/timestamp/scheduler_test.go"] } });
    const redArgv = (red!.input as { commands: Array<{ argv: string[] }> }).commands[0]!.argv;
    expect(redArgv).toEqual(regressionArgv({ package: "./pkg/timestamp", name: TEST }));

    expect(codeReview).toMatchObject({
      stageId: "review",
      kind: "agent",
      purpose: "review",
      readOnly: true,
      resultSchema: "code-review-v3",
      input: { harness: "codex" },
    });
    expect(codeReview!.checkout).toBeUndefined();
    expect(codeReview!.jobId).toBeUndefined();
    expect(codeReview!.continueFrom).toBeUndefined();
    expect(assignment(codeReview)).toContain(`'${OCR}' delegate preview --format json`);
    expect(assignment(codeReview)).toContain("against HEAD (the base commit base-sha)");
    // The implementer's pass report never reaches the reviewer; the whole issue and the controller's own checks do.
    expect(assignment(codeReview)).not.toContain(PLAN.summary);
    expect(assignment(codeReview)).toContain("What the controller's own checks observed on this exact change:");

    const { branch, message, body } = deliverArgs(jobs);
    expect(branch).toBe(`fix/${ISSUE}`);
    expect(deliver!.purpose).toBe("diagnostic");
    expect(message).toBe(`${PLAN.title}\n\n${PLAN.summary}\n\nFixes apache/skywalking#${ISSUE}`);
    expect(body).toContain(`### Fix apache/skywalking#${ISSUE}: Scheduler reports long actions as timed out`);
    expect(body).toContain("- Should TotalTasksTimeout keep counting actions that are still running?");
    expect(body).toContain("- What to do at five minutes: warn and wait.");
    expect(body).toContain("Reviewed by Codex for correctness, maintainability and security in open-code-review's delegation mode (reviewed 3 of 3 file(s)): no comments.");
    expect(body).toContain(`Fixes apache/skywalking#${ISSUE}.`);
    expect(`${message}\n${body}`).not.toMatch(/rcpt|receipt|ev-\d/);
    expect(decision.reason).toMatch(/pull request body is the report of evidence ev-\d+/);
  });

  it("asks the operator's default wall clock and lets only the implementer's session be continued after a timeout", () => {
    const { jobs } = simulate({});
    const agents = jobs.filter((j) => j.executor?.id === "graphloom.coding-agent/run");
    expect(agents.length).toBeGreaterThan(2);
    for (const job of agents) expect(job.timeoutMs).toBeUndefined();
    expect(agents.filter((j) => j.timeoutContinuations !== undefined).map((j) => [j.purpose, j.timeoutContinuations])).toEqual([["work", 1]]);
  });

  it("asks every coding-agent job for the profile's wall clock, and continues the implementer as often as it allows", () => {
    const { decision, jobs } = simulate({ profile: { ...(BANYANDB as object), agent: { timeoutMs: 10_800_000, timeoutContinuations: 2 } } });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const agents = jobs.filter((j) => j.executor?.id === "graphloom.coding-agent/run");
    expect(new Set(agents.map((j) => j.purpose))).toEqual(new Set(["diagnostic", "work", "review"]));
    for (const job of agents) expect(job.timeoutMs).toBe(10_800_000);
    for (const job of jobs.filter((j) => j.kind === "command")) expect(job.timeoutMs).toBeUndefined();
    expect(agents.find((j) => j.purpose === "work")!.timeoutContinuations).toBe(2);
    const off = simulate({ profile: { ...(BANYANDB as object), agent: { timeoutContinuations: 0 } } }).jobs;
    expect(off.filter((j) => j.timeoutContinuations !== undefined)).toEqual([]);
  });

  it("stops at the plan with the draft question when a maintainer must decide", () => {
    const { decision, jobs } = simulate({
      plans: [{ status: "blocked", summary: "The API shape is a product decision.", decisions: [], openQuestions: ["Which API?"], draftComment: "Should the new API be X or Y?" }],
    });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "needs maintainer decision", blocker: "Should the new API be X or Y?", retryable: false, question: { id: "maintainer-decision", text: "Should the new API be X or Y?" } } });
    expect(jobs.some((j) => j.purpose === "work" || j.purpose === "review")).toBe(false);
  });

  it("keeps a long maintainer question whole in the blocker and asks a sentence-bounded part of it", () => {
    const paragraph = (n: number) => `Point ${n}: should the service take option A, which keeps the current shape, or option B, which moves the check to the caller?`;
    const long = Array.from({ length: 30 }, (_, i) => paragraph(i + 1)).join("\n\n");
    expect(long.length).toBeGreaterThan(2_000);
    const { decision } = simulate({ plans: [{ status: "blocked", summary: "Two decisions.", decisions: [], openQuestions: [], draftComment: long }] });
    const spec = (decision.action as { stop: { blocker: string; question: { id: string; text: string } } }).stop;
    expect(spec.blocker).toBe(long);
    expect(spec.question.text.length).toBeLessThanOrEqual(2_000);
    expect(spec.question.text).toMatch(/caller\?\n\(clipped; the stop's blocker holds the whole text\)$/);
    expect(long.startsWith(spec.question.text.replace(/\n\(clipped;.*$/, ""))).toBe(true);
  });

  describe("an operator's answer to maintainer-decision binds the run (live run hub-25f4ea1f)", () => {
    // Neutral stand-ins for the live run: the implementer asked whether a schema change goes in this pull request,
    // the operator answered, and the next implementer pass asked the same thing again.
    const QUESTION = "The fix needs additive changes to schema/v1/query.def and schema/v1/rpc.def. Should they be part of this pull request, or land first in a separate one?";
    const ANSWER = "1. The schema additions (schema/v1/query.def, schema/v1/rpc.def) go in this same pull request as the handler. 2. The benchmark numbers go in this pull request as well.";
    const blocked = (draftComment: string): DecisionRecord => ({ ...PLAN, status: "blocked", summary: "Blocked on the schema files.", draftComment, decisions: [], openQuestions: [draftComment] });
    const questionStops = (decisions: GraphDecision[]) => decisions.filter((d) => d.action.type === "stop" && d.action.stop.question !== undefined);
    const work = (jobs: JobSpec[]) => jobs.filter((j) => j.stageId === "fix" && j.purpose === "work");

    it("does not ask the answered question again when the next implementer pass re-raises it: it goes back with the answer and the run finishes", () => {
      const { decision, decisions, jobs } = simulate({ implement: [blocked(QUESTION), blocked(QUESTION), PLAN], answerQuestions: 2, answers: [ANSWER] });
      expect(decision.action, JSON.stringify(decision.action).slice(0, 600)).toMatchObject({ type: "stop", stop: { reason: "complete" } });
      expect(questionStops(decisions)).toHaveLength(1);
      const passes = work(jobs);
      expect(passes).toHaveLength(3);
      expect(assignment(passes[0])).not.toContain("Operator decisions");
      // Every pass after the answer quotes the question and the answer verbatim, as binding.
      for (const pass of passes.slice(1)) {
        expect(assignment(pass)).toContain("Operator decisions. The operator answered these questions this run asked");
        expect(assignment(pass)).toContain(`Question (maintainer-decision): ${QUESTION}`);
        expect(assignment(pass)).toContain(`Answer (maintainer): ${ANSWER}`);
      }
      expect(assignment(passes[1])).toContain("The run returned to Fix after the operator answered question maintainer-decision.");
      expect(assignment(passes[2])).toContain(`You returned blocked asking: "${QUESTION}"`);
    });

    it("continues the implementer with the answer when the supervisor's episode returns without reentering Fix", () => {
      const { decision, decisions, jobs } = simulate({ implement: [blocked(QUESTION), PLAN], answerQuestions: 1, answers: [ANSWER], answerReturns: true });
      expect(decision.action, JSON.stringify(decision.action).slice(0, 600)).toMatchObject({ type: "stop", stop: { reason: "complete" } });
      expect(questionStops(decisions)).toHaveLength(1);
      const passes = work(jobs);
      expect(passes).toHaveLength(2);
      expect(assignment(passes[1])).toContain("The operator answered question maintainer-decision after the implementer returned blocked.");
      expect(assignment(passes[1])).toContain(`Answer (maintainer): ${ANSWER}`);
    });

    it("still asks a genuinely new question, which quotes the answer it builds on", () => {
      const NEW = `The operator said "the schema additions (schema/v1/query.def, schema/v1/rpc.def) go in this same pull request as the handler". New: the generator also rewrites docs/reference.md, which the profile protects. May this pull request change it?`;
      const { decision, decisions, jobs } = simulate({ implement: [blocked(QUESTION), blocked(NEW)], answerQuestions: 1, answers: [ANSWER] });
      expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "needs maintainer decision", question: { id: "maintainer-decision", text: NEW } } });
      expect(questionStops(decisions)).toHaveLength(2);
      expect(work(jobs)).toHaveLength(2);
    });

    it("dates a blocked record by the run that gave it, not by a later free-form work run of the supervisor's", () => {
      const NEW = `The operator said "the schema additions (schema/v1/query.def, schema/v1/rpc.def) go in this same pull request as the handler". New: may the generator also rewrite docs/reference.md?`;
      const { decision, decisions, jobs } = simulate({
        implement: [blocked(QUESTION), blocked(NEW), PLAN],
        answerQuestions: 2,
        answers: [ANSWER, "Yes, docs/reference.md may change with the generated output."],
        answerReturns: true,
        supervisorWorkAfterAnswer: true,
      });
      expect(decision.action, JSON.stringify(decision.action).slice(0, 600)).toMatchObject({ type: "stop", stop: { reason: "complete" } });
      expect(questionStops(decisions)).toHaveLength(2);
      const passes = work(jobs).filter((j) => j.instruction === "Implement the fix");
      expect(passes).toHaveLength(3);
      expect(assignment(passes[2])).toContain("Answer (maintainer): Yes, docs/reference.md may change with the generated output.");
    });

    it("hands the run to the supervisor, not the operator, when the implementer re-asks once more after being sent back", () => {
      const { decision, decisions, jobs } = simulate({ implement: [blocked(QUESTION), blocked(QUESTION), blocked(`Still: ${QUESTION}`)], answerQuestions: 2, answers: [ANSWER] });
      expect(questionStops(decisions)).toHaveLength(1);
      expect(work(jobs)).toHaveLength(3);
      expect(decision.action).toMatchObject({ type: "supervise" });
      const reason = (decision.action as { supervise: { reason: string } }).supervise.reason;
      expect(reason).toContain("the implementer returned blocked 2 time(s) after the operator answered question maintainer-decision");
      expect(reason).toContain(`The operator's answer: ${ANSWER}`);
    });

    it("revises a blocked plan with the answer instead of asking again", () => {
      const { decision, decisions, jobs } = simulate({ plans: [blocked(QUESTION), PLAN], answerQuestions: 1, answers: [ANSWER] });
      expect(decision.action, JSON.stringify(decision.action).slice(0, 600)).toMatchObject({ type: "stop", stop: { reason: "complete" } });
      expect(questionStops(decisions)).toHaveLength(1);
      const plans = jobs.filter((j) => j.stageId === "fix" && j.purpose === "diagnostic" && j.kind === "agent");
      expect(plans).toHaveLength(2);
      expect(assignment(plans[1])).toContain(`Answer (maintainer): ${ANSWER}`);
      expect(assignment(work(jobs)[0])).toContain(`Answer (maintainer): ${ANSWER}`);
    });

    it("revises the plan in a fresh session, handed the plan it revises, once the planner's session ran past the bounds (0.41.0)", () => {
      const { decision, decisions, jobs } = simulate({ agentMinutes: 130, plans: [blocked(QUESTION), PLAN], answerQuestions: 1, answers: [ANSWER] });
      expect(decision.action, JSON.stringify(decision.action).slice(0, 600)).toMatchObject({ type: "stop", stop: { reason: "complete" } });
      const plans = jobs.filter((j) => j.stageId === "fix" && j.purpose === "diagnostic" && j.kind === "agent");
      expect(plans[1]!.continueFrom).toBeUndefined();
      const text = assignment(plans[1]);
      expect(text).toContain("You start a fresh session: GraphLoom ended the implementer's session (the session ran 130 min in one turn");
      expect(text).toContain(`Revise the plan for apache/skywalking#${ISSUE}`);
      expect(text).toContain("The plan so far, the decision record you revise:");
      expect(text).toContain(QUESTION);
      expect(text).toContain(`Answer (maintainer): ${ANSWER}`);
      expect(text).toContain("The issue as the run pinned it, with its comments, is the authority for this run");
      // A read-only session: it is not told to run Git.
      expect(text).not.toContain("git status");
      const reason = decisions.find((d) => d.action.type === "dispatch" && d.action.job === plans[1])!.reason;
      expect(reason).toBe("revise the plan with the operator's answer (read-only); fresh implementer session: the session ran 130 min in one turn; bounds: 120 min or 6 continuations; handing off the decision record, the plan, the open findings and the worktree's change");
    });
  });

  it("verifies a high comment, sweeps once more for new ones, and hands the confirmed finding to the supervisor", () => {
    const { decision, jobs } = simulate({ codeReviews: [reviewed([HANG]), priorPass({ F1: "still_present" })] });
    expect(decision.action).toMatchObject({ type: "supervise" });
    const reason = (decision.action as { supervise: { reason: string } }).supervise.reason;
    expect(reason).toContain("1 critical or high finding(s) confirmed or disputed: I1 pkg/timestamp/scheduler.go:88-95 (high, bug): Close now waits forever");
    expect(reason).toContain("passes on this change: 4 (correctness 2, maintainability 1, security 1; sweep saturated); 0 fixed, 0 dismissed, 1 new confirmed, 0 regression(s), 0 disputed");
    expect(reason).toMatch(/\d+ agent invocation\(s\) left/);
    expect(jobs.some((j) => (j.input as { commands?: Array<{ id: string }> }).commands?.[0]?.id === COMMAND.deliver)).toBe(false);

    const review = jobs.filter((j) => j.stageId === "review" && j.kind === "agent");
    // The correctness sweep (a pass, its verification, a second pass), then the maintainability and security passes.
    expect(review.map((j) => `${j.purpose}:${(j.input as { harness: string }).harness}`)).toEqual(["review:codex", "diagnostic:claude-code", "review:codex", "review:codex", "review:codex"]);
    expect(review.filter((j) => j.purpose === "review").map((j) => assignedAspect(assignment(j)))).toEqual(["correctness", "correctness", "maintainability", "security"]);
    const verification = review[1]!;
    expect(verification).toMatchObject({ kind: "agent", readOnly: true, resultSchema: "finding-verification-v2" });
    expect(verification.jobId).toBeUndefined();
    expect(verification.continueFrom).toBeUndefined();
    expect(assignment(verification)).toContain("- F1 pkg/timestamp/scheduler.go:88-95 (high, bug): Close now waits forever");
    expect(assignment(verification)).toContain("- pkg/timestamp/scheduler_test.go");
    // The sweep pass knows F1 by name, owes it a status, and looks for issues beyond it.
    expect(assignment(review[2])).toContain("- I1 (open) pkg/timestamp/scheduler.go:88-95");
    expect(assignment(review[2])).toContain("An earlier pass for the correctness aspect on this same change reported the findings above");
    expect(assignment(review[0])).not.toContain("An earlier pass");
  });

  it("dismisses a finding the verifier refutes with lines that match the change, and lists it in the pull request", () => {
    const { decision, jobs, observed } = simulate({
      codeReviews: [reviewed([HANG])],
      verifications: [verdicts({ finding: "F1", verdict: "refuted", reason: "Close bounds the wait with closeTimeout.", quotes: [BOUNDED] })],
      files: { "pkg/timestamp/scheduler.go": SCHEDULER },
    });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(observed).toContain("pkg/timestamp/scheduler.go");
    // One pass: it raised nothing that survived verification. The implementer never saw the false positive.
    expect(passesOf(jobs)).toHaveLength(1);
    expect(jobs.filter((j) => j.purpose === "work")).toHaveLength(1);
    const { body } = deliverArgs(jobs);
    expect(body).toContain("no critical or high finding left open (1 refuted by an independent verifier, listed below)");
    expect(body).toContain("- Critical or high review findings an independent verifier refuted; overrule any that is wrong:");
    expect(body).toContain("  - I1 pkg/timestamp/scheduler.go:88-95 (high, bug): Close now waits forever for an action that ignores cancellation. Verifier: Close bounds the wait with closeTimeout.");
  });

  it("disputes a refutation whose quotes do not match or leave the worktree, and never observes such a path", () => {
    const { decision, jobs, observed } = simulate({
      // One verifier for both findings: the scripted verdicts are for one job.
      profile: { ...(BANYANDB as object), verification: { concurrency: 1 } },
      codeReviews: [reviewed([HANG, { ...HANG, start_line: 120, end_line: 121, content: "trigger leaks the timer." }]), priorPass({ F1: "still_present", F2: "still_present" })],
      verifications: [
        verdicts(
          { finding: "F1", verdict: "refuted", quotes: [{ ...BOUNDED, text: "ctx, done := context.WithTimeout(ctx, time.Minute)" }] },
          { finding: "F2", verdict: "refuted", quotes: [{ path: "/etc/passwd", line: 1, text: "root:x:0:0:root:/root" }] },
        ),
        verdicts({ finding: "F1", verdict: "uncertain", reason: "the timeout may not cover wait" }),
      ],
      files: { "pkg/timestamp/scheduler.go": SCHEDULER },
    });
    expect(decision.action).toMatchObject({ type: "supervise" });
    const reason = (decision.action as { supervise: { reason: string } }).supervise.reason;
    expect(reason).toContain("2 critical or high finding(s) confirmed or disputed");
    expect(reason).toContain("I1 pkg/timestamp/scheduler.go:88-95 (high, bug): Close now waits forever for an action that ignores cancellation. Verifier: the timeout may not cover wait");
    expect(reason).toContain("I2 pkg/timestamp/scheduler.go:120-121 (high, bug): trigger leaks the timer. Verifier: the verifier gave no verdict");
    expect(reason).toContain("0 fixed, 0 dismissed, 0 new confirmed, 0 regression(s), 2 disputed");
    expect(observed).toContain("pkg/timestamp/scheduler.go");
    expect(observed.filter((p) => p.startsWith("/"))).toEqual([]);
    // Disputed findings sent the sweep on; the second pass raised nothing new, and both findings, still present, were verified again.
    const verifications = jobs.filter((j) => j.stageId === "review" && j.purpose === "diagnostic" && j.kind === "agent");
    expect(verifications).toHaveLength(2);
    expect(assignment(verifications[1])).toContain("- F1 ");
    expect(assignment(verifications[1])).toContain("- F2 ");
    expect(passesOf(jobs)).toHaveLength(2);
  });

  describe("verifying findings in parallel", () => {
    const defect = (line: number) => ({ ...HANG, start_line: line, end_line: line, content: `defect at ${line}` });
    const four = [defect(10), defect(20), defect(30), defect(40)];
    const verifierJobs = (jobs: JobSpec[]) => jobs.filter((j) => j.stageId === "review" && j.purpose === "diagnostic" && j.kind === "agent");
    const given = (job: JobSpec) => [...assignment(job).matchAll(/^- (F\d+) /gm)].map((m) => m[1]!);

    it("splits the pending findings by order into at most three jobs, sent as one batch, and joins the verdicts in finding order", () => {
      const { decisions, jobs, evidence } = simulate({ profile: { ...(BANYANDB as object), verification: { concurrency: 3 } }, codeReviews: [reviewed(four), priorPass({ F1: "still_present", F2: "still_present", F3: "still_present", F4: "still_present" })] });
      const batches = decisions.filter((d) => d.action.type === "dispatch_batch");
      const first = batches[0]!.action as { type: "dispatch_batch"; jobs: JobSpec[] };
      // Four findings over three jobs: the earlier jobs take the extra one.
      expect(first.jobs.map((j) => (j as { tag?: string }).tag)).toEqual(["verify:F1-F2", "verify:F3", "verify:F4"]);
      expect(first.jobs.map(given)).toEqual([["F1", "F2"], ["F3"], ["F4"]]);
      for (const job of first.jobs) expect(job).toMatchObject({ kind: "agent", purpose: "diagnostic", readOnly: true, resultSchema: "finding-verification-v2" });
      // Each job's verdicts apply to the findings it was given alone: none is disputed for a verdict another job gave.
      const ledger = findingLedger(evidence);
      expect(ledger.findings.map((f) => [f.id, f.state === "pending" || f.state === "disputed" ? f.state : "judged"])).toEqual([["F1", "judged"], ["F2", "judged"], ["F3", "judged"], ["F4", "judged"]]);
      expect(ledger.findings.every((f) => f.dispute === undefined)).toBe(true);
      expect(ledger.verifications.map((v) => v.covered)).toEqual([["F1", "F2"], ["F3"], ["F4"]]);
      expect(verifierJobs(jobs).length).toBeGreaterThanOrEqual(3);
    });

    it("rebuilds the same ledger from the same evidence, whatever the jobs said in what order", () => {
      const { evidence } = simulate({ profile: { ...(BANYANDB as object), verification: { concurrency: 3 } }, codeReviews: [reviewed(four)] });
      const states = (e: EvidenceRecord[]) => JSON.stringify(findingLedger(e).findings.map((f) => [f.id, f.state, f.on, f.verdict?.verdict]));
      expect(states(evidence)).toBe(states(structuredClone(evidence)));
      // The jobs' records in index order are what the controller appends; a replay of the same records is the same ledger.
      expect(JSON.parse(states(evidence)).slice(0, 4).map((f: unknown[]) => f[3])).toEqual(["confirmed", "confirmed", "confirmed", "confirmed"]);
    });

    it("keeps today's single dispatch for one finding, when the profile says nothing, or when it asks for one job", () => {
      // The default is one job: nothing changes until the operator raises verification.concurrency.
      const unset = simulate({ codeReviews: [reviewed(four)] });
      expect(unset.decisions.some((d) => d.action.type === "dispatch_batch")).toBe(false);
      expect(given(verifierJobs(unset.jobs)[0]!)).toEqual(["F1", "F2", "F3", "F4"]);
      const one = simulate({ codeReviews: [reviewed([HANG])] });
      const firstVerification = one.decisions.find((d) => d.action.type === "dispatch_batch" || (d.action.type === "dispatch" && d.action.job.purpose === "diagnostic" && d.action.job.stageId === "review"))!;
      expect(firstVerification.action.type).toBe("dispatch");
      expect(given(verifierJobs(one.jobs)[0]!)).toEqual(["F1"]);
      const serial = simulate({ profile: { ...(BANYANDB as object), verification: { concurrency: 1 } }, codeReviews: [reviewed(four)] });
      expect(serial.decisions.some((d) => d.action.type === "dispatch_batch")).toBe(false);
      expect(given(verifierJobs(serial.jobs)[0]!)).toEqual(["F1", "F2", "F3", "F4"]);
      expect(findingLedger(serial.evidence).findings.map((f) => f.state)).not.toContain("pending");
    });

    it("uses as many jobs as the profile allows, never more than there are findings", () => {
      const two = simulate({ profile: { ...(BANYANDB as object), verification: { concurrency: 2 } }, codeReviews: [reviewed(four)] });
      const batch = two.decisions.find((d) => d.action.type === "dispatch_batch")!.action as { jobs: JobSpec[] };
      expect(batch.jobs.map(given)).toEqual([["F1", "F2"], ["F3", "F4"]]);
      const many = simulate({ profile: { ...(BANYANDB as object), verification: { concurrency: 8 } }, codeReviews: [reviewed(four)] });
      const wide = many.decisions.find((d) => d.action.type === "dispatch_batch")!.action as { jobs: JobSpec[] };
      expect(wide.jobs.map(given)).toEqual([["F1"], ["F2"], ["F3"], ["F4"]]);
    });

    it("writes a file the jobs share once, before the batch, when it must be written again", () => {
      const capture: NonNullable<Scenario["capture"]> = { views: [], validations: [] };
      simulate({ issueBody: "w".repeat(20_000), profile: { ...(BANYANDB as object), verification: { concurrency: 3 } }, codeReviews: [reviewed(four)], capture });
      const at = capture.views.find((v) => advanceFix(v).action.type === "dispatch_batch")!;
      const unwritten = at.evidence.filter((e) => !JSON.stringify(e.payload).includes('"id":"input-issue-snapshot'));
      expect(unwritten.length).toBeLessThan(at.evidence.length);
      expect(advanceFix({ ...at, evidence: unwritten }).action).toMatchObject({ type: "dispatch", job: { kind: "command", input: { commands: [{ id: expect.stringMatching(/^input-issue-snapshot/) }] } } });
    });

    it("reads a verification run from before the tag as given every pending finding", () => {
      const serial = simulate({ profile: { ...(BANYANDB as object), verification: { concurrency: 1 } }, codeReviews: [reviewed(four)] });
      const untagged = structuredClone(serial.evidence);
      for (const e of untagged) delete ((e.payload as { producer?: { tag?: string } }).producer ?? {}).tag;
      expect(JSON.stringify(findingLedger(untagged).findings)).toBe(JSON.stringify(findingLedger(serial.evidence).findings));
    });
  });

  it("stops sweeping at four passes on one change when every pass finds a new defect", () => {
    const defect = (line: number) => ({ ...HANG, start_line: line, end_line: line, content: `defect at ${line}` });
    const still = (k: number) => Object.fromEntries(Array.from({ length: k }, (_, i) => [`F${i + 1}`, "still_present"]));
    const { decision, jobs } = simulate({
      codeReviews: [reviewed([defect(1)]), priorPass(still(1), [defect(2)]), priorPass(still(2), [defect(3)]), priorPass(still(3), [defect(4)]), priorPass(still(4))],
    });
    expect(decision.action).toMatchObject({ type: "supervise" });
    const reason = (decision.action as { supervise: { reason: string } }).supervise.reason;
    expect(reason).toContain("passes on this change: 6 (correctness 4, maintainability 1, security 1; sweep stopped at the 4-pass limit for correctness); 0 fixed, 0 dismissed, 4 new confirmed");
    expect(reason).toContain("not converging");
    expect(passesOf(jobs)).toHaveLength(4);
  });

  it("retries a pass that failed or did not cover every file, up to the sweep cap, before supervising", () => {
    // Regression: a live run found open-code-review's delegation excluding a
    // test file by its own default path filter (a transient, environment-level
    // problem, not a finding to adjudicate). The old code treated any unusable
    // pass as a final verdict and supervised on the very first one; an unusable
    // pass deserves the same retry budget a sweep continuation gets instead.
    for (const run of [
      { output: null, status: "failed" },
      reviewed([], { total_files: 3, reviewed_files: 2, skipped: [] }),
      reviewed([], { total_files: 3, reviewed_files: 3, skipped: [{ path: "pkg/timestamp/scheduler_test.go", reason: "too long" }] }),
    ]) {
      // nth() repeats the last scripted result, so every retry reproduces the
      // same unusable pass until the sweep cap gives up and hands it off.
      const { decision, jobs } = simulate({ codeReviews: [run] });
      expect(decision.action).toMatchObject({ type: "supervise" });
      expect(passesOf(jobs)).toHaveLength(MAX_SWEEP_PASSES);
    }
  });

  describe("graph reentry of Fix on a review failure", () => {
    const TIMER = { ...HANG, start_line: 120, end_line: 121, content: "trigger leaks the timer." };
    const reentered = (decisions: Array<{ action: { type: string } }>) => decisions.filter((d) => d.action.type === "reenter");

    it("reenters Fix itself in the first failing round, names the findings, and gives the implementer the confirmed findings", () => {
      const { decision, decisions, jobs, reenterDecisions } = simulate({
        graphReenters: {},
        codeReviews: [reviewed([HANG]), priorPass({ F1: "still_present" }), priorPass({ F1: "resolved" })],
      });
      expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
      expect(decisions.some((d) => d.action.type === "supervise")).toBe(false);
      expect(reenterDecisions).toBe(1);
      const [reentry] = reentered(decisions) as unknown as Array<{ action: { reenter: { stageId: string; reason: string; evidenceRefs?: string[] } } }>;
      expect(reentry!.action.reenter.stageId).toBe("fix");
      expect(reentry!.action.reenter.reason).toContain("confirmed 1 critical or high finding(s): I1 pkg/timestamp/scheduler.go:88-95 Close now waits forever");
      expect(reentry!.action.reenter.reason).toContain("review reentry 1 of 4");
      expect(reentry!.action.reenter.evidenceRefs).toHaveLength(1);
      // The same assignment the supervisor's reentry produces.
      const work = jobs.filter((j) => j.purpose === "work");
      expect(work).toHaveLength(2);
      const correction = assignment(work[1]);
      expect(correction).toContain("Code review of your previous change found 1 critical or high defect(s), each confirmed by an independent verifier:");
      expect(correction).toContain("I1 [open] pkg/timestamp/scheduler.go:88-95 (high, bug): Close now waits forever");
      expect(correction).toContain("pkg/timestamp/scheduler.go:7 `s.wait(ctx)`");
    });

    it("writes what each pass produced for Fix and at delivery, and never for a reviewer or in the pull request body", () => {
      const { decision, jobs } = simulate({
        graphReenters: {},
        codeReviews: [reviewed([HANG]), priorPass({ F1: "still_present" }), priorPass({ F1: "resolved" })],
      });
      expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
      const write = (j: JobSpec) => (j.input as { commands?: Array<{ id: string; argv: string[] }> }).commands?.find((c) => c.id === "issues-write");
      const written = jobs.flatMap((j, i) => {
        const c = write(j);
        if (c === undefined) return [];
        const passes = (JSON.parse(writtenJson(c.argv)!) as { reviewPasses?: Array<{ round: number; aspect: string; pass: number; new: { bug: number }; end?: string }> }).reviewPasses;
        return [{ passes, reviewerNext: jobs[i + 1]?.purpose === "review", markdown: c.argv.join("") }];
      });
      for (const w of written) if (w.reviewerNext) expect(w.passes).toBeUndefined();
      const listed = written.filter((w) => w.passes !== undefined);
      // Once when Fix starts again, once at delivery with the whole run.
      expect(listed).toHaveLength(2);
      expect(listed[0]!.passes!.filter((p) => p.aspect === "correctness")).toMatchObject([{ round: 1, pass: 1, new: { bug: 1 } }, { round: 1, pass: 2, new: { bug: 0 }, end: "dry" }]);
      expect(listed[1]!.passes!.filter((p) => p.round === 2 && p.aspect === "correctness")).toMatchObject([{ pass: 1, new: { bug: 0 }, end: "dry" }]);
      expect(listed[1]!.markdown).toContain("## Review passes");
      const deliver = jobs.flatMap((j) => (j.input as { commands?: Array<{ id: string; argv: string[] }> }).commands ?? []).find((c) => c.id === "deliver")!;
      expect(deliver.argv.join("")).not.toMatch(/Review passes|reviewPasses|by pass:/);
    });

    it("asks for the failure paths in the first implementation only, not in the correction", () => {
      const { jobs } = simulate({
        graphReenters: {},
        codeReviews: [reviewed([HANG]), priorPass({ F1: "still_present" }), priorPass({ F1: "resolved" })],
      });
      const work = jobs.filter((j) => j.purpose === "work");
      expect(work.map((j) => assignment(j).includes(FAILURE_PATHS_NOTE))).toEqual([true, false]);
      // The planner and the reviewers, which are read-only, are not asked to fix anything.
      expect(jobs.filter((j) => j.kind === "agent" && j.purpose !== "work").some((j) => assignment(j).includes(FAILURE_PATHS_NOTE))).toBe(false);
    });

    it("reenters again in round 2 when fewer findings are open than in round 1", () => {
      const { decision, decisions, reenterDecisions } = simulate({
        graphReenters: {},
        codeReviews: [reviewed([HANG, TIMER]), priorPass({ F1: "still_present", F2: "still_present" }), priorPass({ F1: "resolved", F2: "still_present" }), priorPass({ F1: "resolved", F2: "resolved" })],
      });
      expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
      expect(decisions.some((d) => d.action.type === "supervise")).toBe(false);
      expect(reenterDecisions).toBe(2);
      const reasons = reentered(decisions).map((d) => (d.action as unknown as { reenter: { reason: string } }).reenter.reason);
      expect(reasons[1]).toContain("round 2 confirmed 1 critical or high finding(s) (2 before the last correction)");
      expect(reasons[1]).toContain("review reentry 2 of 4");
    });

    it("hands round 2 to the supervisor when as many findings stay open as before", () => {
      const { decision, reenterDecisions } = simulate({
        graphReenters: {},
        codeReviews: [reviewed([HANG]), priorPass({ F1: "still_present" }), priorPass({ F1: "still_present" })],
      });
      expect(reenterDecisions).toBe(1);
      expect(decision.action).toMatchObject({ type: "supervise" });
      expect((decision.action as { supervise: { reason: string } }).supervise.reason).toContain("code review did not pass");
      // No design conflict is open: the handover offers no node, so Arbitrate (entered only on offer) cannot spend a visit on it.
      expect((decision.action as { supervise: { offers?: unknown } }).supervise.offers).toBeUndefined();
    });

    it("hands round 2 to the supervisor when it has more open findings than before", () => {
      const { decision, reenterDecisions } = simulate({
        graphReenters: {},
        codeReviews: [reviewed([HANG]), priorPass({ F1: "still_present" }), priorPass({ F1: "still_present" }, [TIMER]), priorPass({ F1: "still_present", F2: "still_present" })],
      });
      expect(reenterDecisions).toBe(1);
      expect(decision.action).toMatchObject({ type: "supervise" });
    });

    it("hands any disputed finding to the supervisor, even in the first round", () => {
      const { decision, reenterDecisions } = simulate({
        graphReenters: {},
        codeReviews: [reviewed([HANG, TIMER]), priorPass({ F1: "still_present", F2: "still_present" })],
        verifications: [
          verdicts(
            { finding: "F1", verdict: "refuted", quotes: [{ ...BOUNDED, text: "ctx, done := context.WithTimeout(ctx, time.Minute)" }] },
            { finding: "F2", verdict: "confirmed", quotes: [BOUNDED] },
          ),
          verdicts({ finding: "F1", verdict: "uncertain", reason: "the timeout may not cover wait" }, { finding: "F2", verdict: "confirmed", quotes: [BOUNDED] }),
        ],
        files: { "pkg/timestamp/scheduler.go": SCHEDULER },
      });
      expect(reenterDecisions).toBe(0);
      expect(decision.action).toMatchObject({ type: "supervise" });
      expect((decision.action as { supervise: { reason: string } }).supervise.reason).toContain("confirmed or disputed");
    });

    it("hands the failure to the supervisor once the review reentry cap is reached", () => {
      const { decision, reenterDecisions } = simulate({
        graphReenters: { maxReentries: 1 },
        codeReviews: [reviewed([HANG, TIMER]), priorPass({ F1: "still_present", F2: "still_present" }), priorPass({ F1: "resolved", F2: "still_present" })],
      });
      // Round 2 has fewer findings, but the one allowed reentry is spent.
      expect(reenterDecisions).toBe(1);
      expect(decision.action).toMatchObject({ type: "supervise" });
    });

    it("hands the next failure to the supervisor when the implementer returns the same candidate after a reentry", () => {
      const { decision, reenterDecisions } = simulate({
        graphReenters: { maxReentries: 4 },
        unchangedWork: [2],
        codeReviews: [reviewed([HANG]), priorPass({ F1: "still_present" }), priorPass({ F1: "still_present" })],
      });
      // One reentry; the correction changed nothing, so the same finding stays open: not converging, however far below the cap.
      expect(reenterDecisions).toBe(1);
      expect(decision.action).toMatchObject({ type: "supervise" });
    });

    it("allows one reentry under a cap of 1 and supervises the second failure even as the candidate changes", () => {
      const { decision, reenterDecisions } = simulate({
        graphReenters: { maxReentries: 1 },
        codeReviews: [reviewed([HANG, { ...HANG, start_line: 120, end_line: 121, content: "trigger leaks the timer." }]), priorPass({ F1: "still_present", F2: "still_present" }), priorPass({ F1: "resolved", F2: "still_present" })],
      });
      expect(reenterDecisions).toBe(1);
      expect(decision.action).toMatchObject({ type: "supervise" });
    });

    it("does not reenter at all when the profile's cap is 0", () => {
      const { decision, reenterDecisions } = simulate({ graphReenters: { maxReentries: 0 }, codeReviews: [reviewed([HANG]), priorPass({ F1: "still_present" })] });
      expect(reenterDecisions).toBe(0);
      expect(decision.action).toMatchObject({ type: "supervise" });
    });

    it("hands the failure to the supervisor when the corrections budget is nearly spent", () => {
      const { decision, reenterDecisions } = simulate({ graphReenters: {}, corrections: 1, codeReviews: [reviewed([HANG]), priorPass({ F1: "still_present" })] });
      expect(reenterDecisions).toBe(0);
      expect(decision.action).toMatchObject({ type: "supervise" });
    });

    it("keeps the supervisor for a review that failed for a reason other than confirmed findings", () => {
      // A confirmed finding exists, but the sweep pass never covered every file: not a known correction.
      const { decision, reenterDecisions } = simulate({
        graphReenters: {},
        codeReviews: [reviewed([HANG]), reviewed([], { total_files: 3, reviewed_files: 2, skipped: [] })],
      });
      expect(reenterDecisions).toBe(0);
      expect(decision.action).toMatchObject({ type: "supervise" });
    });

    it("counts reentries from evidence, so a resume does not reset the cap", () => {
      const { decision, reenterDecisions } = simulate({
        graphReenters: { maxReentries: 2 },
        resumeAfterFix: true,
        codeReviews: [reviewed([HANG, TIMER]), priorPass({ F1: "still_present", F2: "still_present" }), priorPass({ F1: "resolved", F2: "still_present" }), priorPass({ F1: "resolved", F2: "still_present" })],
      });
      expect(reenterDecisions).toBe(2);
      expect(decision.action).toMatchObject({ type: "supervise" });
    });
  });

  it("does not pass a code review that completed but left a finding unresolved", () => {
    const { decision } = simulate({ codeReviews: [reviewed([{ ...HANG, severity: undefined }])] });
    expect(decision.action).toMatchObject({ type: "supervise" });
  });

  it("recovers on a fresh retry after one unusable pass, without burning the whole sweep cap", () => {
    const { decision, jobs } = simulate({
      codeReviews: [reviewed([], { total_files: 3, reviewed_files: 2, skipped: [] }), reviewed()],
    });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(passesOf(jobs)).toHaveLength(2);
  });

  it("asks the supervisor when the environment check recorded no ocr path for the reviewer", () => {
    const { decision, jobs } = simulate({ ocrPath: null });
    expect(decision.action).toMatchObject({ type: "supervise", supervise: { reason: expect.stringContaining("no open-code-review path") } });
    expect(jobs.some((j) => j.stageId === "review")).toBe(false);
  });

  it("delivers with lower-severity code-review comments left for the maintainers", () => {
    const { decision, jobs } = simulate({ codeReviews: [reviewed([{ ...HANG, severity: "low" }])] });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(deliverArgs(jobs).body).toContain("no critical or high comments; 1 lower-severity comment(s) left for the reviewer.");
  });

  it("does not redraft an already-approved plan when the supervisor re-enters Fix, and fixes the confirmed findings with a new implementation pass", () => {
    const { decision, jobs } = simulate({
      reenter: 1,
      codeReviews: [reviewed([HANG]), priorPass({ F1: "still_present" }), priorPass({ F1: "resolved" })],
    });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const plans = jobs.filter((j) => j.purpose === "diagnostic" && j.kind === "agent" && j.stageId === "fix");
    const work = jobs.filter((j) => j.purpose === "work");
    // The plan is still right; nothing re-drafts it just because Fix was re-entered.
    expect(plans).toHaveLength(1);
    expect(work).toHaveLength(2);
    // The reentry asks the implementer's own session for a fresh pass, carrying
    // code review's confirmed findings, instead of a plan revision in between.
    expect(work[1]!.continueFrom).toBe(`op-${jobs.indexOf(work[0]!) + 1}`);
    const correction = assignment(work[1]);
    expect(correction).toContain("Code review of your previous change found 1 critical or high defect(s), each confirmed by an independent verifier:");
    expect(correction).toContain("I1 [open] pkg/timestamp/scheduler.go:88-95 (high, bug): Close now waits forever");
    expect(correction).toContain("pkg/timestamp/scheduler.go:7 `s.wait(ctx)`");
    expect(deliverArgs(jobs).body).toContain("no critical or high finding left open (1 fixed during review)");
    const passes = passesOf(jobs);
    expect(passes).toHaveLength(3);
    // The first pass on the new change owes F1 a status and is not a sweep.
    expect(assignment(passes[2])).toContain("- I1 (open) pkg/timestamp/scheduler.go:88-95");
    expect(assignment(passes[2])).not.toContain("An earlier pass");
  });

  it("hands the implementer the reviewer's latest still-present note verbatim, ahead of the original report", () => {
    const { decision, jobs } = simulate({
      reenter: 2,
      codeReviews: [reviewed([HANG]), notedPass("F1", "still_present", FIRST_NOTE), notedPass("F1", "still_present", LATEST_NOTE), notedPass("F1", "resolved", "bounded now")],
    });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const work = jobs.filter((j) => j.purpose === "work");
    expect(work).toHaveLength(3);
    const latest = assignment(work[2]);
    // The note the reviewer wrote on the candidate the implementer now holds, verbatim with its location, comes first.
    expect(latest).toMatch(/- I1 \[open\] Reviewer, latest pass on the current candidate \(ev-\d+\): still present — Partially fixed: Close now bounds its wait, but trigger still blocks on the action \(pkg\/timestamp\/scheduler\.go:101-104\)\./);
    expect(latest).toContain("Background, the original report (it describes an earlier revision, candidate d1; its line numbers and quotes may no longer match the code): pkg/timestamp/scheduler.go:88-95 (high, bug)");
    expect(latest.indexOf("scheduler.go:101-104")).toBeLessThan(latest.indexOf("scheduler.go:88-95"));
    expect(latest).not.toContain(FIRST_NOTE);
    // The candidate changed since the last pass, so no "changed nothing" note.
    expect(latest).not.toContain("Your last pass changed nothing");
  });

  it("tells the implementer plainly that its last pass changed nothing while the reviewer still reports the finding", () => {
    const { decision, jobs } = simulate({
      reenter: 3,
      unchangedWork: [3],
      codeReviews: [reviewed([HANG]), notedPass("F1", "still_present", FIRST_NOTE), notedPass("F1", "still_present", LATEST_NOTE), notedPass("F1", "resolved", "bounded now")],
    });
    // Live run 4c70ff66-dd9 (gens 12 and 14): the implementer answered the
    // same stale feedback with "already fixed, made no change", the candidate
    // stayed byte-identical, and review kept the finding open.
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const work = jobs.filter((j) => j.purpose === "work");
    expect(work).toHaveLength(4);
    // The third pass changed something earlier (d1 -> d2), so its feedback carries no such line.
    expect(assignment(work[2])).not.toContain("Your last pass changed nothing");
    const after = assignment(work[3]);
    expect(after).toContain(
      "- Your last pass changed nothing: the candidate is byte-identical (digest d2) to the code the reviewer re-checked. The reviewer re-checked the current code and still reports I1 as present",
    );
    expect(after.indexOf("Your last pass changed nothing")).toBeLessThan(after.indexOf(LATEST_NOTE));
    expect(after).toContain(`I1 [open] Reviewer, latest pass on the current candidate`);
    expect(after).toContain(LATEST_NOTE);
    // The feedback is not the previous pass's verbatim.
    const feedback = (a: string) => a.slice(a.indexOf("Your last change did not pass"), a.indexOf("Implement the fix"));
    expect(feedback(after)).not.toBe(feedback(assignment(work[2])));
  });

  it("hands the planner a long issue whole, with its latest maintainer answer", () => {
    const answer = "Maintainer answer: keep the action running and warn once.";
    const { decision, jobs } = simulate({
      issueBody: `Backups longer than five minutes are reported as action timed out.\n${"log line\n".repeat(4_000)}`,
      comments: [
        { author: "reporter", createdAt: "2026-09-01", body: "Maybe cancel it at five minutes?" },
        { author: "maintainer", createdAt: "2026-09-02", body: answer },
      ],
    });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const job = jobs.find((j) => j.purpose === "diagnostic" && j.kind === "agent")!;
    const assignment = (job.input as { assignment: string }).assignment;
    expect(assignment.length).toBeGreaterThan(36_000);
    expect(assignment).toContain(answer);
    expect(assignment).not.toContain("truncated");
  });

  it("stops before any agent when the issue snapshot cannot be handed over whole", () => {
    const incomplete = simulate({ commentsComplete: false });
    expect(incomplete.decision.action).toMatchObject({ type: "stop", stop: { reason: "incompatible task", blocker: expect.stringContaining("more comments than the run fetched") } });
    expect(incomplete.jobs.filter((j) => j.kind === "agent")).toEqual([]);

    const huge = simulate({ issueBody: "x".repeat(MAX_SNAPSHOT_CHARS + 1) });
    expect(huge.decision.action).toMatchObject({ type: "stop", stop: { reason: "incompatible task", blocker: expect.stringContaining(`more than the ${MAX_SNAPSHOT_CHARS}`) } });
    expect(huge.jobs.filter((j) => j.kind === "agent")).toEqual([]);
  });

  // docs/design-run-convergence.md §6 item 7. The real run this design is
  // named for (a23b53b8-5df, fixing apache/skywalking#14075, shipped as
  // apache/skywalking-banyandb#1383) issued zero receipts across 45
  // generations: the working-tree diff was unchanged from about generation
  // 12 on, the plan reviewer approved 19 passes in a row from generation 22,
  // yet every reentry and resume re-earned all seven Fix requirements from
  // scratch because freshness was generation-scoped, not candidate-scoped.
  // (That run's own durable state no longer exists to replay verbatim — the
  // directory was later recycled for unrelated work — so this reconstructs
  // its documented shape: one clean plan/review/implement/RED/GREEN/build
  // pass, surviving a resume exactly as the real fix would have.)
  it("accepts Fix as soon as all seven requirements hold for one candidate, and survives a resume without re-earning them", () => {
    const { decision, jobs, receipts } = simulate({ resumeAfterFix: true });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    // One pass earns every Fix requirement: no repeated planning or
    // rechecking, unlike the live run's 45 generations and 0 receipts.
    expect(jobs.filter((j) => j.purpose === "diagnostic" && j.kind === "agent" && j.resultSchema !== "issue-acceptance-v1")).toHaveLength(1);
    expect(jobs.filter((j) => j.purpose === "work")).toHaveLength(1);
    expect(jobs.filter((j) => j.checkout?.from === "candidate" && j.purpose === "check")).toHaveLength(2);
    const fixReceipts = receipts.filter((r) => r.stageId === "fix" && r.valid);
    expect(fixReceipts.map((r) => r.requirementId).sort()).toEqual(
      ["builds", "changelog-entry", "decisions-recorded", "in-scope", "passes", "reproduces"].sort(),
    );
  });

  it("stops on a failed delivery, and tries it again after a resume", () => {
    const delivers = (jobs: JobSpec[]) => jobs.filter((j) => (j.input as { commands?: Array<{ id: string }> }).commands?.[0]?.id === COMMAND.deliver);
    const failed = simulate({ failDeliveries: 1 });
    expect(failed.decision.action).toMatchObject({ type: "stop", stop: { reason: "delivery failed" } });
    expect(delivers(failed.jobs)).toHaveLength(1);
    const resumed = simulate({ failDeliveries: 1, resumeAfterFailedDelivery: true });
    expect(resumed.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(delivers(resumed.jobs)).toHaveLength(2);
    // A delivery that fails again after the resume stops the run: no loop.
    const again = simulate({ failDeliveries: 2, resumeAfterFailedDelivery: true });
    expect(again.decision.action).toMatchObject({ type: "stop", stop: { reason: "delivery failed", retryable: true } });
    expect(delivers(again.jobs)).toHaveLength(2);
  });

  it("reviews and delivers with the latest valid decision record when a later work run carries none (#191)", () => {
    const { decision, jobs, evidence } = simulate({ supervisorWorkAfterFix: true });
    // The free-form work run is the latest work run in the evidence...
    const work = evidence.filter((e) => (e.payload as { producer?: { purpose?: string } }).producer?.purpose === "work");
    expect(work.at(-1)?.resultSchema).toBeUndefined();
    expect((work.at(-1)?.payload as { codingAgent: { output: unknown } }).codingAgent.output).toBeNull();
    // ...and neither review nor delivery reads it as the implementer's answer.
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(jobs.some((j) => j.stageId === "review" && j.purpose === "review")).toBe(true);
    expect(deliverArgs(jobs).body).toContain(`- ${TEST} in \`./pkg/timestamp\` fails by assertion on base-sha`);
  });

  it("asks the implementer to record its decisions again when a supervisor's repair changed the candidate (live run hub-f1a4ff6e)", () => {
    const { decision, jobs, evidence } = simulate({ supervisorRepairBeforeChecks: true, corrections: 0 });
    // The graph re-dispatches the implementer, bound to the decision-record contract, and that is not a correction: none were left.
    const passes = jobs.filter((j) => j.stageId === "fix" && j.purpose === "work");
    expect(passes).toHaveLength(2);
    expect(passes[1]).toMatchObject({ resultSchema: "decision-record-v2", instruction: "Implement the fix" });
    expect(assignment(passes[1])).toContain("Recovery work changed the files after your last decision record");
    // Its answer is a contract-bound record on the current candidate, so decisions-recorded passes and the run finishes.
    expect(decision.action, JSON.stringify(decision.action).slice(0, 600)).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(evidence.filter((e) => e.resultSchema === "decision-record-v2" && (e.payload as { producer?: { purpose?: string } }).producer?.purpose === "work")).toHaveLength(2);
  });

  it("says what is missing when only free-form work ran on the candidate, and where the last record is", () => {
    const work = (ref: string, digest: string, output: unknown, resultSchema?: string): EvidenceRecord => ({
      ref,
      kind: "other",
      generation: 1,
      candidateDigest: digest,
      ...(resultSchema !== undefined ? { resultSchema } : {}),
      payload: { codingAgent: { harness: "claude-code", status: "completed", output }, producer: { operationId: ref, stageId: "fix", purpose: "work", readOnly: false, kind: "agent" } },
    });
    const earlier = work("ev-g1-41", "d1", PLAN, "decision-record-v2");
    const free = work("ev-g3-87", "d2", null);
    const result = validatorById("decisions-recorded")!.evaluate({ requirementId: "decisions-recorded", statement: "s", evidence: [free], history: [earlier], candidateDigest: "d2", config: BANYANDB }) as { status: string; reason: string };
    expect(result.status).toBe("inconclusive");
    expect(result.reason).not.toContain("not an object");
    expect(result.reason).toContain("no implementer decision record for the current change");
    expect(result.reason).toContain("resultSchema decision-record-v2");
    expect(result.reason).toContain("ev-g1-41");
    // Once the implementer answers on the current candidate the requirement judges that record.
    const confirmed = work("ev-g4-1", "d2", PLAN, "decision-record-v2");
    const again = validatorById("decisions-recorded")!.evaluate({ requirementId: "decisions-recorded", statement: "s", evidence: [free, confirmed], history: [earlier], candidateDigest: "d2", config: BANYANDB }) as { status: string; reason: string };
    expect(again.status).toBe("passed");
  });

  it("picks the latest valid decision record, and reports a problem rather than a record when none is valid (#191)", () => {
    const run = (output: unknown, resultSchema?: string): EvidenceRecord => ({
      ref: "ev-1",
      kind: "other",
      generation: 1,
      ...(resultSchema !== undefined ? { resultSchema } : {}),
      payload: { codingAgent: { harness: "claude-code", status: "completed", output }, producer: { operationId: "op-1", stageId: "fix", purpose: "work", readOnly: false, kind: "agent" } },
    });
    expect(latestImplementerRecord([run(null)])).toBeUndefined();
    expect(implementerRecord([run(null)]).problem).toMatch(/no implementer decision record/);
    // A later free-form run is skipped; a later contract-bound invalid one is the problem.
    expect(implementerRecord([run(PLAN), run(null)]).record).toBeDefined();
    expect(implementerRecord([run(PLAN), run(null, "decision-record-v2")]).record).toBeUndefined();
    expect(latestImplementerRecord([run(PLAN), run(null, "decision-record-v2")])).toBeDefined();
  });

  it("reviews and delivers the accepted fix after a resume", () => {
    const { decision, jobs } = simulate({ resumeAfterFix: true });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(jobs.filter((j) => j.purpose === "diagnostic" && j.kind === "agent" && j.resultSchema !== "issue-acceptance-v1")).toHaveLength(1);
    const codeReview = jobs.find((j) => j.stageId === "review" && j.purpose === "review")!;
    expect(codeReview).toMatchObject({ kind: "agent", readOnly: true, input: { harness: "codex" } });
    expect(deliverArgs(jobs).body).toContain(`- ${TEST} in \`./pkg/timestamp\` fails by assertion on base-sha`);
  });

  const candidateJobs = (jobs: JobSpec[]) => jobs.filter((j) => j.checkout?.from === "candidate" && j.purpose === "check");
  const jobTier = (job: JobSpec) => ((job.input as { commands: Array<{ id: string }> }).commands.some((c) => c.id === COMMAND.regression) ? "cheap" : "full");
  const ranIds = (job: JobSpec) => (job.input as { commands: Array<{ id: string }> }).commands.map((c) => c.id);

  it("returns a failing check's output to the implementer, who continues its session", () => {
    const { decision, jobs } = simulate({
      candidate: [{ ["lint"]: { exitCode: 2, stderr: "scheduler.go:12: unused variable" } }, {}],
    });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const work = jobs.filter((j) => j.purpose === "work");
    expect(work).toHaveLength(2);
    const correction = (work[1]!.input as { assignment: string }).assignment;
    expect(correction).toContain("lint exited 2");
    expect(correction).toContain("scheduler.go:12: unused variable");
    expect(work[0]!.continueFrom).toBe("op-6");
    expect(work[1]!.continueFrom).toBe("op-7");
    // The cheap tier failed, so the first round never reached the full tier; the corrected change runs both.
    expect(candidateJobs(jobs).map(jobTier)).toEqual(["cheap", "cheap", "full"]);
  });

  describe("checks that failed before a resume (#154)", () => {
    // One per round of checks: the cheap job, which opens it.
    const checks = (jobs: JobSpec[]) => candidateJobs(jobs).filter((j) => jobTier(j) === "cheap");
    const baseRuns = (jobs: JobSpec[]) => jobs.filter((j) => j.checkout?.from === "base");
    const lintFails = { ["lint"]: { exitCode: 2, stderr: "no space left on device" } };
    const blocked = { exitCode: 2, report: events({ ImportPath: "p [p.test]", Action: "build-fail" }) };

    it("runs the candidate checks again after a resume instead of correcting the implementer", () => {
      const { decision, jobs } = simulate({ candidate: [lintFails, {}], resumeAfterCandidate: 1 });
      expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
      expect(jobs.filter((j) => j.purpose === "work")).toHaveLength(1);
      expect(checks(jobs)).toHaveLength(2);
    });

    it("keeps checks that passed across a resume, running nothing again", () => {
      const { decision, jobs } = simulate({ resumeAfterCandidate: 1 });
      expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
      expect(jobs.filter((j) => j.purpose === "work")).toHaveLength(1);
      expect(checks(jobs)).toHaveLength(1);
    });

    it("corrects the implementer when the checks fail again after the resume", () => {
      const { decision, jobs } = simulate({ candidate: [lintFails, lintFails, {}], resumeAfterCandidate: 1 });
      expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
      expect(checks(jobs)).toHaveLength(3);
      const work = jobs.filter((j) => j.purpose === "work");
      expect(work).toHaveLength(2);
      expect(assignment(work[1])).toContain("lint exited 2");
      // The correction came after the re-run, not before it.
      expect(jobs.indexOf(work[1]!)).toBeGreaterThan(jobs.indexOf(checks(jobs)[1]!));
    });

    it("runs a RED that could not build before the resume again, instead of asking for a revert patch", () => {
      const { decision, jobs } = simulate({ reds: [blocked, { exitCode: 1, report: FAILED }], resumeAfterRed: 1 });
      expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
      expect(jobs.filter((j) => j.purpose === "work")).toHaveLength(1);
      expect(baseRuns(jobs)).toHaveLength(2);
    });

    it("runs a RED that timed out or never started before the resume again", () => {
      for (const failure of [{ exitCode: 1, timedOut: true }, { exitCode: 1, aborted: true }, { exitCode: 1, spawnError: "ENOSPC" }, { exitCode: 1, report: "" }] as CommandResult[]) {
        const { decision, jobs } = simulate({ reds: [failure, { exitCode: 1, report: FAILED }], resumeAfterRed: 1 });
        expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
        expect(jobs.filter((j) => j.purpose === "work")).toHaveLength(1);
        expect(baseRuns(jobs)).toHaveLength(2);
      }
    });

    it("runs a reverted RED that never ran before the resume again", () => {
      const withPatch: DecisionRecord = { ...PLAN, revertPatch: "diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1 +1 @@\n-old\n+new\n" };
      const { decision, jobs } = simulate({
        implement: [withPatch],
        red: blocked,
        revertedReds: [{ exitCode: 1, timedOut: true }, { exitCode: 1, report: FAILED }],
        resumeAfterReverted: 1,
      });
      expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
      expect(jobs.filter((j) => (j.checkout as { revertPatch?: string } | undefined)?.revertPatch !== undefined).length).toBeGreaterThanOrEqual(2);
    });

    it("asks for a revert patch when RED cannot build after the resume either", () => {
      const { jobs } = simulate({ reds: [blocked], resumeAfterRed: 1 });
      expect(baseRuns(jobs).length).toBeGreaterThanOrEqual(2);
      expect(assignment(jobs.filter((j) => j.purpose === "work")[1])).toContain("revertPatch");
    });
  });


  describe("two-tier candidate checks (#173)", () => {
    const buildFails = { build: { exitCode: 2, stderr: "undefined: warnAction" } };
    const lintFailsNow = { lint: { exitCode: 2, stderr: "scheduler.go:12: unused variable" } };

    it("declares no license-check in the banyandb profile: make check runs it", () => {
      const ids = (BANYANDB as { commands: Array<{ id: string }> }).commands.map((c) => c.id);
      expect(ids).toEqual(["test-ci", "build", "lint", "check"]);
      const statement = createGraph().describe(BANYANDB).requirements.find((r) => r.id === "builds")!.statement;
      expect(statement).not.toContain("make license-check");
      expect(statement).toContain("make check (which includes license-check and check-format)");
    });

    it("declares the cheap and full tiers, and rejects an unknown one", () => {
      const tiers = Object.fromEntries((BANYANDB as { commands: Array<{ id: string; tier?: string }> }).commands.map((c) => [c.id, c.tier ?? "full"]));
      expect(tiers).toEqual({ "test-ci": "cheap", build: "full", lint: "cheap", check: "full" });
      const bad = structuredClone(BANYANDB) as { commands: Array<{ tier?: string }> };
      bad.commands[0]!.tier = "fast";
      expect(() => parseProfile(bad)).toThrow(/commands\[0\]\.tier must be cheap, full or final/);
    });

    it("dispatches no full-tier command when the cheap tier fails, and corrects the implementer with that evidence", () => {
      const { decision, jobs } = simulate({ candidate: [lintFailsNow, {}] });
      expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
      const rounds = candidateJobs(jobs);
      // Round 1: the cheap job only; the correction follows it directly.
      expect(ranIds(rounds[0]!)).toEqual(["changes-diff", "regression", "test-ci", "lint"]);
      const afterFirst = jobs.slice(jobs.indexOf(rounds[0]!) + 1);
      expect(afterFirst[0]).toMatchObject({ purpose: "work" });
      expect(afterFirst.slice(0, 1).some((j) => j.checkout !== undefined)).toBe(false);
      const correction = assignment(afterFirst[0]);
      expect(correction).toContain("lint exited 2");
      expect(correction).toContain("scheduler.go:12: unused variable");
      expect(correction).toContain("the full checks (build, check) did not run");
      // The failing round cost no RED or full-tier job.
      expect(jobs.slice(0, jobs.indexOf(afterFirst[0]!)).filter((j) => j.checkout?.from === "base")).toHaveLength(0);
      const full = rounds.filter((j) => jobTier(j) === "full").flatMap(ranIds);
      expect(full).toEqual(["build", "check"]);
      expect(jobs.filter((j) => j.purpose === "work")).toHaveLength(2);
    });

    it("runs the full tier only after the cheap tier passed, and a full-tier failure corrects the implementer", () => {
      const { decision, jobs } = simulate({ candidate: [buildFails, {}] });
      expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
      expect(candidateJobs(jobs).map(jobTier)).toEqual(["cheap", "full", "cheap", "full"]);
      const work = jobs.filter((j) => j.purpose === "work");
      expect(work).toHaveLength(2);
      expect(assignment(work[1])).toContain("build exited 2");
      expect(assignment(work[1])).toContain("undefined: warnAction");
    });

    it("does not accept Fix before both tiers passed on the same candidate digest", () => {
      const { decision, evidence, receipts } = simulate({ candidate: [buildFails, {}] });
      expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
      const digestOf = (id: string) => evidence.filter((e) => (e.payload as { command?: { id?: string } }).command?.id === id && (e.payload as { checkout?: { from?: string } }).checkout?.from === "candidate").map((e) => e.candidateDigest);
      // The first digest's full tier failed; the receipt for builds is bound to the corrected digest, where every command ran.
      const builds = receipts.filter((r) => r.requirementId === "builds" && r.valid);
      expect(builds).toHaveLength(1);
      for (const id of ["regression", "test-ci", "lint", "build", "check"]) expect(digestOf(id)).toContain(builds[0]!.candidateDigest);
      expect(digestOf("build").length).toBe(2);
    });

    it("does not count a command that did not run as passed", () => {
      const evidence = candidateEvidenceFor(["regression", "test-ci", "lint"]);
      const builds = validatorById("build-checks")!.evaluate({ requirementId: "builds", statement: "s", evidence, candidateDigest: "d1", config: BANYANDB });
      expect(builds).toMatchObject({ status: "failed" });
      expect(builds.reason).toContain("build did not run");
      expect(builds.reason).toContain("check did not run");
      const full = candidateEvidenceFor(["regression", "test-ci", "lint", "build", "check"]);
      expect(validatorById("build-checks")!.evaluate({ requirementId: "builds", statement: "s", evidence: full, candidateDigest: "d1", config: BANYANDB })).toMatchObject({ status: "passed" });
      // A full tier earned on another digest does not stand for this one.
      const other = [...candidateEvidenceFor(["regression", "test-ci", "lint"]), ...candidateEvidenceFor(["build", "check"], "d0")];
      expect(validatorById("build-checks")!.evaluate({ requirementId: "builds", statement: "s", evidence: other, candidateDigest: "d1", config: BANYANDB })).toMatchObject({ status: "failed" });
    });

    it("runs a cheap tier that failed before a resume again, and then the full tier", () => {
      const { decision, jobs } = simulate({ candidate: [lintFailsNow, {}], resumeAfterCandidate: 1 });
      expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
      expect(jobs.filter((j) => j.purpose === "work")).toHaveLength(1);
      expect(candidateJobs(jobs).map(jobTier)).toEqual(["cheap", "cheap", "full"]);
    });

    it("runs a full tier that failed before a resume again, instead of correcting the implementer", () => {
      const { decision, jobs } = simulate({ fullChecks: [buildFails, {}], resumeAfterFullChecks: 1 });
      expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
      expect(jobs.filter((j) => j.purpose === "work")).toHaveLength(1);
      // The cheap tier passed and stays valid across the resume: only the full tier runs again.
      expect(candidateJobs(jobs).map(jobTier)).toEqual(["cheap", "full", "full"]);
    });

    it("corrects the implementer when the full tier fails again after the resume", () => {
      const { jobs } = simulate({ fullChecks: [buildFails, buildFails, {}], resumeAfterFullChecks: 1 });
      expect(candidateJobs(jobs).map(jobTier).slice(0, 3)).toEqual(["cheap", "full", "full"]);
      const work = jobs.filter((j) => j.purpose === "work");
      expect(work.length).toBeGreaterThanOrEqual(2);
      expect(jobs.indexOf(work[1]!)).toBeGreaterThan(jobs.indexOf(candidateJobs(jobs)[2]!));
    });

    it("lists the self-check commands in the implementer assignment, and asks for a report of what ran", () => {
      const { jobs } = simulate({});
      const first = assignment(jobs.find((j) => j.purpose === "work"));
      const selfCheck = (BANYANDB as { implementation: { selfCheck: string[] } }).implementation.selfCheck;
      expect(selfCheck.length).toBeGreaterThan(0);
      for (const command of selfCheck) expect(first).toContain(`\`${command}\``);
      expect(first).toContain(`the regression test (${TEST}`);
      expect(first).toContain("Before you return status ready, run these yourself");
      expect(first).toContain("selfChecks");
      // A profile without selfCheck adds no such line.
      const plain = structuredClone(BANYANDB) as { implementation: { selfCheck?: string[] } };
      delete plain.implementation.selfCheck;
      expect(implementInstruction(parseProfile(plain), { issue: 1, plan: PLAN })).not.toContain("Before you return status ready");
    });

    it("dispatches the full tier when a passes command (test-ci) belongs to it, and accepts Fix once it passes", () => {
      const profile = structuredClone(BANYANDB) as { commands: Array<{ id: string; tier?: string }> };
      for (const c of profile.commands) c.tier = c.id === "lint" ? "cheap" : "full";
      const { decision, jobs, receipts } = simulate({ profile });
      expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
      const rounds = candidateJobs(jobs);
      expect(rounds.map(jobTier)).toEqual(["cheap", "full"]);
      expect(ranIds(rounds[0]!)).toEqual(["changes-diff", "regression", "lint"]);
      expect(ranIds(rounds[1]!)).toEqual(["test-ci", "build", "check"]);
      // No correction was spent waiting for evidence that had not been asked for yet.
      expect(jobs.filter((j) => j.purpose === "work")).toHaveLength(1);
      const valid = receipts.filter((r) => r.stageId === "fix" && r.valid).map((r) => r.requirementId);
      expect(valid).toEqual(expect.arrayContaining(["passes", "builds"]));
    });

    it("corrects the implementer when that full-tier test-ci fails", () => {
      const profile = structuredClone(BANYANDB) as { commands: Array<{ id: string; tier?: string }> };
      for (const c of profile.commands) c.tier = c.id === "lint" ? "cheap" : "full";
      const { decision, jobs } = simulate({ profile, candidate: [{ "test-ci": { exitCode: 2, stderr: "FAIL pkg/timestamp" } }, {}] });
      expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
      const work = jobs.filter((j) => j.purpose === "work");
      expect(work).toHaveLength(2);
      expect(assignment(work[1])).toContain("test-ci exited 2");
    });

    it("does not dispatch the full tier when GREEN exits 0 without running the named test, and corrects the implementer", () => {
      const { decision, jobs } = simulate({ candidate: [{ [COMMAND.regression]: { exitCode: 0, report: "" } }, {}] });
      expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
      const rounds = candidateJobs(jobs);
      expect(rounds.map(jobTier)).toEqual(["cheap", "cheap", "full"]);
      const work = jobs.filter((j) => j.purpose === "work");
      expect(work).toHaveLength(2);
      // The correction follows the first cheap job directly: no RED, no full tier in between.
      expect(jobs.indexOf(work[1]!)).toBe(jobs.indexOf(rounds[0]!) + 1);
      expect(assignment(work[1])).toContain("does not pass on the change");
    });

    it("runs every check in one job when a profile declares no cheap command", () => {
      const flat = structuredClone(BANYANDB) as { commands: Array<{ tier?: string }> };
      for (const c of flat.commands) delete c.tier;
      const profile = parseProfile(flat);
      expect(candidateCommands(profile, PLAN.test!).map((c) => c.id)).toEqual(["changes-diff", "regression", "test-ci", "build", "lint", "check"]);
    });
  });

  it("fails a change that make check reformats, even when the command exits 0", () => {
    const { jobs } = simulate({ candidateMutations: [["pkg/timestamp/scheduler.go"], []] });
    const correction = (jobs.filter((j) => j.purpose === "work")[1]!.input as { assignment: string }).assignment;
    expect(correction).toContain("the checks in the candidate checkout that ran regression left files changed: pkg/timestamp/scheduler.go");
    expect(correction.match(/checkout left pkg\/timestamp\/scheduler\.go changed/g)).toHaveLength(1);
  });

  it("shows the implementer why the regression test did not run", () => {
    const usage = events(
      { Action: "start", Package: "p" },
      { Action: "output", Package: "p", Output: '{"level":"info","message":"maxprocs: Leaving GOMAXPROCS=32"}\n' },
      { Action: "output", Package: "p", Output: "flag provided but not defined: -ginkgo.focus\n" },
      { Action: "output", Package: "p", Output: "Usage of /tmp/go-build1/b001/timestamp.test:\n" },
      { Action: "output", Package: "p", Output: "  -test.bench regexp\n" },
      { Action: "output", Package: "p", Output: "    \trun only benchmarks matching regexp\n" },
      { Action: "fail", Package: "p" },
    );
    const { jobs } = simulate({ candidate: [{ [COMMAND.regression]: { exitCode: 1, report: usage } }, {}] });
    const correction = (jobs.filter((j) => j.purpose === "work")[1]!.input as { assignment: string }).assignment;
    expect(correction).toContain("regression exited 1 in the candidate checkout:\nflag provided but not defined: -ginkgo.focus");
    expect(correction).not.toContain("-test.bench");
    expect(correction).not.toContain("maxprocs");
  });

  it("asks for a patch reverting the fix when RED cannot build on the base, instead of a generic correction", () => {
    const { jobs } = simulate({ red: { exitCode: 2, report: events({ ImportPath: "p [p.test]", Action: "build-fail" }) } });
    const ask = (jobs.filter((j) => j.purpose === "work")[1]!.input as { assignment: string }).assignment;
    expect(ask).toContain("RED could not build");
    expect(ask).toContain("revertPatch");
  });

  it("hands an unbuildable RED to the supervisor once the implementer never supplies a working revert patch", () => {
    const { decision } = simulate({ red: { exitCode: 2, report: events({ ImportPath: "p [p.test]", Action: "build-fail" }) } });
    expect(decision.action.type).toBe("supervise");
  });

  it("retries RED against the candidate with the implementer's own patch reverted, and accepts it once it fails by assertion", () => {
    const withPatch: DecisionRecord = {
      ...PLAN,
      revertPatch: "diff --git a/pkg/timestamp/scheduler.go b/pkg/timestamp/scheduler.go\n--- a/pkg/timestamp/scheduler.go\n+++ b/pkg/timestamp/scheduler.go\n@@ -1 +1 @@\n-old\n+new\n",
    };
    const { decision, jobs, receipts } = simulate({
      red: { exitCode: 2, report: events({ ImportPath: "p [p.test]", Action: "build-fail" }) },
      implement: [undefined, withPatch],
      redReverted: { exitCode: 1, report: FAILED },
    });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const reverted = jobs.find((j) => j.checkout?.from === "candidate" && j.checkout.revertPatch !== undefined);
    expect(reverted).toBeDefined();
    expect(receipts.some((r) => r.stageId === "fix" && r.requirementId === "reproduces" && r.valid)).toBe(true);
  });

  it("asks for a fresh revert patch when the recorded one no longer applies, instead of failing the executor", () => {
    const patch = (marker: string) => `diff --git a/pkg/timestamp/scheduler.go b/pkg/timestamp/scheduler.go\n--- a/pkg/timestamp/scheduler.go\n+++ b/pkg/timestamp/scheduler.go\n@@ -1 +1 @@\n-${marker}\n+new\n`;
    const stale: DecisionRecord = { ...PLAN, revertPatch: patch("stale") };
    const fresh: DecisionRecord = { ...PLAN, revertPatch: patch("fresh") };
    const { decision, jobs, receipts } = simulate({
      red: { exitCode: 2, report: events({ ImportPath: "p [p.test]", Action: "build-fail" }) },
      implement: [undefined, stale, fresh],
      revertApplies: (p) => p === fresh.revertPatch,
    });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    // The stale patch was tried once, then never again; the fresh one was tried.
    const tried = jobs.filter((j) => j.checkout?.from === "candidate" && j.checkout.revertPatch !== undefined).map((j) => (j.checkout as { revertPatch: string }).revertPatch);
    expect(tried).toEqual([stale.revertPatch, fresh.revertPatch]);
    const ask = (jobs.filter((j) => j.purpose === "work")[2]!.input as { assignment: string }).assignment;
    expect(ask).toContain("Your earlier revertPatch cannot be used");
    expect(ask).toContain("does not apply");
    expect(receipts.some((r) => r.stageId === "fix" && r.requirementId === "reproduces" && r.valid)).toBe(true);
  });

  describe("a revert patch written to a file, not retyped into the record (hub run hub-11943f77)", () => {
    // The implementer checked `checked` with git apply -R --check; the record's hand-typed copy changed one word of the trailing context.
    const hunk = (word: string) => `@@ -1,3 +1,3 @@\n func readGroup() {\n-\tbuffer()\n+\tsend()\n }\n // sendSpanBatch: the frame is reserved before it is ${word}\n`;
    const checked = `--- a/banyand/query/processor_trace_span.go\n+++ b/banyand/query/processor_trace_span.go\n${hunk("built")}`;
    const retyped = checked.replace("built", "allocated");
    const buildFailed = { exitCode: 2, report: events({ ImportPath: "p [p.test]", Action: "build-fail" }) };
    const revertJobs = (jobs: JobSpec[]) => jobs.map((j) => (j.checkout as { revertPatch?: string } | undefined)?.revertPatch).filter((p) => p !== undefined);
    const reads = (jobs: JobSpec[]) => jobs.filter((j) => (j.input as { commands?: Array<{ id: string }> } | undefined)?.commands?.[0]?.id === "revert-patch-read");

    it("a retyped copy of the checked patch does not apply, and costs a correction (the failure this replaces)", () => {
      const { jobs } = simulate({
        red: buildFailed,
        implement: [undefined, { ...PLAN, revertPatch: retyped }, { ...PLAN, revertPatch: checked }],
        unchangedWork: [3],
        revertApplies: (p) => p === checked,
      });
      expect(revertJobs(jobs)).toEqual([retyped, checked]);
      expect(jobs.filter((j) => j.purpose === "work")).toHaveLength(3);
    });

    it("asks for the patch as a file, reads the file back, and runs RED on exactly its bytes", () => {
      const { decision, jobs, receipts } = simulate({
        red: buildFailed,
        implement: [undefined, { ...PLAN, revertPatch: ".graphloom/revert.patch" }],
        revertPatchFiles: [undefined, checked],
        revertApplies: (p) => p === checked,
        redReverted: { exitCode: 1, report: FAILED },
      });
      expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
      const ask = (jobs.filter((j) => j.purpose === "work")[1]!.input as { assignment: string }).assignment;
      expect(ask).toContain("git apply -R --check .graphloom/revert.patch");
      expect(ask).toContain('set "revertPatch" to exactly ".graphloom/revert.patch"');
      // One read after the implementer's run; RED applied the file's bytes, once, and no correction was spent on the patch.
      expect(reads(jobs)).toHaveLength(1);
      expect(revertJobs(jobs)).toEqual([checked]);
      expect(jobs.filter((j) => j.purpose === "work")).toHaveLength(2);
      expect(receipts.some((r) => r.stageId === "fix" && r.requirementId === "reproduces" && r.valid)).toBe(true);
    });

    it("asks again, saying why, when the record names the file but the worktree has none", () => {
      const { decision, jobs, receipts } = simulate({
        red: buildFailed,
        implement: [undefined, { ...PLAN, revertPatch: ".graphloom/revert.patch" }, { ...PLAN, revertPatch: ".graphloom/revert.patch" }],
        unchangedWork: [3],
        revertPatchFiles: [undefined, undefined, checked],
        redReverted: { exitCode: 1, report: FAILED },
      });
      expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
      const again = (jobs.filter((j) => j.purpose === "work")[2]!.input as { assignment: string }).assignment;
      expect(again).toContain("names .graphloom/revert.patch as its revertPatch, but that file is missing or empty");
      expect(reads(jobs)).toHaveLength(2);
      expect(revertJobs(jobs)).toEqual([checked]);
      expect(receipts.some((r) => r.stageId === "fix" && r.requirementId === "reproduces" && r.valid)).toBe(true);
    });

    it("runs RED again when the implementer rewrites the file on an unchanged candidate", () => {
      const first = checked.replace("send()", "sendAll()");
      const { decision, jobs } = simulate({
        red: buildFailed,
        implement: [undefined, { ...PLAN, revertPatch: ".graphloom/revert.patch" }, { ...PLAN, revertPatch: ".graphloom/revert.patch" }],
        unchangedWork: [3],
        revertPatchFiles: [undefined, first, checked],
        // The first patch leaves the test passing: RED is not shown, and the implementer is asked again.
        revertedReds: [{ exitCode: 0, report: PASSED }, { exitCode: 1, report: FAILED }],
      });
      expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
      expect(revertJobs(jobs)).toEqual([first, checked]);
    });
  });

  describe("a change that adds a package, reproduced with a revert patch (hub run hub-9b7f061d)", () => {
    // The change adds a new package with its test: the base commit cannot build the test, so RED reverts one rule in a file new in the change.
    const hunk = "@@ -1,2 +1,3 @@\n func Aggregate() {\n+\tw = completeThrough\n }\n";
    const bare = `--- a/internal/collector/aggregate.go\n+++ b/internal/collector/aggregate.go\n${hunk}`;
    const gitDiff = `diff --git a/internal/collector/aggregate.go b/internal/collector/aggregate.go\nindex ec0c9f3..4b113d1 100644\n${bare}`;
    // GraphLoom 0.2.22's controller lists only `diff --git` headers.
    const gitHeadersOnly = (patch: string) => [...patch.matchAll(/^diff --git a\/(.+) b\/(.+)$/gm)].map((m) => m[1]!);
    const buildFailed = { exitCode: 2, report: events({ ImportPath: "p [p.test]", Action: "build-fail" }) };

    it("reads a patch's files from diff --git and ---/+++ headers, never from hunk lines", () => {
      expect(patchPaths(gitDiff)).toEqual(["internal/collector/aggregate.go"]);
      expect(patchPaths(bare)).toEqual(["internal/collector/aggregate.go"]);
      // A removed SQL comment line reads `--- …` inside a hunk; a new file's old side is /dev/null.
      const sql = "--- /dev/null\n+++ b/migrations/0001.sql\n@@ -0,0 +1,1 @@\n+create table t();\n--- a/migrations/0002.sql\t2026-12-01\n+++ b/migrations/0002.sql\t2026-12-02\n@@ -1,2 +1,2 @@\n--- a note\n+++ b/not-a-header\n keep\n";
      expect(patchPaths(sql)).toEqual(["migrations/0001.sql", "migrations/0002.sql"]);
      // Git quotes a name it must escape; git apply decodes it, and so must the test-file check.
      expect(patchPaths('--- "a/proof_test.go"\n+++ "b/proof_test.go"\n@@ -1 +1 @@\n-old\n+new\n')).toEqual(["proof_test.go"]);
      expect(patchPaths('diff --git "a/x\\"y_test.go" "b/x\\"y_test.go"\nindex 1..2 100644\n')).toEqual(['x"y_test.go']);
    });

    it("judges RED by the patch's own headers when the controller lists no reverted path", () => {
      const { decision, jobs, receipts } = simulate({
        red: buildFailed,
        implement: [undefined, { ...PLAN, revertPatch: bare }],
        redReverted: { exitCode: 1, report: FAILED },
        revertedPaths: gitHeadersOnly,
      });
      expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
      expect(jobs.filter((j) => (j.checkout as { revertPatch?: string } | undefined)?.revertPatch !== undefined)).toHaveLength(1);
      expect(receipts.some((r) => r.stageId === "fix" && r.requirementId === "reproduces" && r.valid)).toBe(true);
    });

    it("runs RED again when the record replaces its revert patch without changing the candidate", () => {
      const first = `diff --git a/internal/collector/aggregate.go b/internal/collector/aggregate.go\n--- a/internal/collector/aggregate.go\n+++ b/internal/collector/aggregate.go\n@@ -1,2 +1,3 @@\n func Aggregate() {\n+\tw = closeThrough\n }\n`;
      const { decision, jobs, receipts } = simulate({
        red: buildFailed,
        implement: [undefined, { ...PLAN, revertPatch: first }, { ...PLAN, revertPatch: gitDiff }],
        // The third pass only rewrites the decision record: the candidate's digest stays.
        unchangedWork: [3],
        // The first patch reverts a line the test does not cover: the test still passes.
        revertedReds: [{ exitCode: 0, report: PASSED }, { exitCode: 1, report: FAILED }],
        revertedPaths: gitHeadersOnly,
      });
      expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
      const tried = jobs.map((j) => (j.checkout as { revertPatch?: string } | undefined)?.revertPatch).filter((p) => p !== undefined);
      expect(tried).toEqual([first, gitDiff]);
      expect(receipts.some((r) => r.stageId === "fix" && r.requirementId === "reproduces" && r.valid)).toBe(true);
    });
  });

  it("retries an unchanged revert patch at most once per candidate, and hands off once corrections run out", () => {
    const stale: DecisionRecord = { ...PLAN, revertPatch: "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n" };
    const { decision, jobs } = simulate({
      red: { exitCode: 2, report: events({ ImportPath: "p [p.test]", Action: "build-fail" }) },
      implement: [undefined, stale, stale, stale],
      revertApplies: () => false,
    });
    expect(decision.action.type).toBe("supervise");
    expect(jobs.filter((j) => j.checkout?.from === "candidate" && j.checkout.revertPatch !== undefined)).toHaveLength(2);
  });

  describe("what the commit and the pull request say (#161)", () => {
    const CHANGE = "`Scheduler.trigger` now warns when an action runs past five minutes and logs its real outcome when it ends, instead of reporting it as timed out.";
    const round = (summary: string, extra: Partial<DecisionRecord> = {}): DecisionRecord => ({ ...PLAN, change: CHANGE, summary, ...extra });
    const LAST_ROUND =
      "I fixed the two reopened findings I3 and I5 and marked them fixed in .graphloom/issues.json. I did not re-run make test-ci, build and check in this attempt.";

    it("describes the change from `change`, not from the last correction round's report, and names only the checks the evidence shows passed", () => {
      const { decision, jobs } = simulate({
        implement: [
          round("I wrote the test and the fix."),
          round("I fixed lint findings I1 and I2."),
          round(LAST_ROUND, { followUps: ["Re-run make test-ci in a checkout with free disk.", "Consider a metric for actions that outlive the warning."] }),
        ],
        candidate: [{ lint: { exitCode: 2, stderr: "unused" } }, { build: { exitCode: 1, stderr: "undefined: x" } }, {}],
      });
      expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
      expect(jobs.filter((j) => j.purpose === "work")).toHaveLength(3);
      const { message, body } = deliverArgs(jobs);
      expect(message).toBe(`${PLAN.title}\n\n${CHANGE}\n\nFixes apache/skywalking#${ISSUE}`);
      expect(body).toContain(`## Summary\n${CHANGE}\n`);
      for (const text of [message, body]) {
        expect(text).not.toContain(".graphloom");
        expect(text).not.toMatch(/\bI\d+\b/);
        expect(text).not.toMatch(/I did not|I fixed|I wrote/);
      }
      // The graph's pinned checks passed on the delivered candidate: the Test plan says so from evidence.
      const plan = body.slice(body.indexOf("## Test plan"));
      const checks = [...commandsFor(PROFILE, "passes"), ...commandsFor(PROFILE, "builds")].map(commandSummary);
      expect(plan).toContain(`- ${listAnd(checks)} pass.`);
      // An environment note about a check the graph ran itself is dropped; a real follow-up stays.
      expect(body).not.toMatch(/free disk|Re-run/);
      expect(body).toContain("- Consider a metric for actions that outlive the warning.");
    });

    it("lists as passed only the pinned checks whose evidence shows them passing", () => {
      const verified = [commandSummary(commandsFor(PROFILE, "builds")[0]!)];
      const body = pullRequestDescription(PROFILE, { issue: ISSUE, issueTitle: "t", record: round("x"), base: "abc", review: "Reviewed.", verified });
      expect(body).toContain(`- ${verified[0]} pass.`);
      const further = commandSummary(commandsFor(PROFILE, "passes")[0]!);
      expect(body).not.toContain(further);
      expect(pullRequestDescription(PROFILE, { issue: ISSUE, issueTitle: "t", record: round("x"), base: "abc", review: "Reviewed.", verified: [] })).not.toMatch(/ pass\.\n/);
    });

    it("strips bookkeeping from a `change` that carries it anyway", () => {
      const record = round("s", { change: "Actions past five minutes are reported as running. Fixed I3 and I5 in .graphloom/issues.json. I did not run make test-ci." });
      expect(commitMessage(PROFILE, { issue: ISSUE, issueTitle: "t", record })).toContain("\n\nActions past five minutes are reported as running.\n\n");
    });

    it("keeps follow-ups that merely contain a pinned command's id or a word like disk, and drops re-runs of pinned checks", () => {
      const keep = [
        "Consider persisting checkpoints across restarts.",
        "Look at rebuilding the index lazily.",
        "Disk usage of the cache grows with the number of environments.",
        "Re-running compaction after a crash may duplicate parts.",
        "Add a lint rule for this.",
      ];
      for (const note of keep) expect(deliverableFollowUp(PROFILE, note), note).toBe(note);
      const drop = ["Re-run make test-ci in a checkout with free disk.", "Run `build` again once the sandbox has network.", "I3 still open."];
      for (const note of drop) expect(deliverableFollowUp(PROFILE, note), note).toBeUndefined();
    });

    it("keeps the useful sentence of a follow-up whose other sentence is a re-run of a pinned check", () => {
      expect(deliverableFollowUp(PROFILE, "Consider a metric for long-running actions. I did not re-run make test-ci.")).toBe("Consider a metric for long-running actions.");
      expect(deliverableFollowUp(PROFILE, "Consider a metric for long-running actions. Re-run make test-ci with free disk.")).toBe("Consider a metric for long-running actions.");
      expect(deliverableFollowUp(PROFILE, "Re-run make test-ci with free disk. I did not run it.")).toBeUndefined();
    });

    it("renders sanitized text for follow-ups, decisions and open questions, never the original", () => {
      expect(deliverableFollowUp(PROFILE, "Consider a metric for long-running actions. I fixed I3 in .graphloom/issues.json.")).toBe("Consider a metric for long-running actions.");
      const record = round("x", {
        followUps: ["Consider a metric for long-running actions. I fixed I3 in .graphloom/issues.json."],
        openQuestions: ["Should the metric keep counting? I left it as is for I5."],
        decisions: [{ point: "What to do", tier: "behaviour", options: ["warn", "cancel"], chosen: "warn", basis: "The issue asks for it. I confirmed I2 against .graphloom/issues.json." }],
      });
      const body = pullRequestDescription(PROFILE, { issue: ISSUE, issueTitle: "t", record, base: "abc", review: "Reviewed." });
      expect(body).toContain("- Consider a metric for long-running actions.\n");
      expect(body).toContain("- Should the metric keep counting?\n");
      expect(body).toContain("- What to do: warn. The issue asks for it. Alternatives: cancel.");
      expect(body).not.toMatch(/\bI\d+\b|\.graphloom|I fixed|I left|I confirmed/);
    });

    it("leaves out a decision whose point or choice is nothing but bookkeeping", () => {
      const record = round("x", {
        decisions: [
          { point: "Address I3 in .graphloom/issues.json", tier: "behaviour", options: ["a", "b"], chosen: "a", basis: "Keeps the order." },
          { point: "Retry policy", tier: "behaviour", options: ["fixed", "backoff"], chosen: "I fixed I5.", basis: "Simpler." },
          { point: "Timeout", tier: "behaviour", options: ["warn", "cancel"], chosen: "warn", basis: "The issue asks for it." },
        ],
      });
      const body = pullRequestDescription(PROFILE, { issue: ISSUE, issueTitle: "t", record, base: "abc", review: "Reviewed." });
      expect(body).toContain("- Timeout: warn. The issue asks for it. Alternatives: cancel.");
      expect(body).not.toMatch(/\bI\d+\b|\.graphloom|I fixed|Retry policy/);
      const onlyBookkeeping = round("x", { decisions: [{ point: "Address I3", tier: "behaviour", options: ["a"], chosen: "a", basis: "" }] });
      expect(pullRequestDescription(PROFILE, { issue: ISSUE, issueTitle: "t", record: onlyBookkeeping, base: "abc", review: "Reviewed." })).not.toContain("## Decisions");
    });

    it("keeps change sentences that only look like narration, and still strips narration and ids", () => {
      const change = 'I/O errors are now retried. The I2C probe is unchanged. The log says "I fixed it" on success.';
      expect(withoutBookkeeping(change)).toBe(change);
      const narrated = "Retries are bounded. I fixed the hang. We saw it twice and I did not run make test-ci. I'm done. Closes I3, F1 and .graphloom/issues.json.";
      expect(withoutBookkeeping(narrated)).toBe("Retries are bounded.");
    });

    it("delivers a legacy record without `change` from the plan, then its own summary, without the round's narrative", () => {
      const legacy: DecisionRecord = { ...PLAN, summary: LAST_ROUND };
      const plan = { ...PLAN, summary: "Warn at the timeout while the action is still running." };
      expect(commitMessage(PROFILE, { issue: ISSUE, issueTitle: "t", record: legacy, plan })).toBe(`${PLAN.title}\n\n${plan.summary}\n\nFixes apache/skywalking#${ISSUE}`);
      // With no plan to fall back on, nothing but bookkeeping remains in the summary, so the title stands in.
      expect(commitMessage(PROFILE, { issue: ISSUE, issueTitle: "t", record: legacy })).toBe(`${PLAN.title}\n\n${PLAN.title}\n\nFixes apache/skywalking#${ISSUE}`);
    });

    it("asks the planner and the implementer for `change` apart from the round's summary", () => {
      const { jobs } = simulate({});
      const [plan, implement] = [jobs.find((j) => j.purpose === "diagnostic" && j.kind === "agent"), jobs.find((j) => j.purpose === "work")];
      for (const job of [plan, implement]) {
        expect(assignment(job)).toContain("- change: what the change as a whole does and why");
        expect(job!.resultSchema).toBe("decision-record-v2");
      }
      expect(assignment(implement)).toContain("summary is your report on this pass");
    });
  });

  it("hands the run to the supervisor after two corrections", () => {
    const failing = { ["build"]: { exitCode: 1, stderr: "undefined: x" } };
    const { decision, jobs } = simulate({ candidate: [failing, failing, failing] });
    expect(decision.action.type).toBe("supervise");
    expect(jobs.filter((j) => j.purpose === "work")).toHaveLength(3);
  });

  it("rejects a request that names no issue", () => {
    expect(requestedIssue("Fix the scheduler.", PROFILE)).toBeUndefined();
    expect(requestedIssue("Fix apache/skywalking#14111.\nDecisions: see #1", PROFILE)).toBe(14111);
    const { decision } = simulate({}, "Fix the scheduler.");
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "incompatible task" } });
  });
});

describe("go test -json outcome", () => {
  it("tells an assertion failure from a build failure", () => {
    expect(testOutcome(FAILED, TEST)).toBe("failed");
    expect(testOutcome(PASSED, TEST)).toBe("passed");
    expect(testOutcome(events({ Action: "build-fail" }), TEST)).toBe("build-failed");
    expect(testOutcome("FAIL\tp [build failed]", TEST)).toBe("build-failed");
    expect(testOutcome(events({ Action: "fail", Test: "TestOther" }), TEST)).toBe("not-run");
    expect(testOutcome(events({ Action: "pass", Test: TEST }, { Action: "fail", Test: TEST }), TEST)).toBe("failed");
  });

  it("tells a panic from an assertion failure", () => {
    const panic = events({ Action: "output", Test: TEST, Output: "panic: runtime error: index out of range [recovered]\n" }, { Action: "fail", Test: TEST });
    expect(testOutcome(panic, TEST)).toBe("panicked");
    expect(testOutcome(events({ Action: "output", Test: "TestOther", Output: "panic: boom\n" }, { Action: "fail", Test: TEST }), TEST)).toBe("failed");
    expect(testOutcome(events({ Action: "output", Test: TEST, Output: "expected panic: none\n" }, { Action: "fail", Test: TEST }), TEST)).toBe("failed");
  });

  it("judges a Ginkgo suite by the specs that ran, not by the suite's TestXxx", () => {
    const ginkgo = (specs: Array<Partial<GinkgoSpec>>) =>
      `${FAILED}\n${JSON.stringify({ GraphLoomGinkgo: { specs: specs.map((s) => ({ text: "scheduler warns", node: "It", state: "passed", failureNode: "", message: "", ...s })) } })}`;
    const suite = { name: TEST, focus: "warns" };
    expect(regressionOutcome(ginkgo([{ state: "failed", failureNode: "It" }]), suite)).toBe("failed");
    expect(regressionOutcome(ginkgo([{ state: "panicked", failureNode: "It" }]), suite)).toBe("panicked");
    expect(regressionOutcome(ginkgo([{ state: "passed" }]), suite)).toBe("passed");
    expect(regressionOutcome(ginkgo([{ node: "BeforeSuite", state: "failed", failureNode: "BeforeSuite" }]), suite)).toBe("not-run");
    expect(regressionOutcome(ginkgo([{ state: "failed", failureNode: "BeforeEach" }]), suite)).toBe("setup-failed");
    expect(regressionOutcome(ginkgo([]), suite)).toBe("not-run");
    expect(regressionOutcome(`${FAILED}\n{"GraphLoomGinkgo":{"missing":true}}`, suite)).toBe("not-run");
    expect(regressionOutcome(events({ Action: "build-fail" }, { GraphLoomGinkgo: { missing: true } }), suite)).toBe("build-failed");
    expect(regressionOutcome(`${FAILED}\n{"GraphLoomPlainTest":true}`, { name: TEST, focus: "ignored in a plain package" })).toBe("failed");
    expect(ginkgoSpecs(ginkgo([{ state: "failed", failureNode: "It" }]))!.map((s) => s.text)).toEqual(["scheduler warns"]);
  });

  it("judges only the focused spec, and a focused run without its spec summary as not run", () => {
    const ginkgo = (specs: Array<Partial<GinkgoSpec>>) =>
      `${FAILED}\n${JSON.stringify({ GraphLoomGinkgo: { specs: specs.map((s) => ({ text: "scheduler warns", node: "It", state: "passed", failureNode: "", message: "", ...s })) } })}`;
    const suite = { name: TEST, focus: "scheduler warns" };
    expect(regressionOutcome(ginkgo([{ text: "scheduler stops", state: "failed", failureNode: "It" }]), suite)).toBe("not-run");
    expect(regressionOutcome(ginkgo([{ text: "scheduler stops", state: "failed", failureNode: "It" }, {}]), suite)).toBe("passed");
    expect(regressionOutcome(ginkgo([{ text: "scheduler stops", state: "passed" }, { state: "failed", failureNode: "It" }]), suite)).toBe("failed");
    // The suite's TestXxx failed, but nothing shows which spec ran: an interrupted run or lost summary is not RED.
    expect(regressionOutcome(FAILED, suite)).toBe("not-run");
    expect(regressionOutcome(FAILED, { name: TEST })).toBe("failed");
  });

  it.skipIf(REAL_GO === "")("reduces a real Ginkgo report to the specs that ran", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "bydb-ginkgo-"));
    const bin = path.join(root, "bin");
    await mkdir(bin);
    // Stands in for `go test`: writes the Ginkgo report it was asked for; `go run` stays real.
    const report = [
      {
        SuiteSucceeded: false,
        SpecReports: [
          { ContainerHierarchyTexts: [], LeafNodeType: "BeforeSuite", LeafNodeText: "", State: "passed", Failure: {} },
          { ContainerHierarchyTexts: ["scheduler"], LeafNodeType: "It", LeafNodeText: "warns", State: "failed", Failure: { Message: "expected warn", FailureNodeType: "It" } },
          { ContainerHierarchyTexts: ["scheduler"], LeafNodeType: "It", LeafNodeText: "other", State: "skipped", Failure: {} },
        ],
      },
    ];
    await writeFile(
      path.join(bin, "go"),
      `#!/bin/sh\nif [ "$1" = test ]; then for a in "$@"; do case "$a" in -ginkgo.json-report=*) printf '%s' '${JSON.stringify(report)}' > "\${a#-ginkgo.json-report=}";; esac; done; echo '{"Action":"fail","Test":"${TEST}"}'; exit 1; fi\nexec ${REAL_GO} "$@"\n`,
      { mode: 0o755 },
    );
    await mkdir(path.join(root, "pkg", "suite"), { recursive: true });
    await writeFile(path.join(root, "pkg", "suite", "a_test.go"), 'package suite\nimport "github.com/onsi/ginkgo/v2"\n', "utf8");
    const out = path.join(root, "regression.out");
    try {
      const [cmd, ...args] = regressionArgv({ package: "./pkg/suite", name: TEST, focus: "warns" });
      await execFileAsync(cmd!, args, { cwd: root, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GRAPHLOOM_REPORT_FILE: out } }).catch(() => undefined);
      const text = await readFile(out, "utf8");
      expect(ginkgoSpecs(text)).toEqual([
        { text: "", node: "BeforeSuite", state: "passed", failureNode: "", message: "" },
        { text: "scheduler warns", node: "It", state: "failed", failureNode: "It", message: "expected warn" },
      ]);
      expect(regressionOutcome(text, { name: TEST, focus: "warns" })).toBe("failed");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("focuses a spec only in a package whose tests use Ginkgo", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "bydb-regression-"));
    const bin = path.join(root, "bin");
    await mkdir(bin);
    await writeFile(path.join(bin, "go"), '#!/bin/sh\necho "$@"\n', { mode: 0o755 });
    await mkdir(path.join(root, "pkg", "plain"), { recursive: true });
    await writeFile(path.join(root, "pkg", "plain", "a_test.go"), 'package plain\nimport "testing"\n', "utf8");
    await mkdir(path.join(root, "pkg", "suite"), { recursive: true });
    await writeFile(path.join(root, "pkg", "suite", "a_test.go"), 'package suite\nimport "github.com/onsi/ginkgo/v2"\n', "utf8");
    const run = async (pkg: string, focus?: string) => {
      const report = path.join(root, `${pkg.replace(/\W/g, "")}.out`);
      const [cmd, ...args] = regressionArgv({ package: pkg, name: TEST, ...(focus !== undefined ? { focus } : {}) });
      await execFileAsync(cmd!, args, { cwd: root, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GRAPHLOOM_REPORT_FILE: report } });
      return (await readFile(report, "utf8")).trim();
    };
    try {
      const plain = [`test -json -count=1 -run ^${TEST}$ ./pkg/plain`, '{"GraphLoomPlainTest":true}'].join("\n");
      expect(await run("./pkg/plain", "a long description of the test")).toBe(plain);
      const suiteReport = path.join(root, "pkgsuite.out");
      expect((await run("./pkg/suite", "warns (twice) [x] a.b+")).split("\n")[0]).toBe(
        `test -json -count=1 -run ^${TEST}$ ./pkg/suite -args -ginkgo.focus=warns \\(twice\\) \\[x\\] a\\.b\\+ -ginkgo.json-report=${suiteReport}.ginkgo`,
      );
      expect(await run("./pkg/suite")).toBe([`test -json -count=1 -run ^${TEST}$ ./pkg/suite`, '{"GraphLoomPlainTest":true}'].join("\n"));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("code review in open-code-review's delegation mode", () => {
  const issue = { number: ISSUE, title: "Scheduler reports long actions as timed out", state: "open", url: "u", labels: [], body: "x".repeat(10_000) };

  it("tells the reviewer to run ocr by its absolute path, on the worktree change, with test files and the extra rule", () => {
    const background = reviewBackground({ ref: `apache/skywalking#${ISSUE}`, title: issue.title, context: { snapshot: issue.body }, checks: ["make lint: passed"], record: PLAN }).lines.join("\n");
    expect(background).toContain(issue.body);
    expect(background).toContain("- make lint: passed");
    expect(background).not.toContain(PLAN.summary);
    expect(background.slice(background.indexOf("unverified claims"))).toContain("- Decision: What to do at five minutes: warn and wait");
    const text = codeReviewInstruction(PROFILE, { ocr: "/home/me/.nvm/bin/ocr", base: "abc123", background });
    expect(text).toContain("`/home/me/.nvm/bin/ocr delegate preview --format json`");
    expect(text).toContain("`/home/me/.nvm/bin/ocr delegate rule --format json <path>...`");
    expect(text).toContain("against HEAD (the base commit abc123)");
    expect(text).toContain("the change's Go test files (`_test.go`), other tests");
    expect(text).toContain("a test whose expected value is derived from the new code rather than from the issue");
    expect(text).toContain(background);
    expect(codeReviewInstruction(PROFILE, { ocr: "/it's/ocr", base: "b", background: "" })).toContain(`'/it'\\''s/ocr' delegate preview`);
    // The bundled binary's path has a scope (`@alibaba-group`), which needs no quoting.
    const bundled = "/opt/graphloom/node_modules/@alibaba-group/ocr-linux-x64/bin/opencodereview";
    expect(codeReviewInstruction(PROFILE, { ocr: bundled, base: "b", background: "" })).toContain(`\`${bundled} delegate preview --format json\``);
  });

  it("reviews every changed file under every profile, ocr's exclusions included, but never .graphloom/, and checks the change as a whole (#148)", () => {
    for (const profile of [PROFILE, parseProfile(shippedProfile("graphloom"))]) {
      const text = codeReviewInstruction(profile, { ocr: "ocr", base: "b", background: "" });
      const lines = text.split("\n");
      const list = lines.find((l) => l.startsWith("2. "))!;
      // Every file preview excluded goes back on the list, whatever the profile and whatever the reason.
      expect(list).toContain("Your list is every changed file. Add back every file preview excluded, whatever its reason");
      expect(list).toContain(`the change's ${profile.review.testFiles}, other tests, docs, fixtures, generated files and anything else it left out`);
      expect(list).not.toContain("Leave out other excluded files");
      // Only the run's own bookkeeping stays out.
      expect(list).toContain("Leave out only `.graphloom/`");
      // ocr resolves the rules for the whole list.
      expect(lines.find((l) => l.startsWith("3. "))).toContain("`ocr delegate rule --format json <path>...` with every file on your list");
      // The per-file review stays, then the change as a whole.
      const perFile = lines.findIndex((l) => l.startsWith("4. "));
      expect(lines[perFile]).toContain("For each file, read its diff");
      expect(lines[perFile + 1]).toBe(WHOLE_CHANGE_CHECK);
      for (const focus of ["data passed between modules", "promises one file makes that another breaks", "budget and limit invariants", "changed paths that no test in the change covers"]) {
        expect(WHOLE_CHANGE_CHECK).toContain(focus);
      }
      // The profile's own extra rule is kept.
      expect(text).toContain(`Extra rule for ${profile.review.language} files:`);
      // A verification round still covers every file but raises nothing new: no whole-change search.
      const verifying = codeReviewInstruction(profile, { ocr: "ocr", base: "b", background: "", round: MAX_DISCOVERY_ROUNDS + 1 });
      expect(verifying).toContain("Leave out only `.graphloom/`");
      expect(verifying).not.toContain(WHOLE_CHANGE_CHECK);
      expect(verifying).toContain("a verification round");
    }
  });

  it("asks for a result Codex's structured output accepts: every property required, none extra", () => {
    const strict = (schema: Record<string, unknown>): void => {
      if (schema.type === "object") {
        const properties = schema.properties as Record<string, Record<string, unknown>>;
        expect(schema.additionalProperties).toBe(false);
        expect([...(schema.required as string[])].sort()).toEqual(Object.keys(properties).sort());
        for (const p of Object.values(properties)) strict(p);
      }
      if (schema.type === "array") strict(schema.items as Record<string, unknown>);
    };
    strict(JSON.parse(CODE_REVIEW_SCHEMA));
    strict(JSON.parse(VERIFICATION_SCHEMA));
  });

  it("shows a pass the known findings by name: open ones owe a status, settled ones return only by name", () => {
    const known = { open: [{ id: "F2", state: "confirmed", description: "a.go:3 (high, bug): leak" }], settled: [{ id: "F1", state: "dismissed", description: "b.go:9 (high, bug): race" }] };
    const text = codeReviewInstruction(PROFILE, { ocr: "ocr", base: "b", background: "", known, sweep: true });
    expect(text).toContain("Give each one a status in `prior`");
    expect(text).toContain("- F2 (confirmed) a.go:3 (high, bug): leak");
    expect(text).toContain("Do not report them again unless the defect is back in the current code; then report it with its name in `finding`.\n- F1 (dismissed) b.go:9 (high, bug): race");
    expect(text).toContain("report every issue, of any severity, that is not on the list");
    expect(codeReviewInstruction(PROFILE, { ocr: "ocr", base: "b", background: "" })).not.toContain("prior`:");
  });

  it("reads each pass's statuses and named comments, and the verifier's verdicts", () => {
    const parsed = parseCodeReview({
      comments: [{ ...HANG, finding: " F1 ", evidence: "Close blocks on wg.Wait" }, { ...HANG, finding: "", evidence: "" }],
      prior: [{ finding: "F2", status: "resolved", reason: "gone" }, { finding: "F3", status: "fixed", reason: "not a status" }],
      summary: SUMMARY,
    });
    if ("problem" in parsed) throw new Error(parsed.problem);
    expect(parsed.report.comments.map((c) => [c.finding, c.evidence])).toEqual([["F1", "Close blocks on wg.Wait"], [undefined, undefined]]);
    expect(parsed.report.prior).toEqual([{ finding: "F2", status: "resolved", reason: "gone" }]);
    const verification = parseVerification({ verdicts: [{ finding: "F1", verdict: "refuted", reason: "r", quotes: [BOUNDED, { path: "x" }] }, { finding: "F2", verdict: "maybe" }] });
    if ("problem" in verification) throw new Error(verification.problem);
    expect([...verification.verdicts.keys()]).toEqual(["F1"]);
    expect(verification.verdicts.get("F1")!.quotes).toEqual([BOUNDED]);
    expect(parseVerification("done")).toEqual({ problem: "the verifier returned no verdicts" });
  });

  it("reads the reviewer's result, most severe first, and refuses one without coverage", () => {
    const parsed = parseCodeReview({
      comments: [{ ...HANG, severity: "low" }, { path: "a.go", content: "no severity" }, HANG],
      summary: { total_files: 3, reviewed_files: 3, skipped: [] },
    });
    if ("problem" in parsed) throw new Error(parsed.problem);
    expect(parsed.report.comments.map((c) => c.severity ?? "none")).toEqual(["high", "none", "low"]);
    expect(blockingComments(parsed.report)).toHaveLength(2);
    expect(parseCodeReview({ comments: [] })).toEqual({ problem: "the code reviewer's result has no comments or coverage summary" });
    expect(parseCodeReview("looks fine")).toEqual({ problem: "the code reviewer returned no result" });
    expect(parseCodeReview({ comments: [{ severity: "high" }], summary: { total_files: 1, reviewed_files: 1, skipped: [] } })).toEqual({
      problem: "a code review comment has no path or content",
    });
  });
});

describe("findings ledger", () => {
  let n = 0;
  const agent = (purpose: string, digest: string, output: unknown, status = "completed"): EvidenceRecord => ({
    ref: `r-${++n}`,
    kind: "other",
    generation: 1,
    candidateDigest: digest,
    payload: { codingAgent: { status, output }, producer: { operationId: `op-${n}`, stageId: "review", purpose, readOnly: true, kind: "agent", executorId: "graphloom.coding-agent/run" } },
  });
  const pass = (digest: string, comments: Array<Record<string, unknown>>, statuses: Record<string, string> = {}) => agent("review", digest, priorPass(statuses, comments).output);
  const verify = (digest: string, ...list: Parameters<typeof verdicts>) => agent("diagnostic", digest, verdicts(...list).output);
  const confirm = (digest: string, finding = "F1") => verify(digest, { finding, verdict: "confirmed", quotes: [{ path: "pkg/timestamp/scheduler.go", line: 7, text: "s.wait(ctx)" }] });
  const file = (digest: string, bytes: string, path = "pkg/timestamp/scheduler.go"): EvidenceRecord => ({ ref: `r-${++n}`, kind: "file", generation: 1, candidateDigest: digest, payload: { path, bytes } });
  const states = (evidence: EvidenceRecord[]) => Object.fromEntries(findingLedger(evidence).findings.map((f) => [f.id, `${f.state}@${f.on}`]));

  it("fixes a confirmed finding only on another change, and reopens it as a regression when raised again by name", () => {
    const evidence = [pass("d1", [HANG]), confirm("d1"), pass("d1", [], { F1: "resolved" })];
    expect(states(evidence)).toEqual({ F1: "confirmed@d1" });
    evidence.push(pass("d2", [], { F1: "resolved" }));
    expect(states(evidence)).toEqual({ F1: "fixed@d2" });
    evidence.push(pass("d3", [{ ...HANG, finding: "F1" }]));
    const ledger = findingLedger(evidence);
    expect(states(evidence)).toEqual({ F1: "pending@d3" });
    expect(ledger.findings[0]!.regressedOn).toBe("d3");
    expect(ledger.passes.at(-1)!.raised).toEqual(["F1"]);
    expect(roundSummary(ledger, "d3", [ledger.passes.at(-1)!])).toContain("1 regression(s)");
  });

  it("carries a regression's current occurrence, not the original one it was first raised with", () => {
    const original = { path: "pkg/timestamp/old.go", start_line: 10, end_line: 10, category: "bug", severity: "high", content: "Close waits forever." };
    const regression = { ...original, path: "pkg/timestamp/new.go", start_line: 55, end_line: 55, content: "Close does not honour cancellation." };
    const evidence = [pass("d1", [original]), confirm("d1"), pass("d2", [], { F1: "resolved" }), pass("d3", [{ ...regression, finding: "F1" }])];
    const ledger = findingLedger(evidence);
    const f1 = findingById(ledger, "F1")!;
    expect(f1.comment).toMatchObject({ path: "pkg/timestamp/new.go", start_line: 55, content: "Close does not honour cancellation." });
    expect(f1.original).toMatchObject({ path: "pkg/timestamp/old.go", start_line: 10 });
    expect(describeFinding(f1)).toContain("pkg/timestamp/new.go:55");
    expect(describeFinding(f1)).not.toContain("pkg/timestamp/old.go");
    const instruction = verificationInstruction(PROFILE, { findings: toVerify(ledger, "d3"), background: "bg", changed: [] });
    expect(instruction).toContain("pkg/timestamp/new.go:55");
    expect(instruction).not.toContain("pkg/timestamp/old.go");
    // No acceptance list and no issue text: neither block appears.
    expect(instruction).not.toContain("acceptance items");
    expect(instruction).not.toContain("The issue as the run pinned it");
  });

  it("bounds the acceptance items the verifier is given", () => {
    const items = Array.from({ length: 45 }, (_, i) => ({ id: `A${i + 1}`, text: `criterion ${i + 1} ${"x".repeat(500)}` }));
    const instruction = verificationInstruction(PROFILE, { findings: [], background: "bg", changed: [], acceptance: items });
    expect(instruction).toContain("- A40: criterion 40");
    expect(instruction).not.toContain("- A41:");
    expect(instruction).toContain("- and 5 more");
    expect(instruction).not.toContain("x".repeat(450));
  });

  it("carries a dismissed finding's current occurrence when it is raised again at a new location", () => {
    const original = { path: "pkg/timestamp/old.go", start_line: 10, end_line: 10, category: "bug", severity: "high", content: "Close waits forever." };
    const dismissed = [pass("d1", [original]), verify("d1", { finding: "F1", verdict: "refuted", reason: "bounded", quotes: [BOUNDED] }), file("d1", SCHEDULER)];
    expect(states(dismissed)).toEqual({ F1: "dismissed@d1" });
    const regression = { ...original, path: "pkg/timestamp/new.go", start_line: 55, end_line: 55, content: "A new call path reaches the same hang." };
    const raisedAgain = [...dismissed, pass("d2", [{ ...regression, finding: "F1" }])];
    const ledger = findingLedger(raisedAgain);
    const f1 = findingById(ledger, "F1")!;
    expect(f1.comment).toMatchObject({ path: "pkg/timestamp/new.go", start_line: 55 });
    expect(f1.original).toMatchObject({ path: "pkg/timestamp/old.go", start_line: 10 });
  });

  it("sends a withdrawn confirmation back to verification, and leaves a pass that skips a status incomplete", () => {
    const evidence = [pass("d1", [HANG]), confirm("d1"), pass("d1", [], { F1: "withdrawn" })];
    expect(states(evidence)).toEqual({ F1: "pending@d1" });
    evidence.push(confirm("d1"), pass("d2", []));
    const last = findingLedger(evidence).passes.at(-1)!;
    expect(last.missingStatus).toEqual(["F1"]);
    expect(states(evidence)).toEqual({ F1: "confirmed@d1" });
  });

  it("reads a comment that names an open finding as its status, and one naming an unknown finding as new", () => {
    const evidence = [pass("d1", [HANG, { ...HANG, severity: "medium", content: "naming" }]), confirm("d1"), pass("d1", [{ ...HANG, finding: "F1" }, { ...HANG, start_line: 200, end_line: 210, finding: "F9" }])];
    const ledger = findingLedger(evidence);
    expect(states(evidence)).toEqual({ F1: "confirmed@d1", F2: "pending@d1" });
    expect(ledger.passes[1]!.missingStatus).toEqual([]);
    expect(ledger.passes[1]!.raised).toEqual(["F2"]);
  });

  it("keeps a dismissal while its quoted lines match a later change, and reopens it when they break", () => {
    const dismissed = [pass("d1", [HANG]), verify("d1", { finding: "F1", verdict: "refuted", reason: "bounded", quotes: [BOUNDED] }), file("d1", SCHEDULER)];
    expect(states(dismissed)).toEqual({ F1: "dismissed@d1" });
    const raisedAgain = [...dismissed, pass("d2", [{ ...HANG, finding: "F1" }])];
    const waiting = findingLedger(raisedAgain);
    expect(states(raisedAgain)).toEqual({ F1: "pending@d2" });
    expect(pathsToObserve(waiting, "d2")).toEqual(["pkg/timestamp/scheduler.go"]);
    expect(states([...raisedAgain, file("d2", SCHEDULER)])).toEqual({ F1: "dismissed@d1" });
    const broken = [...raisedAgain, file("d2", SCHEDULER.replace("s.closeTimeout", "0"))];
    expect(states(broken)).toEqual({ F1: "pending@d2" });
    expect(findingLedger(broken).findings[0]!.awaiting).toBeUndefined();
  });

  it("disputes a finding on conflicting verdicts, a missing verdict, a failed verifier or a confirmation without a witness", () => {
    const two = pass("d1", [HANG, { ...HANG, start_line: 120 }]);
    expect(states([two, verify("d1", { finding: "F1", verdict: "confirmed", quotes: [BOUNDED] }, { finding: "F1", verdict: "refuted", quotes: [BOUNDED] })])).toEqual({ F1: "disputed@d1", F2: "disputed@d1" });
    expect(states([two, agent("diagnostic", "d1", null, "failed")])).toEqual({ F1: "disputed@d1", F2: "disputed@d1" });
    expect(states([two, verify("d1", { finding: "F1", verdict: "confirmed" }, { finding: "F2", verdict: "refuted" })])).toEqual({ F1: "disputed@d1", F2: "disputed@d1" });
    const ledger = findingLedger([two, verify("d1")]);
    expect(ledger.findings[0]!.dispute).toBe("the verifier gave no verdict");
  });

  it("keeps the reviewer's latest still-present reason and leads with it once the code has moved on (run 4c70ff66-dd9)", () => {
    // Trimmed from run 4c70ff66-dd9: F1 was raised and confirmed against
    // loop.ts:483 on e98132c9; the gen-7 review pass (ev-g7-124) and later
    // ones kept it still_present with a new reason naming other code.
    const raised = { path: "packages/controller/src/loop.ts", start_line: 483, end_line: 483, category: "bug", severity: "high", content: "createSupervisorInspection is built without a signal, so inspection calls outlive the turn." };
    const confirmed = verify("e98132c9", {
      finding: "F1",
      verdict: "confirmed",
      reason: "loop.ts builds the inspection without the turn's signal.",
      quotes: [{ path: "packages/controller/src/loop.ts", line: 483, text: "const inspection = createSupervisorInspection({ state: () => state });" }],
    });
    const LIVE_NOTE =
      "Partially fixed: composed signals and raceAbort bound caller waiting, but checkValidate discards the signal (inspection.ts:143-147), and candidateChange launches Git without cancellation or timeout (worktree.ts:144-148). Aborted work can continue and retain resources.";
    const stillPresent = agent("review", "285e2902", { comments: [], prior: [{ finding: "F1", status: "still_present", reason: LIVE_NOTE }], summary: SUMMARY });
    const evidence = [pass("e98132c9", [raised]), confirmed, stillPresent];
    const f1 = findingById(findingLedger(evidence), "F1")!;
    expect(f1).toMatchObject({ state: "confirmed", verifiedOn: "e98132c9", note: { status: "still_present", reason: LIVE_NOTE, digest: "285e2902", ref: stillPresent.ref } });
    const text = describeFinding(f1, "285e2902");
    expect(text.startsWith(`I1 Reviewer, latest pass on the current candidate (${stillPresent.ref}): still present — ${LIVE_NOTE}`)).toBe(true);
    expect(text).toContain("inspection.ts:143-147");
    expect(text).toContain("Background, the original report (it describes an earlier revision, candidate e98132c9;");
    expect(text.indexOf("inspection.ts:143-147")).toBeLessThan(text.indexOf("loop.ts:483"));
    // Read on a later candidate, the note says it predates that change.
    expect(describeFinding(f1, "9f00aa11")).toContain("Reviewer, latest pass on candidate 285e2902, before your latest change");
    // A resolved status ends the lead: the finding is fixed and its note no longer applies.
    const fixed = findingById(findingLedger([...evidence, agent("review", "9f00aa11", { comments: [], prior: [{ finding: "F1", status: "resolved", reason: "signal passed" }], summary: SUMMARY })]), "F1")!;
    expect(fixed.state).toBe("fixed");
    expect(describeFinding(fixed)).not.toContain("Reviewer, latest pass");
  });

  it("matches a quote within three lines with whitespace collapsed, and observes only safe file paths", () => {
    expect(quoteMatches({ ...BOUNDED, line: 8, text: "ctx,  done :=\tcontext.WithTimeout(context.Background(), s.closeTimeout)" }, SCHEDULER)).toBe(true);
    expect(quoteMatches({ ...BOUNDED, line: 9 }, SCHEDULER)).toBe(false);
    expect(quoteMatches({ ...BOUNDED, text: "done()" }, SCHEDULER)).toBe(false);
    expect(["pkg/timestamp/scheduler.go", ".golangci.yml", "banyand/Makefile.inc"].every(observablePath)).toBe(true);
    for (const p of ["../x.go", "/etc/passwd", "pkg/./x.go", ".git/config", "pkg/timestamp", ".github", "pkg//x.go", "a b.go"]) expect(observablePath(p), p).toBe(false);
  });
});

describe("review discovery rounds", () => {
  const defect = (line: number) => ({ ...HANG, start_line: line, end_line: line, content: `defect at ${line}` });
  const verifyRound = /This is review round \d+, a verification round/;

  it("raises new findings for three rounds, then only verifies the known ones and lists new comments as follow-ups", () => {
    const { decision, jobs, issuesFile, issuesMarkdown } = simulate({
      reenter: 4,
      codeReviews: [
        // Round 1 (d1): F1, verified, and a sweep pass that finds nothing more.
        reviewed([defect(1)]),
        priorPass({ F1: "still_present" }),
        // Round 2 (d2): F1 fixed, F2 new.
        priorPass({ F1: "resolved" }, [defect(2)]),
        priorPass({ F2: "still_present" }),
        // Round 3 (d3): F2 fixed, F3 new.
        priorPass({ F2: "resolved" }, [defect(3)]),
        priorPass({ F3: "still_present" }),
        // Round 4 (d4): verification only. F3 is still there; the new high comment is a follow-up.
        priorPass({ F3: "still_present" }, [defect(4)]),
        // Round 5 (d5): F3 fixed, another new comment kept as a follow-up.
        priorPass({ F3: "resolved" }, [defect(5)]),
      ],
    });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const passes = passesOf(jobs);
    // Two passes (a pass and its sweep) in each discovery round, one in each verification round.
    expect(passes).toHaveLength(8);
    for (const p of passes.slice(0, 6)) expect(assignment(p)).not.toMatch(verifyRound);
    expect(assignment(passes[6])).toContain(`This is review round 4, a verification round. The discovery rounds of this run's review`);
    expect(assignment(passes[6])).toContain("do not look for new issues and do not raise new findings");
    expect(assignment(passes[6])).toContain("- I3 (open) pkg/timestamp/scheduler.go:3 (high, bug): defect at 3");
    expect(assignment(passes[6])).not.toContain("An earlier pass on this same change");
    expect(assignment(passes[6])).not.toContain("Extra rule for");
    // The profile's own rules are in the correctness rule groups of a discovery round.
    expect(assignment(passes[5])).toContain("Also, for Go files: Beyond the diff's own correctness");
    expect(assignment(passes[6])).not.toContain("Also, for Go files");
    expect(assignment(passes[7])).toContain("This is review round 5, a verification round");
    // Only the discovery rounds' findings went to the verifier.
    const verifications = jobs.filter((j) => j.stageId === "review" && j.purpose === "diagnostic" && j.kind === "agent");
    expect(verifications.map((j) => [...assignment(j).matchAll(/^- (F\d+) /gm)].map((m) => m[1]))).toEqual([["F1"], ["F2"], ["F3"]]);
    // F3, still present in round 4, went back to Fix with the reviewer's latest note.
    const work = jobs.filter((j) => j.purpose === "work");
    expect(work).toHaveLength(5);
    expect(assignment(work[4])).toMatch(/I3 \[open\] Reviewer, latest pass on the current candidate \(ev-\d+\): still present — F3 is still_present\./);
    expect(assignment(work[4])).not.toContain("defect at 4");
    const { body } = deliverArgs(jobs);
    expect(body).toContain("no critical or high finding left open (3 fixed during review); 2 critical or high comment(s) raised after the 3 discovery rounds, listed as follow-ups.");
    expect(body).toContain("## Follow-ups");
    expect(body).toContain("- Code review: pkg/timestamp/scheduler.go:4 (high, bug): defect at 4 (raised in review round 4, after the 3 discovery rounds; not verified or fixed in this change)");
    expect(body).toContain("- Code review: pkg/timestamp/scheduler.go:5 (high, bug): defect at 5 (raised in review round 5");
    // The reviewer cannot add an issue in a verification round: the issues file holds the discovery rounds' three, all done.
    const file = JSON.parse(issuesFile!) as { issues: Array<{ id: string; status: string; round: number }> };
    expect(file.issues.map((i) => `${i.id}:${i.status}:r${i.round}`)).toEqual(["I1:done:r1", "I2:done:r2", "I3:done:r3"]);
    expect(issuesMarkdown).toContain("## Follow-ups");
    expect(issuesMarkdown).toContain("defect at 4");
    expect(body).toContain("## Review issues");
    expect(body).not.toMatch(/\| I4 /);
  });

  it("hands a known finding still present in a verification round to the supervisor, without a sweep or a verifier", () => {
    const { decision, jobs } = simulate({
      reenter: 3,
      codeReviews: [
        reviewed([defect(1)]),
        priorPass({ F1: "still_present" }),
        priorPass({ F1: "still_present" }),
        priorPass({ F1: "still_present" }),
        priorPass({ F1: "still_present" }, [defect(9), { ...defect(10), severity: "critical" }]),
      ],
    });
    expect(decision.action).toMatchObject({ type: "supervise" });
    const reason = (decision.action as { supervise: { reason: string } }).supervise.reason;
    expect(reason).toContain("1 critical or high finding(s) confirmed or disputed: I1 ");
    expect(reason).toContain("review round 4 (verify-only after 3 discovery rounds); passes on this change: 1");
    expect(reason).toContain("2 new comment(s) kept as follow-ups");
    expect(passesOf(jobs)).toHaveLength(5);
    expect(jobs.filter((j) => j.stageId === "review" && j.purpose === "diagnostic" && j.kind === "agent")).toHaveLength(1);
  });

  describe("round counting", () => {
    let n = 0;
    const pass = (digest: string, comments: Array<Record<string, unknown>> = [], statuses: Record<string, string> = {}, generation = 1): EvidenceRecord => ({
      ref: `rr-${++n}`,
      kind: "other",
      generation,
      candidateDigest: digest,
      payload: {
        codingAgent: { status: "completed", output: priorPass(statuses, comments).output },
        producer: { operationId: `op-${n}`, stageId: "review", purpose: "review", readOnly: true, kind: "agent", executorId: "graphloom.coding-agent/run" },
      },
    });

    it("groups the sweep's passes on one candidate into one round, and never moves a round back", () => {
      const evidence = [pass("d1"), pass("d1"), pass("d1"), pass("d2"), pass("d3"), pass("d3"), pass("d4"), pass("d2")];
      const ledger = findingLedger(evidence);
      expect(ledger.passes.map((p) => p.round)).toEqual([1, 1, 1, 2, 3, 3, 4, 4]);
      expect(reviewRound(ledger, "d2")).toBe(4);
      expect(reviewRound(ledger, "d5")).toBe(5);
      expect([3, 4].map((r) => verifyOnly(r))).toEqual([false, true]);
      expect(reviewPhase(ledger, "d4")).toEqual({ round: 4, phase: "verify-only" });
      expect(reviewPhase(findingLedger(evidence.slice(0, 6)), "d3")).toEqual({ round: 3, phase: "discovery" });
    });

    it("counts rounds from evidence alone, so a resume or a validator's history view sees the same round", () => {
      const evidence = [pass("d1", [defect(1)]), pass("d2", [], { F1: "resolved" }), pass("d3"), pass("d4", [defect(4)], {}, 7), pass("d4", [defect(5)], {}, 9)];
      const ledger = findingLedger(evidence);
      expect(ledger.findings.map((f) => f.id)).toEqual(["F1"]);
      expect(ledger.followUps.map((f) => [f.comment.content, f.round])).toEqual([["defect at 4", 4], ["defect at 5", 4]]);
      expect(ledger.passes.at(-1)!.raised).toEqual([]);
      // The validator reads other candidates as history and only the latest pass on the current one.
      const validatorView = findingLedger([...evidence.slice(0, 3), evidence[4]!]);
      expect(validatorView.passes.at(-1)!.round).toBe(4);
      expect(validatorView.followUps.map((f) => f.comment.content)).toEqual(["defect at 5"]);
    });

    it("agrees with the validator on round and phase when the run returns to an earlier candidate", () => {
      // Codex review of #135: the controller shows the validator the other
      // candidates as history first, and only the latest pass on the current one.
      const reviewPass = (digest: string, generation: number, comments: Array<Record<string, unknown>> = []): EvidenceRecord => ({ ...pass(digest, comments, {}, generation), kind: "review" });
      const work = (digest: string, generation: number): EvidenceRecord => ({
        ref: `rw-${++n}`,
        kind: "other",
        generation,
        candidateDigest: digest,
        payload: { codingAgent: { status: "completed", output: {} }, producer: { operationId: `op-${n}`, stageId: "fix", purpose: "work", readOnly: false, kind: "agent", executorId: "graphloom.coding-agent/run" } },
      });
      const evidence = [
        work("d1", 1), reviewPass("d1", 1),
        work("d2", 2), reviewPass("d2", 2),
        work("d3", 3), reviewPass("d3", 3),
        work("d4", 4), reviewPass("d4", 4, [defect(4)]),
        work("d1", 5), reviewPass("d1", 5),
      ];
      const graph = findingLedger(evidence);
      const history = evidence.filter((e) => e.candidateDigest !== "d1");
      const current = [...evidence.filter((e) => e.candidateDigest === "d1" && e.kind !== "review"), evidence.at(-1)!];
      const validator = findingLedger([...history, ...current]);
      for (const ledger of [graph, validator]) {
        expect(ledger.findings).toEqual([]);
        expect(ledger.followUps.map((f) => [f.comment.content, f.round])).toEqual([["defect at 4", 4]]);
        expect(ledger.passes.at(-1)!.round).toBe(4);
        expect(reviewPhase(ledger, "d1")).toEqual({ round: 4, phase: "verify-only" });
      }
      expect(graph.passes.filter((p) => p.digest === "d4").map((p) => p.round)).toEqual(validator.passes.filter((p) => p.digest === "d4").map((p) => p.round));
      const result = validatorById("open-code-review")!.evaluate({ requirementId: "code-review", statement: "s", evidence: current, history, candidateDigest: "d1" }) as { status: string; reason: string };
      expect(result.status).toBe("passed");
    });

    it("still reopens a fixed finding the reviewer names again in a verification round", () => {
      const evidence = [pass("d1", [defect(1)]), pass("d2", [], { F1: "resolved" }), pass("d3"), pass("d4", [{ ...defect(1), finding: "F1" }])];
      const ledger = findingLedger(evidence);
      expect(ledger.findings[0]).toMatchObject({ id: "F1", state: "pending", regressedOn: "d4" });
      expect(ledger.followUps).toEqual([]);
    });
  });

  it("passes the code review requirement in a verification round that raises only new comments", () => {
    let n = 0;
    const pass = (digest: string, comments: Array<Record<string, unknown>> = []): EvidenceRecord => ({
      ref: `rv-${++n}`,
      kind: "review",
      generation: 1,
      candidateDigest: digest,
      payload: {
        codingAgent: { status: "completed", output: priorPass({}, comments).output },
        producer: { operationId: `op-${n}`, stageId: "review", purpose: "review", readOnly: true, kind: "agent", executorId: "graphloom.coding-agent/run" },
      },
    });
    const history = [pass("d1"), pass("d2"), pass("d3")];
    const evaluate = (current: EvidenceRecord[], earlier: EvidenceRecord[], digest: string) =>
      validatorById("open-code-review")!.evaluate({ requirementId: "code-review", statement: "s", evidence: current, history: earlier, candidateDigest: digest }) as { status: string; reason: string };
    const later = evaluate([pass("d4", [defect(4)])], history, "d4");
    expect(later.status).toBe("passed");
    expect(later.reason).toContain("1 follow-up(s) raised after the discovery rounds");
    // The same comment in round 3 is a finding and must be verified first.
    expect(evaluate([pass("d3", [defect(4)])], history.slice(0, 2), "d3").status).toBe("inconclusive");
  });
});

describe("the issues file", () => {
  interface FileIssue {
    id: string;
    severity: string;
    status: string;
    round: number;
    location: { path: string; startLine: number; endLine: number };
    history: Array<{ actor: string; from: string | null; to: string; note: string; round: number; candidate: string; evidence: string }>;
  }
  const parse = (text: string | undefined) => JSON.parse(text!) as { schema: string; issues: FileIssue[] };
  /** The fixer's edit: mark `id` fixed with a note, as the protocol asks. */
  const markFixed = (id: string, note: string) => (file: string | undefined) => {
    const f = parse(file);
    const i = f.issues.find((x) => x.id === id)!;
    i.history.push({ actor: "fixer", from: i.status, to: "fixed", note } as FileIssue["history"][number]);
    i.status = "fixed";
    return JSON.stringify(f, null, 2);
  };
  const setStatus = (id: string, status: string) => (file: string | undefined) => {
    const f = parse(file);
    f.issues.find((x) => x.id === id)!.status = status;
    return JSON.stringify(f);
  };
  const FIX_NOTE = "Close now waits with s.closeTimeout (pkg/timestamp/scheduler.go:5).";
  const REOPEN_NOTE = "Close bounds its wait, but trigger still blocks on the action (pkg/timestamp/scheduler.go:101-104).";
  const commandIds = (job: JobSpec) => (job.input as { commands?: Array<{ id: string }> }).commands?.map((c) => c.id) ?? [];
  const writtenBefore = (jobs: JobSpec[], job: JobSpec) => {
    const write = jobs.slice(0, jobs.indexOf(job)).filter((j) => commandIds(j).includes("issues-write")).at(-1)!;
    return parse(writtenJson((write.input as { commands: Array<{ argv: string[] }> }).commands[0]!.argv));
  };

  it("tracks a high finding from the reviewer's report to done: verified open, marked fixed by the fixer, verified done by the reviewer, listed in the pull request", () => {
    const { decision, jobs, evidence, issuesFile, issuesMarkdown } = simulate({
      reenter: 1,
      codeReviews: [reviewed([HANG]), priorPass({ I1: "still_present" }), notedPass("I1", "resolved", "Close bounds its wait now (pkg/timestamp/scheduler.go:5).")],
      fixerEdits: [undefined, markFixed("I1", FIX_NOTE)],
    });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const issueJobs = jobs.filter((j) => commandIds(j).some((id) => id.startsWith("issues-")));
    // The first review round wrote no file; the fixer got it before its second pass, and the graph read it back after.
    // The last write is delivery's, with what every review pass of the run produced.
    expect(issueJobs.map((j) => `${j.stageId}:${commandIds(j)[0]}`)).toEqual(["review:issues-write", "fix:issues-write", "fix:issues-read", "review:issues-write", "review:issues-write", "review:issues-write"]);
    for (const j of issueJobs) expect(j).toMatchObject({ kind: "command", readOnly: true, purpose: "diagnostic" });
    for (const j of issueJobs) expect(j.checkout).toBeUndefined();

    const work = jobs.filter((j) => j.purpose === "work");
    expect(work).toHaveLength(2);
    expect(assignment(work[0])).not.toContain(".graphloom/issues.json");
    const fixer = assignment(work[1]);
    expect(writtenBefore(jobs, work[1]!).issues.map((i) => `${i.id}:${i.status}`)).toEqual(["I1:open"]);
    expect(fixer).toContain("I1 [open] pkg/timestamp/scheduler.go:88-95 (high, bug): Close now waits forever");
    expect(fixer).toContain("They are the open, reopened and fixed issues in .graphloom/issues.json");
    expect(fixer).toContain('set its `status` to `fixed` and append to its `history` one entry {"actor": "fixer"');

    // The reviewer verifies the fixed issue by its id, with the fixer's note in front of it.
    const passes = passesOf(jobs);
    expect(assignment(passes[2])).toContain(`- I1 (fixed) pkg/timestamp/scheduler.go:88-95 (high, bug): Close now waits forever for an action that ignores cancellation. Fixer's note (an unverified claim): ${FIX_NOTE}`);
    expect(assignment(passes[2])).toContain("tracked in `.graphloom/issues.json`");
    expect(assignment(passes[2])).toContain("do not edit them");

    const file = parse(issuesFile);
    expect(file.schema).toBe("graphloom-issues-v1");
    expect(file.issues).toHaveLength(1);
    const i1 = file.issues[0]!;
    expect(i1).toMatchObject({ id: "I1", severity: "P1", status: "done", round: 1, location: { path: "pkg/timestamp/scheduler.go", startLine: 88, endLine: 95 } });
    expect(i1.history.map((h) => `${h.actor}:${h.from}->${h.to}@r${h.round}`)).toEqual(["verifier:null->open@r1", "fixer:open->fixed@r2", "reviewer:fixed->done@r2"]);
    expect(i1.history[1]).toMatchObject({ note: FIX_NOTE, candidate: "d2" });
    expect(i1.history[2]!.note).toBe("Close bounds its wait now (pkg/timestamp/scheduler.go:5).");
    // Each event names the evidence it rests on.
    for (const h of i1.history) expect(evidence.some((e) => e.ref === h.evidence)).toBe(true);
    expect(issuesMarkdown).toContain("| I1 | P1 (high) | done | `pkg/timestamp/scheduler.go:88-95` |");

    const { body } = deliverArgs(jobs);
    expect(body).toContain("## Review issues");
    expect(body).toContain("| I1 | P1 (high) | done | `pkg/timestamp/scheduler.go:88-95` | Close now waits forever for an action that ignores cancellation. | reviewer: Close bounds its wait now");
    const deliver = jobs.find((j) => commandIds(j).includes(COMMAND.deliver))!;
    expect((deliver.input as { commands: Array<{ argv: string[] }> }).commands[0]!.argv[2]).toContain("git rm -r -q --cached --ignore-unmatch -- .graphloom");
  });

  it("reopens a fixed issue with the reviewer's note, hands that note to the fixer, and accepts the next fix", () => {
    const { decision, jobs, issuesFile } = simulate({
      reenter: 2,
      codeReviews: [reviewed([HANG]), priorPass({ I1: "still_present" }), notedPass("I1", "still_present", REOPEN_NOTE), notedPass("I1", "resolved", "trigger no longer blocks.")],
      fixerEdits: [undefined, markFixed("I1", "Bounded Close's wait."), markFixed("I1", "trigger now runs the action in its own goroutine (scheduler.go:101).")],
    });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const work = jobs.filter((j) => j.purpose === "work");
    expect(work).toHaveLength(3);
    expect(writtenBefore(jobs, work[2]!).issues.map((i) => `${i.id}:${i.status}`)).toEqual(["I1:reopened"]);
    const latest = assignment(work[2]);
    expect(latest).toMatch(/- I1 \[reopened\] Reviewer, latest pass on the current candidate \(ev-\d+\): still present — Close bounds its wait, but trigger still blocks/);
    expect(latest).toContain(REOPEN_NOTE);
    // One reopening keeps the wording: the whole-class request is for the second.
    expect(latest).not.toContain("whole class");
    const i1 = parse(issuesFile).issues[0]!;
    expect(i1.status).toBe("done");
    expect(i1.history.map((h) => `${h.actor}:${h.from}->${h.to}`)).toEqual(["verifier:null->open", "fixer:open->fixed", "reviewer:fixed->reopened", "fixer:reopened->fixed", "reviewer:fixed->done"]);
    expect(i1.history[2]!.note).toBe(REOPEN_NOTE);
  });

  it("asks for a fix of the whole class when an issue is reopened a second time", () => {
    const { decision, jobs, issuesFile } = simulate({
      reenter: 3,
      codeReviews: [reviewed([HANG]), priorPass({ I1: "still_present" }), notedPass("I1", "still_present", REOPEN_NOTE), notedPass("I1", "still_present", REOPEN_NOTE), notedPass("I1", "resolved", "trigger no longer blocks.")],
      fixerEdits: [undefined, markFixed("I1", "Bounded Close's wait."), markFixed("I1", "trigger runs the action in its own goroutine."), markFixed("I1", "Every wait goes through one bounded helper.")],
    });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const work = jobs.filter((j) => j.purpose === "work");
    expect(work.length).toBeGreaterThanOrEqual(4);
    const first = assignment(work[1]);
    const second = assignment(work[2]);
    const third = assignment(work[3]);
    expect(first).not.toContain("whole class");
    expect(second).not.toContain("whole class");
    expect(third).toContain("I1 has been reopened 2 times");
    expect(third).toContain("the rule it enforces");
    expect(third).toContain("fix the whole class");
    expect(third).toContain("make the other paths impossible");
    expect(third).toContain("a test that covers the class");
    expect(parse(issuesFile).issues[0]!.history.filter((h) => h.to === "reopened")).toHaveLength(2);
  });

  it("rejects the fixer marking an issue done, restores the file, tells the fixer, and still lets only the reviewer close it", () => {
    const { decision, jobs, issuesFile } = simulate({
      reenter: 2,
      codeReviews: [reviewed([HANG]), priorPass({ I1: "still_present" }), notedPass("I1", "still_present", REOPEN_NOTE), notedPass("I1", "resolved", "fixed now")],
      fixerEdits: [undefined, setStatus("I1", "done"), markFixed("I1", FIX_NOTE)],
    });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const work = jobs.filter((j) => j.purpose === "work");
    // The rejected edit was undone before the reviewer and the next fixer pass saw the file.
    const passes = passesOf(jobs);
    expect(writtenBefore(jobs, passes[2]!).issues.map((i) => `${i.id}:${i.status}`)).toEqual(["I1:open"]);
    expect(assignment(passes[2])).toContain("- I1 (open) ");
    expect(assignment(work[2])).toContain(
      "- .graphloom/issues.json: the graph rejected your edit and restored the file: the fixer moved I1 from open to done: only the code reviewer marks an issue done.",
    );
    const i1 = parse(issuesFile).issues[0]!;
    expect(i1.history.map((h) => `${h.actor}:${h.from}->${h.to}`)).toEqual(["verifier:null->open", "graph:open->open", "fixer:open->fixed", "reviewer:fixed->done"]);
    expect(i1.history[1]!.note).toContain("rejected the fixer's edit: the fixer moved I1 from open to done");
  });

  it("retries a failed read of the fixer's edits instead of writing over them, and keeps the edits it reads", () => {
    const { decision, jobs, issuesFile } = simulate({
      reenter: 1,
      failReads: 1,
      codeReviews: [reviewed([HANG]), priorPass({ I1: "still_present" }), notedPass("I1", "resolved", "bounded")],
      fixerEdits: [undefined, markFixed("I1", FIX_NOTE)],
    });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const work = jobs.filter((j) => j.purpose === "work");
    const after = jobs.slice(jobs.indexOf(work[1]!) + 1).filter((j) => commandIds(j).some((id) => id.startsWith("issues-")));
    // The failed read is retried before any write; nothing overwrote the fixer's edit unread.
    expect(after.slice(0, 3).map((j) => commandIds(j)[0])).toEqual(["issues-read", "issues-read", "issues-write"]);
    const i1 = parse(issuesFile).issues[0]!;
    expect(i1.history.map((h) => `${h.actor}:${h.from}->${h.to}`)).toEqual(["verifier:null->open", "fixer:open->fixed", "reviewer:fixed->done"]);
    expect(i1.history[1]!.note).toBe(FIX_NOTE);
  });

  it("hands an issues file it cannot read back to the supervisor, leaving the fixer's edit in place", () => {
    const { decision, jobs, issuesFile } = simulate({
      reenter: 1,
      failReads: 99,
      codeReviews: [reviewed([HANG]), priorPass({ I1: "still_present" })],
      fixerEdits: [undefined, markFixed("I1", FIX_NOTE)],
    });
    expect(decision.action).toMatchObject({ type: "supervise", supervise: { reason: expect.stringContaining("could not read .graphloom/issues.json back after the fixer's last run (2 failed reads)") } });
    const work = jobs.filter((j) => j.purpose === "work");
    const after = jobs.slice(jobs.indexOf(work[1]!) + 1);
    expect(after.map((j) => commandIds(j)[0])).toEqual(["issues-read", "issues-read"]);
    // The worktree still holds the fixer's edit: the graph never restored over it.
    expect(parse(issuesFile).issues[0]!).toMatchObject({ status: "fixed" });
  });

  it("records the fixed step itself when the fixer forgot to mark an issue the reviewer finds resolved", () => {
    const { decision, issuesFile } = simulate({ reenter: 1, codeReviews: [reviewed([HANG]), priorPass({ I1: "still_present" }), priorPass({ I1: "resolved" })] });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const i1 = parse(issuesFile).issues[0]!;
    expect(i1.history.map((h) => `${h.actor}:${h.from}->${h.to}`)).toEqual(["verifier:null->open", "graph:open->fixed", "reviewer:fixed->done"]);
  });

  it("lists a refuted finding as dismissed", () => {
    const { decision, jobs, issuesFile } = simulate({
      codeReviews: [reviewed([HANG])],
      verifications: [verdicts({ finding: "F1", verdict: "refuted", reason: "Close bounds the wait with closeTimeout.", quotes: [BOUNDED] })],
      files: { "pkg/timestamp/scheduler.go": SCHEDULER },
    });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(parse(issuesFile).issues.map((i) => `${i.id}:${i.status}:${i.history[0]!.actor}`)).toEqual(["I1:dismissed:verifier"]);
    expect(deliverArgs(jobs).body).toContain("| I1 | P1 (high) | dismissed |");
  });

  it("restores the file from evidence before the next agent job after a resume, whatever the worktree holds", () => {
    const run = simulate({ codeReviews: [reviewed([HANG]), priorPass({ I1: "still_present" })] });
    expect(run.decision.action).toMatchObject({ type: "supervise" });
    const definition = createGraph().describe(BANYANDB);
    const receipts = run.receipts.filter((r) => r.stageId === "fix" || r.stageId === "triage");
    const view = (generation: number, evidence: EvidenceRecord[]): RunView => ({
      runId: "run",
      task: { request: `Fix apache/skywalking#${ISSUE}.`, repo: "../skywalking-banyandb" },
      current: { stageId: "fix", attempt: 2 },
      receipts,
      evidence: structuredClone(evidence),
      outstanding: [],
      budgets: { agentInvocations: 8, jobs: 8, decisions: 8, corrections: 8 },
      validatorBindings: definition.defaultValidators,
      generation,
      stateRevision: 1,
      activeVersion: "issue-fix@0.4.0",
      config: BANYANDB,
      candidateDigest: "d1",
      openAttempt: { fix: true },
    });
    // Resumed into a reentered Fix at a new generation: the file is written, from evidence, before the implementer runs.
    const resumed = advanceFix(view(5, run.evidence));
    expect(resumed.action).toMatchObject({ type: "dispatch", job: { kind: "command", readOnly: true } });
    const job = (resumed.action as { job: JobSpec }).job;
    expect(commandIds(job)).toEqual(["issues-write"]);
    const json = writtenJson((job.input as { commands: Array<{ argv: string[] }> }).commands[0]!.argv)!;
    expect(parse(json).issues.map((i) => `${i.id}:${i.status}`)).toEqual(["I1:open"]);
    expect(resumed.reason).toContain("restore the review issues file from evidence after a resume or reentry");
    // The same evidence always gives the same file, so a replay restores it byte for byte.
    const again = advanceFix(view(6, run.evidence));
    expect(writtenJson(((again.action as { job: JobSpec }).job.input as { commands: Array<{ argv: string[] }> }).commands[0]!.argv)).toBe(json);
    // Once written in this generation, the implementer runs next.
    const written: EvidenceRecord = {
      ref: "ev-written",
      kind: "command",
      generation: 5,
      candidateDigest: "d1",
      payload: { command: { id: "issues-write", argv: (job.input as { commands: Array<{ argv: string[] }> }).commands[0]!.argv, exitCode: 0, stdoutTail: "written\n", stderrTail: "" }, producer: { operationId: "op-w", stageId: "fix", purpose: "diagnostic", readOnly: true, kind: "command" } },
    };
    expect(advanceFix(view(5, [...run.evidence, written])).action).toMatchObject({ type: "dispatch", job: { purpose: "work" } });
  });
});

describe("qualification", () => {
  it("the installed validators pass every case", () => {
    const report = qualifyValidators(validatorById);
    expect(report.candidateMismatches).toEqual([]);
    expect(report.ok).toBe(true);
    expect(QUALIFICATION_CASES.length).toBeGreaterThan(30);
  });

  it("rejects a candidate that always passes, and requires the old version to reproduce a defect", () => {
    const lenient: Validator = { evaluate: () => ({ status: "passed", reason: "ok" }) };
    const report = qualifyValidators((id) => (id === "build-checks" ? lenient : validatorById(id)));
    expect(report.ok).toBe(false);
    expect(report.candidateMismatches.some((m) => m.startsWith("build-checks: lint fails"))).toBe(true);

    const fixed = qualifyValidators(validatorById, (id) => (id === "build-checks" ? lenient : validatorById(id)));
    expect(fixed.ok).toBe(true);
    expect(qualifyValidators(validatorById, validatorById).ok).toBe(false);
  });
});

describe("acceptance coverage before code review (#183)", () => {
  const SRC = "pkg/timestamp/scheduler.go";
  const SRC_TEST = "pkg/timestamp/scheduler_test.go";
  const ITEMS = [
    { id: "A1", text: "A running action is not reported as timed out." },
    { id: "A2", text: "The action's real outcome is logged when it ends." },
  ];
  const PLANNED: DecisionRecord = { ...PLAN, acceptance: ITEMS };
  const COVERED: DecisionRecord = {
    ...PLANNED,
    coverage: [
      { id: "A1", files: [SRC], tests: [{ file: SRC_TEST, name: TEST }] },
      { id: "A2", files: [SRC], tests: [{ file: SRC_TEST, name: "TestSchedulerLogsOutcome" }] },
    ],
  };
  const FILES = { [SRC]: "package timestamp\n", [SRC_TEST]: `package timestamp\n\nfunc ${TEST}(t *testing.T) {}\nfunc TestSchedulerLogsOutcome(t *testing.T) {}\n` };
  const implementerJobs = (jobs: JobSpec[]) => jobs.filter((j) => j.jobId === "implementer" && j.purpose === "work");
  const reviewJobs = (jobs: JobSpec[]) => passesOf(jobs);

  it("sends an implementer record that skips an item back before code review, naming the item", () => {
    const partial: DecisionRecord = { ...PLANNED, coverage: [COVERED.coverage![0]!] };
    const { decision, jobs, observed } = simulate({ plans: [PLANNED], implement: [partial, COVERED], files: FILES });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const work = implementerJobs(jobs);
    expect(work).toHaveLength(2);
    expect(assignment(work[1])).toContain("acceptance-coverage");
    expect(assignment(work[1])).toContain("A2 (The action's real outcome is logged when it ends.) has no entry in the record's coverage");
    expect(assignment(work[1])).not.toContain("A1 (A running");
    expect(observed).toEqual(expect.arrayContaining([SRC, SRC_TEST]));
    // The correction came first: no review job precedes the second implementer pass.
    expect(jobs.indexOf(reviewJobs(jobs)[0]!)).toBeGreaterThan(jobs.indexOf(work[1]!));
  });

  it("sends a record that names a file, or a test file, the change does not have back before code review", () => {
    const noFile: DecisionRecord = { ...COVERED, coverage: [{ ...COVERED.coverage![0]!, files: ["pkg/timestamp/missing.go"] }, COVERED.coverage![1]!] };
    const first = simulate({ plans: [PLANNED], implement: [noFile, COVERED], files: { ...FILES, "pkg/timestamp/missing.go": null } });
    expect(first.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(assignment(implementerJobs(first.jobs)[1])).toContain("file pkg/timestamp/missing.go does not exist in the change");
    const noTestFile: DecisionRecord = { ...COVERED, coverage: [{ ...COVERED.coverage![0]!, tests: [{ file: "pkg/timestamp/nope_test.go", name: TEST }] }, COVERED.coverage![1]!] };
    const second = simulate({ plans: [PLANNED], implement: [noTestFile, COVERED], files: { ...FILES, "pkg/timestamp/nope_test.go": null } });
    expect(assignment(implementerJobs(second.jobs)[1])).toContain("test file pkg/timestamp/nope_test.go does not exist in the change");
    expect(reviewJobs(second.jobs).length).toBeGreaterThan(0);
  });

  it("sends a record whose test title is not in its file, or has no title, back before code review", () => {
    const wrongName: DecisionRecord = { ...COVERED, coverage: [COVERED.coverage![0]!, { ...COVERED.coverage![1]!, tests: [{ file: SRC_TEST, name: "TestNeverWritten" }] }] };
    const { jobs } = simulate({ plans: [PLANNED], implement: [wrongName, COVERED], files: FILES });
    expect(assignment(implementerJobs(jobs)[1])).toContain(`test "TestNeverWritten" does not appear in ${SRC_TEST}`);
    const empty: DecisionRecord = { ...COVERED, coverage: [{ id: "A1", files: [], tests: [] }, COVERED.coverage![1]!] };
    expect(assignment(implementerJobs(simulate({ plans: [PLANNED], implement: [empty, COVERED], files: FILES }).jobs)[1])).toContain("A1 (A running action is not reported as timed out.) names no file and no test");
  });

  it("dispatches review for a complete record, with the acceptance list and the coverage map", () => {
    const { decision, jobs } = simulate({ plans: [PLANNED], implement: [COVERED], files: FILES });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(implementerJobs(jobs)).toHaveLength(1);
    const text = assignment(reviewJobs(jobs)[0]);
    expect(text).toContain("The issue's acceptance items, and where the implementer says each is implemented and tested");
    expect(text).toContain(`- A1: A running action is not reported as timed out. (files: ${SRC}; tests: ${SRC_TEST}: ${TEST})`);
    expect(text).toContain("- A2: The action's real outcome is logged when it ends.");
    // The implementer was told the list and what it owes.
    expect(assignment(implementerJobs(jobs)[0])).toContain("The record's acceptance lists 2 item(s): A1, A2");
  });

  it("gives the verifier the acceptance items a finding may cite and the issue as the run pinned it", () => {
    const { jobs } = simulate({ plans: [PLANNED], implement: [COVERED, COVERED], files: FILES, codeReviews: [reviewed([HANG])] });
    const verifier = jobs.find((j) => j.stageId === "review" && j.purpose === "diagnostic" && j.kind === "agent");
    const text = assignment(verifier);
    expect(text).toContain("The issue's acceptance items, by the ids a finding may cite (A1, A2, …)");
    expect(text).toContain("- A1: A running action is not reported as timed out.");
    expect(text).toContain("- A2: The action's real outcome is logged when it ends.");
    expect(text).toContain("The issue as the run pinned it, with its comments, is the authority for this run");
    expect(text).toContain("A finding that cites an acceptance item or a criterion of the issue is judged against that item's text above");
  });

  it("runs as before for a plan without an acceptance list: no check, no observation, no acceptance block", () => {
    const { decision, jobs, observed } = simulate({ files: FILES });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(implementerJobs(jobs)).toHaveLength(1);
    // The review's groundwork reads the changed files with commands, never by observing them.
    expect(observed).toEqual([CHANGES_PATH]);
    expect(assignment(reviewJobs(jobs)[0])).not.toContain("acceptance items");
    expect(assignment(implementerJobs(jobs)[0])).not.toContain("acceptance lists");
  });

  it("counts the correction against the normal budget and hands a persistent gap to the supervisor, never reviewing", () => {
    const { decision, jobs } = simulate({ plans: [PLANNED], implement: [PLANNED, PLANNED, PLANNED], files: FILES });
    expect(decision.action.type).toBe("supervise");
    expect(implementerJobs(jobs)).toHaveLength(3);
    expect(reviewJobs(jobs)).toHaveLength(0);
    expect(decision.reason).toContain("hand the unresolved acceptance coverage to the supervisor");
  });

  it("keeps the planner's list when the implementer's record drops it, and reads the contract as additive", () => {
    const { acceptance: _planned, ...dropped } = COVERED;
    const { decision, jobs } = simulate({ plans: [PLANNED], implement: [dropped], files: FILES });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(implementerJobs(jobs)).toHaveLength(1);
    const schema = JSON.parse(DECISION_RECORD_SCHEMA) as { required: string[]; properties: Record<string, unknown> };
    expect(Object.keys(schema.properties)).toEqual(expect.arrayContaining(["acceptance", "coverage"]));
    // Additive: neither is required, so a record from before 0.10.0 still parses and runs.
    expect(schema.required).not.toContain("acceptance");
    expect(schema.required).not.toContain("coverage");
    expect(parseDecisionRecord(JSON.stringify(PLAN))).toHaveProperty("record");
    expect(acceptanceItems(PLAN)).toEqual([]);
  });
});

describe("context documents (#195)", () => {
  const DESIGN = "# Relational design\n\nA join keeps duplicate matches.\n";
  const TICKETS = "# Tickets\n\nR01 is a bounded INNER JOIN.\n";
  const LOCAL = "# Local contract\n\nThe change documents its grammar.\n";
  const withContext = (context: unknown[]): unknown => {
    const profile = structuredClone(BANYANDB) as { issues: Record<string, unknown> };
    profile.issues.context = context;
    return profile;
  };
  const CROSS = withContext([
    { repo: "acme/private-design", path: "docs/relational-design.md", ref: "main" },
    { repo: "acme/private-design", path: "docs/relational-tickets.md" },
  ]);
  const SERVED = { "acme/private-design:docs/relational-design.md": DESIGN, "acme/private-design:docs/relational-tickets.md": TICKETS };
  const getFiles = (jobs: JobSpec[]) => jobs.filter((j) => j.executor?.id === "graphloom.github/get-file");
  const agents = (jobs: JobSpec[], purpose: string, stage: string) => jobs.filter((j) => j.kind === "agent" && j.purpose === purpose && j.stageId === stage);

  it("reads a cross-repository context once, in Fix, before any agent, and gives both documents to the planner, the implementer and the reviewer", () => {
    const { decision, jobs, evidence } = simulate({ profile: CROSS, contextFiles: SERVED });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    // One read job per document, read-only, in the profile's order, after the issue and its comments and before the plan.
    const reads = getFiles(jobs);
    expect(reads.map((j) => j.input)).toEqual([
      { owner: "acme", repo: "private-design", path: "docs/relational-design.md", ref: "main" },
      { owner: "acme", repo: "private-design", path: "docs/relational-tickets.md" },
    ]);
    for (const read of reads) expect(read).toMatchObject({ stageId: "fix", kind: "command", purpose: "diagnostic", readOnly: true });
    const firstAgent = jobs.findIndex((j) => j.kind === "agent");
    expect(jobs.indexOf(reads[1]!)).toBeLessThan(firstAgent);
    // The documents are evidence, with the blob sha and size the executor reported.
    const item = (evidence.find((e) => (e.payload as { github?: { operation?: string } }).github?.operation === "get-file")!.payload as { github: { item: Record<string, unknown> } }).github.item;
    expect(item).toMatchObject({ found: true, path: "docs/relational-design.md", size: Buffer.byteLength(DESIGN) });

    const plan = assignment(agents(jobs, "diagnostic", "fix")[0]);
    const work = assignment(agents(jobs, "work", "fix")[0]);
    const review = assignment(agents(jobs, "review", "review")[0]);
    for (const [who, text] of [["planner", plan], ["implementer", work], ["reviewer", review]] as const) {
      expect(text, who).toContain("## Context document: acme/private-design:docs/relational-design.md@main (");
      expect(text, who).toContain(DESIGN.trim());
      expect(text, who).toContain("## Context document: acme/private-design:docs/relational-tickets.md (");
      expect(text, who).toContain(TICKETS.trim());
    }
    // The planner may cite them in its acceptance items.
    expect(plan).toContain("an item's text may cite the document by its name");
    // The issue snapshot still comes first, and the planner is told whose authority wins.
    expect(plan.indexOf("Issue snapshot")).toBeLessThan(plan.indexOf("## Context document"));
    expect(plan).toContain("the issue's own acceptance criteria and maintainer comments still come first");
  });

  it("reads a document of the target repository from the worktree, once, and keeps the first reading when the file changes", () => {
    const profile = withContext([{ path: "docs/local.md" }]);
    const { decision, jobs, observed } = simulate({ profile, files: { "docs/local.md": LOCAL } });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(getFiles(jobs)).toEqual([]);
    expect(observed.filter((p) => p === "docs/local.md")).toHaveLength(1);
    expect(assignment(agents(jobs, "diagnostic", "fix")[0])).toContain(`## Context document: docs/local.md (`);
    expect(assignment(agents(jobs, "review", "review")[0])).toContain(LOCAL.trim());

    // A later observation of the same path (the implementer's own edit) never replaces the pinned one.
    const before: EvidenceRecord = { ref: "e1", kind: "file", generation: 1, candidateDigest: "d0", fingerprint: "a".repeat(64), payload: { path: "docs/local.md", bytes: LOCAL } };
    const after: EvidenceRecord = { ref: "e2", kind: "file", generation: 2, candidateDigest: "d1", fingerprint: "b".repeat(64), payload: { path: "docs/local.md", bytes: "# Edited\n" } };
    expect(readContext([before, after], { path: "docs/local.md" })).toMatchObject({ kind: "read", doc: { text: LOCAL, digest: "a".repeat(64), bytes: Buffer.byteLength(LOCAL) } });
  });

  it("does not read the documents again after a resume or a reentry", () => {
    const resumed = simulate({ profile: CROSS, contextFiles: SERVED, resumeAfterCandidate: 1 });
    expect(resumed.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(getFiles(resumed.jobs)).toHaveLength(2);
    const afterFix = simulate({ profile: CROSS, contextFiles: SERVED, resumeAfterFix: true });
    expect(getFiles(afterFix.jobs)).toHaveLength(2);
    // The pinned documents also reach a correction pass after the graph sends Fix back.
    const finding = { path: "pkg/timestamp/scheduler.go", start_line: 88, end_line: 95, category: "bug", severity: "high", content: "Close now waits forever for an action that ignores cancellation." };
    const back = simulate({ profile: CROSS, contextFiles: SERVED, graphReenters: {}, codeReviews: [reviewed([finding]), priorPass({ F1: "still_present" }), priorPass({ F1: "resolved" })] });
    expect(back.reenterDecisions).toBe(1);
    expect(getFiles(back.jobs)).toHaveLength(2);
    const work = agents(back.jobs, "work", "fix");
    expect(work).toHaveLength(2);
    expect(assignment(work[1])).toContain(DESIGN.trim());
  });

  it("stops with an incompatible-task reason, before any agent, when a document is missing", () => {
    const missing = simulate({ profile: CROSS, contextFiles: { "acme/private-design:docs/relational-design.md": DESIGN } });
    expect(missing.decision.action).toMatchObject({
      type: "stop",
      stop: { reason: "incompatible task", blocker: expect.stringContaining("the context document acme/private-design:docs/relational-tickets.md cannot be used: it does not exist at that ref"), retryable: false },
    });
    expect(missing.jobs.filter((j) => j.kind === "agent")).toEqual([]);
    const local = simulate({ profile: withContext([{ path: "docs/nope.md" }]), files: { "docs/nope.md": null } });
    expect(local.decision.action).toMatchObject({ type: "stop", stop: { reason: "incompatible task", blocker: expect.stringContaining("docs/nope.md cannot be used: the target repository has no such file at the base commit") } });
    expect(local.jobs.filter((j) => j.kind === "agent")).toEqual([]);
  });

  it("enforces the size bound on the documents together, naming them", () => {
    const big = "x".repeat(MAX_CONTEXT_BYTES / 2 + 1);
    const over = simulate({ profile: CROSS, contextFiles: { "acme/private-design:docs/relational-design.md": big, "acme/private-design:docs/relational-tickets.md": big } });
    expect(over.decision.action).toMatchObject({ type: "stop", stop: { reason: "incompatible task", blocker: expect.stringMatching(new RegExp(`more than the ${MAX_CONTEXT_BYTES} a run carries`)), retryable: false } });
    expect((over.decision.action as { stop: { blocker: string } }).stop.blocker).toContain("docs/relational-design.md");
    expect(over.jobs.filter((j) => j.kind === "agent")).toEqual([]);
    // Exactly the bound is fine.
    const half = { "acme/private-design:docs/relational-design.md": "y".repeat(MAX_CONTEXT_BYTES / 2), "acme/private-design:docs/relational-tickets.md": "z".repeat(MAX_CONTEXT_BYTES / 2) };
    const exact = simulate({ profile: CROSS, contextFiles: half });
    expect(exact.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    // Long documents are files, not prompt text, so they never crowd the issue out of the assignment.
    expect(exact.jobs.filter((j) => j.kind === "agent").every((j) => assignment(j).length < 20_000)).toBe(true);
  });

  const writes = (jobs: JobSpec[]) => jobs.filter((j) => (j.input as { commands?: Array<{ id: string }> } | undefined)?.commands?.some((c) => c.id.startsWith("context-write-")));
  const LONG = "L".repeat(20_000);
  const LONG_DOCS = Object.fromEntries(DOCS_OF(LONG));
  function DOCS_OF(text: string): Array<[string, string]> {
    return [
      ["acme/private-design:docs/relational-design.md", `# Design\n${text}\n"quoted" and \\backslashed\n`],
      ["acme/private-design:docs/relational-tickets.md", `# Tickets\n${text}\n`],
    ];
  }

  it("hands documents too long for a prompt to every agent job as read-only files, written from the evidence, and lists them in the assignment", () => {
    const { decision, jobs } = simulate({ profile: CROSS, contextFiles: LONG_DOCS });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(getFiles(jobs)).toHaveLength(2);
    // One command per document, in a read-only job, writing below .graphloom/context, before the first agent job.
    const written = writes(jobs);
    expect(written.length).toBeGreaterThan(0);
    expect(written[0]).toMatchObject({ stageId: "fix", kind: "command", purpose: "diagnostic", readOnly: true });
    const commands = (written[0]!.input as { commands: Array<{ id: string; argv: string[] }> }).commands;
    expect(commands.map((c) => c.id)).toEqual(["context-write-1", "context-write-2"]);
    expect(commands.map((c) => c.argv[4])).toEqual([".graphloom/context/01-relational-design.md", ".graphloom/context/02-relational-tickets.md"]);
    expect(writtenText(commands[0]!.argv, "context-write-1")!.text).toBe(LONG_DOCS["acme/private-design:docs/relational-design.md"]);
    expect(jobs.indexOf(written[0]!)).toBeLessThan(jobs.findIndex((j) => j.kind === "agent"));
    // Planner, implementer, reviewer: the listing, never the text.
    const plan = assignment(agents(jobs, "diagnostic", "fix")[0]);
    for (const text of [plan, assignment(agents(jobs, "work", "fix")[0]), assignment(agents(jobs, "review", "review")[0])]) {
      expect(text).toContain("Read them in full with your file tools before you start");
      expect(text).toMatch(/- \.graphloom\/context\/01-relational-design\.md: acme\/private-design:docs\/relational-design\.md@main \(.+, \d+ bytes\)/);
      expect(text).toContain("- .graphloom/context/02-relational-tickets.md: acme/private-design:docs/relational-tickets.md (");
      expect(text).not.toContain(LONG);
      expect(text).not.toContain("## Context document");
    }
    expect(plan.length).toBeLessThan(20_000);
    // Verifiers get the same list.
    const verifier = verificationInstruction(parseProfile(CROSS), { findings: [], background: "b", changed: [], context: contextDocuments(simulate({ profile: CROSS, contextFiles: LONG_DOCS }).evidence, parseProfile(CROSS)) });
    expect(verifier).toContain("- .graphloom/context/01-relational-design.md:");
    expect(verifier).not.toContain(LONG);
  });

  it("writes the files again after an implementer run and after a resume, never fetching them again", () => {
    const base = simulate({ profile: CROSS, contextFiles: LONG_DOCS });
    const resumed = simulate({ profile: CROSS, contextFiles: LONG_DOCS, resumeAfterCandidate: 1 });
    expect(resumed.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(writes(resumed.jobs).length).toBeGreaterThan(writes(base.jobs).length);
    expect(getFiles(resumed.jobs)).toHaveLength(2);
    // After an implementer run (which may have touched them) before the next agent job: at least the first write and one after the implementer.
    const work = base.jobs.findIndex((j) => j.kind === "agent" && j.purpose === "work");
    expect(writes(base.jobs).some((w) => base.jobs.indexOf(w) > work)).toBe(true);
  });

  it("hands a failed write of a context file to the supervisor, naming the file", () => {
    const failing = simulate({ profile: CROSS, contextFiles: LONG_DOCS, failContextWrites: true });
    expect(failing.decision.action).toMatchObject({ type: "supervise", supervise: { reason: expect.stringContaining("could not write the context document file .graphloom/context/01-relational-design.md") } });
    expect(failing.jobs.filter((j) => j.kind === "agent")).toEqual([]);
  });

  it("stops, naming the document, when one is too long to be written as a file, whatever the escapes cost", () => {
    // Quotes, backslashes and newlines: 142,500 bytes raw, under the bound for documents, about twice that serialized.
    const heavy = '"\\\n'.repeat(47_500);
    expect(Buffer.byteLength(heavy)).toBeLessThan(MAX_CONTEXT_BYTES);
    const { decision, jobs } = simulate({ profile: CROSS, contextFiles: { ...SERVED, "acme/private-design:docs/relational-design.md": heavy } });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "incompatible task", blocker: expect.stringMatching(/docs\/relational-design\.md@main \(142500 bytes\) is too long to hand to the agents as a file/), retryable: false } });
    expect(jobs.filter((j) => j.kind === "agent")).toEqual([]);
    // The same bytes without escapes fit.
    const plain = simulate({ profile: CROSS, contextFiles: { ...SERVED, "acme/private-design:docs/relational-design.md": "x".repeat(Buffer.byteLength(heavy)) } });
    expect(plain.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
  });

  it("fits an issue longer than an assignment: the plan's assignment points to the whole of it in a file", () => {
    // 70,000 characters of issue: the coding agent's assignment is at most 64,000.
    const { decision, jobs } = simulate({ issueBody: "w".repeat(70_000) });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const plan = agents(jobs, "diagnostic", "fix")[0]!;
    expect(assignment(plan).length).toBeLessThanOrEqual(ASSIGNMENT_BUDGET_CHARS);
    const file = /The complete assignment is the file (\.graphloom\/review\/assignment-[0-9a-f]{8}\.md)/.exec(assignment(plan))?.[1];
    expect(file).toBeDefined();
    // Written, whole, before the plan job that names it.
    const write = jobs.findIndex((j) => (j.input as { commands?: Array<{ argv: string[] }> } | undefined)?.commands?.some((c) => c.argv[4] === file));
    expect(write).toBeGreaterThanOrEqual(0);
    expect(write).toBeLessThan(jobs.indexOf(plan));
    const written = (jobs[write]!.input as { commands: Array<{ argv: string[] }> }).commands.find((c) => c.argv[4] === file)!;
    expect(written.argv.slice(6).join("")).toContain("w".repeat(70_000));
  });

  it("writes a file too long for one command in parts and joins them, so the file is whole", () => {
    // Quotes, backslashes and newlines cost two bytes each once serialized: 180,000 characters of issue are over one command.
    const { decision, jobs } = simulate({ issueBody: '"\\\n'.repeat(60_000) });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const plan = agents(jobs, "diagnostic", "fix")[0]!;
    const file = /The complete assignment is the file (\.graphloom\/review\/assignment-[0-9a-f]{8}\.md)/.exec(assignment(plan))?.[1]!;
    const commands = jobs.slice(0, jobs.indexOf(plan)).flatMap((j) => (j.input as { commands?: Array<{ id: string; argv: string[] }> } | undefined)?.commands ?? []);
    const join = commands.find((c) => c.argv[4] === file)!;
    expect(join.argv[2]).toContain('cat "$@" > "$dest"');
    const parts = join.argv.slice(5);
    expect(parts.length).toBeGreaterThan(1);
    // Every part is written before the join, each by one command within the executor's bounds; together they are the whole assignment.
    const written = parts.map((p) => commands.find((c) => c.argv[4] === p)!);
    for (const w of written) expect(commands.indexOf(w)).toBeLessThan(commands.indexOf(join));
    const whole = written.map((w) => w.argv.slice(6).join("")).join("");
    expect(whole).toContain('"\\\n'.repeat(60_000));
    expect(whole.startsWith("Plan a fix for")).toBe(true);
  });

  it("stops naming the field, the limit and the parts when an executor declares a bound the graph does not fit to", () => {
    const { decision, jobs } = simulate({ issueBody: "w".repeat(30_000), assignmentLimit: 20_000 });
    expect(decision.action).toMatchObject({
      type: "stop",
      stop: {
        reason: "incompatible task",
        blocker: expect.stringMatching(/does not fit what graphloom\.coding-agent\/run declares: assignment: must be at most 20000 characters\. The assignment as built is \d+ characters: the issue snapshot \(the issue and its comments\) 3\d{4}, and the instructions the rest; .*A resume of this run builds the same input/),
        retryable: false,
      },
    });
    // The plugin's own give-up (an executor input it built too large) declares no need: it stays a possible defect (core §8.1).
    expect((decision.action as { stop: { needs?: string } }).stop.needs).toBeUndefined();
    expect(jobs.filter((j) => j.kind === "agent")).toEqual([]);
  });

  it("runs as before for a profile without context: no read, no block", () => {
    const { jobs, decision } = simulate({});
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(getFiles(jobs)).toEqual([]);
    expect(assignment(agents(jobs, "diagnostic", "fix")[0])).not.toContain("Context document");
  });
});

describe("the final command tier (#196)", () => {
  const SMOKE = { id: "smoke", argv: ["make", "smoke"], timeoutMs: 600_000, requirement: "final-checks", tier: "final", label: "make smoke", section: "Smoke test" };
  const withFinal = (...commands: object[]): unknown => {
    const profile = structuredClone(BANYANDB) as { commands: object[] };
    profile.commands.push(...(commands.length > 0 ? commands : [SMOKE]));
    return profile;
  };
  const FINAL = withFinal();
  const finalJobs = (jobs: JobSpec[]) => jobs.filter((j) => j.stageId === "review" && j.purpose === "check");
  const reviewJobs = (jobs: JobSpec[]) => passesOf(jobs);
  const cheapJobs = (jobs: JobSpec[]) => jobs.filter((j) => j.stageId === "fix" && j.purpose === "check" && j.instruction === "Cheap candidate checks");
  const fullJobs = (jobs: JobSpec[]) => jobs.filter((j) => j.stageId === "fix" && j.purpose === "check" && j.instruction === "Full candidate checks");
  const SMOKE_FAILED: CommandResult = { exitCode: 2, stderr: "smoke: the join returned 3 rows, want 4\n" };

  it("declares a Review requirement only for a profile with final commands", () => {
    const plain = createGraph().describe(BANYANDB);
    expect(plain.stages.find((s) => s.id === "review")!.requirementIds).toEqual(["code-review"]);
    const final = createGraph().describe(FINAL);
    expect(final.stages.find((s) => s.id === "review")!.requirementIds).toEqual(["code-review", "final-checks"]);
    expect(final.stages.find((s) => s.id === "fix")!.requirementIds).toEqual(plain.stages.find((s) => s.id === "fix")!.requirementIds);
    expect(final.requirements.find((r) => r.id === "final-checks")!.statement).toBe("In a prepared checkout of the reviewed change, make smoke all pass and change no file.");
    expect(final.defaultValidators.find((b) => b.requirementId === "final-checks")).toMatchObject({ validatorId: "final-checks" });
    // The final command is not part of the candidate checks, in any tier.
    const profile = parseProfile(FINAL);
    for (const tier of [undefined, "cheap", "full"] as const) {
      expect(candidateCommands(profile, PLAN.test!, tier).map((c) => c.id)).not.toContain("smoke");
    }
  });

  it("runs once, after code review passes, in a checkout of the candidate, and reports it in the pull request", () => {
    const { decision, jobs, receipts } = simulate({ profile: FINAL, finals: [{ smoke: { report: JSON.stringify({ summary: ["| size | ns/op |", "|---|---|", "| 1,024 | 812 |"] }) } }] });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const runs = finalJobs(jobs);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ stageId: "review", kind: "command", purpose: "check", readOnly: true, checkout: { from: "candidate" } });
    expect((runs[0]!.input as { commands: Array<{ id: string; argv: string[]; timeoutMs: number }> }).commands).toEqual([{ id: "smoke", argv: ["make", "smoke"], timeoutMs: 600_000 }]);
    // After the review that passed, never before it, and before delivery.
    expect(jobs.indexOf(runs[0]!)).toBeGreaterThan(jobs.indexOf(reviewJobs(jobs).at(-1)!));
    const delivery = jobs.find((j) => (j.input as { commands?: Array<{ id: string }> }).commands?.[0]?.id === COMMAND.deliver)!;
    expect(jobs.indexOf(delivery)).toBeGreaterThan(jobs.indexOf(runs[0]!));
    expect(receipts.filter((r) => r.stageId === "review").map((r) => r.requirementId)).toEqual(["code-review", "final-checks"]);
    // The pull request names the command in its test plan and shows the report's summary, labelled as reported.
    const { body } = deliverArgs(jobs);
    expect(body).toContain("`make smoke`");
    expect(body).toContain("## Smoke test\nReported by `make smoke`; the run gated only on its exit status.\n\n| size | ns/op |\n|---|---|\n| 1,024 | 812 |");
  });

  it("runs once even when review needs several passes on the candidate", () => {
    // The first pass does not cover every file, so a second pass is needed.
    const { decision, jobs } = simulate({ profile: FINAL, codeReviews: [reviewed([], { total_files: 3, reviewed_files: 2, skipped: [] }), reviewed()] });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(reviewJobs(jobs)).toHaveLength(2);
    expect(finalJobs(jobs)).toHaveLength(1);
    expect(jobs.indexOf(finalJobs(jobs)[0]!)).toBeGreaterThan(jobs.indexOf(reviewJobs(jobs)[1]!));
    // A report without a summary still gets its section, saying what was gated.
    expect(deliverArgs(jobs).body).toContain("## Smoke test\nReported by `make smoke`; the run gated only on its exit status.");
  });

  it("does not run when review does not pass: the supervisor gets the review failure, no final job ran", () => {
    const finding = { path: "pkg/timestamp/scheduler.go", start_line: 88, end_line: 95, category: "bug", severity: "high", content: "Close now waits forever for an action that ignores cancellation." };
    const { decision, jobs } = simulate({ profile: FINAL, codeReviews: [reviewed([finding])] });
    expect(decision.action).toMatchObject({ type: "supervise" });
    expect(finalJobs(jobs)).toEqual([]);
  });

  it("sends Fix back with the failing final command's output, and the next candidate runs every tier again", () => {
    const { decision, jobs, reenterDecisions, decisions } = simulate({ profile: FINAL, graphReenters: {}, finals: [{ smoke: SMOKE_FAILED }, {}] });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(reenterDecisions).toBe(1);
    const reenter = decisions.find((d) => d.action.type === "reenter")!;
    expect(reenter.action).toMatchObject({ type: "reenter", reenter: { stageId: "fix", reason: expect.stringContaining("the final checks failed on the reviewed change") } });
    expect((reenter.action as { reenter: { reason: string } }).reenter.reason).toContain("smoke exited 2");
    expect((reenter.action as { reenter: { reason: string } }).reenter.reason).toContain("(reentry 1 of 4)");
    // The implementer is told what failed, with the output.
    const work = jobs.filter((j) => j.kind === "agent" && j.purpose === "work");
    expect(work).toHaveLength(2);
    expect(assignment(work[1])).toContain("Code review passed, but the final checks, which run once on the reviewed change, failed");
    expect(assignment(work[1])).toContain("smoke exited 2 in the candidate checkout");
    expect(assignment(work[1])).toContain("the join returned 3 rows, want 4");
    // The correction is a new candidate: both check tiers, code review and the final tier run again, in that order.
    expect(cheapJobs(jobs)).toHaveLength(2);
    expect(fullJobs(jobs)).toHaveLength(2);
    expect(reviewJobs(jobs).length).toBeGreaterThanOrEqual(2);
    expect(finalJobs(jobs)).toHaveLength(2);
    expect(jobs.indexOf(finalJobs(jobs)[0]!)).toBeLessThan(jobs.indexOf(work[1]!));
    expect(jobs.indexOf(work[1]!)).toBeLessThan(jobs.indexOf(cheapJobs(jobs)[1]!));
    expect(jobs.indexOf(cheapJobs(jobs)[1]!)).toBeLessThan(jobs.indexOf(finalJobs(jobs)[1]!));
  });

  it("counts a final failure against the review reentry cap, then hands the failure to the supervisor", () => {
    const { decision, jobs, reenterDecisions } = simulate({ profile: FINAL, graphReenters: { maxReentries: 1 }, finals: [{ smoke: SMOKE_FAILED }] });
    expect(reenterDecisions).toBe(1);
    expect(finalJobs(jobs)).toHaveLength(2);
    expect(decision.action).toMatchObject({ type: "supervise", supervise: { reason: expect.stringContaining("the final checks failed on the reviewed change: final-checks: smoke exited 2") } });
    // With no reentries allowed the first failure goes straight to the supervisor.
    const none = simulate({ profile: FINAL, finals: [{ smoke: SMOKE_FAILED }] });
    expect(none.reenterDecisions).toBe(0);
    expect(none.decision.action).toMatchObject({ type: "supervise" });
  });

  it("hands over a final failure that a reentry did not change, instead of running it again", () => {
    const { decision, jobs, reenterDecisions } = simulate({ profile: FINAL, graphReenters: {}, unchangedWork: [2], finals: [{ smoke: SMOKE_FAILED }] });
    expect(reenterDecisions).toBe(1);
    expect(decision.action).toMatchObject({ type: "supervise" });
    // The unchanged candidate already has its one final run.
    expect(finalJobs(jobs)).toHaveLength(1);
  });

  it("takes a pass on an earlier candidate as no proof of an acceptance item on the current one", () => {
    const profile = parseProfile(FINAL);
    const suite = profile.commands.find((c) => c.requirement === "passes")!.id;
    const file = { kind: "file" as const, payload: { path: "a_test.go", bytes: `func ${TEST}(t *testing.T) {}\n` } };
    const evidence = [
      ...[suite, "smoke"].map((id): EvidenceRecord => ({
        ref: id,
        kind: "command",
        candidateDigest: "d1",
        payload: { command: { id, argv: ["make", id], exitCode: 0, stdoutTail: "", stderrTail: "" }, checkout: { from: "candidate", base: "b", commit: "c", paths: CHANGED, prepared: true, mutations: [], phase: "run" }, producer: { operationId: `op-${id}`, stageId: id === "smoke" ? "review" : "fix", purpose: "check", readOnly: true, kind: "command" } },
      })),
      { ref: "a1", candidateDigest: "d1", ...file },
      { ref: "a2", candidateDigest: "d2", ...file },
    ] as EvidenceRecord[];
    const judged = (digest: string) =>
      checkAcceptance(
        [suite, "smoke"].map((id) => ({ requirement: id, verdict: "met" as const, evidence: "e", about: "change" as const, behavioral: true, quotes: [], tests: [{ check: id, file: id === suite ? "a_test.go" : "", name: id === suite ? TEST : "" }] })),
        { digest, files: fileIndex(evidence), checks: observedChecks(evidence, profile, digest, undefined), exclusions: [] },
      ).items;
    expect(judged("d1").map((i) => i.verdict)).toEqual(["met", "met"]);
    expect(judged("d2")).toEqual([suite, "smoke"].map((id) => expect.objectContaining({ verdict: "unverified", evidence: expect.stringContaining(`${id} did not run on the delivered change`) })));
  });

  it("fails a final command that leaves a file changed, even when it exits 0", () => {
    const profile = parseProfile(FINAL);
    const run = (mutations: string[]): EvidenceRecord => ({
      ref: "f1",
      kind: "command",
      candidateDigest: "d1",
      payload: { command: { id: "smoke", argv: ["make", "smoke"], exitCode: 0, stdoutTail: "", stderrTail: "" }, checkout: { from: "candidate", base: "b", commit: "c", paths: CHANGED, prepared: true, mutations, phase: "run" }, producer: { operationId: "op-f", stageId: "review", purpose: "check", readOnly: true, kind: "command" } },
    });
    const evaluate = (evidence: EvidenceRecord[]) => validatorById("final-checks")!.evaluate({ requirementId: "final-checks", statement: "s", evidence, candidateDigest: "d1", config: FINAL });
    expect(evaluate([run([])])).toMatchObject({ status: "passed" });
    expect(evaluate([run(["build/out.txt"])])).toMatchObject({ status: "failed", reason: expect.stringContaining("left files changed: build/out.txt") });
    expect(evaluate([])).toMatchObject({ status: "inconclusive" });
    // A run on another candidate is no evidence for this one.
    expect(evaluate([{ ...run([]), candidateDigest: "d0" }])).toMatchObject({ status: "inconclusive" });
    expect(profile.commands.at(-1)).toMatchObject({ id: "smoke", tier: "final" });
  });

  it("runs a profile without final commands exactly as before: no final job, no Review requirement, no section", () => {
    const { decision, jobs, receipts } = simulate({});
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(finalJobs(jobs)).toEqual([]);
    expect(receipts.filter((r) => r.stageId === "review").map((r) => r.requirementId)).toEqual(["code-review"]);
    expect(deliverArgs(jobs).body).not.toContain("Reported by");
  });

  describe("after a resume (#154)", () => {
    it("runs a final failure from before the latest resume once more, and passes", () => {
      const { decision, jobs, reenterDecisions } = simulate({ profile: FINAL, finals: [{ smoke: SMOKE_FAILED }, {}], resumeAfterFinal: 1 });
      expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
      expect(finalJobs(jobs)).toHaveLength(2);
      // The stale failure was not acted on: no reentry, no second implementer pass.
      expect(reenterDecisions).toBe(0);
      expect(jobs.filter((j) => j.kind === "agent" && j.purpose === "work")).toHaveLength(1);
    });

    it("acts on a failure recorded since the resume, so a failing command cannot loop", () => {
      const { decision, jobs } = simulate({ profile: FINAL, finals: [{ smoke: SMOKE_FAILED }], resumeAfterFinal: 1 });
      expect(finalJobs(jobs)).toHaveLength(2);
      expect(decision.action).toMatchObject({ type: "supervise", supervise: { reason: expect.stringContaining("smoke exited 2") } });
    });

    it("does not run a final command that passed before the resume again", () => {
      const { decision, jobs } = simulate({ profile: FINAL, resumeAfterFinal: 1 });
      expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
      expect(finalJobs(jobs)).toHaveLength(1);
    });
  });

  it("checks the tier and requirement a profile declares for a command", () => {
    const broken = (command: object) => () => parseProfile(withFinal(command));
    expect(broken({ ...SMOKE, requirement: "passes" })).toThrow(/a final tier command counts toward final-checks/);
    expect(broken({ ...SMOKE, tier: "full" })).toThrow(/only a final tier command may/);
    expect(broken({ ...SMOKE, tier: "last" })).toThrow(/tier must be cheap, full or final/);
    expect(broken({ ...SMOKE, requirement: "bench" })).toThrow(/requirement must be passes, builds, final-checks or bench-gates/);
    expect(broken({ ...SMOKE, section: "" })).toThrow(/section is a pull request heading/);
    expect(broken({ ...SMOKE, tier: undefined, requirement: "builds", section: "X" })).toThrow(/section is a pull request heading, for a final tier command only/);
    expect(broken(SMOKE)).not.toThrow();
    expect(broken({ ...SMOKE, section: undefined })).not.toThrow();
  });
});

describe("the banyandb-ql profile and its benchmark gates (#197)", () => {
  const QL = shippedProfile("banyandb-ql");
  const ql = parseProfile(QL);
  const REQUEST = "Implement hanahmily/banyandb-ql-design#7.";
  const DOCS = ["relational-design", "relational-tickets", "catalog-b-context"];
  const SERVED = Object.fromEntries(DOCS.map((d) => [`hanahmily/banyandb-ql-design:docs/${d}.md`, `# ${d}\n\nThe contract text of ${d}.\n`]));
  const SIZES = [
    { facts: 1_024, dimensions: 64 },
    { facts: 16_384, dimensions: 1_024 },
  ];
  type Json = Record<string, unknown>;
  /** A complete, passing `ql-bench-report/v1`, as a ticket's runner writes it, with `patch` applied by key. */
  const benchReport = (patch: (report: Json) => void = () => undefined): Json => {
    const samples = (base: number) =>
      [1, 2, 3, 4, 5].flatMap((pair) =>
        ["operator", "reference"].map((variant) => ({
          pair,
          order: pair % 2 === 1 ? "AB" : "BA",
          variant,
          nsPerOp: base * (variant === "operator" ? 1 : 40) + pair,
          allocBytesPerOp: 4_096,
          allocsPerOp: 12,
          retainedBytes: 65_536,
          rpcP50Ns: 900_000,
          rpcP95Ns: 1_400_000,
          rpcCpuNs: 700_000,
        })),
      );
    const report: Json = {
      schema: "ql-bench-report/v1",
      ticket: "R01",
      environment: { goVersion: "go1.26.10", commit: "a".repeat(40), baseCommit: "b".repeat(40), seed: 20261024, cpus: 4, memoryBytes: 8_589_934_592, swapBytes: 0 },
      budgets: { queryBytes: 268_435_456, perOperatorBytes: 134_217_728 },
      preflight: SIZES.map((s, i) => ({ ...s, fits: true, peakAccountedBytes: 1_000_000 * (i + 1), budgetBytes: 268_435_456 })),
      gates: { exactResults: { checked: 52_224, mismatches: 0 }, failedTimedCalls: { count: 0 }, accountedMemory: { peakBytes: 2_000_000, budgetBytes: 268_435_456 }, outstandingResources: { count: 0 } },
      cases: SIZES.map((size, i) => ({
        name: "join-unique",
        size,
        samples: samples(800 * (i + 1)),
        effects: [{ metric: "nsPerOp", comparison: "operator-vs-reference", estimate: -0.97, ciLow: -0.98, ciHigh: -0.96, confidence: 0.95 }],
      })),
    };
    patch(report);
    return report;
  };
  /** What the bench-gates command leaves as its report file: the wrapper's envelope. */
  const envelope = (report: Json): string => JSON.stringify({ harness: { image: "golang:1.26.10", imageGo: "go version go1.26.10 linux/amd64", cpus: 4, memory: "8g", memorySwap: "8g" }, report });
  const gates = (report: Json) => report.gates as Record<string, Record<string, number>>;
  const bench = (report: Json, o: Partial<CommandResult> = {}): Partial<Record<string, CommandResult>> => ({ "bench-gates": { report: envelope(report), ...o } });
  const finalRuns = (jobs: JobSpec[]) => jobs.filter((j) => j.stageId === "review" && j.purpose === "check");
  const work = (jobs: JobSpec[]) => jobs.filter((j) => j.kind === "agent" && j.purpose === "work");
  const run = (finals: Array<Partial<Record<string, CommandResult>>>, more: Partial<Scenario> = {}) =>
    simulate({ profile: QL, contextFiles: SERVED, finals, ...more }, REQUEST);

  it("derives from the banyandb profile: same project, environment checks, budgets and commands, plus the private tracker, the context and the benchmark", () => {
    const base = parseProfile(BANYANDB);
    expect(ql.name).toBe("banyandb-ql");
    expect(ql.project).toBe(base.project);
    expect(ql.budgets).toEqual(base.budgets);
    expect(ql.regression).toEqual(base.regression);
    expect(ql.harnesses).toEqual(base.harnesses);
    expect(ql.commands.slice(0, base.commands.length)).toEqual(base.commands);
    // The environment is banyandb's, plus one check that the benchmark's container runtime is there.
    expect(ql.environment.checks!.filter((c) => c.id !== "docker")).toEqual(base.environment.checks);
    expect(ql.environment.checks!.find((c) => c.id === "docker")!.argv[2]).toContain("docker info");
    // And one prepare output: at the base the tickets build on, `make check` formats api/ with bin/buf, which only `make generate` installs (api/Makefile defines BUF after lint-api.mk reads it, so the format target has no rule for it), so a checkout restored from the prepare cache needs the binary cached too.
    const prepare = (profile: typeof ql) => profile.environment.prepare!.map((c) => (c.id === "generate-proto" ? { ...c, outputs: c.outputs!.filter((o) => o !== "bin/buf") } : c));
    expect(ql.environment.prepare!.find((c) => c.id === "generate-proto")!.outputs).toContain("bin/buf");
    expect(prepare(ql)).toEqual(prepare(base));
    expect({ ...ql.environment, checks: undefined, prepare: undefined }).toEqual({ ...base.environment, checks: undefined, prepare: undefined });
    expect(ql.issues).toEqual({
      owner: "hanahmily",
      repo: "banyandb-ql-design",
      context: DOCS.map((d) => ({ repo: "hanahmily/banyandb-ql-design", path: `docs/${d}.md` })),
    });
    expect(ql.commands.at(-1)).toMatchObject({ id: "bench-gates", tier: "final", requirement: "bench-gates", section: "Benchmark" });
    expect(createGraph().describe(QL).stages.find((s) => s.id === "review")!.requirementIds).toEqual(["code-review", "bench-gates"]);
  });

  it("runs the benchmark in docker with the frozen resources, a golang image from go.mod, a read-only module cache that the environment names", () => {
    const argv = ql.commands.at(-1)!.argv;
    expect(argv.slice(0, 2)).toEqual(["sh", "-c"]);
    const script = argv[2]!;
    expect(script).toContain("docker run --rm --cpus=4 --memory=8g --memory-swap=8g");
    expect(script).toContain(`image="\${GRAPHLOOM_BENCH_IMAGE:-golang:$want}"`);
    expect(script).toContain("sed -n 's/^go //p' go.mod");
    expect(script).toContain('-v "$cache:/go/pkg/mod:ro"');
    expect(script).toContain('-v "$PWD:/src"');
    // The module cache is the operator's, not hard-coded.
    expect(script).toContain("GRAPHLOOM_BENCH_GOMODCACHE");
    expect(script).toContain("go env GOMODCACHE");
    expect(script).not.toContain("/srv/gomodcache");
    expect(script).toContain("make bench-ql-report");
    expect(script).toContain("build/bench/ql-report.json");
    // A missing target is an actionable failure.
    expect(script).toContain("this checkout has no make target bench-ql-report");
    expect(script).toContain("GOPROXY=off");
  });

  it("gives the planner and the implementer the context documents, the benchmark rules and the report schema, citing the rules' document", () => {
    const { jobs } = run([{}]);
    const plan = assignment(jobs.find((j) => j.kind === "agent" && j.purpose === "diagnostic" && j.stageId === "fix"));
    const implement = assignment(work(jobs)[0]);
    for (const text of [plan, implement]) {
      for (const d of DOCS) expect(text).toContain(`## Context document: hanahmily/banyandb-ql-design:docs/${d}.md (`);
      expect(text).toContain('docs/relational-tickets.md, "Benchmark rules for every ticket"');
      expect(text).toContain("docs/relational-tickets.md");
      expect(text).toContain('"schema":"ql-bench-report/v1"');
      expect(text).toContain("five paired repetitions with alternated order");
      expect(text).toContain("1,024 facts/64 dimension rows and 16,384 facts/1,024 dimension rows");
      expect(text).toContain("make bench-ql-report");
      expect(text).toContain("build/bench/ql-report.json");
      expect(text).toContain("timings are reported, never gated");
    }
    // The profile's notes are exactly the guidance the code documents.
    expect(ql.planning.notes!.join("\n")).toContain(BENCH_GUIDANCE);
    // The planner is told to keep the private design out of public text.
    expect(plan).toContain("do not cite the design repository, its issue numbers or its file names");
  });

  it("reaches delivery on a stub runner's passing report, with a Benchmark section, and neither Fixes nor the private repository in the commit or the pull request", () => {
    const report = benchReport();
    const { decision, jobs, receipts } = run([bench(report)]);
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(finalRuns(jobs)).toHaveLength(1);
    expect(receipts.filter((r) => r.stageId === "review").map((r) => r.requirementId)).toEqual(["code-review", "bench-gates"]);
    const { message, body } = deliverArgs(jobs);
    expect(body).toContain("## Benchmark\nReported by `make bench-ql-report` in docker (4 CPUs, 8 GiB, no extra swap) in golang:1.26.10, 4 CPUs, 8g memory, 8g memory+swap.");
    expect(body).toContain("Toolchain go1.26.10, commit aaaaaaaaaaaa on base bbbbbbbbbbbb, fixture seed 20261024.");
    expect(body).toContain("The run gated only on the hard gates below; timings are reported and never judged.");
    expect(body).toContain("Hard gates (all held):\n- Exact results: 52224 checked, 0 differ.\n- Failed timed calls: 0.\n- Accounted memory: peak 2000000 of a 268435456 byte budget.\n- Outstanding owned resources: 0.\n- Preflight 1,024/64 fits: peak 1000000 of 268435456 bytes.\n- Preflight 16,384/1,024 fits: peak 2000000 of 268435456 bytes.");
    expect(body).toContain("Reported only, not gated (medians of the paired samples):");
    expect(body).toContain("| join-unique (operator) | 1,024/64 | 5 | 803 | 4,096 | 12 | 65,536 | 900,000 | 1,400,000 | 700,000 |");
    expect(body).toContain("| join-unique (reference) | 16,384/1,024 | 5 | 64,003 |");
    expect(body).toContain("- join-unique, nsPerOp (operator-vs-reference): -0.97 [-0.98, -0.96] at 95%");
    // The test plan lists the benchmark among what passed.
    expect(body).toContain("`make bench-ql-report` in docker (4 CPUs, 8 GiB, no extra swap)");
    // Implements, not Fixes, and nothing of the private tracker.
    expect(message.split("\n").at(-1)).toMatch(/^Implements the Measure QL /);
    expect(body.split("\n")[0]).toMatch(/^### Implements the Measure QL /);
    for (const text of [message, body]) {
      expect(text).not.toContain("Fixes");
      expect(text).not.toContain("hanahmily");
      expect(text).not.toContain("banyandb-ql-design");
      expect(text).not.toMatch(/Fix hanahmily/);
    }
  });

  it("scrubs a reference to the private repository an agent wrote into the commit or the pull request", () => {
    const leaky: DecisionRecord = {
      ...PLAN,
      change: "Adds the join planner, per hanahmily/banyandb-ql-design#7 and https://github.com/hanahmily/banyandb-ql-design/blob/main/docs/relational-design.md (see hanahmily/banyandb-ql-design:docs/relational-tickets.md@main).",
      followUps: ["Revisit the fan-out case, as hanahmily/banyandb-ql-design#9 asks."],
    };
    const { decision, jobs } = run([bench(benchReport())], { plans: [leaky], implement: [leaky] });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const { message, body } = deliverArgs(jobs);
    for (const text of [message, body]) {
      expect(text).not.toMatch(/hanahmily|banyandb-ql-design/);
      expect(text).toContain("Adds the join planner, per and");
    }
    expect(body).toContain("- Revisit the fan-out case, as asks.");
    // Without the option nothing is scrubbed: the profile's own references stay.
    const kept = pullRequestDescription(parseProfile(BANYANDB), { issue: 1, issueTitle: "T", record: leaky, base: "abc", review: "r" });
    expect(kept).toContain("hanahmily/banyandb-ql-design#7");
  });

  it("sends Fix back when a hard gate fails, with the failing gate and its numbers, even though the command exited 0; the corrected change passes", () => {
    const failing = benchReport((r) => {
      gates(r).exactResults!.mismatches = 3;
    });
    const { decision, jobs, reenterDecisions, decisions } = run([bench(failing), bench(benchReport())], { graphReenters: {} });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(reenterDecisions).toBe(1);
    const reason = (decisions.find((d) => d.action.type === "reenter")!.action as { reenter: { reason: string } }).reenter.reason;
    expect(reason).toContain("bench-gates: bench-gates: hard gate failed, exact results: 3 of 52224 results differ from the oracle");
    const second = assignment(work(jobs)[1]);
    expect(second).toContain("Code review passed, but the final checks, which run once on the reviewed change, failed");
    expect(second).toContain("hard gate failed, exact results: 3 of 52224 results differ from the oracle");
    expect(finalRuns(jobs)).toHaveLength(2);
    // The next candidate ran every tier again before its benchmark.
    expect(jobs.filter((j) => j.stageId === "fix" && j.instruction === "Cheap candidate checks")).toHaveLength(2);
    expect(deliverArgs(jobs).body).toContain("## Benchmark");
  });

  it("names the same failure to the supervisor when the reentries run out", () => {
    const failing = benchReport((r) => {
      gates(r).outstandingResources!.count = 2;
    });
    const { decision } = run([bench(failing)]);
    expect(decision.action).toMatchObject({ type: "supervise", supervise: { reason: expect.stringContaining("outstanding resources: 2 owned resource(s) were not released") } });
  });

  it("fails a missing make target with a message the implementer can act on", () => {
    const missing: Partial<CommandResult> = {
      exitCode: 1,
      stderr: "bench-gates: this checkout has no make target bench-ql-report. The ticket's change must add it: it runs the ticket's benchmark runner and writes build/bench/ql-report.json (schema ql-bench-report/v1, given in the implementation guidance).\n",
    };
    const { decision, jobs } = run([{ "bench-gates": missing }, bench(benchReport())], { graphReenters: {} });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const second = assignment(work(jobs)[1]);
    expect(second).toContain("bench-gates exited 1 in the candidate checkout");
    expect(second).toContain("no make target bench-ql-report. The ticket's change must add it");
  });

  describe("the bench-gates validator", () => {
    const run1 = (command: Partial<CommandResult>, o: { mutations?: string[]; digest?: string } = {}): EvidenceRecord => ({
      ref: "b1",
      kind: "command",
      candidateDigest: o.digest ?? "d1",
      payload: {
        command: { id: "bench-gates", argv: ["sh"], exitCode: command.exitCode ?? 0, stdoutTail: command.stdout ?? "", stderrTail: command.stderr ?? "", ...(command.timedOut === true ? { timedOut: true } : {}), ...(command.report !== undefined ? { report: { text: command.report, truncated: false } } : {}) },
        checkout: { from: "candidate", base: "b", commit: "c", paths: CHANGED, prepared: true, mutations: o.mutations ?? [], phase: "run" },
        producer: { operationId: "op-b", stageId: "review", purpose: "check", readOnly: true, kind: "command" },
      },
    });
    const judge = (evidence: EvidenceRecord[]) => validatorById("bench-gates")!.evaluate({ requirementId: "bench-gates", statement: "s", evidence, candidateDigest: "d1", config: QL });
    const report = (patch?: (r: Json) => void, raw = false) => run1({ report: raw ? JSON.stringify(benchReport(patch)) : envelope(benchReport(patch)) });
    const failsWith = (patch: (r: Json) => void, text: RegExp) => expect(judge([report(patch)])).toMatchObject({ status: "failed", reason: expect.stringMatching(text) });

    it("passes a complete report whose hard gates hold, as an envelope or bare, and says timings are not judged", () => {
      expect(judge([report()])).toMatchObject({ status: "passed", reason: expect.stringContaining("every hard gate holds (52224 results exact, no failed timed call, peak 2000000 of 268435456 accounted bytes, no outstanding resource, both sizes fit); timings are reported, not judged") });
      expect(judge([report(undefined, true)])).toMatchObject({ status: "passed" });
    });

    it("fails each hard gate on its own, naming the numbers", () => {
      failsWith((r) => void (gates(r).exactResults!.mismatches = 1), /hard gate failed, exact results: 1 of 52224 results differ from the oracle/);
      failsWith((r) => void (gates(r).exactResults!.checked = 0), /no result was checked against the oracle/);
      failsWith((r) => void (gates(r).failedTimedCalls!.count = 4), /failed timed calls: 4 timed call\(s\) failed, and a failure is never a faster observation/);
      failsWith((r) => void (gates(r).accountedMemory!.peakBytes = 300_000_000), /accounted memory: peak 300000000 bytes exceeds the 268435456 byte budget/);
      failsWith((r) => void (gates(r).outstandingResources!.count = 1), /outstanding resources: 1 owned resource\(s\) were not released/);
    });

    it("fails a preflight that does not fit either size, or is missing one, whatever its own `fits` says", () => {
      failsWith((r) => void ((r.preflight as Json[])[1]!.fits = false), /preflight 16,384\/1,024: peak 2000000 bytes does not fit the 268435456 byte budget/);
      failsWith((r) => void ((r.preflight as Json[])[0]!.peakAccountedBytes = 999_999_999), /preflight 1,024\/64: peak 999999999 bytes does not fit/);
      failsWith((r) => void (r.preflight = (r.preflight as Json[]).slice(0, 1)), /preflight: no entry for 16,384\/1,024/);
      failsWith((r) => void delete r.gates, /exact results: the report gives no checked and mismatches counts/);
    });

    it("never judges a latency: the slowest possible timings and a worse-than-reference effect still pass", () => {
      const slow = (r: Json) => {
        for (const c of r.cases as Json[]) {
          for (const s of c.samples as Json[]) s.nsPerOp = 9e15;
          c.effects = [{ metric: "nsPerOp", comparison: "operator-vs-reference", estimate: 5_000, ciLow: 4_000, ciHigh: 6_000, confidence: 0.95 }];
        }
      };
      expect(judge([report(slow)])).toMatchObject({ status: "passed" });
    });

    it("fails an incomplete report: wrong schema, missing environment or budgets, a size without a case, fewer than five alternated pairs, an effect without an interval", () => {
      failsWith((r) => void (r.schema = "ql-bench-report/v0"), /the report is incomplete: schema is "ql-bench-report\/v0"/);
      failsWith((r) => void delete r.environment, /environment is missing/);
      failsWith((r) => void ((r.environment as Json).seed = undefined), /environment.seed is missing/);
      failsWith((r) => void (r.budgets = {}), /budgets must list the effective admission budgets/);
      failsWith((r) => void (r.cases = (r.cases as Json[]).slice(0, 1)), /no case at 16,384\/1,024/);
      failsWith((r) => void ((r.cases as Json[])[0]!.samples = ((r.cases as Json[])[0]!.samples as Json[]).slice(0, 6)), /join-unique: 3 paired repetition\(s\), want 5/);
      failsWith((r) => void ((r.cases as Json[])[0]!.samples = { pairs: 5 }), /join-unique: samples must list the raw samples, not count them/);
      failsWith((r) => void ((r.cases as Json[])[1]!.samples = { count: 10, pairs: 5, medians: {} }), /join-unique: samples must list the raw samples/);
      failsWith((r) => void ((r.cases as Json[]).forEach((c) => void (c.samples = (c.samples as Json[]).filter((s) => s.variant !== "reference")))), /a pair needs two variants measured against each other/);
      failsWith((r) => void ((r.cases as Json[])[0]!.samples = ((r.cases as Json[])[0]!.samples as Json[]).filter((s) => !(s.pair === 3 && s.variant === "reference"))), /pair 3 does not hold each variant exactly once/);
      failsWith((r) => void ((r.cases as Json[])[0]!.samples = [...((r.cases as Json[])[0]!.samples as Json[]), { pair: 6, order: "BA", variant: "operator", nsPerOp: 1, allocBytesPerOp: 1, retainedBytes: 1 }, { pair: 6, order: "BA", variant: "reference", nsPerOp: 1, allocBytesPerOp: 1, retainedBytes: 1 }]), /join-unique: 6 paired repetition\(s\), want 5/);
      failsWith((r) => void ((r.cases as Json[])[0]!.samples = ((r.cases as Json[])[0]!.samples as Json[]).map((s) => (s.pair === 2 && s.variant === "reference" ? { ...s, order: "AB" } : s))), /pair 2 has more than one order/);
      failsWith((r) => void ((r.cases as Json[])[0]!.samples = ((r.cases as Json[])[0]!.samples as Json[]).map((s) => ({ ...s, order: "AB" }))), /the pairs' order is not alternated/);
      failsWith((r) => void ((r.cases as Json[])[1]!.effects = [{ metric: "nsPerOp", estimate: 1 }]), /an effect needs a metric, an estimate and an interval/);
      failsWith((r) => void ((r.cases as Json[])[1]!.effects = []), /no paired effect estimate/);
      failsWith((r) => void delete ((r.cases as Json[])[0]!.samples as Json[])[0]!.retainedBytes, /every sample needs nsPerOp, allocBytesPerOp and retainedBytes/);
    });

    it("fails a command that did not succeed, left a file changed, or wrote no readable report; stays inconclusive before the benchmark ran", () => {
      expect(judge([run1({ exitCode: 2, report: envelope(benchReport()) })])).toMatchObject({ status: "failed", reason: "bench-gates exited 2" });
      expect(judge([run1({ timedOut: true, exitCode: 0, report: envelope(benchReport()) })])).toMatchObject({ status: "failed", reason: "bench-gates timed out" });
      expect(judge([run1({ report: envelope(benchReport()) }, { mutations: ["Makefile"] })])).toMatchObject({ status: "failed", reason: expect.stringContaining("left files changed: Makefile") });
      expect(judge([run1({ report: "" })])).toMatchObject({ status: "failed", reason: expect.stringContaining("is not valid JSON") });
      expect(judge([run1({ report: envelope(benchReport()).slice(0, 2_000) })])).toMatchObject({ status: "failed", reason: expect.stringContaining("is not valid JSON") });
      expect(judge([run1({ report: "[1,2]" })])).toMatchObject({ status: "failed", reason: expect.stringContaining("not a JSON object") });
      expect(judge([])).toMatchObject({ status: "inconclusive" });
      expect(judge([run1({ report: envelope(benchReport()) }, { digest: "d0" })])).toMatchObject({ status: "inconclusive" });
    });

    it("reads a stubbed command's report from its stdout when the run keeps no report file", () => {
      expect(judge([run1({ stdout: envelope(benchReport()) })])).toMatchObject({ status: "passed" });
    });
  });

  it("runs a rehearsal scenario with stubbed commands: the stub's report from stdout reaches delivery; a failing gate in it does not", () => {
    // `graphloom rehearse` stubs a command from the scenario's `commands` map, which carries stdout and no report file.
    const passing = run([{ "bench-gates": { stdout: envelope(benchReport()) } }]);
    expect(passing.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(deliverArgs(passing.jobs).body).toContain("## Benchmark");
    const failing = run([{ "bench-gates": { stdout: envelope(benchReport((r) => void (gates(r).failedTimedCalls!.count = 1))) } }]);
    expect(failing.decision.action.type).toBe("supervise");
  });
});

describe("Triage, the graph's first node (0.20.0)", () => {
  const SKIPPED = (decision: GraphDecision) => decision.action as { type: string; stop?: { reason: string; blocker?: string; evidenceRefs?: string[]; outcome?: string } };
  const THIS = `apache/skywalking#${ISSUE}`;
  /**
   * A timeline event: `number` cross-references the issue, from a pull request or a plain issue. A pull request's
   * text closes `closes` (by default this issue, as `Fixes #N` does; `[]` is a plain mention; `null` a read without
   * the field, from an executor older than it).
   */
  const crossRef = (number: number, state: string, o: { merged?: boolean; plain?: boolean; repository?: string; closes?: string[] | null } = {}) => ({
    event: "cross-referenced",
    createdAt: "2026-11-01T00:00:00Z",
    actor: "dev",
    source: {
      number,
      repository: o.repository ?? "apache/skywalking",
      url: `https://github.com/apache/skywalking/pull/${number}`,
      state,
      pullRequest: o.plain === true ? null : { merged: o.merged === true, headRef: null, title: null, ...(o.closes === null ? {} : { closes: o.closes ?? [THIS] }) },
    },
  });
  const pull = (number: number, ref: string, state = "open", merged = false, owner = "apache") => ({ number, state, merged, head: { ref, sha: "abc", label: `${owner}:${ref}` }, base: { ref: "main", sha: "def", label: "apache:main" } });
  const reads = (jobs: JobSpec[]) => jobs.filter((j) => j.stageId === "triage").map((j) => j.executor!.id.split("/")[1]);
  const skipped = (scenario: Scenario) => {
    const run = simulate(scenario);
    // A success with the outcome `skipped`, so no operator surface reads it as delivered work.
    expect(SKIPPED(run.decision)).toMatchObject({ type: "stop", stop: { reason: "complete", blocker: run.decision.reason, outcome: "skipped" } });
    expect(run.decision.reason).toMatch(/^skipped \(nothing delivered\): /);
    // No agent ran and nothing was delivered: four reads and the validation.
    expect(run.jobs.map((j) => j.executor!.id)).toEqual(["graphloom.github/get-issue", "graphloom.github/list-issue-timeline", "graphloom.github/list-issue-closing-pulls", "graphloom.github/list-pulls"]);
    expect(run.receipts.map((r) => `${r.stageId}/${r.requirementId}`)).toEqual(["triage/triaged"]);
    return run;
  };

  it("reads the issue, its timeline, its closing references and every pull request before Fix, and proceeds when there is none", () => {
    const run = simulate({ pulls: [pull(5, "someone/else")], timeline: [crossRef(9, "open", { plain: true })] });
    expect(reads(run.jobs)).toEqual(["get-issue", "list-issue-timeline", "list-issue-closing-pulls", "list-pulls"]);
    expect(run.jobs[1]!.input).toEqual({ owner: "apache", repo: "skywalking", number: ISSUE, perPage: 100, maxPages: 5 });
    expect(run.jobs[2]!.input).toEqual({ owner: "apache", repo: "skywalking", number: ISSUE, perPage: 50, maxPages: 2 });
    // The pull requests are read where the delivered one is opened: the task repository (profile project), not the tracker.
    expect(run.jobs[3]!.input).toEqual({ owner: "apache", repo: "skywalking-banyandb", state: "all", perPage: 100, maxPages: 3 });
    expect(run.jobs.every((j) => j.executor === undefined || j.executor.id.startsWith("graphloom.github/") || j.executor.id === "graphloom.coding-agent/run")).toBe(true);
    expect(run.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(run.receipts.map((r) => r.stageId)).toContain("fix");
    // The receipt says what it decided, from the evidence.
    expect(run.receipts[0]).toMatchObject({ stageId: "triage", requirementId: "triaged" });
  });

  it("skips an issue with an open pull request whose text closes it, naming the pull request", () => {
    const run = skipped({ timeline: [crossRef(77, "open")] });
    expect(run.decision.reason).toBe("skipped (nothing delivered): pull request #77 (open, closing keyword) already closes apache/skywalking#14111");
    expect(SKIPPED(run.decision).stop!.evidenceRefs).toHaveLength(4);
  });

  it("skips an issue whose closing pull request is merged", () => {
    expect(skipped({ timeline: [crossRef(78, "closed", { merged: true })] }).decision.reason).toContain("pull request #78 (merged, closing keyword)");
  });

  it("skips an issue whose closing pull request was closed without merging", () => {
    expect(skipped({ timeline: [crossRef(79, "closed")] }).decision.reason).toContain("pull request #79 (closed, closing keyword)");
  });

  it("goes on to Fix when merged pull requests only mention the issue (follow-ups split off from another one), naming them as context", () => {
    // The real case: #37 delivered another issue and lists this one among the follow-ups its review split off.
    const run = simulate({ timeline: [crossRef(37, "closed", { merged: true, closes: ["apache/skywalking#36"] }), crossRef(38, "open", { closes: [] })] });
    expect(run.receipts.map((r) => r.stageId)).toContain("fix");
    const triage = run.receipts.find((r) => r.stageId === "triage")!;
    const reason = validatorById("triage-decision")!.evaluate({ requirementId: "triaged", statement: "s", evidence: run.evidence.filter((e) => triage.evidenceRefs.includes(e.ref)), config: BANYANDB, request: `Fix ${THIS}.` }) as { reason: string };
    expect(reason.reason).toBe(`proceed: no pull request closes ${THIS} (by a closing keyword, a GitHub closing reference or the head branch fix/${ISSUE}) and the issue is open; mentioned only by #37 (merged), #38 (open)`);
  });

  it("skips on a closing keyword naming the issue by owner/repo#N, in any case, from another repository's pull request", () => {
    // What the executor reads from `CLOSES Apache/Skywalking#N` in a fork's pull request: lower-cased, qualified.
    expect(skipped({ timeline: [crossRef(12, "open", { repository: "someone/fork", closes: [THIS.toLowerCase()] })] }).decision.reason).toContain("someone/fork#12 (open, closing keyword)");
    // `Fixes #N` in another repository's pull request closes that repository's #N, not this issue.
    expect(simulate({ timeline: [crossRef(13, "open", { repository: "someone/fork", closes: [`someone/fork#${ISSUE}`] })] }).receipts.map((r) => r.stageId)).toContain("fix");
  });

  it("skips an issue GitHub records a closing reference for (a closing keyword or a Development link), with no closing text the timeline shows", () => {
    const run = skipped({ timeline: [crossRef(90, "open", { closes: [] })], closing: [{ number: 90, repository: "apache/skywalking", url: "u", state: "open", headRef: "topic" }, { number: 7, repository: "apache/skywalking-banyandb", state: "merged", headRef: "x" }] });
    expect(run.decision.reason).toBe("skipped (nothing delivered): pull requests #90 (open, GitHub closing reference), apache/skywalking-banyandb#7 (merged, GitHub closing reference) already close apache/skywalking#14111");
  });

  it("skips an issue with a pull request on the branch the graph delivers, with no cross-reference (a private reference keeps the number out)", () => {
    const run = skipped({ pulls: [pull(80, `fix/${ISSUE}`)] });
    expect(run.decision.reason).toBe("skipped (nothing delivered): pull request #80 (open, head branch) already closes apache/skywalking#14111");
    // A branch for another issue is not this issue's pull request.
    expect(simulate({ pulls: [pull(81, `fix/${ISSUE + 1}`), pull(82, `rehearsal/x/fix-${ISSUE}`)] }).receipts.map((r) => r.stageId)).toContain("fix");
  });

  it("names one pull request found several ways once, and counts the rest", () => {
    const run = skipped({ timeline: [crossRef(80, "open"), crossRef(81, "open"), crossRef(82, "open"), crossRef(83, "closed", { merged: true }), crossRef(90, "open", { plain: true })], closing: [{ number: 80, repository: "apache/skywalking", state: "open" }], pulls: [pull(80, `fix/${ISSUE}`)] });
    expect(run.decision.reason).toBe("skipped (nothing delivered): pull requests #80 (open, closing keyword and GitHub closing reference and head branch), #81 (open, closing keyword), #82 (open, closing keyword) and 1 more already close apache/skywalking#14111");
  });

  it("skips a closed issue, and says so beside a pull request", () => {
    expect(skipped({ issueState: "closed" }).decision.reason).toBe("skipped (nothing delivered): apache/skywalking#14111 is closed");
    expect(skipped({ issueState: "closed", timeline: [crossRef(77, "closed", { merged: true })] }).decision.reason).toContain("; the issue is closed");
  });

  it("ignores a cross-reference from a plain issue, and names a pull request from another repository by it", () => {
    expect(simulate({ timeline: [crossRef(9, "open", { plain: true })] }).receipts.map((r) => r.stageId)).toContain("fix");
    expect(skipped({ timeline: [crossRef(12, "open", { repository: "someone/fork" })] }).decision.reason).toContain("pull request someone/fork#12 (open, closing keyword)");
  });

  it("escalates a timeline read that does not say what its pull requests close, rather than guessing", () => {
    const stale = simulate({ timeline: [crossRef(37, "closed", { merged: true, closes: null })] });
    expect(stale.decision.action).toMatchObject({ type: "supervise" });
    expect(JSON.stringify(stale.decision.action)).toContain("--update-executors");
    expect(stale.receipts).toEqual([]);
  });

  describe("the request's override for one run", () => {
    const request = (...lines: string[]) => [`Fix ${THIS}.`, ...lines].join("\n");

    it("leaves out the pull requests ignorePullRequests names, and still skips on another that closes the issue", () => {
      const ignored = simulate({ timeline: [crossRef(37, "closed", { merged: true })], pulls: [pull(37, `fix/${ISSUE}`, "closed", true)] }, request("ignorePullRequests: [37]"));
      expect(ignored.receipts.map((r) => r.stageId)).toContain("fix");
      const still = simulate({ timeline: [crossRef(37, "closed", { merged: true }), crossRef(39, "open")] }, request("ignorePullRequests: [#37]"));
      expect(still.decision.reason).toBe("skipped (nothing delivered): pull request #39 (open, closing keyword) already closes apache/skywalking#14111; the request ignores #37 (merged, closing keyword)");
      // A closed issue stays skipped: ignoring a pull request does not reopen it.
      expect(simulate({ issueState: "closed", timeline: [crossRef(37, "closed", { merged: true })] }, request("ignorePullRequests: [37]")).decision.reason).toContain("apache/skywalking#14111 is closed");
    });

    it("goes on to Fix with force: true whatever the reads found, a closed issue included", () => {
      const forced = simulate({ issueState: "closed", timeline: [crossRef(37, "closed", { merged: true })], pulls: [pull(80, `fix/${ISSUE}`)] }, request("force: true"));
      expect(forced.receipts.map((r) => r.stageId)).toContain("fix");
      // The planner is shown the request without the override lines.
      const plan = forced.jobs.find((j) => j.kind === "agent")!;
      expect(assignment(plan)).not.toContain("force: true");
      expect(simulate({ timeline: [crossRef(37, "open")] }, request("force: false")).decision.reason).toMatch(/^skipped \(nothing delivered\)/);
    });

    it("refuses a malformed override line instead of silently ignoring it", () => {
      for (const line of ["force: yes", "ignorePullRequests: 37", "ignorePullRequests: [x]"]) {
        const run = simulate({ timeline: [crossRef(37, "open")] }, request(line));
        expect(run.decision.action).toMatchObject({ type: "stop", stop: { reason: "incompatible task", retryable: false } });
        expect(run.jobs).toEqual([]);
      }
    });

    it("parses only lines of their own", () => {
      expect(triageOverride("Fix #1.\nignorePullRequests: [37, #39]\n  force: true")).toEqual({ override: { ignorePullRequests: [37, 39], force: true } });
      expect(triageOverride("Fix #1; we could force: true it")).toEqual({ override: { ignorePullRequests: [], force: false } });
      expect(triageOverride("force: true\nforce: false")).toMatchObject({ problem: expect.stringContaining("twice") });
      // A pull request number written #37 on an override line is never taken for the issue.
      expect(requestedIssue("ignorePullRequests: [#37]\nFix #40.", PROFILE)).toBe(40);
      const run = simulate({ timeline: [crossRef(37, "open")] }, `ignorePullRequests: [#37]\nFix #${ISSUE}.`);
      expect(run.jobs[0]!.input).toMatchObject({ number: ISSUE });
      expect(run.receipts.map((r) => r.stageId)).toContain("fix");
    });
  });

  it("never proceeds on a read it did not get: a failed read is retried, then handed to the supervisor", () => {
    const once = simulate({ failTriageReads: { "graphloom.github/list-pulls": 1 } });
    expect(reads(once.jobs)).toEqual(["get-issue", "list-issue-timeline", "list-issue-closing-pulls", "list-pulls", "list-pulls"]);
    expect(once.receipts.map((r) => r.stageId)).toContain("fix");
    const twice = simulate({ failTriageReads: { "graphloom.github/list-issue-timeline": 2 } });
    expect(reads(twice.jobs)).toEqual(["get-issue", "list-issue-timeline", "list-issue-timeline"]);
    expect(twice.decision.action).toMatchObject({ type: "supervise" });
    expect(JSON.stringify(twice.decision.action)).toContain("rate limit exceeded");
    expect(twice.receipts).toEqual([]);
    expect(twice.jobs.some((j) => j.kind === "agent")).toBe(false);
  });

  it("retries a failure from before the operator's resume rather than stopping on it", () => {
    const view = (evidence: EvidenceRecord[], resume?: RunView["resume"]): RunView => ({
      runId: "run",
      task: { request: `Fix apache/skywalking#${ISSUE}.`, repo: "../r" },
      current: { stageId: "triage", attempt: 1 },
      receipts: [],
      evidence,
      outstanding: [],
      budgets: { agentInvocations: 8, jobs: 8, decisions: 8, corrections: 8 },
      validatorBindings: [],
      generation: 3,
      stateRevision: 1,
      activeVersion: "issue-fix@0.20.0",
      config: BANYANDB,
      ...(resume !== undefined ? { resume } : {}),
    });
    const failure = (ref: string, generation: number): EvidenceRecord => ({
      ref,
      kind: "other",
      generation,
      payload: { executorFailure: { operationId: ref, stageId: "triage", attempt: 1, executor: { id: "graphloom.github/get-issue", version: "1" }, status: "failed", summary: "GitHub answered 502" }, producer: { operationId: ref, stageId: "triage", purpose: "diagnostic", readOnly: true, kind: "command", executorId: "graphloom.github/get-issue" } },
    });
    const failures = [failure("f1", 1), failure("f2", 1)];
    expect(advanceFix(view(failures)).action).toMatchObject({ type: "supervise" });
    expect(advanceFix(view(failures, { generation: 3, at: "2026-11-30T00:00:00.000Z", pluginUpdated: false })).action).toMatchObject({ type: "dispatch", job: { stageId: "triage" } });
  });

  it("escalates a timeline that stopped before its last page when no pull request was found, but skips on one it did find", () => {
    const partial = simulate({ timelineComplete: false });
    expect(partial.decision.action).toMatchObject({ type: "supervise" });
    expect(JSON.stringify(partial.decision.action)).toContain("stopped before its last page");
    expect(partial.receipts).toEqual([]);
    skipped({ timelineComplete: false, timeline: [crossRef(77, "open")] });
  });

  it("notes a pull request listing that stopped early, but proceeds on it", () => {
    const run = simulate({ pullsComplete: false });
    expect(run.receipts.find((r) => r.stageId === "triage")).toBeDefined();
    expect(run.receipts.map((r) => r.stageId)).toContain("fix");
  });

  it("is never repeated once accepted: a resumed run goes on without reading again, and a skip stays a skip", () => {
    const run = simulate({ timeline: [crossRef(77, "open")] });
    const definition = createGraph().describe(BANYANDB);
    const view = (receipts: Receipt[]): RunView => ({
      runId: "run",
      task: { request: `Fix apache/skywalking#${ISSUE}.`, repo: "../r" },
      current: { stageId: "triage", attempt: 1 },
      receipts,
      evidence: run.evidence,
      outstanding: [],
      budgets: { agentInvocations: 8, jobs: 8, decisions: 8, corrections: 8 },
      validatorBindings: definition.defaultValidators,
      generation: 4,
      stateRevision: 9,
      activeVersion: "issue-fix@0.20.0",
      config: BANYANDB,
      resume: { generation: 4, at: "2026-11-30T00:00:00.000Z", pluginUpdated: false },
      topology: { start: "triage", terminal: ["triage", "review"], edges: definition.edges!, implicit: false, path: [{ stageId: "triage", attempt: 1 }] },
    });
    expect(advanceFix(view(run.receipts)).action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    // Not accepted yet: the reads already made are used, not repeated.
    expect(advanceFix(view([])).action).toMatchObject({ type: "validate", validate: { stageId: "triage" } });
  });

  it("proceeds from an accepted Triage to Fix on a topology view", () => {
    const run = simulate({});
    const definition = createGraph().describe(BANYANDB);
    const view: RunView = {
      runId: "run",
      task: { request: `Fix apache/skywalking#${ISSUE}.`, repo: "../r" },
      current: { stageId: "triage", attempt: 1 },
      receipts: run.receipts.filter((r) => r.stageId === "triage"),
      evidence: run.evidence.filter((e) => (e.payload as { producer?: { stageId?: string } }).producer?.stageId === "triage"),
      outstanding: [],
      budgets: { agentInvocations: 8, jobs: 8, decisions: 8, corrections: 8 },
      validatorBindings: definition.defaultValidators,
      generation: 1,
      stateRevision: 4,
      activeVersion: "issue-fix@0.20.0",
      config: BANYANDB,
      topology: { start: "triage", terminal: ["triage", "review"], edges: definition.edges!, implicit: false, path: [{ stageId: "triage", attempt: 1 }] },
    };
    const decision = advanceFix(view);
    expect(decision.action).toMatchObject({ type: "dispatch", job: { stageId: "fix", executor: { id: "graphloom.github/list-issue-comments" } } });
  });

  it("reads the pull requests from the task repository, the timeline and the issue from the tracker; a project that is no slug falls back to the tracker", () => {
    const q = triageQueries(PROFILE, ISSUE);
    expect(q.issue).toMatchObject({ owner: "apache", repo: "skywalking" });
    expect(q.timeline).toMatchObject({ owner: "apache", repo: "skywalking" });
    expect(q.pulls).toMatchObject({ owner: "apache", repo: "skywalking-banyandb" });
    expect(triageQueries({ ...PROFILE, project: "not a slug" }, ISSUE).pulls).toMatchObject({ owner: "apache", repo: "skywalking" });
  });

  it("does not count a pull request on fix/<issue> from another owner's fork", () => {
    expect(simulate({ pulls: [pull(83, `fix/${ISSUE}`, "open", false, "someone")] }).receipts.map((r) => r.stageId)).toContain("fix");
    expect(skipped({ pulls: [pull(84, `fix/${ISSUE}`)] }).decision.reason).toContain("#84 (open, head branch)");
  });

  it("restarts at Triage on a new candidate identity by reading again, instead of looping on stale reads", () => {
    const stale = simulate({}).evidence.filter((e) => (e.payload as { producer?: { stageId?: string } }).producer?.stageId === "triage").map((e) => ({ ...e, candidateDigest: "old" }));
    const view: RunView = {
      runId: "run",
      task: { request: `Fix apache/skywalking#${ISSUE}.`, repo: "../r" },
      current: { stageId: "triage", attempt: 1 },
      receipts: [],
      evidence: stale,
      outstanding: [],
      budgets: { agentInvocations: 8, jobs: 8, decisions: 8, corrections: 8 },
      validatorBindings: createGraph().describe(BANYANDB).defaultValidators,
      generation: 2,
      stateRevision: 4,
      activeVersion: "issue-fix@0.20.0",
      config: BANYANDB,
      candidateDigest: "new",
    };
    expect(advanceFix(view).action).toMatchObject({ type: "dispatch", job: { stageId: "triage", executor: { id: "graphloom.github/get-issue" } } });
    expect(advanceFix({ ...view, candidateDigest: "old" }).action).toMatchObject({ type: "validate", validate: { stageId: "triage" } });
  });

  it("decides a skip from the accepted receipt's evidence: a later read cannot turn an accepted proceed into a skip", () => {
    const run = simulate({});
    const definition = createGraph().describe(BANYANDB);
    const triageEvidence = run.evidence.filter((e) => (e.payload as { producer?: { stageId?: string } }).producer?.stageId === "triage");
    const receipt = run.receipts.find((r) => r.stageId === "triage")!;
    expect(receipt.evidenceRefs).toHaveLength(4);
    const later: EvidenceRecord = {
      ref: "ev-later",
      kind: "other",
      generation: 2,
      payload: { github: { query: { owner: "apache", repo: "skywalking", number: ISSUE }, items: [crossRef(77, "open")], page: { complete: true } }, producer: { operationId: "op-later", stageId: "triage", purpose: "diagnostic", readOnly: true, kind: "command", executorId: "graphloom.github/list-issue-timeline" } },
    };
    const view: RunView = {
      runId: "run",
      task: { request: `Fix apache/skywalking#${ISSUE}.`, repo: "../r" },
      current: { stageId: "triage", attempt: 1 },
      receipts: [receipt],
      evidence: [...triageEvidence, later],
      outstanding: [],
      budgets: { agentInvocations: 8, jobs: 8, decisions: 8, corrections: 8 },
      validatorBindings: definition.defaultValidators,
      generation: 2,
      stateRevision: 4,
      activeVersion: "issue-fix@0.20.0",
      config: BANYANDB,
      topology: { start: "triage", terminal: ["triage", "review"], edges: definition.edges!, implicit: false, path: [{ stageId: "triage", attempt: 1 }] },
    };
    expect(advanceFix(view).action).toMatchObject({ type: "dispatch", job: { stageId: "fix" } });
  });

  describe("the triage-decision validator", () => {
    const validator = validatorById("triage-decision")!;
    const evidence = (o: { timeline?: unknown[]; closing?: unknown[]; pulls?: unknown[]; state?: string; complete?: boolean } = {}): EvidenceRecord[] => {
      const rec = (id: string, github: Record<string, unknown>): EvidenceRecord => ({
        ref: `t-${id}`,
        kind: "other",
        payload: { github, producer: { operationId: `op-${id}`, stageId: "triage", purpose: "diagnostic", readOnly: true, kind: "command", executorId: `graphloom.github/${id}` } },
      });
      const query = { owner: "apache", repo: "skywalking" };
      return [
        rec("get-issue", { query: { ...query, number: ISSUE }, item: { number: ISSUE, state: o.state ?? "open" } }),
        rec("list-issue-timeline", { query: { ...query, number: ISSUE }, items: o.timeline ?? [], page: { complete: o.complete ?? true } }),
        rec("list-issue-closing-pulls", { query: { ...query, number: ISSUE }, items: o.closing ?? [], page: { complete: true } }),
        rec("list-pulls", { query: { owner: "apache", repo: "skywalking-banyandb", state: "all" }, items: o.pulls ?? [], page: { complete: true } }),
      ];
    };
    const run = (records: EvidenceRecord[], request = `Fix apache/skywalking#${ISSUE}.`) => validator.evaluate({ requirementId: "triaged", statement: "s", evidence: records, config: BANYANDB, request }) as { status: string; reason: string };

    it("passes a proceed and a skip, recomputing each from the evidence and naming it", () => {
      expect(run(evidence())).toMatchObject({ status: "passed", reason: expect.stringContaining("proceed: no pull request closes apache/skywalking#14111") });
      expect(run(evidence({ timeline: [crossRef(77, "open")] }))).toMatchObject({ status: "passed", reason: expect.stringContaining("skip: skipped (nothing delivered): pull request #77") });
      expect(run(evidence({ timeline: [crossRef(77, "open", { closes: [] })] }))).toMatchObject({ status: "passed", reason: expect.stringContaining("proceed: ") });
      // The request's override decides with the evidence: the graph and the validator agree on it.
      expect(run(evidence({ timeline: [crossRef(77, "open")] }), `Fix ${THIS}.\nignorePullRequests: [77]`)).toMatchObject({ status: "passed", reason: expect.stringContaining("proceed: ") });
      expect(run(evidence(), `Fix ${THIS}.\nforce: maybe`)).toMatchObject({ status: "failed" });
    });

    it("is inconclusive while a read is missing, for another issue or repository, or incomplete without a pull request", () => {
      expect(run(evidence().slice(0, 2)).status).toBe("inconclusive");
      expect(run(evidence().slice(0, 3)).status).toBe("inconclusive");
      expect(run([])).toMatchObject({ status: "inconclusive", reason: expect.stringContaining("get-issue has not been read") });
      expect(run(evidence(), "Fix apache/skywalking#1.").status).toBe("inconclusive");
      expect(run(evidence(), "no issue").status).toBe("inconclusive");
      expect(run(evidence({ complete: false })).status).toBe("inconclusive");
      expect(run(evidence({ state: "weird" })).status).toBe("inconclusive");
      const foreign = evidence().map((e) => (e.ref === "t-list-pulls" ? { ...e, payload: { ...(e.payload as object), github: { query: { owner: "x", repo: "y", state: "all" }, items: [], page: { complete: true } } } } : e));
      expect(run(foreign).status).toBe("inconclusive");
      // The issue read must be of this repository's issue too: the same number elsewhere is not it.
      const otherIssue = evidence().map((e) => (e.ref === "t-get-issue" ? { ...e, payload: { ...(e.payload as object), github: { query: { owner: "x", repo: "y", number: ISSUE }, item: { number: ISSUE, state: "open" } } } } : e));
      expect(run(otherIssue)).toMatchObject({ status: "inconclusive", reason: expect.stringContaining("get-issue has not been read") });
      // Pull requests of the tracker repository are not those of the task repository.
      const tracker = evidence().map((e) => (e.ref === "t-list-pulls" ? { ...e, payload: { ...(e.payload as object), github: { query: { owner: "apache", repo: "skywalking", state: "all" }, items: [], page: { complete: true } } } } : e));
      expect(run(tracker).status).toBe("inconclusive");
    });

    it("cannot be passed off a cross-reference that is not a pull request, nor a head branch of another issue", () => {
      expect(run(evidence({ timeline: [crossRef(9, "open", { plain: true })], pulls: [pull(5, "fix/1")] })).reason).toContain("proceed");
    });
  });
});

describe("review aligned with pr-review: aspects, leads and the last discovery round", () => {
  const passes = (jobs: JobSpec[]) => jobs.filter((j) => j.stageId === "review" && j.purpose === "review");
  const verifierIds = (jobs: JobSpec[]) => jobs.filter((j) => j.stageId === "review" && j.purpose === "diagnostic" && j.kind === "agent").map((j) => [...assignment(j).matchAll(/^- (F\d+) /gm)].map((m) => m[1]));
  const commandIds = (jobs: JobSpec[]) => jobs.flatMap((j) => (j.kind === "command" ? ((j.input as { commands?: Array<{ id: string }> }).commands ?? []).map((c) => c.id) : []));

  it("reviews the aspects in turn, each with its sweep and verifier, numbering findings across them in one ledger", () => {
    const MAINT = { path: "pkg/timestamp/scheduler.go", start_line: 30, end_line: 40, category: "maintainability", severity: "high", content: "Close duplicates the shutdown sequence of Stop." };
    const SEC = { path: "pkg/timestamp/scheduler.go", start_line: 60, end_line: 61, category: "security", severity: "critical", content: "The action name reaches the shell unquoted." };
    const { decision, jobs, evidence } = simulate({
      codeReviews: [reviewed([HANG]), priorPass({ F1: "still_present" })],
      aspectReviews: { maintainability: [reviewed([MAINT]), priorPass({ F2: "still_present" })], security: [reviewed([SEC]), priorPass({ F3: "still_present" })] },
    });
    expect(decision.action).toMatchObject({ type: "supervise" });
    expect(passes(jobs).map((j) => assignedAspect(assignment(j)))).toEqual(["correctness", "correctness", "maintainability", "maintainability", "security", "security"]);
    // One verification after each aspect's first pass, of what that pass raised; F1, F2, F3 in the order the aspects ran.
    expect(verifierIds(jobs)).toEqual([["F1"], ["F2"], ["F3"]]);
    const ledger = findingLedger(evidence);
    expect(ledger.findings.map((f) => `${f.id}:${f.aspect}:${f.state}`)).toEqual(["F1:correctness:confirmed", "F2:maintainability:confirmed", "F3:security:confirmed"]);
    expect(ledger.issues.issues.map((i) => i.id)).toEqual(["I1", "I2", "I3"]);
    // The maintainability pass owes only its own findings a status, and is shown the other aspects' open ones not to raise again.
    const maintainability = assignment(passes(jobs)[2]);
    expect(maintainability).toContain("Aspect: maintainability.");
    expect(maintainability).toMatch(/Open issues of the other aspects[^\n]*\n- I1 \(open\)/);
    expect(assignment(passes(jobs)[3])).toMatch(/Issues from earlier review passes of the maintainability aspect[^\n]*\n- I2 \(open\)/);
    // The rule groups come from the rule files the graph wrote: the profile's own rules are correctness rules, without "Do not report style".
    expect(assignment(passes(jobs)[0])).toContain(".graphloom/review/rules/correctness.json");
    expect(assignment(passes(jobs)[0])).toContain("Also, for Go files: Beyond the diff's own correctness");
    expect(assignment(passes(jobs)[2])).not.toContain("Beyond the diff's own correctness");
    for (const j of passes(jobs)) expect(assignment(j)).not.toContain("Do not report style");
    const reason = (decision.action as { supervise: { reason: string } }).supervise.reason;
    expect(reason).toContain("passes on this change: 6 (correctness 2, maintainability 2, security 2; sweep saturated)");
  });

  it("verifies and fixes the medium findings of a round that passes, which is then the last discovery round", () => {
    const MEDIUM = { ...HANG, severity: "medium", content: "Close logs the timeout at debug level, where operators do not see it." };
    const { decision, jobs, issuesFile } = simulate({ graphReenters: {}, codeReviews: [reviewed([MEDIUM]), priorPass({ F1: "resolved" })] });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    // Round 1 raised only a medium comment and passed: the comment became F1, was verified, and sent Fix back.
    expect(verifierIds(jobs)).toEqual([["F1"]]);
    expect(jobs.filter((j) => j.purpose === "work")).toHaveLength(2);
    expect(assignment(jobs.filter((j) => j.purpose === "work")[1])).toContain("found 1 critical, high or medium defect(s)");
    // Round 2 only verifies: one pass of every aspect, and no groundwork.
    const round2 = passes(jobs).slice(3);
    expect(round2.map((j) => assignedAspect(assignment(j)))).toEqual(["all"]);
    expect(assignment(round2[0])).toMatch(/This is review round 2, a verification round/);
    expect(commandIds(jobs).filter((id) => id === "change-files")).toHaveLength(1);
    const file = JSON.parse(issuesFile!) as { issues: Array<{ id: string; status: string; severity: string }> };
    expect(file.issues.map((i) => `${i.id}:${i.status}:${i.severity}`)).toEqual(["I1:done:P2"]);
  });

  it("drops the medium comments of a round that fails, as before", () => {
    const MEDIUM = { ...HANG, start_line: 20, end_line: 21, severity: "medium", content: "A medium nit." };
    const { decision, jobs } = simulate({ codeReviews: [reviewed([HANG, MEDIUM]), priorPass({ F1: "still_present" })] });
    expect(decision.action).toMatchObject({ type: "supervise" });
    expect(verifierIds(jobs)).toEqual([["F1"]]);
  });

  it("computes no leads and lists no change after the discovery rounds", () => {
    const defect = (line: number) => ({ ...HANG, start_line: line, end_line: line, content: `defect at ${line}` });
    const { decision, jobs } = simulate({
      reenter: 4,
      codeReviews: [
        reviewed([defect(1)]),
        priorPass({ F1: "still_present" }),
        priorPass({ F1: "resolved" }, [defect(2)]),
        priorPass({ F2: "still_present" }),
        priorPass({ F2: "resolved" }, [defect(3)]),
        priorPass({ F3: "still_present" }),
        priorPass({ F3: "still_present" }),
        priorPass({ F3: "resolved" }),
      ],
    });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    // Rounds 1 to 3 list the change and write the rule files; rounds 4 and 5 only verify, with one pass of every aspect.
    expect(commandIds(jobs).filter((id) => id === "change-files")).toHaveLength(3);
    const verifying = passes(jobs).filter((j) => /a verification round/.test(assignment(j)));
    expect(verifying.map((j) => assignedAspect(assignment(j)))).toEqual(["all", "all"]);
    for (const j of verifying) {
      expect(assignment(j)).not.toContain("Leads (");
      expect(assignment(j)).not.toContain(".graphloom/review/rules/");
    }
  });

  it("keeps a behavioral correctness finding test-first", () => {
    const run = (n: number, output: unknown, purpose = "review"): EvidenceRecord => ({
      ref: `ev-${n}`,
      kind: "other",
      generation: 1,
      candidateDigest: "d1",
      payload: { codingAgent: { status: "completed", output }, producer: { operationId: `op-${n}`, stageId: "review", purpose, readOnly: true, kind: "agent", executorId: "graphloom.coding-agent/run" } },
    });
    const quotes = [{ path: "pkg/timestamp/scheduler.go", line: 7, text: "s.wait(ctx)" }];
    const evidence = [
      run(1, { aspect: "correctness", leads: [], contract: "dedupe-1", comments: [HANG], prior: [], summary: SUMMARY }),
      run(2, { verdicts: [{ finding: "F1", verdict: "confirmed", reason: "hangs", quotes, behavioral: true, designLevel: false, designBasis: "", ruling: "" }] }, "diagnostic"),
    ];
    const ledger = findingLedger(evidence);
    expect(ledger.findings[0]).toMatchObject({ id: "F1", aspect: "correctness", behavioral: true, state: "confirmed" });
    expect(needsReproduction(ledger.findings[0]!)).toBe(true);
  });

  describe("on a fixture repository with a duplicated function", () => {
    const hasGo = spawnSync("go", ["version"], { encoding: "utf8" }).status === 0;
    const JOIN_BODY = '\tout := ""\n\tfor _, w := range words {\n\t\tif w == "" {\n\t\t\tcontinue\n\t\t}\n\t\tif out != "" {\n\t\t\tout += " "\n\t\t}\n\t\tout += w\n\t}\n\treturn out\n}\n';
    const UTIL = `package util\n\n// JoinWords joins the non-empty words with single spaces.\nfunc JoinWords(words []string) string {\n${JOIN_BODY}`;
    const SCHED_BASE = 'package timestamp\n\n// Status reports a scheduled action.\nfunc Status(running bool) string {\n\tif running {\n\t\treturn "running"\n\t}\n\treturn "ok"\n}\n';
    const SCHED_DUP = 'package timestamp\n\n// Status reports a scheduled action with its labels.\nfunc Status(running bool, labels []string) string {\n\tif running {\n\t\treturn JoinWords(append([]string{"running"}, labels...))\n\t}\n\treturn "ok"\n}\n';
    const DUP = `package timestamp\n\n// JoinWords joins the non-empty words with single spaces.\nfunc JoinWords(words []string) string {\n${JOIN_BODY}`;
    const SCHED_REUSED = 'package timestamp\n\nimport "example.com/fixture/pkg/util"\n\n// Status reports a scheduled action with its labels.\nfunc Status(running bool, labels []string) string {\n\tif running {\n\t\treturn util.JoinWords(append([]string{"running"}, labels...))\n\t}\n\treturn "ok"\n}\n';

    const fixture = (): string => {
      const dir = spawnSync("mktemp", ["-d"], { encoding: "utf8" }).stdout.trim();
      const git = (...args: string[]) => {
        const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" });
        if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
      };
      git("init", "-q");
      for (const [p, text] of Object.entries({ "go.mod": "module example.com/fixture\n\ngo 1.22\n", "pkg/util/words.go": UTIL, "pkg/timestamp/scheduler.go": SCHED_BASE })) {
        spawnSync("mkdir", ["-p", path.dirname(path.join(dir, p))]);
        writeFileSyncNode(path.join(dir, p), text);
      }
      git("add", "-A");
      git("commit", "-q", "-m", "base");
      return dir;
    };

    /** The maintainability reviewer: raises the reuse lead it is given (and no other), then finds its finding resolved. */
    const maintainer = (assignmentText: string) => {
      const leads = [...assignmentText.matchAll(/^(L\d+) \[([a-z-]+)\] (\S+)/gm)].map((m) => ({ id: m[1]!, kind: m[2]!, where: m[3]! }));
      const reuse = leads.find((l) => l.kind === "reuse");
      const comments = reuse !== undefined ? [{ path: "pkg/timestamp/words.go", start_line: 4, end_line: 16, category: "maintainability", severity: "low", content: "JoinWords repeats util.JoinWords; call that one instead." }] : [];
      const statuses = leads.map((l) => (l === reuse ? { lead: l.id, status: "raised", comment: 0, reason: "the same function exists in pkg/util" } : { lead: l.id, status: "not-an-issue", comment: -1, reason: `not worth acting on here (${l.where})` }));
      const prior = /Issues from earlier review passes of the maintainability aspect[^\n]*\n- I1 \(/.test(assignmentText) ? [{ finding: "I1", status: "resolved", reason: "words.go is gone; Status calls util.JoinWords (pkg/timestamp/scheduler.go:8)." }] : [];
      return { output: { contract: "dedupe-1", comments, prior, leads: statuses, summary: SUMMARY } };
    };

    it.skipIf(!hasGo)("raises a reuse lead, confirms it as a critical finding that blocks, and delivers once Fix reuses the existing function", () => {
      const repo = fixture();
      try {
        const { decision, jobs, evidence, issuesFile } = simulate({
          graphReenters: {},
          repo,
          worktree: [{ "pkg/timestamp/scheduler.go": SCHED_DUP, "pkg/timestamp/words.go": DUP }, { "pkg/timestamp/scheduler.go": SCHED_REUSED, "pkg/timestamp/words.go": null }],
          aspectReviews: { maintainability: [maintainer] },
          // The verifier calls the reuse finding behavioral: a lead finding is fixed directly all the same.
          verifications: [verdicts({ finding: "F1", verdict: "confirmed", reason: "util.JoinWords does the same.", quotes: [{ path: "pkg/util/words.go", line: 4, text: "func JoinWords(words []string) string {" }], ...{ behavioral: true } })],
        });
        expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
        // Round 1: the change listed and measured for real; the maintainability reviewer's first pass is given the reuse lead.
        const maintainability = passes(jobs).filter((j) => assignedAspect(assignment(j)) === "maintainability");
        expect(assignment(maintainability[0])).toMatch(/^L\d+ \[reuse\] pkg\/timestamp\/words\.go:4-16 \(timestamp\.JoinWords\): new func timestamp\.JoinWords/m);
        expect(assignment(maintainability[0])).toContain("the search found pkg/util/words.go:4 (name");
        expect(commandIds(jobs)).toEqual(expect.arrayContaining(["change-files", "static-go-1"]));
        // The finding it raised is critical whatever the reviewer proposed, not behavioral, verified, and sent back to Fix.
        const ledger = findingLedger(evidence);
        const f1 = ledger.findings.find((f) => f.id === "F1")!;
        expect(f1).toMatchObject({ aspect: "maintainability", state: "fixed", lead: { kind: "reuse" } });
        expect(f1.comment.severity).toBe("critical");
        expect(f1.behavioral).toBeUndefined();
        expect(needsReproduction({ ...f1, state: "confirmed", confirmedOn: f1.raisedOn })).toBe(false);
        const work = jobs.filter((j) => j.purpose === "work");
        expect(work).toHaveLength(2);
        expect(assignment(work[1])).toContain("I1 [open] pkg/timestamp/words.go:4-16 (critical, maintainability)");
        expect(assignment(work[1])).toMatch(/Raised from lead L\d+ \[reuse\]/);
        // No failing test is asked for: the lead finding is fixed directly.
        expect(assignment(work[1])).not.toContain("Test-first");
        // Round 2 computes the leads again on the corrected change: none is a reuse lead now, and the finding is resolved.
        expect(commandIds(jobs).filter((id) => id === "change-files")).toHaveLength(2);
        expect(assignment(maintainability.at(-1))).not.toMatch(/^L\d+ \[reuse\]/m);
        expect(assignment(maintainability.at(-1))).toMatch(/^L1 \[missing-test\] pkg\/timestamp\/scheduler\.go/m);
        const file = JSON.parse(issuesFile!) as { issues: Array<{ id: string; status: string; severity: string }> };
        expect(file.issues.map((i) => `${i.id}:${i.status}:${i.severity}`)).toEqual(["I1:done:P0"]);
        expect(deliverArgs(jobs).body).toContain("1 fixed during review");
      } finally {
        spawnSync("rm", ["-rf", repo]);
      }
    });

    it.skipIf(!hasGo)("hands the run to the supervisor when the lead finding is still open at the reentry cap", () => {
      const repo = fixture();
      try {
        const { decision, jobs } = simulate({
          graphReenters: { maxReentries: 0 },
          repo,
          worktree: [{ "pkg/timestamp/scheduler.go": SCHED_DUP, "pkg/timestamp/words.go": DUP }],
          aspectReviews: { maintainability: [maintainer] },
        });
        expect(decision.action).toMatchObject({ type: "supervise" });
        const reason = (decision.action as { supervise: { reason: string } }).supervise.reason;
        expect(reason).toContain("I1 pkg/timestamp/words.go:4-16 (critical, maintainability)");
        expect(jobs.filter((j) => j.purpose === "work")).toHaveLength(1);
      } finally {
        spawnSync("rm", ["-rf", repo]);
      }
    });
  });
});

describe("review aspects: acceptance, reentry and the lead bound", () => {
  const SUMMARY3 = { total_files: 3, reviewed_files: 3, skipped: [] };
  let n = 0;
  const pass = (aspect: string, output: Record<string, unknown> = {}): EvidenceRecord => ({
    ref: `ra-${++n}`,
    kind: "other",
    generation: 1,
    candidateDigest: "d1",
    payload: {
      codingAgent: { status: "completed", output: { contract: "dedupe-1", aspect, leads: [], comments: [], prior: [], summary: SUMMARY3, ...output } },
      producer: { operationId: `op-ra-${n}`, stageId: "review", purpose: "review", readOnly: true, kind: "agent", executorId: "graphloom.coding-agent/run" },
    },
  });
  const evaluate = (evidence: EvidenceRecord[]) => validatorById("open-code-review")!.evaluate({ requirementId: "code-review", statement: "s", evidence, candidateDigest: "d1", config: BANYANDB });

  it("does not accept a discovery round that reviewed only some aspects", () => {
    const one = evaluate([pass("correctness")]);
    expect(one).toMatchObject({ status: "failed" });
    expect(one.reason).toContain("no maintainability, security review pass");
    expect(evaluate([pass("correctness"), pass("maintainability"), pass("security")])).toMatchObject({ status: "passed" });
  });

  it("reads a pass by the graph's order, so a reentered Review's pass of every aspect is one once each aspect is done", () => {
    const ledger = findingLedger([pass("correctness"), pass("maintainability", { summary: { total_files: 3, reviewed_files: 2, skipped: [] } })]);
    // An unusable maintainability pass: the next pass, a retry or the supervisor's reentry, is maintainability's.
    expect(ledger.passes.map((p) => p.aspect)).toEqual(["correctness", "maintainability"]);
    expect(nextAspect(ledger, ledger.passes, "discovery")).toBe("maintainability");
    const done = findingLedger([pass("correctness"), pass("maintainability"), pass("security"), pass("security")]);
    expect(done.passes.map((p) => p.aspect)).toEqual(["correctness", "maintainability", "security", "all"]);
    expect(nextAspect(done, done.passes, "verify-only")).toBe("all");
  });

  it("gives the maintainability reviewer only the leads that fit the assignment whole, and reads its statuses against them", () => {
    const lead = (i: number) => ({ id: `L${i}`, kind: "missing-test" as const, path: `pkg/a${i}.go`, line: 1, endLine: 2, subject: `a.F${i}`, facts: ["x".repeat(3_000)], given: true });
    const leads = Array.from({ length: 10 }, (_, i) => lead(i + 1));
    const given = givenLeads(leads);
    expect(given.map((l) => l.id)).toEqual(["L1", "L2", "L3", "L4", "L5"]);
    const text = codeReviewInstruction(parseProfile(BANYANDB), { ocr: "ocr", base: "b", background: "", round: 1, aspect: "maintainability", leads: { given, total: leads.length } });
    expect(text).toContain("Leads (5 of 10: at most 60, and only as many as the assignment holds, are given; the rest are recorded as not given)");
    expect(text).toMatch(/^L5 \[missing-test\] pkg\/a5\.go:1-2/m);
    expect(text).not.toMatch(/^L6 /m);
  });
});

describe("review groundwork: reading the change", () => {
  it("reads a changed file whole across a chunk boundary inside a multibyte character", () => {
    // A new Go file whose `é` straddles the first 45,000-byte chunk.
    const head = "package timestamp\n\n// ";
    const pad = "x".repeat(45_000 - Buffer.byteLength(head, "utf8") - 1);
    const text = `${head}${pad}é\nfunc Label() string {\n\treturn "é"\n}\n`;
    const size = Buffer.byteLength(text, "utf8");
    const listing = changeReport([{ path: "pkg/timestamp/label.go", status: "?" }], () => text);
    let n = 0;
    const command = (id: string, argv: string[], report: string): EvidenceRecord => ({ ref: `rc-${++n}`, kind: "command", candidateDigest: "d1", payload: { command: { id, argv, exitCode: 0, stdoutTail: "", stderrTail: "", report: { text: report, truncated: false } } } });
    const evidence: EvidenceRecord[] = [command("change-files", ["sh"], listing)];
    const first = leadsState(evidence);
    expect(first.state).toBe("run");
    const reads = (first as { commands: Array<{ id: string; argv: string[] }> }).commands;
    expect(reads.map((c) => c.id)).toEqual(["change-text-1-1", "change-text-1-2"]);
    for (const c of reads) evidence.push(command(c.id, c.argv, groundworkAnswer(c, () => text, () => listing)!.report!));
    expect(size).toBeGreaterThan(45_000);
    // Read whole: the groundwork goes on to search for the new symbol, with no note that the file was not read.
    const next = leadsState(evidence);
    expect(next.state).toBe("run");
    expect((next as { commands: Array<{ id: string }> }).commands.map((c) => c.id)).toContain("search-S1");
  });

  it("keeps the aspects' rules when the change cannot be listed whole, as entries the reviewer applies by glob", () => {
    const { decision, jobs } = simulate({ changeListing: "# base not-a-sha\n" });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const correctness = jobs.filter((j) => j.stageId === "review" && j.purpose === "review").find((j) => assignedAspect(assignment(j)) === "correctness")!;
    expect(assignment(correctness)).toContain(".graphloom/review/rules/correctness.json");
    expect(assignment(correctness)).toContain("- `**/*.go`: Aspect: correctness. Go code: review only this");
    expect(assignment(correctness)).toContain("Files: those of your list its glob matches that no entry above takes.");
    expect(assignment(correctness)).toContain("Also, for Go files: Beyond the diff's own correctness");
  });
});

describe("reusing a passed final check and keeping its resources (0.25.0)", () => {
  const E2E = { id: "e2e", argv: ["make", "e2e"], timeoutMs: 2_700_000, requirement: "final-checks", tier: "final", label: "make e2e", section: "End-to-end", inputs: ["**/*.go", "test/e2e/**", "!**/*_unit_test.go"] };
  const TEARDOWN = [{ id: "e2e-cluster", argv: ["sh", "-c", "kind delete cluster --name \"gl-$GRAPHLOOM_RUN_ID\""], timeoutMs: 300_000 }];
  const profileWith = (commands: object[], teardown?: object[]): unknown => {
    const profile = structuredClone(BANYANDB) as { commands: object[]; environment: Record<string, unknown> };
    profile.commands.push(...commands);
    if (teardown !== undefined) profile.environment.teardown = teardown;
    return profile;
  };
  const REUSABLE = profileWith([E2E]);
  const finalJobs = (jobs: JobSpec[]) => jobs.filter((j) => j.stageId === "review" && j.purpose === "check");
  const inputJobs = (jobs: JobSpec[]) => jobs.filter((j) => j.stageId === "review" && j.purpose === "diagnostic" && j.kind === "command" && j.instruction.startsWith("Digest the final checks"));
  const commandIds = (job: JobSpec | undefined) => (job!.input as { commands: Array<{ id: string }> }).commands.map((c) => c.id);
  const E2E_FAILED: CommandResult = { exitCode: 2, stderr: "e2e: the agents scenario timed out\n" };

  it("reuses the earlier round's pass while the inputs are unchanged, says so, and runs no e2e", () => {
    const { decision, decisions, jobs, receipts } = simulate({ profile: REUSABLE, reenterAfterFinal: 1, inputDigests: () => "only tests changed" });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    // One e2e, on the first round; each round digested its inputs first, as a read-only diagnostic in the worktree.
    expect(finalJobs(jobs)).toHaveLength(1);
    expect(inputJobs(jobs)).toHaveLength(2);
    expect(inputJobs(jobs)[0]).toMatchObject({ readOnly: true, kind: "command" });
    expect(inputJobs(jobs)[0]!.checkout).toBeUndefined();
    expect(commandIds(inputJobs(jobs)[0])).toEqual(["final-inputs-e2e"]);
    expect(jobs.indexOf(inputJobs(jobs)[0]!)).toBeLessThan(jobs.indexOf(finalJobs(jobs)[0]!));
    // The second round validates Review on the reused pass, naming it.
    const reuse = decisions.filter((d) => d.action.type === "validate" && d.reason.includes("reusing the final checks"));
    expect(reuse).toHaveLength(1);
    expect(reuse[0]!.reason).toMatch(/e2e: reused the pass of ev-\d+ on candidate d1 \(inputs [0-9a-f]{12} unchanged\)/);
    expect(receipts.filter((r) => r.stageId === "review").map((r) => r.requirementId)).toEqual(["code-review", "final-checks"]);
    const { body } = deliverArgs(jobs);
    expect(body).toContain("## End-to-end\nReported by `make e2e`; the run gated only on its exit status.\nReused from an earlier review round: its declared inputs are unchanged (ev-");
    expect(body).toContain("`make e2e` (reused from an earlier review round: its inputs are unchanged)");
  });

  it("runs the e2e again when the inputs changed", () => {
    const { decision, jobs } = simulate({ profile: REUSABLE, reenterAfterFinal: 1 });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(finalJobs(jobs)).toHaveLength(2);
    expect(deliverArgs(jobs).body).not.toContain("Reused from an earlier review round");
  });

  it("never reuses a failure: the next round with the same inputs runs the e2e", () => {
    const { decision, jobs, reenterDecisions } = simulate({ profile: REUSABLE, graphReenters: {}, finals: [{ e2e: E2E_FAILED }, {}], inputDigests: () => "unchanged" });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(reenterDecisions).toBe(1);
    expect(finalJobs(jobs)).toHaveLength(2);
  });

  it("runs the final job when the input digest job fails, rather than stopping", () => {
    const { decision, jobs } = simulate({ profile: REUSABLE, reenterAfterFinal: 1, inputDigests: () => "same", inputsFail: ["d2"] });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(finalJobs(jobs)).toHaveLength(2);
  });

  it("is all or nothing: a final command without inputs is never reused, so no input digest is taken; every final job holds every command", () => {
    const smoke = { id: "smoke", argv: ["make", "smoke"], requirement: "final-checks", tier: "final" };
    const mixed = simulate({ profile: profileWith([E2E, smoke]), reenterAfterFinal: 1, inputDigests: () => "same" });
    expect(mixed.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(inputJobs(mixed.jobs)).toEqual([]);
    expect(finalJobs(mixed.jobs).map(commandIds)).toEqual([["e2e", "smoke"], ["e2e", "smoke"]]);
    // Both declare inputs: the e2e's are unchanged but the smoke's are not, so the next final job runs both again.
    const both = simulate({ profile: profileWith([E2E, { ...smoke, inputs: ["smoke/**"] }]), reenterAfterFinal: 1, inputDigests: (candidate, id) => (id === "e2e" ? "same" : candidate) });
    expect(both.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(finalJobs(both.jobs).map(commandIds)).toEqual([["e2e", "smoke"], ["e2e", "smoke"]]);
  });

  describe("the validators", () => {
    const run = (ref: string, digest: string, exitCode: number, generation = 1): EvidenceRecord => ({
      ref,
      kind: "command",
      generation,
      candidateDigest: digest,
      payload: { command: { id: "e2e", argv: ["make", "e2e"], exitCode, stdoutTail: "", stderrTail: "" }, checkout: { from: "candidate", base: "b", commit: `c-${ref}`, paths: CHANGED, prepared: true, mutations: [], phase: "run" }, producer: { operationId: `op-${ref}`, stageId: "review", purpose: "check", readOnly: true, kind: "command" } },
    });
    const inputs = (ref: string, digest: string, named: string): EvidenceRecord => ({
      ref,
      kind: "command",
      candidateDigest: digest,
      payload: { command: { id: "final-inputs-e2e", argv: ["node"], exitCode: 0, stdoutTail: `digest=${createHash("sha256").update(named).digest("hex")}\nfiles=2\n`, stderrTail: "" }, producer: { operationId: `op-${ref}`, stageId: "review", purpose: "diagnostic", readOnly: true, kind: "command" } },
    });
    const evaluate = (all: EvidenceRecord[], digest: string) =>
      validatorById("final-checks")!.evaluate({
        requirementId: "final-checks",
        statement: "s",
        evidence: all.filter((e) => e.candidateDigest === digest),
        history: all.filter((e) => e.candidateDigest !== digest),
        candidateDigest: digest,
        config: REUSABLE,
      }) as { status: string; reason: string };

    it("accept a reused pass only with this candidate's input digest, which is current evidence", () => {
      expect(evaluate([inputs("i1", "d1", "X"), run("f1", "d1", 0), inputs("i2", "d2", "X")], "d2")).toMatchObject({ status: "passed", reason: expect.stringContaining("e2e: reused the pass of f1 on candidate d1") });
      // Never from history alone: without this candidate's digest there is nothing to reuse.
      expect(evaluate([inputs("i1", "d1", "X"), run("f1", "d1", 0)], "d2")).toMatchObject({ status: "inconclusive" });
      expect(evaluate([inputs("i1", "d1", "X"), run("f1", "d1", 0), inputs("i2", "d2", "Y")], "d2")).toMatchObject({ status: "inconclusive" });
    });

    it("never reuse a failure, even with an older pass on the same inputs behind it", () => {
      expect(evaluate([inputs("i1", "d1", "X"), run("f1", "d1", 2), inputs("i2", "d2", "X")], "d2")).toMatchObject({ status: "inconclusive" });
      const history = [inputs("i1", "d1", "X"), run("f1", "d1", 0), inputs("i2", "d2", "X"), run("f2", "d2", 2), inputs("i3", "d3", "X")];
      expect(evaluate(history, "d3")).toMatchObject({ status: "inconclusive" });
      // Only a candidate's latest run speaks for it: a pass there after a failure counts.
      const rerun = [inputs("i1", "d1", "X"), run("f1", "d1", 2), run("f1b", "d1", 0, 2), inputs("i2", "d2", "X")];
      expect(evaluate(rerun, "d2")).toMatchObject({ status: "passed", reason: expect.stringContaining("reused the pass of f1b") });
    });

    it("judge a run on the current candidate, as a recheck's, never a reuse", () => {
      // A recheck runs the newest final job again on the current candidate: its failure stands, whatever an earlier pass says.
      expect(evaluate([inputs("i1", "d1", "X"), run("f1", "d1", 0), inputs("i2", "d2", "X"), run("f2", "d2", 2)], "d2")).toMatchObject({ status: "failed", reason: expect.stringContaining("e2e") });
      const passed = evaluate([inputs("i1", "d1", "X"), run("f1", "d1", 0), inputs("i2", "d2", "X"), run("f2", "d2", 0)], "d2");
      expect(passed).toMatchObject({ status: "passed" });
      expect(passed.reason).not.toContain("reused");
    });
  });

  it("digests the files the globs match, with the command's definition, and nothing else", async () => {
    const repo = await mkdtemp(path.join(os.tmpdir(), "issue-fix-inputs-"));
    try {
      const vcs = (...args: string[]) => spawnSync("git", args, { cwd: repo, encoding: "utf8" });
      vcs("init", "-q");
      await mkdir(path.join(repo, "pkg"), { recursive: true });
      await mkdir(path.join(repo, "test/e2e"), { recursive: true });
      await writeFile(path.join(repo, "pkg/a.go"), "package pkg\n");
      await writeFile(path.join(repo, "pkg/a_unit_test.go"), "package pkg\n");
      await writeFile(path.join(repo, "test/e2e/run.sh"), "echo e2e\n");
      await writeFile(path.join(repo, "README.md"), "docs\n");
      await writeFile(path.join(repo, ".gitignore"), "out/\n");
      vcs("add", "-A");
      vcs("-c", "user.email=t@e", "-c", "user.name=t", "commit", "-qm", "base");
      const profile = parseProfile(REUSABLE);
      const e2e = profile.commands.find((c) => c.id === "e2e")!;
      const digestOf = (c = e2e): string => {
        const cmd = inputsCommand(c);
        expect(cmd.id).toBe("final-inputs-e2e");
        const r = spawnSync(cmd.argv[0]!, cmd.argv.slice(1), { cwd: repo, encoding: "utf8" });
        expect(r.status, r.stderr).toBe(0);
        return /^digest=([0-9a-f]{64})$/m.exec(r.stdout)![1]!;
      };
      const base = digestOf();
      expect(digestOf()).toBe(base);
      // A document, an excluded unit test, an ignored build output and the graph's own files are not inputs.
      await writeFile(path.join(repo, "README.md"), "more docs\n");
      await writeFile(path.join(repo, "pkg/a_unit_test.go"), "package pkg\n// more\n");
      await mkdir(path.join(repo, "out"), { recursive: true });
      await writeFile(path.join(repo, "out/bin.go"), "package out\n");
      await mkdir(path.join(repo, ".graphloom"), { recursive: true });
      await writeFile(path.join(repo, ".graphloom/x.go"), "package x\n");
      expect(digestOf()).toBe(base);
      // A change to an input, a new untracked input, a deleted input or an executable bit is.
      await writeFile(path.join(repo, "pkg/a.go"), "package pkg\n// changed\n");
      expect(digestOf()).not.toBe(base);
      await writeFile(path.join(repo, "pkg/a.go"), "package pkg\n");
      expect(digestOf()).toBe(base);
      await writeFile(path.join(repo, "pkg/b.go"), "package pkg\n");
      expect(digestOf()).not.toBe(base);
      await rm(path.join(repo, "pkg/b.go"));
      await rm(path.join(repo, "test/e2e/run.sh"));
      expect(digestOf()).not.toBe(base);
      await writeFile(path.join(repo, "test/e2e/run.sh"), "echo e2e\n");
      expect(digestOf()).toBe(base);
      spawnSync("chmod", ["755", path.join(repo, "test/e2e/run.sh")]);
      expect(digestOf()).not.toBe(base);
      spawnSync("chmod", ["644", path.join(repo, "test/e2e/run.sh")]);
      expect(digestOf()).toBe(base);
      // The command's own definition is part of it.
      expect(digestOf({ ...e2e, argv: ["make", "e2e", "V=1"] })).not.toBe(base);
      // A submodule counts by its checked-out commit (a nested repository added as a gitlink).
      const sub = path.join(repo, "pkg/vendored");
      await mkdir(sub, { recursive: true });
      const inSub = (...args: string[]) => spawnSync("git", args, { cwd: sub, encoding: "utf8" });
      inSub("init", "-q");
      await writeFile(path.join(sub, "x.go"), "package vendored\n");
      inSub("add", "-A");
      inSub("-c", "user.email=t@e", "-c", "user.name=t", "commit", "-qm", "one");
      vcs("add", "pkg/vendored");
      const withSub = { ...e2e, inputs: [...e2e.inputs!, "pkg/vendored"] };
      const pinned = digestOf(withSub);
      await writeFile(path.join(sub, "x.go"), "package vendored\n// two\n");
      inSub("-c", "user.email=t@e", "-c", "user.name=t", "commit", "-qam", "two");
      expect(digestOf(withSub)).not.toBe(pinned);
      expect(definitionDigest(e2e)).toBe(definitionDigest(structuredClone(e2e)));
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it("gives every final command the run's id, and one that keeps its resources GRAPHLOOM_KEEP_RESOURCES=1", () => {
    const profile = profileWith([{ ...E2E, keepResources: true }, { id: "smoke", argv: ["make", "smoke"], requirement: "final-checks", tier: "final", inputs: ["smoke/**"] }], TEARDOWN);
    const { decision, jobs } = simulate({ profile, runId: "run-42" });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const input = finalJobs(jobs)[0]!.input as { commands: Array<{ id: string; argv: string[] }>; env: Record<string, string> };
    expect(input.env).toEqual({ GRAPHLOOM_RUN_ID: "run-42" });
    expect(input.commands).toEqual([
      { id: "e2e", argv: ["env", "GRAPHLOOM_KEEP_RESOURCES=1", "make", "e2e"], timeoutMs: 2_700_000 },
      { id: "smoke", argv: ["make", "smoke"] },
    ]);
    // The teardown is the SDK's run-end teardown: the graph declares it and never runs it.
    expect(createGraph().describe(profile).environment!.teardown).toEqual(TEARDOWN);
    expect(jobs.some((j) => JSON.stringify(j.input ?? {}).includes("kind delete cluster"))).toBe(false);
  });

  it("refuses kept resources without a teardown, and inputs or keepResources outside the final tier", () => {
    const at = (BANYANDB as { commands: unknown[] }).commands.length;
    expect(() => parseProfile(profileWith([{ ...E2E, keepResources: true }]))).toThrow(`commands[${at}].keepResources needs environment.teardown: the commands GraphLoom runs when the run ends, to remove what e2e kept`);
    expect(() => parseProfile(profileWith([{ id: "x", argv: ["true"], requirement: "builds", inputs: ["**"] }]))).toThrow("only a final tier command declares the inputs its pass is reused on");
    expect(() => parseProfile(profileWith([{ id: "x", argv: ["true"], requirement: "builds", keepResources: true }], TEARDOWN))).toThrow("only a final tier command keeps its resources across rounds");
    expect(() => parseProfile(profileWith([{ ...E2E, inputs: ["!**/*.md"] }]))).toThrow(/at least one not starting with "!"/);
    expect(() => parseProfile(profileWith([{ ...E2E, inputs: ["../x"] }]))).toThrow(/repository-relative/);
    const five = ["a", "b", "c", "d", "e"].map((id) => ({ id, argv: ["true"] }));
    expect(() => parseProfile(profileWith([E2E], five))).toThrow("environment.teardown declares 5 commands; at most 4");
    expect(() => parseProfile(profileWith([E2E], [{ id: "go", argv: ["true"] }]))).toThrow(/the id "go" is repeated/);
    expect(parseProfile(profileWith([{ ...E2E, keepResources: true }], TEARDOWN)).commands.at(-1)).toMatchObject({ keepResources: true });
  });
});

describe("the implementer's assignment after many review rounds", () => {
  // Synthetic: long findings, a long decision record, and reviewers that keep every finding open with a note that grows each
  // round. Before 0.29.0 the implementer's fourth visit was over the executor's 64,000 characters and the run stopped
  // "incompatible task"; now every visit fits, the bulk in files the assignment names.
  const prose = (n: number, seed: number) => `Step ${seed}: the handler drops the error on this path and the caller retries without a bound. `.repeat(Math.ceil(n / 90)).slice(0, n);
  const comment = (id: number) => ({ ...HANG, start_line: 100 + id * 3, end_line: 101 + id * 3, content: prose(1_200, id) });
  const ROUNDS = 6;
  const PER_ROUND = 8;
  const planWith = (n: number): DecisionRecord => ({
    ...PLAN,
    decisions: Array.from({ length: n }, (_, i) => ({ point: `Point ${i}: ${prose(300, i)}`, tier: "implementation", options: [prose(200, i), prose(200, i + 1)], chosen: prose(200, i), basis: prose(500, i) })),
  });
  const BIG_PLAN = planWith(18);
  const records = Array.from({ length: ROUNDS + 1 }, () => BIG_PLAN);
  /** Round 1 raises PER_ROUND findings; each later round keeps every earlier one still present and, in a discovery round, raises PER_ROUND more. */
  const reviews = Array.from({ length: ROUNDS }, (_, round) => {
    const raised = Array.from({ length: PER_ROUND }, (_, k) => comment(round * PER_ROUND + k + 1));
    if (round === 0) return reviewed(raised);
    // The reviewer's note on each finding it keeps open grows round by round, as a reviewer explains more each time.
    const prior = Array.from({ length: Math.min(round, 3) * PER_ROUND }, (_, i) => ({ finding: `F${i + 1}`, status: "still_present", reason: prose(300 * round, i) }));
    return { output: { comments: round < 3 ? raised : [], prior, summary: SUMMARY } };
  });

  it("stays within the budget in every round, inlines what the pass acts on and names the files with the rest", () => {
    const { jobs } = simulate({ reenter: ROUNDS, plans: records, implement: records, codeReviews: reviews, steps: 600 });
    const work = jobs.filter((j) => j.kind === "agent" && j.purpose === "work" && j.stageId === "fix");
    expect(work.length).toBeGreaterThanOrEqual(5);
    for (const job of jobs.filter((j) => j.kind === "agent")) expect(assignment(job).length).toBeLessThanOrEqual(ASSIGNMENT_BUDGET_CHARS);
    const last = assignment(work.at(-1));
    // Every finding is open, so every one is to act on: each is inlined (clipped) while they fit, and all are in the feedback file.
    const feedbackFile = /(\.graphloom\/review\/fix-feedback-[0-9a-f]{8}\.md): every item below in full/.exec(last)?.[1];
    const recordFile = /(\.graphloom\/review\/decision-record-[0-9a-f]{8}\.json): the decision record to follow, complete \(\d+ decision\(s\)/.exec(last)?.[1];
    expect(feedbackFile).toBeDefined();
    expect(recordFile).toBeDefined();
    expect(last).toContain("I1 [open]");
    expect(last).toMatch(/\(The record is \d+ characters, too long to inline: it is the file /);
    expect(last).toContain(`it is the file ${recordFile}, complete.`);
    // Both files are written, whole, before the job that names them.
    const writes = jobs.slice(0, jobs.indexOf(work.at(-1)!)).flatMap((j) => (j.input as { commands?: Array<{ argv: string[] }> } | undefined)?.commands ?? []);
    const text = (file: string) => writes.find((c) => c.argv[4] === file)?.argv.slice(6).join("");
    expect(JSON.parse(text(recordFile!)!)).toEqual(BIG_PLAN);
    const all = text(feedbackFile!)!;
    for (let id = 1; id <= 3 * PER_ROUND; id += 1) expect(all).toContain(`I${id} [open]`);
    expect(all).toContain(prose(1_200, 3 * PER_ROUND));
    // What the unfitted assignment would have been: over what the executor accepts.
    expect(all.length + JSON.stringify(BIG_PLAN, null, 2).length).toBeGreaterThan(MAX_ASSIGNMENT_CHARS);
  });
});

describe("Integrate: the change onto the base's current head before success (0.32.0)", () => {
  const refreshDecisions = (decisions: GraphDecision[]) => decisions.filter((d) => d.action.type === "refresh_base");
  const refreshRecords = (evidence: EvidenceRecord[]) => evidence.filter((e) => (e.payload as { schema?: string }).schema === "run-base-refresh-v1");
  const resolverJobs = (jobs: JobSpec[]) => jobs.filter((j) => j.stageId === "integrate" && j.kind === "agent" && j.resultSchema !== "issue-acceptance-v1");
  const candidateJobs = (jobs: JobSpec[]) => jobs.filter((j) => j.stageId === "fix" && j.purpose === "check" && j.instruction === "Cheap candidate checks");
  const implementJobs = (jobs: JobSpec[]) => jobs.filter((j) => j.stageId === "fix" && j.purpose === "work");
  const SCHEDULER_GO = "pkg/timestamp/scheduler.go";

  it("declares Integrate after Review, its one requirement, and its way back to Fix", () => {
    const d = createGraph().describe(BANYANDB);
    expect(d.stages.find((s) => s.id === "integrate")).toEqual({ id: "integrate", name: "Integrate", requirementIds: ["integrated"] });
    expect(d.edges).toEqual(expect.arrayContaining([{ from: "review", to: "integrate" }, { from: "integrate", to: "fix" }]));
    expect(d.terminal).toEqual(["triage", "integrate"]);
    expect(d.defaultValidators.find((b) => b.requirementId === "integrated")).toEqual({ requirementId: "integrated", validatorId: "integrated-base", version: "1" });
    // Fix's and Review's requirements are unchanged: the checks Integrate needs are theirs, earned again.
    expect(d.stages.find((s) => s.id === "fix")!.requirementIds).not.toContain("integrated");
  });

  it("is a cheap no-op when the base did not move: one refresh, recorded, then delivery", () => {
    const { decision, decisions, jobs, receipts, evidence } = simulate({});
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const refreshes = refreshDecisions(decisions);
    expect(refreshes).toHaveLength(1);
    expect(refreshes[0]!.action).toEqual({ type: "refresh_base", refreshBase: { stageId: "integrate", rebase: true } });
    expect(refreshRecords(evidence)).toHaveLength(1);
    expect(receipts.filter((r) => r.stageId === "integrate").map((r) => r.requirementId)).toEqual(["integrated"]);
    // No check ran again, and no agent beyond the plain run's.
    expect(candidateJobs(jobs)).toHaveLength(1);
    expect(resolverJobs(jobs)).toEqual([]);
    // After review, before delivery.
    const refreshAt = decisions.indexOf(refreshes[0]!);
    const deliverAt = decisions.findIndex((d) => d.action.type === "dispatch" && (d.action.job.input as { commands?: Array<{ id: string }> } | undefined)?.commands?.[0]?.id === COMMAND.deliver);
    const lastReview = decisions.map((d, i) => (d.action.type === "dispatch" && d.action.job.stageId === "review" && d.action.job.purpose === "review" ? i : -1)).reduce((a, b) => Math.max(a, b), -1);
    expect(refreshAt).toBeGreaterThan(lastReview);
    expect(deliverAt).toBeGreaterThan(refreshAt);
    expect(deliverArgs(jobs).body).toContain("- Integrated: the change sits on origin/main at base-0 (fetched 2026-12-06T00:00:00.000Z), which had not moved since the run started.");
  });

  it("moved with a clean rebase: Fix's checks and Review run again on the integrated change, then Integrate is accepted on it", () => {
    const { decision, decisions, jobs, receipts } = simulate({ refreshes: [{ moved: true, incoming: 2 }] });
    expect(decision.action, JSON.stringify(decision)).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    // One refresh moved the base; the change was not touched again, so no second refresh.
    expect(refreshDecisions(decisions)).toHaveLength(1);
    // GREEN and the checks ran on the change before and again after the move; RED ran on the new base too.
    expect(candidateJobs(jobs).length).toBe(2);
    expect(jobs.filter((j) => j.checkout?.from === "base")).toHaveLength(2);
    // Code review earned again on the integrated change: a verify-only pass, the review having passed already.
    const passes = passesOf(jobs);
    expect(passes.length).toBe(2);
    expect(assignment(passes.at(-1))).toMatch(/verify/i);
    // No implementer ran again: nothing failed.
    expect(implementJobs(jobs)).toHaveLength(1);
    // Fix, Review and Integrate were accepted on the integrated change, a new candidate.
    const latest = (id: string) => receipts.filter((r) => r.requirementId === id).at(-1)!.candidateDigest;
    expect(latest("passes")).toBe(latest("integrated"));
    expect(latest("code-review")).toBe(latest("integrated"));
    expect(receipts.find((r) => r.requirementId === "passes")!.candidateDigest).not.toBe(latest("integrated"));
    expect(deliverArgs(jobs).body).toContain("- Integrated: rebased from base-0 onto origin/main at base-1 (fetched 2026-12-06T00:00:00.000Z), and the checks above ran again on the integrated change.");
  });

  it("a text conflict: a resolver on the implementer's harness resolves it, writing only the conflicted file; the base is refreshed again and the checks run on the result", () => {
    const { decision, decisions, jobs, files } = simulate({
      profile: { ...(BANYANDB as object), harnesses: { implementer: { harness: "claude-code", model: "claude-sonnet-5-6", effort: "high" } } },
      refreshes: [{ moved: true, conflicts: [SCHEDULER_GO] }, {}],
      resolutions: [{ output: { status: "resolved", summary: "kept the running state and the new metric", files: [{ path: SCHEDULER_GO, resolution: "both" }] }, files: { [SCHEDULER_GO]: "package timestamp // both sides\n" } }],
    });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const [resolver] = resolverJobs(jobs);
    expect(resolver).toMatchObject({ stageId: "integrate", kind: "agent", purpose: "work", resultSchema: "integration-resolution-v1", writeScope: [SCHEDULER_GO], input: { harness: "claude-code", harnessOptions: { model: "claude-sonnet-5-6", effort: "high" } } });
    expect(resolver!.continueFrom).toBeUndefined();
    const text = assignment(resolver);
    // The issue, the decision record, the incoming commits and both sides of the conflict.
    expect(text).toContain("apache/skywalking#14111");
    expect(text).toContain("It should not be an error.");
    expect(text).toContain("What the implementer's decision record says of the change (its own words, unverified");
    expect(text).not.toContain(PLAN.summary);
    expect(text).toContain("do not stash, revert or check out files to show a test failing");
    expect(text).toContain("upstream change 1");
    expect(text).toContain(`+ours ${SCHEDULER_GO}`);
    expect(text).toContain(`+theirs ${SCHEDULER_GO}`);
    expect(text).toMatch(/keep the intent of both sides/);
    expect(files[SCHEDULER_GO]).toBe("package timestamp // both sides\n");
    // A second refresh after the resolution: the base had not moved again.
    expect(refreshDecisions(decisions)).toHaveLength(2);
    // The resolution's file observed for markers before that refresh; the checks ran on the resolved change.
    const observedAt = decisions.findIndex((d) => d.action.type === "observe" && d.action.observe.paths?.includes(SCHEDULER_GO));
    expect(observedAt).toBeGreaterThan(decisions.findIndex((d) => d.action.type === "dispatch" && d.action.job.stageId === "integrate"));
    expect(observedAt).toBeLessThan(decisions.indexOf(refreshDecisions(decisions)[1]!));
    expect(candidateJobs(jobs).length).toBe(2);
    expect(deliverArgs(jobs).body).toContain(`conflicts in ${SCHEDULER_GO} were resolved keeping both sides`);
  });

  it("a semantic clash only the re-run checks catch: Fix is re-entered from Integrate with the failure as its task, and the corrected change integrates", () => {
    const LINT_FAILED: CommandResult = { exitCode: 1, stderr: "pkg/timestamp/scheduler.go:3: Status redeclared in this block\n" };
    const { decision, decisions, jobs } = simulate({
      refreshes: [{ moved: true }, {}],
      candidate: [{}, { lint: LINT_FAILED }, {}],
      graphReenters: {},
    });
    expect(decision.action, JSON.stringify(decision)).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const back = decisions.filter((d) => d.action.type === "reenter");
    expect(back).toHaveLength(1);
    expect(back[0]!.action).toMatchObject({ type: "reenter", reenter: { stageId: "fix" } });
    const reason = (back[0]!.action as { reenter: { reason: string } }).reenter.reason;
    expect(reason).toContain("the checks fail on the change as integrated onto origin/main at base-1");
    expect(reason).toContain("Status redeclared");
    // The implementer is told what the base brought and what fails on the integrated change.
    const fix = implementJobs(jobs).at(-1)!;
    expect(implementJobs(jobs)).toHaveLength(2);
    expect(assignment(fix)).toContain("carried your change onto origin/main at base-1");
    expect(assignment(fix)).toContain("Status redeclared");
    // The corrected change is refreshed again before delivery.
    expect(refreshDecisions(decisions)).toHaveLength(2);
  });

  it("a conflict the resolver cannot resolve with confidence stops as a formal question, not a guess", () => {
    const { decision, jobs } = simulate({
      refreshes: [{ moved: true, conflicts: [SCHEDULER_GO] }],
      resolutions: [{ output: { status: "unresolvable", summary: "both sides change the timeout", files: [], question: "Keep the change's running state, or the new base's hard deadline?" } }],
    });
    expect(resolverJobs(jobs)).toHaveLength(1);
    expect(decision.action).toMatchObject({
      type: "stop",
      stop: { reason: "integration needs the maintainer", retryable: false, question: { id: "integration-conflict" } },
    });
    const spec = (decision.action as { stop: { blocker: string; question: { text: string } } }).stop;
    expect(spec.question.text).toContain("Keep the change's running state, or the new base's hard deadline?");
    expect(spec.question.text).toContain(SCHEDULER_GO);
    expect(spec.blocker).toContain("upstream change 1");
    expect(jobs.some((j) => (j.input as { commands?: Array<{ id: string }> } | undefined)?.commands?.[0]?.id === COMMAND.deliver)).toBe(false);
  });

  it("markers left after the resolvers send Fix back with the conflict as its task, within the reentry cap; past it the operator is asked", () => {
    const stuck = { output: { status: "resolved", summary: "done", files: [] } };
    const back = simulate({
      refreshes: [{ moved: true, conflicts: [SCHEDULER_GO] }, {}],
      resolutions: [stuck, stuck],
      graphReenters: {},
    });
    expect(resolverJobs(back.jobs)).toHaveLength(MAX_RESOLUTIONS);
    const reentry = back.decisions.find((d) => d.action.type === "reenter");
    expect((reentry!.action as { reenter: { reason: string } }).reenter.reason).toMatch(/left conflicts in pkg\/timestamp\/scheduler\.go that 2 resolver\(s\) did not settle/);
    const fix = implementJobs(back.jobs).at(-1)!;
    expect(assignment(fix), assignment(fix).slice(0, 3000)).toContain(`${SCHEDULER_GO} still holds conflict markers`);
    // With no reentry left, the same state asks the operator.
    const capped = simulate({ refreshes: [{ moved: true, conflicts: [SCHEDULER_GO] }], resolutions: [stuck, stuck], graphReenters: { maxReentries: 0 } });
    expect(capped.decision.action).toMatchObject({ type: "stop", stop: { reason: "integration needs the maintainer", question: { id: "integration-conflict" } } });
  });

  it("after the operator answered an unresolvable conflict and Fix resolved it, integrates without asking again", () => {
    const resolvedByFix = "package timestamp // resolved as the maintainer said\n";
    const { decision, decisions, jobs } = simulate({
      refreshes: [{ moved: true, conflicts: [SCHEDULER_GO] }, {}],
      resolutions: [{ output: { status: "unresolvable", summary: "both sides change the timeout", files: [], question: "Which deadline wins?" } }],
      answerQuestions: 1,
      fixerFiles: [undefined, { [SCHEDULER_GO]: resolvedByFix }],
    });
    expect(decision.action, JSON.stringify(decision)).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(decisions.filter((d) => d.action.type === "stop" && d.action.stop.question !== undefined)).toHaveLength(1);
    expect(resolverJobs(jobs)).toHaveLength(1);
    expect(implementJobs(jobs)).toHaveLength(2);
    expect(refreshDecisions(decisions)).toHaveLength(2);
  });

  it("does not take a conflict without markers as resolved unless someone resolved it", () => {
    // A modify/delete or binary conflict leaves no markers: a resolver that failed has not settled it.
    const failed = { output: null, status: "failed", files: { [SCHEDULER_GO]: "package timestamp\n" } };
    const { decisions, jobs } = simulate({ refreshes: [{ moved: true, conflicts: [SCHEDULER_GO] }, {}], resolutions: [failed, failed], graphReenters: {} });
    expect(resolverJobs(jobs)).toHaveLength(MAX_RESOLUTIONS);
    const afterResolvers = decisions.slice(decisions.findIndex((d) => d.action.type === "dispatch" && d.action.job.stageId === "integrate"));
    const firstRefreshAfter = afterResolvers.findIndex((d) => d.action.type === "refresh_base");
    const reentry = afterResolvers.findIndex((d) => d.action.type === "reenter");
    expect(reentry).toBeGreaterThan(-1);
    expect(firstRefreshAfter === -1 || firstRefreshAfter > reentry).toBe(true);
  });

  it("stops retryable when the base cannot be read, and refreshes again once after a resume", () => {
    const failed = simulate({ refreshes: [{ error: "cannot fetch main from remote origin: Could not resolve host" }] });
    expect(failed.decision.action).toMatchObject({ type: "stop", stop: { reason: "base refresh failed", retryable: true } });
    expect((failed.decision.action as { stop: { blocker: string } }).stop.blocker).toContain("Could not resolve host");
  });

  describe("the changelog after an integration (0.33.0)", () => {
    const ENTRY = "- Warn while a scheduled action is still running.";
    const conflictText = (base: string) => CHANGES.replace(`${ENTRY}\n`, `<<<<<<< ours\n${base}\n=======\n${ENTRY}\n>>>>>>> theirs\n`);
    const diffs = (base: string) => ({ [CHANGES_PATH]: { ours: `diff --git a/CHANGES.md b/CHANGES.md\n@@ -8,0 +9 @@\n+${ENTRY}\n`, theirs: `diff --git a/CHANGES.md b/CHANGES.md\n@@ -8,0 +9 @@\n+${base}\n` } });
    const writes = (jobs: JobSpec[]) => jobs.filter((j) => (j.input as { commands?: Array<{ id: string }> } | undefined)?.commands?.[0]?.id === "changelog-write");

    it("a conflict only in the changelog is merged by the graph, with no resolver: both entries once, then the checks run on it", () => {
      const { decision, decisions, jobs, files } = simulate({ refreshes: [{ moved: true, conflicts: [CHANGES_PATH], files: { [CHANGES_PATH]: conflictText("- Report the base's own fix.") }, diffs: diffs("- Report the base's own fix.") }, {}] });
      expect(decision.action, JSON.stringify(decision)).toMatchObject({ type: "stop", stop: { reason: "complete" } });
      expect(resolverJobs(jobs)).toEqual([]);
      expect(writes(jobs)).toHaveLength(1);
      expect(writes(jobs)[0]).toMatchObject({ stageId: "integrate", kind: "command", readOnly: false, writeScope: [CHANGES_PATH] });
      expect(files[CHANGES_PATH]).toBe(CHANGES.replace(`${ENTRY}\n`, `- Report the base's own fix.\n${ENTRY}\n`));
      // Refreshed again after the merge, and Fix's checks ran on the merged change.
      expect(refreshDecisions(decisions)).toHaveLength(2);
      expect(candidateJobs(jobs).length).toBe(2);
    });

    it("a conflict in the changelog and in code: the graph merges the changelog, and the resolver gets only the code", () => {
      const { decision, jobs, files } = simulate({
        refreshes: [{ moved: true, conflicts: [CHANGES_PATH, SCHEDULER_GO], files: { [CHANGES_PATH]: conflictText("- Report the base's own fix.") }, diffs: diffs("- Report the base's own fix.") }, {}],
        resolutions: [{ output: { status: "resolved", summary: "kept both", files: [{ path: SCHEDULER_GO, resolution: "both" }] }, files: { [SCHEDULER_GO]: "package timestamp // both sides\n" } }],
      });
      expect(decision.action, JSON.stringify(decision)).toMatchObject({ type: "stop", stop: { reason: "complete" } });
      const [resolver] = resolverJobs(jobs);
      expect(resolverJobs(jobs)).toHaveLength(1);
      expect(resolver!.writeScope).toEqual([SCHEDULER_GO]);
      const text = assignment(resolver);
      expect(text).toContain(`### ${SCHEDULER_GO}`);
      expect(text).not.toContain(`### ${CHANGES_PATH}`);
      expect(text).toContain(`Git could not carry one file over: ${SCHEDULER_GO}.`);
      // The changelog was written before the resolver ran.
      expect(jobs.indexOf(writes(jobs)[0]!)).toBeLessThan(jobs.indexOf(resolver!));
      expect(files[CHANGES_PATH]).toBe(CHANGES.replace(`${ENTRY}\n`, `- Report the base's own fix.\n${ENTRY}\n`));
    });

    it("a changelog conflict whose change diff is cut short goes to the resolver, told why, never merged blind", () => {
      const clipped = { [CHANGES_PATH]: { ours: `${diffs("x")[CHANGES_PATH]!.ours}\n... (9000 more characters)`, theirs: diffs("- Report the base's own fix.")[CHANGES_PATH]!.theirs } };
      const merged = CHANGES.replace(`${ENTRY}\n`, `- Report the base's own fix.\n${ENTRY}\n`);
      const { decision, jobs } = simulate({
        refreshes: [{ moved: true, conflicts: [CHANGES_PATH], files: { [CHANGES_PATH]: conflictText("- Report the base's own fix.") }, diffs: clipped }, {}],
        // Fix's own diff is only an output tail here: not whole either.
        candidate: [{ [COMMAND.changesDiff]: { stdout: `+${ENTRY}\n` } }],
        resolutions: [{ output: { status: "resolved", summary: "kept both entries", files: [{ path: CHANGES_PATH, resolution: "both" }] }, files: { [CHANGES_PATH]: merged } }],
      });
      expect(decision.action, JSON.stringify(decision)).toMatchObject({ type: "stop", stop: { reason: "complete" } });
      expect(writes(jobs)).toEqual([]);
      const [resolver] = resolverJobs(jobs);
      expect(resolver!.writeScope).toEqual([CHANGES_PATH]);
      expect(assignment(resolver)).toContain("The changelog's conflict is yours too: the deterministic merge of CHANGES.md does not apply: the change's diff of it was cut short");
    });

    it("a clean rebase that left the entry under a version the base released meanwhile: the graph moves it into the new first section", () => {
      const released = CHANGES.replace("## 0.12.0\n", "## 0.13.0\n\n### Bug Fixes\n\n- A newer fix.\n\n## 0.12.0\n");
      const { decision, jobs, files } = simulate({
        refreshes: [{ moved: true, files: { [CHANGES_PATH]: released } }, {}],
        candidate: [{ [COMMAND.changesDiff]: { stdout: `diff --git a/CHANGES.md b/CHANGES.md\n@@ -8,0 +9 @@\n+${ENTRY}\n` } }],
      });
      expect(decision.action, JSON.stringify(decision)).toMatchObject({ type: "stop", stop: { reason: "complete" } });
      expect(writes(jobs)).toHaveLength(1);
      expect(files[CHANGES_PATH]).toBe(released.replace(`${ENTRY}\n\n`, "").replace("- A newer fix.\n", `- A newer fix.\n${ENTRY}\n`));
      expect(resolverJobs(jobs)).toEqual([]);
    });

    it("a changelog the graph cannot place fails its check: Fix is re-entered with it as the task", () => {
      // The new first section opens with prose, so the graph does not write into it; the entry stays under 0.12.0.
      const released = CHANGES.replace("## 0.12.0\n", "## 0.13.0\n\nNothing yet.\n\n## 0.12.0\n");
      const fixed = released.replace(`${ENTRY}\n`, "").replace("Nothing yet.\n", `${ENTRY}\n`);
      const { decision, decisions, jobs } = simulate({
        refreshes: [{ moved: true, files: { [CHANGES_PATH]: released } }, {}],
        candidate: [{ [COMMAND.changesDiff]: { stdout: `diff --git a/CHANGES.md b/CHANGES.md\n@@ -8,0 +9 @@\n+${ENTRY}\n` } }],
        fixerFiles: [undefined, { [CHANGES_PATH]: fixed }],
        graphReenters: {},
      });
      expect(decision.action, JSON.stringify(decision)).toMatchObject({ type: "stop", stop: { reason: "complete" } });
      const back = decisions.filter((d) => d.action.type === "reenter");
      expect(back).toHaveLength(1);
      expect((back[0]!.action as { reenter: { reason: string } }).reenter.reason).toContain("the changelog check fails on the change as integrated onto origin/main at base-1");
      expect((back[0]!.action as { reenter: { reason: string } }).reenter.reason).toContain("a released section");
      expect(assignment(implementJobs(jobs).at(-1))).toContain("Put each entry your change adds into the current (first) release section");
      expect(writes(jobs)).toEqual([]);
    });
  });

  it("validator: the change sits on what the latest refresh on it found; behind only after the last allowed move", () => {
    const rec = (over: Partial<BaseRefreshRecord>, ref = "r1", digest = "d1"): EvidenceRecord => ({
      ref, kind: "other", candidateDigest: digest,
      payload: { schema: "run-base-refresh-v1", stageId: "integrate", source: "remote", remote: "origin", branch: "main", head: "h", previous: "p", base: "p", rebase: true, moved: false, behind: false, fastForward: true, incoming: [], incomingTotal: 0, conflicts: [], conflictTotal: 0, ...over },
    });
    const v = (evidence: EvidenceRecord[], history: EvidenceRecord[] = []) => integratedBase.evaluate({ requirementId: "integrated", statement: "s", evidence, history, candidateDigest: "d1" }) as { status: string; reason: string };
    expect(v([]).status).toBe("inconclusive");
    expect(v([rec({})]).status).toBe("passed");
    expect(v([rec({ error: "boom" })])).toMatchObject({ status: "failed" });
    expect(v([rec({ moved: true, base: "h", conflicts: [{ path: "a.go", ours: "", theirs: "" }], conflictTotal: 1 })])).toMatchObject({ status: "failed", reason: expect.stringContaining("left conflicts in a.go") });
    expect(v([rec({ behind: true, incomingTotal: 3 })])).toMatchObject({ status: "failed", reason: expect.stringContaining("3 commit(s) past the run's base") });
    const moves = [1, 2, 3].map((i) => rec({ moved: true }, `m${i}`, `old${i}`));
    expect(v([rec({ behind: true, rebase: false, incomingTotal: 1 })], moves)).toMatchObject({ status: "passed", reason: expect.stringContaining("the last of 3 integrations") });
    // The last move conflicted: each conflicted file must be observed on the current change, without markers.
    const conflicted = rec({ moved: true, base: "h", conflicts: [{ path: "a.go", ours: "", theirs: "" }], conflictTotal: 1 }, "m", "old");
    const file = (bytes: string): EvidenceRecord => ({ ref: "f", kind: "file", candidateDigest: "d1", payload: { path: "a.go", bytes } });
    expect(v([rec({ base: "h" })], [conflicted]).status).toBe("inconclusive");
    expect(v([rec({ base: "h" }), file("<<<<<<< ours\nx\n=======\ny\n>>>>>>> theirs\n")], [conflicted]).status).toBe("failed");
    expect(v([rec({ base: "h" }), file("x and y\n")], [conflicted]).status).toBe("passed");
  });
});

/**
 * apache/skywalking#14296: a 5,640-character issue whose last section ("BydbQL streaming delivery", from character 4,728)
 * assigned required scope. An executor-github before 0.10.0 cut every body at 4,000 characters with no flag, the run
 * planned from the start of the issue, left that scope out and delivered "Fixes #14296". Since 0.37.0 the graph never
 * plans from a cut requirement: Triage (the body) and Fix (the comments) stop with the formal question issue-text-cut.
 */
describe("a requirement the read cut stops the run (0.37.0)", () => {
  const LAST_SECTION = "## BydbQL streaming delivery\n\nThe BydbQL query path must deliver results as a stream; the change is incomplete without it.";
  const lead = "Background: the OAP query layer reads BanyanDB through the gRPC client and buffers every result. ".repeat(60);
  const LIVE_BODY = `${lead.slice(0, 4_728)}${LAST_SECTION}`.padEnd(5_640, " ");
  const planJobs = (jobs: JobSpec[]) => jobs.filter((j) => j.kind === "agent" && j.purpose === "diagnostic" && j.stageId === "fix");
  const question = (decision: GraphDecision) => (decision.action as { stop?: { reason: string; blocker?: string; question?: { id: string; text: string }; evidenceRefs?: string[] } }).stop;
  const writtenFiles = (jobs: JobSpec[]) => jobs.flatMap((j) => (j.input as { commands?: Array<{ argv: string[] }> } | undefined)?.commands ?? []).map((c) => c.argv.slice(6).join(""));

  it("reproduces the live cut: a 5,640-character body read by an old executor is cut at 4,000 with no flag, and Triage asks instead of planning", () => {
    expect(LIVE_BODY).toHaveLength(5_640);
    expect(LIVE_BODY.indexOf("BydbQL streaming delivery")).toBe(4_731);
    // What an executor-github before 0.10.0 returned: the first 4,000 characters and "…", no bodyTruncated, no bodyLength.
    const legacy = `${LIVE_BODY.slice(0, 4_000)}…`;
    expect(legacy).not.toContain("BydbQL");
    const run = simulate({ issueBody: legacy });
    const stop = question(run.decision)!;
    expect(stop).toMatchObject({ reason: "issue text cut", question: { id: "issue-text-cut" } });
    expect(stop.question!.text).toContain(`the body of apache/skywalking#${ISSUE} was cut at 4,000 characters of an unknown length`);
    expect(stop.blocker).toContain("start a new run with executor-github 0.10.0 or later");
    // Four Triage reads and nothing else: no plan, no agent, no receipt.
    expect(run.jobs.every((j) => j.stageId === "triage")).toBe(true);
    expect(run.receipts).toEqual([]);
  });

  it("plans from the whole 5,640-character body when the read returns it, so the planner sees the last section", () => {
    const run = simulate({ issueBody: LIVE_BODY, issueItem: { bodyTruncated: false, bodyLength: 5_640 } });
    expect(run.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const plan = assignment(planJobs(run.jobs)[0]);
    // Inline: a ~6k issue fits the assignment, and the planner extracts acceptance items from all of it.
    expect(plan).toContain(LAST_SECTION.trim());
    expect(plan).toContain("- acceptance: what the issue asks for");
    expect(plan).not.toContain("The complete assignment is the file");
  });

  it("hands a ~60,000-character complete body to the planner whole, through a spilled file", () => {
    const body = `${"Requirement detail that matters for the scope of the change. ".repeat(1_000)}\n\n${LAST_SECTION}`;
    expect(body.length).toBeGreaterThan(60_000);
    expect(body.length).toBeLessThan(65_536);
    const run = simulate({ issueBody: body, issueItem: { bodyTruncated: false, bodyLength: body.length } });
    expect(run.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const plan = assignment(planJobs(run.jobs)[0]);
    expect(plan.length).toBeLessThanOrEqual(ASSIGNMENT_BUDGET_CHARS);
    const file = /The complete assignment is the file (\.graphloom\/review\/assignment-[0-9a-f]{8}\.md)/.exec(plan)?.[1];
    expect(file).toBeDefined();
    // The file holds the whole issue, its last section included, and is not marked as cut.
    const whole = writtenFiles(run.jobs).find((t) => t.startsWith("Plan a fix for"))!;
    expect(whole).toContain(body.trim());
    expect(whole).not.toContain("issue-text-cut");
  });

  it("stops with the question for a body past GitHub's maximum, naming how much is missing, and does not plan", () => {
    const cut = `${"x".repeat(65_536)}…`;
    const run = simulate({ issueBody: cut, issueItem: { bodyTruncated: true, bodyLength: 70_000 } });
    const stop = question(run.decision)!;
    expect(stop).toMatchObject({ reason: "issue text cut", question: { id: "issue-text-cut" } });
    expect(stop.question!.text).toContain("was cut at 65,536 characters of 70,000 (4,464 characters missing)");
    expect(stop.question!.text.length).toBeLessThanOrEqual(2_000);
    expect(stop.evidenceRefs).toHaveLength(1);
    expect(planJobs(run.jobs)).toEqual([]);
  });

  it("goes on once the operator answers, quoting the answer as binding and marking the body as cut", () => {
    const cut = `${"y".repeat(65_536)}…`;
    const ANSWER = "The missing part only repeats the reproduction steps; it adds no scope.";
    const run = simulate({ issueBody: cut, issueItem: { bodyTruncated: true, bodyLength: 70_000 }, answerQuestions: 1, answers: [ANSWER], answerReturns: true });
    expect(run.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(run.decisions.filter((d) => question(d)?.question?.id === "issue-text-cut")).toHaveLength(1);
    const whole = writtenFiles(run.jobs).find((t) => t.startsWith("Plan a fix for"))!;
    expect(whole).toContain("[This text is cut at 65,536 characters of 70,000 (4,464 characters missing) by the GitHub read.");
    expect(whole).toContain(`Question (issue-text-cut)`);
    expect(whole).toContain(ANSWER);
  });

  it("stops in Fix with the same question for a comment the read cut", () => {
    const run = simulate({ comments: [{ author: "maintainer", createdAt: "2026-09-01", body: `${"c".repeat(65_536)}…`, bodyTruncated: true, bodyLength: 80_000 }] });
    const stop = question(run.decision)!;
    expect(stop).toMatchObject({ reason: "issue text cut", question: { id: "issue-text-cut" } });
    expect(stop.question!.text).toContain("comment 1 on apache/skywalking#14111 by maintainer at 2026-09-01 was cut at 65,536 characters of 80,000");
    expect(run.receipts.map((r) => r.stageId)).toEqual(["triage"]);
    expect(planJobs(run.jobs)).toEqual([]);
  });

  it("never cuts the issue in the reviewer's background: a long one is a file the background names", () => {
    const given = (snapshot: string) => reviewBackground({ ref: "o/r#1", title: "t", context: { snapshot }, checks: [], record: PLAN });
    expect(given(LIVE_BODY).lines).toContain(LIVE_BODY);
    expect(given(LIVE_BODY).spills).toEqual([]);
    const long = `${"x".repeat(INLINE_ISSUE_CHARS)}\nthe last comment`;
    const { lines, spills } = given(long);
    expect(spills.map((s) => s.text)).toEqual([`${long}\n`]);
    expect(lines.join("\n")).toContain(`.graphloom/review/${spills[0]!.name}`);
    expect(lines.join("\n")).not.toContain("xxx");
  });

  it("hands a last comment past 12,000 characters, which overrides the issue, to every agent after the plan (#617)", () => {
    const OVERRIDE = "Correction: log it at info level, not as a warning.";
    const run = simulate({
      issueBody: `Log a warning.\n${"background line\n".repeat(1_000)}`,
      comments: [{ author: "maintainer", createdAt: "2026-09-01", body: "Thanks." }, { author: "maintainer", createdAt: "2026-09-02", body: OVERRIDE }],
      codeReviews: [reviewed([HANG]), priorPass({ F1: "still_present" }), priorPass({ F1: "resolved" })],
      files: { "pkg/timestamp/scheduler.go": SCHEDULER },
      refreshes: [{ moved: true, conflicts: ["pkg/timestamp/scheduler.go"] }, {}],
      resolutions: [{ output: { status: "resolved", summary: "both", files: [] }, files: { "pkg/timestamp/scheduler.go": "package timestamp // both\n" } }],
      verifications: [verdicts({ finding: "F1", verdict: "refuted", quotes: [BOUNDED] })],
    });
    expect(run.decision.action, JSON.stringify(run.decision.action).slice(0, 500)).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const write = JSON.stringify(run.jobs.find((j) => JSON.stringify(j.input ?? "").includes('"id":"input-issue-snapshot'))!.input);
    expect(write).toContain(OVERRIDE);
    const file = /issue-snapshot-[0-9a-f]{8}\.md/.exec(write)![0];
    const agents = run.jobs.filter((j) => j.kind === "agent").slice(1);
    expect(new Set(agents.map((j) => j.resultSchema))).toEqual(new Set(["decision-record-v2", "code-review-v3", "finding-verification-v2", "integration-resolution-v1", "issue-acceptance-v1"]));
    for (const job of agents) expect(assignment(job), job.resultSchema).toContain(`${file} (`);
  });

  it("says what the run does not hold instead of leaving it out", () => {
    expect(contextPart({ snapshot: "s", missing: ["the design document o/r:plan.md: it was not read"] }).lines.join("\n")).toMatch(/MISSING CONTEXT[\s\S]*- the design document o\/r:plan\.md: it was not read/);
  });

  it("takes neither a whole body that happens to end in an ellipsis nor a new executor's unflagged body as cut", () => {
    const run = simulate({ issueBody: `${"z".repeat(4_000)}…`, issueItem: { bodyTruncated: false, bodyLength: 4_001 } });
    expect(run.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(simulate({ issueBody: "Short and complete…" }).decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
  });
});

describe("what the reviewer and the verifier are told about the change (#615)", () => {
  const CLAIM = "ZEBRA-7: all tests, lint and coverage pass";
  const claimed: DecisionRecord = { ...PLAN, summary: CLAIM, change: CLAIM, selfChecks: [CLAIM] } as DecisionRecord;

  it("keeps the implementer's pass report from both roles, and shows both the controller's failing check", () => {
    const capture: NonNullable<Scenario["capture"]> = { views: [], validations: [] };
    const { decisions } = simulate({ implement: [claimed], codeReviews: [reviewed([HANG])], capture });
    const at = (schema: string) => capture.views[decisions.findIndex((d) => d.action.type === "dispatch" && (d.action as { job: JobSpec }).job.resultSchema === schema)]!;
    for (const schema of ["code-review-v3", "finding-verification-v2"]) {
      // The same view with one recorded check failing on the candidate under review.
      const view = structuredClone(at(schema));
      const check = view.evidence.filter((e) => e.candidateDigest === view.candidateDigest && (e.payload as { command?: { id: string } }).command?.id === "check").at(-1)!;
      Object.assign((check.payload as { command: object }).command, { exitCode: 2, stderrTail: "vet: scheduler.go:12: lost cancel" });
      const job = (advanceFix(view).action as { job: JobSpec }).job;
      expect(job.resultSchema).toBe(schema);
      const text = assignment(job);
      expect(text).toContain("FAILED (check exited 2): vet: scheduler.go:12: lost cancel");
      expect(text).toContain(`the regression test ${TEST}`);
      expect(text).toContain("Backups longer than five minutes are reported as action timed out.");
      expect(text).not.toContain("ZEBRA-7");
    }
    // Nor does a file the graph wrote for them carry it.
    const first = decisions.findIndex((d) => d.action.type === "supervise" || d.action.type === "stop");
    const review = decisions.slice(0, first).filter((d) => (d.action as { job?: JobSpec }).job?.stageId === "review" && !JSON.stringify(d.action).includes('"deliver"'));
    expect(review.length).toBeGreaterThan(3);
    expect(JSON.stringify(review)).not.toContain("ZEBRA-7");
  });
});

describe("two-step acceptance of the delivery (0.40.0)", () => {
  const checkJobs = (jobs: JobSpec[]) => jobs.filter((j) => (j.input as { commands?: Array<{ id: string }> }).commands?.[0]?.id === "delivery-check");
  const readerJobs = (jobs: JobSpec[]) => jobs.filter((j) => j.resultSchema === "issue-acceptance-v1");
  const delivers = (jobs: JobSpec[]) => jobs.filter((j) => (j.input as { commands?: Array<{ id: string }> }).commands?.[0]?.id === COMMAND.deliver);
  const reentries = (decisions: GraphDecision[]) => decisions.filter((d) => d.action.type === "reenter").map((d) => (d.action as unknown as { reenter: { stageId: string; reason: string } }).reenter);
  const NOT_MET = { output: { items: [
    { requirement: "Backups longer than five minutes are not reported as timed out.", verdict: "met", evidence: "pkg/timestamp/scheduler.go:90" },
    { requirement: "The log line names the action.", verdict: "not-met", evidence: "pkg/timestamp/scheduler.go:101 logs no action name" },
    { requirement: "Renaming the metric.", verdict: "out-of-scope", evidence: "the issue says 'the metric rename is a follow-up'" },
  ] } };

  const MET = { output: { items: [{ requirement: "r", verdict: "met", evidence: "f.go:1" }] } };

  it("checks the delivery without a model, then has a read-only reader judge it against the issue's words, and reports the delivery as data", () => {
    const { decision, jobs, decisions } = simulate({ issueBody: "Acceptance: the timeout is not reported for backups.\n- [ ] The log line names the action." });
    expect(decision.action).toMatchObject({
      type: "stop",
      stop: {
        reason: "complete",
        outcome: "delivered",
        blocker: "acceptance: 1 met",
        delivery: { branch: `fix/${ISSUE}`, commit: "cafe1000000" },
      },
    });
    const { delivery } = (decision.action as unknown as { stop: { delivery: { bodyArtifact: string } } }).stop;
    expect(delivery.bodyArtifact).toMatch(/^artifacts\/reports\/.+\/deliver\.out$/);
    expect(decisions.some((d) => d.action.type === "supervise" || d.action.type === "reenter")).toBe(false);
    // Step 1 is a read-only command job on the delivered branch and commit; its closing line and the files the change touches ride along.
    const [check] = checkJobs(jobs);
    expect(check).toMatchObject({ kind: "command", purpose: "diagnostic", readOnly: true });
    const argv = (check!.input as { commands: Array<{ argv: string[] }> }).commands[0]!.argv;
    expect(argv.slice(4, 7)).toEqual([`fix/${ISSUE}`, "cafe1000000", `Fixes apache/skywalking#${ISSUE}`]);
    expect(argv.slice(7).join("\n").split("\n")).toEqual(expect.arrayContaining(CHANGED));
    // Step 2 is one read-only agent on the verifier's harness, given the issue as fetched, whole, and the diff to read.
    expect(readerJobs(jobs)).toHaveLength(1);
    const reader = readerJobs(jobs)[0]!;
    expect(reader).toMatchObject({ kind: "agent", purpose: "diagnostic", readOnly: true, input: { harness: "claude-code" }, tag: "acceptance:cafe1000000" });
    expect(assignment(reader)).toContain("Acceptance: the timeout is not reported for backups.\n- [ ] The log line names the action.");
    expect(assignment(reader)).toContain("It should not be an error.");
    // It has no shell: the delivered commit's diff is a file the graph wrote before it.
    expect(assignment(reader)).not.toMatch(/`git (diff|show)/);
    expect(assignment(reader)).toContain(".graphloom/review/change-cafe1000000.diff (3 file(s), 12 lines;");
    const diffs = jobs.flatMap((j) => (j.input as { commands?: Array<{ id: string; argv: string[] }> }).commands ?? []).filter((c) => c.id === "change-diff");
    expect(diffs.at(-1)!.argv.slice(4)).toEqual([".graphloom/review/change-cafe1000000.diff", "base-0", "cafe1000000"]);
    expect(reader.confinement).toBeUndefined();
    expect(assignment(reader)).toContain("not a code review");
    // The order: deliver, check, reader.
    const order = jobs.filter((j) => delivers([j]).length + checkJobs([j]).length + readerJobs([j]).length > 0).map((j) => (delivers([j]).length > 0 ? "deliver" : checkJobs([j]).length > 0 ? "check" : "reader"));
    expect(order).toEqual(["deliver", "check", "reader"]);
  });

  it("turns the reader off with delivery.acceptanceCheck: false, keeping the mechanical check", () => {
    const { decision, jobs } = simulate({ profile: { ...BANYANDB, delivery: { acceptanceCheck: false } } });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete", outcome: "delivered", blocker: "delivery checked", delivery: { branch: `fix/${ISSUE}` } } });
    expect(readerJobs(jobs)).toHaveLength(0);
    expect(checkJobs(jobs)).toHaveLength(1);
  });

  it("rejects a malformed delivery section", () => {
    // `graphloom check` calls describe with the profile: a bad section is refused there, before any run.
    for (const delivery of [{ acceptanceCheck: "no" }, { acceptanceChecks: true }, 7, null]) {
      expect(() => createGraph().describe({ ...BANYANDB, delivery }), JSON.stringify(delivery)).toThrow(/delivery/);
    }
    expect(createGraph().describe({ ...BANYANDB, delivery: { acceptanceCheck: true } }).graphId).toBe("issue-fix");
  });

  describe("opening the pull request (delivery.openPullRequest, #552)", () => {
    const OPEN = { ...BANYANDB, delivery: { openPullRequest: true } };
    const writes = (jobs: JobSpec[], id: string) => jobs.filter((j) => j.executor?.id === id);
    const stoppedAs = (decision: GraphDecision) => (decision.action as unknown as { stop: { reason: string; needs?: string; blocker: string; retryable?: boolean; delivery?: Record<string, unknown>; outcome?: string } }).stop;

    it("pushes the delivered branch and opens a ready pull request on the project, then reports its address in the delivery", () => {
      const { decision, jobs } = simulate({ profile: OPEN });
      const stop = stoppedAs(decision);
      expect(stop).toMatchObject({ reason: "complete", outcome: "delivered", delivery: { branch: `fix/${ISSUE}`, commit: "cafe1000000", url: `https://github.com/apache/skywalking-banyandb/pull/4242`, number: 4242 } });
      expect(stop.blocker).toContain("opened https://github.com/apache/skywalking-banyandb/pull/4242");
      const [push] = writes(jobs, "graphloom.github/publish-branch");
      expect(push).toMatchObject({ kind: "command", effect: "write", input: { owner: "apache", repo: "skywalking-banyandb", branch: `fix/${ISSUE}`, commit: "cafe1000000" } });
      expect((push!.input as Record<string, unknown>).replaces).toBeUndefined();
      const [open] = writes(jobs, "graphloom.github/create-pull");
      expect(open).toMatchObject({ kind: "command", effect: "write", input: { owner: "apache", repo: "skywalking-banyandb", head: `apache:fix/${ISSUE}`, base: "main", draft: false } });
      const input = open!.input as { title: string; body: string };
      expect(input.title).toBe(input.title.split("\n")[0]);
      expect(input.body).toContain(`Fixes apache/skywalking#${ISSUE}`);
      // The order: deliver, check, read, push, open.
      const order = jobs.map((j) => j.executor?.id ?? (delivers([j]).length > 0 ? "deliver" : "")).filter((x) => x === "deliver" || x.startsWith("graphloom.github/p") || x.endsWith("create-pull"));
      expect(order).toEqual(["deliver", "graphloom.github/publish-branch", "graphloom.github/create-pull"]);
    });

    it("pushes to the profile's head repository (a fork) and opens the pull request from its owner", () => {
      const { decision, jobs } = simulate({ profile: { ...OPEN, delivery: { openPullRequest: true, headRepository: "forker/skywalking-banyandb" } } });
      expect(stoppedAs(decision).reason).toBe("complete");
      expect(writes(jobs, "graphloom.github/publish-branch")[0]!.input).toMatchObject({ owner: "forker", repo: "skywalking-banyandb" });
      expect(writes(jobs, "graphloom.github/create-pull")[0]!.input).toMatchObject({ owner: "apache", repo: "skywalking-banyandb", head: `forker:fix/${ISSUE}` });
    });

    it("stops needs authority, naming each missing grant, with the delivered branch intact and nothing written", () => {
      for (const [grants, names] of [
        [{ push: false }, ["graphloom.github/publish-branch", "github.pushTokenEnv"]],
        [{ write: false }, ["graphloom.github/create-pull", "github.writeTokenEnv"]],
        [{ push: false, write: false }, ["github.pushTokenEnv", "github.writeTokenEnv"]],
      ] as const) {
        const { decision, jobs } = simulate({ profile: OPEN, grants });
        const stop = stoppedAs(decision);
        expect(stop, JSON.stringify(grants)).toMatchObject({ reason: "publishing not enabled", needs: "authority", retryable: false });
        for (const n of names) expect(stop.blocker).toContain(n);
        expect(stop.blocker).toContain(`local branch fix/${ISSUE} at cafe1000000`);
        expect(writes(jobs, "graphloom.github/publish-branch")).toHaveLength(0);
        expect(writes(jobs, "graphloom.github/create-pull")).toHaveLength(0);
        expect(delivers(jobs)).toHaveLength(1);
      }
    });

    it("leaves the delivery local, exactly as before, with the setting off or absent, whatever the grants", () => {
      for (const profile of [BANYANDB, { ...BANYANDB, delivery: { openPullRequest: false } }]) {
        const { decision, jobs } = simulate({ profile, grants: { push: false, write: false } });
        expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete", outcome: "delivered", delivery: { branch: `fix/${ISSUE}`, commit: "cafe1000000" } } });
        expect(stoppedAs(decision).delivery).not.toHaveProperty("url");
        expect(writes(jobs, "graphloom.github/publish-branch")).toHaveLength(0);
        expect(writes(jobs, "graphloom.github/create-pull")).toHaveLength(0);
      }
    });

    it("retries an unknown push outcome, then stops retryable after three; a refusal stops for a decision at once", () => {
      const retried = simulate({ profile: OPEN, publishes: [{ outcome: "ambiguous", status: "failed", summary: "outcome unknown" }, {}] });
      expect(writes(retried.jobs, "graphloom.github/publish-branch")).toHaveLength(2);
      expect(stoppedAs(retried.decision).reason).toBe("complete");
      const spent = simulate({ profile: OPEN, publishes: [{ outcome: "ambiguous", status: "failed", summary: "outcome unknown" }] });
      expect(writes(spent.jobs, "graphloom.github/publish-branch")).toHaveLength(3);
      expect(stoppedAs(spent.decision)).toMatchObject({ reason: "push outcome unknown", needs: "environment", retryable: true });
      const refused = simulate({ profile: OPEN, publishes: [{ outcome: "refused", status: "failed", summary: "publish refused: fix/14111 exists at abc and is not the run's own earlier delivery; nothing was pushed" }] });
      expect(writes(refused.jobs, "graphloom.github/publish-branch")).toHaveLength(1);
      expect(stoppedAs(refused.decision)).toMatchObject({ reason: "branch not published", needs: "decision", retryable: false });
      expect(stoppedAs(refused.decision).blocker).toContain("not the run's own earlier delivery");
      expect(writes(refused.jobs, "graphloom.github/create-pull")).toHaveLength(0);
    });

    it("never opens a second pull request: an unknown outcome is retried with the same key, a found one is taken, and another's open one stops the run", () => {
      const again = simulate({ profile: OPEN, opens: [{ outcome: "ambiguous", status: "failed", summary: "outcome unknown", noPull: true }, { outcome: "reconciled", number: 77 }] });
      const keys = writes(again.jobs, "graphloom.github/create-pull").map((j) => (j.input as { idempotencyKey: string }).idempotencyKey);
      expect(keys).toHaveLength(2);
      expect(new Set(keys).size).toBe(1);
      expect(stoppedAs(again.decision).delivery).toMatchObject({ number: 77 });
      expect(writes(again.jobs, "graphloom.github/publish-branch")).toHaveLength(1);
      const foreign = simulate({ profile: OPEN, opens: [{ outcome: "conflict", status: "conflict", number: 9 }] });
      expect(stoppedAs(foreign.decision)).toMatchObject({ reason: "pull request already open", needs: "decision" });
      expect(stoppedAs(foreign.decision).blocker).toContain("#9");
      expect(writes(foreign.jobs, "graphloom.github/create-pull")).toHaveLength(1);
    });

    it("makes only the final delivery's push after the reader's rework: nothing is published before the delivery is accepted", () => {
      const { decision, jobs } = simulate({ profile: OPEN, graphReenters: {}, acceptances: [{ output: { items: [{ requirement: "x", verdict: "not-met", evidence: "f.go:1" }] } }, { output: { items: [{ requirement: "x", verdict: "met", evidence: "f.go:1" }] } }] });
      expect(stoppedAs(decision).reason).toBe("complete");
      expect(writes(jobs, "graphloom.github/publish-branch")).toHaveLength(1);
      expect(writes(jobs, "graphloom.github/publish-branch")[0]!.input).toMatchObject({ commit: "cafe2000000" });
    });

    it("replaces its own earlier push when the delivery is made again, naming that commit, and opens no second pull request", () => {
      const { decision, jobs } = simulate({ profile: OPEN, reenterAfterOpen: true, steps: 400 });
      expect(stoppedAs(decision), JSON.stringify(decision.action).slice(0, 400)).toMatchObject({ reason: "complete", delivery: { number: 4242 } });
      const pushes = writes(jobs, "graphloom.github/publish-branch").map((j) => j.input as { commit: string; replaces?: string });
      expect(pushes).toHaveLength(2);
      expect(pushes[0]!.replaces).toBeUndefined();
      expect(pushes[1]!.replaces).toBe(pushes[0]!.commit);
      expect(pushes[1]!.commit).not.toBe(pushes[0]!.commit);
      expect(writes(jobs, "graphloom.github/create-pull")).toHaveLength(1);
    });

    it("never cuts a body past GitHub's limit: it stops for a decision, opening nothing", () => {
      const long: DecisionRecord = { ...PLAN, change: "c".repeat(66_000) };
      const { decision, jobs } = simulate({ profile: OPEN, implement: [long] });
      expect(stoppedAs(decision)).toMatchObject({ reason: "pull request body too long", needs: "decision" });
      expect(writes(jobs, "graphloom.github/create-pull")).toHaveLength(0);
    });

    it("refuses a profile whose delivery settings are not usable", () => {
      for (const delivery of [{ openPullRequest: "yes" }, { headRepository: "nope" }, { headRepository: 7 }, { openPullRequest: true, other: 1 }]) {
        expect(() => createGraph().describe({ ...BANYANDB, delivery }), JSON.stringify(delivery)).toThrow(/delivery/);
      }
      expect(() => createGraph().describe({ ...BANYANDB, project: "not-a-repo", delivery: { openPullRequest: true } })).toThrow(/owner\/name/);
      expect(createGraph().describe({ ...BANYANDB, delivery: { openPullRequest: true, headRepository: "forker/x" } }).graphId).toBe("issue-fix");
    });
  });

  describe("step 1: the delivery is whole", () => {
    const failures: Array<[string, { stderr?: string; report?: string }]> = [
      ["no commit over the base", { stderr: "the branch fix/14111 holds no commit over the integrated base base-0" }],
      ["an empty diff", { stderr: "the delivered commit's tree is the integrated base's: the change is empty" }],
      [".graphloom files in the commit", { stderr: "the delivered commit contains .graphloom files, which belong to the run: .graphloom/issues.json" }],
      ["a changed file the commit lacks", { stderr: "the delivered commit does not contain CHANGES.md, which the change touches" }],
    ];
    for (const [name, answer] of failures) {
      it(`sends the run back to Fix with the reason for ${name}, with no interrupt, and delivers again over its own branch`, () => {
        const { decision, decisions, jobs } = simulate({ graphReenters: {}, deliveryChecks: [{ exitCode: 1, ...(answer.stderr === undefined ? {} : { stderr: answer.stderr }) }, {}] });
        expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete", outcome: "delivered", delivery: { commit: "cafe2000000" } } });
        expect(decisions.some((d) => d.action.type === "supervise")).toBe(false);
        expect(reentries(decisions)).toHaveLength(1);
        expect(reentries(decisions)[0]).toMatchObject({ stageId: "fix" });
        expect(reentries(decisions)[0]!.reason).toContain(`the delivery check failed: ${answer.stderr}`);
        // Fix gets the reason as its task.
        const work = jobs.filter((j) => j.purpose === "work");
        expect(work).toHaveLength(2);
        expect(assignment(work[1])).toContain("the check failed");
        expect(assignment(work[1])).toContain(answer.stderr!);
        // The second delivery names the first's commit: it replaces that branch, and only while it stands there.
        const [first, second] = delivers(jobs).map((j) => (j.input as { commands: Array<{ argv: string[] }> }).commands[0]!.argv);
        expect(first![5]).toBe("-");
        expect(second![5]).toBe("cafe1000000");
        expect(checkJobs(jobs)).toHaveLength(2);
        expect(readerJobs(jobs)).toHaveLength(1);
      });
    }

    it("sends the run back when the pull request body artifact is missing or empty", () => {
      const { decision, decisions, jobs } = simulate({ graphReenters: {}, deliveryReports: ["", undefined] });
      expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
      expect(reentries(decisions)[0]!.reason).toContain("the pull request body artifact (the deliver command's report) is missing or empty");
      expect(delivers(jobs)).toHaveLength(2);
    });

    it("sends the run back when the body lacks the closing reference the profile implies", () => {
      const { decisions } = simulate({ graphReenters: {}, deliveryReports: ["### A title\n\nNothing that closes anything.", undefined] });
      expect(reentries(decisions)[0]!.reason).toContain(`the pull request body does not carry its closing reference: - [x] If this pull request closes/resolves/fixes an existing issue, replace the issue number. Fixes apache/skywalking#${ISSUE}.`);
    });

    it("hands the failure to the supervisor, not the operator, when the reentry cap leaves Fix no further pass", () => {
      const { decision, decisions, reenterDecisions } = simulate({ deliveryChecks: [{ exitCode: 1, stderr: "the change is empty" }] });
      expect(reenterDecisions).toBe(0);
      expect(decision.action).toMatchObject({ type: "supervise" });
      expect(decisions.at(-1)!.action).toMatchObject({ type: "supervise", supervise: { reason: expect.stringContaining("the reentry cap or the corrections budget leaves Fix no further pass") } });
    });
  });

  describe("step 2: the delivered change against the issue's own words", () => {
    it("sends the items the reader found not met back to Fix as silent rework, and ends once a later read finds them met", () => {
      const { decision, decisions, jobs } = simulate({ graphReenters: {}, acceptances: [NOT_MET, MET] });
      expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete", outcome: "delivered", delivery: { commit: "cafe2000000" } } });
      expect(decisions.some((d) => d.action.type === "supervise")).toBe(false);
      const [reentry] = reentries(decisions);
      expect(reentry).toMatchObject({ stageId: "fix" });
      expect(reentry!.reason).toContain("found 1 required item(s) of the issue not met");
      expect(reentry!.reason).toContain("The log line names the action.");
      // Only the not-met item goes back; the met and the out-of-scope ones do not.
      const correction = assignment(jobs.filter((j) => j.purpose === "work")[1]);
      expect(correction).toContain("found these required items not met");
      expect(correction).toContain("The log line names the action.");
      expect(correction).toContain("pkg/timestamp/scheduler.go:101 logs no action name");
      expect(correction).not.toContain("Renaming the metric.");
      // The corrected change is delivered again, checked again, and read again: a new commit, a new read.
      expect(delivers(jobs)).toHaveLength(2);
      expect(readerJobs(jobs).map((j) => j.tag)).toEqual(["acceptance:cafe1000000", "acceptance:cafe2000000"]);
    });

    describe("its evidence (0.48.0)", () => {
      const SRC = "pkg/timestamp/scheduler.go";
      const SRC_TEST = "pkg/timestamp/scheduler_test.go";
      const DELIVERED = { [SRC]: SCHEDULER, [SRC_TEST]: `package timestamp\n\n// TestRestart is planned.\nfunc ${TEST}(t *testing.T) {}\n` };
      const QUOTE = { path: SRC, line: 7, text: "s.wait(ctx)" };
      const full = (over: Record<string, unknown>) => ({ requirement: "r", verdict: "met", evidence: "e", behavioral: true, quotes: [QUOTE], tests: [{ check: COMMAND.regression, file: SRC_TEST, name: TEST }], source: "", sourceQuote: "", ...over });
      const read = (...items: Array<Record<string, unknown>>) => ({ output: { items: items.map(full) } });
      const blocker = (d: GraphDecision) => (d.action as unknown as { stop: { blocker: string } }).stop.blocker;
      const BENCH = { requirement: "The benchmark shows no regression.", verdict: "unverified", evidence: "no check of the run is a benchmark", quotes: [], tests: [] };
      const DOCS = { requirement: "The changelog names it.", behavioral: false, tests: [] };

      it("observes what the reader cites on the delivered change, and counts a check, the source and an unverified item apart", () => {
        const { decision, observed, jobs } = simulate({ files: DELIVERED, acceptances: [read({}, DOCS, BENCH)] });
        expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete", outcome: "delivered" } });
        expect(blocker(decision)).toBe("acceptance: 2 met (1 by a check the controller ran, 1 from the source alone), 1 UNVERIFIED, not counted as met: The benchmark shows no regression. (no check of the run is a benchmark)");
        expect(observed).toContain(SRC);
        expect(readerJobs(jobs)).toHaveLength(1);
        const text = assignment(readerJobs(jobs)[0]);
        expect(text).toContain(`- ${COMMAND.regression}: the regression test ${TEST}`);
        expect(text).toContain("the text that excludes the item (issue, comment:1, request");
      });

      it("does not count a behavioral item as met by a test that is only named in a comment", () => {
        const suite = parseProfile(withReentries(BANYANDB, undefined)).commands.find((c) => c.requirement === "passes")!.id;
        const { decision } = simulate({ files: DELIVERED, acceptances: [read({ requirement: "It restarts.", tests: [{ check: suite, file: SRC_TEST, name: "TestRestart" }] })] });
        expect(blocker(decision)).toContain("acceptance: 0 met, 1 UNVERIFIED, not counted as met: It restarts.");
        expect(blocker(decision)).toContain('has no test "TestRestart" outside its comments');
      });

      it("asks again, naming what does not hold, for an invented exclusion or a wrong quote, then hands the read to the supervisor", () => {
        const INVENTED = read({}, { requirement: "Renaming the metric.", verdict: "out-of-scope", quotes: [], tests: [], source: "issue", sourceQuote: "the metric rename is a follow-up" });
        const retried = simulate({ files: DELIVERED, acceptances: [INVENTED, read({})] });
        expect(blocker(retried.decision)).toBe("acceptance: 1 met (1 by a check the controller ran, 0 from the source alone)");
        expect(readerJobs(retried.jobs)).toHaveLength(2);
        expect(assignment(readerJobs(retried.jobs)[1])).toContain('- "Renaming the metric.": its exclusion is not in issue: the metric rename is a follow-up');
        const kept = simulate({ files: DELIVERED, acceptances: [INVENTED] });
        expect(readerJobs(kept.jobs)).toHaveLength(2);
        expect(kept.decision.action).toMatchObject({ type: "supervise", supervise: { reason: expect.stringContaining("its exclusion is not in issue") } });
        const wrong = simulate({ files: DELIVERED, acceptances: [read({ quotes: [{ ...QUOTE, text: "s.abort(ctx)" }] })] });
        expect(wrong.decision.action).toMatchObject({ type: "supervise", supervise: { reason: expect.stringContaining(`${SRC}:7 does not hold: s.abort(ctx)`) } });
        // The issue's own words do exclude it.
        const stated = simulate({ files: DELIVERED, issueBody: "Report it as running; the metric rename is a follow-up.", acceptances: [INVENTED] });
        expect(blocker(stated.decision)).toContain("1 out of scope by the issue or a decision");
      });

      it("lists the unverified items in the pull request it opens, and nothing when there are none", () => {
        const body = (acceptance: { output: unknown }) => {
          const { jobs } = simulate({ files: DELIVERED, profile: { ...BANYANDB, delivery: { openPullRequest: true } }, acceptances: [acceptance] });
          return (jobs.find((j) => j.executor?.id === "graphloom.github/create-pull")!.input as { body: string }).body;
        };
        expect(body(read({}, BENCH))).toMatch(/\n## Not verified\n\n.*\n\n- The benchmark shows no regression\.: no check of the run is a benchmark\n$/);
        expect(body(read({}))).not.toContain("Not verified");
      });
    });

    it("is bounded by the review reentry cap: a reader that keeps finding items unmet reaches the supervisor, never loops", () => {
      const { decision, reenterDecisions } = simulate({ graphReenters: { maxReentries: 2 }, acceptances: [NOT_MET] });
      expect(reenterDecisions).toBe(2);
      expect(decision.action).toMatchObject({ type: "supervise" });
    });

    it("takes a read whose evidence was not readable as inconclusive, never as met, and sends back what it did find missing", () => {
      const UNREAD = { requirement: "The log line names the action.", verdict: "inconclusive", evidence: "the diff could not be read past line 400" };
      const partly = simulate({ acceptances: [{ output: { items: [{ requirement: "x", verdict: "met", evidence: "a.go:1" }, UNREAD] } }] });
      expect(readerJobs(partly.jobs)).toHaveLength(2);
      expect(partly.decision.action).toMatchObject({ type: "supervise", supervise: { reason: expect.stringContaining("inconclusive, the evidence could not be read: The log line names the action. (the diff could not be read past line 400)") } });
      const both = simulate({ graphReenters: {}, acceptances: [{ output: { items: [{ requirement: "y", verdict: "not-met", evidence: "b.go:1" }, UNREAD] } }, MET] });
      expect(both.decisions.filter((d) => d.action.type === "reenter")).toHaveLength(1);
    });

    it("runs no reader when the diff cannot be produced: the supervisor is told the judgement is inconclusive", () => {
      const verify = simulate({ codeReviews: [reviewed([HANG])], failDiffs: "worktree" });
      expect(verify.decision.action).toMatchObject({ type: "supervise", supervise: { reason: expect.stringContaining("inconclusive: the diff of the change under review could not be produced") } });
      expect(verify.jobs.some((j) => j.resultSchema === "finding-verification-v2")).toBe(false);
      const accept = simulate({ failDiffs: "commit" });
      expect(accept.decision.action).toMatchObject({ type: "supervise", supervise: { reason: expect.stringContaining("inconclusive: the diff of the delivered commit cafe1000000 could not be produced") } });
      expect(readerJobs(accept.jobs)).toEqual([]);
    });

    it("retries a reader that returned nothing usable, then hands it to the supervisor", () => {
      const bad = { output: { items: [] } };
      const retried = simulate({ acceptances: [bad] });
      expect(readerJobs(retried.jobs)).toHaveLength(2);
      expect(retried.decision.action).toMatchObject({ type: "supervise" });
      const once = simulate({ acceptances: [bad, MET] });
      expect(readerJobs(once.jobs)).toHaveLength(2);
      expect(once.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete", delivery: { branch: `fix/${ISSUE}` } } });
    });

    describe("the operator's answers and a pull request body that falls short of them (#552)", () => {
      const QUESTION = "Should the timeout be configurable?";
      const SENTENCE = "The timeout stays fixed at five minutes; making it configurable is a follow-up.";
      const ANSWER = `No, keep it fixed. State in the pull request body: ${SENTENCE}`;
      const ask = (draftComment: string): DecisionRecord => ({ ...PLAN, status: "blocked", summary: "Blocked.", draftComment, decisions: [], openQuestions: [draftComment] });
      const BODY_MISS = { output: { items: [
        { requirement: "The change keeps the timeout fixed.", verdict: "met", evidence: "pkg/timestamp/scheduler.go:90" },
        { requirement: `State in the pull request body: ${SENTENCE}`, verdict: "not-met", about: "body", evidence: "the body's Summary does not say it" },
      ] } };
      const CODE_MISS = { output: { items: [{ requirement: "The log line names the action.", verdict: "not-met", evidence: "pkg/timestamp/scheduler.go:101 logs no action name" }] } };
      const worksOf = (jobs: JobSpec[]) => jobs.filter((j) => j.stageId === "fix" && j.purpose === "work");
      const withSentence: DecisionRecord = { ...PLAN, change: SENTENCE };
      // The first implementer pass asks, the operator answers, the next pass delivers; the later pass rewords only the record.
      const base = { implement: [ask(QUESTION), PLAN, withSentence], answerQuestions: 1, answers: [ANSWER], answerReturns: true, unchangedWork: [3], deliveryReports: [undefined, `### Fix\n\n${SENTENCE}\n\n- [x] If this pull request closes/resolves/fixes an existing issue, replace the issue number. Fixes apache/skywalking#${ISSUE}.`] };
      const deliveryReentries = (decisions: GraphDecision[]) => reentries(decisions).filter((r) => /acceptance reader|delivery check/.test(r.reason));

      it("gives the acceptance reader the operator's answers and the pull request body it judges against", () => {
        const { jobs } = simulate({ ...base, implement: [ask(QUESTION), PLAN] });
        const reader = assignment(readerJobs(jobs)[0]);
        expect(reader).toContain("Judge the delivered change and its pull request body against the issue's own words and the operator's answers.");
        expect(reader).toContain("The operator's standing instructions.");
        expect(reader).toContain(`Question (maintainer-decision): ${QUESTION}`);
        expect(reader).toContain(`Answer (maintainer): ${ANSWER}`);
        expect(reader).toContain("The pull request body the run wrote for this commit. It describes the change in the implementer's words");
        expect(reader).toContain(`Fixes apache/skywalking#${ISSUE}`);
      });

      it("leaves the reader's assignment as it was when the operator answered nothing", () => {
        const { jobs } = simulate({});
        expect(assignment(readerJobs(jobs)[0])).not.toContain("standing instructions");
      });

      it("sends a miss on the body alone back as a body-only correction, with the corrections spent: no reentry, no supervisor, no correction counted, and the run delivers", () => {
        const { decision, decisions, jobs } = simulate({ ...base, acceptances: [BODY_MISS, MET], corrections: 0, graphReenters: { maxReentries: 0 } });
        expect(decision.action, JSON.stringify(decision.action).slice(0, 500)).toMatchObject({ type: "stop", stop: { reason: "complete", outcome: "delivered", delivery: { commit: "cafe2000000" } } });
        expect(decisions.some((d) => d.action.type === "supervise")).toBe(false);
        expect(deliveryReentries(decisions)).toHaveLength(0);
        const [, , correction] = worksOf(jobs);
        expect(correction).toMatchObject({ jobId: "implementer", tag: "body-correction" });
        const text = assignment(correction);
        expect(text).toContain("do not change any file");
        expect(text).toContain("Missing from the body: the body's Summary does not say it");
        expect(text).toContain(`Answer (maintainer): ${ANSWER}`);
        // The body is delivered again over the run's own branch and read again: a new commit, a new read.
        expect(delivers(jobs)).toHaveLength(2);
        expect(readerJobs(jobs).map((j) => j.tag)).toEqual(["acceptance:cafe1000000", "acceptance:cafe2000000"]);
        // The corrections the run counts were not spent by it.
        const counts = decisions.map((d) => (d.privateState === undefined ? undefined : (JSON.parse(d.privateState) as { corrections?: number }).corrections)).filter((n) => n !== undefined);
        expect(Math.max(...(counts as number[]))).toBe(0);
        // The delivered body carries the sentence the answer asked for.
        const second = delivers(jobs)[1]!.input as { commands: Array<{ argv: string[] }> };
        expect(second.commands[0]!.argv.join("\n")).toContain(SENTENCE);
        expect((delivers(jobs)[0]!.input as { commands: Array<{ argv: string[] }> }).commands[0]!.argv.join("\n")).not.toContain(SENTENCE);
      });

      it("is bounded by its own cap, not the reentry cap: a body that never satisfies the reader reaches the supervisor after two corrections", () => {
        const { decision, jobs } = simulate({ ...base, implement: [ask(QUESTION), PLAN, withSentence, withSentence], unchangedWork: [3, 4], acceptances: [BODY_MISS], graphReenters: { maxReentries: 0 } });
        expect(worksOf(jobs).filter((j) => j.tag === "body-correction")).toHaveLength(2);
        expect(decision.action).toMatchObject({ type: "supervise" });
      });

      it("does not count a body-only correction against the review reentry cap: a later miss in the change still reenters Fix", () => {
        const { decisions, jobs } = simulate({ ...base, implement: [ask(QUESTION), PLAN, withSentence, PLAN], unchangedWork: [3], acceptances: [BODY_MISS, CODE_MISS, MET], graphReenters: { maxReentries: 1 } });
        expect(worksOf(jobs).filter((j) => j.tag === "body-correction")).toHaveLength(1);
        expect(deliveryReentries(decisions)).toHaveLength(1);
        expect(decisions.some((d) => d.action.type === "supervise")).toBe(false);
      });

      it("shows the reader the whole body, built again from the record, when the report keeps only its end", () => {
        const { jobs } = simulate({ ...base, implement: [ask(QUESTION), PLAN], truncatedReports: true });
        const reader = assignment(readerJobs(jobs)[0]);
        expect(reader).toContain("## Summary");
        expect(reader).toContain("## Test plan");
        expect(reader).not.toContain("the standard sections");
      });

      it("sends a miss in the change, or in the change and the body, back to Fix as a reentry, as before", () => {
        for (const miss of [CODE_MISS, { output: { items: [...(BODY_MISS.output.items), ...(CODE_MISS.output.items)] } }]) {
          const { decisions, jobs } = simulate({ ...base, implement: [ask(QUESTION), PLAN, PLAN], unchangedWork: [], acceptances: [miss, MET], graphReenters: {} });
          expect(deliveryReentries(decisions)).toHaveLength(1);
          expect(worksOf(jobs).some((j) => j.tag === "body-correction")).toBe(false);
        }
      });
    });

    it("does not take a verdict without its evidence", () => {
      const run = simulate({ acceptances: [{ output: { items: [{ requirement: "r", verdict: "not-met", evidence: " " }] } }] });
      expect(run.decision.action).toMatchObject({ type: "supervise" });
    });
  });

  describe("the release note section (pullRequest.releaseNote, 0.44.0)", () => {
    const NOTED = { ...BANYANDB, pullRequest: { ...PULL_REQUEST, releaseNote: RELEASE_NOTE } };
    const NOTE = "Backups longer than five minutes are no longer reported as timed out.";
    const WITH: DecisionRecord = { ...PLAN, releaseNote: NOTE };
    const SECTION = `### Release note\n\n${NOTE}\n\n`;
    const stopOf = (decision: GraphDecision) => (decision.action as unknown as { stop: { reason: string; blocker: string; outcome?: string } }).stop;
    const bodies = (jobs: JobSpec[]) => delivers(jobs).map((j) => (j.input as { commands: Array<{ argv: string[] }> }).commands[0]!.argv).map((argv) => argv.slice(7 + Number(argv[6])).join(""));
    const opened = (jobs: JobSpec[]) => jobs.filter((j) => j.executor?.id === "graphloom.github/create-pull").map((j) => (j.input as { body: string }).body);

    it("is delivered from the implementer's record with no further job, and the run's result says it", () => {
      const run = simulate({ profile: NOTED, implement: [WITH] });
      expect(stopOf(run.decision)).toMatchObject({ reason: "complete", outcome: "delivered", blocker: `acceptance: 1 met; release note: ${NOTE}` });
      expect(bodies(run.jobs)[0]).toContain(SECTION);
      expect(run.jobs).toHaveLength(simulate({}).jobs.length);
      const [work] = run.jobs.filter((j) => j.purpose === "work");
      expect(assignment(work)).toContain('- releaseNote: the "Release note" section of the pull request');
      // The commit message says what the change does; the note is the pull request's alone.
      expect(deliverArgs(run.jobs).message).not.toContain(NOTE);
    });

    it("never stops a finished fix for a missing or unusable note: the section is left out and the result says why", () => {
      for (const [record, why] of [[PLAN, "gives no release note"], [{ ...PLAN, releaseNote: "Fix it.\n## Tests" }, "more than plain lines"], [{ ...PLAN, releaseNote: 7 }, "is not text"]] as const) {
        const { decision, decisions, jobs } = simulate({ profile: NOTED, implement: [record] });
        expect(stopOf(decision)).toMatchObject({ reason: "complete", outcome: "delivered" });
        expect(stopOf(decision).blocker).toContain('the pull request body has no "Release note" section, so release tooling may use the pull request\'s title instead: ');
        expect(stopOf(decision).blocker).toContain(why);
        expect(bodies(jobs)[0]).not.toContain("### Release note");
        expect(decisions.some((d) => d.action.type === "supervise" || d.action.type === "reenter")).toBe(false);
      }
    });

    it("fails the delivery check when the written body lost or changed the section, and delivers again", () => {
      for (const damage of [(body: string) => body.replace(SECTION, ""), (body: string) => body.replace(NOTE, "Backups are faster."), (body: string) => body.replace(SECTION, `<!-- ${SECTION} -->`)]) {
        const { decision, decisions, jobs } = simulate({ profile: NOTED, implement: [WITH], graphReenters: {}, deliveryReports: [damage, undefined] });
        expect(reentries(decisions)).toHaveLength(1);
        expect(reentries(decisions)[0]!.reason).toContain(`the pull request body does not carry its "Release note" section as the decision record gives it: ${NOTE}`);
        expect(assignment(jobs.filter((j) => j.purpose === "work")[1])).toContain('does not carry its "Release note" section');
        expect(delivers(jobs)).toHaveLength(2);
        expect(stopOf(decision)).toMatchObject({ reason: "complete", outcome: "delivered" });
      }
    });

    it("checks the whole body when the report keeps only its end", () => {
      const { decision, jobs } = simulate({ profile: NOTED, implement: [WITH], truncatedReports: true });
      expect(delivers(jobs)).toHaveLength(1);
      expect(stopOf(decision).blocker).toContain(`release note: ${NOTE}`);
    });

    it("tells a body-only correction to keep the note, and says so when it was changed or dropped", () => {
      const MISS = { output: { items: [{ requirement: "The body names the metric.", verdict: "not-met", about: "body", evidence: "it does not" }] } };
      for (const [releaseNote, said] of [["Backups are faster.", "release note: Backups are faster."], [undefined, 'no "Release note" section']] as const) {
        const { releaseNote: _dropped, ...rest } = WITH;
        const again = { ...rest, change: "The metric stays.", ...(releaseNote !== undefined ? { releaseNote } : {}) } as DecisionRecord;
        const { decision, jobs } = simulate({ profile: NOTED, implement: [WITH, again], unchangedWork: [2], acceptances: [MISS, MET], graphReenters: { maxReentries: 0 } });
        const correction = jobs.find((j) => j.tag === "body-correction");
        expect(assignment(correction)).toContain('The body\'s "Release note" section is your record\'s `releaseNote`: give it again too, unchanged unless an item below is about it.');
        expect(bodies(jobs)).toHaveLength(2);
        expect(stopOf(decision).blocker).toContain(said);
      }
    });

    it("opens the pull request with the section it checked, and says when a later delivery left the open one behind", () => {
      const OPEN = { ...NOTED, delivery: { openPullRequest: true } };
      const run = simulate({ profile: OPEN, implement: [WITH] });
      expect(opened(run.jobs)).toEqual(bodies(run.jobs));
      expect(stopOf(run.decision).blocker).toMatch(/; opened https:\S+; release note: Backups longer than five minutes are no longer reported as timed out\.$/);
      const kept = simulate({ profile: OPEN, implement: [WITH, WITH], reenterAfterOpen: true, steps: 400 });
      expect(stopOf(kept.decision).blocker).not.toContain("update the open pull request");
      const moved = simulate({ profile: OPEN, implement: [WITH, { ...WITH, releaseNote: "Backups are faster." }], reenterAfterOpen: true, steps: 400 });
      expect(opened(moved.jobs)).toHaveLength(1);
      expect(stopOf(moved.decision).blocker).toContain(`update the open pull request's description, whose "Release note" section is an earlier one (${NOTE}); release note: Backups are faster.`);
    });
  });
});

describe("a fresh implementer session on a long run (0.41.0)", () => {
  const LINT = { lint: { exitCode: 2, stderr: "scheduler.go:12: unused variable" } };
  const implementers = (jobs: JobSpec[]) => jobs.filter((j) => j.jobId === "implementer");
  const works = (jobs: JobSpec[]) => implementers(jobs).filter((j) => j.purpose === "work");
  /** Each dispatched job's operation and decision reason, as the simulation named them (op-<step>). */
  const dispatched = (decisions: GraphDecision[]) =>
    new Map(decisions.flatMap((d, i) => (d.action.type === "dispatch" ? [[d.action.job, { op: `op-${i}`, reason: d.reason }] as const] : [])));
  const FRESH = "You start a fresh session: GraphLoom ended the implementer's session";

  it("continues below the bounds and, once the continued session ran two hours, starts fresh with the hand-off and says why", () => {
    const { decision, decisions, jobs } = simulate({ agentMinutes: 70, candidate: [LINT, LINT, {}] });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const ops = dispatched(decisions);
    const [plan, ...rest] = implementers(jobs);
    const [first, second, third] = works(jobs);
    expect(rest).toEqual([first, second, third]);
    // The plan ran 70 minutes: the first implement pass continues it.
    expect(first!.continueFrom).toBe(ops.get(plan!)!.op);
    expect(assignment(first)).not.toContain(FRESH);
    // Plan and first pass ran 140 minutes, past the default 120: the correction starts a fresh session.
    expect(second!.continueFrom).toBeUndefined();
    expect(ops.get(second!)!.reason).toBe(
      "correct the change with the failing evidence; fresh implementer session: the continued session ran 140 min over 1 continuation(s); bounds: 120 min or 6 continuations; handing off the decision record, the plan, the open findings and the worktree's change",
    );
    // The hand-off: why, the change against the base, the last report, the issue snapshot; and everything a pass always gets.
    const handed = assignment(second);
    expect(handed).toContain(`${FRESH} (the continued session ran 140 min over 1 continuation(s)`);
    expect(handed).toContain("on top of the base commit base-sha. It changes these files:\n  - CHANGES.md\n  - pkg/timestamp/scheduler.go\n  - pkg/timestamp/scheduler_test.go");
    expect(handed).toContain("Run `git status --short` and `git diff HEAD` first");
    expect(handed).toContain(`- Your predecessor's last report (its own words, unverified): (implement pass, status ready) ${PLAN.summary}`);
    // The governing context is the same for the continued passes before and after it (#617).
    const governing = (job: JobSpec | undefined) => /The issue as the run pinned it[\s\S]*?(?=\n\nImplement the fix for)/.exec(assignment(job))?.[0];
    expect(governing(second)).toContain("It should not be an error.");
    expect(governing(first)).toBe(governing(second));
    expect(governing(third)).toBe(governing(second));
    expect(handed).toContain(`The operator's request for this run (it may add answers in a Decisions: block; the issue stays the authority):\nFix apache/skywalking#${ISSUE}.`);
    expect(handed).toContain("scheduler.go:12: unused variable");
    expect(handed).toContain(`"productionCaller": "${PLAN.productionCaller}"`);
    // The fresh session is then continued as before: the bounds start over with it.
    expect(third!.continueFrom).toBe(ops.get(second!)!.op);
    expect(assignment(third)).not.toContain(FRESH);
    expect(ops.get(third!)!.reason).not.toContain("fresh implementer session");
  });

  it("starts fresh at the continuation bound when the controller records no times", () => {
    const profile = { ...BANYANDB, implementer: { freshSession: { afterContinuations: 2 } } };
    const { decisions, jobs } = simulate({ profile, candidate: [LINT, LINT, LINT, {}] });
    const ops = dispatched(decisions);
    const [plan, first, second, third] = implementers(jobs);
    expect(first!.continueFrom).toBe(ops.get(plan!)!.op);
    expect(second!.continueFrom).toBe(ops.get(first!)!.op);
    expect(third!.continueFrom).toBeUndefined();
    expect(ops.get(third!)!.reason).toContain("fresh implementer session: the continued session ran over 2 continuation(s) (its agent time is not recorded); bounds: 120 min or 2 continuations");
  });

  it("never starts fresh on a short run, nor when the profile turns it off", () => {
    const short = simulate({ agentMinutes: 15, candidate: [LINT, LINT, {}] });
    const off = simulate({ agentMinutes: 70, candidate: [LINT, LINT, {}], profile: { ...BANYANDB, implementer: { freshSession: false } } });
    for (const { decision, decisions, jobs } of [short, off]) {
      expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
      const ops = dispatched(decisions);
      const all = implementers(jobs);
      all.slice(1).forEach((j, i) => expect(j.continueFrom).toBe(ops.get(all[i]!)!.op));
      expect(decisions.some((d) => d.reason.includes("fresh implementer session"))).toBe(false);
    }
  });

  it("after a timed-out pass, keeps the session below the bounds and starts fresh past them, saying the last turn gave no result", () => {
    const kept = simulate({ agentMinutes: 20, timedOutWork: [0] });
    expect(kept.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const keptOps = dispatched(kept.decisions);
    const [timedOut, retry] = works(kept.jobs);
    // Its work in progress is in that session: the retry continues it.
    expect(retry!.continueFrom).toBe(keptOps.get(timedOut!)!.op);
    expect(keptOps.get(retry!)!.reason).toBe("retry the implementation");

    const fresh = simulate({ agentMinutes: 70, timedOutWork: [0] });
    expect(fresh.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const freshOps = dispatched(fresh.decisions);
    const [, again] = works(fresh.jobs);
    expect(again!.continueFrom).toBeUndefined();
    expect(freshOps.get(again!)!.reason).toContain("retry the implementation; fresh implementer session: the continued session ran 140 min over 1 continuation(s)");
    expect(assignment(again)).toContain("- Its last turn ended without a result (agent job timed out after 3600000 ms): its unfinished edits, if any, are in the worktree; check what is done before you go on.");
  });

  it("continues the fresh session across a resume, never the chain it replaced", () => {
    const { decision, decisions, jobs } = simulate({ agentMinutes: 70, candidate: [LINT, LINT, LINT, {}], resumeAfterCandidate: 2 });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const ops = dispatched(decisions);
    const [, second, third] = works(jobs);
    expect(second!.continueFrom).toBeUndefined();
    // After the resume (a new generation) the next pass continues the fresh session the earlier generation started.
    expect(third!.continueFrom).toBe(ops.get(second!)!.op);
    expect(ops.get(third!)!.reason).not.toContain("fresh implementer session");
  });

  it("asks a fresh session to confirm its decision record after a supervisor's repair, with the hand-off", () => {
    const { decision, decisions, jobs } = simulate({ agentMinutes: 130, supervisorRepairBeforeChecks: true, corrections: 0 });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const [, confirm] = works(jobs);
    expect(confirm!.continueFrom).toBeUndefined();
    expect(assignment(confirm)).toContain("Recovery work changed the files after your last decision record");
    expect(assignment(confirm)).toContain(FRESH);
    expect(dispatched(decisions).get(confirm!)!.reason).toContain("ask the implementer to confirm or update its decision record: recovery work changed the change after it; fresh implementer session");
  });
});

describe("acceptance coverage on a record recovery work gave (0.41.1, live run hub-a48bc99c)", () => {
  const SRC = "pkg/timestamp/scheduler.go";
  const SRC_TEST = "pkg/timestamp/scheduler_test.go";
  const ITEMS = [
    { id: "A1", text: "A running action is not reported as timed out." },
    { id: "A2", text: "The action's real outcome is logged when it ends." },
    { id: "A3", text: "A cancelled action stops waiting." },
  ];
  const PLANNED: DecisionRecord = { ...PLAN, acceptance: ITEMS };
  const COVERED: DecisionRecord = {
    ...PLANNED,
    coverage: [
      { id: "A1", files: [SRC], tests: [{ file: SRC_TEST, name: TEST }] },
      { id: "A2", files: [SRC], tests: [{ file: SRC_TEST, name: "TestSchedulerLogsOutcome" }] },
      { id: "A3", files: [SRC], tests: [{ file: SRC_TEST, name: "TestSchedulerStopsOnCancel" }] },
    ],
  };
  const FILES = { [SRC]: "package timestamp\n", [SRC_TEST]: `package timestamp\n\nfunc ${TEST}(t *testing.T) {}\nfunc TestSchedulerLogsOutcome(t *testing.T) {}\nfunc TestSchedulerStopsOnCancel(t *testing.T) {}\n` };
  const LINT = { lint: { exitCode: 2, stderr: "scheduler.go:12: unused variable" } };
  // The supervisor's records: a decision record's fields, never the acceptance list or the coverage (op-111, op-137, op-150).
  const { test: _test, productionCaller: _caller, title: _title, ...bare } = PLAN;
  const SUPERVISOR = [bare, PLAN, PLAN];
  const RESTATE = "ask the implementer to restate its decision record with the acceptance coverage for the current change";
  const works = (jobs: JobSpec[]) => jobs.filter((j) => j.jobId === "implementer" && j.purpose === "work");
  const corrections = (decision: GraphDecision) => (JSON.parse(decision.privateState!) as { corrections: number }).corrections;
  /** Two corrections spent on failing lint, the implementer's third record covers A1–A3, then the supervisor's records land. */
  const live = (over: Partial<Scenario> = {}) =>
    simulate({ plans: [PLANNED], implement: [COVERED, COVERED, COVERED, COVERED], candidate: [LINT, LINT, {}], files: FILES, unchangedWork: [4], supervisorRecords: [{ afterWork: 3, outputs: SUPERVISOR, contract: true }], ...over });

  it("asks the implementer to restate its record, spending no correction, and a complete restatement goes on to validation", () => {
    const { decision, decisions, jobs } = live();
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const work = works(jobs);
    expect(work).toHaveLength(4);
    const restate = work[3]!;
    // The implementer's own job, under its contract, continuing its own session.
    expect(restate).toMatchObject({ jobId: "implementer", stageId: "fix", purpose: "work", resultSchema: "decision-record-v2" });
    expect(restate.continueFrom).toBeDefined();
    const at = decisions.findIndex((d) => d.action.type === "dispatch" && d.action.job === restate);
    expect(decisions[at]!.reason).toContain(RESTATE);
    // The corrections were spent (2), and the restatement spent none.
    expect(corrections(decisions[at - 1]!)).toBe(2);
    expect(corrections(decisions[at]!)).toBe(2);
    const text = assignment(restate);
    expect(text).toContain("Recovery work (a supervisor's job, not yours) gave the latest decision record for the change");
    expect(text).toContain("A1 (A running action is not reported as timed out.) has no entry in the record's coverage");
    expect(text).toContain("A3 (A cancelled action stops waiting.) has no entry in the record's coverage");
    expect(text).toContain("Change no file: this asks for the record, not for code.");
    expect(text).toContain(`Your own last record gave this coverage, perhaps for an earlier version of the change; check each entry against the change as it is: A1: files ${SRC}; tests ${SRC_TEST}: ${TEST}`);
    // It came after the graph's own checks on the supervisor's candidate (the cheap checks with GREEN, RED on base, then
    // the full checks: op-215 and op-217 of the live run), and never went to the supervisor.
    const checks = jobs.filter((j) => j.stageId === "fix" && j.purpose === "check" && j.checkout !== undefined && jobs.indexOf(j) > jobs.indexOf(work[2]!));
    expect(checks.map((j) => j.instruction)).toEqual(["Cheap candidate checks", "RED check", "Full candidate checks"]);
    expect(jobs.indexOf(restate)).toBeGreaterThan(jobs.indexOf(checks.at(-1)!));
    expect(decisions.some((d) => d.action.type === "supervise")).toBe(false);
    // Then code review ran on the restated record.
    expect(jobs.indexOf(passesOf(jobs)[0]!)).toBeGreaterThan(jobs.indexOf(restate));
  });

  it("still asks when the restatement's assignment is written to files first: the mark waits for the job itself", () => {
    // A supervisor record too long for the assignment: the record is spilled to a file the graph writes before the job.
    const long: DecisionRecord = { ...PLAN, summary: `The supervisor's report. ${"s".repeat(80_000)}` };
    const { decision, decisions, jobs } = live({ supervisorRecords: [{ afterWork: 3, outputs: [bare, PLAN, long], contract: true }] });
    expect(decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const restate = works(jobs)[3]!;
    expect(assignment(restate)).toContain("Recovery work (a supervisor's job, not yours)");
    const at = decisions.findIndex((d) => d.action.type === "dispatch" && d.action.job === restate);
    // The files were written by the decision before, which did not yet mark the candidate.
    const write = decisions[at - 1]!;
    expect(write.action.type === "dispatch" && write.action.job.instruction).toBe("Write the files an agent's assignment points to");
    expect(JSON.parse(write.privateState!)).not.toHaveProperty("coverageRestated");
    expect(decisions[at]!.reason).toContain(RESTATE);
    expect(corrections(decisions[at]!)).toBe(2);
  });

  it("asks the same for free-form supervisor records, with or without their sessions listed", () => {
    for (const shape of [{ contract: false }, { contract: false, unlisted: true }]) {
      const { decision, decisions, jobs } = live({ supervisorRecords: [{ afterWork: 3, outputs: SUPERVISOR, ...shape }] });
      expect(decision.action, JSON.stringify(shape)).toMatchObject({ type: "stop", stop: { reason: "complete" } });
      expect(works(jobs)).toHaveLength(4);
      expect(decisions.filter((d) => d.reason.includes(RESTATE))).toHaveLength(1);
    }
  });

  it("tells the supervisor's records by their origin, with or without the sessions listed (0.41.3)", () => {
    for (const unlisted of [false, true]) {
      for (const contract of [true, false]) {
        const { decision, decisions, jobs } = live({ origins: true, supervisorRecords: [{ afterWork: 3, outputs: SUPERVISOR, contract, unlisted }] });
        const shape = JSON.stringify({ unlisted, contract });
        expect(decision.action, shape).toMatchObject({ type: "stop", stop: { reason: "complete" } });
        expect(works(jobs), shape).toHaveLength(4);
        expect(decisions.filter((d) => d.reason.includes(RESTATE)), shape).toHaveLength(1);
      }
    }
  });

  // Supervisor evidence on every state the readers ran on (#539): the supervisor's work job returning the contract's
  // schema, a check it composed, a recheck of a graph job; after the graph's own evidence and in its place; stamped
  // with its origin and not. The graph ignores it or asks the implementer to restate. Not run when the bundle is
  // copied alone (a repair qualification's tree has no testkit beside it).
  describe.skipIf(!supervisorEvidence)("supervisor evidence (#539)", () => {
    // The supervisor's own records seldom carry what the graph asks of the implementer's: no acceptance list, no coverage.
    const withoutCoverage = (record: EvidenceRecord): EvidenceRecord => {
      const payload = record.payload as { codingAgent?: { output?: Record<string, unknown> } };
      const output = payload.codingAgent?.output;
      if (output === null || typeof output !== "object") return record;
      const { acceptance: _a, coverage: _c, ...rest } = output;
      return { ...record, payload: { ...payload, codingAgent: { ...payload.codingAgent, output: rest } } };
    };
    // A supervisor's recheck of a graph check is the controller's own rerun of it: its output stands in the graph's.
    // Later stages rely on the latest decision record of any work run, recovery's included, on purpose (validators.ts
    // latestImplementerRecord; `answeredAsImplementer` is what asks whether the implementer itself gave it): once Fix is
    // accepted, and for the three validators that read that record, a supervisor's record in the implementer's place counts.
    const RECORD_VALIDATORS = ["decisions-recorded", "red-reproduces", "green-passes"];
    const exempt = (variant: { kind: string; mode: string }, reader: { validatorId: string } | { view: RunView }): string | undefined => {
      if (variant.kind === "recheck" && variant.mode === "replaced") return "a supervisor's recheck of a graph check is the controller's own rerun of it";
      if (variant.kind !== "work" || variant.mode !== "replaced") return undefined;
      const settled = "view" in reader ? reader.view.receipts.some((r) => r.stageId === "fix" && r.valid) : RECORD_VALIDATORS.includes(reader.validatorId);
      return settled ? "later stages rely on the latest decision record of any work run on purpose" : undefined;
    };
    const options = { reshape: withoutCoverage, exempt };
    const scenarios: Array<[string, () => Partial<Scenario>]> = [
      ["the corrections spent and the implementer's record covering", () => ({ plans: [PLANNED], implement: [COVERED, COVERED, COVERED, COVERED], candidate: [LINT, LINT, {}], files: FILES, unchangedWork: [4] })],
      ["one correction for the coverage", () => ({ plans: [PLANNED], implement: [PLANNED, COVERED], files: FILES })],
    ];
    for (const [name, make] of scenarios) {
      it(`the decide step and the validators ignore it, or ask the implementer to restate: ${name}`, () => {
        const capture: NonNullable<Scenario["capture"]> = { views: [], validations: [] };
        simulate({ ...make(), capture });
        expect(capture.views.length).toBeGreaterThan(5);
        const report = supervisorEvidence!.checkCapturedReads(capture, { advance: advanceFix, validatorById }, options);
        expect(report.checked).toBeGreaterThan(50);
        expect([...new Set(report.violations.map((v) => v.replace(/^(view|validation) \d+ /, "$1 ").slice(0, 230)))]).toEqual([]);
      });
    }
  });

  it("trusts the origin over the sessions: a record stamped as the graph's own implementer job is not asked about", () => {
    // Stamped records of the implementer's job; the sessions list it too.
    const { decisions } = simulate({ plans: [PLANNED], implement: [PLANNED, COVERED], files: FILES, origins: true });
    expect(decisions.some((d) => d.reason.includes(RESTATE))).toBe(false);
  });

  it("takes the old path when the restated record still lacks the coverage: the supervisor, after the spent corrections", () => {
    const { decision, decisions, jobs } = live({ implement: [COVERED, COVERED, COVERED, PLANNED] });
    expect(decision.action.type).toBe("supervise");
    expect(decision.reason).toContain("hand the unresolved acceptance coverage to the supervisor");
    expect(works(jobs)).toHaveLength(4);
    expect(decisions.filter((d) => d.reason.includes(RESTATE))).toHaveLength(1);
    expect(passesOf(jobs)).toHaveLength(0);
  });

  it("asks once per candidate: a supervisor's record on the same candidate after the restatement takes the old path", () => {
    const { decision, decisions, jobs } = live({
      implement: [COVERED, COVERED, COVERED, PLANNED],
      supervisorRecords: [
        { afterWork: 3, outputs: SUPERVISOR, contract: true },
        { afterWork: 4, outputs: [PLAN], contract: true, keepCandidate: true },
      ],
    });
    expect(decision.action.type).toBe("supervise");
    expect(decision.reason).toContain("hand the unresolved acceptance coverage to the supervisor");
    expect(works(jobs)).toHaveLength(4);
    expect(decisions.filter((d) => d.reason.includes(RESTATE))).toHaveLength(1);
  });

  it("keeps the correction for the implementer's own record without coverage, and the supervisor once they are spent", () => {
    const { decision, decisions, jobs } = simulate({ plans: [PLANNED], implement: [PLANNED, PLANNED, PLANNED], candidate: [LINT, LINT, {}], files: FILES });
    expect(decision.action.type).toBe("supervise");
    expect(decision.reason).toContain("hand the unresolved acceptance coverage to the supervisor");
    expect(works(jobs)).toHaveLength(3);
    expect(decisions.some((d) => d.reason.includes(RESTATE))).toBe(false);
    // With a correction left, the gap is a correction like any other.
    const spare = simulate({ plans: [PLANNED], implement: [PLANNED, COVERED], files: FILES });
    expect(spare.decision.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(spare.decisions.some((d) => d.reason.includes(RESTATE))).toBe(false);
    expect(assignment(works(spare.jobs)[1])).toContain("acceptance-coverage");
  });

  it("counts a coverage correction whose assignment is written to files once (0.41.2)", () => {
    // The implementer's own records lack the coverage, and each is too long for the assignment: every correction spills.
    const long: DecisionRecord = { ...PLANNED, summary: `The implementer's report. ${"s".repeat(80_000)}` };
    const { decision, decisions, jobs } = simulate({ plans: [PLANNED], implement: [long, long, long], files: FILES });
    expect(decision.action.type).toBe("supervise");
    expect(decision.reason).toContain("hand the unresolved acceptance coverage to the supervisor");
    expect((decision.action as { supervise: { reason: string } }).supervise.reason).toContain("after 2 corrections");
    // Two real corrections, so three implementer passes, each correction counted once, with its own job.
    expect(works(jobs)).toHaveLength(3);
    const sent = decisions.filter((d) => d.action.type === "dispatch" && d.action.job.jobId === "implementer" && d.reason.includes("the acceptance items are not all covered"));
    expect(sent.map(corrections)).toEqual([1, 2]);
    for (const d of sent) {
      const write = decisions[decisions.indexOf(d) - 1]!;
      expect(write.action.type === "dispatch" && write.action.job.instruction).toBe(SPILL_WRITE);
      expect(corrections(write)).toBe(corrections(d) - 1);
    }
  });
});

describe("a correction whose assignment is written to files first (0.41.2)", () => {
  const failing = { build: { exitCode: 1, stderr: "undefined: x" } };
  // A decision record too long for the assignment: every correction after the first pass spills it to a file.
  const LONG: DecisionRecord = { ...PLAN, summary: `The implementer's report. ${"s".repeat(80_000)}` };
  const CORRECT = "correct the change with the failing evidence";
  const works = (jobs: JobSpec[]) => jobs.filter((j) => j.jobId === "implementer" && j.purpose === "work");
  const corrections = (d: GraphDecision) => (JSON.parse(d.privateState!) as { corrections: number }).corrections;
  const isWrite = (d: GraphDecision) => d.action.type === "dispatch" && d.action.job.instruction === SPILL_WRITE;
  const corrected = (decisions: GraphDecision[]) => decisions.filter((d) => d.action.type === "dispatch" && d.action.job.jobId === "implementer" && d.reason.startsWith(CORRECT));

  it("counts exactly one correction per corrected pass, and the supervisor only after two", () => {
    const { decision, decisions, jobs } = simulate({ implement: [LONG, LONG, LONG], candidate: [failing, failing, failing] });
    expect(decision.action.type).toBe("supervise");
    expect((decision.action as { supervise: { reason: string } }).supervise.reason).toContain("Fix still fails after 2 corrections");
    expect(works(jobs)).toHaveLength(3);
    // Each correction's assignment was written to files first, by a decision that kept the count from before it.
    const sent = corrected(decisions);
    expect(sent.map(corrections)).toEqual([1, 2]);
    for (const d of sent) {
      const write = decisions[decisions.indexOf(d) - 1]!;
      expect(isWrite(write)).toBe(true);
      expect(write.reason).toContain(CORRECT);
      expect(corrections(write)).toBe(corrections(d) - 1);
      // The job itself points to the file the write put there.
      expect(assignment(d.action.type === "dispatch" ? d.action.job : undefined)).toContain(".graphloom/review/decision-record-");
    }
    // The count only ever rises with an implementer job dispatched.
    let count = 0;
    for (const d of decisions.filter((x) => x.privateState !== undefined)) {
      const next = corrections(d);
      if (next !== count) {
        expect(next).toBe(count + 1);
        expect(d.action.type === "dispatch" && d.action.job.jobId).toBe("implementer");
      }
      count = next;
    }
  });

  it("leaves a correction that fits inline as it was", () => {
    const { decision, decisions, jobs } = simulate({ candidate: [failing, failing, failing] });
    expect(decision.action.type).toBe("supervise");
    expect((decision.action as { supervise: { reason: string } }).supervise.reason).toContain("Fix still fails after 2 corrections");
    expect(works(jobs)).toHaveLength(3);
    expect(decisions.some(isWrite)).toBe(false);
    expect(corrected(decisions).map(corrections)).toEqual([1, 2]);
  });

  it("neither counts twice nor loses the count when the operator resumes between the write and the job", () => {
    // The resume makes the files stale (a new generation), so they are written again, and the failing check, which
    // failed before the resume, runs once more first: one more candidate round.
    const { decision, decisions, jobs } = simulate({ implement: [LONG, LONG, LONG], candidate: [failing, failing, failing, failing], resumeAfterSpill: 1 });
    expect(decision.action.type).toBe("supervise");
    expect((decision.action as { supervise: { reason: string } }).supervise.reason).toContain("Fix still fails after 2 corrections");
    expect(works(jobs)).toHaveLength(3);
    expect(corrected(decisions).map(corrections)).toEqual([1, 2]);
    // The first correction's files were written twice, in two generations, both times keeping the count at 0.
    const first = decisions.indexOf(corrected(decisions)[0]!);
    const writes = decisions.slice(0, first).filter(isWrite);
    expect(writes).toHaveLength(2);
    expect(writes.map(corrections)).toEqual([0, 0]);
  });

  it("neither counts twice nor loses the count when the controller dies between the write and the job", () => {
    // The restart is a resume: the check that failed before it runs once more, then the lost write, then the job.
    const { decision, decisions, jobs } = simulate({ implement: [LONG, LONG, LONG], candidate: [failing, failing, failing, failing], crashAfterSpill: 1 });
    expect(decision.action.type).toBe("supervise");
    expect((decision.action as { supervise: { reason: string } }).supervise.reason).toContain("Fix still fails after 2 corrections");
    expect(works(jobs)).toHaveLength(3);
    expect(corrected(decisions).map(corrections)).toEqual([1, 2]);
    const first = decisions.indexOf(corrected(decisions)[0]!);
    const writes = decisions.slice(0, first).filter(isWrite);
    expect(writes).toHaveLength(2);
    expect(writes.map(corrections)).toEqual([0, 0]);
    expect(writes[1]!.action).toEqual(writes[0]!.action);
    const between = decisions.slice(decisions.indexOf(writes[0]!) + 1, decisions.indexOf(writes[1]!));
    expect(between.map((d) => d.reason)).toEqual([expect.stringContaining("checks again: they failed before the operator's resume")]);
    expect(between.map(corrections)).toEqual([0]);
  });
});

// The rule of design-typescript-core.md, "Writing plugins: counting per-run limits", for every path of Fix that counts a
// correction the simulation reaches (a failing check, a revert patch, the acceptance coverage; the pinned regression test's
// correction, in arbitrate.test.ts's simulation, is covered by the static check below alone): through a spill (the assignment is written to files first), a resume between the write and the job, and a
// crash between them. The simulation fails any decision that raises the counter without dispatching the agent job it counts.
describe("the paths that count a correction through the implementer, in this simulation, count it once (0.41.2, #542)", () => {
  const failing = { build: { exitCode: 1, stderr: "undefined: x" } };
  const LONG: DecisionRecord = { ...PLAN, summary: `The implementer's report. ${"s".repeat(80_000)}` };
  const build = { exitCode: 2, report: events({ ImportPath: "p [p.test]", Action: "build-fail" }) };
  const STALE: DecisionRecord = { ...LONG, revertPatch: "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n" };
  const SRC = "pkg/timestamp/scheduler.go";
  const SRC_TEST = "pkg/timestamp/scheduler_test.go";
  const ITEMS = [
    { id: "A1", text: "A running action is not reported as timed out." },
    { id: "A2", text: "The action's real outcome is logged when it ends." },
    { id: "A3", text: "A cancelled action stops waiting." },
  ];
  const PLANNED: DecisionRecord = { ...PLAN, acceptance: ITEMS };
  const FILES = { [SRC]: "package timestamp\n", [SRC_TEST]: `package timestamp\n\nfunc ${TEST}(t *testing.T) {}\nfunc TestSchedulerLogsOutcome(t *testing.T) {}\n` };
  const works = (jobs: JobSpec[]) => jobs.filter((j) => j.jobId === "implementer" && j.purpose === "work");
  const spills = (decisions: GraphDecision[]) => decisions.filter((d) => d.action.type === "dispatch" && d.action.job.instruction === SPILL_WRITE);
  const raised = (decisions: GraphDecision[]) => decisions.filter((d) => d.privateState !== undefined).map((d) => counterOf(d.privateState)).filter((n, i, all) => n !== (all[i - 1] ?? 0));

  // A check that failed before a resume runs once more after it, so a resumed run takes one more candidate round.
  const paths: Array<[string, (more: number) => Scenario]> = [
    ["a failing check", (more) => ({ implement: [LONG, LONG, LONG], candidate: Array<typeof failing>(3 + more).fill(failing) })],
    ["a revert patch RED needs", () => ({ implement: [undefined, STALE, STALE, STALE], red: build, revertApplies: () => false })],
    ["the acceptance coverage", () => ({ plans: [PLANNED], implement: [LONG, LONG, LONG], files: FILES })],
  ];

  for (const [name, scenario] of paths) {
    describe(name, () => {
      const baseOf = () => simulate({ ...scenario(0) });
      it("spills, and counts each correction once, with its own job", () => {
        const base = baseOf();
        expect(spills(base.decisions).length).toBeGreaterThan(0);
        expect(raised(base.decisions).length).toBeGreaterThan(0);
        expect(raised(base.decisions).every((n, i) => n === i + 1)).toBe(true);
        // The corrections the run spent are the implementer passes after the first.
        expect(works(base.jobs)).toHaveLength(raised(base.decisions).length + 1);
      });
      for (const [kind, over] of [["resume", { resumeAfterSpill: 1 }], ["crash", { crashAfterSpill: 1 }]] as const) {
        it(`counts once when the run ${kind === "resume" ? "is resumed" : "crashes"} between the write and the job`, () => {
          const base = baseOf();
          const sim = simulate({ ...scenario(2), ...over });
          expect(spills(sim.decisions).length).toBeGreaterThan(0);
          // Each correction is counted by its own job, once, one by one.
          expect(raised(sim.decisions).every((n, i) => n === i + 1)).toBe(true);
          expect(raised(sim.decisions)).toEqual(raised(base.decisions));
          expect(works(sim.jobs)).toHaveLength(works(base.jobs).length);
          expect(sim.decision.action.type).toBe(base.decision.action.type);
        });
      }
    });
  }

  it("keeps every increment of a counter inside the one place a spill is written (static)", () => {
    // A `{ ...state, corrections/coverageRestated }` literal is a dispatch's own bookkeeping: it must be the state argument of
    // implementer()/dispatchAgent(), which commit it only with the agent job, never of a withPrivate() that a preparatory step makes.
    const source = readFileSyncNode(path.join(PLUGIN_ROOT, "src", "graph.ts"), "utf8").split("\n");
    const counted = source.flatMap((line, i) => (/\{ \.\.\.state, (corrections|coverageRestated)\b/.test(line) ? [i] : []));
    expect(counted.length).toBeGreaterThan(3);
    for (const at of counted) {
      let owner: string | undefined;
      for (let i = at; i >= Math.max(0, at - 14) && owner === undefined; i -= 1) owner = /\b(implementer|dispatchAgent|withPrivate)\(/.exec(source[i]!)?.[1];
      expect(owner, `src/graph.ts:${at + 1}: ${source[at]}`).toMatch(/^(implementer|dispatchAgent)$/);
    }
  });
});
