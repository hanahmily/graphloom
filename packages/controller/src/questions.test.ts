// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertGraphAction,
  createScriptedGraph,
  dispatch,
  observe,
  RequestRefusedError,
  returnToNormal,
  stop,
  supervise,
  validate,
  type EvidenceRecord,
  type GraphDefinition,
  type JobSpec,
  type RunView,
  type ScriptedAdvance,
  type Validator,
} from "@graphloom/sdk";
import { createScriptedRunner, type JobContext } from "@graphloom/runner";
import { createScriptedSupervisor, type SupervisorInput, type SupervisorProposal } from "@graphloom/supervisor";
import { createController, loadRunState, toRunView } from "./index.js";
import { observeContinuation } from "./managed.js";
import { answerRefusal, repeatedAfterAnswer, sameBlockerText, IMPLICIT_QUESTION_ID, MAX_STOP_BLOCKER_CHARS, openQuestion, OPERATOR_ANSWER_TRIGGER, questionRefusal, routeQuestionDecline, type OperatorAnswerPayload } from "./questions.js";
import { classifyStop, FINAL_STOP_HELD_REMEDY } from "./stop-class.js";
import { returnToGraphOnResume } from "./resume-recovery.js";
import type { DurableRunState } from "./state.js";
import { HELLO_VERSION } from "./testing/hello-version.js";

const execFileAsync = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const helloBundle = path.join(path.resolve(here, "../../.."), "examples/plugins/hello");

const temps: string[] = [];
afterEach(async () => {
  while (temps.length > 0) await rm(temps.pop()!, { recursive: true, force: true });
});

const definition: GraphDefinition = {
  graphId: "hello",
  version: HELLO_VERSION,
  stages: [
    { id: "write", name: "Write", requirementIds: ["greeting-bytes"] },
    { id: "review", name: "Review", requirementIds: ["independent-review"] },
  ],
  requirements: [
    {
      id: "greeting-bytes",
      statement:
        "GREETING.txt contains exactly the UTF-8 bytes Hello, GraphLoom!\\n and is the only changed path in the workspace (excluding Git metadata).",
      evidenceSchema: "workspace-bytes-v1",
    },
    {
      id: "independent-review",
      statement: "An independent read-only reviewer approves the current GREETING.txt revision against the pinned task.",
      evidenceSchema: "review-verdict-v1",
    },
  ],
  defaultValidators: [
    { requirementId: "greeting-bytes", validatorId: "exact-greeting", version: "1" },
    { requirementId: "independent-review", validatorId: "independent-reviewer", version: "1", independence: "separate-reviewer" },
  ],
};
const latest = (evidence: EvidenceRecord[], kind: string) => [...evidence].reverse().find((e) => e.kind === kind)?.payload as Record<string, unknown> | undefined;
const validators: Record<string, Validator> = {
  "exact-greeting": {
    evaluate: ({ evidence }) => (latest(evidence, "file")?.bytes === "Hello, GraphLoom!\n" ? { status: "passed", reason: "ok" } : { status: "inconclusive", reason: "missing" }),
  },
  "independent-reviewer": {
    evaluate: ({ evidence }) => (latest(evidence, "review")?.verdict === "approved" ? { status: "passed", reason: "ok" } : { status: "inconclusive", reason: "missing" }),
  },
};

function graph(advances: ScriptedAdvance[]) {
  const views: RunView[] = [];
  const plugin = createScriptedGraph({
    definition,
    advances: advances.map((step) => (view: RunView, i: number) => {
      views.push(view);
      return typeof step === "function" ? step(view, i) : step;
    }),
  });
  return { plugin, views };
}

/** Counts every job the runner is asked to run. */
function countingRunner() {
  const jobs: JobSpec[] = [];
  const agent = async (job: JobSpec, ctx: JobContext) => {
    jobs.push(job);
    if (job.purpose === "review") return { status: "ok" as const, summary: "approved", evidence: [{ kind: "review" as const, payload: { verdict: "approved" } }] };
    await writeFile(path.join(ctx.worktreePath, "GREETING.txt"), "Hello, GraphLoom!\n");
    return { status: "ok" as const, summary: "wrote" };
  };
  return { jobs, runner: createScriptedRunner({ jobs: [agent, agent, agent, agent] }) };
}

/** Write is accepted, then the graph hands the review stage to the supervisor. */
const acceptsWriteThenSupervises: ScriptedAdvance[] = [
  dispatch({ stageId: "write", kind: "agent", purpose: "work", instruction: "write", writeScope: ["GREETING.txt"] }, "write"),
  observe({ paths: ["GREETING.txt"], includeWorkspaceManifest: true }, "observe"),
  validate({ stageId: "write" }, "validate write"),
  supervise({ reason: "the review raised a design point the graph cannot settle" }, "hand over"),
];

