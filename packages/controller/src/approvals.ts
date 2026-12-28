// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { createHash } from "node:crypto";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { MAX_APPROVAL_FILE_BYTES, MAX_APPROVAL_INPUT_CHARS, type ApprovalDeclaration, type ApprovalInputDeclaration } from "@graphloom/sdk";
import { OPERATOR_ORIGIN, newEvidenceRef } from "./admit.js";
import type { DurableRunState } from "./state.js";

/** `graphloom resume <run> --approve <id>` or `--decline <id> [--reason <text>]`. */
export interface ApprovalRequest {
  approvalId: string;
  decision: "approve" | "decline";
  reason?: string;
  /** Who decided: the operator's login name, recorded as given. */
  operator?: string;
  /** `--input <name>=<value>` values of an approve, checked against the approval's declared inputs. */
  inputs?: Record<string, string>;
}

/** The `operator-approval` evidence payload (docs/design-pr-review-graph.md section 11, decision half). */
export interface OperatorApprovalPayload {
  type: "operator-approval";
  approvalId: string;
  decision: "approve" | "decline";
  reason?: string;
  files: Array<{ path: string; sha256: string; bytes: number }>;
  /** The operator's input values by declared name (absent when none were given); the controller does not read their meaning. */
  inputs?: Record<string, string>;
  operator: string;
  at: string;
  generation: number;
}

/** Longest `--reason` kept in the evidence. */
export const MAX_APPROVAL_REASON = 1_000;

/**
 * Why this approval cannot be recorded, or undefined. Checked before the
 * resume changes anything: the run is stopped (an approval answers a stop),
 * the graph declared the id, and an approval the graph marks `unavailable`
 * is refused with the graph's own message (a decline still records).
 * An approve must give every input the approval declares `required`.
 * Deliberately not checked (docs/design-typescript-core.md §17): whether the
 * stop waits for this approval, and what the values mean. A stop names no
 * approval; the graph judges the record from its evidence, as it judges any
 * other.
 */
export function approvalRefusal(state: DurableRunState, request: ApprovalRequest): string | undefined {
  if (state.status === "succeeded" || state.status === "failed") {
    return `run ${state.runId} has ${state.status}; there is nothing left to ${request.decision}`;
  }
  const declared = state.definition.approvals ?? [];
  const entry = declared.find((a) => a.id === request.approvalId);
  if (entry === undefined) {
    return declared.length === 0
      ? `graph ${state.definition.graphId} declares no approvals`
      : `graph ${state.definition.graphId} declares no approval ${JSON.stringify(request.approvalId)}; it declares ${declared.map((a) => a.id).join(", ")}`;
  }
  if (request.decision === "approve" && entry.unavailable !== undefined) return entry.unavailable;
  const inputProblem = inputRefusal(entry, request);
  if (inputProblem !== undefined) return inputProblem;
  if (request.reason !== undefined && request.reason.length > MAX_APPROVAL_REASON) {
    return `--reason is ${request.reason.length} characters, more than ${MAX_APPROVAL_REASON}`;
  }
  if (state.status !== "stopped") return `run ${state.runId} is ${state.status}; ${request.decision} an approval when it has stopped`;
  return undefined;
}

/** Why the `--input` values do not fit what the approval declared, or undefined. */
function inputRefusal(entry: ApprovalDeclaration, request: ApprovalRequest): string | undefined {
  const given = Object.entries(request.inputs ?? {});
  if (request.decision === "decline") return given.length === 0 ? undefined : "--input goes with --approve: a decline takes no input";
  const declared = entry.inputs ?? [];
  const missing = declared.filter((d) => d.required === true && !Object.hasOwn(request.inputs ?? {}, d.name));
  if (missing.length > 0) {
    return `approval ${JSON.stringify(entry.id)} needs ${missing.length === 1 ? "input" : "inputs"} ${missing.map((d) => d.name).join(", ")}: ${missing.map(describeInput).join("; ")}; nothing was recorded (graphloom hub inspect <submission> or graphloom inspect <run> lists every input of a pending approval)`;
  }
  if (given.length === 0) return undefined;
  if (declared.length === 0) return `approval ${JSON.stringify(entry.id)} declares no inputs`;
  for (const [name, value] of given) {
    const input = declared.find((d) => d.name === name);
    if (input === undefined) return `approval ${JSON.stringify(entry.id)} declares no input ${JSON.stringify(name)}; it declares ${declared.map((d) => d.name).join(", ")}`;
    if (value.length > MAX_APPROVAL_INPUT_CHARS) return `input ${name} is ${value.length} characters, more than ${MAX_APPROVAL_INPUT_CHARS}`;
    if (/[\u0000-\u001f]/.test(value)) return `input ${name} holds a control character`;
    if (input.pattern !== undefined && !new RegExp(`^(?:${input.pattern})$`).test(value)) return `input ${name} is ${JSON.stringify(value.length > 80 ? `${value.slice(0, 79)}…` : value)}, which does not match the declared pattern ${input.pattern}`;
  }
  return undefined;
}

