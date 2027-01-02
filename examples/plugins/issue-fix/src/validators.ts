// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { evidenceOriginOf, isGraphOwn, type AgentSessionView, type EvidenceRecord, type ValidationInput, type ValidationResult, type Validator } from "@graphloom/sdk";
import { ARBITRATE_STAGE, COMMAND, FIX_STAGE, IMPLEMENTER_JOB, REVIEW_STAGE } from "./constants.js";
import { allowedEdits } from "./answers.js";
import { decisionProblems, lintConfigEdits, outOfScope, parseDecisionRecord, type DecisionRecord } from "./decision-record.js";
import {
  agentRuns,
  chronological,
  describeCommand,
  forIdentity,
  latestCheckoutRun,
  latestFile,
  latestRevertedCheckoutRun,
  outputTail,
  patchPaths,
  sameCheckoutJob,
  succeeded,
  type AgentRun,
  type CommandRun,
} from "./evidence.js";
import { benchGateFailures, benchIncomplete, benchPassedReason, parseBenchReport } from "./bench.js";
import { arbitration, judgeArbiterRun } from "./arbitration.js";
import { describeReuse, reuseCandidate, type ReusedRun } from "./final-reuse.js";
import { describeFinding, findingById, findingLedger, passUsable, reviewPhase, settledAway, severityWords } from "./findings.js";
import { ASPECTS } from "./kit/aspects.js";
import { describeTest, regressionState } from "./test-first.js";
import { isUnsettled, issueIdOf } from "./issues.js";
import { describeCoverage, isBlocking, reviewComplete } from "./ocr.js";
import { recordedLeads } from "./review-aspects.js";
import { clip } from "./review-common.js";
import type { ObservedCheck } from "./acceptance-evidence.js";
import { triageOf, triageOverride } from "./triage.js";
import { commandsFor, commandSummary, finalCommands, isTestPath, issueRef, parseProfile, requestedIssue, ProfileError, type Profile, type ProfileCommand } from "./profile.js";
import { changelogSettledStep, integratedBase, refreshes } from "./integrate.js";
import { namesRevertPatchFile, REVERT_PATCH_FILE, revertPatchState } from "./revert-patch.js";

const passed = (reason: string): ValidationResult => ({ status: "passed", reason });
const failed = (reason: string): ValidationResult => ({ status: "failed", reason });
const inconclusive = (reason: string): ValidationResult => ({ status: "inconclusive", reason });

/** A validator that judges against the run's profile, which the controller passes as the task's config. */
function profiled(evaluate: (input: ValidationInput, profile: Profile) => ValidationResult): Validator {
  return {
    evaluate(input) {
      let profile: Profile;
      try {
        profile = parseProfile(input.config);
      } catch (err) {
        if (err instanceof ProfileError) return inconclusive(err.message);
        throw err;
      }
      return evaluate(input, profile);
    },
  };
}

/** The decision-record result contract the implementer's work job carries (graph.ts `implementJob`). */
const DECISION_RECORD_CONTRACT = "decision-record-v2";

/**
 * The implementer's latest decision record in this evidence. A work run that
 * was never held to the decision-record contract (a supervisor's free-form
 * work dispatch carries no `resultSchema`) is not an implementer answer and is
 * skipped; the latest contract-bound run that fails to parse is the problem.
 * When every work run is free-form, no implementer ever answered on this
 * evidence, and the problem says what would satisfy the requirement.
 */
export function implementerRecord(evidence: EvidenceRecord[]): { record?: DecisionRecord; problem?: string; run?: AgentRun } {
  const runs = agentRuns(evidence, FIX_STAGE, "work");
  if (runs.length === 0) return { problem: "the implementer has not run" };
  for (const run of [...runs].reverse()) {
    const parsed = parseDecisionRecord(run.output);
    if ("record" in parsed) return { record: parsed.record, run };
    if (run.record.resultSchema !== undefined) return { problem: `the implementer's decision record is invalid: ${parsed.problem}` };
  }
  return { problem: `no implementer decision record for the current change: only free-form work ran on it (a supervisor's repair job, which carries no result contract); ${HOW_TO_RECORD}` };
}

const HOW_TO_RECORD = `have the implementer record its decisions for the change as it is now: dispatch a work job with resultSchema ${DECISION_RECORD_CONTRACT} that asks it to confirm or update its decision record (the change under review, its test and its revert patch), or reenter Fix, whose implementer pass does the same`;

/** True when a work run in `evidence` was held to the decision-record contract (it answered as the implementer). */
export const hasContractBoundWork = (evidence: EvidenceRecord[]): boolean =>
  agentRuns(evidence, FIX_STAGE, "work").some((r) => r.record.resultSchema !== undefined);

/**
 * Whether a Fix work run answered as the implementer: the graph's own `implementer` job, not a supervisor's work job,
 * whatever result contract the supervisor's was given (the live run hub-a48bc99c: the supervisor's jobs carried
 * decision-record-v2 too). The controller stamps each record with its producer's origin (`EvidenceRecord.origin`, since
 * 0.41.3): the graph's own dispatch key must be `implementer`. A record without one (a state from before) is told by
 * the controller's session key, `implementer` against `work:<executor>`; a run the view lists no session for (a view
 * from before sessions were kept) is the implementer's when it was held to a result contract, as before.
 */
export function answeredAsImplementer(run: AgentRun, sessions: readonly AgentSessionView[] | undefined): boolean {
  if (evidenceOriginOf(run.record) !== "unknown") return isGraphOwn(run.record) && run.record.origin?.dispatchKey === IMPLEMENTER_JOB;
  const session = sessions?.find((s) => s.operationId === run.producer.operationId);
  return session !== undefined ? session.dispatchKey === IMPLEMENTER_JOB : run.record.resultSchema !== undefined;
}

