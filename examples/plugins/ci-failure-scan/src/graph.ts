// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import {
  dispatch,
  dispatchBatch,
  executorFailureOf,
  isStaleFailure,
  jsonSchemaProblem,
  stop,
  supervise,
  validate,
  type EvidenceRecord,
  type ExecutorPin,
  type GraphDecision,
  type GraphDefinition,
  type GraphPlugin,
  type JobSpec,
  type RunView,
  type ValidationResult,
} from "@graphloom/sdk";
import {
  ANALYZE_STAGE,
  ANALYZED_OUTCOME,
  COVERED_OUTCOME,
  COVERED_READS,
  COVERED_STAGE,
  DELIVER_STAGE,
  FIX_CONTRACT,
  FIX_STAGE,
  PROPOSED_OUTCOME,
  REQUIREMENT_COVERAGE,
  REQUIREMENT_DELIVERY,
  REQUIREMENT_FIX,
  REQUIREMENT_REVIEW,
  REVIEW_CONTRACT,
  REVIEW_STAGE,
  UNFIXED_OUTCOME,
  CLUSTER_STAGE,
  CODING_AGENT,
  COMMAND,
  REQUIREMENT_ROOT_CAUSE,
  ROOT_CAUSE_CONTRACT,
  EXTRACT_STAGE,
  GRAPH_ID,
  GRAPH_VERSION,
  LIST_PULL_FILES,
  locateCommandId,
  pullSkipCommandId,
  PUBLISH_REPORT,
  PUBLISH_BRANCH,
  CREATE_PULL,
  PUSH_GRANT,
  WRITE_GRANT,
  PRIVATE_STATE_SCHEMA,
  QUIET_OUTCOME,
  READ_EXECUTORS,
  READ_GRANT,
  REQUIREMENT_CLUSTERS,
  REQUIREMENT_EXCERPTS,
  REQUIREMENT_SUMMARY,
  REQUIREMENT_WINDOW,
  SCANNED_OUTCOME,
  SCAN_STAGE,
  STAGE_ORDER,
  SUMMARIZE_STAGE,
} from "./constants.js";
import { MAX_CANDIDATES_TRIED, agentJobId, agentServed, analysisLines, analysisOf, analysisOutcomeIsAnalyzed, citeCommand, finishedAnalyses, givenFor, ROOT_CAUSE_SCHEMA, type Analysis, type AnalysisView } from "./analyze.js";
import { publishState } from "./publish-pr.js";
import { LOCATE_SCRIPT } from "./repro.js";
import { BASE_SCRIPT, CHECK_SCRIPT, DELIVER_ID, DELIVER_SCRIPT, DIFF_ID, DIFF_SCRIPT, FIX_SCHEMA, MAX_DIFF_BYTES, REVIEW_SCHEMA, STATUS_ID, STATUS_SCRIPT, baseCheckId, branchOf, checkId, attemptLine, coverageCandidates, fixAssignment, fixContext, fixJobId, notesOf, proposalOf, reviewAssignment, reviewJobId, unfixedLine, type FixContext, type Note } from "./fix.js";
import { coverageLine, coverageState, establishedOf, type CoverageVerdict } from "./covered.js";
import { commandRuns, isObject } from "./evidence.js";
import { extractState } from "./extraction.js";
import { claimCommand, ledgerReadCommand, ledgerWriteCommand, recordCommand } from "./ledger.js";
import { loopCandidates } from "./loop.js";
import { ProfileError, parseProfile, type Profile } from "./profile.js";
import { listings, scanState, type PlannedRead } from "./scan.js";
import { histEntries, loadClustered, loadExtracted, loadScan, loadTask, ledgerEntries, recordedSummary, type Scanned, type Task } from "./run-data.js";
import { resultText } from "./summary.js";
import { pageStatus, planPage } from "./page.js";
import { clustersRecordedValidator, excerptsRecordedValidator, coverageRecordedValidator, deliveryWholeValidator, fixSettledValidator, reviewConvergedValidator, rootCauseEvidencedValidator, summaryRecordedValidator, windowListedValidator } from "./validators.js";

const stages: GraphDefinition["stages"] = [
  { id: SCAN_STAGE, name: "Scan", requirementIds: [REQUIREMENT_WINDOW] },
  { id: EXTRACT_STAGE, name: "Extract", requirementIds: [REQUIREMENT_EXCERPTS] },
  { id: CLUSTER_STAGE, name: "Cluster", requirementIds: [REQUIREMENT_CLUSTERS] },
  { id: SUMMARIZE_STAGE, name: "Summarize", requirementIds: [REQUIREMENT_SUMMARY] },
  { id: ANALYZE_STAGE, name: "Analyze", requirementIds: [REQUIREMENT_ROOT_CAUSE] },
  { id: COVERED_STAGE, name: "Already covered?", requirementIds: [REQUIREMENT_COVERAGE] },
  { id: FIX_STAGE, name: "Fix", requirementIds: [REQUIREMENT_FIX] },
  { id: REVIEW_STAGE, name: "Review", requirementIds: [REQUIREMENT_REVIEW] },
  { id: DELIVER_STAGE, name: "Deliver", requirementIds: [REQUIREMENT_DELIVERY] },
];

/**
 * The Fix stage changes the workspace, which would invalidate every earlier command-backed receipt (they anchor to the whole candidate
 * unless they name an artifact). The read-only stages rest on what was read, not on the workspace, so they name an artifact no job
 * produces: their receipts then carry no workspace identity, and an edit never invalidates them. Fix and Review rest on their agents'
 * results; the tree check in Deliver (the staged tree must be the one the status, the diff and the review saw) holds the change.
 */
/** Model requests allowed per analysed cluster, for the implementer, and for the reviewer. */
const ANALYZE_REQUESTS = 80;
const FIX_REQUESTS = 300;
const REVIEW_REQUESTS = 80;
const STABLE = "ci-stable-v1";

