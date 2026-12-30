// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { isDeepStrictEqual } from "node:util";
import type { EvidenceRecord, ValidationInput, ValidationResult, Validator } from "@graphloom/sdk";
import { COMMAND, COVERED_READS, CREATE_PULL, MAX_SUMMARY_BYTES, PUBLISH_BRANCH, PUBLISH_REPORT, READ_EXECUTORS } from "./constants.js";
import { commandRuns, isObject } from "./evidence.js";
import { writeResults } from "./publish-pr.js";
import type { Profile } from "./profile.js";
import { scrubText } from "./scrub.js";
import { analysisLines, analysisOf, finishedAnalyses } from "./analyze.js";
import { coverageLine, coverageState, establishedOf } from "./covered.js";
import { MARKER, branchOf, fixContext, type FixContext } from "./fix.js";
import { excerptKey } from "./cluster.js";
import { summaryBytes, headlineOf } from "./summary.js";
import { asRecorded, firstDifference, loadAll, loadClustered, loadExtracted, loadScan, loadTask, recordedSummary } from "./run-data.js";

const refer = (input: ValidationInput): string[] => input.evidence.map((e) => e.ref);

/**
 * `window-listed`: every listing the profile asks for was read (each workflow, base branch and conclusion), the jobs of each failing
 * run still active in the window were read, and the scan recomputed from those reads is complete or says what it cut.
 */
export const windowListedValidator: Validator = {
  evaluate(input: ValidationInput): ValidationResult {
    const task = loadTask(input.config, input.request);
    if (!task.ok) return { status: task.status, reason: task.reason };
    const scanned = loadScan(task.value, input.evidence);
    if (!scanned.ok) return { status: scanned.status, reason: scanned.reason, ...(scanned.status === "failed" ? { evidenceRefs: refer(input) } : {}) };
    const s = scanned.value.scan;
    return {
      status: "passed",
      reason: `${s.window.key}: ${s.listings.length} listing(s), ${s.runsListed} run(s) listed, ${s.runsConsidered} read for jobs, ${s.failures.length} failed job(s) in the window${s.cutJobs + s.cutRuns > 0 ? `, cut ${s.cutRuns} run(s) and ${s.cutJobs} job(s)` : ""}${s.complete ? "" : " (incomplete)"}`,
      evidenceRefs: refer(input),
    };
  },
};

/** `excerpts-recorded`: one excerpt per failure, within the byte bound, with no secret shape left in it. */
export const excerptsRecordedValidator: Validator = {
  evaluate(input: ValidationInput): ValidationResult {
    const task = loadTask(input.config, input.request);
    if (!task.ok) return { status: task.status, reason: task.reason };
    const scanned = loadScan(task.value, input.evidence);
    if (!scanned.ok) return { status: scanned.status, reason: scanned.reason };
    const extracted = loadExtracted(scanned.value, input.evidence);
    if (!extracted.ok) return { status: extracted.status, reason: extracted.reason };
    const { profile, scan, excerpts } = extracted.value;
    for (const f of scan.failures) {
      const e = excerpts.get(excerptKey(f));
      if (e === undefined) return { status: "failed", reason: `failed job ${f.jobId} (run ${f.runId}) has no excerpt`, evidenceRefs: refer(input) };
      if (e.bytes > profile.extract.maxBytesPerJob) return { status: "failed", reason: `the excerpt of job ${f.jobId} is ${e.bytes} bytes, over the ${profile.extract.maxBytesPerJob} bound`, evidenceRefs: refer(input) };
      if (scrubText(e.text) !== e.text) return { status: "failed", reason: `the excerpt of job ${f.jobId} still holds a secret shape`, evidenceRefs: refer(input) };
    }
    const expired = [...excerpts.values()].filter((e) => e.expired).length;
    return { status: "passed", reason: `${excerpts.size} excerpt(s) of at most ${profile.extract.maxBytesPerJob} bytes${expired > 0 ? `, ${expired} log(s) expired` : ""}`, evidenceRefs: refer(input) };
  },
};

