// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * When the implementer starts a fresh session instead of continuing its own (docs/design-issue-fix-graph.md, "A fresh
 * implementer session on a long run (0.41.0)"). Every implementer job (the plan, a reproduction, an implement pass)
 * continues the newest implementer session; on a long run that one session grows for hours, and the harness's
 * compaction of it silently drops constraints. The profile's `implementer.freshSession` bounds the continued chain by
 * the agent wall time its turns ran and by how many times it was continued; past either, the next implementer job
 * starts a fresh session with a hand-off built from the run's durable state (handoff.ts).
 *
 * Only what the run records is measured: `RunView.agentSessions`, each with `continuedFrom`, `settledAt` and, from a
 * controller that keeps it, `startedAt`. A session without `startedAt` adds nothing to the time (it still counts as a
 * continuation), so a run on an older controller is judged by its continuations alone. Token totals are not used: a
 * job's usage sums every model request's whole prompt (cache reads included), so it grows with calls times context,
 * not with the context a fresh session would shed.
 */
import type { AgentSessionView, RunView } from "@graphloom/sdk";
import { FIX_STAGE, IMPLEMENTER_JOB } from "./constants.js";
import type { Profile } from "./profile.js";

/** The bounds on one continued implementer session: past either, the next implementer job starts fresh. */
export interface FreshSessionPolicy {
  /** Agent wall time, in minutes, the continued chain's turns may have run. */
  afterMinutes: number;
  /** Times the chain may have been continued (by the graph or by the controller after a timeout). */
  afterContinuations: number;
}

/**
 * The default: on, at two hours of agent time or six continuations. A short run (a plan, an implement pass and a few
 * corrections, about 30 to 90 minutes and two to four continuations) never reaches it; the long runs that motivated
 * it do (apache/skywalking#14397's implementer ran one continued session for 563 minutes, 30 to 90 minutes a Fix pass).
 */
export const DEFAULT_FRESH_SESSION: FreshSessionPolicy = { afterMinutes: 120, afterContinuations: 6 };
/** The largest bounds a profile may set: a day of agent time, and far more continuations than any run makes. */
const MAX_MINUTES = 24 * 60;
const MAX_CONTINUATIONS = 64;

const EXAMPLE = '{ "freshSession": { "afterMinutes": 120, "afterContinuations": 6 } }';

/** The profile's `implementer` section, checked: the fresh-session policy, or `false` when it is off. */
export function freshSessionPolicy(profile: Profile): { policy: FreshSessionPolicy | false } | { problem: string } {
  const raw = (profile as unknown as { implementer?: unknown }).implementer;
  if (raw === undefined) return { policy: DEFAULT_FRESH_SESSION };
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { problem: `implementer must be an object, such as ${EXAMPLE}` };
  for (const key of Object.keys(raw)) if (key !== "freshSession") return { problem: `implementer.${key} is not an implementer setting; the only one is freshSession` };
  const fresh = (raw as Record<string, unknown>).freshSession;
  if (fresh === undefined || fresh === true) return { policy: DEFAULT_FRESH_SESSION };
  if (fresh === false) return { policy: false };
  if (fresh === null || typeof fresh !== "object" || Array.isArray(fresh)) return { problem: `implementer.freshSession must be true, false or an object, such as ${EXAMPLE}` };
  const entries = fresh as Record<string, unknown>;
  for (const key of Object.keys(entries)) {
    if (key !== "afterMinutes" && key !== "afterContinuations") return { problem: `implementer.freshSession.${key} is not a bound; they are afterMinutes and afterContinuations` };
  }
  const bound = (key: "afterMinutes" | "afterContinuations", max: number): number | string => {
    const v = entries[key];
    if (v === undefined) return DEFAULT_FRESH_SESSION[key];
    return Number.isSafeInteger(v) && (v as number) >= 1 && (v as number) <= max ? (v as number) : `implementer.freshSession.${key} must be a whole number from 1 to ${max}`;
  };
  const afterMinutes = bound("afterMinutes", MAX_MINUTES);
  if (typeof afterMinutes === "string") return { problem: afterMinutes };
  const afterContinuations = bound("afterContinuations", MAX_CONTINUATIONS);
  if (typeof afterContinuations === "string") return { problem: afterContinuations };
  return { policy: { afterMinutes, afterContinuations } };
}

