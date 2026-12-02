// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/** Provider token usage one run reported, as totals over all its model requests. */
export interface AgentUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd?: number;
}

/** A tool the agent ran on its own (shell, edit, ...), as seen in its output for one run. */
export interface NativeToolUse {
  name: string;
}

/** Summary text a driver reports when the caller's budget refuses a model request. */
export const BUDGET_EXHAUSTED = "model request budget exhausted";

/** Why a model request was refused, as the run's host says (the SDK's `ModelCallRefusal`). */
export interface ModelCallRefusal {
  cause: "budget" | "fenced" | "unavailable";
  detail?: string;
}

/**
 * The summary a driver reports for a refused model request: BUDGET_EXHAUSTED only for a
 * spent budget (or when the host gave no cause); a reservation that failed is an
 * infrastructure fault a retry can get past, and a fenced job one that ended.
 */
export function modelCallRefusedSummary(refusal: ModelCallRefusal | undefined): string {
  if (refusal === undefined || refusal.cause === "budget") return BUDGET_EXHAUSTED;
  const detail = refusal.detail !== undefined && refusal.detail !== "" ? `: ${bounded(refusal.detail, 500)}` : "";
  if (refusal.cause === "fenced") return `model request refused: the job is no longer current${detail}`;
  return `model request reservation failed (infrastructure failure, retryable; not a spent budget)${detail}`;
}

/** Summary text a driver reports when its run is stopped through the caller's signal. */
export const SESSION_ABORTED = "agent session aborted";

export function bounded(text: string, max = 4_000): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

export function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