/** `clusters-recorded`: the clusters recomputed from the excerpts account for every failure once, with well-formed fingerprints. */
export const clustersRecordedValidator: Validator = {
  evaluate(input: ValidationInput): ValidationResult {
    const loaded = loadAll(input.config, input.request, input.evidence);
    if (!loaded.ok) return { status: loaded.status, reason: loaded.reason };
    const { scan, clusters } = loaded.value;
    const total = clusters.reduce((n, c) => n + c.failures, 0);
    if (total !== scan.failures.length) return { status: "failed", reason: `the clusters hold ${total} failure(s) of ${scan.failures.length}`, evidenceRefs: refer(input) };
    const seen = new Set<string>();
    for (const c of clusters) {
      if (!/^[0-9a-f]{12}$/.test(c.fingerprint) || seen.has(c.fingerprint)) return { status: "failed", reason: `fingerprint ${c.fingerprint} is malformed or repeated`, evidenceRefs: refer(input) };
      seen.add(c.fingerprint);
    }
    return { status: "passed", reason: `${clusters.length} cluster(s) from ${scan.failures.length} failure(s)`, evidenceRefs: refer(input) };
  },
};

/** The evidence holds a GitHub executor that is none of the reads, the page's publication or, in draft-pr mode, the fork push and the draft pull request: any other write is a defect. */
function foreignExecutor(evidence: readonly EvidenceRecord[], publishing = false): string | undefined {
  const reads = new Set<string>([...READ_EXECUTORS.map((e) => e.id), ...COVERED_READS.map((e) => e.id), PUBLISH_REPORT.id, ...(publishing ? [PUBLISH_BRANCH.id, CREATE_PULL.id] : [])]);
  for (const record of evidence) {
    const producer = isObject(record.payload) ? record.payload["producer"] : undefined;
    const id = isObject(producer) ? producer["executorId"] : undefined;
    if (typeof id === "string" && id.startsWith("graphloom.github/") && !reads.has(id)) return id;
  }
  return undefined;
}

/**
 * `summary-recorded`: the recorded summary is the one recomputed from the evidence and within its byte bound, the ledger write
 * succeeded, and no GitHub effect other than the three reads ran (the graph files, comments and labels nothing).
 */
export const summaryRecordedValidator: Validator = {
  evaluate(input: ValidationInput): ValidationResult {
    const loaded = loadAll(input.config, input.request, input.evidence);
    if (!loaded.ok) return { status: loaded.status, reason: loaded.reason };
    const foreign = foreignExecutor(input.evidence, loaded.value.profile.deliver.mode === "draft-pr");
    if (foreign !== undefined) return { status: "failed", reason: `${foreign} ran: this graph only reads GitHub`, evidenceRefs: refer(input) };
    const recorded = recordedSummary(input.evidence);
    if (!recorded.found) return { status: "inconclusive", reason: "the summary has not been recorded" };
    if (!recorded.ok) return { status: "failed", reason: "the summary record command failed or wrote no JSON", evidenceRefs: refer(input) };
    const size = summaryBytes(recorded.data);
    if (size > MAX_SUMMARY_BYTES) return { status: "failed", reason: `the summary is ${size} bytes, over the ${MAX_SUMMARY_BYTES} a record carries`, evidenceRefs: refer(input) };
    const expected = asRecorded(loaded.value.summary);
    if (!isDeepStrictEqual(expected, recorded.data)) return { status: "failed", reason: `the recorded summary differs from the one recomputed from the evidence (first difference: ${firstDifference(expected, recorded.data)})`, evidenceRefs: refer(input) };
    const ledger = commandRuns(input.evidence, COMMAND.ledgerWrite).at(-1);
    if (ledger === undefined) return { status: "inconclusive", reason: "the ledger has not been advanced" };
    if (!ledger.ok || !/^advanced [0-9a-f]{40,64}$/m.test(ledger.text)) return { status: "failed", reason: `the ledger write did not advance the ref (exit ${ledger.exitCode ?? "none"}): ${ledger.text.trim().slice(-200)}`, evidenceRefs: refer(input) };
    return { status: "passed", reason: headlineOf(loaded.value.window, loaded.value.scan, loaded.value.clusters), evidenceRefs: refer(input) };
  },
};

