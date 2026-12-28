// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { GraphRehearsal, RehearsalAnswer, RehearsalExpectation, RehearsalReply, RehearsalScenario } from "./rehearsal.js";
import { topologyProblem } from "./topology.js";
import { GRAPH_BUDGET_KEYS, MAX_GRAPH_TOOLCHAINS, MAX_TEARDOWN_COMMANDS, MAX_TEARDOWN_TIMEOUT_MS, PROTOCOL_VERSION, MAX_DELIVERY_FIELD_CHARS, STOP_OUTCOME, STOP_NEEDS, isRunDelivery, SUPERVISOR_HARNESSES, TOOLCHAIN_NAME, isToolchainDeclaration, type GraphAction, type GraphDecision, type GraphDefinition, type RunView, type ValidationInput, type ValidationResult, type WireRequest, type WireResponse } from "./types.js";

/**
 * A run's RunView grows with its evidence (command stdout/stderr tails, file
 * snapshots, issue bodies); a long-lived graph legitimately passes several MB
 * of advance() input well before any run is actually pathological. This stays
 * a sanity bound against a runaway/looping plugin, not a tight protocol limit.
 */
const DEFAULT_MAX_WIRE_BYTES = 64_000_000;

/**
 * The bound on one wire message: 64 MB by default (a large review's RunView passed 16 MB of evidence), or
 * GRAPHLOOM_MAX_WIRE_BYTES when it is set to a positive integer.
 */
export function maxWireBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.GRAPHLOOM_MAX_WIRE_BYTES;
  const n = raw === undefined || raw.trim() === "" ? Number.NaN : Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : DEFAULT_MAX_WIRE_BYTES;
}
const VALIDATION_STATUSES = new Set(["passed", "failed", "inconclusive"]);

export class WireValidationError extends Error {
  readonly code: "malformed" | "stale" | "oversized" | "unknown";

  constructor(code: WireValidationError["code"], message: string) {
    super(message);
    this.name = "WireValidationError";
    this.code = code;
  }
}

export function parseJsonBounded(raw: string, maxBytes = maxWireBytes()): unknown {
  if (Buffer.byteLength(raw, "utf8") > maxBytes) {
    throw new WireValidationError("oversized", `payload exceeds ${maxBytes} bytes`);
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new WireValidationError("malformed", "payload is not valid JSON");
  }
}

export function assertWireRequest(value: unknown): WireRequest {
  const obj = asObject(value, "request");
  assertProtocol(obj);
  requireString(obj, "runId");
  requireString(obj, "operationId");
  requireNumber(obj, "generation");
  requireNumber(obj, "expectedStateRevision");
  requireString(obj, "activeVersion");
  const kind = requireString(obj, "kind");
  switch (kind) {
    case "describe":
      return obj as unknown as WireRequest;
    case "advance":
      assertRunView(obj["view"]);
      return obj as unknown as WireRequest;
    case "evaluate":
      requireString(obj, "validatorId");
      assertValidationInput(obj["input"]);
      return obj as unknown as WireRequest;
    case "rehearsal":
      requireString(obj, "entry");
      return obj as unknown as WireRequest;
    case "prepare_task": {
      const input = asObject(obj["input"], "input");
      requireArray(input, "args");
      return obj as unknown as WireRequest;
    }
    case "loop_candidates": {
      const input = asObject(obj["input"], "input");
      requireArray(input, "results");
      return obj as unknown as WireRequest;
    }
    default:
      throw new WireValidationError("unknown", `unknown request kind: ${kind}`);
  }
}

export function assertWireResponse(value: unknown): WireResponse {
  const obj = asObject(value, "response");
  assertProtocol(obj);
  requireString(obj, "runId");
  requireString(obj, "operationId");
  requireNumber(obj, "generation");
  requireNumber(obj, "expectedStateRevision");
  requireString(obj, "activeVersion");
  const kind = requireString(obj, "kind");
  switch (kind) {
    case "describe_ok":
      assertGraphDefinition(obj["definition"]);
      return obj as unknown as WireResponse;
    case "advance_ok":
      assertGraphDecision(obj["decision"]);
      return obj as unknown as WireResponse;
    case "evaluate_ok":
      assertValidationResult(obj["result"]);
      return obj as unknown as WireResponse;
    case "rehearsal_ok":
      if (obj["rehearsal"] !== undefined) assertGraphRehearsal(obj["rehearsal"]);
      return obj as unknown as WireResponse;
    case "prepare_task_ok":
      // The reply's own shape is `validateTaskPlan`'s to judge, in the CLI; the wire only bounds it.
      if (obj["reply"] !== undefined) asObject(obj["reply"], "reply");
      return obj as unknown as WireResponse;
    case "loop_candidates_ok":
      // The reply's own shape is `validateLoopReply`'s to judge, in the evaluator; the wire only bounds it.
      // It is not necessarily an object (a malformed hook may return anything), so it is passed on as data.
      return obj as unknown as WireResponse;
    case "error":
      requireString(obj, "code");
      requireString(obj, "message");
      return obj as unknown as WireResponse;
    default:
      throw new WireValidationError("unknown", `unknown response kind: ${kind}`);
  }
}

export function assertValidationInput(value: unknown): ValidationInput {
  const obj = asObject(value, "input");
  requireString(obj, "requirementId");
  requireString(obj, "statement");
  const records = [...requireArray(obj, "evidence")];
  if (obj["history"] !== undefined) records.push(...requireArray(obj, "history"));
  for (const item of records) {
    const e = asObject(item, "evidence");
    requireString(e, "ref");
    requireString(e, "kind");
    requireNumber(e, "generation");
    assertEvidenceOrigin(e["origin"]);
  }
  if (obj["candidateFingerprint"] !== undefined && typeof obj["candidateFingerprint"] !== "string") {
    throw new WireValidationError("malformed", "candidateFingerprint must be a string");
  }
  if (obj["candidateDigest"] !== undefined && typeof obj["candidateDigest"] !== "string") {
    throw new WireValidationError("malformed", "candidateDigest must be a string");
  }
  if (obj["request"] !== undefined && typeof obj["request"] !== "string") {
    throw new WireValidationError("malformed", "request must be a string");
  }
  if (obj["receipts"] !== undefined) {
    requireArray(obj, "receipts").forEach((raw, i) => assertReceipt(raw, `receipts[${i}]`));
  }
  if (obj["validatorBindings"] !== undefined) {
    requireArray(obj, "validatorBindings").forEach((raw, i) => assertValidatorBinding(raw, `validatorBindings[${i}]`));
  }
  return obj as unknown as ValidationInput;
}

