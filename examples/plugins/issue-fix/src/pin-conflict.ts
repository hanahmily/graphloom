// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * A pinned regression test the change cannot keep (docs/design-issue-fix-graph.md,
 * "When a pin conflicts with the checks"): a behavioral finding's regression
 * test is pinned to the bytes that failed on the reviewed change, and when the
 * implementer cannot keep those bytes together with the repository's checks
 * the operator decides through the declared `regression-test` approval, never
 * through prose alone. Approve takes the change's version of the file, as the
 * graph observed it before it stopped, as the test from then on (it must still
 * pass); decline keeps the pinned bytes and hands the operator's reason to the
 * implementer.
 */
import type { EvidenceRecord } from "@graphloom/sdk";
import { REGRESSION_TEST_APPROVAL } from "./constants.js";
import { asFindingId } from "./rulings.js";

export interface PinApproval {
  record: EvidenceRecord;
  decision: "approve" | "decline";
  /** For an approval: the finding whose regression test the operator takes as the change has it, `F<n>`. */
  finding?: string;
  note?: string;
  /** For a decline: the reason, which the implementer is given. */
  reason?: string;
  operator: string;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** The operator's `regression-test` decision a record holds, or undefined. */
export function pinApproval(e: EvidenceRecord): PinApproval | undefined {
  const p = object(e.payload);
  if (p?.type !== "operator-approval" || p.approvalId !== REGRESSION_TEST_APPROVAL) return undefined;
  const decision = p.decision === "approve" ? "approve" : p.decision === "decline" ? "decline" : undefined;
  if (decision === undefined) return undefined;
  const inputs = object(p.inputs) ?? {};
  return {
    record: e,
    decision,
    ...(typeof inputs.finding === "string" ? { finding: asFindingId(inputs.finding) } : {}),
    ...(typeof inputs.note === "string" && inputs.note.trim() !== "" ? { note: inputs.note.trim() } : {}),
    ...(typeof p.reason === "string" && p.reason.trim() !== "" ? { reason: p.reason.trim() } : {}),
    operator: typeof p.operator === "string" && p.operator !== "" ? p.operator : "operator",
  };
}

/** The newest `regression-test` decision after the record at `after`, with its index. */
export function pinDecisionAfter(evidence: readonly EvidenceRecord[], after: number): (PinApproval & { index: number }) | undefined {
  for (let i = evidence.length - 1; i > after; i -= 1) {
    const decided = pinApproval(evidence[i]!);
    if (decided !== undefined) return { ...decided, index: i };
  }
  return undefined;
}
