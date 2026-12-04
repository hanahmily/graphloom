// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import {
  ACTION_SPEC_KEYS,
  PROTOCOL_VERSION,
  assertGraphAction,
  assertGraphDecision,
  assertGraphDefinition,
  assertRunView,
  assertValidationInput,
  assertWireRequest,
  assertWireResponse,
  createScriptedGraph,
  dispatch,
  enter,
  parseJsonBounded,
  stop,
  supervise,
  validate,
  WireValidationError,
  type GraphDefinition,
  type Receipt,
  type RunView,
  type TopologyView,
} from "./index.js";

const helloDefinition: GraphDefinition = {
  graphId: "hello",
  version: "0.0.1",
  stages: [
    { id: "write", name: "Write", requirementIds: ["greeting-bytes"] },
    { id: "review", name: "Review", requirementIds: ["independent-review"] },
  ],
  requirements: [
    {
      id: "greeting-bytes",
      statement: 'GREETING.txt contains exactly "Hello, GraphLoom!\\n" and is the only change.',
      evidenceSchema: "workspace-bytes-v1",
    },
    {
      id: "independent-review",
      statement: "An independent read-only reviewer approves the current revision.",
      evidenceSchema: "review-verdict-v1",
    },
  ],
  defaultValidators: [
    {
      requirementId: "greeting-bytes",
      validatorId: "exact-greeting",
      version: "1",
    },
    {
      requirementId: "independent-review",
      validatorId: "reviewer",
      version: "1",
      independence: "separate-reviewer",
    },
  ],
};

function emptyView(overrides: Partial<RunView> = {}): RunView {
  return {
    runId: "run-1",
    task: { request: "Create GREETING.txt" },
    current: { stageId: "write", attempt: 1 },
    receipts: [],
    evidence: [],
    outstanding: [],
    budgets: { agentInvocations: 64, jobs: 128, decisions: 512, corrections: 8 },
    validatorBindings: helloDefinition.defaultValidators,
    generation: 1,
    stateRevision: 1,
    activeVersion: "hello@0.0.1",
    ...overrides,
  };
}

describe("operations", () => {
  it("builds typed decisions without Accept", () => {
    const d = dispatch(
      {
        stageId: "write",
        kind: "agent",
        purpose: "work",
        instruction: "write greeting",
        resultSchema: "writer-v1",
      },
      "need writer",
    );
    expect(d.action.type).toBe("dispatch");
    expect(d.reason).toBe("need writer");

    const v = validate({ stageId: "write" }, "candidate ready");
    expect(v.action.type).toBe("validate");

    const s = supervise({ reason: "unfamiliar failure" }, "escalate");
    expect(s.action.type).toBe("supervise");

    expect(() =>
      assertGraphAction({ type: "accept", stageId: "write" }),
    ).toThrow(WireValidationError);
  });

  it("rejects an action without its spec object", () => {
    expect(() => assertGraphAction({ type: "stop", reason: "done", blocker: "none" })).toThrow(
      "stop action needs a stop object",
    );
    expect(() => assertGraphAction({ type: "dispatch", job: "run it" })).toThrow("dispatch action needs a job object");
    expect(assertGraphAction({ type: "stop", stop: { reason: "done", blocker: "none" } }).type).toBe("stop");
  });

  it("lets only agent jobs continue a session", () => {
    const job = { stageId: "write", purpose: "work", instruction: "retry", continueFrom: "op-1" } as const;
    expect(dispatch({ ...job, kind: "agent" }, "continue").action).toMatchObject({ job: { continueFrom: "op-1" } });
    expect(() => dispatch({ ...job, kind: "command" }, "continue")).toThrow(
      "only agent jobs carry sessions; a command job cannot continue op-1",
    );
  });
});

