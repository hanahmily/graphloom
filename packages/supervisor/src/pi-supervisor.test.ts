// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { dispatch, reenter, returnToNormal, stop, type AgentSessionView, type EvidenceRecord } from "@graphloom/sdk";
import {
  buildRecoveryPrompt,
  buildRepairPrompt,
  createPiSupervisor,
  findConfigured,
  type PiSupervisorSessionPort,
  type SupervisorModelRef,
} from "./pi-supervisor.js";
import { clipMiddle, MAX_TRIGGER_MESSAGE_CHARS } from "./host.js";
import { supervisorProposalKey } from "./tools.js";
import type { SupervisorInput } from "./types.js";

function sampleInput(episodeId = "ep-1"): SupervisorInput {
  return {
    runId: "run-1",
    episodeId,
    trigger: { code: "supervise", message: "unfamiliar failure" },
    view: {
      runId: "run-1",
      task: { request: "hi", repo: "." },
      current: { stageId: "write", attempt: 1 },
      receipts: [],
      evidence: [],
      outstanding: [],
      budgets: { agentInvocations: 10, jobs: 10, decisions: 10, corrections: 4 },
      validatorBindings: [],
      generation: 1,
      stateRevision: 2,
      activeVersion: "hello@0.1.0",
      recoveryEpisodeId: episodeId,
    },
  };
}

function fakeSession(args: {
  replies: string[];
  sessionId?: string;
  sessionFile?: string;
  provider?: string;
  modelId?: string;
  onPrompt?: (text: string) => void;
  switchImpl?: (ref: SupervisorModelRef) => Promise<void>;
}): PiSupervisorSessionPort {
  let replyIndex = 0;
  let provider = args.provider ?? "minimax-cn";
  let modelId = args.modelId ?? "MiniMax-M3";
  return {
    runId: "run-1",
    get provider() {
      return provider;
    },
    get modelId() {
      return modelId;
    },
    sessionId: args.sessionId ?? "sess-abc",
    sessionFile: args.sessionFile ?? "/tmp/sess.jsonl",
    credentialSource: "options",
    async prompt(text) {
      args.onPrompt?.(text);
      const reply = args.replies[replyIndex];
      replyIndex += 1;
      if (reply === undefined) {
        throw new Error("fake session exhausted");
      }
      return reply;
    },
    async close() {
      /* no-op */
    },
    async setModel(ref) {
      if (args.switchImpl) {
        await args.switchImpl(ref);
      }
      provider = ref.provider;
      modelId = ref.modelId;
    },
  };
}