const REQUIREMENTS: GraphDefinition["requirements"] = [
  {
    id: REQUIREMENT_WINDOW,
    statement:
      "The window's failures were listed: every workflow, base branch and failing conclusion the profile names was read for runs created up to the window's end, the jobs of every failing run still active in the window were read, and the failed jobs that completed inside the window and that the ledger does not already hold are recorded, bounded, with what any bound cut counted. A window with none of them ends the run quiet.",
    evidenceSchema: "ci-window-v1",
    identityArtifactSchema: STABLE,
  },
  {
    id: REQUIREMENT_EXCERPTS,
    statement: "One bounded excerpt per failed job: the failing piece of its log (around the first error and the failure markers, and the last lines), scrubbed of secret shapes and within the profile's byte bound. An expired log or a run that never started is a recorded result.",
    evidenceSchema: "ci-excerpts-v1",
    identityArtifactSchema: STABLE,
  },
  {
    id: REQUIREMENT_CLUSTERS,
    statement: "The failures grouped by fingerprint (kind, unit, signature), each cluster with its class (infra, flaky, consistent, unknown) and owner (repository or pull request author), recomputed from the excerpts: every failure is in exactly one cluster.",
    evidenceSchema: "ci-clusters-v1",
    identityArtifactSchema: STABLE,
  },
  {
    id: REQUIREMENT_SUMMARY,
    statement: "The summary recorded as the run's result is the one recomputed from the evidence, within its byte bound, the ledger now holds the window's failed jobs, and the graph made no GitHub write of any kind.",
    evidenceSchema: "ci-summary-v1",
    identityArtifactSchema: STABLE,
  },
  {
    id: REQUIREMENT_ROOT_CAUSE,
    statement: "Every cluster claimed for analysis has its analysis recorded: the agent's ci-root-cause-v1 answer (or the failure it returned) with each claim's citations held against the excerpts the agent was given and the repository's lines at the base head; an answer whose citations do not hold is not established. For a pull request author's cluster the answer also says whether the pull request's own change introduced the failure (yes, no or unknown), and a yes or no whose evidence does not hold is unverified. The graph makes no GitHub write of any kind but the report page.",
    evidenceSchema: ROOT_CAUSE_CONTRACT,
    identityArtifactSchema: ROOT_CAUSE_CONTRACT,
  },
  {
    id: REQUIREMENT_COVERAGE,
    statement: "Every cluster whose cause Analyze established has exactly one verdict (covered-by, possibly-covered-by, fixed-on-base or uncovered) recomputed from the pull request reads: the open and closed listings of the repository's pull requests and the changed files of the likely ones. A read that failed or a list that was cut makes the verdict possibly-covered-by, never uncovered.",
    evidenceSchema: "ci-coverage-v1",
    identityArtifactSchema: STABLE,
  },
  {
    id: REQUIREMENT_FIX,
    statement: "The fix attempt for the first uncovered cluster Fix may act on is decided from the evidence: claimed in the ledger, then either unfixed with its reason or verified: the change touches no workflow or protected path and deletes no test, the profile's checks pass in the worktree, and the failure is proved fixed. An established, consistent cause: the implementer reproduced it with a new test and at least one check fails at the base with only the new tests applied. A flaky failure (fix.scope reproduced or likely): the graph reproduced it itself before the implementer ran (its claim, the test's package, the repeated run at the base, recorded), and the same command run fix.flakyReproRuns times fix.repro.verifyFactor with the change has no failure; in scope likely, a cause that did not reproduce needs the regression test that fails at the base.",
    evidenceSchema: FIX_CONTRACT,
    identityArtifactSchema: FIX_CONTRACT,
  },
  {
    id: REQUIREMENT_REVIEW,
    statement: "A read-only reviewer judged the verified change's whole diff against the cause: approved (the cause addressed, no high finding; for a flaky failure also that the change does not hide it, shown the graph's reproduction statistics), or asked for changes, which ends the attempt unfixed. A change that skips a test, removes a test, a spec or an assertion is ended before the reviewer is asked.",
    evidenceSchema: REVIEW_CONTRACT,
    identityArtifactSchema: REVIEW_CONTRACT,
  },
  {
    id: REQUIREMENT_DELIVERY,
    statement: "The verified, approved change is committed on the local branch graphloom/ci-fix/<fingerprint> with the commit message and the prepared pull request text (carrying the cluster's marker) recorded; nothing was pushed or opened.",
    evidenceSchema: "ci-delivery-v1",
  },
];

/** The jobs the longest run needs: the ledger read, the listings, the job reads (one per attempt read, at most `maxRuns`), the log reads, the two commands of Summarize, with room for retries. */
/** How many days of cluster history the ledger read reaches: the retention, or the analysis horizon when Analyze is on. */
export const historyDays = (profile: Profile): number => (profile.analyze.enabled ? Math.min(profile.ledger.retainDays, profile.analyze.horizonDays) : profile.ledger.retainDays);

export function jobsBudget(profile: Profile, w = { startMs: 0, endMs: 0, key: "", name: "", start: "", end: "" }): number {
  const reads = listings(profile, w).length + profile.scan.maxRuns + profile.scan.maxJobs + 4;
  return Math.ceil(reads * 1.25) + 8 + (profile.analyze.enabled ? MAX_CANDIDATES_TRIED + 3 * profile.analyze.maxPerRun + 2 + (profile.analyze.scope === "any" ? 2 * profile.analyze.maxPerRun : 0) + (profile.report.publish && profile.analyze.scope === "any" ? 2 : 0) + profile.covered.maxPullReads + (profile.fix.enabled ? 16 + 2 * profile.fix.checks.length + (profile.deliver.mode === "draft-pr" ? 8 : 0) + (profile.fix.scope !== "established" ? 4 * MAX_CANDIDATES_TRIED + 2 : 0) : 0) : 0);
}

function definitionFor(profile: Profile): GraphDefinition {
  return {
    graphId: GRAPH_ID,
    version: GRAPH_VERSION,
    privateStateSchema: PRIVATE_STATE_SCHEMA,
    // The contract exists when the profile turns Analyze on (the agent job names it); a deterministic profile declares none.
    resultContracts: [
      ...(profile.analyze.enabled ? [{ name: ROOT_CAUSE_CONTRACT, schema: JSON.parse(ROOT_CAUSE_SCHEMA) as Record<string, unknown>, evidenceKind: "other" as const }] : []),
      ...(profile.fix.enabled
        ? [
            { name: FIX_CONTRACT, schema: JSON.parse(FIX_SCHEMA) as Record<string, unknown>, evidenceKind: "other" as const },
            { name: REVIEW_CONTRACT, schema: JSON.parse(REVIEW_SCHEMA) as Record<string, unknown>, evidenceKind: "other" as const },
          ]
        : []),
    ],
    stages: stages.map((s) => ({ ...s, requirementIds: [...s.requirementIds] })),
    // scan -> extract -> cluster -> summarize. A window with no failure ends at Scan, so Scan is a terminal node too (docs/design-ci-failure-graph.md §3.1).
    edges: [
      { from: SCAN_STAGE, to: EXTRACT_STAGE },
      { from: EXTRACT_STAGE, to: CLUSTER_STAGE },
      { from: CLUSTER_STAGE, to: SUMMARIZE_STAGE },
      { from: SUMMARIZE_STAGE, to: ANALYZE_STAGE },
      { from: ANALYZE_STAGE, to: COVERED_STAGE },
      { from: COVERED_STAGE, to: FIX_STAGE },
      { from: FIX_STAGE, to: REVIEW_STAGE },
      { from: REVIEW_STAGE, to: FIX_STAGE },
      { from: REVIEW_STAGE, to: DELIVER_STAGE },
    ],
    start: SCAN_STAGE,
    terminal: [SCAN_STAGE, SUMMARIZE_STAGE, ANALYZE_STAGE, COVERED_STAGE, FIX_STAGE, REVIEW_STAGE, DELIVER_STAGE],
    requirements: REQUIREMENTS.map((r) => ({ ...r })),
    defaultValidators: [
      { requirementId: REQUIREMENT_WINDOW, validatorId: "window-listed", version: "1" },
      { requirementId: REQUIREMENT_EXCERPTS, validatorId: "excerpts-recorded", version: "1" },
      { requirementId: REQUIREMENT_CLUSTERS, validatorId: "clusters-recorded", version: "1" },
      { requirementId: REQUIREMENT_SUMMARY, validatorId: "summary-recorded", version: "1" },
      { requirementId: REQUIREMENT_ROOT_CAUSE, validatorId: "root-cause-evidenced", version: "1" },
      { requirementId: REQUIREMENT_COVERAGE, validatorId: "coverage-recorded", version: "1" },
      { requirementId: REQUIREMENT_FIX, validatorId: "fix-settled", version: "1" },
      { requirementId: REQUIREMENT_REVIEW, validatorId: "review-converged", version: "1" },
      { requirementId: REQUIREMENT_DELIVERY, validatorId: "delivery-whole", version: "1" },
    ],
    // Only Analyze and Fix (profile `analyze.enabled`, `fix.enabled`) run agents. The budget counts model requests, not jobs: an agent reads, edits and runs tests over many turns, so each analysed cluster, the one implementer and the one reviewer get a turn allowance; the smallest legal declaration otherwise.
    defaultBudgets: { agentInvocations: 2 + (profile.analyze.enabled ? ANALYZE_REQUESTS * profile.analyze.maxPerRun : 0) + (profile.fix.enabled ? FIX_REQUESTS + REVIEW_REQUESTS : 0), recoveryReserve: 1, jobs: jobsBudget(profile) },
  };
}

