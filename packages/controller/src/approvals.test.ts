// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyApproval, approvalRefusal, type OperatorApprovalPayload } from "./approvals.js";
import { decideResume } from "./stop-class.js";
import type { DurableRunState } from "./state.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function stateWith(approvals: unknown[], over: Partial<DurableRunState> = {}): Promise<DurableRunState> {
  const worktree = await mkdtemp(path.join(os.tmpdir(), "gl-approval-"));
  dirs.push(worktree);
  return {
    runId: "r1",
    status: "stopped",
    generation: 3,
    evidence: [],
    evidenceSeq: 0,
    stateRevision: 7,
    worktreePath: worktree,
    definition: { graphId: "g", version: "1", approvals },
    ...over,
  } as unknown as DurableRunState;
}

describe("approval decisions", () => {
  it("refuses an undeclared id, an unavailable approval (a decline still records), a finished run and a run that has not stopped", async () => {
    const state = await stateWith([{ id: "review-layer", unavailable: "no review stage in 0.1" }, { id: "publish" }]);
    const ask = (over: Partial<Parameters<typeof approvalRefusal>[1]>, s = state) => approvalRefusal(s, { approvalId: "review-layer", decision: "approve", ...over });
    expect(ask({ approvalId: "nope" })).toBe('graph g declares no approval "nope"; it declares review-layer, publish');
    expect(ask({})).toBe("no review stage in 0.1");
    expect(ask({ decision: "decline" })).toBeUndefined();
    expect(ask({ approvalId: "publish" })).toBeUndefined();
    expect(ask({ decision: "decline", reason: "x".repeat(1001) })).toMatch(/1001 characters/);
    expect(ask({}, { ...state, status: "succeeded" } as DurableRunState)).toBe("run r1 has succeeded; there is nothing left to approve");
    expect(ask({ approvalId: "publish" }, { ...state, status: "running" } as DurableRunState)).toMatch(/is running; approve an approval when it has stopped/);
    expect(approvalRefusal(await stateWith([]), { approvalId: "x", decision: "approve" })).toBe("graph g declares no approvals");
  });

  it("records operator-approval evidence at the run's generation, with the declared files' digests", async () => {
    const state = await stateWith([{ id: "publish", files: ["review/draft.md"] }]);
    await mkdir(path.join(state.worktreePath, "review"));
    await writeFile(path.join(state.worktreePath, "review", "draft.md"), "the draft\n");
    const next = await applyApproval(state, { approvalId: "publish", decision: "approve", operator: "maintainer" });
    expect(next.stateRevision).toBe(8);
    const evidence = next.evidence.at(-1)!;
    expect(evidence).toMatchObject({ kind: "other", generation: 3, origin: { by: "operator" } });
    expect(evidence.payload as OperatorApprovalPayload).toMatchObject({
      type: "operator-approval",
      approvalId: "publish",
      decision: "approve",
      operator: "maintainer",
      generation: 3,
      files: [{ path: "review/draft.md", sha256: createHash("sha256").update("the draft\n").digest("hex"), bytes: 10 }],
    });
    // A decline pins nothing, and carries the reason.
    const declined = await applyApproval(state, { approvalId: "publish", decision: "decline", reason: "not today" });
    expect(declined.evidence.at(-1)!.payload).toMatchObject({ decision: "decline", reason: "not today", files: [], operator: "operator" });
  });

  it("records the operator inputs an approval declares, checked against the declaration, and refuses the rest", async () => {
    const state = await stateWith([
      { id: "review-layer", inputs: [{ name: "areas", pattern: "A[0-9]+(,A[0-9]+)*" }, { name: "note" }] },
      { id: "publish" },
    ]);
    const ask = (over: Partial<Parameters<typeof approvalRefusal>[1]>) => approvalRefusal(state, { approvalId: "review-layer", decision: "approve", ...over });
    expect(ask({ inputs: { areas: "A3,A17" } })).toBeUndefined();
    expect(ask({ inputs: { areas: "A3,A17", note: "anything at all" } })).toBeUndefined();
    expect(ask({ inputs: { areas: "3,17" } })).toMatch(/input areas is "3,17", which does not match the declared pattern/);
    expect(ask({ inputs: { areas: "A3,A17\nA1" } })).toMatch(/control character/);
    expect(ask({ inputs: { areas: "A3 " } })).toMatch(/does not match/);
    expect(ask({ inputs: { areas: "A1".repeat(1_100) } })).toMatch(/more than 2000/);
    expect(ask({ inputs: { colour: "red" } })).toBe('approval "review-layer" declares no input "colour"; it declares areas, note');
    expect(ask({ approvalId: "publish", inputs: { areas: "A1" } })).toBe('approval "publish" declares no inputs');
    expect(ask({ decision: "decline", inputs: { areas: "A1" } })).toMatch(/a decline takes no input/);
    expect(ask({ inputs: {} })).toBeUndefined();

    const next = await applyApproval(state, { approvalId: "review-layer", decision: "approve", operator: "m", inputs: { areas: "A3,A17" } });
    expect(next.evidence.at(-1)!.payload as OperatorApprovalPayload).toMatchObject({ type: "operator-approval", decision: "approve", inputs: { areas: "A3,A17" } });
    // Without an input, the payload carries none.
    const none = await applyApproval(state, { approvalId: "review-layer", decision: "approve" });
    expect(none.evidence.at(-1)!.payload).not.toHaveProperty("inputs");
  });

  it("records an approval on a stop that waits for something else, and one giving only some declared inputs: the graph judges them (core §17)", async () => {
    // The issue-fix shape: design-ruling declares finding, ruling and note; the run stopped on something unrelated.
    const state = await stateWith(
      [{ id: "design-ruling", inputs: [{ name: "finding", pattern: "[FI][0-9]+" }, { name: "ruling", pattern: "implementation-stands|review-stands" }, { name: "note" }] }],
      { stopReason: "budget exhausted", blocker: "the corrections budget is spent" },
    );
    const request = { approvalId: "design-ruling", decision: "approve" as const, operator: "m", inputs: { finding: "F1" } };
    expect(approvalRefusal(state, request)).toBeUndefined();
    const next = await applyApproval(state, request);
    expect(next.evidence.at(-1)!.payload as OperatorApprovalPayload).toMatchObject({ approvalId: "design-ruling", decision: "approve", inputs: { finding: "F1" } });
    // What is still refused: an input the approval does not declare, or one that misses its pattern.
    expect(approvalRefusal(state, { ...request, inputs: { finding: "F1", verdict: "x" } })).toMatch(/declares no input "verdict"/);
    expect(approvalRefusal(state, { ...request, inputs: { finding: "F1", ruling: "maybe" } })).toMatch(/does not match the declared pattern/);
  });

  it("refuses an approve that leaves out a required input, naming each with its pattern and description; a decline needs none", async () => {
    const state = await stateWith(
      [{ id: "pick", description: "Pick a side", inputs: [{ name: "item", pattern: "[A-Z][0-9]+", required: true, description: "The item the blocker names" }, { name: "side", pattern: "left|right", required: true }, { name: "note" }] }],
      { stopClass: { by: "supervisor", retryable: true }, blocker: "the supervisor stopped" } as Partial<DurableRunState>,
    );
    const ask = (over: Partial<Parameters<typeof approvalRefusal>[1]>) => approvalRefusal(state, { approvalId: "pick", decision: "approve", ...over });
    expect(ask({ inputs: { item: "A7" } })).toBe(
      'approval "pick" needs input side: --input side=<left|right>; nothing was recorded (graphloom hub inspect <submission> or graphloom inspect <run> lists every input of a pending approval)',
    );
    expect(ask({})).toMatch(/needs inputs item, side: --input item=<\[A-Z\]\[0-9\]\+> \(The item the blocker names\); --input side=<left\|right>/);
    // Complete: accepted on a retryable supervisor stop too (an approval answers any stop, core §17); the optional note may be left out.
    expect(ask({ inputs: { item: "A7", side: "left" } })).toBeUndefined();
    expect(ask({ inputs: { item: "A7", side: "up" } })).toMatch(/does not match the declared pattern left\|right/);
    expect(approvalRefusal(state, { approvalId: "pick", decision: "decline", reason: "not now" })).toBeUndefined();
  });

  it("lists the declared approvals a stopped run's blocker names, as declared, for the operator's view", async () => {
    const { pendingApprovals } = await import("./approvals.js");
    const approvals = [
      { id: "pick", description: "Pick a side", inputs: [{ name: "item", pattern: "[A-Z][0-9]+", required: true }, { name: "note", description: "Why" }] },
      { id: "pick-more", inputs: [] },
      { id: "publish" },
    ];
    const state = await stateWith(approvals, { blocker: "Decide.\nRule: graphloom hub resume s-1 --approve pick --input item=A7\nOr: graphloom hub resume s-1 --decline pick" });
    expect(pendingApprovals(state)).toEqual([{ id: "pick", description: "Pick a side", inputs: [{ name: "item", pattern: "[A-Z][0-9]+", required: true }, { name: "note", description: "Why" }] }]);
    expect(pendingApprovals({ ...state, blocker: "graphloom resume r1 --decline pick-more" })).toEqual([{ id: "pick-more", inputs: [] }]);
    expect(pendingApprovals({ ...state, status: "running" } as DurableRunState)).toEqual([]);
    expect(pendingApprovals({ ...state, blocker: "the budget is spent" })).toEqual([]);
  });

  it("refuses a declared file that is missing, not a regular file, a link out of the worktree, or past 256 KiB together", async () => {
    const state = await stateWith([{ id: "p", files: ["a.md"] }]);
    await expect(applyApproval(state, { approvalId: "p", decision: "approve" })).rejects.toThrow(/does not exist/);
    const outside = await mkdtemp(path.join(os.tmpdir(), "gl-outside-"));
    dirs.push(outside);
    await writeFile(path.join(outside, "secret"), "s");
    await symlink(path.join(outside, "secret"), path.join(state.worktreePath, "a.md"));
    await expect(applyApproval(state, { approvalId: "p", decision: "approve" })).rejects.toThrow(/not a regular file/);
    const big = await stateWith([{ id: "p", files: ["a", "b"] }]);
    await writeFile(path.join(big.worktreePath, "a"), "x".repeat(200 * 1024));
    await writeFile(path.join(big.worktreePath, "b"), "x".repeat(100 * 1024));
    await expect(applyApproval(big, { approvalId: "p", decision: "approve" })).rejects.toThrow(/more than 262144 bytes together/);
  });

  it("counts as something that changed since a final stop, so the stopped run runs again", async () => {
    const mark = { activeVersion: "g@1", manifestDigest: "m", entryDigest: "e", budgets: {} as never };
    const state = { status: "stopped", stopReason: "report ready", stopClass: { by: "graph", retryable: false, reason: "report ready" }, stopMark: mark } as unknown as DurableRunState;
    expect(decideResume(state, { pluginUpdated: false, mark })).toMatchObject({ run: false });
    expect(decideResume(state, { pluginUpdated: false, mark, approval: "the operator recorded a decline of review-layer" })).toMatchObject({ run: true, lifted: "the operator recorded a decline of review-layer" });
  });
});