describe("createPiSupervisor", () => {
  it("parses a live decision from the session prompt and reuses one session", async () => {
    const prompted: string[] = [];
    const session = fakeSession({
      replies: [
        JSON.stringify(returnToNormal({ summary: "fixed" }, "return after repair")),
        JSON.stringify(
          stop({ reason: "still blocked", blocker: "external" }, "cannot proceed"),
        ),
      ],
      onPrompt: (t) => prompted.push(t),
    });
    const supervisor = createPiSupervisor({ session });

    const first = await supervisor.decide(sampleInput("ep-1"));
    expect(first).toMatchObject({ action: { type: "return" } });
    const second = await supervisor.decide(sampleInput("ep-2"));
    expect(second).toMatchObject({ action: { type: "stop" } });

    expect(prompted).toHaveLength(2);
    expect(prompted[0]).toContain("ep-1");
    expect(prompted[1]).toContain("ep-2");
    expect(supervisor.binding.sessionId).toBe("sess-abc");
    expect(supervisor.binding.sessionFile).toBe("/tmp/sess.jsonl");
    expect(supervisor.drainProviderCalls()).toBe(2);
    expect(supervisor.drainProviderCalls()).toBe(0);
  });

  it("rejects Accept proposals from the model", async () => {
    const supervisor = createPiSupervisor({
      session: fakeSession({
        // Re-asked once with the parse error; a second Accept still fails the turn.
        replies: [
          JSON.stringify({ action: { type: "accept" }, reason: "ship it" }),
          JSON.stringify({ action: { type: "accept" }, reason: "ship it" }),
        ],
      }),
    });
    await expect(supervisor.decide(sampleInput())).rejects.toMatchObject({
      failureClass: "malformed",
      message: expect.stringMatching(/^supervisor provider malformed: unsupported action type: accept/),
    });
  });

  it("rejects a JSON-only reply that repeats a proposal already at its rejection threshold", async () => {
    const repeated = reenter({ stageId: "write", reason: "check again" }, "reenter");
    const key = supervisorProposalKey("correction_limit", repeated.action);
    const input: SupervisorInput = {
      ...sampleInput(),
      trigger: { code: "correction_limit", message: "stage write is still unresolved" },
      view: {
        ...sampleInput().view,
        escalation: {
          correctionTrials: {},
          handoff: {},
          repeatedProposals: { [key]: { triggerCode: "correction_limit", actionType: "reenter", stageId: "write", count: 2 } },
        },
      },
    };
    const supervisor = createPiSupervisor({
      session: fakeSession({ replies: [JSON.stringify(repeated)] }),
    });
    // A JSON-only reply never calls the admission tools, so there is no
    // in-turn reject() to catch this: it must still be refused here, the
    // same way the tool-calling path's execute() refuses a 3rd repeat.
    await expect(supervisor.decide(input)).rejects.toThrow(/3rd time with no progress/);
  });

  it("journals an explicit model switch and rejects silent fallback", async () => {
    const configured: SupervisorModelRef[] = [
      { provider: "minimax-cn", modelId: "MiniMax-M3" },
      { provider: "openai", modelId: "gpt-4o" },
      { provider: "deepseek", modelId: "deepseek-chat" },
    ];
    const supervisor = createPiSupervisor({
      session: fakeSession({ replies: [], provider: "minimax-cn", modelId: "MiniMax-M3" }),
      configuredModels: configured,
    });

    await supervisor.switchModel({
      provider: "openai",
      modelId: "gpt-4o",
      reason: "provider outage",
    });
    expect(supervisor.binding.provider).toBe("openai");
    expect(supervisor.binding.modelId).toBe("gpt-4o");
    expect(supervisor.binding.switchJournal).toEqual([
      expect.objectContaining({
        from: { provider: "minimax-cn", modelId: "MiniMax-M3" },
        to: { provider: "openai", modelId: "gpt-4o" },
        reason: "provider outage",
        status: "committed",
      }),
    ]);

    await expect(
      supervisor.switchModel({
        provider: "anthropic",
        modelId: "claude-sonnet-4",
        reason: "try another",
      }),
    ).rejects.toThrow(/not configured/i);
    expect(supervisor.binding.provider).toBe("openai");
  });

  it("passes the configured target's own thinkingLevel to the session, not the switch call's", async () => {
    const seen: SupervisorModelRef[] = [];
    const supervisor = createPiSupervisor({
      session: fakeSession({
        replies: [],
        provider: "minimax-cn",
        modelId: "MiniMax-M3",
        switchImpl: async (ref) => {
          seen.push(ref);
        },
      }),
      configuredModels: [
        { provider: "minimax-cn", modelId: "MiniMax-M3" },
        { provider: "minimax-cn", modelId: "MiniMax-M3.1-Flash-Preview", thinkingLevel: "low" },
      ],
    });

    await supervisor.switchModel({
      provider: "minimax-cn",
      modelId: "MiniMax-M3.1-Flash-Preview",
      reason: "model requires adaptive thinking",
    });
    expect(seen).toEqual([{ provider: "minimax-cn", modelId: "MiniMax-M3.1-Flash-Preview", thinkingLevel: "low" }]);

    // Switching back to a model with no configured thinkingLevel must not keep
    // "low" from the previous model: it goes through unset, not re-sent as-is.
    await supervisor.switchModel({ provider: "minimax-cn", modelId: "MiniMax-M3", reason: "revert" });
    expect(seen[1]).toEqual({ provider: "minimax-cn", modelId: "MiniMax-M3" });
  });

  it("records a failed switch intent when setModel throws mid-flight", async () => {
    const supervisor = createPiSupervisor({
      session: fakeSession({
        replies: [],
        switchImpl: async () => {
          throw new Error("auth missing");
        },
      }),
      configuredModels: [
        { provider: "minimax-cn", modelId: "MiniMax-M3" },
        { provider: "openai", modelId: "gpt-4o" },
      ],
    });

    await expect(
      supervisor.switchModel({
        provider: "openai",
        modelId: "gpt-4o",
        reason: "failover",
      }),
    ).rejects.toThrow(/auth missing/);
    expect(supervisor.binding.provider).toBe("minimax-cn");
    expect(supervisor.binding.switchJournal.at(-1)?.status).toBe("failed");
  });

  it("drops an invalid continueFrom from a text-only (non-tool-call) reply instead of letting it reach the controller", async () => {
    const staleSession: AgentSessionView = {
      operationId: "op-1",
      stageId: "fix",
      attempt: 1,
      generation: 1,
      dispatchKey: "review:graphloom.coding-agent/run",
      executorId: "graphloom.coding-agent/run",
      status: "failed",
    };
    const badJob = {
      stageId: "fix",
      kind: "agent" as const,
      purpose: "work" as const,
      instruction: "finish the review",
      writeScope: ["."],
      continueFrom: "op-1",
    };
    const supervisor = createPiSupervisor({
      session: fakeSession({ replies: [JSON.stringify(dispatch(badJob, "finish the stuck review"))] }),
    });
    const input = sampleInput();
    input.view.agentSessions = [staleSession];
    const decision = await supervisor.decide(input);
    expect(decision).toMatchObject({ action: { type: "dispatch", job: { instruction: "finish the review" } } });
    if (!("action" in decision) || decision.action.type !== "dispatch") throw new Error("expected dispatch");
    expect(decision.action.job.continueFrom).toBeUndefined();
  });

  it("keeps a valid continuation from a text-only reply whose job omits executor", async () => {
    const defaultAgentSession: AgentSessionView = {
      operationId: "op-2",
      stageId: "fix",
      attempt: 5,
      generation: 1,
      dispatchKey: "work:graphloom.agent/run",
      executorId: "graphloom.agent/run",
      status: "failed",
    };
    const okJob = {
      stageId: "fix",
      kind: "agent" as const,
      purpose: "work" as const,
      instruction: "finish the implementation",
      writeScope: ["."],
      continueFrom: "op-2",
    };
    const supervisor = createPiSupervisor({
      session: fakeSession({ replies: [JSON.stringify(dispatch(okJob, "finish it"))] }),
    });
    const input = sampleInput();
    input.view.agentSessions = [defaultAgentSession];
    const decision = await supervisor.decide(input);
    expect(decision).toMatchObject({ action: { type: "dispatch", job: { continueFrom: "op-2" } } });
  });

  it("keeps a valid continuation from a text-only reply inheriting a run's own custom-catalog executor", async () => {
    const customCatalogSession: AgentSessionView = {
      operationId: "op-3",
      stageId: "fix",
      attempt: 5,
      generation: 1,
      dispatchKey: "work:graphloom.coding-agent/run",
      executorId: "graphloom.coding-agent/run",
      status: "failed",
    };
    const okJob = {
      stageId: "fix",
      kind: "agent" as const,
      purpose: "work" as const,
      instruction: "finish the implementation",
      writeScope: ["."],
      continueFrom: "op-3",
    };
    const supervisor = createPiSupervisor({
      session: fakeSession({ replies: [JSON.stringify(dispatch(okJob, "finish it"))] }),
    });
    const input = sampleInput();
    input.view.agentSessions = [customCatalogSession];
    const decision = await supervisor.decide(input);
    expect(decision).toMatchObject({ action: { type: "dispatch", job: { continueFrom: "op-3" } } });
  });

  it("replaces a text-only work dispatch missing its writeScope with a reenter, instead of letting it reach the controller", async () => {
    const badJob = {
      stageId: "fix",
      kind: "agent" as const,
      purpose: "work" as const,
      instruction: "implement the fix",
    };
    const supervisor = createPiSupervisor({
      session: fakeSession({ replies: [JSON.stringify(dispatch(badJob, "implement it"))] }),
    });
    const decision = await supervisor.decide(sampleInput());
    expect(decision).toMatchObject({ action: { type: "reenter", reenter: { stageId: "fix" } } });
  });
});