/**
 * The implementer run whose decision record first gave the current
 * `revertPatch` (inline, or the bytes the graph read back from the file it
 * names): the earliest of the latest records that all carry that same patch.
 * A reverted RED counts only when it ran after it, since a record may replace
 * its patch without changing the candidate, and so its digest. Undefined when
 * the latest record has no patch, or the graph has not read the file it names.
 */
export function revertPatchSince(evidence: EvidenceRecord[]): EvidenceRecord | undefined {
  const state = revertPatchState(evidence);
  return state.kind === "patch" ? state.since : undefined;
}

/** The latest work run in `evidence` whose output is a valid decision record. */
function latestRecordRun(evidence: EvidenceRecord[]): AgentRun | undefined {
  return [...agentRuns(evidence, FIX_STAGE, "work")].reverse().find((r) => "record" in parseDecisionRecord(r.output));
}

/**
 * The latest valid decision record from any work run, however later runs answered: what later stages may rely on.
 * A supervisor's record of the change counts on purpose (the commit message, the review's background and the resolver
 * describe the change as it stands); `answeredAsImplementer` is what asks whether the implementer itself gave it.
 */
export function latestImplementerRecord(evidence: EvidenceRecord[]): DecisionRecord | undefined {
  for (const run of [...agentRuns(evidence, FIX_STAGE, "work")].reverse()) {
    const parsed = parseDecisionRecord(run.output);
    if ("record" in parsed) return parsed.record;
  }
  return undefined;
}

/** The planner's latest decision record: the plan, before any round of implementation. */
export function plannerRecord(evidence: EvidenceRecord[]): DecisionRecord | undefined {
  const run = agentRuns(evidence, FIX_STAGE, "diagnostic").filter((r) => r.status === "completed").at(-1);
  const parsed = run === undefined ? undefined : parseDecisionRecord(run.output);
  return parsed !== undefined && "record" in parsed ? parsed.record : undefined;
}

/**
 * The implementer's decision record for a validation: from the current change's evidence, or, when GraphLoom carried the
 * change onto a moved base after the implementer last ran (Integrate), the latest one on record. The record is the
 * implementer's artifact, not workspace bytes; the move made a new candidate no implementer has run on.
 */
function decisionsOf(input: ValidationInput): { record?: DecisionRecord; problem?: string } {
  const own = implementerRecord(input.evidence);
  if (agentRuns(input.evidence, FIX_STAGE, "work").length > 0) {
    // Only free-form work on this change (a supervisor's repair, which moved the candidate): say where the last record is.
    const earlier = own.record === undefined && !hasContractBoundWork(input.evidence) ? latestRecordRun(input.history ?? []) : undefined;
    return earlier === undefined ? own : { problem: `${own.problem}; the latest decision record (${earlier.record.ref}) belongs to an earlier version of the change` };
  }
  const all = chronological([...(input.history ?? []), ...input.evidence]);
  const lastWork = all.reduce((at, e, i) => (agentRuns([e], FIX_STAGE, "work").length > 0 ? i : at), -1);
  const lastMove = refreshes(all).filter((r) => r.payload.moved).at(-1);
  return lastMove !== undefined && lastMove.index > lastWork ? implementerRecord(all) : own;
}

export const decisionsRecorded: Validator = profiled((input, profile) => {
  const { record, problem } = decisionsOf(input);
  if (record === undefined) return inconclusive(problem!);
  const problems = decisionProblems(record, profile);
  return problems.length === 0 ? passed("the decision record is complete") : failed(problems.join("; "));
});

/** A checkout run that can count: prepared, and it changed no file. */
export function cleanRun(run: CommandRun): string | undefined {
  if (run.checkout?.prepared !== true) return `${run.command.id} ran in an unprepared checkout`;
  if (run.checkout.mutations.length > 0) {
    return `the checks in the ${run.checkout.from} checkout that ran ${run.command.id} left files changed: ${run.checkout.mutations.slice(0, 10).join(", ")}`;
  }
  return undefined;
}

/**
 * The profile's pinned checks (`passes` and `builds` commands) that ran clean
 * and succeeded next to the GREEN run on the candidate `digest`: what the pull
 * request may say was verified, from evidence rather than from anyone's prose.
 */
export function verifiedChecks(evidence: EvidenceRecord[], profile: Profile, digest: string | undefined): ProfileCommand[] {
  const green = latestCheckoutRun(evidence, COMMAND.regression, "candidate", digest);
  if (green === undefined) return [];
  const fix = [...commandsFor(profile, "passes"), ...commandsFor(profile, "builds")].filter((c) => {
    const run = sameCheckoutJob(evidence, green, c.id);
    return run !== undefined && cleanRun(run) === undefined && succeeded(run.command);
  });
  // The final tier's commands ran in their own checkout of the same candidate, after review.
  const final = finalCommands(profile).filter((c) => finalRunProblem(resolvedFinalRun(profile, forIdentity(evidence, digest), evidence, c.id, digest).run, c.id) === undefined);
  return [...fix, ...final];
}

/**
 * What the controller's own runs of the pinned checks say about the candidate `digest`, each check, passed or not: what a
 * reviewer and a verifier are told instead of anyone's account of them, and what an acceptance item's check is held to.
 */