const QUESTION = { id: "grain", text: "Should the counter be kept per row or per batch? The issue says both." };
const asks = stop({ reason: "needs maintainer decision", blocker: "the grain of the counter is a design choice", retryable: false, question: QUESTION }, "ask the operator");

async function stoppedOnQuestion(runId: string, question: typeof asks = asks) {
  const env = await makeEnv();
  const controller = createController();
  const first = countingRunner();
  const report = await controller.run({
    taskPath: env.taskPath,
    plugin: graph(acceptsWriteThenSupervises).plugin,
    validators,
    runner: first.runner,
    supervisor: createScriptedSupervisor({ decisions: [question] }),
    stateRoot: env.stateRoot,
    runId,
  });
  return { controller, report, firstJobs: first.jobs };
}

function first0Views(state: DurableRunState) {
  return toRunView(state).operatorAnswers;
}

describe("a supervisor stop that asks the operator a question (§19)", () => {
  it("waits for the answer: not final in the ordinary sense, shown with the question and both commands", async () => {
    const { controller, report } = await stoppedOnQuestion("asks");
    expect(report).toMatchObject({ status: "stopped", stopReason: "needs maintainer decision", stopRetryable: false });
    expect(report.openQuestion).toMatchObject({
      id: "grain",
      text: QUESTION.text,
      answerCommand: 'graphloom resume asks --answer grain --text "<answer>"',
      declineCommand: 'graphloom resume asks --decline grain --reason "<why>"',
    });
    expect(report.openQuestion!.implicit).toBeUndefined();
    expect(report.blocker).toContain("the grain of the counter is a design choice");
    expect(report.blocker).toContain("graphloom resume asks --answer grain");
    const state = await loadRunState(report.stateDir);
    expect(state.stopClass).toMatchObject({ by: "supervisor", retryable: false, question: { id: "grain", text: QUESTION.text, resumeCommand: "graphloom resume asks" } });
    expect(classifyStop(state)!.kind).toBe("supervisor stop (waiting for an operator answer to grain)");
    // The hub sees an operator decision, and why.
    expect(observeContinuation(state)).toMatchObject({ kind: "operator", cause: "question" });
    const inspected = await controller.inspect(report.stateDir);
    expect(inspected.openQuestion).toMatchObject({ id: "grain" });
  }, 60_000);

  it("holds the stop on a plain resume and refuses a wrong question id, recording nothing", async () => {
    const { controller, report } = await stoppedOnQuestion("holds");
    const before = await loadRunState(report.stateDir);
    const idle = graph([]);
    const held = await controller.resume({ runRef: report.stateDir, plugin: idle.plugin, validators, runner: countingRunner().runner, supervisor: createScriptedSupervisor({ decisions: [] }) });
    expect(held).toMatchObject({ status: "stopped", stopReason: "needs maintainer decision", generation: before.generation });
    expect(held.openQuestion?.id).toBe("grain");
    expect(idle.views).toEqual([]);
    expect((await loadRunState(report.stateDir)).remedies?.at(-1)).toMatchObject({ remedy: FINAL_STOP_HELD_REMEDY });

    const wrong = controller.resume({
      runRef: report.stateDir,
      plugin: idle.plugin,
      validators,
      runner: countingRunner().runner,
      answer: { questionId: "schema", decision: "answer", text: "per row" },
    });
    await expect(wrong).rejects.toThrow(RequestRefusedError);
    await expect(wrong).rejects.toThrow('run holds waits for an answer to question "grain", not "schema"');
    const after = await loadRunState(report.stateDir);
    expect(after.evidence.some((e) => (e.payload as { type?: string } | undefined)?.type === "operator-answer")).toBe(false);
    expect(openQuestion(after)?.id).toBe("grain");
  }, 60_000);

  it("continues from the existing state on an answer: evidence recorded, the supervisor's next episode starts with it, accepted stages are not run again", async () => {
    const { controller, report, firstJobs } = await stoppedOnQuestion("answers");
    expect(firstJobs.map((j) => j.stageId)).toEqual(["write"]);
    const before = await loadRunState(report.stateDir);
    const writeReceipts = before.receipts.filter((r) => r.stageId === "write" && r.valid);
    expect(writeReceipts).toHaveLength(1);

    const seen: SupervisorInput[] = [];
    const resumedGraph = graph([
      // After the supervisor's return the graph goes on with Review; Write is not dispatched again.
      dispatch({ stageId: "review", kind: "agent", purpose: "review", instruction: "review", readOnly: true }, "review"),
      validate({ stageId: "review" }, "validate review"),
      stop({ reason: "complete", blocker: "none" }, "done"),
    ]);
    const second = countingRunner();
    const done = await controller.resume({
      runRef: report.stateDir,
      plugin: resumedGraph.plugin,
      validators,
      runner: second.runner,
      supervisor: createScriptedSupervisor({
        decisions: [
          (input): SupervisorProposal => {
            seen.push(input);
            return returnToNormal({ summary: "the operator chose per row; the graph reviews" }, "act on the answer");
          },
        ],
      }),
      answer: { questionId: "grain", decision: "answer", text: "Per row: batches are an implementation detail.", operator: "maintainer" },
    });
    expect(done.status, `${done.stopReason}: ${done.blocker}`).toBe("succeeded");
    expect(second.jobs.map((j) => j.stageId)).toEqual(["review"]);
    // The graph reads the operator's answer from its view, as generic data; it held none before the answer.
    expect(first0Views(before)).toBeUndefined();
    expect(resumedGraph.views.at(-1)?.operatorAnswers).toEqual([
      { questionId: "grain", question: QUESTION.text, answer: "Per row: batches are an implementation detail.", at: expect.any(String), operator: "maintainer" },
    ]);
    // One intervention, the answer; both supervisor turns and both agent jobs are in the cost ledger.
    expect((await loadRunState(report.stateDir)).runCost).toMatchObject({ interventions: { count: 1, byKind: { answer: 1 } }, jobs: { count: 2 }, supervisor: { count: 2 } });

    // The supervisor's episode started with the question and the answer.
    expect(seen).toHaveLength(1);
    const input = seen[0]!;
    expect(input.trigger.code).toBe(OPERATOR_ANSWER_TRIGGER);
    expect(input.trigger.message).toContain(QUESTION.text);
    expect(input.trigger.message).toContain("Per row: batches are an implementation detail.");
    expect(input.caseFile?.answers).toEqual([
      expect.objectContaining({ questionId: "grain", question: QUESTION.text, answer: "Per row: batches are an implementation detail.", operator: "maintainer", askedIn: before.recoveryEpisodeId }),
    ]);

    const state = await loadRunState(report.stateDir);
    const answers = state.evidence.filter((e) => (e.payload as { type?: string } | undefined)?.type === "operator-answer");
    expect(answers).toHaveLength(1);
    const payload = answers[0]!.payload as OperatorAnswerPayload;
    expect(payload).toMatchObject({ questionId: "grain", decision: "answer", text: "Per row: batches are an implementation detail.", operator: "maintainer", stopReason: "needs maintainer decision", askedIn: before.recoveryEpisodeId });
    expect(answers[0]!.generation).toBeGreaterThan(before.generation);
    // The operator's own decision: origin `operator`, no job and so no dispatch key.
    expect(answers[0]!.origin).toEqual({ by: "operator" });
    expect(input.trigger.evidenceRefs?.[0]).toBe(answers[0]!.ref);
    // The receipt Write earned before the stop is the one the run completed on.
    expect(state.receipts.filter((r) => r.stageId === "write" && r.valid).map((r) => r.id)).toEqual(writeReceipts.map((r) => r.id));
    expect(state.remedies?.some((r) => r.condition === "operator answered question grain")).toBe(true);
    expect(state.remedies?.some((r) => r.remedy === "ran the graph again: the operator answered question grain")).toBe(true);
  }, 60_000);

  it("keeps the question when a resume's preflight stops the run on something else, so it is answered once that is fixed", async () => {
    const { controller, report } = await stoppedOnQuestion("preflight");
    const worktree = (await loadRunState(report.stateDir)).worktreePath;
    const branch = (await execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: worktree })).stdout.trim();
    await execFileAsync("git", ["checkout", "-q", "-b", "elsewhere"], { cwd: worktree });
    const answer = { questionId: "grain", decision: "answer" as const, text: "per row" };
    const mismatch = await controller.resume({ runRef: report.stateDir, plugin: graph([]).plugin, validators, runner: countingRunner().runner, answer });
    expect(mismatch.stopReason).toBe("worktree mismatch");
    expect(mismatch.openQuestion?.id).toBe("grain");
    const stopped = await loadRunState(report.stateDir);
    expect(stopped.evidence.some((e) => (e.payload as { type?: string } | undefined)?.type === "operator-answer")).toBe(false);
    expect(observeContinuation(stopped)).toMatchObject({ kind: "operator", cause: "pin-drift" });

    await execFileAsync("git", ["checkout", "-q", branch], { cwd: worktree });
    const triggers: string[] = [];
    const resumed = await controller.resume({
      runRef: report.stateDir,
      plugin: graph([stop({ reason: "paused", blocker: "test ends here" }, "pause")]).plugin,
      validators,
      runner: countingRunner().runner,
      supervisor: createScriptedSupervisor({ decisions: [(input) => { triggers.push(input.trigger.code); return returnToNormal({ summary: "act" }, "act"); }] }),
      answer,
    });
    expect(resumed.stopReason).toBe("paused");
    expect(triggers).toEqual([OPERATOR_ANSWER_TRIGGER]);
    expect((await loadRunState(report.stateDir)).pendingQuestion).toBeUndefined();
  }, 60_000);

  it("flags a stop that repeats the blocker after the operator's answer as a loop, not a fresh question (§8.1)", async () => {
    const { controller, report } = await stoppedOnQuestion("loops");
    const again = await controller.resume({
      runRef: report.stateDir,
      plugin: graph([]).plugin,
      validators,
      runner: countingRunner().runner,
      supervisor: createScriptedSupervisor({ decisions: [asks] }),
      answer: { questionId: "grain", decision: "answer", text: "Per row.", operator: "maintainer" },
    });
    expect(again).toMatchObject({ status: "stopped", stopReason: "needs maintainer decision", stopRetryable: false });
    expect(again.openQuestion).toBeUndefined();
    expect(again.blocker).toMatch(/^Possible defect, a loop: this stop repeats the blocker the operator already answered \(question grain, answer ev-/);
    expect(again.blocker).toContain("Question not asked again");
    const state = await loadRunState(report.stateDir);
    const answerRef = state.evidence.find((e) => (e.payload as { type?: string } | undefined)?.type === "operator-answer")!.ref;
    expect(state.stopClass).toMatchObject({ by: "supervisor", retryable: false, loop: { questionId: "grain", answerRef } });
    expect(state.stopClass!.question).toBeUndefined();
    expect(observeContinuation(state)).toMatchObject({ kind: "operator", cause: "possible-defect" });
    // Nothing is left to answer.
    await expect(controller.resume({ runRef: report.stateDir, plugin: graph([]).plugin, validators, runner: countingRunner().runner, answer: { questionId: "grain", decision: "answer", text: "again" } })).rejects.toThrow(/waits for no answer/);
  }, 60_000);

  it("compares blockers by their words: a changed number is another question, changed punctuation is the same one", () => {
    expect(sameBlockerText("Deploy version 1?", "Deploy version 2?")).toBe(false);
    expect(sameBlockerText("Proceed with deployment?", "Proceed with deployment.")).toBe(true);
    const evidence = [{ ref: "ev-1", payload: { type: "operator-answer", decision: "answer", stopReason: "r", questionId: "q", question: "Deploy version 1?" } }] as never;
    expect(repeatedAfterAnswer({ evidence }, "r", ["Deploy version 2?"])).toBeUndefined();
    expect(repeatedAfterAnswer({ evidence }, "r", ["deploy version 1"])).toMatchObject({ questionId: "q", answerRef: "ev-1" });
  });

  it("asks a different question after an answer as a fresh one, and a stop that declares what it needs by that need", async () => {
    const { controller, report } = await stoppedOnQuestion("fresh");
    const other = stop({ reason: "needs maintainer decision", blocker: "the retention window is undefined", retryable: false, question: { id: "retention", text: "How many days must the audit rows be kept before they are purged?" } }, "ask something else");
    const next = await controller.resume({
      runRef: report.stateDir, plugin: graph([]).plugin, validators, runner: countingRunner().runner,
      supervisor: createScriptedSupervisor({ decisions: [other] }),
      answer: { questionId: "grain", decision: "answer", text: "Per row." },
    });
    expect(next.openQuestion).toMatchObject({ id: "retention" });
    const state = await loadRunState(report.stateDir);
    expect(state.stopClass!.loop).toBeUndefined();
    expect(observeContinuation(state)).toMatchObject({ cause: "question" });
    const needing = await stoppedOnQuestion("needs", stop({ reason: "needs-token", blocker: "the push token is not granted", retryable: false, needs: "authority" }, "needs a grant"));
    expect(observeContinuation(await loadRunState(needing.report.stateDir))).toMatchObject({ kind: "operator", cause: "authority" });
    const bare = await stoppedOnQuestion("bare", stop({ reason: "gave-up", blocker: "cannot proceed", retryable: false }, "gives up"));
    expect(observeContinuation(await loadRunState(bare.report.stateDir))).toMatchObject({ kind: "operator", cause: "possible-defect" });
  }, 90_000);

  it("declines: records the decline and leaves the run stopped, final, waiting for nothing", async () => {
    const { controller, report } = await stoppedOnQuestion("declines");
    const idle = graph([]);
    // `--decline grain` arrives as an approval decline; the graph declares no approval grain, so it is the question's.
    const declined = await controller.resume({
      runRef: report.stateDir,
      plugin: idle.plugin,
      validators,
      runner: countingRunner().runner,
      approval: { approvalId: "grain", decision: "decline", reason: "out of scope for this issue", operator: "maintainer" },
    });
    expect(declined).toMatchObject({ status: "stopped", stopReason: "needs maintainer decision", stopRetryable: false });
    expect(declined.openQuestion).toBeUndefined();
    expect(declined.blocker).toMatch(/^the operator declined question grain: out of scope for this issue/);
    expect(idle.views).toEqual([]);
    const state = await loadRunState(report.stateDir);
    expect(state.evidence.at(-1)!.payload).toMatchObject({ type: "operator-answer", questionId: "grain", decision: "decline", reason: "out of scope for this issue", operator: "maintainer" });
    expect(classifyStop(state)!.kind).toBe("supervisor stop (final)");
    expect(observeContinuation(state)).toMatchObject({ kind: "operator", cause: "question" });
    // Neither an answer nor another decline is taken now, and a plain resume holds the stop.
    await expect(controller.resume({ runRef: report.stateDir, plugin: idle.plugin, validators, runner: countingRunner().runner, answer: { questionId: "grain", decision: "answer", text: "per row" } })).rejects.toThrow(/waits for no answer/);
    expect((await controller.resume({ runRef: report.stateDir, plugin: idle.plugin, validators, runner: countingRunner().runner })).status).toBe("stopped");
    expect(idle.views).toEqual([]);
    // The run's cost ledger (docs §10.1): the write job and the supervisor's turn ran, neither reported usage
    // (scripted), and the operator stepped in twice: the decline, then a plain resume the final stop held.
    const ledger = (await loadRunState(report.stateDir)).runCost!;
    expect(ledger).toMatchObject({ since: "intake", jobs: { count: 1, withUsage: 0 }, supervisor: { count: 1, withUsage: 0 }, interventions: { count: 2, byKind: { decline: 1, resume: 1 } } });
    expect(ledger.stoppedAt).toEqual(expect.any(String));
  }, 60_000);

  it("answers a final supervisor stop that asked no question (an older run's) as question stop", async () => {
    const legacy = stop({ reason: "Blocked on a user design ruling", blocker: "the role grants are the maintainer's call", retryable: false }, "stop");
    const { controller, report } = await stoppedOnQuestion("legacy", legacy);
    expect(report.openQuestion).toMatchObject({ id: IMPLICIT_QUESTION_ID, implicit: true, text: "the role grants are the maintainer's call", answerCommand: 'graphloom resume legacy --answer stop --text "<answer>"' });
    // A run saved before questions existed has no question in its class: the same.
    const state = await loadRunState(report.stateDir);
    expect(state.stopClass).toEqual({ by: "supervisor", retryable: false, reason: "Blocked on a user design ruling" });
    const seen: string[] = [];
    const resumed = await controller.resume({
      runRef: report.stateDir,
      plugin: graph([stop({ reason: "paused", blocker: "test ends here" }, "pause")]).plugin,
      validators,
      runner: countingRunner().runner,
      supervisor: createScriptedSupervisor({
        decisions: [
          (input) => {
            seen.push(input.trigger.code, input.caseFile?.answers?.[0]?.answer ?? "");
            return returnToNormal({ summary: "act on it" }, "act");
          },
        ],
      }),
      answer: { questionId: "stop", decision: "answer", text: "grant read-only to the reporting role" },
    });
    expect(resumed.stopReason).toBe("paused");
    expect(seen).toEqual([OPERATOR_ANSWER_TRIGGER, "grant read-only to the reporting role"]);
  }, 60_000);

  it("records a supervisor stop that names no reason or blocker of its own with its decision's stated reason, so the operator sees why", async () => {
    const bare = { reason: "only the operator can settle the design conflict", action: { type: "stop" as const, stop: {} } } as unknown as SupervisorProposal;
    const { report } = await stoppedOnQuestion("bare", bare as unknown as typeof asks);
    expect(report).toMatchObject({ status: "stopped", stopReason: bare.reason, blocker: bare.reason, stopRetryable: true });
    const state = await loadRunState(report.stateDir);
    expect(state.stopClass).toEqual({ by: "supervisor", retryable: true, reason: bare.reason });
    // The hub shows the blocker, never "unknown" alone.
    const { managedObservation } = await import("./managed.js");
    expect(managedObservation(state)).toMatchObject({ blocker: bare.reason, continuation: { kind: "operator" } });
  }, 60_000);

  it("a graph's own stop may ask: it waits for the answer, which opens a supervisor episode that carries it", async () => {
    const env = await makeEnv();
    const controller = createController();
    const report = await controller.run({
      taskPath: env.taskPath,
      plugin: graph([
        dispatch({ stageId: "write", kind: "agent", purpose: "work", instruction: "write", writeScope: ["GREETING.txt"] }, "write"),
        observe({ paths: ["GREETING.txt"], includeWorkspaceManifest: true }, "observe"),
        validate({ stageId: "write" }, "validate write"),
        stop({ reason: "needs maintainer decision", blocker: "the plan needs a decision", retryable: false, question: QUESTION }, "ask"),
      ]).plugin,
      validators,
      runner: countingRunner().runner,
      stateRoot: env.stateRoot,
      runId: "graph-asks",
    });
    expect(report).toMatchObject({ status: "stopped", stopReason: "needs maintainer decision", stopRetryable: false });
    expect(report.openQuestion).toMatchObject({ id: "grain", text: QUESTION.text, askedBy: "graph", answerCommand: 'graphloom resume graph-asks --answer grain --text "<answer>"' });
    expect(report.blocker).toContain("the plan needs a decision\nWaiting for the operator's answer to question grain");
    const state = await loadRunState(report.stateDir);
    expect(state.stopClass).toMatchObject({ by: "graph", retryable: false, question: { id: "grain" } });
    expect(observeContinuation(state)).toMatchObject({ kind: "operator", cause: "question" });

    const seen: SupervisorInput[] = [];
    const resumed = await controller.resume({
      runRef: report.stateDir,
      plugin: graph([
        dispatch({ stageId: "review", kind: "agent", purpose: "review", instruction: "review", readOnly: true }, "review"),
        validate({ stageId: "review" }, "validate review"),
        stop({ reason: "complete", blocker: "none" }, "done"),
      ]).plugin,
      validators,
      runner: countingRunner().runner,
      supervisor: createScriptedSupervisor({
        decisions: [(input): SupervisorProposal => { seen.push(input); return returnToNormal({ summary: "act on the answer" }, "the answer settles it"); }],
      }),
      answer: { questionId: "grain", decision: "answer", text: "Per row.", operator: "maintainer" },
    });
    expect(resumed.status, `${resumed.stopReason}: ${resumed.blocker}`).toBe("succeeded");
    expect(seen[0]!.trigger.code).toBe(OPERATOR_ANSWER_TRIGGER);
    expect(seen[0]!.trigger.message).toContain("question grain that the graph stopped on");
    expect(seen[0]!.trigger.message).toContain("Per row.");
  }, 60_000);

  it("never cuts a long stop blocker silently: the whole text is evidence, the blocker ends at a sentence and names it", async () => {
    const env = await makeEnv();
    const sentence = (n: number) => `Decision ${n} needs the operator: keep the current shape, or move the check to the caller.`;
    const long = Array.from({ length: 200 }, (_, i) => sentence(i + 1)).join(" ");
    expect(long.length).toBeGreaterThan(MAX_STOP_BLOCKER_CHARS);
    const controller = createController();
    const report = await controller.run({
      taskPath: env.taskPath,
      plugin: graph([stop({ reason: "needs maintainer decision", blocker: long, retryable: false }, "long")]).plugin,
      validators,
      runner: countingRunner().runner,
      stateRoot: env.stateRoot,
      runId: "long-blocker",
    });
    expect(report.blocker!.length).toBeLessThanOrEqual(MAX_STOP_BLOCKER_CHARS);
    const state = await loadRunState(report.stateDir);
    const kept = state.evidence.find((e) => (e.payload as { type?: string } | undefined)?.type === "stop-text")!;
    expect(kept.payload).toMatchObject({ type: "stop-text", field: "blocker", stopReason: "needs maintainer decision" });
    expect(state.stopEvidenceRefs).toContain(kept.ref);
    // inspect reads the whole text back from the evidence store (a long payload is stored apart from state.json).
    const inspected = await controller.inspect(report.stateDir);
    expect(inspected.stopText?.ref).toBe(kept.ref);
    expect(inspected.stopText?.text === long).toBe(true);
    expect(report.blocker).toMatch(new RegExp(`caller\\.\\n\\(clipped at ${MAX_STOP_BLOCKER_CHARS} of ${long.length} characters; full text: evidence ${kept.ref}, graphloom inspect long-blocker shows it as stopText\\)$`));
    expect(long.startsWith(report.blocker!.slice(0, report.blocker!.indexOf("\n(clipped")))).toBe(true);
  }, 60_000);

  it("keeps a short blocker beside a question whole, and a long one as evidence before the answer commands", async () => {
    const env = await makeEnv();
    const long = Array.from({ length: 80 }, (_, i) => `Point ${i + 1} is open.`).join(" ");
    expect(long.length).toBeGreaterThan(800);
    const controller = createController();
    const report = await controller.run({
      taskPath: env.taskPath,
      plugin: graph([stop({ reason: "needs maintainer decision", blocker: long, retryable: false, question: QUESTION }, "ask")]).plugin,
      validators,
      runner: countingRunner().runner,
      stateRoot: env.stateRoot,
      runId: "long-asks",
    });
    expect((await controller.inspect(report.stateDir)).stopText?.text === long).toBe(true);
    expect(report.blocker).toMatch(/is open\.\n\(clipped at 800 of \d+ characters; full text: evidence [^,]+, graphloom inspect long-asks shows it as stopText\)\nWaiting for the operator's answer to question grain: /);
    expect(report.blocker).toContain('Answer: graphloom resume long-asks --answer grain --text "<answer>"');
  }, 60_000);
});

