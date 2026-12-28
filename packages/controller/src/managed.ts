// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { createHash, randomUUID } from "node:crypto";
import { access, open, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { HUB_BLOCKER_BYTES, HUB_OBSERVATION_BYTES, HUB_OUTCOME_SUMMARY_CHARS, clipLines, isRunDelivery, type HubContinuation, type HubObservation, type HubOperatorCause } from "@graphloom/sdk";
import type { Runner } from "@graphloom/runner";
import type { IntakePin } from "./intake.js";
import { isClaimStale, readOwnerClaim } from "./owner.js";
import type { DurableRunState } from "./state.js";
import { loadRunState, saveRunState } from "./state.js";
import { withDirectoryLock } from "./lock.js";
import { reconcileChildOperations } from "./children.js";
import { hasUnsettledDispatch, reconcilePendingDispatch } from "./reconcile.js";
import { openQuestion } from "./questions.js";
import { classifyStop } from "./stop-class.js";
import { pendingApprovals } from "./approvals.js";
import { hubRunCost, runCostSummary } from "./run-cost.js";

/** The hub binding is deliberately separate from mutable execution state. */
export interface ManagedRunBinding {
  protocolVersion: 1;
  hubId: string;
  hubStateDir: string;
  submissionId: string;
  runId: string;
  generation: number;
  launchId: string;
  intakeDigest?: string;
  /** Marker protocol: graph effects cannot start before managed-execution-started.json is durable. */
  initializationProtocol?: 1;
}

/** Only the trusted CLI bootstrap constructs a grant, after the hub grants fd 3. */
export interface ManagedRunGrant extends ManagedRunBinding {
  /** Recheck the hub's durable current grant and previous execution drainage. */
  verify(): Promise<void>;
  automatic?: boolean;
  continuationFingerprint?: string;
  interruptionCommandId?: string;
  commandId?: string;
  /**
   * The command the operator runs to resume this run, as the launcher knows
   * it (the CLI names its hub's resume command). Opaque to the controller,
   * which only hands it to the graph (`RunView.resumeCommand`) for the
   * blockers it writes; never persisted in the binding.
   */
  resumeCommand?: string;
}

const BINDING_FILE = "managed-run.json";

export async function readManagedBinding(stateDir: string): Promise<ManagedRunBinding | undefined> {
  let raw: string;
  try { raw = await readFile(path.join(stateDir, BINDING_FILE), "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  if (raw.length > 16_384) throw new Error("managed binding exceeds size limit");
  const binding = JSON.parse(raw) as ManagedRunBinding;
  validateBinding(binding);
  return binding;
}

function validateBinding(binding: ManagedRunBinding): void {
  if (binding === null || binding.protocolVersion !== 1 || !Number.isSafeInteger(binding.generation) || binding.generation < 1 ||
    [binding.hubId, binding.hubStateDir, binding.submissionId, binding.runId, binding.launchId].some((value) => typeof value !== "string" || value.length === 0 || value.length > 4096) ||
    !path.isAbsolute(binding.hubStateDir) || (binding.initializationProtocol !== undefined && binding.initializationProtocol !== 1)) throw new Error("invalid managed run binding");
}

function sameBinding(a: ManagedRunBinding, b: ManagedRunBinding): boolean {
  return a.hubId === b.hubId && a.hubStateDir === b.hubStateDir && a.submissionId === b.submissionId && a.runId === b.runId;
}

/** Must be called under the run's intake/exec lock, before loading any plugin. */
export async function authorizeManagedRun(stateDir: string, grant?: ManagedRunGrant, intake?: IntakePin): Promise<void> {
  const binding = await readManagedBinding(stateDir);
  if (grant === undefined) {
    if (binding !== undefined) throw new Error(`run is managed by hub ${binding.hubId}; use graphloom hub resume/stop ${binding.submissionId}`);
    return;
  }
  validateBinding(grant);
  if (path.basename(stateDir) !== grant.runId) throw new Error("managed grant run ID does not match state directory");
  if (binding !== undefined && !sameBinding(binding, grant)) throw new Error("managed run belongs to a different hub submission");
  const stateExists = await access(path.join(stateDir, "state.json")).then(() => true).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return false; throw error; });
  if (binding === undefined && stateExists) throw new Error("cannot bind an existing standalone run");
  if (intake !== undefined && !stateExists) {
    if (await managedExecutionStarted(stateDir)) throw new Error("managed execution already started but run state is missing; operator reconciliation required");
    if (binding !== undefined && binding.initializationProtocol !== 1) throw new Error("managed initialization provenance is unknown; operator reconciliation required");
  }
  if (binding !== undefined && (grant.generation < binding.generation || (grant.generation === binding.generation && grant.launchId !== binding.launchId))) {
    throw new Error("stale managed launch generation");
  }
  await grant.verify();
  const digest = intake === undefined ? undefined : createHash("sha256").update(JSON.stringify({
    task: intake.task, config: intake.config, repoPath: intake.repoPath, pinnedHead: intake.pinnedHead, bundle: intake.bundle,
  })).digest("hex");
  if (digest !== undefined && binding?.intakeDigest !== undefined && digest !== binding.intakeDigest) throw new Error("managed intake inputs changed");
  if (binding === undefined && intake === undefined) throw new Error("cannot bind an existing standalone run through resume");
  const owner = await readOwnerClaim(stateDir);
  if (owner !== undefined && !isClaimStale(owner)) throw new Error("managed run still has a live controller owner");
  const next: ManagedRunBinding = {
    protocolVersion: 1, hubId: grant.hubId, hubStateDir: grant.hubStateDir, submissionId: grant.submissionId,
    runId: grant.runId, generation: grant.generation, launchId: grant.launchId,
    ...((binding === undefined || binding.initializationProtocol === 1) ? { initializationProtocol: 1 as const } : {}),
    ...((digest ?? binding?.intakeDigest) !== undefined ? { intakeDigest: digest ?? binding!.intakeDigest! } : {}),
  };
  await atomicManagedFile(stateDir, BINDING_FILE, next);
}

const EXECUTION_STARTED = "managed-execution-started.json";

async function managedExecutionStarted(stateDir: string): Promise<boolean> {
  try { await access(path.join(stateDir, EXECUTION_STARTED)); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

/** Monotonic barrier after the first state save, before any callback or graph execution. */
export async function markManagedExecutionStarted(stateDir: string): Promise<void> {
  if (!await managedExecutionStarted(stateDir)) await atomicManagedFile(stateDir, EXECUTION_STARTED, { protocolVersion: 1, at: new Date().toISOString() });
}

/** Stop is allowed only to the current launch; it must not advance its fence. */
export async function authorizeManagedStop(stateDir: string, grant?: ManagedRunGrant): Promise<void> {
  const binding = await readManagedBinding(stateDir);
  if (binding === undefined) {
    if (grant !== undefined) throw new Error("managed stop has no run binding");
    return;
  }
  if (grant === undefined || !sameBinding(binding, grant) || binding.generation !== grant.generation || binding.launchId !== grant.launchId) {
    throw new Error(`run is managed by hub ${binding.hubId}; stop through submission ${binding.submissionId}`);
  }
  await grant.verify();
}

/** Read-only preflight also fences terminal fast paths, without changing a generation. */
export async function authorizeManagedResume(stateDir: string, grant?: ManagedRunGrant): Promise<void> {
  const binding = await readManagedBinding(stateDir);
  if (binding === undefined && grant === undefined) return;
  if (binding === undefined || grant === undefined) throw new Error("managed run requires its hub launch grant");
  validateBinding(grant);
  if (!sameBinding(binding, grant) || grant.generation < binding.generation || (grant.generation === binding.generation && grant.launchId !== binding.launchId)) throw new Error("stale or conflicting managed launch grant");
  await grant.verify();
}

export async function atomicManagedFile(stateDir: string, name: string, value: unknown): Promise<void> {
  const temporary = path.join(stateDir, `.${name}.${randomUUID()}.tmp`);
  try {
    const file = await open(temporary, "wx", 0o600);
    try { await file.writeFile(JSON.stringify(value)); await file.sync(); } finally { await file.close(); }
    await rename(temporary, path.join(stateDir, name));
    const directory = await open(stateDir, "r");
    try { await directory.sync(); } finally { await directory.close(); }
  } finally { await unlink(temporary).catch(() => undefined); }
}

/** A runner must explicitly account for external execution; missing support is unknown. */
export async function assertManagedRunner(runner: Runner, stateDir?: string): Promise<void> {
  if (runner.managed === undefined) throw new Error("runner does not support verified managed execution cleanup");
  const problem = await runner.managed.check(stateDir);
  if (problem !== undefined) throw new Error(`managed execution refused: ${problem}`);
}

export async function releaseManagedRun(runner: Runner, runId: string, stateDir?: string): Promise<{ drained: boolean; resources: string[] }> {
  if (runner.managed === undefined) return { drained: false, resources: ["runner has no managed cleanup contract"] };
  try { return await runner.managed.drain(runId, stateDir); }
  catch (error) { return { drained: false, resources: [error instanceof Error ? error.message : String(error)] }; }
}

/** Closed controller classifications: operator retryability never implies automation. */
export function observeContinuation(state: DurableRunState): HubContinuation {
  if (state.status === "succeeded") return { kind: "complete" };
  if (state.status === "failed") return { kind: "terminal", cause: "failed" };
  const operator = (cause: Exclude<HubOperatorCause, "unknown">): HubContinuation =>
    ({ kind: "operator", cause, evidenceRefs: state.stopEvidenceRefs ?? [] });
  if (state.reconciliationRequired !== undefined || (state.childOperations ?? []).some((child) => ["pending", "ambiguous"].includes(child.status))) return operator("reconciliation");
  const pending = state.pendingDispatch;
  if (pending?.status === "pending" && pending.job.readOnly !== true) return operator("reconciliation");
  const continuation = state.managedContinuation;
  if (continuation !== undefined && state.status === "stopped" && state.stopReason === "managed scheduling yield") {
    if (!["provider-cooldown", "executor-retry", "transient-provider", "service-interruption", "controller-crash"].includes(continuation.cause) ||
      (continuation.notBefore !== undefined && !Number.isFinite(Date.parse(continuation.notBefore))) ||
      (continuation.cause === "service-interruption" && (typeof continuation.interruptionCommandId !== "string" || continuation.interruptionCommandId.length === 0))) return operator("possible-defect");
    return { kind: "automatic", cause: continuation.cause, fingerprint: continuationFingerprint(state, continuation.cause),
      stateRevision: state.stateRevision, ...(continuation.notBefore !== undefined ? { notBefore: continuation.notBefore } : {}),
      ...(continuation.interruptionCommandId !== undefined ? { interruptionCommandId: continuation.interruptionCommandId } : {}) };
  }
  if (state.status === "running") return { kind: "automatic", cause: "controller-crash", fingerprint: continuationFingerprint(state, "controller-crash"), stateRevision: state.stateRevision };
  if (/budget.*exhausted|budgets exhausted/.test(state.stopReason ?? "")) return operator("budget");
  if (state.stopReason === "operator stop") return operator("operator-stop");
  if (/pin mismatch|worktree mismatch|repair rehydration/.test(state.stopReason ?? "")) return operator("pin-drift");
  if (state.stopReason === "reconcile required") return operator("reconciliation");
  return operatorStopCause(state, operator);
}

/**
 * Why a stop is the operator's (docs/design-typescript-core.md §8.1): it names a real decision (a declared approval, a question
 * the run can use an answer to) or a resource only the operator controls (a stop's declared `needs`, an environment the
 * controller found failing), or it is a possible defect. Decided from the stop's structure and the controller's own reasons,
 * never from a plugin's words. The stops that reach here are not reconciliation, budget, the operator's own stop or pin drift.
 */
function operatorStopCause(state: DurableRunState, operator: (cause: Exclude<HubOperatorCause, "unknown">) => HubContinuation): HubContinuation {
  const own = state.stopClass !== undefined && (state.stopClass.reason === undefined || state.stopClass.reason === state.stopReason) ? state.stopClass : undefined;
  // A stop that repeats the blocker the operator already answered is a loop, not a fresh question.
  if (own?.loop !== undefined) return operator("possible-defect");
  if (pendingApprovals(state).length > 0) return operator("approval");
  const open = openQuestion(state);
  if (open !== undefined && open.implicit !== true) return operator("question");
  if (own?.needs !== undefined) return operator(own.needs);
  // The operator declined the question: the run stays stopped on the operator's own decision.
  if (own?.question?.declined !== undefined) return operator("question");
  // A final supervisor stop that named no question (answerable as `stop`) and declared no need names no decision.
  if (open !== undefined || own !== undefined) return operator("possible-defect");
  const kind = classifyStop(state)?.kind;
  if (kind === "plugin defect") return operator("plugin-defect");
  const reason = state.stopReason ?? "";
  // The environment or a service the operator owns: a failing environment check, a spent provider quota or an unavailable
  // provider or reviewer, a job the executor could not run, memory pressure, a delivery changed outside the run.
  if (kind !== undefined && ["environment", "harness quota", "provider failure", "memory pressure", "job/executor failure", "rechecked on resume"].includes(kind)
    && reason !== "stale job result identity" && reason !== "supervisor_inadmissible") return operator("environment");
  // Everything else names no decision: a plugin host crash, a stale job identity, a supervisor that could not make an admissible
  // proposal, a step or no-progress limit, a stop reason the controller has no class for.
  return operator("possible-defect");
}

function continuationFingerprint(state: DurableRunState, cause: string): string {
  const job = state.pendingDispatch?.job ?? state.pendingBatch?.entries[0]?.job ?? state.executorRetry?.job;
  return createHash("sha256").update(JSON.stringify({
    cause, stage: state.current.stageId, executor: job?.executor, purpose: job?.purpose,
    instruction: job?.instruction, activeVersion: state.activeVersion, bundle: state.intake.bundle,
    config: state.intake.config?.sha256, pinnedHead: state.intake.pinnedHead,
  })).digest("hex");
}

/** The most bytes of declared approvals one observation carries; the rest of the room is the blocker's. */
const MAX_OBSERVED_APPROVAL_BYTES = 2_048;

export function managedObservation(state: DurableRunState): HubObservation {
  // The declared approvals the stop names, as data: the hub shows them and builds their commands from them.
  const approvals: HubObservation["approvals"] = [];
  for (const approval of pendingApprovals(state)) {
    if (Buffer.byteLength(JSON.stringify([...approvals, approval])) > MAX_OBSERVED_APPROVAL_BYTES) break;
    approvals.push(approval);
  }
  const base: HubObservation = { protocolVersion: 1, observedAt: new Date().toISOString(), stateRevision: state.stateRevision,
    progressRevision: state.receipts.length, status: state.status, continuation: observeContinuation(state),
    // A plugin-defined outcome of a success (`skipped`, say) and its result, bounded to fit the observation.
    ...(state.status === "succeeded" && state.outcome !== undefined ? { outcome: { label: state.outcome.label, summary: boundedSummary(state.outcome.summary), ...(state.outcome.nothingToDeliver === true ? { nothingToDeliver: true as const } : {}), ...(isRunDelivery(state.outcome.delivery) ? { delivery: { ...state.outcome.delivery } } : {}) } } : {}),
    ...(approvals.length > 0 ? { approvals } : {}),
    // The run's current base once a refresh moved it (docs/design-typescript-core.md §21): what its own commits sit on.
    ...(state.runBase !== undefined && state.runBase.moves.length > 0 ? { runBase: state.runBase.commit } : {}),
    // What the run cost so far, as flat numbers (run-cost.ts): what `hub list --json` carries for a digest to sum.
    cost: hubRunCost(runCostSummary(state)) };
  // A succeeded run has no blocker, whatever its completion stop recorded (often "none").
  if (state.blocker === undefined || state.status === "succeeded") return base;
  // Bounded at a line boundary, never inside a command, within what the hub accepts of the whole observation.
  const room = Math.min(HUB_BLOCKER_BYTES, HUB_OBSERVATION_BYTES - Buffer.byteLength(JSON.stringify(base)) - 256);
  return { ...base, blocker: clipLines(state.blocker, Math.max(256, room)) };
}

/** An outcome's summary as an observation carries it: at most HUB_OUTCOME_SUMMARY_CHARS characters and 1 KiB, so the observation stays within the hub's 4 KiB bound. */
function boundedSummary(summary: string): string {
  let text = summary.slice(0, HUB_OUTCOME_SUMMARY_CHARS);
  while (Buffer.byteLength(text) > 1024) text = text.slice(0, -16);
  return text;
}

/** Reconcile existing dispatch journals in a reservation, without loading graph code or executing a job. */
export async function reconcileManagedRun(stateDir: string, grant: ManagedRunGrant, runner: Runner): Promise<HubObservation> {
  return withDirectoryLock(stateDir, "run.exec.lock", async () => {
    await authorizeManagedRun(stateDir, grant);
    await assertManagedRunner(runner, stateDir);
    let state = await loadRunState(stateDir);
    const cleanup = await releaseManagedRun(runner, state.runId, stateDir);
    if (!cleanup.drained) throw new Error(`managed external cleanup pending: ${cleanup.resources.join(", ")}`);
    if (state.status === "succeeded" || state.status === "failed") return managedObservation(state);
    const children = reconcileChildOperations(state);
    state = children.state;
    let reason = children.settled ? undefined : children.reason;
    if (reason === undefined && hasUnsettledDispatch(state)) {
      const pending = await reconcilePendingDispatch(state);
      state = pending.state;
      if (!pending.settled) reason = pending.reason;
    }
    if (state.reconciliationRequired !== undefined) reason = state.reconciliationRequired.reason;
    const resumable = state.status === "running" || state.stopReason === "managed scheduling yield";
    if (reason !== undefined) state = { ...state, status: "stopped", stopReason: "reconcile required", blocker: reason, stateRevision: state.stateRevision + 1 };
    else if (resumable) state = { ...state, status: "stopped", stopReason: "managed scheduling yield", managedContinuation: state.managedContinuation ?? { cause: "controller-crash" }, stateRevision: state.stateRevision + 1 };
    await saveRunState(state);
    return managedObservation(state);
  });
}

export function assertAutomaticContinuation(state: DurableRunState, grant?: ManagedRunGrant): void {
  if (grant?.automatic !== true) return;
  const continuation = observeContinuation(state);
  if (continuation.kind !== "automatic") throw new Error(`automatic resume requires operator action (${continuation.kind})`);
  if (grant.continuationFingerprint !== undefined && continuation.fingerprint !== grant.continuationFingerprint) throw new Error("automatic continuation changed since admission");
  if (continuation.notBefore !== undefined && Date.now() < Date.parse(continuation.notBefore)) throw new Error("automatic resume before controller notBefore");
}

/** Inspect a remedy without creating intent during preflight. Existing ambiguous effects remain blocked. */
export async function checkManagedCommand(stateDir: string, id: string): Promise<"new" | "applied"> {
  if (id.length === 0 || id.length > 256) throw new Error("invalid managed command ID");
  const name = `managed-command-${createHash("sha256").update(id).digest("hex")}.json`;
  const existing = await readFile(path.join(stateDir, name), "utf8").then((raw) => JSON.parse(raw) as { id: string; applied: boolean }).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return undefined; throw error; });
  if (existing !== undefined) {
    if (existing.id !== id || existing.applied !== true) throw new Error("managed remedy application is unsettled; operator reconciliation required");
    return "applied";
  }
  return "new";
}

/** Reserve immediately before durable mutation, after harmless refusal checks. */
export async function beginManagedCommand(stateDir: string, id: string): Promise<"new" | "applied"> {
  const status = await checkManagedCommand(stateDir, id);
  if (status === "new") {
    const name = `managed-command-${createHash("sha256").update(id).digest("hex")}.json`;
    await atomicManagedFile(stateDir, name, { id, applied: false });
  }
  return status;
}

export async function managedCommandApplied(stateDir: string, id: string): Promise<boolean> {
  const name = `managed-command-${createHash("sha256").update(id).digest("hex")}.json`;
  const existing = await readFile(path.join(stateDir, name), "utf8").then((raw) => JSON.parse(raw) as { id: string; applied: boolean }).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return undefined; throw error; });
  return existing?.id === id && existing.applied === true;
}

export async function finishManagedCommand(stateDir: string, id: string): Promise<void> {
  const name = `managed-command-${createHash("sha256").update(id).digest("hex")}.json`;
  await atomicManagedFile(stateDir, name, { id, applied: true });
}
