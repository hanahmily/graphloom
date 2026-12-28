// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertGraphDecision,
  createScriptedGraph,
  dispatch,
  observe,
  returnToNormal,
  stop,
  supervise,
  validate,
  type GraphDecision,
  type GraphDefinition,
  type Validator,
} from "@graphloom/sdk";
import { createScriptedRunner } from "@graphloom/runner";
import { createScriptedSupervisor, type Supervisor, type SupervisorInput } from "@graphloom/supervisor";
import { createController, loadRunState, managedObservation, saveRunState, type ProposalReviewer } from "./index.js";
import { HELLO_VERSION } from "./testing/hello-version.js";

/**
 * I4: a provider call the proposal reviewer spends during a running supervisor
 * prompt shrinks what that prompt may still spend. A refute that consumes the
 * turn's last call ends the turn; the prompt must not start another.
 */

const execFileAsync = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
const helloBundle = path.join(repoRoot, "examples/plugins/hello");

const GREETING = "Hello, GraphLoom!\n";
const GREETING_PATH = "GREETING.txt";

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
      statement:
        "An independent read-only reviewer approves the current GREETING.txt revision against the pinned task.",
      evidenceSchema: "review-verdict-v1",
    },
  ],
  defaultValidators: [
    { requirementId: "greeting-bytes", validatorId: "exact-greeting", version: "1" },
    {
      requirementId: "independent-review",
      validatorId: "independent-reviewer",
      version: "1",
      independence: "separate-reviewer" as const,
    },
  ],
};

function latest(evidence: { kind: string; payload?: unknown }[], kind: string): unknown {
  for (let i = evidence.length - 1; i >= 0; i--) {
    if (evidence[i]?.kind === kind) return evidence[i]?.payload;
  }
  return undefined;
}

const goodGreeting: Validator = {
  evaluate(input) {
    const file = latest(input.evidence, "file") as { path?: string; bytes?: string } | undefined;
    const manifest = latest(input.evidence, "workspace") as { changedPaths?: string[] } | undefined;
    if (!file || !manifest) return { status: "inconclusive" as const, reason: "missing" };
    if (file.path !== GREETING_PATH || file.bytes !== GREETING) return { status: "failed" as const, reason: "bad bytes" };
    if (manifest.changedPaths?.some((p) => p !== GREETING_PATH) !== false) return { status: "failed" as const, reason: "bad scope" };
    return { status: "passed" as const, reason: "ok" };
  },
};
const independentReview: Validator = {
  evaluate(input) {
    const review = latest(input.evidence, "review") as { verdict?: string } | undefined;
    return review?.verdict === "approved"
      ? { status: "passed" as const, reason: "approved" }
      : { status: "failed" as const, reason: "not approved" };
  },
};
const validators = { "exact-greeting": goodGreeting, "independent-reviewer": independentReview };

const finish: GraphDecision[] = [
  dispatch({ stageId: "write", kind: "agent", purpose: "work", instruction: "write", writeScope: [GREETING_PATH] }, "write"),
  observe({ paths: [GREETING_PATH], includeWorkspaceManifest: true }, "obs"),
  validate({ stageId: "write", requirementIds: ["greeting-bytes"] }, "val write"),
  dispatch({ stageId: "review", kind: "agent", purpose: "review", instruction: "review", readOnly: true }, "review"),
  validate({ stageId: "review", requirementIds: ["independent-review"] }, "val review"),
  stop({ reason: "complete", blocker: "none" }, "done"),
];

const runner = () =>
  createScriptedRunner({
    jobs: Array.from({ length: 8 }, () => async (job: { purpose?: string; readOnly?: boolean }, ctx: { worktreePath: string }) => {
      if (job.purpose === "review" || job.readOnly) {
        return {
          status: "ok" as const,
          summary: "approved",
          evidence: [{ kind: "review" as const, payload: { verdict: "approved", summary: "ok" } }],
        };
      }
      await writeFile(path.join(ctx.worktreePath, GREETING_PATH), GREETING, "utf8");
      return { status: "ok" as const, summary: "wrote" };
    }),
  });