/** A receipt as a validator reads it: its node, requirement, binding, evidence and validity. */
function assertReceipt(value: unknown, label: string): void {
  const r = asObject(value, label);
  for (const key of ["id", "stageId", "requirementId", "candidateFingerprint"]) {
    if (typeof r[key] !== "string") throw new WireValidationError("malformed", `${label}.${key} must be a string`);
  }
  assertValidatorBinding(r["validatorBinding"], `${label}.validatorBinding`);
  if (!Array.isArray(r["evidenceRefs"]) || r["evidenceRefs"].some((ref) => typeof ref !== "string")) {
    throw new WireValidationError("malformed", `${label}.evidenceRefs must be an array of strings`);
  }
  if (typeof r["valid"] !== "boolean") throw new WireValidationError("malformed", `${label}.valid must be boolean`);
}

function assertValidatorBinding(value: unknown, label: string): void {
  const b = asObject(value, label);
  for (const key of ["requirementId", "validatorId", "version"]) {
    if (typeof b[key] !== "string" || b[key] === "") throw new WireValidationError("malformed", `${label}.${key} must be a non-empty string`);
  }
}

export function assertValidationResult(value: unknown): ValidationResult {
  const obj = asObject(value, "result");
  const status = requireString(obj, "status");
  if (!VALIDATION_STATUSES.has(status)) {
    throw new WireValidationError("malformed", `invalid validation status: ${status}`);
  }
  requireString(obj, "reason");
  if (obj["evidenceRefs"] !== undefined) {
    const refs = requireArray(obj, "evidenceRefs");
    for (const ref of refs) {
      if (typeof ref !== "string" || ref.length === 0) {
        throw new WireValidationError("malformed", "evidenceRefs must be non-empty strings");
      }
    }
  }
  return obj as unknown as ValidationResult;
}

const REHEARSAL_STATUSES = new Set(["succeeded", "stopped"]);
const REHEARSAL_FAILURE_KINDS = new Set(["no-result", "exit", "hang"]);

/**
 * A bundle's rehearsal entry is imported inside the already-isolated plugin
 * child (worker.ts), never the CLI process directly — the same sandbox
 * `createGraph` gets, since it is the same untrusted bundle code. This
 * validates the `GraphRehearsal` the wire protocol carries back, loosely
 * matching `assertGraphDefinition`'s rigor: enough to stop a malformed
 * export from corrupting the parent's own assumptions, not a re-check of
 * every reply's `output` shape (validateResultShape already does that
 * against the plugin's own declared contracts, downstream).
 */
export function assertGraphRehearsal(value: unknown): GraphRehearsal {
  const obj = asObject(value, "rehearsal");
  const scenarios = asObject(obj["scenarios"], "rehearsal.scenarios");
  for (const [name, raw] of Object.entries(scenarios)) {
    assertRehearsalScenario(raw, `rehearsal.scenarios[${JSON.stringify(name)}]`);
  }
  return obj as unknown as GraphRehearsal;
}

function assertRehearsalScenario(value: unknown, label: string): RehearsalScenario {
  const obj = asObject(value, label);
  const results = asObject(obj["results"], `${label}.results`);
  for (const name of Object.keys(results)) {
    requireArray(results, name).forEach((reply, i) => assertRehearsalReply(reply, `${label}.results[${JSON.stringify(name)}][${i}]`));
  }
  if (obj["commands"] !== undefined) asObject(obj["commands"], `${label}.commands`);
  if (obj["reads"] !== undefined) asObject(obj["reads"], `${label}.reads`);
  if (obj["supervisor"] !== undefined) {
    for (const decision of requireArray(obj, "supervisor")) assertGraphDecision(decision);
  }
  if (obj["budgets"] !== undefined) asObject(obj["budgets"], `${label}.budgets`);
  assertRehearsalExpectation(obj["expect"], `${label}.expect`);
  if (obj["answers"] !== undefined) {
    for (const [i, raw] of requireArray(obj, "answers").entries()) assertRehearsalAnswer(raw, `${label}.answers[${i}]`);
  }
  return obj as unknown as RehearsalScenario;
}

function assertRehearsalAnswer(value: unknown, label: string): RehearsalAnswer {
  const obj = asObject(value, label);
  requireString(obj, "approval");
  const decision = requireString(obj, "decision");
  if (decision !== "approve" && decision !== "decline") throw new WireValidationError("malformed", `${label}.decision must be approve or decline`);
  if (obj["inputs"] !== undefined && !Object.values(asObject(obj["inputs"], `${label}.inputs`)).every((v) => typeof v === "string")) {
    throw new WireValidationError("malformed", `${label}.inputs must map input names to strings`);
  }
  if (obj["supervisor"] !== undefined) {
    for (const decision of requireArray(obj, "supervisor")) assertGraphDecision(decision);
  }
  if (obj["results"] !== undefined) {
    const results = asObject(obj["results"], `${label}.results`);
    for (const name of Object.keys(results)) {
      requireArray(results, name).forEach((reply, i) => assertRehearsalReply(reply, `${label}.results[${JSON.stringify(name)}][${i}]`));
    }
  }
  assertRehearsalExpectation(obj["expect"], `${label}.expect`);
  return obj as unknown as RehearsalAnswer;
}

function assertRehearsalReply(value: unknown, label: string): RehearsalReply {
  const obj = asObject(value, label);
  if (obj["effects"] !== undefined) {
    for (const [i, effect] of requireArray(obj, "effects").entries()) {
      const e = asObject(effect, `${label}.effects[${i}]`);
      requireString(e, "path");
      requireString(e, "bytes");
    }
  }
  if (obj["harnessSupplied"] !== undefined) {
    for (const name of requireArray(obj, "harnessSupplied")) {
      if (typeof name !== "string") throw new WireValidationError("malformed", `${label}.harnessSupplied must be strings`);
    }
  }
  if (obj["fail"] !== undefined) {
    const fail = asObject(obj["fail"], `${label}.fail`);
    const kind = requireString(fail, "kind");
    if (!REHEARSAL_FAILURE_KINDS.has(kind)) throw new WireValidationError("malformed", `${label}.fail.kind must be one of ${[...REHEARSAL_FAILURE_KINDS].join(", ")}`);
  }
  return obj as unknown as RehearsalReply;
}