describe("assertRunView agentSessions", () => {
  const session = {
    operationId: "op-1",
    stageId: "write",
    attempt: 1,
    generation: 1,
    dispatchKey: "work:acme.agent/code",
    executorId: "acme.agent/code",
    status: "failed" as const,
  };

  it("accepts well-formed sessions, or none", () => {
    expect(assertRunView(emptyView({ agentSessions: [session, { ...session, operationId: "op-2", continuedFrom: "op-1" }] }))
      .agentSessions).toHaveLength(2);
    expect(assertRunView(emptyView()).agentSessions).toBeUndefined();
  });

  it("rejects malformed sessions", () => {
    const bad = (agentSessions: unknown) => () => assertRunView({ ...emptyView(), agentSessions });
    expect(bad({})).toThrow("agentSessions must be an array");
    expect(bad(["op-1"])).toThrow("agentSessions[0] must be an object");
    expect(bad([{ ...session, operationId: "" }])).toThrow("operationId must be a non-empty string");
    expect(bad([{ ...session, attempt: "1" }])).toThrow("attempt must be a finite number");
    expect(bad([{ ...session, status: "running" }])).toThrow("agentSessions[0].status must be one of ok, failed, conflict");
    expect(bad([{ ...session, continuedFrom: 7 }])).toThrow("continuedFrom must be a non-empty string");
  });
});

describe("assertRunView repairAuthority", () => {
  const authority: NonNullable<RunView["repairAuthority"]> = {
    contract: "opaque",
    grants: { sourceRepair: false, validatorSubstitution: true, executorRepair: false },
  };

  it("accepts a well-formed authority, or none", () => {
    expect(assertRunView(emptyView({ repairAuthority: authority })).repairAuthority).toEqual(authority);
    expect(assertRunView(emptyView()).repairAuthority).toBeUndefined();
  });

  it("rejects a malformed authority", () => {
    const bad = (repairAuthority: unknown) => () => assertRunView({ ...emptyView(), repairAuthority });
    expect(bad("opaque")).toThrow("repairAuthority must be an object");
    expect(bad({ ...authority, contract: "patchable" })).toThrow(
      "repairAuthority.contract must be source-repairable or opaque",
    );
    expect(bad({ ...authority, grants: undefined })).toThrow("repairAuthority.grants must be an object");
    expect(bad({ ...authority, grants: { ...authority.grants, executorRepair: "no" } })).toThrow(
      "repairAuthority.grants.executorRepair must be boolean",
    );
  });
});

describe("createScriptedGraph", () => {
  it("returns canned describe and sequenced advances", () => {
    const graph = createScriptedGraph({
      definition: helloDefinition,
      advances: [
        dispatch(
          {
            stageId: "write",
            kind: "agent",
            purpose: "work",
            instruction: "write",
          },
          "start write",
        ),
        (view) =>
          validate(
            { stageId: view.current.stageId },
            "validate after observe",
            JSON.stringify({ seen: view.evidence.length }),
          ),
        stop({ reason: "done scripting", blocker: "test end" }, "stop"),
      ],
    });

    expect(graph.describe().graphId).toBe("hello");
    expect(graph.describe()).not.toBe(helloDefinition);

    const d1 = graph.advance(emptyView());
    expect(d1.action.type).toBe("dispatch");

    const d2 = graph.advance(
      emptyView({ evidence: [{ ref: "e1", kind: "file" }] }),
    );
    expect(d2.action.type).toBe("validate");
    expect(d2.privateState).toBe(JSON.stringify({ seen: 1 }));

    const d3 = graph.advance(emptyView());
    expect(d3.action.type).toBe("stop");

    expect(() => graph.advance(emptyView())).toThrow(/exhausted/);
  });
});