const temps: string[] = [];
afterEach(async () => {
  while (temps.length > 0) {
    const dir = temps.pop();
    if (dir) {
      await execFileAsync("git", ["worktree", "prune"], { cwd: dir }).catch(() => undefined);
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

async function makeEnv(grants = ""): Promise<{ taskPath: string; stateRoot: string }> {
  if (!existsSync(path.join(repoRoot, "examples/plugins/hello/dist/index.js"))) {
    await execFileAsync("npm", ["run", "build", "-w", "@graphloom/plugin-hello"], { cwd: repoRoot });
  }
  const taskDir = await mkdtemp(path.join(os.tmpdir(), "gl-reviewer-"));
  temps.push(taskDir);
  const repoPath = path.join(taskDir, "test-repo");
  await mkdir(repoPath, { recursive: true });
  await execFileAsync("git", ["init"], { cwd: repoPath });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: repoPath });
  await execFileAsync("git", ["config", "user.name", "Test"], { cwd: repoPath });
  await writeFile(path.join(repoPath, "README.md"), "repo\n", "utf8");
  await execFileAsync("git", ["add", "README.md"], { cwd: repoPath });
  await execFileAsync("git", ["commit", "-m", "init"], { cwd: repoPath });
  await cp(helloBundle, path.join(taskDir, "plugins", "hello"), {
    recursive: true,
    dereference: true,
    filter: (src) => path.basename(src) !== "node_modules",
  });
  const taskPath = path.join(taskDir, "task.yaml");
  await writeFile(
    taskPath,
    `graph: hello
repo: ./test-repo
request: |
  Create GREETING.txt containing exactly "Hello, GraphLoom!" followed by
  one newline. Do not modify other files.
${grants}`,
    "utf8",
  );
  return { taskPath, stateRoot: path.join(taskDir, "state") };
}


describe("reviewer calls reduce the running supervisor prompt's allowance", () => {
  it("ends the turn after a refute spends the last call instead of letting the prompt start another", async () => {
    let supervisorCalls = 0;
    let reviewerCalls = 0;
    let pending = 0;
    let active = false;
    let seen: SupervisorInput["rejection"];
    let thirdCall = false;
    const inner = createScriptedSupervisor({
      sessionId: "supervisor-session",
      decisions: [
        async (input) => {
          // One model call proposes; the tool's check reviews it mid-prompt.
          supervisorCalls += 1;
          pending = 1;
          const rejection = await input.admission!.check(stop({ reason: "give up", blocker: "validator" }, "give up"));
          seen = rejection;
          // A prompt told it may keep going starts another model call, as Pi does.
          if (rejection !== undefined && rejection.remaining > 0) {
            thirdCall = true;
            supervisorCalls += 1;
            pending += 1;
          }
          return returnToNormal({ summary: "carry on" }, "return");
        },
      ],
    });
    const supervisor: Supervisor = {
      ...inner,
      async decide(input) {
        active = true;
        try {
          return await inner.decide(input);
        } finally {
          active = false;
        }
      },
      drainProviderCalls() {
        if (active) return 0;
        const n = pending;
        pending = 0;
        return n;
      },
      outstandingProviderCalls() {
        return active ? pending : 0;
      },
    };
    let reviewerPending = 0;
    const reviewer: ProposalReviewer = {
      sessionId: "reviewer-session",
      drainProviderCalls() {
        const n = reviewerPending;
        reviewerPending = 0;
        return n;
      },
      async review(request) {
        reviewerCalls += 1;
        reviewerPending = 1;
        expect(request.maxProviderCalls).toBe(1);
        return { verdict: "refute", reason: "REFUTED: not shown", evidenceRefs: [] };
      },
    };
    const env = await makeEnv("budgets:\n  agentInvocations: 3\n  recoveryReserve: 1\n");
    const report = await createController().run({
      taskPath: env.taskPath,
      plugin: createScriptedGraph({
        definition,
        advances: [
          dispatch({ stageId: "write", kind: "agent", purpose: "work", instruction: "write", writeScope: [GREETING_PATH] }, "write"),
          supervise({ reason: "needs a decision" }, "escalate"),
          ...finish.slice(1),
        ],
      }),
      validators,
      supervisor,
      proposalReviewer: reviewer,
      runner: runner(),
      stateRoot: env.stateRoot,
      runId: "issue-i4-refute-ends-turn",
    });
    expect(reviewerCalls).toBe(1);
    // The prompt is told the turn is over, so no call beyond the two granted is started.
    expect(seen?.remaining).toBe(0);
    expect(thirdCall).toBe(false);
    expect(supervisorCalls + reviewerCalls).toBeLessThanOrEqual(2);
    expect(report.status).toBe("stopped");
    expect((await loadRunState(report.stateDir)).stopReason).toMatch(/budgets? exhausted/);
  });
});

describe("a complete stop's plugin-defined outcome", () => {
  it("records the label and the blocker as the run's outcome, opaquely, and reports it on run and inspect", async () => {
    const env = await makeEnv();
    const skipped = "skipped (nothing delivered): pull request #37 already closes acme/app#40";
    const report = await createController().run({
      taskPath: env.taskPath,
      plugin: createScriptedGraph({ definition, advances: [...finish.slice(0, -1), stop({ reason: "complete", blocker: skipped, outcome: "skipped" }, "skip")] }),
      validators,
      runner: runner(),
      stateRoot: env.stateRoot,
      runId: "complete-with-outcome",
    });
    expect(report.status).toBe("succeeded");
    expect(report.outcome).toEqual({ label: "skipped", summary: skipped });
    expect((await loadRunState(report.stateDir)).outcome).toEqual({ label: "skipped", summary: skipped });
    expect((await createController().inspect(report.stateDir)).outcome).toEqual({ label: "skipped", summary: skipped });
    // A plain success records none.
    const plainEnv = await makeEnv();
    const plain = await createController().run({ taskPath: plainEnv.taskPath, plugin: createScriptedGraph({ definition, advances: finish }), validators, runner: runner(), stateRoot: plainEnv.stateRoot, runId: "complete-plain" });
    expect(plain.outcome).toBeUndefined();
    expect((await loadRunState(plain.stateDir)).outcome).toBeUndefined();
  });

  it("refuses an outcome that is not a label at the wire", () => {
    for (const outcome of ["Skipped", "", "skipped!", "x".repeat(33), 3]) {
      expect(() => assertGraphDecision({ action: { type: "stop", stop: { reason: "complete", blocker: "b", outcome } }, reason: "r" })).toThrow(/stop.outcome/);
    }
    expect(assertGraphDecision({ action: { type: "stop", stop: { reason: "complete", blocker: "b", outcome: "skipped" } }, reason: "r" }).action).toMatchObject({ stop: { outcome: "skipped" } });
    expect(() => assertGraphDecision({ action: { type: "stop", stop: { reason: "complete", blocker: "b", outcome: "pushed", nothingToDeliver: "yes" } }, reason: "r" })).toThrow(/stop.nothingToDeliver must be boolean/);
  });

  it("records that a success leaves nothing to deliver with its outcome, and the managed observation carries it", async () => {
    const env = await makeEnv();
    const report = await createController().run({
      taskPath: env.taskPath,
      plugin: createScriptedGraph({ definition, advances: [...finish.slice(0, -1), stop({ reason: "complete", blocker: "pushed abc to fix/7", outcome: "pushed", nothingToDeliver: true }, "pushed")] }),
      validators,
      runner: runner(),
      stateRoot: env.stateRoot,
      runId: "complete-nothing-to-deliver",
    });
    expect(report.outcome).toEqual({ label: "pushed", summary: "pushed abc to fix/7", nothingToDeliver: true });
    const state = await loadRunState(report.stateDir);
    expect(managedObservation(state).outcome).toEqual({ label: "pushed", summary: "pushed abc to fix/7", nothingToDeliver: true });
    // The base never moved, so the observation names no current base of its own.
    expect(managedObservation(state).runBase).toBeUndefined();
  });

  it("records the delivery a success reports, opaquely, with its outcome, and the managed observation carries it; a malformed one is refused at the wire", async () => {
    const env = await makeEnv();
    const delivery = { branch: "fix/7", commit: "869712f09abc", bodyArtifact: "artifacts/reports/op-1/deliver.out", url: "https://example.test/o/r/pull/9", number: 9 };
    const report = await createController().run({
      taskPath: env.taskPath,
      plugin: createScriptedGraph({ definition, advances: [...finish.slice(0, -1), stop({ reason: "complete", blocker: "delivery checked", outcome: "delivered", delivery }, "delivered")] }),
      validators,
      runner: runner(),
      stateRoot: env.stateRoot,
      runId: "complete-delivery",
    });
    expect(report.outcome).toEqual({ label: "delivered", summary: "delivery checked", delivery });
    expect(managedObservation(await loadRunState(report.stateDir)).outcome).toEqual({ label: "delivered", summary: "delivery checked", delivery });
    for (const bad of [{ branch: "", commit: "c" }, { branch: "b" }, { branch: "b", commit: "c", extra: 1 }, { branch: "b\nx", commit: "c" }, { branch: "b".repeat(201), commit: "c" }, "fix/7", { branch: "b", commit: "c", number: 0 }, { branch: "b", commit: "c", number: "9" }, { branch: "b", commit: "c", url: "" }]) {
      expect(() => assertGraphDecision({ action: { type: "stop", stop: { reason: "complete", blocker: "b", outcome: "delivered", delivery: bad } }, reason: "r" }), JSON.stringify(bad)).toThrow(/stop.delivery/);
    }
  });
});

describe("the loop is bounded by the run's budgets, not by a step count", () => {
  // Observing the workspace charges one decision and nothing else; each step reads a different path.
  const observes = (n: number): GraphDecision[] =>
    Array.from({ length: n }, (_, i) => observe({ paths: [`path-${i}.txt`] }, `observe ${i}`));

  it("completes a run of more than 64 charged steps in one invocation", async () => {
    const env = await makeEnv();
    const report = await createController().run({
      taskPath: env.taskPath,
      plugin: createScriptedGraph({ definition, advances: [...observes(80), ...finish] }),
      validators,
      runner: runner(),
      stateRoot: env.stateRoot,
      runId: "long-run-past-64-steps",
    });
    const state = await loadRunState(report.stateDir);
    expect(report.blocker).toBe("none");
    expect(state.stopReason).toBe("complete");
    expect(state.budgets.decisions).toBeLessThan(512 - 80);
  });

  it("still stops on the decisions budget, with that reason", async () => {
    const env = await makeEnv("budgets:\n  decisions: 70\n");
    const report = await createController().run({
      taskPath: env.taskPath,
      plugin: createScriptedGraph({ definition, advances: [...observes(100), ...finish] }),
      validators,
      runner: runner(),
      stateRoot: env.stateRoot,
      runId: "long-run-decisions-exhausted",
    });
    const state = await loadRunState(report.stateDir);
    expect(state.stopReason).toBe("decisions budget exhausted");
    expect(state.budgets.decisions).toBe(0);
  });

  it("stops a loop that charges nothing, naming the last action", async () => {
    const env = await makeEnv();
    const switches = Array.from({ length: 40 }, (_, i) => ({
      type: "switch_model" as const,
      provider: "minimax-cn",
      modelId: "MiniMax-M3",
      reason: `try ${i}`,
    }));
    const report = await createController().run({
      taskPath: env.taskPath,
      plugin: createScriptedGraph({ definition, advances: [supervise({ reason: "needs a decision" }, "escalate")] }),
      validators,
      supervisor: createScriptedSupervisor({ decisions: switches }),
      runner: runner(),
      stateRoot: env.stateRoot,
      runId: "uncharged-loop",
    });
    const state = await loadRunState(report.stateDir);
    expect(state.status).toBe("stopped");
    expect(state.stopReason).toBe("no-progress loop");
    expect(state.blocker).toMatch(/16 consecutive controller steps charged no budget; last action: supervisor switch_model/);
    expect(report.stopRetryable).toBe(true);
  });

  it("lets a resume proceed on a run saved with the retired step limit", async () => {
    const env = await makeEnv();
    const controller = createController();
    const first = await controller.run({
      taskPath: env.taskPath,
      plugin: createScriptedGraph({ definition, advances: [...observes(2), ...finish] }),
      validators,
      runner: runner(),
      stateRoot: env.stateRoot,
      runId: "saved-step-limit",
    });
    const saved = await loadRunState(first.stateDir);
    const { stopClass: _class, stopMark: _mark, ...rest } = saved;
    void _class;
    void _mark;
    await saveRunState({ ...rest, status: "stopped", stopReason: "step limit", blocker: "exceeded 64 controller steps" });
    const resumed = await controller.resume({
      runRef: first.stateDir,
      plugin: createScriptedGraph({ definition, advances: finish }),
      validators,
      runner: runner(),
    });
    expect(resumed.stopReason).toBe("complete");
  });
});
