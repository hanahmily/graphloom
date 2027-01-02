// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * A small stand-in for the controller that runs the graph's `advance` to its end against a sample world: each read executor
 * answers from the world (`answer`), each command from a stub, a `validate` decision mints the stage's receipts, a stop ends it.
 * The rehearsal scenarios record what it saw (the reads, in call order, and the command outputs), and the tests drive the graph
 * through it.
 */
import type { EvidenceRecord, GraphDecision, JobSpec, Receipt, RunView } from "@graphloom/sdk";
import { CODING_AGENT, COMMAND } from "./constants.js";
import { advanceScanGraph, createGraph } from "./graph.js";
import { loadAll } from "./run-data.js";
import { answer, commandEvidence, readEvidence, REQUEST, type World } from "./samples.js";

export interface Simulated {
  decisions: GraphDecision[];
  jobs: JobSpec[];
  evidence: EvidenceRecord[];
  receipts: Receipt[];
  last: GraphDecision;
  /** The `github` payloads by executor id, in call order: a rehearsal scenario's `reads`. */
  reads: Record<string, unknown[]>;
  /** The jobs dispatched, command ids included, in order. */
  calls: string[];
  /** The summary the graph recorded, when it got that far. */
  summary?: unknown;
}

export interface SimulateOptions {
  config: unknown;
  world: World;
  request?: string;
  /** A job's result in place of the world's: called with the job and its index. */
  override?: (job: JobSpec, index: number) => { exitCode?: number; stdout?: string; github?: Record<string, unknown>; fail?: string } | undefined;
  evidence?: EvidenceRecord[];
  receipts?: Receipt[];
  executors?: RunView["executors"];
  /** What the analysis agent answers for a job (its output), or `{ fail }` for a failure it returns; by default `unknown` confidence. */
  agent?: (job: JobSpec) => { output: unknown } | { fail: string };
  /** The repository at the base head the citation check reads: file path to its lines. */
  repo?: Record<string, string[]>;
  /** The fix's status command output (changed files), the exit of each check at the base and with the change. */
  fixStatus?: string;
  baseExit?: number;
  checkExit?: number;
  /** The graph's own repeated runs of a flaky test: failures of the reproduction at the base (default 6) and of the verification with the change (default 0), and what the locate command prints. */
  reproFailed?: number;
  reproErrored?: number;
  verifyFailed?: number;
  located?: string;
  /** What the first failing run of the reproduction printed (default: a Go test failure that is not the sample cluster's). */
  reproTail?: string;
  jobs?: number;
  maxSteps?: number;
  capture?: RunView[];
}

export function viewOf(over: Partial<RunView>): RunView {
  return {
    runId: "run-ci-scan",
    task: { request: REQUEST },
    current: { stageId: "scan", attempt: 1 },
    receipts: [],
    evidence: [],
    outstanding: [],
    budgets: { agentInvocations: 2, jobs: 400, decisions: 512, corrections: 8 },
    validatorBindings: createGraph().describe(over.config).defaultValidators,
    generation: 1,
    stateRevision: 1,
    activeVersion: "ci-failure-scan@0.1.0",
    ...over,
  };
}