export function createGraph(): GraphPlugin {
  return {
    // A profile that is not valid is refused here, at intake, with its message.
    describe: (config?: unknown) => definitionFor(parseProfile(config)),
    advance: advanceScanGraph,
    loopCandidates,
  };
}

const refs = (view: RunView): string[] => view.evidence.slice(-5).map((e) => e.ref);
const clip = (s: string, max = 300): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

function check(view: RunView, requirementId: string): ValidationResult {
  const requirement = REQUIREMENTS.find((r) => r.id === requirementId)!;
  const input = { requirementId, statement: requirement.statement, evidence: view.evidence, config: view.config, request: view.task.request };
  switch (requirementId) {
    case REQUIREMENT_WINDOW:
      return windowListedValidator.evaluate(input) as ValidationResult;
    case REQUIREMENT_EXCERPTS:
      return excerptsRecordedValidator.evaluate(input) as ValidationResult;
    case REQUIREMENT_CLUSTERS:
      return clustersRecordedValidator.evaluate(input) as ValidationResult;
    case REQUIREMENT_ROOT_CAUSE:
      return rootCauseEvidencedValidator.evaluate(input) as ValidationResult;
    case REQUIREMENT_COVERAGE:
      return coverageRecordedValidator.evaluate(input) as ValidationResult;
    case REQUIREMENT_FIX:
      return fixSettledValidator.evaluate(input) as ValidationResult;
    case REQUIREMENT_REVIEW:
      return reviewConvergedValidator.evaluate(input) as ValidationResult;
    case REQUIREMENT_DELIVERY:
      return deliveryWholeValidator.evaluate(input) as ValidationResult;
    default:
      return summaryRecordedValidator.evaluate(input) as ValidationResult;
  }
}

/** Validate the stage when its requirement holds on the evidence so far, else hand the run to the supervisor: never a silent loop. */
function settle(view: RunView, stageId: string, requirementId: string): GraphDecision {
  const result = check(view, requirementId);
  if (result.status !== "passed") return supervise({ reason: `${requirementId} ${result.status}: ${result.reason}`, evidenceRefs: refs(view) }, `escalate ${stageId}: ${requirementId} ${result.status}`);
  return validate({ stageId, requirementIds: [requirementId] }, `${requirementId}: ${clip(result.reason, 200)}`);
}

const accepted = (view: RunView, stageId: string): boolean => {
  const stage = stages.find((s) => s.id === stageId)!;
  return stage.requirementIds.every((id) => view.receipts.some((r) => r.stageId === stageId && r.requirementId === id && r.valid)) && view.openAttempt?.[stageId] !== true;
};