describe("questions (unit)", () => {
  const stopped = (over: Partial<DurableRunState> = {}) =>
    ({
      runId: "r1",
      status: "stopped",
      mode: "recovery",
      generation: 2,
      stopReason: "ask",
      blocker: "b",
      stopClass: { by: "supervisor", retryable: false, reason: "ask", question: { id: "grain", text: "q?", askedAt: "t", resumeCommand: "graphloom hub resume s1" } },
      definition: { graphId: "g", approvals: [{ id: "design-ruling" }] },
      ...over,
    }) as unknown as DurableRunState;

  it("checks the answer's id, text and the run's state", () => {
    const ask = (over: Partial<Parameters<typeof answerRefusal>[1]> = {}, s = stopped()) => answerRefusal(s, { questionId: "grain", decision: "answer", text: "per row", ...over });
    expect(ask()).toBeUndefined();
    expect(ask({ text: "  " })).toBe("--answer needs a non-empty --text");
    expect(ask({ text: "x".repeat(2_001) })).toMatch(/more than 2000/);
    expect(ask({ text: "line one\nline two\ttabbed" })).toBeUndefined();
    expect(ask({ text: "bell\u0007" })).toMatch(/control character/);
    expect(ask({ questionId: "other" })).toBe('run r1 waits for an answer to question "grain", not "other"');
    expect(ask({}, stopped({ status: "running" }))).toMatch(/is running/);
    expect(ask({}, stopped({ status: "succeeded" }))).toMatch(/has succeeded/);
    expect(ask({}, stopped({ stopClass: { by: "supervisor", retryable: true, reason: "ask" } }))).toMatch(/waits for no answer/);
    expect(ask({}, stopped({ stopClass: { by: "graph", retryable: false, reason: "ask" } }))).toMatch(/waits for no answer/);
    // A class recorded for another reason belongs to an earlier stop.
    expect(ask({}, stopped({ stopReason: "pin mismatch" }))).toMatch(/waits for no answer/);
    expect(answerRefusal(stopped(), { questionId: "grain", decision: "decline", reason: "x".repeat(1_001) })).toMatch(/1001 characters/);
    // The commands start with the run's resume command when it stopped (the hub's, for a hub run).
    expect(openQuestion(stopped())?.answerCommand).toBe('graphloom hub resume s1 --answer grain --text "<answer>"');
  });

  it("routes --decline to the open question only when no approval has that id", () => {
    const decline = (approvalId: string) => ({ approval: { approvalId, decision: "decline" as const, reason: "no" } });
    expect(routeQuestionDecline(stopped(), decline("grain"))).toEqual({ answer: { questionId: "grain", decision: "decline", reason: "no" } });
    expect(routeQuestionDecline(stopped(), decline("design-ruling"))).toEqual(decline("design-ruling"));
    expect(routeQuestionDecline(stopped(), decline("other"))).toEqual(decline("other"));
    const approve = { approval: { approvalId: "grain", decision: "approve" as const } };
    expect(routeQuestionDecline(stopped(), approve)).toEqual(approve);
  });

  it("admits a question from the supervisor or the graph, never on complete, and never under a declared approval's id", () => {
    const action = (question: { id: string; text: string }, reason = "ask") => assertGraphAction({ type: "stop", stop: { reason, blocker: "b", question } });
    expect(questionRefusal(stopped(), action({ id: "grain", text: "q" }))).toBeUndefined();
    expect(questionRefusal(stopped({ mode: "normal" }), action({ id: "grain", text: "q" }))).toBeUndefined();
    expect(questionRefusal(stopped({ mode: "normal" }), action({ id: "design-ruling", text: "q" }))?.detail).toMatch(/is an approval the graph declares/);
    expect(questionRefusal(stopped(), action({ id: "design-ruling", text: "q" }))?.detail).toMatch(/is an approval the graph declares/);
    expect(questionRefusal(stopped(), action({ id: "grain", text: "q" }, "complete"))?.detail).toBe("a complete stop asks no question");
    // The wire shape: an id pattern and a bounded, non-empty text.
    expect(() => action({ id: "Grain", text: "q" })).toThrow(/stop\.question\.id/);
    expect(() => action({ id: "grain", text: " " })).toThrow(/stop\.question\.text/);
    expect(() => action({ id: "grain", text: "x".repeat(2_001) })).toThrow(/stop\.question\.text/);
    expect(() => assertGraphAction({ type: "stop", stop: { reason: "r", blocker: "b", question: { id: "grain", text: "q", extra: 1 } } })).toThrow(/unknown field extra/);
  });

  it("names an implicit question so that --decline never also names a declared approval", () => {
    const legacy = (approvals: Array<{ id: string }>) => stopped({ stopClass: { by: "supervisor", retryable: false, reason: "ask" }, definition: { graphId: "g", approvals } as never });
    expect(openQuestion(legacy([{ id: "design-ruling" }]))?.id).toBe("stop");
    const clash = openQuestion(legacy([{ id: "stop" }]))!;
    expect(clash.id).toBe("supervisor-stop");
    expect(clash.declineCommand).toBe('graphloom resume r1 --decline supervisor-stop --reason "<why>"');
    const decline = { approval: { approvalId: "supervisor-stop", decision: "decline" as const } };
    expect(routeQuestionDecline(legacy([{ id: "stop" }]), decline)).toEqual({ answer: { questionId: "supervisor-stop", decision: "decline" } });
  });

  it("keeps an answer's episode across a later resume until the supervisor has acted in it", () => {
    const answered = stopped({ stopReason: "executor pin mismatch", recoveryEpisodeId: "ep-answer", recoveryTrigger: { code: OPERATOR_ANSWER_TRIGGER, message: "answered" } });
    expect(returnToGraphOnResume(answered)).toBe(answered);
    const acted = { ...answered, supervisorMark: { episodeId: "ep-answer", notes: [] } } as unknown as DurableRunState;
    expect(returnToGraphOnResume(acted).mode).toBe("normal");
  });

  it("offers a declined question no longer", () => {
    expect(openQuestion(stopped())?.id).toBe("grain");
    expect(openQuestion(stopped({ stopClass: { by: "supervisor", retryable: false, reason: "ask", question: { id: "grain", text: "q?", askedAt: "t", resumeCommand: "c", declined: { at: "t", evidenceRef: "ev" } } } }))).toBeUndefined();
  });
});

async function makeEnv(): Promise<{ taskPath: string; stateRoot: string }> {
  const taskDir = await mkdtemp(path.join(os.tmpdir(), "gl-questions-"));
  temps.push(taskDir);
  const repoPath = path.join(taskDir, "test-repo");
  await mkdir(repoPath, { recursive: true });
  const git = (...args: string[]) => execFileAsync("git", args, { cwd: repoPath });
  await git("init", "-q");
  await git("config", "user.email", "test@example.com");
  await git("config", "user.name", "Test");
  await writeFile(path.join(repoPath, "README.md"), "repo\n", "utf8");
  await git("add", "README.md");
  await git("commit", "-q", "-m", "init");
  await mkdir(path.join(taskDir, "plugins"), { recursive: true });
  await symlink(helloBundle, path.join(taskDir, "plugins/hello"));
  const taskPath = path.join(taskDir, "task.yaml");
  await writeFile(
    taskPath,
    `graph: hello\nrepo: ./test-repo\nrequest: |\n  Create GREETING.txt containing exactly "Hello, GraphLoom!" followed by\n  one newline. Do not modify other files.\n`,
    "utf8",
  );
  return { taskPath, stateRoot: path.join(taskDir, "state") };
}
