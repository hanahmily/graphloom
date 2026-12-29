// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { EvidenceRecord, ValidationStatus, Validator } from "@graphloom/sdk";
import { COMMAND, GET_JOB_LOG, LIST_JOBS, LIST_WORKFLOW_RUNS } from "./constants.js";
import { createGraph } from "./graph.js";
import { CONSISTENT_WORLD, MIXED_WORLD, ONE_CLUSTER_WORLD, PR_CAUSED_WORLD, QUIET_WORLD, REQUEST, commandEvidence, readEvidence, sampleConfig } from "./samples.js";
import { simulate } from "./simulate.js";

/** One expected outcome, derived from a requirement statement rather than from any validator's code. */
export interface QualificationCase {
  validatorId: string;
  name: string;
  evidence: EvidenceRecord[];
  expected: ValidationStatus;
  /** The profile set the case is judged under (the sample's when absent). */
  config?: unknown;
}

export interface QualificationReport {
  ok: boolean;
  summary: string;
  /** Cases the candidate got wrong, as "validatorId: name (expected X, got Y)". */
  candidateMismatches: string[];
  /** Cases the old version got wrong: the reproduced defect. */
  baselineMismatches: string[];
}

type ValidatorLookup = (validatorId: string) => Validator | undefined;

const CONFIG = sampleConfig();
const full = (world = ONE_CLUSTER_WORLD): EvidenceRecord[] => simulate({ config: CONFIG, world }).evidence;
const oneCluster = full();
const quiet = full(QUIET_WORLD);
const prCaused = full(PR_CAUSED_WORLD);
const mixed = full(MIXED_WORLD);

const ANALYZE_CONFIG = sampleConfig({ analyze: { enabled: true } });
const FP = "fdf026ad633b";
const analysed = simulate({
  config: ANALYZE_CONFIG,
  world: CONSISTENT_WORLD,
  repo: { "series/merge.go": ["package series", "func Merge(a, b []int) int {", "\treturn len(a) + len(b) + 1", "}"] },
  agent: () => ({
    output: {
      fingerprint: FP,
      merges: [],
      rootCause: "Merge counts one series too many",
      claims: [{ statement: "Merge adds one", citations: [{ source: "repo", fingerprint: "", path: "series/merge.go", line: 3, quote: "len(a) + len(b) + 1" }] }],
      proposedChange: "drop the + 1",
      confidence: "established",
    },
  }),
}).evidence;
const FIX_CONFIG = sampleConfig({ analyze: { enabled: true }, fix: { enabled: true, checks: [{ id: "unit", argv: ["go", "test", "./..."] }] } });
const delivered = simulate({
  config: FIX_CONFIG,
  world: CONSISTENT_WORLD,
  repo: { "series/merge.go": ["package series", "func Merge(a, b []int) int {", "\treturn len(a) + len(b) + 1", "}"] },
  agent: (job) => {
    if (job.resultSchema === "ci-root-cause-v1") {
      return { output: { fingerprint: FP, merges: [], rootCause: "Merge counts one series too many", claims: [{ statement: "Merge adds one", citations: [{ source: "repo", fingerprint: "", path: "series/merge.go", line: 3, quote: "len(a) + len(b) + 1" }] }], proposedChange: "drop the + 1", confidence: "established" } };
    }
    if (job.resultSchema === "ci-fix-v1") return { output: { fingerprint: FP, summary: "drop the + 1", cause: "an off-by-one", reproduced: true, regressionTests: ["series/merge_test.go"] } };
    return { output: { fingerprint: FP, verdict: "approve", addressesCause: true, findings: [] } };
  },
}).evidence;
const fixCase = (validatorId: string, name: string, evidence: EvidenceRecord[], expected: ValidationStatus): QualificationCase => ({ validatorId, name, evidence, expected, config: FIX_CONFIG });
const isAgent = (e: EvidenceRecord): boolean => (e as { resultSchema?: string }).resultSchema !== undefined;
const rootCause = (name: string, evidence: EvidenceRecord[], expected: ValidationStatus): QualificationCase => ({ validatorId: "root-cause-evidenced", name, evidence, expected, config: ANALYZE_CONFIG });

const executorOf = (e: EvidenceRecord): string | undefined => {
  const p = (e.payload as { producer?: { executorId?: string } }).producer;
  return p?.executorId;
};
const commandOf = (e: EvidenceRecord): string | undefined => (e.payload as { command?: { id?: string } }).command?.id;
const without = (evidence: EvidenceRecord[], drop: (e: EvidenceRecord) => boolean): EvidenceRecord[] => evidence.filter((e) => !drop(e));
const lastIndex = (evidence: EvidenceRecord[], pick: (e: EvidenceRecord) => boolean): number => evidence.map(pick).lastIndexOf(true);
const withoutLast = (evidence: EvidenceRecord[], pick: (e: EvidenceRecord) => boolean): EvidenceRecord[] => evidence.filter((_, i) => i !== lastIndex(evidence, pick));
const rewriteCommand = (evidence: EvidenceRecord[], id: string, outcome: { exitCode: number; stdout?: string; report?: string }): EvidenceRecord[] =>
  evidence.map((e) => (commandOf(e) === id ? commandEvidence(e.ref, id, outcome) : e));

