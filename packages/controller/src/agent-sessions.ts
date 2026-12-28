// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { rm } from "node:fs/promises";
import path from "node:path";
import type { AgentSessionView, ExecutorSession, JobSpec } from "@graphloom/sdk";
import type { JobResult } from "@graphloom/runner";
import type { AgentSessionRecord, ChildOperationRecord, DurableRunState } from "./state.js";

/** Jobs that continue one another's sessions share this key: `jobId`, or `purpose:executorId`. */
export function dispatchKey(job: JobSpec): string {
  return job.jobId ?? `${job.purpose}:${job.executor?.id ?? job.kind}`;
}

/** Why a dispatch may not continue the session it names, if it may not. */
export function continuationRefusal(state: DurableRunState, job: JobSpec): string | undefined {
  const from = job.continueFrom;
  if (from === undefined) return undefined;
  if (job.kind !== "agent") return `only agent jobs carry sessions; a ${job.kind} job cannot continue ${from}`;
  const sessions = state.agentSessions ?? [];
  const record = sessions.find((r) => r.operationId === from);
  if (record === undefined) {
    return state.outstanding.some((o) => o.operationId === from)
      ? `operation ${from} has not settled`
      : `no agent session was recorded for operation ${from} in run ${state.runId}`;
  }
  if (record.stageId !== job.stageId) {
    return `operation ${from} ran stage ${record.stageId}, not ${job.stageId}`;
  }
  const key = dispatchKey(job);
  if (record.dispatchKey !== key) {
    return `operation ${from} has dispatch key ${record.dispatchKey}, not ${key}`;
  }
  if (record.generation > state.generation) {
    return `operation ${from} was recorded by a later generation (${record.generation} > ${state.generation})`;
  }
  const successor = sessions.find((r) => r.continuedFrom === from);
  if (successor !== undefined) {
    return `operation ${from} was already continued by ${successor.operationId}; continue from that one`;
  }
  return undefined;
}

/** What an agent continuing a session whose last turn ran out of time is told before its assignment. */
export const TIMEOUT_CONTINUATION_NOTE = [
  "GraphLoom is continuing your earlier session: your last turn ran out of its time limit before you finished.",
  "The worktree keeps the changes you made. Check what is already done (for example with git status and git diff) instead of starting over, then finish the remaining work of the assignment below and report its result.",
  "Tool calls from earlier turns are not repeated; make new calls when you need them.",
].join(" ");

/**
 * The session directory for an agent job: its own for a fresh session, the
 * continued session's otherwise. Call after `continuationRefusal` passed.
 */
export function sessionForDispatch(
  state: DurableRunState,
  job: JobSpec,
  operationId: string,
): ExecutorSession | undefined {
  if (job.kind !== "agent") return undefined;
  if (job.continueFrom !== undefined) {
    const record = state.agentSessions!.find((r) => r.operationId === job.continueFrom)!;
    return { dir: record.sessionDir, resume: record.sessionRef, ...(record.timedOut === true ? { note: TIMEOUT_CONTINUATION_NOTE } : {}) };
  }
  return { dir: path.join(agentSessionsDir(state.stateDir), operationId) };
}

function agentSessionsDir(stateDir: string): string {
  return path.join(stateDir, "agent-sessions");
}

/**
 * Remove a finished run's saved agent sessions: nothing can continue them,
 * and transcripts with subagents grow large. The records stay in run state.
 */
export async function wipeAgentSessions(state: DurableRunState): Promise<void> {
  if (state.status !== "succeeded" && state.status !== "failed") return;
  await rm(agentSessionsDir(state.stateDir), { recursive: true, force: true });
}