describe("createPiSupervisor in-turn feedback (#117)", () => {
  it("re-asks an unparseable reply once with the parse error, within the same decide()", async () => {
    const prompted: string[] = [];
    const supervisor = createPiSupervisor({
      session: fakeSession({
        replies: ["I think we should return now.", JSON.stringify(returnToNormal({ summary: "ok" }, "return"))],
        onPrompt: (t) => prompted.push(t),
      }),
    });
    await expect(supervisor.decide(sampleInput())).resolves.toMatchObject({ action: { type: "return" } });
    expect(prompted).toHaveLength(2);
    expect(prompted[1]).toMatch(/could not be read as a decision: .*GraphDecision/);
    expect(supervisor.drainProviderCalls()).toBe(2);
  });

  it("does not re-ask when the turn's provider-call allowance is spent", async () => {
    const supervisor = createPiSupervisor({
      session: fakeSession({ replies: ["not json", JSON.stringify(returnToNormal({ summary: "ok" }, "return"))] }),
    });
    await expect(supervisor.decide({ ...sampleInput(), maxProviderCalls: 1 })).rejects.toMatchObject({
      failureClass: "malformed",
      message: expect.stringMatching(/neither a tool call nor GraphDecision JSON/),
      unremedied: "no provider calls left in the run's budget to retry",
    });
    expect(supervisor.drainProviderCalls()).toBe(1);
  });

  it("returns a JSON reply the controller would not admit to the model in the same decide(), then admits the next", async () => {
    const prompted: string[] = [];
    const bad = { reason: "activate", action: { type: "activate_repair", activate: { qualifiedArtifactId: "repair-1", reason: "fix" } } };
    let rejections = 0;
    const supervisor = createPiSupervisor({
      session: fakeSession({
        replies: [JSON.stringify(bad), JSON.stringify(returnToNormal({ summary: "already active" }, "return"))],
        onPrompt: (t) => prompted.push(t),
      }),
    });
    const decided = await supervisor.decide({
      ...sampleInput(),
      admission: {
        facts: { inRecovery: true, canQualify: false, qualifiedArtifactIds: [] },
        refuse: async (action, reason) => ({ action, reason, remaining: 2 }),
        check: async (d) => {
          if (d.action.type !== "activate_repair") return undefined;
          rejections += 1;
          return { action: "activate_repair", reason: "repair-1 is `activated`, not `qualified`", remaining: 2 };
        },
      },
    });
    expect(decided).toMatchObject({ action: { type: "return" } });
    expect(rejections).toBe(1);
    expect(prompted[1]).toContain("repair-1 is `activated`, not `qualified`");
    expect(prompted[1]).toContain("Call one GraphLoom tool: dispatch, observe, validate, reenter, return, or stop.");
  });

  it("rejects a JSON work dispatch missing its writeScope in-turn and charges it, instead of rewriting it into a reenter", async () => {
    const prompted: string[] = [];
    const charged: string[] = [];
    const noScope = dispatch({ stageId: "write", kind: "agent", purpose: "work", instruction: "fix it" }, "retry the work");
    const supervisor = createPiSupervisor({
      session: fakeSession({
        replies: [JSON.stringify(noScope), JSON.stringify(returnToNormal({ summary: "let the graph rerun it" }, "return"))],
        onPrompt: (t) => prompted.push(t),
      }),
    });
    const decided = await supervisor.decide({
      ...sampleInput(),
      admission: {
        facts: { inRecovery: true, canQualify: false, qualifiedArtifactIds: [] },
        check: async () => undefined,
        refuse: async (action, reason) => {
          charged.push(`${action}: ${reason}`);
          return { action, reason, remaining: 3 - charged.length };
        },
      },
    });
    expect(decided).toMatchObject({ action: { type: "return" } });
    expect(charged).toHaveLength(1);
    expect(charged[0]).toMatch(/^dispatch: a work job needs a non-empty writeScope/);
    expect(prompted).toHaveLength(2);
    expect(prompted[1]).toContain("a work job needs a non-empty writeScope");
    expect(prompted[1]).toContain("2 more inadmissible proposals allowed this turn");
  });

  it("lists exactly the offered tools in the recovery prompt", async () => {
    let tools: string[] = [];
    const prompted: string[] = [];
    const session = fakeSession({
      replies: [JSON.stringify(stop({ reason: "blocked", blocker: "x" }, "stop"))],
      onPrompt: (t) => prompted.push(t),
    });
    const prompt = session.prompt.bind(session);
    session.prompt = async (text, options) => {
      tools = (options?.tools ?? []).map((t) => t.name);
      return prompt(text, options);
    };
    const supervisor = createPiSupervisor({ session });
    await supervisor.decide({
      ...sampleInput(),
      admission: { facts: { inRecovery: true, canQualify: false, qualifiedArtifactIds: [] }, check: async () => undefined, refuse: async (action, reason) => ({ action, reason, remaining: 2 }) },
    });
    expect(tools).toEqual(["dispatch", "observe", "validate", "reenter", "return", "stop", "switch_model"]);
    expect(prompted[0]).toContain("Propose exactly one action by calling one GraphLoom tool: dispatch, observe, validate, reenter, return, or stop.");
    expect(prompted[0]).not.toContain("For activate_repair");
  });
});