export function observedChecks(evidence: EvidenceRecord[], profile: Profile, digest: string | undefined, test: DecisionRecord["test"]): ObservedCheck[] {
  const failure = (run: CommandRun, why: string): string => `(${why}): ${clip(outputTail(run.command, 1_500, profile.runner.reportOutput), 1_500) || "no output"}`;
  const green = latestCheckoutRun(evidence, COMMAND.regression, "candidate", digest, test !== undefined ? profile.runner.argv(test) : undefined);
  const outcome = green !== undefined && test !== undefined ? profile.runner.outcome(reportText(green), test) : undefined;
  const greenProblem = green === undefined ? undefined : (cleanRun(green) ?? (succeeded(green.command) && (outcome === undefined || outcome === "passed") ? undefined : `${outcome !== undefined ? `${outcome}, ` : ""}${describeCommand(green.command)}`));
  const observed = (run: CommandRun | undefined, problem: string | undefined): Pick<ObservedCheck, "status" | "detail"> =>
    run === undefined ? { status: "not run" } : problem === undefined ? { status: "passed" } : { status: "failed", detail: failure(run, problem) };
  const checks: ObservedCheck[] = [
    { id: COMMAND.regression, label: `the regression test${test !== undefined ? ` ${profile.runner.label(test)}` : ""}`, ...observed(green, greenProblem), shows: test !== undefined ? { test: test.name } : "nothing" },
  ];
  for (const c of [...commandsFor(profile, "passes"), ...commandsFor(profile, "builds")]) {
    const run = latestCheckoutRun(evidence, c.id, "candidate", digest);
    checks.push({ id: c.id, label: commandSummary(c), ...observed(run, run === undefined ? undefined : finalRunProblem(run, c.id)), shows: c.requirement === "passes" ? "suite" : "nothing" });
  }
  for (const c of finalCommands(profile)) {
    const { run } = resolvedFinalRun(profile, forIdentity(evidence, digest), evidence, c.id, digest);
    const problem = run === undefined || finalRunPasses(c, run) ? undefined : (finalRunProblem(run, c.id) ?? "its benchmark report does not pass its gates");
    checks.push({ id: c.id, label: commandSummary(c), ...observed(run, problem), ...(run === undefined ? { detail: "it runs once code review passed" } : {}), shows: "report" });
  }
  return checks;
}

export const reportText = (run: CommandRun): string => run.command.report?.text ?? run.command.stdoutTail;

export const reproduces: Validator = profiled((input, profile) => {
  const { record } = decisionsOf(input);
  if (record?.test === undefined) return inconclusive("no regression test is named");
  const testPath = (p: string) => isTestPath(profile, p);
  if (profile.runner.select(record.test) === undefined) return failed(profile.runner.testProblems(record.test, testPath).join("; "));
  // A reverted-candidate retry, when present, is the authoritative RED
  // evidence: it exists only because the plain base checkout could not
  // even build the test alone (see graph.ts), so the base run's own
  // build-failed result no longer speaks for the current RED attempt.
  // Only runs of this test count: a renamed test on an unchanged candidate needs its own RED.
  const argv = profile.runner.argv(record.test);
  // Only a reverted RED of the record's current patch counts: one that ran
  // before the record replaced its patch tested other bytes.
  // A record naming the revert patch file counts no reverted RED until the graph read the file's bytes back.
  const revert = revertPatchState(input.evidence);
  const since = revert.kind === "patch" ? revert.since : undefined;
  const revertedRed =
    revert.kind === "patch" || revert.kind === "none" ? latestRevertedCheckoutRun(input.evidence, COMMAND.regression, input.candidateDigest, argv, since) : undefined;
  if (revertedRed === undefined && revert.kind !== "none" && latestRevertedCheckoutRun(input.evidence, COMMAND.regression, input.candidateDigest, argv) !== undefined) {
    return inconclusive(
      revert.kind === "patch"
        ? "RED has not run with the decision record's current revertPatch"
        : revert.kind === "unread"
        ? `the graph has not read back ${REVERT_PATCH_FILE}, which the decision record names as its revertPatch`
        : revert.reason,
    );
  }
  const red = revertedRed ?? latestCheckoutRun(input.evidence, COMMAND.regression, "base", input.candidateDigest, argv);
  if (red === undefined) {
    const candidate = latestCheckoutRun(input.evidence, COMMAND.regression, "candidate", input.candidateDigest);
    if (candidate !== undefined && !candidate.checkout!.paths.some(testPath)) return failed("the change adds or edits no test files");
    return inconclusive("no RED check ran on the current change");
  }
  const unclean = cleanRun(red);
  if (unclean !== undefined) return failed(unclean);
  const reverted = red.checkout!.reverted === true;
  if (reverted) {
    // The controller lists only `diff --git` headers; a patch written without
    // them (bare `---`/`+++` headers, which git apply also takes) names its
    // files in those, and this run used the record's current patch.
    const listed = red.checkout!.revertedPaths ?? [];
    const touched = listed.length > 0 ? listed : revert.kind === "patch" ? patchPaths(revert.patch) : record.revertPatch !== undefined && !namesRevertPatchFile(record.revertPatch) ? patchPaths(record.revertPatch) : [];
    if (touched.length === 0) return failed("the RED checkout's revert patch reverted no file");
    if (touched.some(testPath)) return failed("the RED checkout's revert patch must not touch test files");
  } else if (red.checkout!.paths.length === 0 || !red.checkout!.paths.every(testPath)) {
    return failed("the RED checkout must apply only test files");
  }
  if (red.command.timedOut === true || red.command.aborted === true || red.command.spawnError !== undefined) {
    return failed(`the RED check did not finish (${describeCommand(red.command)})`);
  }
  const name = profile.runner.label(record.test);
  const where = reverted ? "on the candidate with this round's behavioral fix reverted" : "on the base commit with only the test files applied";
  const outcome = profile.runner.outcome(reportText(red), record.test);
  if (outcome === "failed" && !succeeded(red.command)) return passed(`${name} fails ${where}`);
  if (outcome === "build-failed") return failed(`${name} does not build ${where}; RED must fail by assertion`);
  if (outcome === "setup-failed") return failed(`${name} fails in its setup ${where}, not in the spec; RED must fail by assertion`);
  if (outcome === "panicked") return failed(`${name} panics ${where} instead of failing an assertion; RED must fail by assertion`);
  if (outcome === "passed") return failed(`${name} passes ${where}, so it does not reproduce the bug`);
  return failed(`${name} has no result ${where} (${describeCommand(red.command)})`);
});