export function recordAgentSession(
  state: DurableRunState,
  args: { job: JobSpec; operationId: string; generation: number; session: ExecutorSession; result: JobResult; startedAt?: string; settledAt?: string },
): DurableRunState {
  const { job, operationId, generation, session, result, startedAt } = args;
  if (job.kind !== "agent" || result.sessionRef === undefined) return state;
  const record: AgentSessionRecord = {
    operationId,
    stageId: job.stageId,
    attempt: state.current.attempt,
    generation,
    dispatchKey: dispatchKey(job),
    executorId: job.executor?.id ?? job.kind,
    status: result.status,
    sessionRef: result.sessionRef,
    sessionDir: session.dir,
    ...(job.continueFrom !== undefined ? { continuedFrom: job.continueFrom } : {}),
    ...(result.failureKind === "timeout" ? { timedOut: true as const } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
    // When the job's run ended, which a batch entry settles after (in index order); now when the caller does not know.
    settledAt: args.settledAt ?? new Date().toISOString(),
    ...(harnessOfSessionRef(result.sessionRef) !== undefined ? { harness: harnessOfSessionRef(result.sessionRef)! } : {}),
    ...(job.confinement !== undefined ? { confinement: structuredClone(job.confinement) } : {}),
    ...(oneLine(result.summary) !== "" ? { summary: oneLine(result.summary) } : {}),
  };
  return { ...state, agentSessions: [...(state.agentSessions ?? []), record] };
}

/** The harness a session ref names by its prefix: the executor's own identity for the session. */
export function harnessOfSessionRef(ref: string): AgentSessionRecord["harness"] | undefined {
  if (ref.startsWith("claude-")) return "claude-code";
  if (ref.startsWith("codex-")) return "codex";
  if (ref.startsWith("pi-")) return "pi";
  return undefined;
}

/** `text` on one line, bounded to 200 characters. */
export function oneLine(text: string | undefined): string {
  const line = (text ?? "").replace(/\s+/g, " ").trim();
  return line.length > 200 ? `${line.slice(0, 199)}\u2026` : line;
}

export function agentSessionViews(state: DurableRunState): AgentSessionView[] | undefined {
  const sessions = state.agentSessions ?? [];
  if (sessions.length === 0) return undefined;
  return sessions.map((r) => ({
    operationId: r.operationId,
    stageId: r.stageId,
    attempt: r.attempt,
    generation: r.generation,
    dispatchKey: r.dispatchKey,
    executorId: r.executorId,
    status: r.status,
    sessionRef: r.sessionRef,
    ...(r.startedAt !== undefined ? { startedAt: r.startedAt } : {}),
    settledAt: r.settledAt,
    ...(r.continuedFrom !== undefined ? { continuedFrom: r.continuedFrom } : {}),
    ...(r.harness !== undefined ? { harness: r.harness } : {}),
    ...(r.origin !== undefined ? { origin: r.origin } : {}),
    ...(r.parent !== undefined ? { parent: r.parent } : {}),
    ...(r.contextTokens !== undefined ? { contextTokens: r.contextTokens } : {}),
  }));
}

/** Operations whose session `continueFrom` carries on: it and everything it continued. */
export function continuedOperations(state: DurableRunState, continueFrom: string | undefined): Set<string> {
  const lineage = new Set<string>();
  let next = continueFrom;
  while (next !== undefined && !lineage.has(next)) {
    lineage.add(next);
    next = state.agentSessions?.find((r) => r.operationId === next)?.continuedFrom;
  }
  return lineage;
}

/**
 * A continued session's transcript holds the earlier turns' tool calls. The
 * agent must make new calls rather than repeat those, and an earlier write
 * with an unknown outcome blocks the same write until it is reconciled.
 */
export function earlierToolCallRefusal(
  children: readonly ChildOperationRecord[],
  lineage: ReadonlySet<string>,
  call: { toolCallId: string; tool: string; inputKey: string },
  canonical: (value: unknown) => string,
): string | undefined {
  if (lineage.size === 0) return undefined;
  const earlier = children.filter((c) => lineage.has(c.parentOperationId));
  const unresolved = earlier.find(
    (c) =>
      (c.status === "ambiguous" || c.status === "pending") &&
      (c.toolCallId === call.toolCallId || (c.tool === call.tool && canonical(c.input) === call.inputKey)),
  );
  if (unresolved !== undefined) {
    return `tool call ${call.toolCallId} repeats ${unresolved.tool} call ${unresolved.toolCallId} from an earlier attempt, whose outcome is unreconciled`;
  }
  if (earlier.some((c) => c.toolCallId === call.toolCallId)) {
    return `tool call ${call.toolCallId} belongs to an earlier attempt; make a new call`;
  }
  return undefined;
}