describe("buildRecoveryPrompt", () => {
  const review = (verdict: string, ref = "ev-review"): EvidenceRecord => ({
    ref,
    kind: "review",
    generation: 1,
    payload: {
      verdict,
      reason: "looks fine",
      producer: { stageId: "fix", purpose: "review" },
    },
  });

  it("tells the supervisor that environment faults outside the run are the operator's, reported as a blocker (#165)", () => {
    const prompt = buildRecoveryPrompt(sampleInput());
    expect(prompt).toContain("Environment faults outside the run (a full disk, a missing tool");
    expect(prompt).toContain("not yours to repair");
    expect(prompt).toContain("Report them to the operator as a blocker (stop, retryable false, needs \"environment\") with the evidence");
    expect(prompt).toContain("repairAuthority.grants.hostRepair");
  });

  it("lists the graph's own recheckable jobs verbatim per requirement and steers checks to rerun, not to composed commands", () => {
    const input = sampleInput();
    input.view.recheckable = ["lint-clean"];
    input.view.recheckJobs = [
      {
        requirementId: "lint-clean",
        stageId: "write",
        operationId: "op-7-aa",
        instruction: "Cheap candidate checks",
        input: { commands: [{ id: "lint", argv: ["make", "-C", "api", "lint"] }] },
        latest: { status: "failed", reason: "lint reported 2 issues" },
        refused: "a recheck of lint-clean already ran on this candidate",
      },
    ];
    const prompt = buildRecoveryPrompt(input);
    expect(prompt).toContain('"instruction": "Cheap candidate checks"');
    expect(prompt).toContain('"make",');
    expect(prompt).toContain('"lint reported 2 issues"');
    expect(prompt).toContain("recheckJobs lists, per requirement, that job's instruction and input exactly as the graph recorded it");
    expect(prompt).toContain("graph check recomposed");
    expect(prompt).toContain("job.justification");
    expect(prompt).toContain("a second recheck of the same job on a candidate (and plugin, generation and host) the first one already judged");
    // With nothing to rerun, none of it is said.
    expect(buildRecoveryPrompt(sampleInput())).not.toContain("recheckJobs");
  });

  it("builds with an executor that declares an effect but no input shape, and shows its grant", () => {
    const input = sampleInput();
    input.view.executors = [
      { id: "acme.cred/post", effect: "write", effectGranted: false },
      { id: "acme.cred/echo", inputShape: { schema: { type: "object" }, example: {} } as never, effect: "read", effectGranted: true },
    ];
    const prompt = buildRecoveryPrompt(input);
    expect(prompt).toContain('"id": "acme.cred/post"');
    expect(prompt).toMatch(/"effectGranted": false/);
    expect(prompt).toContain("executors lists the input shape");
    // With no shape declared anywhere, the guidance about shapes is not given.
    input.view.executors = [{ id: "acme.cred/post", effect: "write", effectGranted: false }];
    expect(buildRecoveryPrompt(input)).not.toContain("executors lists the input shape");
  });

  it("describes the current generation's own evidence by producer and verdict, not just its ref", () => {
    const input = sampleInput();
    input.view.evidence = [review("approved")];
    const prompt = buildRecoveryPrompt(input);
    expect(prompt).toContain("ev-review (fix/review): approved, looks fine");
  });

  it("nudges toward reentering and returning when the plan is already approved but unattempted this generation", () => {
    const input = sampleInput();
    input.view.evidence = [review("approved")];
    const prompt = buildRecoveryPrompt(input);
    expect(prompt).toContain("Prefer reenter then return over re-dispatching another review of the same approved plan.");
  });

  it("does not nudge once work-purpose evidence already exists this generation", () => {
    const input = sampleInput();
    const work: EvidenceRecord = {
      ref: "ev-work",
      kind: "other",
      generation: 1,
      payload: { producer: { stageId: "fix", purpose: "work" } },
    };
    input.view.evidence = [review("approved"), work];
    const prompt = buildRecoveryPrompt(input);
    expect(prompt).not.toContain("Prefer reenter then return");
  });

  it("does not nudge when the latest review in this generation requested changes", () => {
    const input = sampleInput();
    input.view.evidence = [review("request_changes")];
    const prompt = buildRecoveryPrompt(input);
    expect(prompt).not.toContain("Prefer reenter then return");
  });

  it("tells the supervisor to dispatch the stage's work itself on a correction_limit trigger, not reenter", () => {
    const input = sampleInput();
    input.trigger = { code: "correction_limit", message: "stage fix is still unresolved after 2 correction trials; the supervisor decides any further trial" };
    input.view.evidence = [review("approved")];
    const prompt = buildRecoveryPrompt(input);
    expect(prompt).toContain("reenter then return only sends the graph back to the same refusal");
    expect(prompt).toContain("Dispatch that stage's work yourself");
    expect(prompt).toContain('job.writeScope: ["."]');
    expect(prompt).not.toContain("Prefer reenter then return over re-dispatching");
  });

  it("counts older-generation evidence without listing it, keeping detail to the current generation", () => {
    const input = sampleInput();
    input.view.generation = 2;
    input.view.evidence = [review("approved", "ev-old"), { ...review("approved", "ev-new"), generation: 2 }];
    const prompt = buildRecoveryPrompt(input);
    expect(prompt).not.toContain("ev-old");
    expect(prompt).toContain('"total": 2');
    expect(prompt).toContain("ev-new (fix/review): approved, looks fine");
  });

  it("does not grow with the run's total evidence, receipts, sessions, or candidates", () => {
    const sized = (n: number): number => {
      const input = sampleInput();
      input.view.generation = 3;
      input.view.evidence = Array.from({ length: n }, (_, i) => ({
        ...review("approved", `ev-${String(i).padStart(4, "0")}`),
        generation: i < n - 30 ? 1 : 3,
      }));
      input.view.receipts = Array.from({ length: n }, (_, i) => ({
        id: `rc-${String(i).padStart(4, "0")}`,
        stageId: "fix",
        requirementId: "r",
        valid: false,
        evidenceRefs: [],
        validatorId: "v",
        validatorVersion: "1",
        generation: 1,
        acceptedAt: "2026-01-01T00:00:00.000Z",
      })) as unknown as typeof input.view.receipts;
      input.view.agentSessions = Array.from({ length: n }, (_, i) => ({
        operationId: `op-${String(i).padStart(4, "0")}`,
        stageId: "fix",
        attempt: 1,
        generation: 1,
        dispatchKey: "work:graphloom.agent/run",
        executorId: "graphloom.agent/run",
        status: "ok" as const,
        settledAt: "2026-01-01T00:00:00.000Z",
      }));
      input.view.repairCandidates = Array.from({ length: n }, (_, i) => ({
        artifactId: `art-${String(i).padStart(4, "0")}`,
        status: "rejected",
        target: "plugin" as const,
        reason: "x".repeat(2_000),
      }));
      return buildRecoveryPrompt(input).length;
    };
    // Only the counts of older items differ (a few digits).
    expect(sized(500) - sized(60)).toBeLessThan(40);
  });

  it("has no resume preamble; it carries the live case file and offers record_finding", () => {
    const input = sampleInput();
    input.caseFile = {
      facts: [{ id: "fact-1", text: "the fix is on disk", evidence: ["ev-diff"], since: 1, dependsOn: {} }],
      refuted: [{ id: "refuted-2", claim: "the wrapper corrupts arguments", by: ["ev-call"], since: 1, dependsOn: {} }],
      attempts: [{ episodeId: "ep-0", trigger: "stalled", action: "reenter: retry", outcome: "generation is now 2", generation: 1 }],
      open: [{ text: "why does the review time out?", since: 1 }],
    };
    input.recordFinding = async () => ({ kept: true });
    const prompt = buildRecoveryPrompt(input);
    expect(prompt).not.toContain("just resumed");
    expect(prompt).toContain("- fact fact-1 (generation 1; ev-diff): the fix is on disk");
    expect(prompt).toContain("- refuted refuted-2 (generation 1; ev-call): the wrapper corrupts arguments");
    expect(prompt).toContain("- attempt in ep-0 (stalled, generation 1): reenter: retry -> generation is now 2");
    expect(prompt).toContain("- open question: why does the review time out?");
    expect(prompt).toContain("call record_finding");
  });
});