export function advanceScanGraph(view: RunView): GraphDecision {
  const task = loadTask(view.config, view.task.request);
  if (!task.ok) return stop({ needs: "environment", reason: "incompatible task", blocker: task.reason, retryable: false }, "reject a task without a usable profile and window");

  const unserved = unservedStop(view);
  if (unserved !== undefined) return unserved;
  const failed = lastFailure(view);
  if (failed !== undefined) return supervise({ reason: `a ${failed.stageId} job failed: ${clip(failed.summary)}`, evidenceRefs: [failed.record.ref] }, `escalate a failed ${failed.stageId} job`);

  if (!accepted(view, SCAN_STAGE)) return advanceScan(view, task.value);
  const scanned = loadScan(task.value, view.evidence);
  if (!scanned.ok) return supervise({ reason: `Scan was accepted but its evidence does not complete the scan: ${scanned.reason}`, evidenceRefs: refs(view) }, "escalate a scan that no longer holds");
  const scan = scanned.value.scan;
  if (scan.failures.length === 0 && scan.complete) {
    const quiet = loadClustered({ ...scanned.value, excerpts: new Map() }).summary;
    // The window is recorded as scanned (no entries: the ledger's gap check must not read a quiet hour as a missed one), by a
    // command in the clone; still no model and no GitHub call.
    const ledger = commandRuns(view.evidence, COMMAND.ledgerWrite).at(-1);
    if (ledger === undefined || (!ledger.ok && staleCommand(view, COMMAND.ledgerWrite))) {
      return commandJob(view, SCAN_STAGE, `Record ${task.value.window.name} as scanned: nothing failed in it`, ledgerWriteCommand(task.value.window, [], [], quiet.headline, task.value.profile.ledger.retainDays));
    }
    if (!ledger.ok || !/^advanced [0-9a-f]{40,64}$/m.test(ledger.text)) return supervise({ reason: `the ledger write did not advance the ref (exit ${ledger.exitCode ?? "none"}): ${ledger.text.trim().slice(-200)}`, evidenceRefs: [ledger.record.ref] }, "escalate a ledger write that failed");
    // A gap the ledger shows (a downtime longer than the lookback) is part of the result even when nothing failed.
    const gap = quiet.unscanned.length > 0 ? `. ${quiet.unscanned.length} earlier window(s) have no scan in the ledger (${quiet.unscanned.slice(0, 3).join(", ")}${quiet.unscanned.length > 3 ? ", ..." : ""}): scan one by hand with a task whose request names window:<name>` : "";
    const text = `${quiet.headline}${gap}`.slice(0, 1_000);
    return stop({ reason: "complete", blocker: text, outcome: QUIET_OUTCOME, nothingToDeliver: true }, text);
  }
  if (!accepted(view, EXTRACT_STAGE)) return advanceExtract(view, scanned.value);
  if (!accepted(view, CLUSTER_STAGE)) return settle(view, CLUSTER_STAGE, REQUIREMENT_CLUSTERS);
  if (!accepted(view, SUMMARIZE_STAGE)) return advanceSummarize(view);
  const extracted = loadExtracted(scanned.value, view.evidence);
  if (!extracted.ok) return supervise({ reason: `the run is accepted but its evidence does not complete the extraction: ${extracted.reason}`, evidenceRefs: refs(view) }, "escalate an extraction that no longer holds");
  const clustered = loadClustered(extracted.value);
  const summary = clustered.summary;
  const published = pageStatus(view.evidence, task.value.window);
  const text = resultText(summary, published.state === "published" ? published.url : null);
  // Analyze (profile `analyze.enabled`): for the clusters that qualify and are not claimed. None: the run ends scanned, as before.
  const analysis = analysisOf(clustered, view.evidence, (r) => isStaleFailure(r, view));
  if (analysis.candidates.length === 0) return stop({ reason: "complete", blocker: text, outcome: SCANNED_OUTCOME, nothingToDeliver: true }, text);
  if (!agentServed(view.executors)) {
    const skipped = `${text}. Analysis skipped: ${analysis.candidates.length} cluster(s) qualify but the runner does not serve ${CODING_AGENT.id}`.slice(0, 1_900);
    return stop({ reason: "complete", blocker: skipped, outcome: SCANNED_OUTCOME, nothingToDeliver: true }, skipped);
  }
  if (!accepted(view, ANALYZE_STAGE)) return advanceAnalyze(view, clustered, analysis);
  const done = finishedAnalyses(analysis) ?? [];
  const lines = analysisLines(done);
  const analysed = analysisOutcomeIsAnalyzed(done);
  const base = `${text}. Analysis: ${lines.join(" | ")}`;
  // Already covered? (design §6) gates everything after Analyze: a cause that is established is looked up in the pull requests first.
  const established = coverageCandidates(clustered.profile, clustered.clusters, done);
  if (established.length > 0) {
    const covers = covered(view, clustered, established, base);
    if (covers.decision !== undefined) return covers.decision;
    const covers2 = covers.verdicts!;
    const uncovered = covers2.filter((v) => v.verdict === "uncovered");
    const coveredText = `${base}. Covered: ${covers2.map(coverageLine).join(" | ")}`;
    const fx = fixContext(clustered, view.evidence, (r) => isStaleFailure(r, view));
    if (fx.kind === "unsettled") return supervise({ reason: fx.reason, evidenceRefs: refs(view) }, "escalate a fix context that no longer holds");
    if (fx.kind === "target") return fixFlow(view, clustered, fx, coveredText);
    const full = compose(`${coveredText}${uncovered.length > 0 ? `. ${uncovered.length} uncovered${clustered.profile.fix.enabled ? "" : ": Fix is off (fix.enabled)"}` : ""}`, noteText(fx.notes));
    return stop({ reason: "complete", blocker: full, outcome: uncovered.length === 0 ? COVERED_OUTCOME : ANALYZED_OUTCOME, nothingToDeliver: true }, full);
  }
  // No cause to fix on: with Fix on, each analysed cluster still says why it is not fixed.
  const full = compose(base, clustered.profile.fix.enabled ? noteText(notesOf(clustered.profile, clustered.clusters, done, [])) : "");
  return stop({ reason: "complete", blocker: full, outcome: analysed ? ANALYZED_OUTCOME : SCANNED_OUTCOME, nothingToDeliver: true }, full);
}

/** The lines that say why a cluster was not fixed, for the result text. */
const noteText = (notes: readonly Note[], max = 800): string => {
  if (notes.length === 0) return "";
  const lines: string[] = [];
  let used = 5;
  for (const n of notes) {
    const line = clip(`${n.fingerprint}: ${n.line}`, 200);
    if (used + line.length + 3 > max - 20) break;
    lines.push(line);
    used += line.length + 3;
  }
  return `Fix: ${lines.join(" | ")}${lines.length < notes.length ? ` | (+${notes.length - lines.length} more)` : ""}`;
};

/** The result text within its bound: the tail (what Fix did, and why it did not fix the rest: at most about 1,300 characters by construction) is kept whole and the front is cut to make room. */
function compose(front: string, tail: string, max = 1_900): string {
  if (tail === "") return front.slice(0, max);
  const room = Math.max(600, max - tail.length - 2);
  return `${front.length > room ? `${front.slice(0, room - 1)}…` : front}. ${tail}`.slice(0, max);
}