export const passes: Validator = profiled((input, profile) => {
  const { record } = decisionsOf(input);
  if (record?.test === undefined) return inconclusive("no regression test is named");
  if (profile.runner.select(record.test) === undefined) return failed(profile.runner.testProblems(record.test, (p) => isTestPath(profile, p)).join("; "));
  const argv = profile.runner.argv(record.test);
  const green = latestCheckoutRun(input.evidence, COMMAND.regression, "candidate", input.candidateDigest, argv);
  if (green === undefined) return inconclusive(`no GREEN check of ${profile.runner.label(record.test)} ran on the current change`);
  const unclean = cleanRun(green);
  if (unclean !== undefined) return failed(unclean);
  const name = profile.runner.label(record.test);
  const outcome = profile.runner.outcome(reportText(green), record.test);
  if (outcome !== "passed" || !succeeded(green.command)) return failed(`${name} does not pass on the change (${outcome}, ${describeCommand(green.command)})`);
  // Only the plain base RED carries finer test identities (Ginkgo specs) to
  // cross-check; a reverted-candidate RED has none here, so this secondary
  // check is simply skipped then, same as when no RED has run at all.
  const red = latestCheckoutRun(input.evidence, COMMAND.regression, "base", input.candidateDigest, argv);
  const missing = profile.runner.missingOnGreen(red !== undefined ? reportText(red) : undefined, reportText(green), record.test);
  if (missing.length > 0) return failed(`GREEN did not pass the spec that failed on the base: ${missing.join("; ")}`);
  const further = commandsFor(profile, "passes");
  for (const c of further) {
    const run = sameCheckoutJob(input.evidence, green, c.id);
    if (run === undefined) return failed(further.length === 1 ? "the affected packages' tests did not run" : `${c.id} did not run`);
    const runUnclean = cleanRun(run);
    if (runUnclean !== undefined) return failed(runUnclean);
    if (!succeeded(run.command)) return failed(further.length === 1 ? `the affected packages' tests fail: ${describeCommand(run.command)}` : describeCommand(run.command));
  }
  return passed(further.length > 0 ? `${record.test.name} and the affected packages pass on the change` : `${record.test.name} passes on the change`);
});

export const builds: Validator = profiled((input, profile) => {
  const green = latestCheckoutRun(input.evidence, COMMAND.regression, "candidate", input.candidateDigest);
  if (green === undefined) return inconclusive("no candidate checks ran on the current change");
  const ids = commandsFor(profile, "builds").map((c) => c.id);
  const problems: string[] = [];
  for (const id of ids) {
    const run = sameCheckoutJob(input.evidence, green, id);
    if (run === undefined) {
      problems.push(`${id} did not run`);
      continue;
    }
    const unclean = cleanRun(run);
    if (unclean !== undefined) problems.push(unclean);
    else if (!succeeded(run.command)) problems.push(describeCommand(run.command));
  }
  return problems.length === 0 ? passed(`${ids.join(", ")} pass on the change`) : failed(problems.join("; "));
});

/** What a change that edits the linters' configuration without the operator's word is told. */
const lintConfigProblem = (paths: string[]): string =>
  `the change edits ${paths.join(", ")}, which configures the repository's linters. Undo that edit: a check is passed by changing the code, not the linter, and a scope exception does not open this file. ` +
  `If a linter refuses a pinned regression test, leave the pinned file as it is, return status blocked and name the pinned test's file and the linter's message: the operator then decides about the test. ` +
  `If the issue itself asks for this configuration change, return status blocked with a draftComment asking the operator to allow it with an answer that has the line "allowEdit: ${paths.join(", ")}".`;

export const inScope: Validator = profiled((input, profile) => {
  const green = latestCheckoutRun(input.evidence, COMMAND.regression, "candidate", input.candidateDigest);
  if (green === undefined) return inconclusive("the current change has not been checked out");
  const { record } = decisionsOf(input);
  // A scope exception is the implementer's own word, so it does not open the linters' configuration: only the operator's answer does.
  const config = lintConfigEdits(green.checkout!.paths, profile, allowedEdits([...(input.history ?? []), ...input.evidence]));
  const outside = outOfScope(green.checkout!.paths, record, profile).filter((p) => !config.includes(p));
  if (config.length > 0) return failed(`${lintConfigProblem(config)}${outside.length > 0 ? ` Also changed outside the write scope: ${outside.join(", ")}` : ""}`);
  return outside.length === 0 ? passed(`${green.checkout!.paths.length} changed paths are within the write scope`) : failed(`changed outside the write scope: ${outside.join(", ")}`);
});

/**
 * The latest run of the `final` tier command `id` on the candidate `digest`: in a
 * plain checkout of the candidate, after preparation. Final commands are not
 * part of GREEN's checkout job, so no other run of them is evidence.
 */