describe("buildRecoveryPrompt: the graph topology (docs/design-graph-topology.md §10)", () => {
  const topologyView = {
    start: "fix",
    terminal: ["review"],
    edges: [
      { from: "fix", to: "review" },
      { from: "review", to: "fix" },
      { from: "arb", to: "fix" },
      { from: "arb", to: "review" },
    ],
    implicit: false,
    path: [
      { stageId: "fix", attempt: 2 },
      { stageId: "review", attempt: 1 },
    ],
  };
  const nodes: NonNullable<SupervisorInput["nodes"]> = [
    { id: "fix", name: "Fix", entry: "graph" },
    { id: "review", name: "Review", entry: "graph" },
    { id: "arb", name: "Arbitrate", entry: "supervisor", maxVisits: 3, visitsLeft: 2 },
  ];
  const facts = { inRecovery: true, canQualify: false, qualifiedArtifactIds: [] as string[] };
  const withTopology = (over: { sideVisit?: { stageId: string; attempt: number }; canEnter?: string[]; exits?: string[]; trigger?: SupervisorInput["trigger"] } = {}): SupervisorInput => {
    const input = sampleInput();
    return {
      ...input,
      ...(over.trigger !== undefined ? { trigger: over.trigger } : {}),
      view: { ...input.view, topology: { ...topologyView, ...(over.sideVisit !== undefined ? { sideVisit: over.sideVisit } : {}) } },
      nodes,
      admission: {
        facts: { ...facts, ...(over.canEnter !== undefined ? { canEnter: over.canEnter } : {}), ...(over.exits !== undefined ? { exits: over.exits } : {}) },
        check: async () => undefined,
        refuse: async (action, reason) => ({ action, reason, remaining: 2 }),
      },
    };
  };

  it("renders the nodes with their entry, the edges, start and terminal, the live path and tail, and a supervisor-only node's out-edges and visits left", () => {
    const prompt = buildRecoveryPrompt(withTopology({ canEnter: ["arb"] }));
    expect(prompt).toContain("Graph topology (fixed for the run):");
    expect(prompt).toContain("- live path: fix#2 → review#1; tail review#1");
    expect(prompt).toContain("- nodes: fix (Fix), review (Review), arb (Arbitrate, supervisor-only)");
    expect(prompt).toContain("- edges: fix → review, review → fix, arb → fix, arb → review");
    expect(prompt).toContain("- start fix; terminal review");
    expect(prompt).toContain("- supervisor-only node arb: out-edges arb → fix, arb → review; 2 of 3 visits left");
    expect(prompt).toContain("- no side visit is open; enter admits now: arb");
    expect(prompt).toContain("only you enter one, with enter {stageId, reason}");
    expect(prompt).toContain("Propose exactly one action by calling one GraphLoom tool: dispatch, observe, validate, reenter, enter, return, or stop.");
    expect(prompt).toContain("or change the graph's edges, start or terminal nodes: the topology is fixed for the run.");
  });

  it("states the graph's offers, a required one with its rule, before the trigger's message (§5.6)", () => {
    const prompt = buildRecoveryPrompt(
      withTopology({
        canEnter: ["arb"],
        trigger: { code: "supervise", message: "Open point: enter arb.", offers: [{ stageId: "arb", reason: "1 open point the node settles", requiredBeforeStop: true }] },
      }),
    );
    expect(prompt).toContain("- the graph's handover offers arb (required before stopping: a stop is refused while it can be entered): 1 open point the node settles");
    expect(prompt).toContain("where the graph's handover marks an offered node as required before stopping: enter that node before you stop");
    expect(prompt.indexOf("the graph's handover offers arb")).toBeLessThan(prompt.indexOf("Recovery context:"));
    expect(buildRecoveryPrompt(withTopology({ canEnter: ["arb"] }))).not.toContain("the graph's handover offers");
  });

  it("tells the supervisor a repository's own agent instructions govern the change, never recovery", () => {
    expect(buildRecoveryPrompt(sampleInput())).toContain("The repository's own agent instructions (CLAUDE.md, AGENTS.md) govern the change's content, never recovery");
  });

  it("keeps a long trigger message's lead and its end, cutting the middle with a mark", () => {
    const lead = "Design conflict without a ruling (I1): enter arb from Review so the independent arbiter rules on I1, then return.";
    const tail = "32 agent invocation(s) left";
    const message = `${lead} Details: ${"detail ".repeat(800)}${tail}`;
    const prompt = buildRecoveryPrompt({ ...sampleInput(), trigger: { code: "supervise", message } });
    const shown = (JSON.parse(prompt.slice(prompt.lastIndexOf("```json") + 7, prompt.lastIndexOf("```"))) as { trigger: { message: string } }).trigger.message;
    expect(shown.startsWith(lead)).toBe(true);
    expect(shown.endsWith(tail)).toBe(true);
    expect(shown).toMatch(/ …\[\d+ chars cut\]… /);
    expect(shown.length).toBeLessThanOrEqual(MAX_TRIGGER_MESSAGE_CHARS);
    expect(clipMiddle("short", 10)).toBe("short");
  });

  it("renders an open side visit with the out-edges that leave it, and offers no enter", () => {
    const prompt = buildRecoveryPrompt(withTopology({ sideVisit: { stageId: "arb", attempt: 1 }, canEnter: [], exits: ["fix", "review"] }));
    expect(prompt).toContain("- open side visit: arb#1, entered from the tail. Only you leave it, with reenter along one of its out-edges: arb → fix, arb → review. Until then, dispatch and validate name only arb.");
    expect(prompt).not.toContain("- no side visit is open");
    expect(prompt).not.toMatch(/GraphLoom tool: [^.]*\benter\b/);
  });

  it("guides the supervisor_node_settled trigger: read the receipts and reasons, leave along the out-edge that fits, and names its safe default", () => {
    const prompt = buildRecoveryPrompt(
      withTopology({
        sideVisit: { stageId: "arb", attempt: 1 },
        canEnter: [],
        exits: ["fix", "review"],
        trigger: { code: "supervisor_node_settled", message: "supervisor-only node arb settled in visit 3 (attempt 1): rcpt-9 (req-arb, validator node v1): ruled. Leave it with reenter along an out-edge (arb → fix, arb → review).", evidenceRefs: ["ev-9"] },
      }),
    );
    expect(prompt).toContain("This episode's trigger is supervisor_node_settled");
    expect(prompt).toContain("leave the node with reenter along the out-edge whose target fits the result");
    expect(prompt).toContain("without relying on the receipt");
    expect(prompt).toContain("return does not leave the node");
    expect(prompt).toContain("its safe default is a retryable stop naming the node");
    expect(prompt).toContain('"code": "supervisor_node_settled"');
  });

  it("starts an operator_answer episode with the question and the answer, and tells a reply-protocol supervisor how to ask (§19)", () => {
    const input = sampleInput();
    const prompt = buildRecoveryPrompt({
      ...input,
      trigger: { code: "operator_answer", message: "The operator answered question grain that episode ep-1 stopped on (ev-9). Question: Per row or per batch? Answer: Per row.", evidenceRefs: ["ev-9"] },
      caseFile: {
        facts: [],
        refuted: [],
        attempts: [],
        open: [],
        answers: [{ questionId: "grain", question: "Per row or per batch?", answer: "Per row.", evidenceRef: "ev-9", askedIn: "ep-1", operator: "maintainer", at: "2026-12-01T00:00:00Z", generation: 4 }],
      },
    });
    expect(prompt).toContain("This episode's trigger is operator_answer");
    expect(prompt).toContain("Do not ask the same question again");
    // An answer asking for something the graph checks or produces goes back to the graph, never to a stop.
    expect(prompt).toContain("an answer asking for something the graph checks or produces");
    expect(prompt).toContain("never stop for such an answer");
    expect(prompt).toContain("- operator answer to question grain (asked in ep-1) (generation 4; ev-9): Q: Per row or per batch? A: Per row.");
    // The tool protocol carries the question's guidance in the stop tool; the reply protocol says it in the prompt.
    expect(prompt).not.toContain('stop with "question"');
    expect(buildRecoveryPrompt(input, { current: { provider: "p", modelId: "m" }, configured: [], protocol: "reply" })).toContain('When only the operator can decide, the stop object also carries "question": {"id", "text"}');
  });

  it("shows only the live path for an implicit chain, and no supervisor-only guidance", () => {
    const input = sampleInput();
    const prompt = buildRecoveryPrompt({
      ...input,
      view: { ...input.view, topology: { start: "write", terminal: ["review"], edges: [{ from: "write", to: "review" }, { from: "review", to: "write" }], implicit: true, path: [{ stageId: "write", attempt: 1 }] } },
    });
    expect(prompt).toContain("- live path: write#1; tail write#1");
    expect(prompt).toContain("the graph is a chain of its stages in order");
    expect(prompt).not.toContain("- edges:");
    expect(prompt).not.toContain("supervisor-only");
  });

  it("has no topology section for a view without one", () => {
    expect(buildRecoveryPrompt(sampleInput())).not.toContain("Graph topology");
  });
});

