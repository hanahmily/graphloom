// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { evidenceOriginOf, type EvidenceRecord, type GraphDecision } from "@graphloom/sdk";
import { describe, expect, it } from "vitest";
import { checkSupervisorEvidence, decisionOutcome, supervisorVariants, SUPERVISOR_WORK_KEY, type EvidenceFixture } from "./supervisor-evidence.js";

const agent = (ref: string, op: string, output: unknown): EvidenceRecord => ({
  ref,
  kind: "other",
  resultSchema: "decision-record-v2",
  payload: { producer: { operationId: op, stageId: "fix", purpose: "work", readOnly: false, kind: "agent", executorId: "graphloom.coding-agent/run" }, codingAgent: { output } },
});
const command = (ref: string, op: string): EvidenceRecord => ({
  ref,
  kind: "command",
  payload: { producer: { operationId: op, stageId: "fix", purpose: "check", readOnly: true, kind: "command", executorId: "graphloom.command/run" }, command: { id: "unit", argv: ["make"], exitCode: 0 } },
});
const fixture: EvidenceFixture = {
  evidence: [agent("e1", "op1", { covered: true }), command("e2", "op2")],
  sessions: [{ operationId: "op1", stageId: "fix", attempt: 1, generation: 1, dispatchKey: "implementer", executorId: "graphloom.coding-agent/run", status: "ok" }],
};
const stop = (reason: string): GraphDecision => ({ action: { type: "stop", stop: { reason, blocker: reason, retryable: false } }, reason });
const supervise = (): GraphDecision => ({ action: { type: "supervise", supervise: { reason: "hand over" } } as never, reason: "hand over" });
const restate = (): GraphDecision => ({
  action: { type: "dispatch", job: { stageId: "fix", kind: "agent", purpose: "work", instruction: "restate", jobId: "implementer" } },
  reason: "restate",
});

/** Reads the newest agent record, whoever dispatched it: the #534 bug. */
const newest = (f: EvidenceFixture): GraphDecision => {
  const last = [...f.evidence].reverse().find((r) => (r.payload as { producer?: { kind?: string } }).producer?.kind === "agent");
  const output = (last?.payload as { codingAgent?: { output?: { covered?: boolean } } } | undefined)?.codingAgent?.output;
  return output?.covered === true ? stop("complete") : supervise();
};
/** Reads the newest agent record of the graph's own implementer job, and asks it to restate when it finds none. */
const own = (f: EvidenceFixture): GraphDecision => {
  const newestIsSupervisors = f.evidence.at(-1)?.origin?.by === "supervisor" || f.sessions?.at(-1)?.dispatchKey === SUPERVISOR_WORK_KEY;
  const uncovered = (f.evidence.at(-1)?.payload as { codingAgent?: { output?: { covered?: boolean } } } | undefined)?.codingAgent?.output?.covered === false;
  if (newestIsSupervisors && uncovered) return restate();
  const last = [...f.evidence].reverse().find((r) => r.origin?.dispatchKey === "implementer" || f.sessions?.some((s) => s.dispatchKey === "implementer" && (r.payload as { producer?: { operationId?: string } }).producer?.operationId === s.operationId));
  return last === undefined ? restate() : stop("complete");
};