function assertRehearsalExpectation(value: unknown, label: string): RehearsalExpectation {
  const obj = asObject(value, label);
  const status = requireString(obj, "status");
  if (!REHEARSAL_STATUSES.has(status)) throw new WireValidationError("malformed", `${label}.status must be one of ${[...REHEARSAL_STATUSES].join(", ")}`);
  if (obj["receipts"] !== undefined) requireArray(obj, "receipts");
  if (obj["recovery"] !== undefined) requireArray(obj, "recovery");
  if (obj["path"] !== undefined && !requireArray(obj, "path").every((id) => typeof id === "string" && id !== "")) {
    throw new WireValidationError("malformed", `${label}.path must list node ids`);
  }
  return obj as unknown as RehearsalExpectation;
}

export function assertGraphDefinition(value: unknown): GraphDefinition {
  const obj = asObject(value, "definition");
  requireString(obj, "graphId");
  requireString(obj, "version");
  const stages = requireArray(obj, "stages");
  const requirements = requireArray(obj, "requirements");
  requireArray(obj, "defaultValidators");
  if (stages.length === 0) {
    throw new WireValidationError("malformed", "definition.stages must be non-empty");
  }
  stages.forEach((stage, i) => {
    const s = asObject(stage, "stage");
    requireString(s, "id");
    requireString(s, "name");
    requireArray(s, "requirementIds");
    if (s["entry"] !== undefined && s["entry"] !== "graph" && s["entry"] !== "supervisor") {
      throw new WireValidationError("malformed", `definition.stages[${i}].entry must be graph or supervisor`);
    }
    if (s["maxVisits"] !== undefined && typeof s["maxVisits"] !== "number") {
      throw new WireValidationError("malformed", `definition.stages[${i}].maxVisits must be a number`);
    }
    if (s["enterWhenOffered"] !== undefined && typeof s["enterWhenOffered"] !== "boolean") {
      throw new WireValidationError("malformed", `definition.stages[${i}].enterWhenOffered must be boolean`);
    }
  });
  for (const req of requirements) {
    const r = asObject(req, "requirement");
    requireString(r, "id");
    requireString(r, "statement");
    requireString(r, "evidenceSchema");
  }
  assertTopologyShape(obj);
  const problem = topologyProblem(obj as unknown as GraphDefinition);
  if (problem !== undefined) throw new WireValidationError("malformed", problem);
  if (obj["environment"] !== undefined) assertEnvironment(obj["environment"]);
  if (obj["resultContracts"] !== undefined) assertResultContracts(obj["resultContracts"]);
  if (obj["defaultBudgets"] !== undefined) assertDefaultBudgets(obj["defaultBudgets"]);
  if (obj["toolchains"] !== undefined) assertGraphToolchains(obj["toolchains"]);
  if (obj["agentRoles"] !== undefined) assertAgentRoles(obj["agentRoles"]);
  if (obj["supervisor"] !== undefined) assertSupervisorPreference(obj["supervisor"]);
  if (obj["approvals"] !== undefined) assertApprovals(obj["approvals"]);
  return obj as unknown as GraphDefinition;
}

/** The shapes of `edges`, `start` and `terminal`; their meaning is `topologyProblem`'s (docs/design-graph-topology.md §3.2). */
function assertTopologyShape(obj: Record<string, unknown>): void {
  if (obj["edges"] !== undefined) {
    if (!Array.isArray(obj["edges"])) throw new WireValidationError("malformed", "definition.edges must be an array");
    obj["edges"].forEach((raw, i) => assertEdge(raw, `definition.edges[${i}]`));
  }
  if (obj["start"] !== undefined && (typeof obj["start"] !== "string" || obj["start"] === "")) {
    throw new WireValidationError("malformed", "definition.start must be a non-empty string");
  }
  if (obj["terminal"] !== undefined) assertStageIds(obj["terminal"], "definition.terminal");
}

function assertEdge(value: unknown, label: string): void {
  const e = asObject(value, label);
  for (const key of ["from", "to"]) {
    if (typeof e[key] !== "string" || e[key] === "") throw new WireValidationError("malformed", `${label}.${key} must be a non-empty string`);
  }
}

function assertStageIds(value: unknown, label: string): void {
  if (!Array.isArray(value) || value.some((id) => typeof id !== "string" || id === "")) {
    throw new WireValidationError("malformed", `${label} must be an array of non-empty strings`);
  }
}

function assertStageAttempt(value: unknown, label: string): void {
  const a = asObject(value, label);
  if (typeof a["stageId"] !== "string" || a["stageId"] === "") throw new WireValidationError("malformed", `${label}.stageId must be a non-empty string`);
  if (typeof a["attempt"] !== "number" || !Number.isSafeInteger(a["attempt"]) || a["attempt"] < 1) {
    throw new WireValidationError("malformed", `${label}.attempt must be a positive integer`);
  }
}

const APPROVAL_KEYS: ReadonlySet<string> = new Set(["id", "stageId", "description", "files", "unavailable", "inputs"]);
const APPROVAL_INPUT_KEYS: ReadonlySet<string> = new Set(["name", "description", "pattern", "required"]);
/** Most characters one approval input value may have, and most inputs one approval may declare. */
export const MAX_APPROVAL_INPUT_CHARS = 2_000;
export const MAX_APPROVAL_INPUTS = 8;
export const APPROVAL_INPUT_NAME = /^[a-z][a-z0-9-]{0,31}$/;
/** Most bytes the files an approval pins may total (docs/design-pr-review-graph.md section 11). */
export const MAX_APPROVAL_FILE_BYTES = 256 * 1024;