describe("buildRepairPrompt", () => {
  const request = {
    candidateRoot: "/repairs/r1/candidate",
    target: "executor" as const,
    reason: "the executor writes outside its write scope on review-purpose jobs",
  };

  it("says the topology is fixed for a run: nodes, edges, start, terminal, entry and visit caps", () => {
    const prompt = buildRepairPrompt(request);
    expect(prompt).toContain("Do not add, remove, rename, or reorder graph steps (nodes); do not add, remove or reorder edges, or change the start node, the terminal nodes, or any node's entry or visit cap (maxVisits)");
  });

  it("asks for a first patch with no reviewer feedback", () => {
    const prompt = buildRepairPrompt(request);
    expect(prompt).toContain("now authoring the qualified repair you proposed");
    expect(prompt).not.toContain("independent reviewer rejected");
  });

  it("sends the independent reviewer's own rejection back for a revision, not a fresh patch", () => {
    const prompt = buildRepairPrompt({ ...request, reviewFeedback: "the read-only flag is set but never enforced" });
    expect(prompt).toContain("revising the qualified repair you are authoring after the independent reviewer sent it back");
    expect(prompt).toContain("independent reviewer rejected your last revision");
    expect(prompt).toContain("the read-only flag is set but never enforced");
    expect(prompt).not.toContain("now authoring the qualified repair you proposed");
  });
});

