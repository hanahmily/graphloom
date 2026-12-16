// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * A pinned regression test the change cannot keep (docs/design-issue-fix-graph.md,
 * "When a pin conflicts with the checks"): a behavioral finding's regression
 * test is pinned to the bytes that failed on the reviewed change, and when the
 * implementer cannot keep those bytes together with the repository's checks
 * the operator decides through the declared `regression-test` approval, never
 * through prose alone. An approval names one finding or several (`I2,I9`);
 * for each, the pin moves to the change's version of the file once that
 * version is proven like the pinned one was (since 0.34.0): it fails by
 * assertion in a checkout of the change with the finding's fix reverted (the
 * implementer's `pinReverts` patch) and passes on the change. Until then the
 * approval is pending and the pinned bytes stand. A decline keeps the pinned
 * bytes, drops pending approvals and hands the operator's reason to the
 * implementer.
 */
import type { EvidenceRecord } from "@graphloom/sdk";
import { REGRESSION_TEST_APPROVAL } from "./constants.js";
import { asFindingId } from "./rulings.js";

export interface PinApproval {
  record: EvidenceRecord;
  decision: "approve" | "decline";
  /** For an approval: the findings whose regression tests the operator takes as the change has them, `F<n>`, in the order given. */
  findings: string[];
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
    findings: typeof inputs.finding === "string" ? approvedFindings(inputs.finding) : [],
    ...(typeof inputs.note === "string" && inputs.note.trim() !== "" ? { note: inputs.note.trim() } : {}),
    ...(typeof p.reason === "string" && p.reason.trim() !== "" ? { reason: p.reason.trim() } : {}),
    operator: typeof p.operator === "string" && p.operator !== "" ? p.operator : "operator",
  };
}

/** The findings an approval's `finding` input names: `I2`, or several separated by commas (`I2,I9`), each once, as `F<n>`. */
export function approvedFindings(value: string): string[] {
  return [...new Set(value.split(",").map((v) => asFindingId(v)).filter((id) => /^F\d+$/.test(id)))];
}

/** The newest `regression-test` decision after the record at `after`, with its index. */
export function pinDecisionAfter(evidence: readonly EvidenceRecord[], after: number): (PinApproval & { index: number }) | undefined {
  for (let i = evidence.length - 1; i > after; i -= 1) {
    const decided = pinApproval(evidence[i]!);
    if (decided !== undefined) return { ...decided, index: i };
  }
  return undefined;
}