/** The shape of `approvals` only: what an approval means stays the plugin's. */
function assertApprovals(value: unknown): void {
  if (!Array.isArray(value)) throw new WireValidationError("malformed", "definition.approvals must be an array");
  const ids = new Set<string>();
  value.forEach((raw, i) => {
    const label = `definition.approvals[${i}]`;
    const a = asObject(raw, label);
    for (const key of Object.keys(a)) {
      if (!APPROVAL_KEYS.has(key)) throw new WireValidationError("malformed", `${label}.${key} is not an approval field`);
    }
    const id = requireString(a, "id");
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(id) || ids.has(id)) throw new WireValidationError("malformed", `${label}.id must be a unique [a-z][a-z0-9-]{0,63}`);
    ids.add(id);
    for (const key of ["stageId", "description", "unavailable"]) {
      if (a[key] !== undefined && (typeof a[key] !== "string" || (a[key] as string).trim() === "")) {
        throw new WireValidationError("malformed", `${label}.${key} must be a non-empty string`);
      }
    }
    if (a["files"] !== undefined) {
      requireArray(a, "files").forEach((f, j) => {
        if (typeof f !== "string" || f === "" || f.startsWith("/") || f.includes("\\") || f.split("/").some((s) => s === ".." || s === "" || s === ".")) {
          throw new WireValidationError("malformed", `${label}.files[${j}] must be a relative path without .. segments`);
        }
      });
    }
    if (a["inputs"] !== undefined) assertApprovalInputs(requireArray(a, "inputs"), `${label}.inputs`);
  });
}

function assertApprovalInputs(inputs: unknown[], label: string): void {
  if (inputs.length > MAX_APPROVAL_INPUTS) throw new WireValidationError("malformed", `${label} declares ${inputs.length} inputs, more than ${MAX_APPROVAL_INPUTS}`);
  const names = new Set<string>();
  inputs.forEach((raw, j) => {
    const at = `${label}[${j}]`;
    const input = asObject(raw, at);
    for (const key of Object.keys(input)) {
      if (!APPROVAL_INPUT_KEYS.has(key)) throw new WireValidationError("malformed", `${at}.${key} is not an approval input field`);
    }
    const name = requireString(input, "name");
    if (!APPROVAL_INPUT_NAME.test(name) || names.has(name)) throw new WireValidationError("malformed", `${at}.name must be a unique [a-z][a-z0-9-]{0,31}`);
    names.add(name);
    if (input["description"] !== undefined && (typeof input["description"] !== "string" || (input["description"] as string).trim() === "")) {
      throw new WireValidationError("malformed", `${at}.description must be a non-empty string`);
    }
    if (input["required"] !== undefined && typeof input["required"] !== "boolean") {
      throw new WireValidationError("malformed", `${at}.required must be boolean`);
    }
    if (input["pattern"] !== undefined) {
      const pattern = input["pattern"];
      if (typeof pattern !== "string" || pattern === "" || pattern.length > 500) throw new WireValidationError("malformed", `${at}.pattern must be a regular expression of 1 to 500 characters`);
      try {
        new RegExp(`^(?:${pattern})$`);
      } catch {
        throw new WireValidationError("malformed", `${at}.pattern is not a valid regular expression`);
      }
    }
  });
}

const SUPERVISOR_PREFERENCE_KEYS: ReadonlySet<string> = new Set(["harnesses", "models", "required"]);
const SUPERVISOR_HARNESS_SET: ReadonlySet<string> = new Set(SUPERVISOR_HARNESSES);

/** The shape of `supervisor` only (design-supervisor-harnesses.md §7.1): which harness runs is the CLI's to resolve. */
function assertSupervisorPreference(value: unknown): void {
  const label = "definition.supervisor";
  const obj = asObject(value, label);
  for (const key of Object.keys(obj)) {
    if (!SUPERVISOR_PREFERENCE_KEYS.has(key)) throw new WireValidationError("malformed", `${label}.${key} is not a supervisor preference field`);
  }
  const harnesses = requireArray(obj, "harnesses");
  if (harnesses.length === 0) throw new WireValidationError("malformed", `${label}.harnesses must be non-empty`);
  const seen = new Set<string>();
  harnesses.forEach((h, i) => {
    if (typeof h !== "string" || !SUPERVISOR_HARNESS_SET.has(h)) {
      throw new WireValidationError("malformed", `${label}.harnesses[${i}] must be one of ${SUPERVISOR_HARNESSES.join(", ")}`);
    }
    if (seen.has(h)) throw new WireValidationError("malformed", `${label}.harnesses[${i}] repeats ${h}`);
    seen.add(h);
  });
  if (obj["models"] !== undefined) {
    const models = asObject(obj["models"], `${label}.models`);
    for (const [harness, list] of Object.entries(models)) {
      if (!SUPERVISOR_HARNESS_SET.has(harness)) {
        throw new WireValidationError("malformed", `${label}.models.${harness} is not one of ${SUPERVISOR_HARNESSES.join(", ")}`);
      }
      if (!Array.isArray(list) || list.some((m) => typeof m !== "string" || m.trim() === "")) {
        throw new WireValidationError("malformed", `${label}.models.${harness} must be an array of non-empty model names`);
      }
    }
  }
  if (obj["required"] !== undefined && typeof obj["required"] !== "boolean") {
    throw new WireValidationError("malformed", `${label}.required must be a boolean`);
  }
}

const AGENT_ROLE_KEYS: ReadonlySet<string> = new Set(["role", "harness", "access", "distinctFrom", "setting"]);

/** The shape of `agentRoles` only: what a role means stays the plugin's. */
function assertAgentRoles(value: unknown): void {
  if (!Array.isArray(value)) throw new WireValidationError("malformed", "definition.agentRoles must be an array");
  const roles = new Set<string>();
  value.forEach((raw, i) => {
    const label = `definition.agentRoles[${i}]`;
    const r = asObject(raw, label);
    for (const key of Object.keys(r)) {
      if (!AGENT_ROLE_KEYS.has(key)) throw new WireValidationError("malformed", `${label}.${key} is not a role field`);
    }
    const role = requireString(r, "role");
    if (role.trim() === "" || roles.has(role)) throw new WireValidationError("malformed", `${label}.role must be a unique non-empty string`);
    roles.add(role);
    if (requireString(r, "harness").trim() === "") throw new WireValidationError("malformed", `${label}.harness must be a non-empty string`);
    if (r["access"] !== "read" && r["access"] !== "write") throw new WireValidationError("malformed", `${label}.access must be read or write`);
    if (r["distinctFrom"] !== undefined) {
      requireArray(r, "distinctFrom").forEach((other, j) => {
        if (typeof other !== "string" || other.trim() === "") {
          throw new WireValidationError("malformed", `${label}.distinctFrom[${j}] must be a non-empty string`);
        }
      });
    }
    if (r["setting"] !== undefined && (typeof r["setting"] !== "string" || r["setting"].trim() === "")) {
      throw new WireValidationError("malformed", `${label}.setting must be a non-empty string`);
    }
  });
}