/** Fix, Review and Deliver of the first uncovered, consistent cluster: the next job, the node's validation, or the run's end. */
function fixFlow(view: RunView, clustered: ReturnType<typeof loadClustered>, fx: Extract<FixContext, { kind: "target" }>, base: string): GraphDecision {
  const { target, progress: p } = fx;
  const fp = target.cluster.fingerprint;
  const profile = clustered.profile;
  const w = clustered.window;
  if (p.kind === "problem") return supervise({ reason: p.problem, evidenceRefs: refs(view) }, "escalate a fix step that failed");
  if (p.kind === "refused" || (p.kind === "unfixed" && p.at === "fix")) {
    if (!accepted(view, FIX_STAGE)) return settle(view, FIX_STAGE, REQUIREMENT_FIX);
    const line = clip(p.kind === "refused" ? `${fp}: not fixed, refused (${p.reason})` : target.mode === "established" ? unfixedLine(fp, p.reason) : `${fp}: ${attemptLine(target, p)}`, 450);
    const text = compose(base, [line, noteText(fx.notes)].filter((x) => x !== "").join(" | "));
    return stop({ reason: "complete", blocker: text, outcome: p.kind === "refused" ? ANALYZED_OUTCOME : UNFIXED_OUTCOME, nothingToDeliver: true }, text);
  }
  if (p.kind === "next") {
    const s = p.step;
    const command = (stageId: string, what: string, c: { id: string; argv: string[]; timeoutMs?: number }, write = false): GraphDecision => {
      if (view.budgets.jobs <= 0) return stop({ reason: "budgets exhausted", blocker: "no jobs left", retryable: false }, `cannot ${what}`);
      const job: JobSpec = { stageId, kind: "command", purpose: write ? "work" : "diagnostic", readOnly: !write, ...(write ? { writeScope: ["."] } : {}), instruction: what, input: { commands: [c] } };
      return dispatch(job, what);
    };
    const agent = (job: JobSpec, what: string): GraphDecision => (view.budgets.jobs <= 0 || view.budgets.agentInvocations <= 0 ? stop({ reason: "budgets exhausted", blocker: "no job or agent invocation left", retryable: false }, `cannot ${what}`) : dispatch(job, what));
    const harness = { harness: profile.fix.harness, ...(profile.fix.model !== null || profile.fix.effort !== null ? { harnessOptions: profile.fix.harness === "pi" ? { ...(profile.fix.model !== null ? { modelId: profile.fix.model } : {}) } : { ...(profile.fix.model !== null ? { model: profile.fix.model } : {}), ...(profile.fix.effort !== null ? { effort: profile.fix.effort } : {}) } } : {}) };
    const clock = profile.fix.timeoutMs !== null ? { timeoutMs: profile.fix.timeoutMs } : {};
    switch (s.kind) {
      case "claim":
        return command(FIX_STAGE, `Claim cluster ${fp} for a fix (at most ${profile.fix.maxPerDay} a day, once in ${profile.fix.cooldownDays} days)`, claimCommand(w, fp, profile.fix.maxPerDay, profile.fix.cooldownDays, profile.ledger.retainDays, "fixes"));
      case "fix-agent": {
        const excerpts = target.cluster.jobs.slice(0, 2).flatMap((j) => {
          const e = clustered.excerpts.get(`${j.runId}-${j.attempt}-${j.jobId}`);
          return e === undefined || e.expired ? [] : [e.text];
        });
        const job: JobSpec = {
          jobId: fixJobId(fp),
          stageId: FIX_STAGE,
          kind: "agent",
          purpose: "work",
          instruction: `Fix the recurring CI failure ${fp}, test-first`,
          resultSchema: FIX_CONTRACT,
          // Workflow and CI files, the graph's own state and agent configuration are never the fix's to change.
          writeScope: [".", "!.github", "!.graphloom", "!.circleci", "!.claude", "!.codex"],
          executor: CODING_AGENT,
          // The shell is unrestricted inside the job: the run's sandbox (home hidden, root read-only, the worktree writable) is what holds it.
          confinement: { kind: "bwrap", network: true, mask: [], binds: [] },
          input: { assignment: fixAssignment(profile, w, target, excerpts.length > 0 ? excerpts : [target.cluster.excerpt.join("\n")]), ...harness },
          onFailure: "return",
          ...clock,
        };
        return agent(job, `implement the fix of cluster ${fp}`);
      }
      case "status":
        return command(FIX_STAGE, "List what the change touches against the base head", { id: STATUS_ID, argv: ["sh", "-c", STATUS_SCRIPT, STATUS_ID, s.base], timeoutMs: 60_000 }, true);
      case "base":
        return command(FIX_STAGE, `Run the check ${s.check.id} at the base head with only the new test files applied: it must fail`, { id: baseCheckId(s.check.id), argv: ["sh", "-c", BASE_SCRIPT, baseCheckId(s.check.id), s.check.id, s.files.join("\n"), s.base, ...s.check.argv], timeoutMs: s.check.timeoutMs });
      case "check":
        return command(FIX_STAGE, `Run the check ${s.check.id} with the change: it must pass`, { id: checkId(s.check.id), argv: ["sh", "-c", CHECK_SCRIPT, checkId(s.check.id), s.check.id, ...s.check.argv], timeoutMs: s.check.timeoutMs });
      case "fix-check":
        return command(FIX_STAGE, `Check that a fix of cluster ${fp} could be claimed (at most ${profile.fix.maxPerDay} a day, once in ${profile.fix.cooldownDays} days) before reproducing it`, claimCommand(w, fp, profile.fix.maxPerDay, profile.fix.cooldownDays, profile.ledger.retainDays, "fixes", fp, true));
      case "repro-claim":
        return command(FIX_STAGE, `Claim the reproduction of cluster ${fp} (at most ${profile.fix.repro.maxPerDay} a day, once in ${profile.fix.cooldownDays} days)`, claimCommand(w, fp, profile.fix.repro.maxPerDay, profile.fix.cooldownDays, profile.ledger.retainDays, "repros"));
      case "locate":
        return command(FIX_STAGE, `Find the package that defines the test ${s.test}`, { id: locateCommandId(fp), argv: ["sh", "-c", LOCATE_SCRIPT, locateCommandId(fp), s.test], timeoutMs: 60_000 });
      case "repro":
        return command(FIX_STAGE, `Run the failing test ${profile.fix.flakyReproRuns} times at the unfixed base head and count the failures`, s.command);
      case "verify":
        return command(FIX_STAGE, `Run the failing test ${s.command.argv[4]} times with the change: none may fail`, s.command);
      default:
        break;
    }
    if (!accepted(view, FIX_STAGE)) return settle(view, FIX_STAGE, REQUIREMENT_FIX);
    if (s.kind === "diff") return command(REVIEW_STAGE, "Read the whole change as one diff for the review", { id: DIFF_ID, argv: ["sh", "-c", DIFF_SCRIPT, DIFF_ID, String(MAX_DIFF_BYTES), s.base], timeoutMs: 60_000 }, true);
    if (s.kind === "review-agent") {
      const job: JobSpec = {
        jobId: reviewJobId(fp),
        stageId: REVIEW_STAGE,
        kind: "agent",
        purpose: "review",
        readOnly: true,
        instruction: `Review the fix of the recurring CI failure ${fp}`,
        resultSchema: REVIEW_CONTRACT,
        executor: CODING_AGENT,
        input: { assignment: reviewAssignment(profile, target, s.fix, s.diff, s.passed, s.reproduction, s.proof, s.signals), ...harness },
        confinement: { kind: "bwrap", network: true, mask: [], binds: [] },
        onFailure: "return",
        ...clock,
      };
      return agent(job, `review the fix of cluster ${fp}`);
    }
    if (!accepted(view, REVIEW_STAGE)) return settle(view, REVIEW_STAGE, REQUIREMENT_REVIEW);
    const proposal = proposalOf(profile, w, target, s.fix, s.review, s.changed, s.passed, s.base, s.proof, s.signals);
    return command(DELIVER_STAGE, `Commit the verified change on the local branch ${branchOf(fp)} (nothing is pushed)`, { id: DELIVER_ID, argv: ["sh", "-c", DELIVER_SCRIPT, DELIVER_ID, branchOf(fp), proposal.message, proposal.body, s.tree, s.base], timeoutMs: 120_000 }, true);
  }
  if (!accepted(view, FIX_STAGE)) return settle(view, FIX_STAGE, REQUIREMENT_FIX);
  if (p.kind === "unfixed") {
    if (!accepted(view, REVIEW_STAGE)) return settle(view, REVIEW_STAGE, REQUIREMENT_REVIEW);
    const line = clip(target.mode === "established" ? unfixedLine(fp, p.reason, p.findings) : `${fp}: ${attemptLine(target, p)}${p.findings !== undefined && p.findings.length > 0 ? `: ${p.findings.slice(0, 3).join("; ")}` : ""}`, 450);
    const text = compose(base, [line, noteText(fx.notes)].filter((x) => x !== "").join(" | "));
    return stop({ reason: "complete", blocker: text, outcome: UNFIXED_OUTCOME, nothingToDeliver: true }, text);
  }
  if (!accepted(view, REVIEW_STAGE)) return settle(view, REVIEW_STAGE, REQUIREMENT_REVIEW);
  if (!accepted(view, DELIVER_STAGE)) return settle(view, DELIVER_STAGE, REQUIREMENT_DELIVERY);
  const proposal = proposalOf(profile, w, target, p.fix, p.review, p.changed, p.passed, p.base, p.proof, p.signals);
  let where = "(nothing pushed)";
  if (profile.deliver.mode === "draft-pr") {
    const published = draftPullRequest(view, profile, fp, p.branch!, proposal);
    if ("decision" in published) return published.decision;
    where = published.text;
  }
  const text = compose(base, [clip(`${fp}: ${attemptLine(target, p)}; proposed on the local branch ${p.branch!.name} at ${p.branch!.sha.slice(0, 12)} ${where}: ${proposal.title}. Changed: ${p.changed.join(", ")}. Pull request text with its marker is in the delivery evidence.`, 450), noteText(fx.notes)].filter((x) => x !== "").join(" | "));
  return stop({ reason: "complete", blocker: text, outcome: PROPOSED_OUTCOME, delivery: { branch: p.branch!.name, commit: p.branch!.sha } }, text);
}