/**
 * `root-cause-evidenced`: the analyses recomputed from the evidence: every candidate the claim command took has the agent's answer
 * (or the failure it returned), its repository citations were checked, and a verdict of `established` means every claim's citations
 * hold (the excerpt quotes are in what the agent was given, the repository lines say what is quoted). At most `analyze.maxPerRun`
 * clusters were analysed and the graph made no GitHub write.
 */
export const rootCauseEvidencedValidator: Validator = {
  evaluate(input: ValidationInput): ValidationResult {
    const loaded = loadAll(input.config, input.request, input.evidence);
    if (!loaded.ok) return { status: loaded.status, reason: loaded.reason };
    const foreign = foreignExecutor(input.evidence, loaded.value.profile.deliver.mode === "draft-pr");
    if (foreign !== undefined) return { status: "failed", reason: `${foreign} ran: this graph only reads GitHub`, evidenceRefs: refer(input) };
    const view = analysisOf(loaded.value, input.evidence, () => false);
    if (view.candidates.length === 0) return { status: "failed", reason: "no cluster qualifies for analysis, yet Analyze ran", evidenceRefs: refer(input) };
    const last = view.states.at(-1);
    if (last !== undefined && last.kind === "problem") return { status: "failed", reason: last.problem, evidenceRefs: refer(input) };
    const done = finishedAnalyses(view);
    if (done === undefined) return { status: "inconclusive", reason: `the analysis of ${last!.candidate.cluster.fingerprint} is not finished (${last!.kind})` };
    const taken = done.filter((a) => a.status !== "refused").length;
    if (taken > loaded.value.profile.analyze.maxPerRun) return { status: "failed", reason: `${taken} clusters were analysed, over analyze.maxPerRun ${loaded.value.profile.analyze.maxPerRun}`, evidenceRefs: refer(input) };
    for (const a of done) if (a.status === "analyzed" && a.verdict === "established" && (a.problems?.length ?? 0) > 0) return { status: "failed", reason: `${a.fingerprint} is established with open problems`, evidenceRefs: refer(input) };
    // A pull request's cluster is answered for the maintainer's question, and a yes or no stands only on evidence that holds.
    for (const a of done) {
      if (a.status !== "analyzed" || a.owner !== "author") continue;
      if (a.introducedByPull === undefined || a.introducedByPull === "not-applicable") return { status: "failed", reason: `${a.fingerprint} is a pull request's failure with no answer to whether the pull request introduced it`, evidenceRefs: refer(input) };
      if ((a.introducedByPull === "yes" || a.introducedByPull === "no") && (a.pullProblems?.length ?? 0) > 0) return { status: "failed", reason: `${a.fingerprint}: introducedByPull ${a.introducedByPull} has open problems`, evidenceRefs: refer(input) };
    }
    return { status: "passed", reason: analysisLines(done).join(" | ").slice(0, 400), evidenceRefs: refer(input) };
  },
};

/**
 * `coverage-recorded`: every cluster whose cause was established has exactly one verdict, recomputed from the pull request reads
 * in the evidence: the verdicts are a function of the listings and files read, so the validator holds the graph to them, and no
 * GitHub write ran.
 */
