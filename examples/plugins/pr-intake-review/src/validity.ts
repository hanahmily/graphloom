// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The maintainer's validity decision (design-pr-intake-review.md §5.6.2, decided 2026-12-29). When N1 gives a `rare-edge-case` or
 * `over-strict-scope` finding and the answer checker supports it, the run stops before it asks another question or posts anything,
 * on the declared approval `pr-validity`:
 *
 *   graphloom resume <run> --approve pr-validity --input verdict=valid|invalid --input reason="..."
 *
 * `valid` goes on as a run without the finding would; `invalid` skips the other questions, posts one review that gives the
 * maintainer's reason and the evidence, and closes the pull request (`graphloom.github/close-pull`, on the runner config's
 * `github.closeTokenEnv`), moving the stage label to `gl:invalid`. The controller records the answer as `operator-approval`
 * evidence and reads nothing of it; this module reads it, as plugin code.
 */
import { executorFailureOf, type ApprovalDeclaration, type EvidenceRecord, type ExecutorPin, type JobSpec } from "@graphloom/sdk";
import { isObject, producer } from "./kit/evidence.js";
import type { FindingKind, ValidityDecision } from "./necessity.js";
import { VALIDITY_VERDICTS } from "./necessity.js";

/** The approval's id: what `--approve` names. */
export const VALIDITY_APPROVAL = "pr-validity";
/** The stop's reason. */
export const VALIDITY_STOP_REASON = "pr validity needs the maintainer";
/** The run's outcome label when the pull request was judged invalid and closed. */
export const INVALID_CLOSED_OUTCOME = "invalid-closed";
/** The stop reason when the runner has no close grant. */
export const CLOSING_NOT_ENABLED = "closing not enabled";

export const CLOSE_PULL: ExecutorPin = { id: "graphloom.github/close-pull", version: "1" };

/** The approval the graph declares (its stage is the one it opens: the Answers stage asks the remaining questions). */
export function validityApproval(stageId: string): ApprovalDeclaration {
  return {
    id: VALIDITY_APPROVAL,
    stageId,
    description: "Decide whether the pull request is valid after the intake review found it rare-edge-case or over-strict-scope (valid: the review goes on; invalid: it is posted with your reason and the pull request is closed)",
    inputs: [
      { name: "verdict", pattern: VALIDITY_VERDICTS.join("|"), required: true, description: "valid or invalid" },
      { name: "reason", required: true, description: "Why, in a sentence or two; an invalid verdict's reason is posted on the pull request" },
    ],
  };
}

/** What the operator answered `pr-validity`, from the newest record of it. */
export type ValidityAnswer =
  | { state: "answered"; verdict: ValidityDecision["verdict"]; reason: string; operator: string; ref: string }
  | { state: "declined"; reason: string; ref: string }
  | { state: "incomplete"; why: string; ref: string };

/** The newest `pr-validity` decision the evidence holds, or undefined when the maintainer has not answered. */
export function validityAnswer(evidence: readonly EvidenceRecord[]): ValidityAnswer | undefined {
  for (let i = evidence.length - 1; i >= 0; i -= 1) {
    const e = evidence[i]!;
    const p = isObject(e.payload) ? e.payload : undefined;
    if (p?.type !== "operator-approval" || p.approvalId !== VALIDITY_APPROVAL) continue;
    if (p.decision === "decline") return { state: "declined", reason: typeof p.reason === "string" ? p.reason : "", ref: e.ref };
    if (p.decision !== "approve") continue;
    const inputs = isObject(p.inputs) ? p.inputs : {};
    const verdict = inputs.verdict;
    const reason = typeof inputs.reason === "string" ? inputs.reason.trim() : "";
    if (verdict !== "valid" && verdict !== "invalid") return { state: "incomplete", why: "the approval gives no verdict (--input verdict=valid or --input verdict=invalid)", ref: e.ref };
    if (reason === "") return { state: "incomplete", why: "the approval gives no reason (--input reason=\"...\")", ref: e.ref };
    return { state: "answered", verdict, reason, operator: typeof p.operator === "string" && p.operator !== "" ? p.operator : "operator", ref: e.ref };
  }
  return undefined;
}