/**
 * `deliver.mode: "draft-pr"`, after the delivery is accepted: the push of the branch to the fork, then the draft pull request, each
 * only on the runner's grant. Without both grants nothing is written and the run ends `proposed` with the local branch; a write that
 * was refused, conflicts with an open pull request or stays unknown ends the same way, saying why. Never a stop for the operator:
 * the verified change is delivered locally either way.
 */
function draftPullRequest(view: RunView, profile: Profile, fp: string, branch: { name: string; sha: string }, proposal: { title: string; body: string }): { decision: GraphDecision } | { text: string } {
  const granted = (pin: ExecutorPin): boolean => view.executors?.find((e) => e.id === pin.id)?.effectGranted === true;
  const missing = [...(granted(PUBLISH_BRANCH) ? [] : [`${PUBLISH_BRANCH.id} (set ${PUSH_GRANT})`]), ...(granted(CREATE_PULL) ? [] : [`${CREATE_PULL.id} (set ${WRITE_GRANT})`])];
  if (missing.length > 0) return { text: `(draft-pr is on but not granted here: ${missing.join(" and ")}; nothing pushed)` };
  const plan = { pushRepo: profile.deliver.pushRepo!, project: profile.project, baseBranch: profile.deliver.baseBranch!, branch: branch.name, commit: branch.sha, fingerprint: fp, title: proposal.title, body: proposal.body };
  const state = publishState(plan, view.evidence, (r) => isStaleFailure(r, view));
  if (state.kind === "done") return { text: `and opened as the draft pull request #${state.pull.number} ${state.pull.url} from ${profile.deliver.pushRepo}`.slice(0, 400) };
  if (state.kind === "ended") return { text: `(${state.reason}; the local branch stands)` };
  if (view.budgets.jobs <= 0) return { text: "(no jobs left to publish; the local branch stands)" };
  const pin = state.kind === "push" ? PUBLISH_BRANCH : CREATE_PULL;
  const what = state.kind === "push" ? `Push ${branch.name} to ${profile.deliver.pushRepo}` : `Open the draft pull request for ${branch.name} into ${profile.project}:${profile.deliver.baseBranch}`;
  const job: JobSpec = { stageId: DELIVER_STAGE, kind: "command", purpose: "diagnostic", effect: "write", instruction: what, executor: pin, input: state.input, onFailure: "return" };
  return { decision: dispatch(job, what) };
}

/** The coverage check of the established clusters: its next job, or its verdicts once the stage is accepted. */
function covered(view: RunView, clustered: ReturnType<typeof loadClustered>, established: ReturnType<typeof establishedOf>, base: string): { decision?: GraphDecision; verdicts?: CoverageVerdict[] } {
  const unserved = view.executors !== undefined && COVERED_READS.some((pin) => view.executors!.find((e) => e.id === pin.id)?.effectGranted === false || view.executors!.find((e) => e.id === pin.id) === undefined);
  if (unserved) {
    const text = `${base}. ${established.length} cause(s) established but the runner does not serve ${COVERED_READS.map((p) => p.id).join(", ")}: nothing can be fixed without knowing whether it is covered`.slice(0, 1_900);
    return { decision: stop({ reason: "complete", blocker: text, outcome: ANALYZED_OUTCOME, nothingToDeliver: true }, text) };
  }
  const state = coverageState(clustered.profile, clustered.window, established, view.evidence, (r) => isStaleFailure(r, view));
  if (!accepted(view, COVERED_STAGE)) {
    if (state.kind === "reads") return { decision: sendReads(view, COVERED_STAGE, state.reads) };
    return { decision: settle(view, COVERED_STAGE, REQUIREMENT_COVERAGE) };
  }
  return { verdicts: state.kind === "done" ? state.verdicts : [] };
}