export const coverageRecordedValidator: Validator = {
  evaluate(input: ValidationInput): ValidationResult {
    const loaded = loadAll(input.config, input.request, input.evidence);
    if (!loaded.ok) return { status: loaded.status, reason: loaded.reason };
    const foreign = foreignExecutor(input.evidence, loaded.value.profile.deliver.mode === "draft-pr");
    if (foreign !== undefined) return { status: "failed", reason: `${foreign} ran: this graph only reads GitHub`, evidenceRefs: refer(input) };
    const view = analysisOf(loaded.value, input.evidence, () => false);
    const done = finishedAnalyses(view);
    if (done === undefined) return { status: "inconclusive", reason: "the analysis is not finished" };
    const est = establishedOf(loaded.value.clusters, done);
    if (est.length === 0) return { status: "failed", reason: "no cause was established, yet Already covered? ran", evidenceRefs: refer(input) };
    const state = coverageState(loaded.value.profile, loaded.value.window, est, input.evidence, () => false);
    if (state.kind === "reads") return { status: "inconclusive", reason: `the coverage check still needs ${state.reads.length} read(s): ${state.reads[0]!.label}` };
    const seen = new Set(state.verdicts.map((v) => v.fingerprint));
    if (seen.size !== est.length || state.verdicts.length !== est.length) return { status: "failed", reason: "a cluster has no verdict or more than one", evidenceRefs: refer(input) };
    return { status: "passed", reason: state.verdicts.map(coverageLine).join(" | ").slice(0, 400), evidenceRefs: refer(input) };
  },
};

const FIX_STEPS = new Set(["claim", "fix-agent", "status", "base", "check"]);

/**
 * The implementer's edits change the candidate, so the controller hands the observations of the earlier generations (the ledger
 * read, the scan, the analysis, the coverage reads, the fix claim and the implementer's own result) as history. The fix validators
 * recompute from those and the current evidence; the status, the checks, the diff, the review and the delivery are bound to the
 * current candidate and are never taken from history.
 */
const CANDIDATE_BOUND = /^(fix-status|fix-diff|deliver-branch|base-.*|check-.*)$/;
const withHistory = (input: ValidationInput): EvidenceRecord[] => {
  const seen = new Set(input.evidence.map((e) => String(e.ref)));
  const bound = (e: EvidenceRecord): boolean => {
    const id = isObject(e.payload) && isObject(e.payload["command"]) ? e.payload["command"]["id"] : undefined;
    if (typeof id === "string" && CANDIDATE_BOUND.test(id)) return true;
    const key = e.origin?.dispatchKey;
    return typeof key === "string" && key.startsWith("review-");
  };
  return [...(input.history ?? []).filter((e) => !seen.has(String(e.ref)) && !bound(e)), ...input.evidence];
};

function fixCheck(input: ValidationInput): { ctx: Extract<FixContext, { kind: "target" }>; profile: Profile; all: EvidenceRecord[] } | ValidationResult {
  const all = withHistory(input);
  const loaded = loadAll(input.config, input.request, all);
  if (!loaded.ok) return { status: loaded.status, reason: loaded.reason };
  const foreign = foreignExecutor(all, loaded.value.profile.deliver.mode === "draft-pr");
  if (foreign !== undefined) return { status: "failed", reason: `${foreign} ran: this graph only reads GitHub`, evidenceRefs: refer(input) };
  const ctx = fixContext(loaded.value, all, () => false);
  if (ctx.kind === "unsettled") return { status: "inconclusive", reason: ctx.reason };
  if (ctx.kind === "none") return { status: "failed", reason: "no uncovered, consistent cluster to fix, yet the fix ran", evidenceRefs: refer(input) };
  if (ctx.progress.kind === "problem") return { status: "failed", reason: ctx.progress.problem, evidenceRefs: refer(input) };
  return { ctx, profile: loaded.value.profile, all };
}

/**
 * `fix-settled`: the fix attempt is decided from the evidence: refused (the claim, the open-pull-request cap), unfixed with its
 * reason, or verified (reproduced, no protected path, a test among the changes, the checks pass and one fails at the base). Not
 * decided while a claim, the implementer, the status or a check has not run.
 */
export const fixSettledValidator: Validator = {
  evaluate(input: ValidationInput): ValidationResult {
    const r = fixCheck(input);
    if (!("ctx" in r)) return r;
    const p = r.ctx.progress;
    if (p.kind === "next" && FIX_STEPS.has(p.step.kind)) return { status: "inconclusive", reason: `the fix attempt still needs its ${p.step.kind} step` };
    const what = p.kind === "refused" ? `refused: ${p.reason}` : p.kind === "unfixed" && p.at === "fix" ? `unfixed: ${p.reason}` : "verified";
    return { status: "passed", reason: `${r.ctx.target.cluster.fingerprint} ${what}`, evidenceRefs: refer(input) };
  },
};

