// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { EvidenceRecord, Receipt, RunView, ValidationInput } from "@graphloom/sdk";
import { GREETING_BYTES, GREETING_PATH, advanceHello, createGraph, validatorById } from "../src/index.js";

// The supervisor-evidence harness is the repository's testkit; a bundle copied alone (a repair qualification's tree) has none beside it.
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const harness = existsSync(path.join(root, "..", "review-kit")) ? await import("@graphloom/testkit/supervisor-evidence") : undefined;

const request = 'Create GREETING.txt containing exactly "Hello, GraphLoom!" followed by one newline.';
const producer = (operationId: string, stageId: string, purpose: string, readOnly: boolean) => ({ operationId, stageId, purpose, readOnly, kind: "agent", executorId: "graphloom.coding-agent/run" });
// What the controller records for hello's jobs: the writer's result, the observations, the reviewer's verdict (read-only review job).
const written: EvidenceRecord = { ref: "w-1", kind: "other", payload: { codingAgent: { status: "completed", output: {} }, producer: producer("op-w", "write", "work", false) } };
const file: EvidenceRecord = { ref: "file-1", kind: "file", payload: { path: GREETING_PATH, bytes: GREETING_BYTES } };
const workspace: EvidenceRecord = { ref: "ws-1", kind: "workspace", payload: { changedPaths: [GREETING_PATH] } };
const verdict = (v: string): EvidenceRecord => ({ ref: "rev-1", kind: "review", payload: { verdict: v, summary: "s", producer: producer("op-r", "review", "review", true) } });
const writeReceipt: Receipt = { id: "r-write", stageId: "write", requirementId: "greeting-bytes", validatorBinding: { requirementId: "greeting-bytes", validatorId: "exact-greeting", version: "1" }, candidateFingerprint: "fp1", evidenceRefs: ["file-1", "ws-1"], valid: true };

function view(over: Partial<RunView>): RunView {
  const graph = createGraph().describe();
  return {
    runId: "run-hello", task: { request }, current: { stageId: "write", attempt: 1 }, receipts: [], evidence: [], outstanding: [],
    budgets: { agentInvocations: 64, jobs: 128, decisions: 512, corrections: 8 }, validatorBindings: graph.defaultValidators,
    generation: 1, stateRevision: 1, activeVersion: `hello@${graph.version}`, ...over,
  };
}

// What a supervisor's recovery produces (#539), after hello's own evidence and in its place: hello ignores it, or asks its
// own job again; never takes it for its own, never ends or hands over because of it.
describe.skipIf(harness === undefined)("supervisor evidence (#539)", () => {
  const exempt = (variant: { kind: string; mode: string }): string | undefined =>
    variant.kind === "recheck" && variant.mode === "replaced" ? "a supervisor's recheck of a graph check is the controller's own rerun of it" : undefined;

  it("the decide step and the validators are not moved by it", () => {
    const g = createGraph();
    // Each state hello decides on: the writer's job done, observed, Write accepted and the reviewer's verdict in (approved, and changes requested).
    const views: RunView[] = [
      view({ evidence: [written] }),
      view({ evidence: [written, file, workspace] }),
      view({ current: { stageId: "review", attempt: 1 }, receipts: [writeReceipt], evidence: [written, file, workspace] }),
      view({ current: { stageId: "review", attempt: 1 }, receipts: [writeReceipt], evidence: [written, file, workspace, verdict("approved")] }),
      view({ current: { stageId: "review", attempt: 1 }, receipts: [writeReceipt], evidence: [written, file, workspace, verdict("request_changes")] }),
    ];
    const validations = [
      { validatorId: "exact-greeting", input: { requirementId: "greeting-bytes", statement: "s", evidence: [written, file, workspace] } satisfies ValidationInput },
      { validatorId: "independent-reviewer", input: { requirementId: "independent-review", statement: "s", evidence: [written, file, workspace, verdict("approved")] } satisfies ValidationInput },
      { validatorId: "independent-reviewer", input: { requirementId: "independent-review", statement: "s", evidence: [written, file, workspace, verdict("request_changes")] } satisfies ValidationInput },
    ];
    const report = harness!.checkCapturedReads({ views, validations }, { advance: (v) => g.advance(v), validatorById }, { exempt, decideReadsSessions: false });
    expect(advanceHello).toBeTypeOf("function");
    expect(report.checked).toBeGreaterThan(10);
    expect([...new Set(report.violations.map((v) => v.replace(/^(view|validation) \d+ /, "$1 ").slice(0, 260)))]).toEqual([]);
  });
});