const DEFAULT_BUDGET_KEYS: ReadonlySet<string> = new Set(GRAPH_BUDGET_KEYS);

function assertDefaultBudgets(value: unknown): void {
  const obj = asObject(value, "definition.defaultBudgets");
  for (const [key, v] of Object.entries(obj)) {
    if (!DEFAULT_BUDGET_KEYS.has(key)) throw new WireValidationError("malformed", `definition.defaultBudgets.${key} is not a budget`);
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0) {
      throw new WireValidationError("malformed", `definition.defaultBudgets.${key} must be a positive integer`);
    }
  }
}

/** The shape of `toolchains` only: names and exact versions or `from:<path>`, as a task file's block; what each resolves to is the operator's. */
function assertGraphToolchains(value: unknown): void {
  const obj = asObject(value, "definition.toolchains");
  const entries = Object.entries(obj);
  if (entries.length > MAX_GRAPH_TOOLCHAINS) throw new WireValidationError("malformed", `definition.toolchains names more than ${MAX_GRAPH_TOOLCHAINS} toolchains`);
  for (const [name, version] of entries) {
    if (!TOOLCHAIN_NAME.test(name)) throw new WireValidationError("malformed", `definition.toolchains: ${JSON.stringify(name)} is not a toolchain name`);
    if (!isToolchainDeclaration(version)) throw new WireValidationError("malformed", `definition.toolchains.${name} must be an exact version or from:<path>`);
  }
}

const EVIDENCE_KINDS = new Set(["file", "command", "workspace", "review", "other"]);

/** Defense in depth for a crashed or malformed plugin process: the controller never trusts this shape, only compares strings inside it. */
function assertResultContracts(value: unknown): void {
  if (!Array.isArray(value)) {
    throw new WireValidationError("malformed", "resultContracts must be an array");
  }
  value.forEach((raw, i) => {
    const label = `resultContracts[${i}]`;
    const c = asObject(raw, label);
    requireString(c, "name");
    asObject(c["schema"], `${label}.schema`);
    if (!EVIDENCE_KINDS.has(c["evidenceKind"] as string)) {
      throw new WireValidationError("malformed", `${label}.evidenceKind must be one of ${[...EVIDENCE_KINDS].join(", ")}`);
    }
    if (c["references"] !== undefined) {
      requireArray(c, "references").forEach((ref, j) => {
        if (typeof ref !== "string" || ref.length === 0) {
          throw new WireValidationError("malformed", `${label}.references[${j}] must be a non-empty string`);
        }
      });
    }
  });
}

const ENVIRONMENT_COMMAND_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const SHA256 = /^[0-9a-f]{64}$/;

function assertEnvironment(value: unknown): void {
  const env = asObject(value, "environment");
  const ids = new Set<string>();
  let teardownCount = 0;
  for (const key of ["checks", "prepare", "teardown"]) {
    if (env[key] === undefined) continue;
    requireArray(env, key).forEach((raw, i) => {
      const label = `environment.${key}[${i}]`;
      const c = asObject(raw, label);
      const id = requireString(c, "id");
      if (!ENVIRONMENT_COMMAND_ID.test(id) || ids.has(id)) {
        throw new WireValidationError("malformed", `${label}.id must be a unique name of letters, digits, ".", "_" or "-"`);
      }
      ids.add(id);
      if (key === "teardown") teardownCount += 1;
      const argv = requireArray(c, "argv");
      if (argv.length === 0 || !argv.every((a) => typeof a === "string") || (argv[0] as string).length === 0) {
        throw new WireValidationError("malformed", `${label}.argv must be a non-empty array of strings`);
      }
      if (c["timeoutMs"] !== undefined && (typeof c["timeoutMs"] !== "number" || !Number.isSafeInteger(c["timeoutMs"]) || c["timeoutMs"] < 1)) {
        throw new WireValidationError("malformed", `${label}.timeoutMs must be a positive integer`);
      }
      if (key === "teardown" && typeof c["timeoutMs"] === "number" && c["timeoutMs"] > MAX_TEARDOWN_TIMEOUT_MS) {
        throw new WireValidationError("malformed", `${label}.timeoutMs must be at most ${MAX_TEARDOWN_TIMEOUT_MS}`);
      }
      assertCacheGlobs(c, label, key === "prepare");
    });
  }
  // The run-end teardown runs as a job of its own (§20): it has its own bound and does not count toward the 16.
  if (teardownCount > MAX_TEARDOWN_COMMANDS) throw new WireValidationError("malformed", `environment declares more than ${MAX_TEARDOWN_COMMANDS} teardown commands`);
  if (ids.size - teardownCount > 16) throw new WireValidationError("malformed", "environment declares more than 16 commands");
  if (env["pinnedFiles"] !== undefined) {
    requireArray(env, "pinnedFiles").forEach((raw, i) => {
      const label = `environment.pinnedFiles[${i}]`;
      const f = asObject(raw, label);
      const file = requireString(f, "path");
      if (file.startsWith("/") || file.split("/").includes("..")) {
        throw new WireValidationError("malformed", `${label}.path must stay inside the repository`);
      }
      if (!SHA256.test(requireString(f, "sha256"))) {
        throw new WireValidationError("malformed", `${label}.sha256 must be a lowercase hex SHA-256`);
      }
    });
  }
}