/** `review-converged`: the reviewer's verdict on the whole diff is recorded: approved, or changes asked for. */
export const reviewConvergedValidator: Validator = {
  evaluate(input: ValidationInput): ValidationResult {
    const r = fixCheck(input);
    if (!("ctx" in r)) return r;
    const p = r.ctx.progress;
    if (p.kind === "refused" || (p.kind === "unfixed" && p.at === "fix")) return { status: "failed", reason: "the fix was not verified, so there is nothing to review", evidenceRefs: refer(input) };
    if (p.kind === "next" && (FIX_STEPS.has(p.step.kind) || p.step.kind === "diff" || p.step.kind === "review-agent")) return { status: "inconclusive", reason: `the review still needs its ${p.step.kind} step` };
    return { status: "passed", reason: p.kind === "unfixed" ? `changes asked for: ${p.reason}` : "approved", evidenceRefs: refer(input) };
  },
};

/** `delivery-whole`: the change is committed on `graphloom/ci-fix/<fingerprint>` and the pull request text carries the cluster's marker. Any push or pull request must be the draft-pr mode's: the fork's branch at that commit, a draft. */
export const deliveryWholeValidator: Validator = {
  evaluate(input: ValidationInput): ValidationResult {
    const r = fixCheck(input);
    if (!("ctx" in r)) return r;
    const p = r.ctx.progress;
    if (p.kind === "next" && p.step.kind === "deliver") return { status: "inconclusive", reason: "the change is not committed yet" };
    if (p.kind !== "ready") return { status: "failed", reason: "the change was not verified and approved, so it cannot be delivered", evidenceRefs: refer(input) };
    const fp = r.ctx.target.cluster.fingerprint;
    if (p.branch === undefined || p.branch.name !== branchOf(fp)) return { status: "failed", reason: "the branch is not graphloom/ci-fix/<fingerprint>", evidenceRefs: refer(input) };
    if (!p.branch.body.includes(MARKER(fp))) return { status: "failed", reason: "the pull request text does not carry the cluster's marker", evidenceRefs: refer(input) };
    const { profile, all } = r;
    if (profile.deliver.mode === "draft-pr") {
      for (const push of writeResults(all, PUBLISH_BRANCH, "publish-branch")) if (push.outcome !== "failed" && (push.github["repository"] !== profile.deliver.pushRepo || push.github["branch"] !== p.branch.name || push.github["commit"] !== p.branch.sha)) return { status: "failed", reason: "a push went to a repository, branch or commit other than the fork's fix branch at the delivered commit", evidenceRefs: refer(input) };
      for (const pull of writeResults(all, CREATE_PULL, "create-pull")) {
        const made = isObject(pull.github["pull"]) ? pull.github["pull"] : undefined;
        if (made !== undefined && made["draft"] !== true) return { status: "failed", reason: "a pull request opened by this graph is not a draft", evidenceRefs: refer(input) };
      }
    }
    return { status: "passed", reason: `${p.branch.name} at ${p.branch.sha.slice(0, 12)}`, evidenceRefs: refer(input) };
  },
};

export function validatorById(id: string): Validator | undefined {
  switch (id) {
    case "window-listed":
      return windowListedValidator;
    case "excerpts-recorded":
      return excerptsRecordedValidator;
    case "clusters-recorded":
      return clustersRecordedValidator;
    case "summary-recorded":
      return summaryRecordedValidator;
    case "root-cause-evidenced":
      return rootCauseEvidencedValidator;
    case "coverage-recorded":
      return coverageRecordedValidator;
    case "fix-settled":
      return fixSettledValidator;
    case "review-converged":
      return reviewConvergedValidator;
    case "delivery-whole":
      return deliveryWholeValidator;
    default:
      return undefined;
  }
}

export { loadClustered };