const window = (name: string, evidence: EvidenceRecord[], expected: ValidationStatus): QualificationCase => ({ validatorId: "window-listed", name, evidence, expected });
const excerpts = (name: string, evidence: EvidenceRecord[], expected: ValidationStatus): QualificationCase => ({ validatorId: "excerpts-recorded", name, evidence, expected });
const clusters = (name: string, evidence: EvidenceRecord[], expected: ValidationStatus): QualificationCase => ({ validatorId: "clusters-recorded", name, evidence, expected });
const summarized = (name: string, evidence: EvidenceRecord[], expected: ValidationStatus): QualificationCase => ({ validatorId: "summary-recorded", name, evidence, expected });

const summaryOf = (evidence: EvidenceRecord[]): Record<string, unknown> => JSON.parse((evidence.find((e) => commandOf(e) === COMMAND.summaryRecord)!.payload as { command: { stdoutTail: string } }).command.stdoutTail) as Record<string, unknown>;
const recordSummary = (evidence: EvidenceRecord[], change: (s: Record<string, unknown>) => Record<string, unknown>): EvidenceRecord[] => {
  const text = JSON.stringify(change(summaryOf(evidence)));
  return rewriteCommand(evidence, COMMAND.summaryRecord, { exitCode: 0, stdout: text, report: text });
};

const github = (e: EvidenceRecord): Record<string, unknown> => (e.payload as { github: Record<string, unknown> }).github;
const retitled = (evidence: EvidenceRecord[], id: string, change: (g: Record<string, unknown>) => Record<string, unknown>): EvidenceRecord[] =>
  evidence.map((e) => (executorOf(e) === id ? readEvidence(e.ref, "scan", id, change(structuredClone(github(e)))) : e));

const foreignWrite = readEvidence("w1", "summarize", "graphloom.github/create-pull-request-review", { operation: "create-pull-request-review" });

/** Positive and negative cases for every shipped validator. */
const coverage = (name: string, evidence: EvidenceRecord[], expected: ValidationStatus): QualificationCase => ({ validatorId: "coverage-recorded", name, evidence, expected, config: ANALYZE_CONFIG });
const stageOf = (e: EvidenceRecord): string | undefined => (e.payload as { producer?: { stageId?: string } } | undefined)?.producer?.stageId;