/** `inputs` and `outputs` on a prepare command: both or neither, each a list of safe relative globs. */
export function assertCacheGlobs(c: Record<string, unknown>, label: string, allowed: boolean): void {
  if (c["inputs"] === undefined && c["outputs"] === undefined) return;
  if (!allowed) throw new WireValidationError("malformed", `${label}: only a prepare command may declare inputs and outputs`);
  if (c["inputs"] === undefined || c["outputs"] === undefined) {
    throw new WireValidationError("malformed", `${label}: inputs and outputs are declared together`);
  }
  for (const field of ["inputs", "outputs"] as const) {
    const globs = requireArray(c, field);
    const positive = globs.filter((g) => typeof g === "string" && !g.startsWith("!"));
    if (globs.length === 0 || globs.length > 64 || positive.length === 0) {
      throw new WireValidationError("malformed", `${label}.${field} must list 1-64 globs, at least one not starting with "!"`);
    }
    globs.forEach((g, j) => {
      const glob = typeof g === "string" && g.startsWith("!") ? g.slice(1) : g;
      if (
        typeof glob !== "string" ||
        glob.length === 0 ||
        glob.length > 512 ||
        glob.startsWith("/") ||
        glob.endsWith("/") ||
        glob.split("/").some((part) => part === ".." || part === "." || part === "")
      ) {
        throw new WireValidationError("malformed", `${label}.${field}[${j}] must be a repository-relative glob without "..", "." or empty segments`);
      }
    });
  }
}

export function assertGraphDecision(value: unknown): GraphDecision {
  const obj = asObject(value, "decision");
  requireString(obj, "reason");
  assertGraphAction(obj["action"]);
  const evidence = obj["evidence"];
  if (evidence !== undefined && (!Array.isArray(evidence) || !evidence.every((e) => typeof e === "string"))) {
    throw new WireValidationError("malformed", "decision.evidence must be an array of strings");
  }
  return obj as unknown as GraphDecision;
}

/** Most jobs one `dispatch_batch` carries. */
export const MAX_DISPATCH_BATCH_JOBS = 8;

/**
 * Why `jobs` is not a batch the controller admits, or undefined: one to
 * `MAX_DISPATCH_BATCH_JOBS` independent jobs of one stage, each a read-only
 * diagnostic (concurrent writers would race on one worktree) that runs in the
 * run's own worktree with no tools, checkout or session to continue.
 */
export function batchProblem(jobs: unknown, limit?: unknown): string | undefined {
  if (!Array.isArray(jobs) || jobs.length === 0 || jobs.length > MAX_DISPATCH_BATCH_JOBS) {
    return `dispatch_batch.jobs must list 1-${MAX_DISPATCH_BATCH_JOBS} jobs`;
  }
  if (limit !== undefined && (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1)) {
    return "dispatch_batch.limit must be a whole number of at least 1";
  }
  let stageId: unknown;
  for (const [i, raw] of jobs.entries()) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return `dispatch_batch.jobs[${i}] must be a job object`;
    const job = raw as Record<string, unknown>;
    if (i === 0) stageId = job["stageId"];
    if (job["stageId"] !== stageId) return `dispatch_batch.jobs[${i}] is for stage ${String(job["stageId"])}, not ${String(stageId)}: the jobs of a batch share one stage`;
    if (job["readOnly"] !== true || job["purpose"] !== "diagnostic") {
      return `dispatch_batch.jobs[${i}] must be a read-only diagnostic job (readOnly true, purpose "diagnostic"); a batch of writers would race on one worktree`;
    }
    if (job["checkout"] !== undefined || job["tools"] !== undefined || job["continueFrom"] !== undefined) {
      return `dispatch_batch.jobs[${i}] must run in the run's worktree with no checkout, tools or continued session`;
    }
  }
  return undefined;
}

export function assertGraphAction(value: unknown): GraphAction {
  const obj = asObject(value, "action");
  const type = requireString(obj, "type");
  const allowed = new Set([
    "dispatch",
    "dispatch_batch",
    "observe",
    "validate",
    "reenter",
    "refresh_base",
    "enter",
    "supervise",
    "qualify_repair",
    "activate_repair",
    "return",
    "stop",
  ]);
  if (!allowed.has(type)) {
    throw new WireValidationError("malformed", `unsupported action type: ${type}`);
  }
  if (type === "accept") {
    throw new WireValidationError("malformed", "Accept is not a plugin/supervisor action");
  }
  if (type === "dispatch_batch") {
    const problem = batchProblem(obj["jobs"], obj["limit"]);
    if (problem !== undefined) throw new WireValidationError("malformed", problem);
    return obj as unknown as GraphAction;
  }
  const key = ACTION_SPEC_KEYS[type]!;
  const spec = obj[key];
  if (spec === null || typeof spec !== "object" || Array.isArray(spec)) {
    throw new WireValidationError("malformed", `${type} action needs a ${key} object`);
  }
  const retryable = (spec as Record<string, unknown>)["retryable"];
  if (type === "stop" && retryable !== undefined && typeof retryable !== "boolean") {
    throw new WireValidationError("malformed", "stop.retryable must be boolean");
  }
  const needs = (spec as Record<string, unknown>)["needs"];
  if (type === "stop" && needs !== undefined && !(STOP_NEEDS as readonly unknown[]).includes(needs)) {
    throw new WireValidationError("malformed", `stop.needs must be ${STOP_NEEDS.map((n) => JSON.stringify(n)).join(" or ")}`);
  }
  if (type === "stop") assertStopQuestion((spec as Record<string, unknown>)["question"]);
  const outcome = (spec as Record<string, unknown>)["outcome"];
  if (type === "stop" && outcome !== undefined && (typeof outcome !== "string" || !STOP_OUTCOME.test(outcome))) {
    throw new WireValidationError("malformed", "stop.outcome must be a label of lower-case letters, digits and -, starting with a letter, at most 32 characters");
  }
  const nothing = (spec as Record<string, unknown>)["nothingToDeliver"];
  if (type === "stop" && nothing !== undefined && typeof nothing !== "boolean") {
    throw new WireValidationError("malformed", "stop.nothingToDeliver must be boolean");
  }
  const delivery = (spec as Record<string, unknown>)["delivery"];
  if (type === "stop" && delivery !== undefined && !isRunDelivery(delivery)) {
    throw new WireValidationError("malformed", `stop.delivery must be { branch, commit, bodyArtifact?, url?, number? }: one-line non-empty strings of at most ${MAX_DELIVERY_FIELD_CHARS} characters, and a positive integer number`);
  }
  if (type === "enter") assertEnterSpec(spec as Record<string, unknown>);
  if (type === "refresh_base") assertRefreshBaseSpec(spec as Record<string, unknown>);
  if (type === "validate") assertRecheckSpec((spec as Record<string, unknown>)["rerun"]);
  if (type === "supervise") assertSuperviseOffers((spec as Record<string, unknown>)["offers"]);
  return obj as unknown as GraphAction;
}