/** The decision a recorded answer makes of a checked N1: the verdict, the reason and the supported findings it answers. */
export const validityOf = (a: Extract<ValidityAnswer, { state: "answered" }>, findings: FindingKind[]): ValidityDecision => ({ verdict: a.verdict, reason: a.reason, operator: a.operator, findings });

/**
 * The stop that waits for the maintainer: the commands that answer it first (a view that bounds the blocker keeps them whole), then
 * the findings with their evidence and where the report is.
 */
export function validityBlocker(i: { pull: string; resume: string; findings: readonly string[]; answered?: ValidityAnswer; unchecked?: boolean; closingGranted: boolean; report: string }): string {
  const note = i.answered?.state === "declined" ? ` The maintainer declined to answer${i.answered.reason !== "" ? ` (${i.answered.reason})` : ""}; the run keeps waiting.` : i.answered?.state === "incomplete" ? ` The last answer was not usable: ${i.answered.why}.` : "";
  return [
    `The intake review of ${i.pull} found ${i.findings.length === 1 ? "a finding" : "findings"} ${i.unchecked === true ? "that passes the deterministic checks (no answer checker ran, so you are the check)" : "the answer checker supports"}, so no other question is asked and nothing is posted until the maintainer decides whether the pull request is valid (approval ${VALIDITY_APPROVAL}).${note}`,
    `Valid, the review goes on: ${i.resume} --approve ${VALIDITY_APPROVAL} --input verdict=valid --input reason="..."`,
    `Invalid, one review gives your reason and the evidence, then the pull request is closed${i.closingGranted ? "" : " (the runner does not grant closing: set the runner config's github.closeTokenEnv, or the run stops after the review)"}: ${i.resume} --approve ${VALIDITY_APPROVAL} --input verdict=invalid --input reason="..."`,
    ...i.findings.map((f) => `- ${f}`),
    i.report,
  ].join("\n");
}

// ---- closing ----

/** The key a close is reconciled by: the pull request, so a retry is the same write. */
export const closeKey = (graph: string, pr: { owner: string; repo: string; number: number }): string => `${graph}-${pr.owner}-${pr.repo}-${pr.number}-close`.slice(0, 100);

/** The one write that closes the pull request: no head is bound, since the judgment is about the change's purpose, not a commit. */
export function closeJob(stageId: string, pr: { owner: string; repo: string; number: number }, graph: string): JobSpec {
  return {
    stageId,
    kind: "command",
    purpose: "diagnostic",
    effect: "write",
    instruction: `Close pull request #${pr.number}, which the maintainer judged invalid`,
    executor: CLOSE_PULL,
    input: { owner: pr.owner, repo: pr.repo, number: pr.number, idempotencyKey: closeKey(graph, pr) },
    onFailure: "return",
  };
}

/** The longest a close is tried again after a failed attempt before the supervisor is asked. */
export const MAX_CLOSE_ATTEMPTS = 3;

export type CloseState =
  | { state: "write"; attempts: number }
  | { state: "closed"; outcome: "closed" | "reconciled"; ref: string }
  /** GitHub refused: the pull request is merged or cannot be closed by this credential. */
  | { state: "refused"; why: string; ref: string }
  | { state: "failed"; reason: string; refs: string[] };

/** Where the close stands, from this stage's evidence. */
export function closeState(evidence: readonly EvidenceRecord[], stageId: string): CloseState {
  const mine = evidence.filter((e) => {
    const p = producer(e);
    return p?.executorId === CLOSE_PULL.id && p.stageId === stageId;
  });
  const last = mine.at(-1);
  if (last === undefined) return { state: "write", attempts: 0 };
  const github = isObject(last.payload) && isObject(last.payload.github) ? last.payload.github : undefined;
  const outcome = typeof github?.outcome === "string" ? github.outcome : undefined;
  if (outcome === "closed" || outcome === "reconciled") return { state: "closed", outcome, ref: last.ref };
  const summary = executorFailureOf(last)?.summary;
  if (outcome === "refused") return { state: "refused", why: typeof github?.error === "string" ? github.error : "GitHub refused", ref: last.ref };
  const why = summary ?? `the close ended ${outcome ?? "without an outcome"}`;
  if (mine.length >= MAX_CLOSE_ATTEMPTS) return { state: "failed", reason: `${mine.length} attempts to close the pull request did not complete: ${why}`, refs: mine.map((e) => e.ref) };
  return { state: "write", attempts: mine.length };
}