describe("findConfigured", () => {
  const configured: SupervisorModelRef[] = [
    { provider: "minimax-cn", modelId: "MiniMax-M3" },
    { provider: "minimax-cn", modelId: "MiniMax-M3.1-Flash-Preview", thinkingLevel: "low" },
  ];

  it("returns the operator's own entry, thinkingLevel included, for a configured model", () => {
    expect(findConfigured(configured, { provider: "minimax-cn", modelId: "MiniMax-M3.1-Flash-Preview" })).toEqual({
      provider: "minimax-cn",
      modelId: "MiniMax-M3.1-Flash-Preview",
      thinkingLevel: "low",
    });
  });

  it("returns an entry with no thinkingLevel key for a model that does not need one", () => {
    const found = findConfigured(configured, { provider: "minimax-cn", modelId: "MiniMax-M3" });
    expect(found).toEqual({ provider: "minimax-cn", modelId: "MiniMax-M3" });
    expect(found).not.toHaveProperty("thinkingLevel");
  });

  it("returns undefined for a model the operator never configured", () => {
    expect(findConfigured(configured, { provider: "anthropic", modelId: "claude-sonnet-4-5" })).toBeUndefined();
  });
});

describe("calls others spend against a turn's allowance", () => {
  it("caps a prompt by what a reviewer had spent, and lets it shrink while the prompt runs", async () => {
    let reserved = 2;
    const seen: Array<{ maxTurns?: number; during: number | undefined }> = [];
    const session = fakeSession({ replies: [JSON.stringify(stop({ reason: "blocked", blocker: "external" }, "stop"))] });
    const prompt = session.prompt.bind(session);
    session.prompt = async (text, options) => {
      reserved = 3;
      seen.push({ ...(options?.maxTurns !== undefined ? { maxTurns: options.maxTurns } : {}), during: options?.reservedTurns?.() });
      return prompt(text, options);
    };
    const supervisor = createPiSupervisor({ session });
    await supervisor.decide({
      ...sampleInput(),
      maxProviderCalls: 5,
      admission: { facts: { inRecovery: true, canQualify: false, qualifiedArtifactIds: [] }, check: async () => undefined, refuse: async () => ({ action: "stop", reason: "", remaining: 0 }), reservedProviderCalls: () => reserved },
    });
    // Two were already spent when the prompt began; one more was spent while it ran.
    expect(seen).toEqual([{ maxTurns: 3, during: 1 }]);
  });
});

