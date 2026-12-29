// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { isDeepStrictEqual } from "node:util";
import type { EvidenceRecord, ValidationInput, ValidationResult, Validator } from "@graphloom/sdk";
import { COMMAND, COVERED_READS, MAX_SUMMARY_BYTES, PUBLISH_REPORT, READ_EXECUTORS } from "./constants.js";
import { commandRuns, isObject } from "./evidence.js";
import { scrubText } from "./scrub.js";
import { analysisLines, analysisOf, finishedAnalyses } from "./analyze.js";
import { coverageLine, coverageState, establishedOf } from "./covered.js";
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

/** The evidence holds a GitHub executor that is not one of the three reads: the graph writes nothing, and a write is a defect. */
function foreignExecutor(evidence: readonly EvidenceRecord[]): string | undefined {
  const reads = new Set<string>([...READ_EXECUTORS.map((e) => e.id), ...COVERED_READS.map((e) => e.id), PUBLISH_REPORT.id]);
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
    const foreign = foreignExecutor(input.evidence);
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
    const foreign = foreignExecutor(input.evidence);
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
    const foreign = foreignExecutor(input.evidence);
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
    default:
      return undefined;
  }
}

export { loadClustered };