describe("wire validation", () => {
  it("accepts a describe request and rejects bad protocol", () => {
    const ok = assertWireRequest({
      protocolVersion: PROTOCOL_VERSION,
      runId: "r1",
      operationId: "op1",
      generation: 1,
      expectedStateRevision: 0,
      activeVersion: "v1",
      kind: "describe",
    });
    expect(ok.kind).toBe("describe");

    expect(() =>
      assertWireRequest({
        protocolVersion: 99,
        runId: "r1",
        operationId: "op1",
        generation: 1,
        expectedStateRevision: 0,
        activeVersion: "v1",
        kind: "describe",
      }),
    ).toThrow(/protocolVersion/);
  });

  it("checks validation history like evidence", () => {
    const record = { ref: "e1", kind: "review", generation: 1 };
    const input = { requirementId: "r", statement: "s", evidence: [record] };
    expect(assertValidationInput({ ...input, history: [record] }).history).toEqual([record]);
    expect(assertValidationInput(input).history).toBeUndefined();
    expect(() => assertValidationInput({ ...input, history: {} })).toThrow(/history must be an array/);
    expect(() => assertValidationInput({ ...input, history: [{ ref: "e0", kind: "review" }] })).toThrow(/generation/);
  });

  it("checks the validation input's request is a string when present", () => {
    const input = { requirementId: "r", statement: "s", evidence: [] };
    expect(assertValidationInput({ ...input, request: "Fix #7\n" }).request).toBe("Fix #7\n");
    expect(assertValidationInput(input).request).toBeUndefined();
    expect(() => assertValidationInput({ ...input, request: 7 })).toThrow(/request must be a string/);
  });

  it("rejects oversized payloads", () => {
    const huge = `"${"x".repeat(1_000_001)}"`;
    expect(() => parseJsonBounded(huge, 1000)).toThrow(WireValidationError);
  });

  it("checks a declared environment", () => {
    const sha = "a".repeat(64);
    const withEnv = (environment: unknown) => ({ ...helloDefinition, environment });
    expect(
      assertGraphDefinition(
        withEnv({
          checks: [{ id: "go", argv: ["go", "version"] }],
          prepare: [{ id: "generate", argv: ["make", "generate"], timeoutMs: 600_000 }],
          pinnedFiles: [{ path: "CONTRIBUTING.md", sha256: sha }],
        }),
      ).environment?.checks?.[0]?.id,
    ).toBe("go");
    expect(() => assertGraphDefinition(withEnv({ checks: [{ id: "go", argv: [] }] }))).toThrow(/argv/);
    expect(() =>
      assertGraphDefinition(withEnv({ checks: [{ id: "x", argv: ["a"] }], prepare: [{ id: "x", argv: ["b"] }] })),
    ).toThrow(/unique/);
    expect(() => assertGraphDefinition(withEnv({ pinnedFiles: [{ path: "../x", sha256: sha }] }))).toThrow(/inside/);
    expect(() => assertGraphDefinition(withEnv({ pinnedFiles: [{ path: "x", sha256: "abc" }] }))).toThrow(/SHA-256/);
  });

  it("checks prepare inputs and outputs (#174)", () => {
    const withPrepare = (extra: unknown) => ({ ...helloDefinition, environment: { prepare: [{ id: "generate", argv: ["make"], ...(extra as object) }] } });
    const ok = { inputs: ["api/**/*.proto", "!**/skip.proto"], outputs: ["gen/**"] };
    expect(assertGraphDefinition(withPrepare(ok)).environment?.prepare?.[0]?.outputs).toEqual(["gen/**"]);
    expect(() => assertGraphDefinition(withPrepare({ inputs: ["a"] }))).toThrow(/together/);
    expect(() => assertGraphDefinition(withPrepare({ inputs: ["../a"], outputs: ["b"] }))).toThrow(/glob/);
    expect(() => assertGraphDefinition(withPrepare({ inputs: ["a"], outputs: ["/b"] }))).toThrow(/glob/);
    expect(() => assertGraphDefinition(withPrepare({ inputs: ["!a"], outputs: ["b"] }))).toThrow(/at least one/);
    expect(() => assertGraphDefinition({ ...helloDefinition, environment: { checks: [{ id: "c", argv: ["x"], ...ok }] } })).toThrow(/only a prepare/);
  });

  it("checks declared default budgets (#150)", () => {
    const withBudgets = (defaultBudgets: unknown) => ({ ...helloDefinition, defaultBudgets });
    expect(assertGraphDefinition(withBudgets({ agentInvocations: 1800, activeMs: 36_000_000 })).defaultBudgets).toEqual({
      agentInvocations: 1800,
      activeMs: 36_000_000,
    });
    expect(assertGraphDefinition(helloDefinition).defaultBudgets).toBeUndefined();
    expect(() => assertGraphDefinition(withBudgets([]))).toThrow(/defaultBudgets/);
    expect(() => assertGraphDefinition(withBudgets({ tokens: 5 }))).toThrow(/tokens is not a budget/);
    expect(() => assertGraphDefinition(withBudgets({ jobs: 0 }))).toThrow(/positive integer/);
    expect(() => assertGraphDefinition(withBudgets({ jobs: 1.5 }))).toThrow(/positive integer/);
    expect(() => assertGraphDefinition(withBudgets({ jobs: "10" }))).toThrow(/positive integer/);
  });

  it("checks the shape of declared agent roles only (docs/design-release.md §4.4)", () => {
    const withRoles = (agentRoles: unknown) => ({ ...helloDefinition, agentRoles });
    const roles = [
      { role: "implementer", harness: "claude-code", access: "write", setting: "harnesses.implementer" },
      { role: "verifier", harness: "any-harness-name", access: "read", distinctFrom: ["implementer"] },
    ];
    expect(assertGraphDefinition(withRoles(roles)).agentRoles).toEqual(roles);
    expect(assertGraphDefinition(helloDefinition).agentRoles).toBeUndefined();
    expect(() => assertGraphDefinition(withRoles({}))).toThrow(/agentRoles must be an array/);
    expect(() => assertGraphDefinition(withRoles([{ harness: "pi", access: "read" }]))).toThrow(/role/);
    expect(() => assertGraphDefinition(withRoles([{ role: "a", access: "read" }]))).toThrow(/harness/);
    expect(() => assertGraphDefinition(withRoles([{ role: "a", harness: "pi", access: "admin" }]))).toThrow(/access must be read or write/);
    expect(() => assertGraphDefinition(withRoles([roles[0], roles[0]]))).toThrow(/unique/);
    expect(() => assertGraphDefinition(withRoles([{ ...roles[1], distinctFrom: [""] }]))).toThrow(/distinctFrom/);
    expect(() => assertGraphDefinition(withRoles([{ ...roles[1], distinctFrom: "implementer" }]))).toThrow(/distinctFrom/);
    expect(() => assertGraphDefinition(withRoles([{ ...roles[0], setting: 3 }]))).toThrow(/setting/);
    expect(() => assertGraphDefinition(withRoles([{ ...roles[0], model: "x" }]))).toThrow(/model is not a role field/);
  });

  it("checks the shape of the supervisor preference only (design-supervisor-harnesses.md §7.1)", () => {
    const withPreference = (supervisor: unknown) => ({ ...helloDefinition, supervisor });
    const preference = { harnesses: ["claude-code", "pi"], models: { "claude-code": ["opus"], pi: ["deepseek/deepseek-v4-pro"] }, required: true };
    expect(assertGraphDefinition(withPreference(preference)).supervisor).toEqual(preference);
    expect(assertGraphDefinition(withPreference({ harnesses: ["codex"] })).supervisor).toEqual({ harnesses: ["codex"] });
    expect(assertGraphDefinition(helloDefinition).supervisor).toBeUndefined();
    expect(() => assertGraphDefinition(withPreference([]))).toThrow(/definition.supervisor/);
    expect(() => assertGraphDefinition(withPreference({}))).toThrow(/harnesses/);
    expect(() => assertGraphDefinition(withPreference({ harnesses: [] }))).toThrow(/harnesses must be non-empty/);
    expect(() => assertGraphDefinition(withPreference({ harnesses: ["gemini-cli"] }))).toThrow(/harnesses\[0\] must be one of pi, claude-code, codex/);
    expect(() => assertGraphDefinition(withPreference({ harnesses: ["pi", "pi"] }))).toThrow(/repeats pi/);
    expect(() => assertGraphDefinition(withPreference({ harnesses: ["pi"], models: { gemini: ["x"] } }))).toThrow(/models.gemini/);
    expect(() => assertGraphDefinition(withPreference({ harnesses: ["pi"], models: { pi: "x" } }))).toThrow(/models.pi must be an array/);
    expect(() => assertGraphDefinition(withPreference({ harnesses: ["pi"], models: { pi: [""] } }))).toThrow(/models.pi must be an array/);
    expect(() => assertGraphDefinition(withPreference({ harnesses: ["pi"], required: "yes" }))).toThrow(/required must be a boolean/);
    expect(() => assertGraphDefinition(withPreference({ harnesses: ["pi"], select: "pi" }))).toThrow(/select is not a supervisor preference field/);
  });

  it("accepts an approval input's required flag as a boolean, and nothing else", () => {
    const withInputs = (inputs: unknown[]) => ({ ...helloDefinition, approvals: [{ id: "pick", inputs }] });
    const parsed = assertGraphDefinition(withInputs([{ name: "side", pattern: "left|right", required: true }, { name: "note", required: false }, { name: "more" }]));
    expect(parsed.approvals?.[0]?.inputs?.map((i) => i.required)).toEqual([true, false, undefined]);
    expect(() => assertGraphDefinition(withInputs([{ name: "side", required: "yes" }]))).toThrow(/required must be boolean/);
  });
});