describe("a mid-decide drain of the settlement counter", () => {
  it("never restores the turn's allowance for the JSON-refutation retry", async () => {
    const maxProviderCalls = 3;
    let started = 0;
    let pending = 0;
    let reserved = 0;
    const maxTurnsSeen: Array<number | undefined> = [];
    const proposal = JSON.stringify(stop({ reason: "blocked", blocker: "external" }, "stop"));
    const session = fakeSession({ replies: [proposal, proposal, proposal, proposal] });
    const prompt = session.prompt.bind(session);
    session.prompt = async (text, options) => {
      maxTurnsSeen.push(options?.maxTurns);
      started += 1;
      pending += 1;
      return prompt(text, options);
    };
    session.drainTurnCount = () => {
      const n = pending;
      pending = 0;
      return n;
    };
    const supervisor = createPiSupervisor({ session });
    await expect(
      supervisor.decide({
        ...sampleInput(),
        maxProviderCalls,
        admission: {
          facts: { inRecovery: true, canQualify: false, qualifiedArtifactIds: [] },
          check: async (p) => {
            // What loop.ts does while the prompt is running: settle the supervisor, then a reviewer's call is reserved.
            supervisor.drainProviderCalls();
            reserved = 1;
            return { action: p.action.type, reason: "refused", remaining: 5 };
          },
          refuse: async (action, reason) => ({ action, reason, remaining: 5 }),
          reservedProviderCalls: () => reserved,
        },
      }),
    ).rejects.toThrow(/inadmissible proposal/);
    expect(started).toBeLessThanOrEqual(maxProviderCalls);
    expect(maxTurnsSeen.at(-1)).toBeLessThanOrEqual(1);
  });
});