export function simulate(options: SimulateOptions): Simulated {
  const evidence = [...(options.evidence ?? [])];
  const receipts = [...(options.receipts ?? [])];
  const jobs: JobSpec[] = [];
  const decisions: GraphDecision[] = [];
  const calls: string[] = [];
  const reads: Record<string, unknown[]> = {};
  const request = options.request ?? REQUEST;
  const graph = createGraph();
  let jobsLeft = options.jobs ?? 400;
  let last: GraphDecision | undefined;
  let summary: unknown;

  const run = (job: JobSpec): void => {
    const index = jobs.length;
    jobs.push(job);
    jobsLeft -= 1;
    const given = options.override?.(job, index);
    const ref = `e${evidence.length + 1}`;
    if (job.kind === "agent") {
      calls.push(job.executor?.id ?? "agent");
      const answered = options.agent?.(job) ?? { output: { fingerprint: String(job.jobId).replace(/^analyze-/, ""), merges: [], rootCause: "unknown", claims: [], proposedChange: "", confidence: "unknown" } };
      const origin = { by: "graph" as const, ...(job.jobId !== undefined ? { dispatchKey: job.jobId } : {}) };
      const producer = { stageId: job.stageId, purpose: job.purpose, executorId: CODING_AGENT.id };
      if ("fail" in answered) evidence.push({ ref, kind: "other", generation: 1, origin, payload: { executorFailure: { operationId: `op-${index}`, stageId: job.stageId, attempt: 1, status: "failed", summary: answered.fail }, producer } } as EvidenceRecord);
      else evidence.push({ ref, kind: "other", generation: 1, origin, resultSchema: job.resultSchema, payload: { codingAgent: { status: "completed", output: answered.output }, producer } } as EvidenceRecord);
      return;
    }
    if (job.executor !== undefined) {
      const id = job.executor.id;
      calls.push(id);
      if (given?.fail !== undefined) {
        evidence.push({ ref, kind: "other", generation: 1, payload: { executorFailure: { operationId: `op-${index}`, stageId: job.stageId, attempt: 1, status: "failed", summary: given.fail }, producer: { stageId: job.stageId, purpose: job.purpose, executorId: id } } });
        return;
      }
      const github = given?.github ?? answer(options.world, id, job.input as Record<string, unknown>);
      (reads[id] ??= []).push(github);
      evidence.push(readEvidence(ref, job.stageId, id, github));
      return;
    }
    const command = (job.input as { commands: Array<{ id: string; argv: string[] }> }).commands[0]!;
    calls.push(command.id);
    if (given?.exitCode !== undefined || given?.stdout !== undefined) {
      evidence.push(commandEvidence(ref, command.id, { exitCode: given.exitCode ?? 0, ...(given.stdout !== undefined ? { stdout: given.stdout } : {}), argv: command.argv }));
      return;
    }
    if (command.id === COMMAND.ledgerRead) evidence.push(commandEvidence(ref, command.id, { exitCode: 0, stdout: options.world.ledger ?? "ledger absent\nend\n", argv: command.argv }));
    else if (command.id.startsWith("fixcheck-")) evidence.push(commandEvidence(ref, command.id, { exitCode: 0, stdout: `free\nhead ${"a".repeat(40)}\n`, argv: command.argv }));
    else if (command.id.startsWith("reproclaim-")) evidence.push(commandEvidence(ref, command.id, { exitCode: 0, stdout: `claimed ${"9".repeat(40)}\nhead ${"a".repeat(40)}\n`, argv: command.argv }));
    else if (command.id.startsWith("locate-")) evidence.push(commandEvidence(ref, command.id, { exitCode: 0, stdout: `located ${options.located ?? "./series"}\n`, argv: command.argv }));
    else if (command.id.startsWith("repro-") || command.id.startsWith("verify-")) {
      const planned = Number(command.argv[4]);
      const failed = command.id.startsWith("repro-") ? (options.reproFailed ?? 6) : (options.verifyFailed ?? 0);
      const errored = command.id.startsWith("repro-") ? (options.reproErrored ?? 0) : 0;
      const head = `repro ${command.id} runs=${planned} planned=${planned} passed=${planned - failed - errored} failed=${failed} errored=${errored}`;
      const text = `${head}\n${failed > 0 ? `--- first failure\n${options.reproTail ?? "--- FAIL: TestMergeSeries\n    merge_test.go:12: expected 3 series, got 4"}\n` : errored > 0 ? "--- first error\n# series [build failed]\n" : ""}`;
      evidence.push(commandEvidence(ref, command.id, { exitCode: 0, stdout: `${head}\n`, report: text, argv: command.argv }));
    }
    else if (command.id.startsWith("fixclaim-")) evidence.push(commandEvidence(ref, command.id, { exitCode: 0, stdout: `claimed ${"e".repeat(40)}\nhead ${"a".repeat(40)}\n`, argv: command.argv }));
    else if (command.id === "fix-status") {
      const list = options.fixStatus ?? "A\tseries/merge_test.go\nM\tseries/merge.go\n";
      const n = list.split("\n").filter((l) => l !== "").length;
      evidence.push(commandEvidence(ref, command.id, { exitCode: 0, stdout: `status ${n} t0\n`, report: `status ${n} t0\n${list}`, argv: command.argv }));
    }
    else if (command.id === "fix-diff") {
      const text = "diff whole 90 t0\ndiff --git a/series/merge.go b/series/merge.go\n-\treturn len(a) + len(b) + 1\n+\treturn len(a) + len(b)\n";
      evidence.push(commandEvidence(ref, command.id, { exitCode: 0, stdout: "diff whole 90 t0\n", report: text, argv: command.argv }));
    }
    else if (command.id.startsWith("base-")) evidence.push(commandEvidence(ref, command.id, { exitCode: 0, stdout: `  FAIL TestMergeSeries\nbase ${command.id.slice(5)} ${options.baseExit ?? 1}\n`, argv: command.argv }));
    else if (command.id.startsWith("check-")) evidence.push(commandEvidence(ref, command.id, { exitCode: 0, stdout: `  ok\ncheck ${command.id.slice(6)} ${options.checkExit ?? 0}\n`, argv: command.argv }));
    else if (command.id === "deliver-branch") {
      const text = `branch ${command.argv[4]} ${"f".repeat(40)}\n${command.argv[6] ?? ""}\n`;
      evidence.push(commandEvidence(ref, command.id, { exitCode: 0, stdout: text.split("\n")[0]!, report: text, argv: command.argv }));
    } else if (command.id.startsWith("claim-")) evidence.push(commandEvidence(ref, command.id, { exitCode: 0, stdout: `claimed ${"d".repeat(40)}\n`, argv: command.argv }));
    else if (command.id.startsWith("cite-")) {
      const lines = command.argv.slice(4).map((spec) => {
        const at = spec.lastIndexOf(":");
        const file = options.repo?.[spec.slice(0, at)];
        if (file === undefined) return `cite ${spec} nofile`;
        const text = file[Number(spec.slice(at + 1)) - 1];
        return text === undefined || text === "" ? `cite ${spec} noline` : `cite ${spec} ok ${text}`;
      });
      evidence.push(commandEvidence(ref, command.id, { exitCode: 0, stdout: `${lines.join("\n")}\n`, argv: command.argv }));
    } else if (command.id === COMMAND.summaryRecord) {
      const loaded = loadAll(options.config, request, evidence);
      if (!loaded.ok) throw new Error(`the summary was asked for before the evidence allows it: ${loaded.reason}`);
      summary = JSON.parse(JSON.stringify(loaded.value.summary)) as unknown;
      evidence.push(commandEvidence(ref, command.id, { exitCode: 0, stdout: JSON.stringify(summary), report: JSON.stringify(summary), argv: command.argv }));
    } else evidence.push(commandEvidence(ref, command.id, { exitCode: 0, stdout: `advanced ${"c".repeat(40)}\ncur absent\n`, argv: command.argv }));
  };

  for (let step = 0; step < (options.maxSteps ?? 200); step += 1) {
    const view = viewOf({ config: options.config, task: { request }, evidence, receipts, budgets: { agentInvocations: 2, jobs: jobsLeft, decisions: 512, corrections: 8 }, ...(options.executors !== undefined ? { executors: options.executors } : {}) });
    options.capture?.push(structuredClone(view));
    const decision = advanceScanGraph(view);
    decisions.push(decision);
    last = decision;
    const action = decision.action;
    if (action.type === "dispatch") {
      run(action.job);
      continue;
    }
    if (action.type === "dispatch_batch") {
      for (const job of action.jobs) run(job);
      continue;
    }
    if (action.type === "validate") {
      const stage = graph.describe(options.config).stages.find((s) => s.id === action.validate.stageId)!;
      for (const requirementId of stage.requirementIds) {
        receipts.push({ id: `r-${receipts.length}`, stageId: stage.id, requirementId, validatorBinding: { requirementId, validatorId: requirementId, version: "1" }, candidateFingerprint: "fp", evidenceRefs: evidence.map((e) => e.ref), valid: true });
      }
      continue;
    }
    break;
  }
  return { decisions, jobs, evidence, receipts, last: last!, reads, calls, ...(summary !== undefined ? { summary } : {}) };
}