export const QUALIFICATION_CASES: readonly QualificationCase[] = [
  fixCase("fix-settled", "a verified fix: claimed, implemented, the checks run at the base and with the change", delivered, "passed"),
  fixCase("fix-settled", "the check at the base missing", without(delivered, (e) => commandOf(e) === "base-unit"), "inconclusive"),
  fixCase("review-converged", "the reviewer approved the whole diff", delivered, "passed"),
  fixCase("review-converged", "the diff not read yet", without(delivered, (e) => commandOf(e) === "fix-diff"), "inconclusive"),
  fixCase("delivery-whole", "the change committed on the branch with the marker", delivered, "passed"),
  fixCase("delivery-whole", "the commit missing", without(delivered, (e) => commandOf(e) === "deliver-branch"), "inconclusive"),
  fixCase("delivery-whole", "a scan with nothing to fix", oneCluster, "failed"),
  coverage("the open and closed pull requests read, a verdict for the established cause", analysed, "passed"),
  coverage("the pull request reads missing", without(analysed, (e) => stageOf(e) === "covered"), "inconclusive"),
  coverage("only the open listing read", without(analysed, (e) => stageOf(e) === "covered" && (e.payload as { github?: { query?: { state?: string } } }).github?.query?.state === "closed"), "inconclusive"),
  coverage("a scan whose cause was not established", oneCluster, "failed"),
  rootCause("an analysis claimed, answered and its citation checked", analysed, "passed"),
  rootCause("the agent's answer missing", without(analysed, isAgent), "inconclusive"),
  rootCause("the check of the citations missing", without(analysed, (e) => commandOf(e) === `cite-${FP}`), "inconclusive"),
  rootCause("no claim taken", without(analysed, (e) => commandOf(e) === `claim-${FP}`), "inconclusive"),
  rootCause("a claim command that failed", rewriteCommand(analysed, `claim-${FP}`, { exitCode: 1, stdout: "" }), "failed"),
  rootCause("a scan with no cluster to analyse", oneCluster, "failed"),
  window("a window with failures, listed and read", oneCluster, "passed"),
  window("a window with no failure is a complete scan", quiet, "passed"),
  window("a window of pull request, base and mixed failures", prCaused, "passed"),
  window("nothing read yet", [], "inconclusive"),
  window("the ledger not read", without(oneCluster, (e) => commandOf(e) === COMMAND.ledgerRead), "inconclusive"),
  window("a ledger read that failed", rewriteCommand(oneCluster, COMMAND.ledgerRead, { exitCode: 1, stdout: "" }), "failed"),
  window("a ledger read that printed nothing it should", rewriteCommand(oneCluster, COMMAND.ledgerRead, { exitCode: 0, stdout: "hello\n" }), "failed"),
  window("a listing still to read", withoutLast(oneCluster, (e) => executorOf(e) === LIST_WORKFLOW_RUNS.id), "inconclusive"),
  window("the jobs of a failing run still to read", without(oneCluster, (e) => executorOf(e) === LIST_JOBS.id), "inconclusive"),
  window("a listing that says more runs exist is a scan that names itself incomplete, not a failure", retitled(oneCluster, LIST_WORKFLOW_RUNS.id, (g) => ({ ...g, page: { ...(g["page"] as Record<string, unknown>), complete: false, nextCursor: "2" } })), "passed"),

  excerpts("every failed job's excerpt read", oneCluster, "passed"),
  excerpts("an expired log, a lost runner, a rate limit and a timeout are results", mixed, "passed"),
  excerpts("a window without failure needs no excerpt", quiet, "passed"),
  excerpts("the log still to read", without(oneCluster, (e) => executorOf(e) === GET_JOB_LOG.id), "inconclusive"),
  excerpts("the scan not done", [], "inconclusive"),

  clusters("the clusters recomputed from the excerpts", oneCluster, "passed"),
  clusters("pull request and base failures clustered", prCaused, "passed"),
  clusters("the excerpts not read", without(oneCluster, (e) => executorOf(e) === GET_JOB_LOG.id), "inconclusive"),

  summarized("the summary recorded and the ledger advanced", oneCluster, "passed"),
  summarized("the mixed window's summary", mixed, "passed"),
  summarized("the summary not recorded", without(oneCluster, (e) => commandOf(e) === COMMAND.summaryRecord || commandOf(e) === COMMAND.ledgerWrite), "inconclusive"),
  summarized("the ledger not advanced", without(oneCluster, (e) => commandOf(e) === COMMAND.ledgerWrite), "inconclusive"),
  summarized("a summary whose headline says nothing failed", recordSummary(oneCluster, (s) => ({ ...s, headline: "no failures" })), "failed"),
  summarized("a summary with a cluster dropped", recordSummary(oneCluster, (s) => ({ ...s, clusters: [] })), "failed"),
  summarized("a summary over the record's bound", recordSummary(oneCluster, (s) => ({ ...s, padding: "x".repeat(12_000) })), "failed"),
  summarized("a summary record that failed", rewriteCommand(oneCluster, COMMAND.summaryRecord, { exitCode: 1, stdout: "" }), "failed"),
  summarized("a ledger write that lost the race", rewriteCommand(oneCluster, COMMAND.ledgerWrite, { exitCode: 75, stdout: "" }), "failed"),
  summarized("a ledger write that did not advance", rewriteCommand(oneCluster, COMMAND.ledgerWrite, { exitCode: 0, stdout: "nothing\n" }), "failed"),
  summarized("a GitHub write ran: this graph only reads", [...oneCluster, foreignWrite], "failed"),
];

/**
 * Qualify a candidate's validators against the cases. With a baseline, the old version must get at least one case wrong: a repair
 * has to reproduce the defect it fixes.
 */
export function qualifyValidators(candidate: ValidatorLookup, baseline?: ValidatorLookup): QualificationReport {
  const candidateMismatches = mismatches(candidate);
  const baselineMismatches = baseline ? mismatches(baseline) : [];
  const total = QUALIFICATION_CASES.length;
  let summary: string;
  if (candidateMismatches.length > 0) {
    summary = `candidate fails ${candidateMismatches.length} of ${total} qualification cases: ${candidateMismatches.join("; ")}`;
  } else if (baseline && baselineMismatches.length === 0) {
    summary = `the old version passes all ${total} qualification cases, so no defect is reproduced`;
  } else {
    summary = `candidate passes all ${total} qualification cases` + (baseline ? `; the old version fails ${baselineMismatches.join("; ")}` : "");
  }
  return { ok: candidateMismatches.length === 0 && (!baseline || baselineMismatches.length > 0), summary, candidateMismatches, baselineMismatches };
}

function mismatches(lookup: ValidatorLookup): string[] {
  return QUALIFICATION_CASES.flatMap((c) => {
    const got = outcome(lookup, c);
    return got === c.expected ? [] : [`${c.validatorId}: ${c.name} (expected ${c.expected}, got ${got})`];
  });
}

function outcome(lookup: ValidatorLookup, c: QualificationCase): string {
  const validator = lookup(c.validatorId);
  if (validator === undefined) return "no validator";
  const definition = createGraph().describe(c.config ?? CONFIG);
  const requirementId = definition.defaultValidators.find((b) => b.validatorId === c.validatorId)!.requirementId;
  const statement = definition.requirements.find((r) => r.id === requirementId)!.statement;
  try {
    const result = validator.evaluate({ requirementId, statement, evidence: c.evidence, config: c.config ?? CONFIG, request: REQUEST });
    return (result as { status: string }).status;
  } catch (err) {
    return `a throw (${err instanceof Error ? err.message : String(err)})`;
  }
}