/** Analyze: the claim, the agent, the check of its citations, one candidate at a time; then the node's requirement. */
function advanceAnalyze(view: RunView, clustered: ReturnType<typeof loadClustered>, analysis: AnalysisView): GraphDecision {
  const state = analysis.states.at(-1);
  if (state === undefined || state.kind === "done") {
    // The analysis goes on the day's page: a second publication (never a stop), before the node's requirement.
    const done = finishedAnalyses(analysis);
    const page = done !== undefined ? analysisPagePublish(view, clustered, done) : undefined;
    return page ?? settle(view, ANALYZE_STAGE, REQUIREMENT_ROOT_CAUSE);
  }
  if (state.kind === "pulls") return sendReads(view, ANALYZE_STAGE, state.reads);
  if (state.kind === "problem") return supervise({ reason: state.problem, evidenceRefs: refs(view) }, "escalate an analysis step that failed");
  const profile = clustered.profile;
  const fp = state.candidate.cluster.fingerprint;
  // A pull request's cluster needs the read of its files: without the grant it is not claimed (it is analysed once the runner serves the read), the node goes on.
  if (state.kind === "claim" && state.candidate.cluster.owner === "author" && view.executors !== undefined && !view.executors.some((e) => e.id === LIST_PULL_FILES.id && e.effectGranted !== false)) {
    return commandJob(view, ANALYZE_STAGE, `Skip cluster ${fp}: the runner does not serve ${LIST_PULL_FILES.id}, so the pull request's files cannot be read`, { id: pullSkipCommandId(fp), argv: ["sh", "-c", 'echo "skipped $0"', fp], timeoutMs: 10_000 });
  }
  if (state.kind === "claim") {
    return commandJob(view, ANALYZE_STAGE, `Claim cluster ${fp} for an analysis (at most ${profile.analyze.maxPerDay} a day, once in ${profile.analyze.cooldownDays} days)`, claimCommand(clustered.window, fp, profile.analyze.maxPerDay, profile.analyze.cooldownDays, profile.ledger.retainDays, "claims", state.candidate.claimKey ?? fp));
  }
  if (state.kind === "cite") return commandJob(view, ANALYZE_STAGE, `Check ${state.specs.length} repository citation(s) of the analysis of ${fp} against the base head`, citeCommand(fp, state.specs));
  if (view.budgets.jobs <= 0 || view.budgets.agentInvocations <= 0) return stop({ reason: "budgets exhausted", blocker: "no job or agent invocation left for the analysis", retryable: false }, "cannot analyse: budgets");
  const given = givenFor(profile, clustered.window, state.candidate, clustered.clusters, clustered.excerpts, clustered.ledger, undefined, state.files);
  // Claude Code and Codex take `model` and `effort`; Pi takes `modelId` and has no effort.
  const { model, effort, harness } = profile.analyze;
  const harnessOptions = harness === "pi" ? (model !== null ? { modelId: model } : undefined) : model !== null || effort !== null ? { ...(model !== null ? { model } : {}), ...(effort !== null ? { effort } : {}) } : undefined;
  const job: JobSpec = {
    jobId: agentJobId(fp),
    stageId: ANALYZE_STAGE,
    kind: "agent",
    purpose: "diagnostic",
    readOnly: true,
    instruction: `Find the root cause of the recurring CI failure ${fp}`,
    resultSchema: ROOT_CAUSE_CONTRACT,
    executor: CODING_AGENT,
    input: { assignment: given.assignment, harness: profile.analyze.harness, ...(harnessOptions !== undefined ? { harnessOptions } : {}) },
    // The agent reads the repository and the CI text it was given; no GitHub token, home hidden.
    confinement: { kind: "bwrap", network: true, mask: [], binds: [] },
    // A definite failure comes back as the analysis's result (recorded, never a stop).
    onFailure: "return",
    ...(profile.analyze.timeoutMs !== null ? { timeoutMs: profile.analyze.timeoutMs } : {}),
  };
  return dispatch(job, `analyse the root cause of cluster ${fp}`);
}

// ---------------------------------------------------------------------------
// Nodes

function advanceScan(view: RunView, task: Task): GraphDecision {
  const state = scanState(task.profile, task.window, view.evidence);
  switch (state.kind) {
    case "problem":
      return supervise({ reason: `the scan evidence does not fit the node: ${state.problem}`, evidenceRefs: refs(view) }, "escalate unexpected scan evidence");
    case "ledger":
      return commandJob(view, SCAN_STAGE, "Read the ledger: the failed jobs of this window a scan already read", ledgerReadCommand(task.window, task.profile.scan.createdMarginHours, historyDays(task.profile), task.profile.analyze.cooldownDays));
    case "reads":
      return sendReads(view, SCAN_STAGE, state.reads);
    default:
      return settle(view, SCAN_STAGE, REQUIREMENT_WINDOW);
  }
}

function advanceExtract(view: RunView, scanned: Scanned): GraphDecision {
  const state = extractState(scanned.profile, scanned.scan, view.evidence);
  if (state.kind === "problem") return supervise({ reason: `the extraction evidence does not fit the node: ${state.problem}`, evidenceRefs: refs(view) }, "escalate unexpected extraction evidence");
  if (state.kind === "reads") return sendReads(view, EXTRACT_STAGE, state.reads);
  return settle(view, EXTRACT_STAGE, REQUIREMENT_EXCERPTS);
}

function advanceSummarize(view: RunView): GraphDecision {
  const task = loadTask(view.config, view.task.request);
  if (!task.ok) return supervise({ reason: task.reason, evidenceRefs: refs(view) }, "escalate an unusable task");
  const scanned = loadScan(task.value, view.evidence);
  const extracted = scanned.ok ? loadExtracted(scanned.value, view.evidence) : scanned;
  if (!extracted.ok) return supervise({ reason: `cannot summarize: ${extracted.reason}`, evidenceRefs: refs(view) }, "escalate a summary with no usable scan");
  const clustered = loadClustered(extracted.value);

  const recorded = recordedSummary(view.evidence);
  if (!recorded.found || (!recorded.ok && staleCommand(view, COMMAND.summaryRecord))) {
    return commandJob(view, SUMMARIZE_STAGE, `Record the summary: ${clustered.summary.headline}`, recordCommand(COMMAND.summaryRecord, JSON.stringify(clustered.summary)));
  }
  // The day's page (profile `report.publish`, the runner's `github.reportTokenEnv`): never a stop, two attempts, then the result says why not.
  const page = recorded.ok ? pagePublish(view, task.value, clustered) : undefined;
  if (page !== undefined) return page;
  const ledger = commandRuns(view.evidence, COMMAND.ledgerWrite).at(-1);
  if (recorded.ok && (ledger === undefined || (!ledger.ok && staleCommand(view, COMMAND.ledgerWrite)))) {
    const entries = ledgerEntries(clustered.scan);
    return commandJob(view, SUMMARIZE_STAGE, `Advance the ledger with ${entries.length} failed job(s) of ${task.value.window.name}`, ledgerWriteCommand(task.value.window, entries, histEntries(clustered.scan, clustered.excerpts), clustered.summary.headline, task.value.profile.ledger.retainDays));
  }
  return settle(view, SUMMARIZE_STAGE, REQUIREMENT_SUMMARY);
}

/** The job that publishes the day's page, when it is wanted, granted and not yet settled; undefined otherwise. */
function pagePublish(view: RunView, task: Task, clustered: ReturnType<typeof loadClustered>): GraphDecision | undefined {
  const profile = task.profile;
  if (!profile.report.publish) return undefined;
  if (view.executors?.find((e) => e.id === PUBLISH_REPORT.id)?.effectGranted !== true) return undefined;
  const status = pageStatus(view.evidence, task.window);
  if (status.state === "published" || (status.state === "failed" && status.attempts >= 2)) return undefined;
  const plan = planPage(profile, task.window, clustered.summary, clustered.earlier);
  if (plan.state === "skip") return undefined;
  // The ledger write after it is required: the page never takes the last job.
  if (view.budgets.jobs < 2) return undefined;
  const job: JobSpec = { stageId: SUMMARIZE_STAGE, kind: "command", purpose: "diagnostic", effect: "write", instruction: `Publish the page of ${task.window.name.slice(0, 10)} to ${profile.report.repo}`, executor: PUBLISH_REPORT, input: plan.input };
  return dispatch(job, `publish the day's page of CI failures (${plan.path})`);
}