/** A stop's question id (`StopSpec.question.id`), and the most characters a question and an operator's answer may have. */
export const QUESTION_ID = /^[a-z][a-z0-9-]{0,31}$/;
export const MAX_QUESTION_CHARS = 2_000;
export const MAX_ANSWER_CHARS = 2_000;

/** `stop.question`: an id and a non-empty text; what it asks stays the asker's (the supervisor or the graph). */
function assertStopQuestion(value: unknown): void {
  if (value === undefined) return;
  const question = asObject(value, "stop.question");
  for (const key of Object.keys(question)) {
    if (key !== "id" && key !== "text") throw new WireValidationError("malformed", `stop.question has an unknown field ${key}`);
  }
  if (typeof question["id"] !== "string" || !QUESTION_ID.test(question["id"])) {
    throw new WireValidationError("malformed", "stop.question.id must match [a-z][a-z0-9-]{0,31}");
  }
  const text = question["text"];
  if (typeof text !== "string" || text.trim() === "" || text.length > MAX_QUESTION_CHARS) {
    throw new WireValidationError("malformed", `stop.question.text must be a non-empty string of at most ${MAX_QUESTION_CHARS} characters`);
  }
}

/** `validate.rerun`: names the one requirement whose check to run again; whether it may run is the controller's to admit. */
function assertRecheckSpec(value: unknown): void {
  if (value === undefined) return;
  const rerun = asObject(value, "validate.rerun");
  for (const key of Object.keys(rerun)) {
    if (key !== "requirementId" && key !== "operationId") throw new WireValidationError("malformed", `validate.rerun has an unknown field ${key}`);
  }
  if (typeof rerun["requirementId"] !== "string" || rerun["requirementId"].trim() === "") {
    throw new WireValidationError("malformed", "validate.rerun.requirementId must be a non-empty string");
  }
  if (rerun["operationId"] !== undefined && (typeof rerun["operationId"] !== "string" || rerun["operationId"].trim() === "")) {
    throw new WireValidationError("malformed", "validate.rerun.operationId must be a non-empty string");
  }
}

/** Most offers one handover may carry. */
export const MAX_SUPERVISE_OFFERS = 16;

/** `supervise.offers`: each names a node and says why; whether it may be entered is the controller's to admit. */
function assertSuperviseOffers(value: unknown): void {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > MAX_SUPERVISE_OFFERS) {
    throw new WireValidationError("malformed", `supervise.offers must be an array of at most ${MAX_SUPERVISE_OFFERS} offers`);
  }
  value.forEach((raw, i) => {
    const offer = asObject(raw, `supervise.offers[${i}]`);
    for (const key of ["stageId", "reason"]) {
      if (typeof offer[key] !== "string" || (offer[key] as string).trim() === "") {
        throw new WireValidationError("malformed", `supervise.offers[${i}].${key} must be a non-empty string`);
      }
    }
    if (offer["requiredBeforeStop"] !== undefined && typeof offer["requiredBeforeStop"] !== "boolean") {
      throw new WireValidationError("malformed", `supervise.offers[${i}].requiredBeforeStop must be boolean`);
    }
  });
}

/** `enter` names the supervisor-only node and says why; whether it may be entered is the controller's to admit. */
function assertEnterSpec(spec: Record<string, unknown>): void {
  for (const key of ["stageId", "reason"]) {
    if (typeof spec[key] !== "string" || (spec[key] as string).trim() === "") {
      throw new WireValidationError("malformed", `enter.${key} must be a non-empty string`);
    }
  }
  const refs = spec["evidenceRefs"];
  if (refs !== undefined && (!Array.isArray(refs) || refs.some((r) => typeof r !== "string" || r === ""))) {
    throw new WireValidationError("malformed", "enter.evidenceRefs must be an array of non-empty strings");
  }
}

/** `refresh_base` names its node, optionally a branch or a ref (not both) and whether to move; whether it may run is the controller's to admit. */
function assertRefreshBaseSpec(spec: Record<string, unknown>): void {
  for (const key of Object.keys(spec)) {
    if (key !== "stageId" && key !== "branch" && key !== "ref" && key !== "rebase") throw new WireValidationError("malformed", `refreshBase has an unknown field ${key}`);
  }
  if (typeof spec["stageId"] !== "string" || spec["stageId"].trim() === "") {
    throw new WireValidationError("malformed", "refreshBase.stageId must be a non-empty string");
  }
  const branch = spec["branch"];
  // A branch name git can fetch: no option, no revision syntax; check-ref-format runs again where it is fetched.
  if (branch !== undefined && (typeof branch !== "string" || !/^[A-Za-z0-9._/-]{1,200}$/.test(branch) || branch.startsWith("-") || branch.includes(".."))) {
    throw new WireValidationError("malformed", "refreshBase.branch must be a branch name of letters, digits, '.', '_', '/' and '-', at most 200 characters, not starting with '-'");
  }
  const ref = spec["ref"];
  // A ref name git can fetch: under refs/, no option, no revision syntax; check-ref-format runs again where it is fetched.
  if (ref !== undefined && (typeof ref !== "string" || !/^refs\/[A-Za-z0-9._/-]{1,200}$/.test(ref) || ref.includes("..") || ref.includes("//") || ref.endsWith("/") || ref.endsWith(".lock"))) {
    throw new WireValidationError("malformed", "refreshBase.ref must be a ref name under refs/ of letters, digits, '.', '_', '/' and '-', at most 205 characters");
  }
  if (ref !== undefined && branch !== undefined) throw new WireValidationError("malformed", "refreshBase names a branch or a ref, not both");
  if (spec["rebase"] !== undefined && typeof spec["rebase"] !== "boolean") {
    throw new WireValidationError("malformed", "refreshBase.rebase must be boolean");
  }
  if (ref !== undefined && spec["rebase"] === true) throw new WireValidationError("malformed", "refreshBase.ref is read only: it cannot be combined with rebase");
}

