// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import type { JobSpec } from "@graphloom/sdk";
import { commandBroadens, graphReference, jobKeyOf, recheckJobsView, recheckTarget, composedCheckRefusal, recheckBasis, recheckEpoch, repeatedRecheckRefusal, staleVerdictRefusal } from "./recheck.js";
import { supervisorAdmissionRefusal } from "./loop.js";
import type { DurableRunState, RecheckRecord } from "./state.js";

const commandJob = (argv: string[], over: Partial<JobSpec> = {}): JobSpec => ({
  stageId: "fix",
  kind: "command",
  purpose: "check",
  readOnly: true,
  instruction: "Cheap candidate checks",
  executor: { id: "graphloom.command/run" },
  input: { commands: [{ id: "c", argv }] },
  ...over,
});

function stateWith(extra: Partial<DurableRunState> = {}): DurableRunState {
  return {
    activeVersion: "g@1",
    generation: 1,
    candidateDigest: "d1",
    intake: { bundle: { manifestDigest: "m", entryDigest: "e" } },
    definition: { stages: [{ id: "fix", name: "Fix", requirementIds: ["lint-clean"] }], requirements: [{ id: "lint-clean", statement: "lint is clean", evidenceSchema: "x" }] },
    checkJobs: [
      { operationId: "op-1", stageId: "fix", job: commandJob(["make", "-C", "api", "lint"]), confined: true, settledAt: "t", evidenceRefs: [] },
      { operationId: "op-2", stageId: "fix", job: commandJob(["go", "test", "-run", "TestX", "./api/data"], { instruction: "Regression" }), confined: true, settledAt: "t", evidenceRefs: [] },
    ],
    ...extra,
  } as unknown as DurableRunState;
}

describe("commandBroadens", () => {
  it("is true for the same command and for the same program at a wider scope, false for another command", () => {
    const graph = ["make", "-C", "api", "lint"];
    expect(commandBroadens(["make", "-C", "api", "lint"], graph)).toBe(true);
    expect(commandBroadens(["make", "lint"], graph)).toBe(true);
    expect(commandBroadens(["make"], graph)).toBe(true);
    expect(commandBroadens(["make", "build"], graph)).toBe(false);
    expect(commandBroadens(["make", "lint", "extra-target"], graph)).toBe(false);
    expect(commandBroadens(["golangci-lint", "run"], graph)).toBe(false);
    expect(commandBroadens(["go", "test", "./..."], ["go", "test", "./api/..."])).toBe(true);
    expect(commandBroadens(["go", "test", "./api/..."], ["go", "test", "./api/data"])).toBe(true);
    expect(commandBroadens(["go", "test", "./other/..."], ["go", "test", "./api/data"])).toBe(false);
    expect(commandBroadens(["go", "test", "-v", "./..."], ["go", "test", "./api/..."])).toBe(true);
    expect(commandBroadens(["sh", "-c", "other script"], ["sh", "-c", "the graph's script"])).toBe(false);
  });
});