export function finalRun(evidence: EvidenceRecord[], id: string, digest: string | undefined): CommandRun | undefined {
  return latestCheckoutRun(evidence, id, "candidate", digest);
}

/** Why a final run does not count as passed: it did not run, ran dirty, or did not succeed; undefined when it passed. */
export function finalRunProblem(run: CommandRun | undefined, id: string): string | undefined {
  if (run === undefined) return `${id} did not run on the reviewed change`;
  const unclean = cleanRun(run);
  if (unclean !== undefined) return unclean;
  return succeeded(run.command) ? undefined : describeCommand(run.command);
}

/** Whether a final run passed as its requirement judges it: clean and succeeded, and for a benchmark, a complete report whose hard gates hold. */
export function finalRunPasses(c: ProfileCommand, run: CommandRun): boolean {
  if (finalRunProblem(run, c.id) !== undefined) return false;
  if (c.requirement !== "bench-gates") return true;
  const parsed = parseBenchReport(reportText(run));
  return !("problem" in parsed) && benchGateFailures(parsed.report).length === 0 && benchIncomplete(parsed.report).length === 0;
}

/**
 * The run that speaks for final command `id` on candidate `digest`: its own
 * latest run there, or, when no final command ran on this candidate at all,
 * the earlier candidate's pass its unchanged inputs reuse (final-reuse.ts). A
 * reused run that did not pass is no run: a failure is never reused.
 * `current` is the candidate's evidence; `all` every record, oldest first.
 */
export function resolvedFinalRun(profile: Profile, current: EvidenceRecord[], all: EvidenceRecord[], id: string, digest: string | undefined): { run?: CommandRun; reused?: ReusedRun } {
  const own = finalRun(current, id, digest);
  if (own !== undefined) return { run: own };
  // All or nothing: a candidate with any final run of its own is judged on its own runs alone.
  if (finalCommands(profile).some((c) => finalRun(current, c.id, digest) !== undefined)) return {};
  const c = finalCommands(profile).find((f) => f.id === id);
  if (c === undefined) return {};
  const reused = reuseCandidate(profile, all, c, digest, (d) => finalRun(all, id, d));
  return reused !== undefined && finalRunPasses(c, reused.run) ? { run: reused.run, reused } : {};
}

/** A validator's evidence and history as one chronological list: history holds the other candidates' records. */
const everything = (input: { evidence: EvidenceRecord[]; history?: EvidenceRecord[] }): EvidenceRecord[] => chronological([...(input.history ?? []), ...input.evidence]);

export const finalChecks: Validator = profiled((input, profile) => {
  const commands = commandsFor(profile, "final-checks");
  if (commands.length === 0) return inconclusive(`the ${profile.name} profile has no final-checks command`);
  const problems: string[] = [];
  const reused: string[] = [];
  let ran = 0;
  for (const c of commands) {
    const resolved = resolvedFinalRun(profile, input.evidence, everything(input), c.id, input.candidateDigest);
    if (resolved.run !== undefined) ran += 1;
    if (resolved.reused !== undefined) reused.push(describeReuse(c.id, resolved.reused));
    const problem = finalRunProblem(resolved.run, c.id);
    if (problem !== undefined) problems.push(problem);
  }
  if (ran === 0) return inconclusive("the final checks have not run on the current change");
  if (problems.length > 0) return failed(problems.join("; "));
  return passed(`${commands.map((c) => c.id).join(", ")} pass on the reviewed change${reused.length > 0 ? `; ${reused.join("; ")}` : ""}`);
});

/**
 * `bench-gates`: each such command ran in a prepared checkout of the candidate,
 * succeeded and changed no file, and wrote a complete benchmark report in
 * which every hard gate holds (bench.ts). Only the hard gates are judged; a
 * timing in the report can neither pass nor fail it.
 */
export const benchGates: Validator = profiled((input, profile) => {
  const commands = commandsFor(profile, "bench-gates");
  if (commands.length === 0) return inconclusive(`the ${profile.name} profile has no bench-gates command`);
  const problems: string[] = [];
  const reasons: string[] = [];
  let ran = 0;
  for (const c of commands) {
    const resolved = resolvedFinalRun(profile, input.evidence, everything(input), c.id, input.candidateDigest);
    const run = resolved.run;
    if (run !== undefined) ran += 1;
    const problem = finalRunProblem(run, c.id);
    if (problem !== undefined) {
      problems.push(problem);
      continue;
    }
    if (resolved.reused !== undefined) reasons.push(describeReuse(c.id, resolved.reused));
    const parsed = parseBenchReport(reportText(run!));
    if ("problem" in parsed) {
      problems.push(`${c.id}: ${parsed.problem}`);
      continue;
    }
    const gates = benchGateFailures(parsed.report);
    const incomplete = benchIncomplete(parsed.report);
    if (gates.length > 0 || incomplete.length > 0) {
      problems.push(`${c.id}: ${[...gates.map((g) => `hard gate failed, ${g}`), ...(incomplete.length > 0 ? [`the report is incomplete: ${incomplete.slice(0, 5).join("; ")}${incomplete.length > 5 ? `; and ${incomplete.length - 5} more` : ""}`] : [])].join("; ")}`);
    } else {
      reasons.push(`${c.id}: ${benchPassedReason(parsed.report)}`);
    }
  }
  if (ran === 0) return inconclusive("the benchmark has not run on the current change");
  return problems.length === 0 ? passed(reasons.join("; ")) : failed(problems.join("; "));
});