/** The newest implementer session and everything it continued, as the run recorded them. */
export interface SessionChain {
  /** The operation a continuation names: the newest implementer session no later job continued. */
  head: AgentSessionView;
  /** The chain, oldest first; `head` last. */
  sessions: AgentSessionView[];
  /** Times the chain was continued: one fewer than its sessions. */
  continuations: number;
  /** The agent wall time of the turns whose start was recorded, in milliseconds. */
  agentMs: number;
  /** Turns without a recorded start (a controller that did not keep it), so not in `agentMs`. */
  untimed: number;
}

const turnMs = (s: AgentSessionView): number | undefined => {
  if (s.startedAt === undefined || s.settledAt === undefined) return undefined;
  const ms = Date.parse(s.settledAt) - Date.parse(s.startedAt);
  return Number.isFinite(ms) && ms >= 0 ? ms : undefined;
};

/** The implementer's continued chain, or undefined before its first session. */
export function implementerChain(view: Pick<RunView, "agentSessions" | "generation">): SessionChain | undefined {
  const all = view.agentSessions ?? [];
  const own = all.filter((s) => s.stageId === FIX_STAGE && s.dispatchKey === IMPLEMENTER_JOB && s.generation <= view.generation);
  const continued = new Set(own.map((s) => s.continuedFrom).filter((s) => s !== undefined));
  const head = own.filter((s) => !continued.has(s.operationId)).at(-1);
  if (head === undefined) return undefined;
  const sessions = [head];
  const seen = new Set([head.operationId]);
  for (let from = head.continuedFrom; from !== undefined && !seen.has(from); ) {
    const s = all.find((x) => x.operationId === from);
    if (s === undefined) break;
    sessions.unshift(s);
    seen.add(from);
    from = s.continuedFrom;
  }
  let agentMs = 0;
  let untimed = 0;
  for (const s of sessions) {
    const ms = turnMs(s);
    if (ms === undefined) untimed += 1;
    else agentMs += ms;
  }
  return { head, sessions, continuations: sessions.length - 1, agentMs, untimed };
}

/** How the next implementer job runs: continuing `continueFrom`, or fresh, and when the policy made it fresh, why. */
export interface SessionChoice {
  continueFrom?: string;
  fresh?: { why: string; chain: SessionChain };
}

/**
 * Continue the chain while it is within both bounds; past either (or at it), start fresh. No chain is the first
 * session, fresh with no reason; a policy turned off always continues, as before 0.41.0.
 */
export function implementerSessionChoice(view: Pick<RunView, "agentSessions" | "generation">, policy: FreshSessionPolicy | false): SessionChoice {
  const chain = implementerChain(view);
  if (chain === undefined) return {};
  if (policy === false) return { continueFrom: chain.head.operationId };
  const overTime = chain.agentMs >= policy.afterMinutes * 60_000;
  const overCount = chain.continuations >= policy.afterContinuations;
  if (!overTime && !overCount) return { continueFrom: chain.head.operationId };
  return { fresh: { why: chainDescription(chain, policy), chain } };
}

/** What the chain ran, against the bounds: "the continued session ran 134 min over 7 continuation(s); bounds: 120 min or 6 continuations". */
export function chainDescription(chain: SessionChain, policy: FreshSessionPolicy): string {
  const minutes = Math.round(chain.agentMs / 60_000);
  const turns = chain.sessions.length;
  const time =
    chain.untimed === turns
      ? "its agent time is not recorded"
      : chain.untimed > 0
      ? `${minutes} min of agent time in the ${turns - chain.untimed} of its ${turns} turns whose start is recorded`
      : `${minutes} min`;
  const subject = chain.continuations === 0 ? "the session" : "the continued session";
  const over = chain.continuations === 0 ? "in one turn" : `over ${chain.continuations} continuation(s)`;
  const ran = chain.untimed === turns ? `${subject} ran ${over} (${time})` : `${subject} ran ${time} ${over}`;
  return `${ran}; bounds: ${policy.afterMinutes} min or ${policy.afterContinuations} continuations`;
}

/** The decision summary's note for a job the policy started fresh, which `hub inspect` shows. */
export const freshNote = (why: string): string => `fresh implementer session: ${why}; handing off the decision record, the plan, the open findings and the worktree's change`;