describe("composedCheckRefusal", () => {
  const state = stateWith();
  it("refuses a command job that duplicates or broadens a recorded graph command, naming the job and the rerun", () => {
    const refusal = composedCheckRefusal(state, commandJob(["make", "lint"], { instruction: "Run make lint in the repository root" }));
    expect(refusal).toMatch(/duplicates or broadens the graph's own check "Cheap candidate checks" \(op-1, command c\)/);
    // op-1 is not the stage's newest check job: the rerun names it.
    expect(refusal).toContain('validate {"rerun": {"requirementId": "lint-clean", "operationId": "op-1"}}');
    expect(refusal).toContain("job.justification");
    const newest = composedCheckRefusal(state, commandJob(["go", "test", "./..."]));
    expect(newest).toMatch(/"Regression" \(op-2/);
    expect(newest).toContain('validate {"rerun": {"requirementId": "lint-clean"}}');
  });
  it("admits a justified one, other commands, other stages, diagnostics, agent work and non-command executors", () => {
    expect(composedCheckRefusal(state, commandJob(["make", "lint"], { justification: "also covers the docs module the graph's command skips" }))).toBeUndefined();
    expect(composedCheckRefusal(state, commandJob(["make", "build"]))).toBeUndefined();
    expect(composedCheckRefusal(state, commandJob(["make", "lint"], { stageId: "other" }))).toBeUndefined();
    expect(composedCheckRefusal(state, commandJob(["make", "lint"], { purpose: "diagnostic" }))).toBeUndefined();
    expect(composedCheckRefusal(state, { stageId: "fix", kind: "agent", purpose: "work", instruction: "Fix the typo, then run make lint", writeScope: ["."] })).toBeUndefined();
    expect(composedCheckRefusal(state, commandJob(["make", "lint"], { executor: { id: "acme.other/run" } }))).toBeUndefined();
  });
});

describe("repeatedRecheckRefusal", () => {
  const failed = (state: DurableRunState, reason = "lint reported 2 issues"): RecheckRecord => {
    const validation = { accepted: false, reason: `not accepted: ${reason}`, requirements: [{ requirementId: "lint-clean", status: "failed", reason }] };
    return {
      requirementId: "lint-clean",
      stageId: "fix",
      by: "supervisor",
      sourceOperationId: "op-1",
      at: "t",
      settledAt: "t",
      job: "ok",
      evidenceRefs: [],
      validation,
      basis: recheckBasis(state),
      epoch: recheckEpoch(state),
    };
  };

  it("refuses a second recheck on the same candidate, quoting the outcome and what could change it", () => {
    const base = stateWith();
    expect(repeatedRecheckRefusal(base, "lint-clean")).toBeUndefined();
    const once = { ...base, rechecks: [failed(base)] };
    const refusal = repeatedRecheckRefusal(once, "lint-clean")!;
    expect(refusal).toMatch(/already ran on this candidate and returned failed: lint reported 2 issues/);
    expect(refusal).toMatch(/edit the candidate.*qualify_repair.*new generation/);
  });

  it("allows it once the candidate changed, a new generation started, or the outcome was accepted", () => {
    const base = stateWith();
    const once = { ...base, rechecks: [failed(base)] };
    expect(repeatedRecheckRefusal({ ...once, candidateDigest: "d2" }, "lint-clean")).toBeUndefined();
    expect(repeatedRecheckRefusal({ ...once, generation: 2 }, "lint-clean")).toBeUndefined();
    const accepted = { ...failed(base), validation: { accepted: true, reason: "ok" } };
    expect(repeatedRecheckRefusal({ ...base, rechecks: [accepted] }, "lint-clean")).toBeUndefined();
  });

  it("never refuses a changed candidate, however often the outcome repeated, and a host change lifts the refusal", () => {
    const at = (digest: string) => ({ ...stateWith(), candidateDigest: digest });
    const rechecks = ["d1", "d2", "d3"].map((d) => failed(at(d)));
    expect(repeatedRecheckRefusal({ ...at("d4"), rechecks }, "lint-clean")).toBeUndefined();
    const same = { ...at("d3"), rechecks };
    expect(repeatedRecheckRefusal(same, "lint-clean")).toMatch(/already ran on this candidate/);
    expect(repeatedRecheckRefusal({ ...same, hostChanges: [{}] } as unknown as DurableRunState, "lint-clean")).toBeUndefined();
    expect(repeatedRecheckRefusal({ ...same, activeVersion: "g@2" }, "lint-clean")).toBeUndefined();
  });
});

describe("choosing which recorded check job to run again", () => {
  const state = stateWith();
  it("runs the newest by default, any recorded job of the stage by operationId, and refuses an unknown one", () => {
    expect(recheckTarget(state, "lint-clean")).toMatchObject({ stageId: "fix", record: { operationId: "op-2" } });
    expect(recheckTarget(state, "lint-clean", "op-1")).toMatchObject({ record: { operationId: "op-1" } });
    expect(recheckTarget(state, "lint-clean", "op-99")).toEqual({ refusal: expect.stringMatching(/no check job op-99 of stage fix is recorded \(recorded: op-1, op-2\)/) });
  });

  it("lists the newest job verbatim with the stage's other recorded jobs, long strings cut and marked", () => {
    const long = "x".repeat(700);
    const withLong = stateWith();
    withLong.checkJobs![1]!.job = commandJob(["sh", "-c", long], { instruction: "Regression" });
    const [entry] = recheckJobsView(withLong);
    expect(entry).toMatchObject({ requirementId: "lint-clean", operationId: "op-2", instruction: "Regression" });
    expect(JSON.stringify(entry!.input)).toContain("…(+100 chars)");
    expect(entry!.otherJobs).toEqual([{ operationId: "op-1", instruction: "Cheap candidate checks", input: { commands: [{ id: "c", argv: ["make", "-C", "api", "lint"] }] } }]);
  });

  it("keeps a repeat verdict per job: another job's recheck is not a repeat of this one's", () => {
    const base = stateWith();
    const [lint, tests] = base.checkJobs!.map((r) => jobKeyOf(r.job));
    const validation = { accepted: false, reason: "not accepted", requirements: [{ requirementId: "lint-clean", status: "failed", reason: "bad" }] };
    const record = { requirementId: "lint-clean", stageId: "fix", by: "supervisor", sourceOperationId: "op-1", at: "t", settledAt: "t", job: "ok", evidenceRefs: [], validation, jobKey: lint, basis: recheckBasis(base), epoch: recheckEpoch(base) } as RecheckRecord;
    const ran = { ...base, rechecks: [record] };
    expect(repeatedRecheckRefusal(ran, "lint-clean", lint)).toMatch(/already ran on this candidate/);
    expect(repeatedRecheckRefusal(ran, "lint-clean", tests)).toBeUndefined();
  });
});

describe("a latest recheck outcome that predates newer check jobs (the live run hub-a48bc99c)", () => {
  const validation = { accepted: false, reason: "validation inconclusive: no RED check ran on the current change", requirements: [{ requirementId: "lint-clean", status: "inconclusive", reason: "no RED check ran on the current change" }] };
  const recheck = { requirementId: "lint-clean", stageId: "fix", by: "supervisor", sourceOperationId: "op-1", operationId: "op-3", at: "2026-12-28T03:44:15.000Z", settledAt: "2026-12-28T03:44:54.000Z", job: "ok", evidenceRefs: [], validation } as RecheckRecord;
  const job = (operationId: string, settledAt: string, instruction: string) => ({ operationId, stageId: "fix", job: commandJob(["make", "lint"], { instruction }), confined: true, settledAt, evidenceRefs: [] });

  it("names the stage's check jobs that settled after it, and says when it settled", () => {
    const state = stateWith({
      checkJobs: [job("op-1", "2026-12-28T03:42:00.000Z", "Cheap candidate checks"), job("op-3", "2026-12-28T03:44:50.000Z", "Cheap candidate checks"), job("op-215", "2026-12-28T08:35:22.000Z", "RED check"), job("op-217", "2026-12-28T08:42:37.000Z", "Full candidate checks")],
      rechecks: [recheck],
    });
    const [entry] = recheckJobsView(state);
    expect(entry!.latest).toEqual({ status: "inconclusive", reason: "no RED check ran on the current change", at: "2026-12-28T03:44:54.000Z", judgedBefore: ["op-215", "op-217"] });
    expect(graphReference(state, "fix")).toContain("[latest check: inconclusive: no RED check ran on the current change (judged before op-215, op-217 settled)]");
  });

  it("marks nothing when no check job settled after it", () => {
    const state = stateWith({ checkJobs: [job("op-1", "2026-12-28T03:42:00.000Z", "Cheap candidate checks"), job("op-3", "2026-12-28T03:44:50.000Z", "Cheap candidate checks")], rechecks: [recheck] });
    const [entry] = recheckJobsView(state);
    expect(entry!.latest).toEqual({ status: "inconclusive", reason: "no RED check ran on the current change", at: "2026-12-28T03:44:54.000Z" });
    expect(graphReference(state, "fix")).not.toContain("judged before");
  });
});

describe("a supervisor stop that cites a stale verdict (core §8.1)", () => {
  const validation = { accepted: false, reason: "inconclusive", requirements: [{ requirementId: "lint-clean", status: "inconclusive", reason: "no RED check ran" }] };
  const verdict = { requirementId: "lint-clean", stageId: "fix", by: "supervisor", sourceOperationId: "op-1", operationId: "op-3", at: "2026-12-28T03:44:15.000Z", settledAt: "2026-12-28T03:44:54.000Z", job: "ok", evidenceRefs: ["ev-7"], validation } as RecheckRecord;
  const job = (operationId: string, settledAt: string, instruction: string) => ({ operationId, stageId: "fix", job: commandJob(["make", "lint"], { instruction }), confined: true, settledAt, evidenceRefs: [] });
  const stale = (extra: Partial<DurableRunState> = {}) => stateWith({
    mode: "recovery", current: { stageId: "fix", attempt: 1 }, budgets: { jobs: 5 },
    checkJobs: [job("op-1", "2026-12-28T03:42:00.000Z", "Cheap candidate checks"), job("op-3", "2026-12-28T03:44:50.000Z", "Cheap candidate checks"), job("op-215", "2026-12-28T08:35:22.000Z", "RED check")],
    rechecks: [verdict], ...extra,
  } as Partial<DurableRunState>);

  it("is refused, naming the newer evidence and the validation that comes first", () => {
    const refusal = staleVerdictRefusal(stale(), ["ev-7"], "");
    expect(refusal).toMatch(/cited verdict of lint-clean \(inconclusive: no RED check ran\).*after it \(op-215\).*validate with rerun \{requirementId: "lint-clean", operationId: "op-215"\}/);
    // The verdict is cited by its operation id in the stop's own text too.
    expect(staleVerdictRefusal(stale(), [], "the recheck op-3 shows the RED check cannot run")).toMatch(/op-215/);
  });

  it("is allowed when it cites another record, when nothing settled after the verdict, and outside recovery", () => {
    expect(staleVerdictRefusal(stale(), ["ev-9"], "unrelated")).toBeUndefined();
    expect(staleVerdictRefusal(stale({ checkJobs: [job("op-1", "2026-12-28T03:42:00.000Z", "Cheap candidate checks")] }), ["ev-7"], "")).toBeUndefined();
    expect(staleVerdictRefusal(stale({ mode: "normal" } as Partial<DurableRunState>), ["ev-7"], "")).toBeUndefined();
  });

  it("is allowed after the supervisor validated the newer evidence: the new verdict postdates it", () => {
    const fresh = { ...verdict, operationId: "op-218", sourceOperationId: "op-215", settledAt: "2026-12-28T08:50:00.000Z", evidenceRefs: ["ev-30"], basis: "b" } as RecheckRecord;
    const state = stale({ rechecks: [verdict, fresh], checkJobs: [...stale().checkJobs!, job("op-218", "2026-12-28T08:49:50.000Z", "RED check")] });
    expect(staleVerdictRefusal(state, ["ev-30"], "")).toBeUndefined();
    // The older verdict is no longer the requirement's latest: citing it is not refused either.
    expect(staleVerdictRefusal(state, ["ev-7"], "")).toBeUndefined();
  });

  it("is allowed once the prescribed rerun was tried and failed to validate", () => {
    const failed = { ...verdict, operationId: "op-219", sourceOperationId: "op-215", settledAt: "2026-12-28T08:50:00.000Z", evidenceRefs: ["ev-31"], job: "failed", validation: undefined } as unknown as RecheckRecord;
    expect(staleVerdictRefusal(stale({ rechecks: [verdict, failed] }), ["ev-7"], "")).toBeUndefined();
  });

  it("never traps the run: a verdict whose rerun is refused cannot be refreshed, so the stop is allowed", () => {
    expect(staleVerdictRefusal(stale({ budgets: { jobs: 0 } } as Partial<DurableRunState>), ["ev-7"], "")).toBeUndefined();
    expect(staleVerdictRefusal(stale({ pendingRecheck: { requirementId: "lint-clean" } } as Partial<DurableRunState>), ["ev-7"], "")).toBeUndefined();
  });

  it("is refused at admission as a stop or an ask, and a stop that cites nothing stale passes", () => {
    const decision = (stopSpec: Record<string, unknown>) => ({ reason: "r", action: { type: "stop", stop: stopSpec } }) as never;
    const state = stale({ evidence: [], receipts: [] } as Partial<DurableRunState>);
    const stopped = supervisorAdmissionRefusal(state, decision({ reason: "needs-operator", blocker: "RED cannot run", evidenceRefs: ["ev-7"] }), {}, "supervise");
    expect(stopped).toMatchObject({ precondition: "stale verdict", detail: expect.stringContaining("Validate first") });
    const asked = supervisorAdmissionRefusal(state, decision({ reason: "needs-operator", blocker: "b", question: { id: "red", text: "Can a job produce the RED evidence (op-3)?" } }), {}, "supervise");
    expect(asked).toMatchObject({ precondition: "stale verdict" });
    expect(supervisorAdmissionRefusal(state, decision({ reason: "needs-operator", blocker: "b", evidenceRefs: ["ev-9"] }), {}, "supervise")).toBeUndefined();
    expect(supervisorAdmissionRefusal(state, decision({ reason: "complete", blocker: "none", evidenceRefs: ["ev-7"] }), {}, "supervise")).toBeUndefined();
  });
});
