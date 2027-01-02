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
 *
 * Since 0.50.0 the same decision is asked before the implementer runs when a
 * confirmed finding can only be fixed by changing another finding's pinned
 * test (`pinDemands`): the graph records what it asks (`pin-conflict`), so the
 * ledger knows which findings an answer is about, and a decline leaves them
 * open instead of sending the implementer round a change it may not make.
 */
import type { EvidenceRecord, EnvironmentCommand } from "@graphloom/sdk";
import { REGRESSION_TEST_APPROVAL } from "./constants.js";
import type { Finding } from "./findings.js";
import { issueCommand } from "./issues.js";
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

/** A confirmed finding whose fix must change the file another finding's regression test is pinned to. */
export interface PinDemand {
  /** The finding that demands the change, `F<n>`. */
  finding: string;
  /** The finding whose pinned test it is. */
  pin: string;
}

/** The findings whose regression test the change must carry, byte for byte. */
export const pinnedFindings = (findings: readonly Finding[]): Finding[] => findings.filter((f) => f.reproduction !== undefined && (f.state === "confirmed" || f.state === "fixed"));

/**
 * The pinned tests confirmed findings demand a change to, from structured data
 * only. The verifier's `pinnedTest` decides when it gave one, and counts only
 * when the finding's own comment or a line the verifier quoted is in that file;
 * "" means the fix can leave every pinned test alone. A verdict made before the
 * field existed says nothing, so the finding must lie wholly in the pinned
 * file: its comment, and every line its witness quotes. `changed` names pinned
 * files the implementer has already changed for it: there the comment's path
 * is enough for such a verdict.
 */
export function pinDemands(findings: readonly Finding[], changed: readonly string[] = []): PinDemand[] {
  const pinned = pinnedFindings(findings);
  return findings
    .filter((f) => f.state === "confirmed" && f.pinApproved !== true)
    .flatMap((f) => {
      const quotes = f.verdict?.quotes ?? [];
      const demands = (path: string): boolean => {
        if (f.pinnedTest !== undefined) return f.pinnedTest === path;
        return f.comment.path === path && (changed.includes(path) || quotes.every((q) => q.path === path));
      };
      return pinned.filter((p) => p.id !== f.id && demands(p.reproduction!.test.path)).map((p) => ({ finding: f.id, pin: p.id }));
    });
}

/** The command that records which demands a `regression-test` decision is asked about: `F10:F1`, one argument each. */
export const PIN_CONFLICT_COMMAND = "pin-conflict";

export function pinConflictCommand(demands: readonly PinDemand[]): EnvironmentCommand {
  return { id: PIN_CONFLICT_COMMAND, argv: ["sh", "-c", `printf '%s\\n' "$@"`, PIN_CONFLICT_COMMAND, ...demands.map((d) => `${d.finding}:${d.pin}`)] };
}

/** The demands a `pin-conflict` record names, or undefined. */
export function pinConflictOf(e: EvidenceRecord): PinDemand[] | undefined {
  const run = issueCommand(e, PIN_CONFLICT_COMMAND);
  if (run === undefined || !run.ok || run.argv[3] !== PIN_CONFLICT_COMMAND) return undefined;
  const demands = run.argv.slice(4).flatMap((a) => {
    const m = /^(F\d+):(F\d+)$/.exec(a);
    return m === null ? [] : [{ finding: m[1]!, pin: m[2]! }];
  });
  return demands.length > 0 ? demands : undefined;
}

export const sameDemands = (a: readonly PinDemand[], b: readonly PinDemand[]): boolean => a.length === b.length && a.every((d) => b.some((o) => o.finding === d.finding && o.pin === d.pin));