/** Lines a unified diff adds as list items, without the leading `+`. */
export function addedBullets(diff: string): string[] {
  return diff
    .split("\n")
    .filter((l) => /^\+\s*[-*] \S/.test(l) && !l.startsWith("+++"))
    .map((l) => l.slice(1).trim());
}

/** The first release section of a changelog: from the first `## ` heading to the next. */
export function currentRelease(changes: string): { heading: string; body: string } | undefined {
  const lines = changes.split("\n");
  const start = lines.findIndex((l) => /^## \S/.test(l));
  if (start < 0) return undefined;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^## \S/.test(l));
  return { heading: lines[start]!.slice(3).trim(), body: (end < 0 ? rest : rest.slice(0, end)).join("\n") };
}

export const changelogEntry: Validator = profiled((input, profile) => {
  if (profile.changelog === undefined) return inconclusive(`the ${profile.name} profile names no changelog`);
  const path = profile.changelog.path;
  const file = latestFile(input.evidence, path, input.candidateDigest);
  if (file === undefined) return inconclusive(`${path} was not observed for the current change`);
  const green = latestCheckoutRun(input.evidence, COMMAND.regression, "candidate", input.candidateDigest);
  const diff = green !== undefined ? sameCheckoutJob(input.evidence, green, COMMAND.changesDiff) : undefined;
  if (diff === undefined) return inconclusive(`the ${path} diff was not recorded for the current change`);
  const release = currentRelease(file.bytes);
  if (release === undefined) return failed(`${path} has no "## " release section`);
  const added = addedBullets(diff.command.stdoutTail);
  if (added.length === 0) return failed(`the change adds no entry to ${path}`);
  const sectionLines = new Set(release.body.split("\n").map((l) => l.trim()));
  return added.some((b) => sectionLines.has(b))
    ? passed(`${path} has a new entry under ${release.heading}`)
    : failed(`the new ${path} entry is not under the current release ${release.heading}`);
});

/** The latest code review pass on the change `digest` names. */
export function latestCodeReview(evidence: EvidenceRecord[], digest: string | undefined): AgentRun | undefined {
  return agentRuns(evidence, REVIEW_STAGE, "review").filter((r) => digest !== undefined && r.record.candidateDigest === digest).at(-1);
}

/**
 * Review convergence's acceptance rule: the latest pass on the current change
 * ran in this generation, read-only, finished, covered every file and gave
 * every status; no finding awaits verification or observation; every finding
 * that pass raised was dismissed; and none is confirmed or disputed. History
 * rebuilds the ledger; it never stands in for the current pass. It reads
 * nothing repository-specific.
 */
export const codeReview: Validator = {
  evaluate(input: ValidationInput) {
    const run = latestCodeReview(input.evidence, input.candidateDigest);
    if (run === undefined) return inconclusive("the code has not been reviewed on the current change");
    if (!run.producer.readOnly) return failed("the code review must come from a read-only review job");
    if (run.status !== "completed") return failed(`the code reviewer did not finish (${run.status})`);
    // The profile's regression runner judges the behavioral findings' regression tests; without a profile none can hold.
    let profile: Profile | undefined;
    try {
      profile = input.config !== undefined ? parseProfile(input.config) : undefined;
    } catch (err) {
      if (!(err instanceof ProfileError)) throw err;
    }
    const all = chronological([...(input.history ?? []), ...input.evidence]);
    // Rulings count only on a design-ruling receipt minted under the binding admitted now.
    const ledger = findingLedger(all, { ...(input.receipts !== undefined ? { receipts: input.receipts } : {}), ...(input.validatorBindings !== undefined ? { bindings: input.validatorBindings } : {}), ...(profile !== undefined ? { profile } : {}) });
    const pass = ledger.passes.find((p) => p.run.record.ref === run.record.ref)!;
    if (pass.report === undefined) return failed(pass.problem!);
    const { report } = pass;
    if (!reviewComplete(report)) return failed(`the code review did not cover every file: ${describeCoverage(report)}`);
    if (pass.missingStatus.length > 0) return failed(`the code review gave no status for open finding(s) ${pass.missingStatus.map(issueIdOf).join(", ")}`);
    if ((pass.leadProblems ?? []).length > 0) return failed(`the code review's lead statuses do not read: ${pass.leadProblems!.slice(0, 3).join("; ")}`);
    // Every aspect's latest pass on the change, not only the last one: each owes its own aspect's statuses and leads. A discovery
    // round reviews all three aspects; a verify-only round's one pass covers every aspect.
    const onChange = ledger.passes.filter((p) => p.digest === input.candidateDigest);
    const stuck = [...new Set(onChange.map((p) => p.aspect))].map((a) => onChange.filter((p) => p.aspect === a).at(-1)!).find((p) => !passUsable(p));
    if (stuck !== undefined) return failed(`the latest ${stuck.aspect === "all" ? "" : `${stuck.aspect} `}review pass is not usable: ${stuck.report === undefined ? (stuck.problem ?? "no result") : stuck.missingStatus.length > 0 ? `no status for ${stuck.missingStatus.map(issueIdOf).join(", ")}` : (stuck.leadProblems ?? []).length > 0 ? stuck.leadProblems!.slice(0, 2).join("; ") : describeCoverage(stuck.report)}`);
    // A finding raised from a lead rests on it: the lead recomputes from the groundwork recorded on the candidate it was raised on.
    for (const f of ledger.findings.filter((x) => x.lead !== undefined && x.state !== "dismissed")) {
      const leads = recordedLeads(forIdentity(all, f.raisedOn));
      if (leads !== undefined && !leads.some((l) => l.id === f.lead!.id && l.kind === f.lead!.kind)) return failed(`${issueIdOf(f.id)} was raised from lead ${f.lead!.id} (${f.lead!.kind}), which does not recompute from the groundwork recorded on that change`);
    }
    const waiting = ledger.findings.filter((f) => f.state === "pending");
    if (waiting.length > 0) return inconclusive(`finding(s) ${waiting.map((f) => issueIdOf(f.id)).join(", ")} await verification`);
    if (input.candidateDigest !== undefined && reviewPhase(ledger, input.candidateDigest).phase === "discovery") {
      const missing = ASPECTS.filter((a) => !onChange.some((p) => p.aspect === a));
      if (missing.length > 0) return failed(`the change has no ${missing.join(", ")} review pass: a discovery round reviews every aspect`);
    }
    const blocking = ledger.findings.filter((f) => f.state === "confirmed" || f.state === "disputed");
    if (blocking.length > 0) {
      return failed(`${blocking.length} ${severityWords(blocking)} finding(s) confirmed or disputed: ${blocking.slice(0, 3).map((f) => describeFinding(f, input.candidateDigest)).join("; ")}`);
    }
    // The issues file's rule, which the ledger's implies: no P0 or P1 issue open, reopened, or fixed but not verified.
    const unsettled = ledger.issues.issues.filter(isUnsettled);
    if (unsettled.length > 0) return failed(`${unsettled.length} critical or high issue(s) not done: ${unsettled.map((i) => `${i.id} ${i.status}`).join(", ")}`);
    // A finding a ruling dismissed counts as dismissed; one the operator deferred no longer blocks.
    const survived = pass.raised.filter((id) => !settledAway(findingById(ledger, id)));
    if (survived.length > 0) return failed(`the latest pass raised finding(s) ${survived.map(issueIdOf).join(", ")} that verification did not dismiss`);
    // Test-first: a fixed behavioral finding's regression test is part of this change, byte for byte as it failed on the reviewed change, and passes on it.
    const digest = input.candidateDigest;
    const dropped = ledger.findings.filter((f) => f.state === "fixed" && f.reproduction !== undefined && (profile === undefined || digest === undefined || regressionState(all, profile, f.reproduction.test, digest).kind !== "holds"));
    if (dropped.length > 0) {
      return failed(`the regression test of ${dropped.map((f) => `${issueIdOf(f.id)} (${describeTest(f.reproduction!.test)})`).join(", ")} does not hold on the current change: its file must be part of it, byte for byte as it failed on the reviewed change, and pass`);
    }
    const fixed = ledger.findings.filter((f) => f.state === "fixed").length;
    const dismissed = ledger.findings.filter((f) => f.state === "dismissed").length;
    const deferred = ledger.findings.filter((f) => f.state === "deferred").length;
    const lower = report.comments.filter((c) => !isBlocking(c)).length;
    const settled = [
      ...(fixed > 0 ? [`${fixed} fixed`] : []),
      ...(dismissed > 0 ? [`${dismissed} dismissed`] : []),
      ...(deferred > 0 ? [`${deferred} deferred by the operator as open design questions`] : []),
      ...(ledger.rulings.length > 0 ? [`${ledger.rulings.length} design ruling(s)`] : []),
    ];
    // Comments raised after the discovery rounds are follow-ups, not findings: they never block.
    const later = ledger.followUps.length;
    return passed(
      `the code review ${describeCoverage(report)} and left no critical or high finding open${settled.length > 0 ? ` (${settled.join(", ")})` : ""}${later > 0 ? `; ${later} follow-up(s) raised after the discovery rounds` : ""}${lower > 0 ? `; ${lower} lower-severity comment(s)` : ""}`,
    );
  },
};

/**
 * `triage-decision`: the reads Triage decides from answer for the issue the
 * request names, and the decision recomputes from them and the request's
 * override (triage.ts). Passes on a
 * skip as well as on a proceed: both are decisions, and the reason names
 * which, so the receipt records the pull request a skip rests on. Inconclusive
 * while a read is missing or the timeline's last page was not reached without
 * finding a pull request. It reads the receipt's own evidence only, so a
 * recheck on resume sees what the first validation saw.
 */
export const triageDecisionValidator: Validator = profiled((input, profile) => {
  const issue = input.request === undefined ? undefined : requestedIssue(input.request, profile);
  if (issue === undefined) return inconclusive(`the request names no ${profile.issues.owner}/${profile.issues.repo} issue`);
  const overridden = triageOverride(input.request!);
  if ("problem" in overridden) return failed(overridden.problem);
  const got = triageOf(input.evidence, profile, issue, overridden.override);
  if ("missing" in got) return inconclusive(`${got.missing} has not been read for ${issueRef(profile, issue)}`);
  if (got.triage.kind === "unresolved") return inconclusive(got.triage.problem);
  return passed(`${got.triage.outcome === "skip" ? "skip" : "proceed"}: ${got.triage.message}`);
});

/**
 * `design-ruling`: the decision of this Arbitrate visit on the design point
 * waiting (the first design conflict no ruling holds for). It passes on the
 * operator's answer to that point (a ruling naming it, or a decline), or on
 * an arbiter's ruling that is not over the run's cap, came from a fresh
 * session that never wrote, reviewed or verified the change, rules on that
 * point with design statements quoted from the pinned texts and code
 * citations that match the candidate, and whose proof tests' recorded runs
 * behave as it claimed.
 */
export const designRuling: Validator = profiled((input, profile) => {
  const all = chronological([...(input.history ?? []), ...input.evidence]);
  const arb = arbitration(all, { profile, ...(input.receipts !== undefined ? { receipts: input.receipts } : {}), ...(input.validatorBindings !== undefined ? { bindings: input.validatorBindings } : {}) });
  // The point the graph pinned for this visit; the ledger a validator sees may lack the review pass that raised it.
  const point = arb.point;
  if (point === undefined) return inconclusive("no design point was recorded for this Arbitrate visit");
  const id = issueIdOf(point);
  // The newest decision of this visit: the operator's after the arbiter's, since the operator answers what the arbiter could not decide.
  const approval = arb.approval;
  const run = arb.runs.at(-1);
  if (approval !== undefined && (run === undefined || approval.index > run.index)) {
    if (approval.decision === "decline") return passed(`the operator declined to rule on ${id}; the design point is deferred and listed as an open design question; leave along ${ARBITRATE_STAGE} → ${REVIEW_STAGE}`);
    if (approval.finding === undefined || approval.ruling === undefined) return failed("the operator's design-ruling approval names no finding or no ruling");
    if (approval.finding !== point) return failed(`the operator's ruling names ${issueIdOf(approval.finding)}, but the design point waiting is ${id}`);
    return passed(`the operator ruled ${approval.ruling} on ${id}${approval.note !== undefined && approval.note.trim() !== "" ? `: ${approval.note.trim()}` : ""}; leave along ${exitFor(approval.ruling)}`);
  }
  if (run === undefined) return inconclusive(`neither the arbiter nor the operator has ruled on ${id}`);
  if (arb.capped) return failed(`the run already holds ${arb.arbiterRulings} arbiter ruling(s), its review.maxRulings; the operator rules on ${id}`);
  const judged = judgeArbiterRun(arb, run, { profile, evidence: all, digest: input.candidateDigest });
  if (judged.kind === "observe") return inconclusive(`the candidate files the ruling cites have not been observed: ${judged.paths.join(", ")}`);
  if (judged.kind === "format") return inconclusive(`the ruling's proof test(s) have not been formatted with the profile's formatter: ${judged.tests.map((t) => t.path).join(", ")}`);
  if (judged.kind === "rules") return inconclusive(`the ruling's proof test(s) have not been checked against the repository's testing rules: ${judged.tests.map((t) => t.path).join(", ")}`);
  if (judged.kind === "proofs") return inconclusive(`the ruling's proof test(s) have not run: ${judged.tests.map((t) => t.path).join(", ")}`);
  if (judged.kind === "problems") return failed(judged.problems.slice(0, 5).join("; "));
  if (judged.kind === "undecidable") return failed(`the arbiter could not decide ${id}; the operator rules on it`);
  return passed(
    `an independent arbiter ruled ${judged.result.ruling} on ${id}, with ${judged.result.design.length} quoted design statement(s), ${judged.result.code.length} code citation(s) that match the change and ${judged.result.proofTests.length} proof test(s) that behaved as claimed; leave along ${exitFor(judged.result.ruling)}: ${judged.result.summary}`,
  );
});

/** The out-edge of Arbitrate that fits a ruling: back to Fix to correct the change, or on to Review. */
export const exitFor = (ruling: string): string => (ruling === "review-stands" ? `${ARBITRATE_STAGE} → ${FIX_STAGE}` : `${ARBITRATE_STAGE} → ${REVIEW_STAGE}`);

/**
 * Integrate's requirement with the profile's changelog (docs/design-issue-fix-graph.md, "The changelog after an
 * integration"): the change sits on the base (`integratedBase`) and, when the profile names a changelog and Fix has not
 * worked on the change since the latest move, the changelog's entries were checked after it. Without a config, as
 * `integratedBase` alone.
 */
export const integratedWithChangelog: Validator = {
  evaluate(input) {
    const base = integratedBase.evaluate(input) as ValidationResult;
    if (base.status !== "passed" || input.config === undefined) return base;
    let profile: Profile;
    try {
      profile = parseProfile(input.config);
    } catch (err) {
      if (err instanceof ProfileError) return inconclusive(err.message);
      throw err;
    }
    const s = changelogSettledStep([...(input.history ?? []), ...input.evidence], profile.changelog?.path, input.candidateDigest);
    if (s === undefined || s.kind === "settled") return s?.kind === "settled" && s.wrote ? { ...base, reason: `${base.reason}; ${s.reason}` } : base;
    if (s.kind === "failed") return failed(s.reason);
    return inconclusive(`${profile.changelog!.path} was not checked after the integration: ${s.reason}`);
  },
};

const VALIDATORS: Record<string, Validator> = {
  "triage-decision": triageDecisionValidator,
  "design-ruling": designRuling,
  "decisions-recorded": decisionsRecorded,
  "red-reproduces": reproduces,
  "green-passes": passes,
  "build-checks": builds,
  "write-scope": inScope,
  "changes-entry": changelogEntry,
  "open-code-review": codeReview,
  "final-checks": finalChecks,
  "bench-gates": benchGates,
  "integrated-base": integratedWithChangelog,
};

/** A shipped validator; it reads the run's profile from `ValidationInput.config`. */
export function validatorById(id: string): Validator | undefined {
  return VALIDATORS[id];
}

/**
 * The shipped validators with `config` bound, for a caller that evaluates
 * them in-process rather than through a plugin host, which attaches it.
 */
export function validatorsFor(config: unknown): Record<string, Validator> {
  return Object.fromEntries(
    Object.entries(VALIDATORS).map(([id, v]) => [id, { evaluate: (input: ValidationInput) => v.evaluate({ ...input, config: input.config ?? config }) }]),
  );
}
