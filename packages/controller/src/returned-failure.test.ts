// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * A failure the graph handles (docs/design-typescript-core.md §4): a job dispatched with `onFailure: "return"` whose
 * executor reports a definite failure (it declared the try changed nothing) comes back to the graph as the job's result
 * instead of starting recovery. An unknown outcome, a failure the runner produced, a timeout, and the same failure
 * without the flag still take the controller's failure path.
 */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  createScriptedGraph,
  defineExecutor,
  dispatch,
  executorFailureOf,
  pinJobExecutor,
  stop,
  type ExecutorFailureEvidence,
  type GraphDefinition,
  type JobSpec,
  type RunView,
} from "@graphloom/sdk";
import { createScriptedRunner, createTrustedInProcessRunner } from "@graphloom/runner";
import type { Supervisor, SupervisorInput } from "@graphloom/supervisor";
import { createController, loadRunState } from "./index.js";
import { HELLO_VERSION } from "./testing/hello-version.js";

const execFileAsync = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const helloBundle = path.join(path.resolve(here, "../../.."), "examples/plugins/hello");
const LABELS = "acme.labels/add";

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

/** What the stand-in write executor does on each call, in order. */
type Turn = "refused" | "unknown" | "some" | "timeout" | "crash" | "retryable" | "ok";

function labelsRunner(turns: Turn[]) {
  const calls: string[] = [];
  const executor = defineExecutor<unknown, unknown>({
    id: LABELS,
    version: "1",
    effect: "write",
    async execute(_input, ctx) {
      calls.push(ctx.operationId);
      const turn = turns[calls.length - 1] ?? "ok";
      switch (turn) {
        case "refused":
          return { status: "failed", summary: "GitHub 422: Validation Failed; nothing was written", effects: "none" };
        case "unknown":
          return { status: "failed", summary: "label outcome unknown: GitHub 502; retry re-reads before adding" };
        case "some":
          return { status: "failed", summary: "created a label, then the POST was refused", effects: "some" };
        case "timeout":
          return { status: "failed", summary: "executor child timed out", failureKind: "timeout", effects: "none" };
        case "crash":
          throw new Error("executor process crashed");
        case "retryable":
          return { status: "failed", summary: "GitHub 503, nothing written", effects: "none", retryLimit: 1, retryAfterMs: 0 };
        case "ok":
          return { status: "ok", summary: "labelled" };
      }
    },
  });
  const runner = createTrustedInProcessRunner({ executors: [executor], fallback: createScriptedRunner({ jobs: [] }) });
  return { runner, calls };
}

const labelJob = (over: Partial<JobSpec> = {}): JobSpec => ({
  stageId: "write",
  kind: "command",
  purpose: "diagnostic",
  instruction: "label the pull request",
  effect: "write",
  executor: { id: LABELS, version: "1" },
  input: { labels: ["bug"] },
  onFailure: "return",
  ...over,
});

const HANDLED = "the graph handled the failed write";

/** Dispatch the job, then record what the graph sees of it and stop. */
function graph(job: JobSpec) {
  const seen: ExecutorFailureEvidence[] = [];
  const plugin = createScriptedGraph({
    definition,
    advances: [
      dispatch(job, "label"),
      (view: RunView) => {
        seen.push(...view.evidence.flatMap((e) => executorFailureOf(e) ?? []));
        return stop({ reason: HANDLED, blocker: seen.at(-1)?.summary ?? "no failure seen" }, "stop");
      },
    ],
  });
  return { plugin, seen };
}

/** A supervisor that records the episode it was opened for and stops the run. */
function recordingSupervisor() {
  const inputs: SupervisorInput[] = [];
  const supervisor: Supervisor = {
    async decide(input) {
      inputs.push(input);
      return stop({ reason: "recovery", blocker: input.trigger.message, retryable: false }, "stop");
    },
  };
  return { supervisor, inputs };
}

const temps: string[] = [];
afterEach(async () => {
  for (const dir of temps.splice(0)) await execFileAsync("git", ["worktree", "prune"], { cwd: dir }).catch(() => undefined);
});

async function makeEnv(): Promise<{ taskPath: string; stateRoot: string }> {
  const taskDir = await mkdtemp(path.join(os.tmpdir(), "gl-returned-failure-"));
  temps.push(taskDir);
  const repoPath = path.join(taskDir, "test-repo");
  await mkdir(repoPath, { recursive: true });
  for (const args of [["init", "-q"], ["config", "user.email", "test@example.com"], ["config", "user.name", "Test"]]) await execFileAsync("git", args, { cwd: repoPath });
  await writeFile(path.join(repoPath, "README.md"), "repo\n", "utf8");
  await execFileAsync("git", ["add", "README.md"], { cwd: repoPath });
  await execFileAsync("git", ["commit", "-qm", "init"], { cwd: repoPath });
  await mkdir(path.join(taskDir, "plugins"), { recursive: true });
  await symlink(helloBundle, path.join(taskDir, "plugins/hello"));
  const taskPath = path.join(taskDir, "task.yaml");
  await writeFile(taskPath, "graph: hello\nrepo: ./test-repo\nrequest: Label the pull request.\n", "utf8");
  return { taskPath, stateRoot: path.join(taskDir, "state") };
}