describe("supervisor evidence variants", () => {
  it("builds work, check and recheck evidence, appended and replaced, stamped and session-only", () => {
    const variants = supervisorVariants(fixture);
    expect(variants.map((v) => v.name).sort()).toEqual(
      ["work", "check", "recheck"].flatMap((k) => ["appended", "replaced"].flatMap((m) => ["stamped", "session-only"].map((s) => `${k}/${m}/${s}`))).filter((n) => n !== "check/appended/x").sort(),
    );
    const work = variants.find((v) => v.name === "work/appended/stamped")!;
    const added = work.fixture.evidence.at(-1)!;
    expect(added.origin).toEqual({ by: "supervisor", dispatchKey: SUPERVISOR_WORK_KEY });
    expect(added.resultSchema).toBe("decision-record-v2");
    // The graph's own record is stamped in a stamped variant, and untouched in a session-only one.
    expect(work.fixture.evidence[0]!.origin).toEqual({ by: "graph", dispatchKey: "implementer" });
    const sessionOnly = variants.find((v) => v.name === "work/appended/session-only")!;
    expect(evidenceOriginOf(sessionOnly.fixture.evidence.at(-1)!)).toBe("unknown");
    expect(sessionOnly.fixture.sessions!.some((s) => s.dispatchKey === SUPERVISOR_WORK_KEY)).toBe(true);
    expect(sessionOnly.fixture.evidence[0]!.origin).toBeUndefined();
    const replaced = variants.find((v) => v.name === "work/replaced/stamped")!;
    expect(replaced.fixture.evidence.map((r) => r.ref)).toEqual(["e1~supervisor-work", "e2"]);
    expect(replaced.without!.evidence.map((r) => r.ref)).toEqual(["e2"]);
    // A check the supervisor composed has its own command id; a recheck is a graph check command again, under the graph job's key.
    const check = variants.find((v) => v.name === "check/appended/stamped")!;
    expect((check.fixture.evidence.at(-1)!.payload as { command: { id: string } }).command.id).toBe("supervisor-unit");
    const recheck = variants.find((v) => v.name === "recheck/appended/stamped")!;
    expect(recheck.added).toBe(1);
    expect(recheck.fixture.evidence.at(-1)!.origin).toEqual({ by: "supervisor", dispatchKey: "check:graphloom.command/run" });
    expect((recheck.fixture.evidence.at(-1)!.payload as { command: { id: string } }).command.id).toBe("unit");
    expect(variants.find((v) => v.name === "recheck/appended/session-only")!.attributable).toBe(false);
  });

  it("offers a reshaped copy of each variant", () => {
    const variants = supervisorVariants(fixture, { kinds: ["work"], reshape: (r) => ({ ...r, payload: { ...(r.payload as object), codingAgent: { output: { covered: false } } } }) });
    expect(variants.filter((v) => v.name.endsWith("+reshaped"))).toHaveLength(4);
  });
});

describe("checkSupervisorEvidence", () => {
  const options = { kinds: ["work" as const], reshape: (r: EvidenceRecord) => ({ ...r, payload: { ...(r.payload as object), codingAgent: { output: { covered: false } } } }) };
  it("reports a reader that takes a supervisor's record for the graph's own", () => {
    const report = checkSupervisorEvidence(fixture, { read: (f) => decisionOutcome(newest(f)), options });
    expect(report.violations.length).toBeGreaterThan(0);
    expect(report.violations.some((v) => v.startsWith("work/appended/stamped+reshaped: escalated (supervise)"))).toBe(true);
  });
  it("accepts a reader that tells them apart and asks its own job to restate", () => {
    const report = checkSupervisorEvidence(fixture, { read: (f) => decisionOutcome(own(f)), options });
    expect(report.violations).toEqual([]);
    expect(report.checked).toBeGreaterThan(0);
    // A supervisor's record without the coverage, after the graph's own: the reader asks the implementer to restate.
    expect(report.restated).toContain("work/appended/stamped+reshaped");
  });
  it("does not take a dispatch of another job for a restatement", () => {
    const other = (f: EvidenceFixture): GraphDecision =>
      f.evidence.some((r) => r.origin?.by === "supervisor")
        ? { action: { type: "dispatch", job: { stageId: "fix", kind: "agent", purpose: "work", instruction: "go on", jobId: "reviewer" } }, reason: "go on" }
        : restate();
    const report = checkSupervisorEvidence(fixture, { read: (f) => decisionOutcome(other(f)), options });
    expect(report.violations.some((v) => v.startsWith("work/replaced/stamped"))).toBe(true);
    expect(report.restated).toEqual([]);
  });

  it("compares a partly reshaped replacement with the fixture minus the records it replaced", () => {
    const two: EvidenceFixture = { evidence: [agent("e1", "op1", { covered: true }), agent("e3", "op3", { covered: true })] };
    const keepsSecond = (r: EvidenceRecord) => (r.ref.startsWith("e1") ? undefined : r);
    const variants = supervisorVariants(two, { kinds: ["work"], reshape: keepsSecond });
    const replaced = variants.find((v) => v.name === "work/replaced/stamped+reshaped")!;
    expect(replaced.fixture.evidence.map((r) => r.ref)).toEqual(["e1", "e3~supervisor-work"]);
    expect(replaced.without!.evidence.map((r) => r.ref)).toEqual(["e1"]);
  });
});