/** One declared input as `--input` takes it: `--input <name>=<pattern>`, with its description. */
function describeInput(input: ApprovalInputDeclaration): string {
  return `--input ${input.name}=<${input.pattern ?? "value"}>${input.description !== undefined ? ` (${input.description})` : ""}`;
}

/** Most declared approvals one stop's view lists, and most characters of one description or pattern it repeats. */
const MAX_PENDING_APPROVALS = 4;
const MAX_PENDING_TEXT = 300;

const clipText = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/**
 * The declared approvals a stopped run's blocker names (`--approve <id>` or
 * `--decline <id>`), as their declarations say them, for whoever shows the
 * stop to the operator. A stop names no approval structurally
 * (docs/design-typescript-core.md §17), so its blocker, the graph's own text,
 * picks which declared ids are meant; what each takes comes from the
 * declaration, never from that text. Empty for a run that is not stopped.
 */
export function pendingApprovals(state: Pick<DurableRunState, "status" | "blocker" | "definition">): ApprovalDeclaration[] {
  if (state.status !== "stopped" || state.blocker === undefined) return [];
  const blocker = state.blocker;
  // Declared ids are [a-z][a-z0-9-]*, so they need no escaping in a pattern.
  const named = (id: string) => new RegExp(`--(?:approve|decline)\\s+${id}(?![a-z0-9-])`).test(blocker);
  return (state.definition.approvals ?? [])
    .filter((a) => /^[a-z][a-z0-9-]{0,63}$/.test(a.id) && named(a.id))
    .slice(0, MAX_PENDING_APPROVALS)
    .map((a) => ({
      id: a.id,
      ...(a.stageId !== undefined ? { stageId: a.stageId } : {}),
      ...(a.description !== undefined ? { description: clipText(a.description, MAX_PENDING_TEXT) } : {}),
      ...(a.unavailable !== undefined ? { unavailable: clipText(a.unavailable, MAX_PENDING_TEXT) } : {}),
      ...(a.inputs !== undefined
        ? {
            inputs: a.inputs.map((i) => ({
              name: i.name,
              ...(i.description !== undefined ? { description: clipText(i.description, MAX_PENDING_TEXT) } : {}),
              ...(i.pattern !== undefined ? { pattern: clipText(i.pattern, MAX_PENDING_TEXT) } : {}),
              ...(i.required === true ? { required: true } : {}),
            })),
          }
        : {}),
    }));
}

/** Read the declared files under the worktree: regular files below it, 256 KiB together. */
async function pinFiles(worktree: string, files: readonly string[]): Promise<OperatorApprovalPayload["files"]> {
  const root = await realpath(worktree);
  const pinned: OperatorApprovalPayload["files"] = [];
  let total = 0;
  for (const rel of files) {
    const file = path.join(root, rel);
    const info = await lstat(file).catch(() => undefined);
    if (info === undefined) throw new Error(`approval file ${rel} does not exist in the worktree`);
    if (!info.isFile()) throw new Error(`approval file ${rel} is not a regular file`);
    const real = await realpath(file);
    if (!real.startsWith(root + path.sep)) throw new Error(`approval file ${rel} leaves the worktree`);
    total += info.size;
    if (total > MAX_APPROVAL_FILE_BYTES) throw new Error(`the files an approval pins are more than ${MAX_APPROVAL_FILE_BYTES} bytes together`);
    const handle = await open(file, "r");
    try {
      const bytes = await handle.readFile();
      pinned.push({ path: rel, sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length });
    } finally {
      await handle.close();
    }
  }
  return pinned;
}

/** Record the decision as `operator-approval` evidence, under the run lock the caller holds. */
export async function applyApproval(state: DurableRunState, request: ApprovalRequest): Promise<DurableRunState> {
  // `approvalRefusal` judged the request while the run was still stopped; here the resume has already started it again.
  const entry = state.definition.approvals?.find((a) => a.id === request.approvalId);
  if (entry === undefined) throw new Error(`graph ${state.definition.graphId} declares no approval ${JSON.stringify(request.approvalId)}`);
  const files = request.decision === "approve" && entry.files !== undefined ? await pinFiles(state.worktreePath, entry.files) : [];
  const payload: OperatorApprovalPayload = {
    type: "operator-approval",
    approvalId: request.approvalId,
    decision: request.decision,
    ...(request.reason !== undefined && request.reason !== "" ? { reason: request.reason } : {}),
    files,
    ...(request.decision === "approve" && request.inputs !== undefined && Object.keys(request.inputs).length > 0 ? { inputs: { ...request.inputs } } : {}),
    operator: request.operator ?? "operator",
    at: new Date().toISOString(),
    generation: state.generation,
  };
  const ref = newEvidenceRef(state);
  return {
    ...state,
    evidence: [...state.evidence, { ref, kind: "other", generation: state.generation, origin: OPERATOR_ORIGIN, payload }],
    stateRevision: state.stateRevision + 1,
  };
}