/**
 * The second publication of the day's page, after Analyze: the page again with the analysis section (and the analysis file beside it).
 * Wanted when the profile publishes and has `analyze.scope: "any"` (the profiles of 0.6 publish one page, as before), the runner grants the report executor and a cluster was analysed. Never a stop: two attempts,
 * then the result says why not.
 */
function analysisPagePublish(view: RunView, clustered: ReturnType<typeof loadClustered>, analyses: readonly Analysis[]): GraphDecision | undefined {
  const profile = clustered.profile;
  if (!profile.report.publish || profile.analyze.scope !== "any" || !analyses.some((a) => a.status !== "refused")) return undefined;
  if (view.executors?.find((e) => e.id === PUBLISH_REPORT.id)?.effectGranted !== true) return undefined;
  const status = pageStatus(view.evidence, clustered.window, ANALYZE_STAGE);
  if (status.state === "published" || (status.state === "failed" && status.attempts >= 2)) return undefined;
  const plan = planPage(profile, clustered.window, clustered.summary, clustered.earlier, analyses);
  if (plan.state === "skip" || view.budgets.jobs < 2) return undefined;
  const job: JobSpec = { stageId: ANALYZE_STAGE, kind: "command", purpose: "diagnostic", effect: "write", instruction: `Publish the analysis on the page of ${clustered.window.name.slice(0, 10)} to ${profile.report.repo}`, executor: PUBLISH_REPORT, input: plan.input };
  return dispatch(job, `publish the analysis on the day's page of CI failures (${plan.path})`);
}

/** The newest run of the command failed, and the operator has resumed since: it is tried again. */
function staleCommand(view: RunView, id: string): boolean {
  const run = commandRuns(view.evidence, id).at(-1);
  return run !== undefined && !run.ok && isStaleFailure(run.record, view);
}

// ---------------------------------------------------------------------------
// Jobs

function commandJob(view: RunView, stageId: string, instruction: string, command: { id: string; argv: string[]; timeoutMs?: number }): GraphDecision {
  if (view.budgets.jobs <= 0) return stop({ reason: "budgets exhausted", blocker: "no jobs left", retryable: false }, `cannot ${instruction}`);
  const job: JobSpec = { stageId, kind: "command", purpose: "diagnostic", readOnly: true, instruction, input: { commands: [command] } };
  return dispatch(job, instruction);
}

function readJob(stageId: string, read: PlannedRead): JobSpec {
  const effect = "read" as const;
  // Already covered?'s reads and Analyze's pull request file reads return their failure to the node: an unknown pull request is a recorded result, never a stop.
  return { stageId, kind: "command", purpose: "diagnostic", readOnly: true, effect, instruction: read.label.charAt(0).toUpperCase() + read.label.slice(1), executor: read.executor, input: read.input, ...(stageId === COVERED_STAGE || stageId === ANALYZE_STAGE ? { onFailure: "return" as const } : {}) };
}

/** Dispatches the reads (one batch of at most eight), or says why it cannot: no jobs left, or an input the executor's declared shape refuses. */
function sendReads(view: RunView, stageId: string, reads: PlannedRead[]): GraphDecision {
  if (view.budgets.jobs < reads.length) return stop({ reason: "budgets exhausted", blocker: `no jobs left for ${reads.length} read(s)`, retryable: false }, `cannot ${reads[0]!.label}`);
  for (const read of reads) {
    const known = view.executors?.find((e) => e.id === read.executor.id);
    const problem = known?.inputShape !== undefined ? jsonSchemaProblem(known.inputShape.schema, read.input) : undefined;
    if (problem !== undefined) return supervise({ reason: `the input to ${read.label} does not fit what ${read.executor.id} declares: ${problem}`, evidenceRefs: refs(view) }, `escalate: the input to ${read.label} does not fit`);
  }
  const jobs = reads.map((r) => readJob(stageId, r));
  const what = reads.length === 1 ? reads[0]!.label : `${reads[0]!.label} and ${reads.length - 1} more`;
  return jobs.length === 1 ? dispatch(jobs[0]!, what) : dispatchBatch(jobs, what);
}

// ---------------------------------------------------------------------------
// Failures and grants

/** The newest failed job of a node's, unless a later job of the node settled or the operator has resumed since. */
function lastFailure(view: RunView): { record: EvidenceRecord; stageId: string; summary: string } | undefined {
  for (let i = view.evidence.length - 1; i >= 0; i -= 1) {
    const record = view.evidence[i]!;
    const failure = executorFailureOf(record);
    const producer = isObject(record.payload) ? record.payload["producer"] : undefined;
    // The page's publication and the analysis agent are optional work whose failure is a recorded result, never a stop.
    if (failure !== undefined && isObject(producer) && (producer["executorId"] === PUBLISH_REPORT.id || producer["executorId"] === CODING_AGENT.id)) continue;
    if (failure !== undefined && failure.stageId === COVERED_STAGE) continue;
    if (failure !== undefined && failure.stageId === ANALYZE_STAGE && isObject(producer) && producer["executorId"] === LIST_PULL_FILES.id) continue;
    if (failure !== undefined && isObject(producer) && (producer["executorId"] === PUBLISH_BRANCH.id || producer["executorId"] === CREATE_PULL.id)) continue;
    if (failure !== undefined && isObject(producer) && producer["executorId"] === CODING_AGENT.id && (failure.stageId === FIX_STAGE || failure.stageId === REVIEW_STAGE)) continue;
    if (failure !== undefined && (STAGE_ORDER as readonly string[]).includes(failure.stageId ?? "")) {
      return isStaleFailure(record, view) ? undefined : { record, stageId: failure.stageId!, summary: failure.summary };
    }
    if (isObject(producer) && (STAGE_ORDER as readonly string[]).includes(String(producer["stageId"]))) return undefined;
  }
  return undefined;
}

/** The runner does not serve a read the profile needs: stop before any job, naming the config key. Final: a hub pins runner.json at submission. */
function unservedStop(view: RunView): GraphDecision | undefined {
  if (view.executors === undefined) return undefined;
  const missing = READ_EXECUTORS.filter((pin: ExecutorPin) => {
    const found = view.executors!.find((e) => e.id === pin.id);
    return found === undefined || found.effectGranted === false;
  });
  if (missing.length === 0) return undefined;
  return stop(
    {
      needs: "authority",
      reason: `the runner config does not serve the GitHub reads this graph needs: ${READ_GRANT} (a token that reads Actions) is not set`,
      blocker: `Set ${READ_GRANT} in the runner config (runner.json) to the name of an environment variable holding a token with read access to the repository's Actions. A hub pins runner.json when it accepts a submission, so cancel this run and submit a new one after the change. Not served: ${missing.map((m) => m.id.replace("graphloom.github/", "")).join(", ")}.`,
      retryable: false,
    },
    `stop before any job: ${READ_GRANT} not granted`,
  );
}

export { advanceScanGraph as advance };