async function runWith(turns: Turn[], job: JobSpec, runId: string, withSupervisor = true) {
  const env = await makeEnv();
  const { runner, calls } = labelsRunner(turns);
  const { plugin, seen } = graph(job);
  const { supervisor, inputs } = recordingSupervisor();
  const report = await createController().run({
    taskPath: env.taskPath,
    plugin,
    validators: {},
    runner,
    ...(withSupervisor ? { supervisor } : {}),
    stateRoot: env.stateRoot,
    runId,
  });
  return { report, calls, seen, inputs, state: await loadRunState(report.stateDir) };
}

const executorFailed = (inputs: SupervisorInput[]) => inputs.filter((i) => i.trigger.code === "executor_failed");

describe("a failure the graph handles (onFailure: return)", () => {
  it("hands a definite failure back to the graph as the job's result: recorded, charged, no recovery episode", async () => {
    const { report, calls, seen, inputs, state } = await runWith(["refused"], labelJob(), "returned1");
    expect(calls).toHaveLength(1);
    expect(executorFailed(inputs)).toEqual([]);
    expect(report.stopReason).toBe(HANDLED);
    // The graph read the failure from the evidence, with its text, marked returned.
    expect(seen).toEqual([expect.objectContaining({ stageId: "write", status: "failed", effects: "none", returned: true, summary: expect.stringContaining("422") })]);
    expect(state.recoveryEpisodeId).toBeUndefined();
    // Charged as any settled job; the operator sees why no recovery started.
    expect(state.budgets.jobs).toBe(state.intake.budgets.jobs - 1);
    expect(state.remedies).toEqual([
      expect.objectContaining({ condition: expect.stringContaining(`executor ${LABELS} failed, a definite failure`), remedy: expect.stringContaining("returned to the graph") }),
    ]);
  });

  it("returns it without a supervisor too, where the same failure would stop the run", async () => {
    const returned = await runWith(["refused"], labelJob(), "returned-nosup", false);
    expect(returned.report.stopReason).toBe(HANDLED);
    expect(returned.seen).toHaveLength(1);
    const recovered = await runWith(["refused"], labelJob({ onFailure: "recover" }), "recover-nosup", false);
    expect(recovered.report.stopReason).toMatch(/^job failed: GitHub 422/);
    expect(recovered.seen).toEqual([]);
  });

  it("recovers from the same definite failure without the flag", async () => {
    const { onFailure: _flag, ...plain } = labelJob();
    void _flag;
    const { report, seen, inputs } = await runWith(["refused"], plain, "noflag1");
    expect(report.status).toBe("stopped");
    expect(seen).toEqual([]);
    expect(executorFailed(inputs)).toHaveLength(1);
    expect(executorFailed(inputs)[0]!.trigger.message).toContain("GitHub 422");
  });

  it.each<[Turn, string]>([
    ["unknown", "a write whose outcome the executor left unknown"],
    ["some", "a try that wrote something before failing"],
    ["timeout", "a timeout, even one that declares no effects"],
    ["crash", "a failure the runner produced (the executor crashed)"],
  ])("still recovers from %s: %s", async (turn) => {
    const { report, seen, inputs, state } = await runWith([turn], labelJob(), `still-${turn}`);
    expect(report.status).toBe("stopped");
    expect(seen).toEqual([]);
    expect(executorFailed(inputs)).toHaveLength(1);
    expect(state.evidence.flatMap((e) => executorFailureOf(e) ?? []).some((f) => f.returned === true)).toBe(false);
  });

  it("retries a failure the executor declared retryable first, then returns the last try's definite failure", async () => {
    const { report, calls, seen, inputs, state } = await runWith(["retryable", "refused"], labelJob(), "retry1");
    expect(calls).toHaveLength(2);
    expect(executorFailed(inputs)).toEqual([]);
    expect(report.stopReason).toBe(HANDLED);
    expect(seen.map((f) => [f.summary.slice(0, 8), f.returned ?? false])).toEqual([["GitHub 5", false], ["GitHub 4", true]]);
    // Settled like a success: the next job of this executor starts with its own retry allowance.
    expect(state.executorRetryCounts ?? {}).toEqual({});
  });

  it("refuses an onFailure that is neither recover nor return", () => {
    expect(() => pinJobExecutor(labelJob({ onFailure: "ignore" as unknown as "return" }))).toThrow('job onFailure must be "recover" or "return"');
  });
});