/** The property that holds each action type's spec. */
export const ACTION_SPEC_KEYS: Record<string, string> = {
  dispatch: "job",
  dispatch_batch: "jobs",
  observe: "observe",
  validate: "validate",
  reenter: "reenter",
  refresh_base: "refreshBase",
  enter: "enter",
  supervise: "supervise",
  qualify_repair: "qualify",
  activate_repair: "activate",
  return: "return",
  stop: "stop",
};

export function assertRunView(value: unknown): RunView {
  const obj = asObject(value, "view");
  requireString(obj, "runId");
  asObject(obj["task"], "task");
  asObject(obj["current"], "current");
  requireArray(obj, "receipts");
  for (const item of requireArray(obj, "evidence")) assertEvidenceOrigin(asObject(item, "evidence")["origin"]);
  requireArray(obj, "outstanding");
  asObject(obj["budgets"], "budgets");
  requireArray(obj, "validatorBindings");
  requireNumber(obj, "generation");
  requireNumber(obj, "stateRevision");
  requireString(obj, "activeVersion");
  if (obj["resumeCommand"] !== undefined) requireString(obj, "resumeCommand");
  if (obj["agentSessions"] !== undefined) assertAgentSessions(requireArray(obj, "agentSessions"));
  if (obj["operatorAnswers"] !== undefined) {
    for (const item of requireArray(obj, "operatorAnswers")) {
      const a = asObject(item, "operatorAnswers[]");
      for (const key of ["questionId", "question", "answer", "at", "operator"]) requireString(a, key);
    }
  }
  if (obj["repairAuthority"] !== undefined) assertRepairAuthority(obj["repairAuthority"]);
  if (obj["resume"] !== undefined) {
    const resume = asObject(obj["resume"], "resume");
    requireNumber(resume, "generation");
    requireString(resume, "at");
    if (typeof resume["pluginUpdated"] !== "boolean") throw new WireValidationError("malformed", "resume.pluginUpdated must be boolean");
  }
  if (obj["topology"] !== undefined) assertTopologyView(obj["topology"]);
  return obj as unknown as RunView;
}

/** A graph routes from `topology.path`, so its shape must hold (docs/design-graph-topology.md §4.1). */
function assertTopologyView(value: unknown): void {
  const t = asObject(value, "topology");
  if (typeof t["start"] !== "string" || t["start"] === "") throw new WireValidationError("malformed", "topology.start must be a non-empty string");
  assertStageIds(t["terminal"], "topology.terminal");
  if (!Array.isArray(t["edges"])) throw new WireValidationError("malformed", "topology.edges must be an array");
  t["edges"].forEach((raw, i) => assertEdge(raw, `topology.edges[${i}]`));
  if (typeof t["implicit"] !== "boolean") throw new WireValidationError("malformed", "topology.implicit must be boolean");
  if (!Array.isArray(t["path"])) throw new WireValidationError("malformed", "topology.path must be an array");
  t["path"].forEach((raw, i) => assertStageAttempt(raw, `topology.path[${i}]`));
  if (t["sideVisit"] !== undefined) assertStageAttempt(t["sideVisit"], "topology.sideVisit");
}

function assertRepairAuthority(value: unknown): void {
  const authority = asObject(value, "repairAuthority");
  if (authority["contract"] !== "source-repairable" && authority["contract"] !== "opaque") {
    throw new WireValidationError("malformed", "repairAuthority.contract must be source-repairable or opaque");
  }
  const grants = asObject(authority["grants"], "repairAuthority.grants");
  for (const key of ["sourceRepair", "validatorSubstitution", "executorRepair"]) {
    if (typeof grants[key] !== "boolean") {
      throw new WireValidationError("malformed", `repairAuthority.grants.${key} must be boolean`);
    }
  }
  if (grants["hostRepair"] !== undefined && typeof grants["hostRepair"] !== "boolean") {
    throw new WireValidationError("malformed", "repairAuthority.grants.hostRepair must be boolean");
  }
}

const SESSION_STATUSES = ["ok", "failed", "conflict"];

/** A graph picks `continueFrom` from these entries, so each must be well formed. */
function assertAgentSessions(sessions: unknown[]): void {
  sessions.forEach((raw, i) => {
    const s = asObject(raw, `agentSessions[${i}]`);
    for (const key of ["operationId", "stageId", "dispatchKey", "executorId"]) requireString(s, key);
    requireNumber(s, "attempt");
    requireNumber(s, "generation");
    if (!SESSION_STATUSES.includes(s["status"] as string)) {
      throw new WireValidationError("malformed", `agentSessions[${i}].status must be one of ${SESSION_STATUSES.join(", ")}`);
    }
    if (s["continuedFrom"] !== undefined) requireString(s, "continuedFrom");
  });
}

function assertProtocol(obj: Record<string, unknown>): void {
  const v = obj["protocolVersion"];
  if (v !== PROTOCOL_VERSION) {
    throw new WireValidationError(
      "malformed",
      `protocolVersion must be ${PROTOCOL_VERSION}, got ${String(v)}`,
    );
  }
}

function asObject(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new WireValidationError("malformed", `${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function requireString(obj: Record<string, unknown>, key: string): string {
  const v = obj[key];
  if (typeof v !== "string" || v.length === 0) {
    throw new WireValidationError("malformed", `${key} must be a non-empty string`);
  }
  return v;
}

function requireNumber(obj: Record<string, unknown>, key: string): number {
  const v = obj[key];
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw new WireValidationError("malformed", `${key} must be a finite number`);
  }
  return v;
}

function requireArray(obj: Record<string, unknown>, key: string): unknown[] {
  const v = obj[key];
  if (!Array.isArray(v)) {
    throw new WireValidationError("malformed", `${key} must be an array`);
  }
  return v;
}

/** An evidence record's `origin`, when present: a known producer and an optional dispatch key. */
function assertEvidenceOrigin(origin: unknown): void {
  if (origin === undefined) return;
  const o = asObject(origin, "evidence.origin");
  if (o["by"] !== "graph" && o["by"] !== "supervisor" && o["by"] !== "operator") {
    throw new WireValidationError("malformed", "evidence.origin.by must be graph, supervisor or operator");
  }
  if (o["dispatchKey"] !== undefined && typeof o["dispatchKey"] !== "string") {
    throw new WireValidationError("malformed", "evidence.origin.dispatchKey must be a string");
  }
}