describe("GraphDecision.evidence (#119)", () => {
  it("accepts cited refs and rejects anything but an array of strings", () => {
    const base = { reason: "r", action: { type: "stop", stop: { reason: "r", blocker: "b" } } };
    expect(assertGraphDecision({ ...base, evidence: ["ev-1", "probe-1"] }).evidence).toEqual(["ev-1", "probe-1"]);
    expect(assertGraphDecision(base).evidence).toBeUndefined();
    expect(() => assertGraphDecision({ ...base, evidence: "ev-1" })).toThrow(/evidence must be an array of strings/);
    expect(() => assertGraphDecision({ ...base, evidence: [1] })).toThrow(/evidence must be an array of strings/);
  });
});

describe("graph topology on the wire (docs/design-graph-topology.md §3, §5)", () => {
  it("accepts an enter action and its builder, and refuses a malformed EnterSpec", () => {
    const spec = { stageId: "arbitrate", reason: "the review and the fix disagree", evidenceRefs: ["ev-1"] };
    const decision = enter(spec, "arbitrate");
    expect(decision.action).toEqual({ type: "enter", enter: spec });
    expect(assertGraphDecision(decision).action.type).toBe("enter");
    expect(assertGraphAction({ type: "enter", enter: { stageId: "s", reason: "r" } }).type).toBe("enter");
    expect(ACTION_SPEC_KEYS["enter"]).toBe("enter");
    const bad = (enterSpec: unknown) => () => assertGraphAction({ type: "enter", enter: enterSpec });
    expect(bad(undefined)).toThrow("enter action needs a enter object");
    expect(bad({ reason: "r" })).toThrow("enter.stageId must be a non-empty string");
    expect(bad({ stageId: "s", reason: " " })).toThrow("enter.reason must be a non-empty string");
    expect(bad({ stageId: "s", reason: "r", evidenceRefs: "ev-1" })).toThrow("enter.evidenceRefs must be an array of non-empty strings");
    expect(bad({ stageId: "s", reason: "r", evidenceRefs: [""] })).toThrow("enter.evidenceRefs must be an array of non-empty strings");
  });

  it("accepts a supervise action with offers and refuses malformed ones (§5.6)", () => {
    const spec = { reason: "an open point", offers: [{ stageId: "arbitrate", reason: "settles the point", requiredBeforeStop: true }] };
    expect(assertGraphAction({ type: "supervise", supervise: spec }).type).toBe("supervise");
    expect(supervise(spec, "hand over").action).toEqual({ type: "supervise", supervise: spec });
    const bad = (offers: unknown) => () => assertGraphAction({ type: "supervise", supervise: { reason: "r", offers } });
    expect(bad("arbitrate")).toThrow("supervise.offers must be an array of at most 16 offers");
    expect(bad(Array.from({ length: 17 }, () => ({ stageId: "s", reason: "r" })))).toThrow("supervise.offers must be an array of at most 16 offers");
    expect(bad([{ reason: "r" }])).toThrow("supervise.offers[0].stageId must be a non-empty string");
    expect(bad([{ stageId: "s", reason: "" }])).toThrow("supervise.offers[0].reason must be a non-empty string");
    expect(bad([{ stageId: "s", reason: "r", requiredBeforeStop: "yes" }])).toThrow("supervise.offers[0].requiredBeforeStop must be boolean");
  });

  it("accepts a definition with edges in a describe_ok response and refuses a broken one", () => {
    const envelope = { protocolVersion: PROTOCOL_VERSION, runId: "r1", operationId: "op1", generation: 1, expectedStateRevision: 0, activeVersion: "v1", kind: "describe_ok" };
    const topology: GraphDefinition = {
      ...helloDefinition,
      edges: [
        { from: "write", to: "review" },
        { from: "review", to: "write" },
      ],
      start: "write",
      terminal: ["review"],
    };
    expect(assertWireResponse({ ...envelope, definition: topology }).kind).toBe("describe_ok");
    expect(() => assertWireResponse({ ...envelope, definition: { ...topology, edges: [{ from: "write", to: "write" }] } })).toThrow(/self-loop on write/);
    expect(() => assertWireResponse({ ...envelope, definition: { ...helloDefinition, start: "write" } })).toThrow("definition.start needs declared edges");
  });

  const receipt: Receipt = {
    id: "rcpt-1",
    stageId: "arbitrate",
    requirementId: "design-ruling",
    validatorBinding: { requirementId: "design-ruling", validatorId: "ruling", version: "1" },
    candidateFingerprint: "fp",
    evidenceRefs: ["ev-1"],
    valid: false,
  };
  const binding = { requirementId: "design-ruling", validatorId: "ruling", version: "2" };

  it("accepts ValidationInput.receipts and validatorBindings, or neither", () => {
    const input = { requirementId: "r", statement: "s", evidence: [] };
    const full = assertValidationInput({ ...input, receipts: [receipt], validatorBindings: [binding] });
    expect(full.receipts).toEqual([receipt]);
    expect(full.validatorBindings).toEqual([binding]);
    const none = assertValidationInput(input);
    expect(none.receipts).toBeUndefined();
    expect(none.validatorBindings).toBeUndefined();
    const request = { protocolVersion: PROTOCOL_VERSION, runId: "r1", operationId: "op1", generation: 1, expectedStateRevision: 0, activeVersion: "v1" };
    expect(assertWireRequest({ ...request, kind: "evaluate", validatorId: "v", input: { ...input, receipts: [receipt] } }).kind).toBe("evaluate");
  });

  it("refuses malformed receipts and validator bindings in a ValidationInput", () => {
    const bad = (extra: Record<string, unknown>) => () => assertValidationInput({ requirementId: "r", statement: "s", evidence: [], ...extra });
    expect(bad({ receipts: {} })).toThrow("receipts must be an array");
    expect(bad({ receipts: ["rcpt-1"] })).toThrow("receipts[0] must be an object");
    expect(bad({ receipts: [{ ...receipt, stageId: 3 }] })).toThrow("receipts[0].stageId must be a string");
    expect(bad({ receipts: [{ ...receipt, valid: "yes" }] })).toThrow("receipts[0].valid must be boolean");
    expect(bad({ receipts: [{ ...receipt, evidenceRefs: "ev-1" }] })).toThrow("receipts[0].evidenceRefs must be an array of strings");
    expect(bad({ receipts: [{ ...receipt, validatorBinding: { ...receipt.validatorBinding, version: "" } }] })).toThrow(
      "receipts[0].validatorBinding.version must be a non-empty string",
    );
    expect(bad({ validatorBindings: [binding, { requirementId: "r" }] })).toThrow("validatorBindings[1].validatorId must be a non-empty string");
    expect(bad({ validatorBindings: "v" })).toThrow("validatorBindings must be an array");
  });

  const view: TopologyView = {
    start: "write",
    terminal: ["review"],
    edges: [
      { from: "write", to: "review" },
      { from: "review", to: "write" },
    ],
    implicit: true,
    path: [
      { stageId: "write", attempt: 2 },
      { stageId: "review", attempt: 1 },
    ],
  };

  it("accepts RunView.topology, or none", () => {
    expect(assertRunView(emptyView({ topology: view })).topology).toEqual(view);
    const side = { ...view, implicit: false, sideVisit: { stageId: "arbitrate", attempt: 1 } };
    expect(assertRunView(emptyView({ topology: side })).topology?.sideVisit).toEqual({ stageId: "arbitrate", attempt: 1 });
    expect(assertRunView(emptyView()).topology).toBeUndefined();
  });

  it("refuses a malformed RunView.topology", () => {
    const bad = (topology: unknown) => () => assertRunView({ ...emptyView(), topology });
    expect(bad([])).toThrow("topology must be an object");
    expect(bad({ ...view, start: "" })).toThrow("topology.start must be a non-empty string");
    expect(bad({ ...view, terminal: [1] })).toThrow("topology.terminal must be an array of non-empty strings");
    expect(bad({ ...view, edges: [{ from: "write" }] })).toThrow("topology.edges[0].to must be a non-empty string");
    expect(bad({ ...view, implicit: "yes" })).toThrow("topology.implicit must be boolean");
    expect(bad({ ...view, path: undefined })).toThrow("topology.path must be an array");
    expect(bad({ ...view, path: [{ stageId: "write", attempt: 0 }] })).toThrow("topology.path[0].attempt must be a positive integer");
    expect(bad({ ...view, sideVisit: { attempt: 1 } })).toThrow("topology.sideVisit.stageId must be a non-empty string");
  });
});
