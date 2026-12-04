// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { mkdtemp, readdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ExecutorContext, ToolCallRequest } from "@graphloom/sdk";
import {
  codingAgentBinding,
  codingAgentExecutorPackage,
  CODING_AGENT_RUN_ID,
  CONTINUATION_NOTICE,
  claudeCodeHarnessModule,
  createCodingAgentExecutor,
  DEFAULT_CODING_TIMEOUT_MS,
  DEFAULT_MAX_CODING_TIMEOUT_MS,
  fitWatchdog,
  piHarnessModule,
  type CodingHarness,
} from "./index.js";
import { createScriptedHarness } from "./testing/scripted-harness.js";

const executor = createCodingAgentExecutor(createScriptedHarness());

async function ctx(over: Partial<ExecutorContext> = {}): Promise<ExecutorContext> {
  return {
    runId: "r1",
    operationId: "op1",
    generation: 1,
    worktreePath: await mkdtemp(path.join(os.tmpdir(), "gl-agent-")),
    artifactDir: os.tmpdir(),
    writeScope: ["notes.md"],
    ...over,
  };
}

function payload(result: unknown) {
  return (result as { evidence: [{ payload: { codingAgent: Record<string, unknown> } }] }).evidence[0].payload.codingAgent;
}

describe("graphloom.coding-agent/run", () => {
  it("runs the harness in the worktree with the job's tools and model budget", async () => {
    const calls: ToolCallRequest[] = [];
    let budget = 1;
    const c = await ctx({
      tools: {
        bindings: [{ name: "read_comments", effect: "read" }],
        async call(req) {
          calls.push(req);
          return { status: "ok", summary: "2 comments", childOperationId: "child-1" };
        },
      },
      usage: { reserveModelCall: async () => budget-- > 0 },
    });
    const result = await executor.execute(
      {
        assignment: "Summarize the discussion into notes.md",
        harnessOptions: {
          steps: [
            { model: true },
            { tool: "read_comments", id: "call-1", input: { issue: 7 } },
            { write: { path: "notes.md", content: "summary\n" } },
          ],
        },
      },
      c,
    );
    expect(result).toMatchObject({ status: "ok", summary: "scripted agent ran 3 steps" });
    expect(calls).toEqual([{ toolCallId: "call-1", tool: "read_comments", input: { issue: 7 } }]);
    expect(await readFile(path.join(c.worktreePath, "notes.md"), "utf8")).toBe("summary\n");
    expect(payload(result)).toMatchObject({
      harness: "scripted",
      modelCalls: 1,
      toolCalls: [{ toolCallId: "call-1", tool: "read_comments", status: "ok", childOperationId: "child-1", replayed: false }],
    });
  });

  it("stops the agent when the run's model budget is exhausted", async () => {
    const result = await executor.execute(
      { assignment: "work", harnessOptions: { steps: [{ model: true }, { model: true }] } },
      await ctx({ usage: { reserveModelCall: async () => false } }),
    );
    expect(result).toMatchObject({ status: "failed", summary: "model request budget exhausted" });
  });

  it("grants no model requests when the host does not account for them", async () => {
    const result = await executor.execute({ assignment: "work", harnessOptions: { steps: [{ model: true }] } }, await ctx());
    expect(result).toMatchObject({ status: "failed" });
  });

  it("offers the agent only the tools the job declared", async () => {
    const result = await executor.execute(
      { assignment: "work", harnessOptions: { steps: [{ tool: "delete_repo", id: "x" }] } },
      await ctx(),
    );
    expect(result).toMatchObject({ status: "failed", summary: "tool delete_repo is not available" });
  });

  it("saves a session the controller gave a directory for, and continues it with a notice", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gl-session-"));
    const first = await executor.execute(
      { assignment: "Write notes.md", harnessOptions: { steps: [{ write: { path: "notes.md", content: "draft\n" } }] } },
      await ctx({ session: { dir } }),
    );
    const sessionRef = (first as { sessionRef?: string }).sessionRef;
    expect(sessionRef).toMatch(/^scripted-[a-z0-9]{8}$/);
    expect(payload(first)).toMatchObject({ sessionRef, continued: false });
    expect(JSON.parse(await readFile(path.join(dir, `${sessionRef}.json`), "utf8")).turns).toHaveLength(1);

    const second = await executor.execute(
      { assignment: "Fix notes.md", harnessOptions: { steps: [] } },
      await ctx({ operationId: "op2", session: { dir, resume: sessionRef! } }),
    );
    expect(second).toMatchObject({ status: "ok", sessionRef });
    const agent = payload(second);
    expect(agent).toMatchObject({ continued: true, sessionRef });
    const output = agent.output as { assignment: string; priorAssignments: string[] };
    expect(output.priorAssignments).toEqual(["Write notes.md"]);
    expect(output.assignment).toBe(`${CONTINUATION_NOTICE}\n\nFix notes.md`);
    // Each turn replaces the transcript whole; no partial or temporary file is left behind.
    expect(await readdir(dir)).toEqual([`${sessionRef}.json`]);
    expect(JSON.parse(await readFile(path.join(dir, `${sessionRef}.json`), "utf8")).turns).toHaveLength(2);
  });

  it("tells a continued agent the controller's reason, and gives the harness the job's wall clock", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gl-session-"));
    const first = await executor.execute(
      { assignment: "Write notes.md", harnessOptions: { steps: [{ write: { path: "notes.md", content: "draft\n" } }] } },
      await ctx({ session: { dir }, timeoutMs: 10_800_000 }),
    );
    expect((payload(first).output as { timeoutMs?: number }).timeoutMs).toBe(10_800_000);
    const note = "Your last turn ran out of time; finish the remaining work.";
    const second = await executor.execute(
      { assignment: "Write notes.md", harnessOptions: { steps: [] } },
      await ctx({ operationId: "op2", session: { dir, resume: (first as { sessionRef: string }).sessionRef, note } }),
    );
    expect((payload(second).output as { assignment: string }).assignment).toBe(`${note}\n\nWrite notes.md`);
  });

  it("fails instead of starting fresh when the session cannot be restored", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gl-session-"));
    const missing = await executor.execute(
      { assignment: "Fix it", harnessOptions: { steps: [{ write: { path: "notes.md", content: "x" } }] } },
      await ctx({ session: { dir, resume: "scripted-deadbeef" } }),
    );
    expect(missing).toEqual({
      status: "failed",
      summary: "agent session scripted-deadbeef could not be restored: no transcript for scripted-deadbeef",
    });

    const oneShot: CodingHarness = { name: "one-shot", createSession: createScriptedHarness().createSession };
    const refused = await createCodingAgentExecutor(oneShot).execute(
      { assignment: "Fix it" },
      await ctx({ session: { dir, resume: "scripted-deadbeef" } }),
    );
    expect(refused).toEqual({ status: "failed", summary: "harness one-shot cannot continue agent session scripted-deadbeef" });
  });

  it("records an agent's final message as its result text, and fails a run that completed with nothing at all", async () => {
    const harness = (result: Awaited<ReturnType<Awaited<ReturnType<CodingHarness["createSession"]>>["run"]>>): CodingHarness => ({
      name: "fixed",
      async createSession() { return { async run() { return result; } }; },
    });
    const said = await createCodingAgentExecutor(harness({ status: "completed", summary: "The implementation stands.", text: "The implementation stands.", nativeTools: [] })).execute({ assignment: "Rule" }, await ctx());
    expect(said).toMatchObject({ status: "ok", summary: "The implementation stands." });
    expect(payload(said)).toMatchObject({ status: "completed", output: null, text: "The implementation stands." });
    // No result, no message, no tool use of either kind: an empty result, failed, with the reason in its evidence.
    const empty = await createCodingAgentExecutor(harness({ status: "completed", summary: "agent completed", nativeTools: [] })).execute({ assignment: "Rule" }, await ctx());
    expect(empty).toMatchObject({ status: "failed", summary: "empty result: the agent finished without a result, a final message, or any tool use (agent completed)" });
    expect(payload(empty)).toMatchObject({ status: "failed", output: null });
    // Native tool use (or a harness that cannot tell) is work done: the run stays completed.
    const worked = await createCodingAgentExecutor(harness({ status: "completed", summary: "agent completed", nativeTools: [{ name: "Edit" }] })).execute({ assignment: "Edit" }, await ctx());
    expect(worked).toMatchObject({ status: "ok" });
    const unknown = await createCodingAgentExecutor(harness({ status: "completed", summary: "agent completed" })).execute({ assignment: "Edit" }, await ctx());
    expect(unknown).toMatchObject({ status: "ok" });
  });

  it("names no session when the controller gave the job no session directory", async () => {
    const result = await executor.execute({ assignment: "work" }, await ctx());
    expect(result).not.toHaveProperty("sessionRef");
    expect(payload(result)).toMatchObject({ sessionRef: null, continued: false });
  });

  it("rejects an empty or oversized assignment", () => {
    expect(executor.inputSchema?.({ assignment: "" })).toBe(false);
    expect(executor.inputSchema?.({ assignment: "x".repeat(64_001) })).toBe(false);
    expect(executor.inputSchema?.({ assignment: "ok", harnessOptions: [] })).toBe(false);
    expect(executor.inputSchema?.({ assignment: "ok" })).toBe(true);
  });

  it("explains a refusal and declares a shape its own predicate accepts", () => {
    expect(executor.inputProblem?.({ prompt: "do it" })).toBe("assignment: required");
    expect(executor.inputProblem?.({ assignment: "" })).toBe("assignment: must be at least 1 character(s)");
    expect(executor.inputProblem?.({ assignment: "ok", harnessOptions: [] })).toBe("harnessOptions: must be an object");
    expect(executor.inputProblem?.({ assignment: "ok" })).toBeUndefined();
    expect(executor.inputSchema?.(executor.inputShape?.example)).toBe(true);
  });

  it("declares an unrestricted package that the operator binding consents to", () => {
    expect(codingAgentExecutorPackage).toMatchObject({
      executorIds: [CODING_AGENT_RUN_ID],
      credentials: ["anthropic-api-key", "pi-api-key"],
      configEnv: [
        "GRAPHLOOM_CODING_HARNESS",
        "GRAPHLOOM_CLAUDE_BIN",
        "GRAPHLOOM_CLAUDE_MODEL",
        "GRAPHLOOM_CLAUDE_CONFIG_DIR",
        "GRAPHLOOM_CLAUDE_PASS_ENV",
        "GRAPHLOOM_CLAUDE_STARTUP_TIMEOUT_MS",
        "GRAPHLOOM_CLAUDE_RESPONSE_TIMEOUT_MS",
        "GRAPHLOOM_CODEX_BIN",
        "GRAPHLOOM_CODEX_MODEL",
        "GRAPHLOOM_CODEX_HOME",
        "GRAPHLOOM_CODEX_PASS_ENV",
        "GRAPHLOOM_CODEX_REASONING_EFFORT",
        "GRAPHLOOM_CODEX_RESPONSE_TIMEOUT_MS",
        "GRAPHLOOM_PI_PROVIDER",
        "GRAPHLOOM_PI_MODEL",
        "GRAPHLOOM_PI_AGENT_DIR",
        "GRAPHLOOM_PI_PASS_ENV",
        "GRAPHLOOM_REHEARSAL_SCENARIO",
        "GRAPHLOOM_REHEARSAL_HOME",
      ],
      isolation: "unrestricted",
    });
    expect(codingAgentBinding({ harness: "/h.js" })).toEqual({
      allowedEffects: ["read", "write"],
      allowUnrestricted: true,
      timeoutMs: DEFAULT_CODING_TIMEOUT_MS,
      maxTimeoutMs: DEFAULT_MAX_CODING_TIMEOUT_MS,
      env: { GRAPHLOOM_CODING_HARNESS: "/h.js" },
    });
    expect(codingAgentBinding({ harness: "/h.js", timeoutMs: 5_000 }).timeoutMs).toBe(5_000);
  });

  it("lets a job ask for up to four hours by default, or the operator's own ceiling", () => {
    expect(codingAgentBinding({ harness: "/h.js" }).maxTimeoutMs).toBe(4 * 60 * 60_000);
    expect(codingAgentBinding({ harness: "/h.js", timeoutMs: 5 * 60 * 60_000 }).maxTimeoutMs).toBe(5 * 60 * 60_000);
    expect(codingAgentBinding({ harness: "/h.js", maxTimeoutMs: 8 * 60 * 60_000 }).maxTimeoutMs).toBe(8 * 60 * 60_000);
    expect(() => codingAgentBinding({ harness: "/h.js", timeoutMs: 10_000, maxTimeoutMs: 5_000 })).toThrow("maxTimeoutMs (5000 ms) must be at least timeoutMs (10000 ms)");
  });

  it("fits a stall watchdog inside the job's own wall clock", () => {
    expect(fitWatchdog(600_000, undefined)).toBe(600_000);
    expect(fitWatchdog(600_000, 3 * 60 * 60_000)).toBe(600_000);
    expect(fitWatchdog(600_000, 600_000)).toBe(300_000);
    expect(fitWatchdog(600_000, 120_000)).toBe(60_000);
    expect(fitWatchdog(0, 120_000)).toBe(0);
  });

  it("refuses explicit Claude Code watchdogs that the job timeout would cut off, and leaves defaults to each job", () => {
    // Default watchdogs are fitted inside each job's own wall clock (fitWatchdog), not refused here.
    expect(codingAgentBinding({ harness: claudeCodeHarnessModule, timeoutMs: 400_000 }).timeoutMs).toBe(400_000);
    expect(() => codingAgentBinding({ harness: claudeCodeHarnessModule, timeoutMs: 400_000, claude: { responseTimeoutMs: 400_000 } })).toThrow(
      "claude.responseTimeoutMs (400000 ms) must be shorter than the job timeout (400000 ms), or the job is killed before the stall is reported",
    );
    expect(() => codingAgentBinding({ harness: "/wrapper.js", timeoutMs: 1_000, claude: { startupTimeoutMs: 1_000, responseTimeoutMs: 0 } })).toThrow(
      "claude.startupTimeoutMs (1000 ms)",
    );
    expect(codingAgentBinding({ harness: claudeCodeHarnessModule, timeoutMs: 1_000, claude: { startupTimeoutMs: 999, responseTimeoutMs: 0 } }).timeoutMs).toBe(1_000);
    expect(codingAgentBinding({ harness: "/h.js", timeoutMs: 1_000 }).timeoutMs).toBe(1_000);
  });

  it("binds Claude Code settings as config and an API key only as a credential", () => {
    expect(codingAgentBinding({ harness: claudeCodeHarnessModule })).toEqual({
      allowedEffects: ["read", "write"],
      allowUnrestricted: true,
      timeoutMs: DEFAULT_CODING_TIMEOUT_MS,
      maxTimeoutMs: DEFAULT_MAX_CODING_TIMEOUT_MS,
      env: { GRAPHLOOM_CODING_HARNESS: claudeCodeHarnessModule },
    });
    expect(
      codingAgentBinding({
        harness: claudeCodeHarnessModule,
        claude: {
          command: "/bin/claude",
          model: "opus",
          configDir: "/accounts/gateway",
          apiKey: "sk-ant",
          passEnv: ["AWS_PROFILE", "CLAUDE_CODE_USE_BEDROCK"],
          startupTimeoutMs: 60_000,
          responseTimeoutMs: 0,
        },
      }),
    ).toEqual({
      allowedEffects: ["read", "write"],
      allowUnrestricted: true,
      timeoutMs: DEFAULT_CODING_TIMEOUT_MS,
      maxTimeoutMs: DEFAULT_MAX_CODING_TIMEOUT_MS,
      env: {
        GRAPHLOOM_CODING_HARNESS: claudeCodeHarnessModule,
        GRAPHLOOM_CLAUDE_BIN: "/bin/claude",
        GRAPHLOOM_CLAUDE_MODEL: "opus",
        GRAPHLOOM_CLAUDE_CONFIG_DIR: "/accounts/gateway",
        GRAPHLOOM_CLAUDE_PASS_ENV: "AWS_PROFILE,CLAUDE_CODE_USE_BEDROCK",
        GRAPHLOOM_CLAUDE_STARTUP_TIMEOUT_MS: "60000",
        GRAPHLOOM_CLAUDE_RESPONSE_TIMEOUT_MS: "0",
      },
      credentials: { "anthropic-api-key": "sk-ant" },
    });
    expect(() => codingAgentBinding({ harness: claudeCodeHarnessModule, claude: { configDir: "accounts/gateway" } })).toThrow(
      "claude.configDir must be an absolute path",
    );
    expect(claudeCodeHarnessModule).toMatch(/[\\/]claude\.js$/);
  });

  it("binds Pi settings as config and the API key only as a credential", () => {
    const binding = codingAgentBinding({
      harness: piHarnessModule,
      pi: { provider: "anthropic", modelId: "claude-x", agentDir: "/pi", passEnv: ["GOPATH", "CARGO_HOME"], apiKey: "sk-secret" },
    });
    expect(binding).toEqual({
      allowedEffects: ["read", "write"],
      allowUnrestricted: true,
      timeoutMs: DEFAULT_CODING_TIMEOUT_MS,
      maxTimeoutMs: DEFAULT_MAX_CODING_TIMEOUT_MS,
      env: {
        GRAPHLOOM_CODING_HARNESS: piHarnessModule,
        GRAPHLOOM_PI_PROVIDER: "anthropic",
        GRAPHLOOM_PI_MODEL: "claude-x",
        GRAPHLOOM_PI_AGENT_DIR: "/pi",
        GRAPHLOOM_PI_PASS_ENV: "GOPATH,CARGO_HOME",
      },
      credentials: { "pi-api-key": "sk-secret" },
    });
    expect(JSON.stringify(binding.env)).not.toContain("sk-secret");
    expect(piHarnessModule).toMatch(/[\\/]pi\.js$/);
  });
});
