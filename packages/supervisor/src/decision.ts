// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import {
  ACTION_SPEC_KEYS,
  WireValidationError,
  assertGraphDecision,
  type GraphDecision,
} from "@graphloom/sdk";

const FENCED_JSON = /```(?:json)?\s*([\s\S]*?)```/i;

/**
 * The texts a reply's one JSON object may be, best first: a fenced block, the
 * whole reply, and the object that ends a reply after prose (the JSON-reply
 * prompt asks for a reply that ends with one JSON object). The last is taken
 * only when the prose before it has no brace, so a reply that holds more than
 * one object, or prose after its object, is never read as a decision.
 */
export function replyJsonCandidates(text: string): string[] {
  const trimmed = text.trim();
  const candidates: string[] = [];
  const fenced = trimmed.match(FENCED_JSON);
  if (fenced?.[1]) candidates.push(fenced[1].trim());
  candidates.push(trimmed);
  const start = trimmed.indexOf("{");
  if (fenced === null && start > 0 && !trimmed.slice(0, start).includes("}")) candidates.push(trimmed.slice(start));
  return candidates;
}

/**
 * Extract a GraphDecision from supervisor assistant text.
 * Prefers a fenced ```json``` block; otherwise parses the whole string as JSON,
 * then a single JSON object that ends the reply after brace-free prose.
 * Rejects Accept and other non-supervisor actions via assertGraphDecision.
 */
export function parseSupervisorDecision(text: string): GraphDecision {
  const trimmed = text.trim();
  if (!trimmed) {
    throw new WireValidationError("malformed", "the reply is neither a tool call nor GraphDecision JSON");
  }

  const candidates = replyJsonCandidates(trimmed);

  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      return assertGraphDecision(foldStopFields(nestActionFields(parsed)));
    } catch (err) {
      lastError = err;
    }
  }

  if (lastError instanceof WireValidationError) {
    throw lastError;
  }
  throw new WireValidationError(
    "malformed",
    "the reply is neither a tool call nor GraphDecision JSON",
  );
}

/**
 * Models writing JSON by hand often put an action's fields beside its type,
 * or, for the one action whose object is not named after its type, name it
 * after the type (`"dispatch": {…}` for `"job": {…}`, by analogy with
 * `"reenter": {…}`). Both are read as the action's own object; a job that is
 * still wrong is refused by name (tools.ts jobShapeRefusal).
 */
function nestActionFields(value: unknown): unknown {
  const action = (value as { action?: unknown } | null)?.action as Record<string, unknown> | undefined;
  if (action === null || typeof action !== "object" || Array.isArray(action) || typeof action.type !== "string") return value;
  const key = ACTION_SPEC_KEYS[action.type];
  if (key === undefined || action[key] !== undefined) return value;
  const { type, ...fields } = action;
  const named = fields[type];
  if (key !== type && Object.keys(fields).length === 1 && named !== null && typeof named === "object" && !Array.isArray(named)) {
    return { ...(value as object), action: { type, [key]: named } };
  }
  return { ...(value as object), action: { type, [key]: fields } };
}

/** A stop's own fields a hand-written reply may put beside its action instead of in its stop object. */
const STOP_FIELDS = ["question", "blocker", "retryable", "needs"] as const;

/**
 * A stop whose `question`, `blocker` or `retryable` sits at the decision's top
 * level (beside `reason` and `action`) is read with them in its stop object,
 * where the controller looks for them; one the stop object already has wins.
 * Without this, such a stop records no question and no blocker, and the
 * operator sees a stop that says nothing.
 */
function foldStopFields(value: unknown): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  const decision = value as Record<string, unknown>;
  const action = decision.action as Record<string, unknown> | undefined;
  if (action === null || typeof action !== "object" || Array.isArray(action) || action.type !== "stop") return value;
  const stop = action.stop;
  if (stop === null || typeof stop !== "object" || Array.isArray(stop)) return value;
  const moved = STOP_FIELDS.filter((key) => decision[key] !== undefined && (stop as Record<string, unknown>)[key] === undefined);
  if (moved.length === 0) return value;
  const rest = Object.fromEntries(Object.entries(decision).filter(([key]) => !(moved as readonly string[]).includes(key)));
  return { ...rest, action: { ...action, stop: { ...(stop as object), ...Object.fromEntries(moved.map((key) => [key, decision[key]])) } } };
}
