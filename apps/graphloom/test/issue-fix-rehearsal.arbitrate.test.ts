// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

// The issue-fix rehearsal's Arbitrate scenarios (full tier; test/tiers.ts).

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { hydrateOne, loadRunState } from "@graphloom/controller";
import type { EvidenceRecord } from "@graphloom/sdk";
import { evaluateKeptRehearsal, rehearse, resumeRehearsal } from "../src/rehearsal.js";
import { GO, useRehearsal } from "./issue-fix-rehearsal.js";

const hydrated = (stateDir: string, record: EvidenceRecord | undefined): EvidenceRecord | undefined => (record === undefined ? undefined : hydrateOne(stateDir, record));

const rehearsal = useRehearsal();

/**
 * issue-fix 0.17.0's Arbitrate (docs/design-issue-fix-graph.md, "Rehearsal
 * and qualification"): the graph hands a design conflict to the scripted
 * supervisor, which enters the supervisor-only node, and leaves it along the
 * out-edge the ruling fits, through the real controller, plugin host and
 * harness stand-ins, the proof test run by `go test` in a checkout with the
 * test added.
 */
describe.skipIf(GO === undefined)("graphloom rehearse (L1) of issue-fix's Arbitrate scenarios", () => {
  for (const scenario of ["arbitrate-review", "arbitrate-fixer", "arbitrate-fixer-stands"]) {
    it(`reaches ready for ${scenario}, ending on the live path fix → review with Arbitrate's receipt`, async () => {
      const env = await rehearsal.ready();
      const report = await rehearse(env.taskPath, { commands: "run", scenario });
      expect(report.verdict, JSON.stringify({ blocker: report.blocker, convergence: report.convergence })).toBe("ready");
      expect(report.convergence.actual.path).toEqual(["triage", "fix", "review", "integrate"]);
      expect(report.convergence.actual.receipts.sort()).toEqual(["arbitrate", "fix", "integrate", "review", "triage"]);
      // B7: the recovery entries were the scenario's own, the hand-over and the settle, and nothing else.
      expect(report.boundaries.B7.status, JSON.stringify(report.boundaries.B7)).toBe("passed");
    }, 300_000);
  }

  it("refuses arbitrate-review's stop for a user ruling in-turn while Arbitrate can be entered, then admits the enter (0.21.0)", async () => {
    const env = await rehearsal.ready();
    let stateDir: string | undefined;
    const report = await rehearse(env.taskPath, { commands: "run", scenario: "arbitrate-review", keep: true, onRunCreated: ({ stateDir: dir }: { stateDir: string }) => void (stateDir = dir) } as Parameters<typeof rehearse>[1]);
    expect(report.verdict, JSON.stringify({ blocker: report.blocker, convergence: report.convergence })).toBe("ready");
    type Episode = { input: { trigger: { code: string; message: string; offers?: Array<{ stageId: string; requiredBeforeStop?: boolean }> } }; proposal?: { action: { type: string } }; admission: { outcome: string; rejections: string[] } };
    const episodes = (JSON.parse(await readFile(path.join(stateDir!, "state.json"), "utf8")) as { supervisorEpisodes?: Episode[] }).supervisorEpisodes ?? [];
    // The hand-over leads with its instruction and offers Arbitrate as required before a stop.
    expect(episodes[0]!.input.trigger.message).toMatch(/^Design conflict without a ruling \(I1\): enter arbitrate from Review/);
    expect(episodes[0]!.input.trigger.offers).toEqual([expect.objectContaining({ stageId: "arbitrate", requiredBeforeStop: true })]);
    expect(episodes.slice(0, 2).map((r) => [r.proposal?.action.type, r.admission.outcome])).toEqual([
      ["stop", "inadmissible"],
      ["enter", "admitted"],
    ]);
    expect(episodes[0]!.admission.rejections.join("\n")).toContain("requires entering arbitrate before the run stops");
  }, 300_000);

  it("stops arbitrate-operator for the operator's design ruling, and the operator's approval lets the run finish", async () => {
    const env = await rehearsal.ready();
    let stateDir: string | undefined;
    const report = await rehearse(env.taskPath, { commands: "run", scenario: "arbitrate-operator", keep: true, onRunCreated: ({ stateDir: dir }: { stateDir: string }) => void (stateDir = dir) } as Parameters<typeof rehearse>[1]);
    // The run waits inside Arbitrate as the scenario expects: a final stop for the declared design-ruling approval.
    // B5 lists the review passes and the arbiter's result as pending on the operator, not stuck, so the verdict is ready.
    expect(report.convergence.met, JSON.stringify(report.convergence)).toBe(true);
    expect(report.convergence.actual).toMatchObject({ status: "stopped", stopReason: "design ruling needs the operator", path: ["triage", "fix", "review"] });
    expect(report.boundaries.B5).toEqual({
      status: "passed",
      notes: [
        "stage review: a contract-valid result awaits the operator's approval design-ruling (the run waits in arbitrate)",
        "stage arbitrate: a contract-valid result awaits the operator's approval design-ruling (the run waits in arbitrate)",
      ],
    });
    expect(report.verdict, JSON.stringify({ blocker: report.blocker, convergence: report.convergence })).toBe("ready");
    expect(stateDir).toBeDefined();
    const episodesOf = async () =>
      ((JSON.parse(await readFile(path.join(stateDir!, "state.json"), "utf8")) as { supervisorEpisodes?: Array<{ proposal?: { action: { type: string } }; admission: { outcome: string } }> }).supervisorEpisodes ?? []);
    const before = await episodesOf();
    const resumed = await resumeRehearsal(stateDir!, { approval: { approvalId: "design-ruling", decision: "approve", inputs: { finding: "F1", ruling: "implementation-stands", note: "The thread asks only that a running backup be reported as running." }, operator: "maintainer" } });
    expect(resumed.status, JSON.stringify(resumed)).toBe("succeeded");
    expect(resumed.receipts.some((r) => r.stageId === "arbitrate" && r.requirementId === "design-ruling")).toBe(true);
    // A clean resume: the scripted supervisor continued at its leave, never replaying its enter, and nothing was rejected.
    expect(before.map((r) => r.proposal?.action.type)).toEqual(["enter", "return"]);
    const after = await episodesOf();
    expect(after.slice(before.length).map((r) => r.proposal?.action.type)).toEqual(["reenter", "return"]);
    expect(after.map((r) => r.admission.outcome)).not.toContain("inadmissible");
    // The operator's ruling reaches the pull request body the delivery wrote.
    const delivered = resumed.evidence.find((e) => (e.payload as { command?: { id?: string } } | undefined)?.command?.id === "deliver");
    // The body may be long enough that the controller keeps it as an externalized part: read it whole.
    const body = (hydrated(stateDir!, delivered)?.payload as { command: { report?: { text: string } } } | undefined)?.command.report?.text ?? "";
    expect(body).toContain("## Design rulings");
    expect(body).toContain("**R1** on I1: `implementation-stands`, decided by the operator (maintainer)");
    // The verdict judges the answer's own expectation, and the run met it.
    const { report: verdict } = await evaluateKeptRehearsal(stateDir!, path.dirname(path.dirname(stateDir!)));
    expect(verdict.verdict, JSON.stringify({ blocker: verdict.blocker, convergence: verdict.convergence })).toBe("ready");
  }, 300_000);

  it("finishes arbitrate-operator from a supervisor's retryable stop that holds an approval with no ruling, once the operator approves completely", async () => {
    const env = await rehearsal.ready();
    let stateDir: string | undefined;
    const report = await rehearse(env.taskPath, { commands: "run", scenario: "arbitrate-operator", keep: true, onRunCreated: ({ stateDir: dir }: { stateDir: string }) => void (stateDir = dir) } as Parameters<typeof rehearse>[1]);
    expect(report.verdict).toBe("ready");
    // The state a run reached before approvals declared their inputs required: an approve of the point with no ruling,
    // then a supervisor stop that named no reason or blocker, retryable.
    const file = path.join(stateDir!, "state.json");
    const state = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown> & { evidence: Array<Record<string, unknown>>; evidenceSeq: number; generation: number; stateRevision: number };
    state.evidenceSeq += 1;
    state.evidence.push({ ref: `ev-g${state.generation}-${state.evidenceSeq}-0000beef`, kind: "other", generation: state.generation, payload: { type: "operator-approval", approvalId: "design-ruling", decision: "approve", files: [], inputs: { finding: "F1" }, operator: "maintainer", at: new Date().toISOString(), generation: state.generation } });
    delete state.stopReason;
    delete state.blocker;
    state.stopClass = { by: "supervisor", retryable: true };
    state.stateRevision += 1;
    await writeFile(file, JSON.stringify(state));
    const resumed = await resumeRehearsal(stateDir!, { approval: { approvalId: "design-ruling", decision: "approve", inputs: { finding: "F1", ruling: "implementation-stands", note: "The thread asks only that a running backup be reported as running." }, operator: "maintainer" } });
    expect(resumed.status, JSON.stringify({ stopReason: resumed.stopReason, blocker: resumed.blocker })).toBe("succeeded");
    const delivered = resumed.evidence.find((e) => (e.payload as { command?: { id?: string } } | undefined)?.command?.id === "deliver");
    expect((hydrated(stateDir!, delivered)?.payload as { command: { report?: { text: string } } } | undefined)?.command.report?.text ?? "").toContain("**R1** on I1: `implementation-stands`, decided by the operator (maintainer)");
  }, 300_000);

  // Each answer the blocker names (docs/design-issue-fix-graph.md, "Leaving Arbitrate"): the scenario scripts the leave
  // that fits it, so every one runs to a ready verdict (the campaign found review-stands exhausted the script).
  const answers = [
    { name: "review-stands", to: "fix", approval: { approvalId: "design-ruling", decision: "approve" as const, inputs: { finding: "F1", ruling: "review-stands", note: "A caller must tell a running action past the limit apart." }, operator: "maintainer" }, body: "**R1** on I1: `review-stands`, decided by the operator (maintainer)" },
    { name: "a decline", to: "review", approval: { approvalId: "design-ruling", decision: "decline" as const, reason: "Leave it to the maintainers.", operator: "maintainer" }, body: "Open design questions" },
  ];
  for (const answer of answers) {
    it(`continues arbitrate-operator after ${answer.name}: the supervisor leaves to ${answer.to} and the run finishes ready`, async () => {
      const env = await rehearsal.ready();
      let stateDir: string | undefined;
      const report = await rehearse(env.taskPath, { commands: "run", scenario: "arbitrate-operator", keep: true, onRunCreated: ({ stateDir: dir }: { stateDir: string }) => void (stateDir = dir) } as Parameters<typeof rehearse>[1]);
      expect(report.verdict).toBe("ready");
      const resumed = await resumeRehearsal(stateDir!, { approval: answer.approval });
      expect(resumed.status, JSON.stringify({ stopReason: resumed.stopReason, blocker: resumed.blocker })).toBe("succeeded");
      const episodes = (JSON.parse(await readFile(path.join(stateDir!, "state.json"), "utf8")) as { supervisorEpisodes: Array<{ proposal?: { action: { type: string; reenter?: { stageId: string } } }; admission: { outcome: string } }> }).supervisorEpisodes;
      expect(episodes.map((r) => r.proposal?.action.type)).toEqual(["enter", "return", "reenter", "return"]);
      expect(episodes[2]!.proposal!.action.reenter!.stageId).toBe(answer.to);
      expect(episodes.map((r) => r.admission.outcome)).not.toContain("inadmissible");
      // The saved state, not the report's: the delivery check and the reader recorded after the deliver command, so its report text is spilled to an artifact the saved state hydrates.
      const delivered = (await loadRunState(stateDir!)).evidence.find((e) => (e.payload as { command?: { id?: string } } | undefined)?.command?.id === "deliver");
      const whole = delivered === undefined ? undefined : hydrateOne(stateDir!, delivered);
      expect((whole?.payload as { command: { report?: { text: string } } } | undefined)?.command.report?.text ?? "").toContain(answer.body);
      const { report: verdict } = await evaluateKeptRehearsal(stateDir!, path.dirname(path.dirname(stateDir!)));
      expect(verdict.verdict, JSON.stringify({ blocker: verdict.blocker, convergence: verdict.convergence })).toBe("ready");
    }, 300_000);
  }

  it("refuses an answer arbitrate-operator does not rehearse, and leaves the scenario as it was when the run refuses a rehearsed one", async () => {
    const env = await rehearsal.ready();
    let stateDir: string | undefined;
    const report = await rehearse(env.taskPath, { commands: "run", scenario: "arbitrate-operator", keep: true, onRunCreated: ({ stateDir: dir }: { stateDir: string }) => void (stateDir = dir) } as Parameters<typeof rehearse>[1]);
    expect(report.verdict).toBe("ready");
    const scenarioPath = path.join(path.dirname(path.dirname(stateDir!)), "scenario.json");
    const before = await readFile(scenarioPath, "utf8");
    await expect(resumeRehearsal(stateDir!, { approval: { approvalId: "design-ruling", decision: "approve", inputs: { finding: "F1", ruling: "neither" }, operator: "maintainer" } }))
      .rejects.toThrow(/rehearses no such answer to design-ruling; it rehearses: --approve design-ruling --input ruling=review-stands; --approve design-ruling --input ruling=implementation-stands; --decline design-ruling/);
    // A rehearsed answer the run refuses (an input the approval does not declare) continues nothing.
    let answered = false;
    await expect(resumeRehearsal(stateDir!, { onAnswer: () => { answered = true; }, approval: { approvalId: "design-ruling", decision: "approve", inputs: { finding: "F1", ruling: "review-stands", undeclared: "x" }, operator: "maintainer" } })).rejects.toThrow();
    expect(answered).toBe(false);
    expect(await readFile(scenarioPath, "utf8")).toBe(before);
  }, 300_000);
});
