// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * What a run truly cost (docs/design-typescript-core.md §10.1): tokens over
 * every agent job and supervisor turn, the cost the harnesses reported, wall
 * time split into running and not running, and the operator's interventions,
 * next to the run's outcome carried verbatim.
 *
 * The ledger (`state.runCost`) is booked where each fact happens: a job's
 * usage as its result settles (`applyDispatchResult`), a supervisor turn's as
 * its episode record is appended, an intervention as a resume or an operator
 * stop is applied, and when the run stopped by `saveRunState`. Every figure is
 * generic: the controller never reads which plugin, graph or harness spent it.
 * A run saved before the ledger existed reports its tokens and interventions
 * as unknown, never as zero; one that started keeping it mid-run reports what
 * happened since then, as a lower bound.
 */
import { tokenUsageOf, type ExecutorTokenUsage, type HubRunCost, type RunOutcome } from "@graphloom/sdk";
import type { HarnessUsage } from "@graphloom/supervisor";
import { budgetsUsed } from "./budget-usage.js";
import type { DurableRunState } from "./state.js";

/** Token counts, in the four kinds every harness that reports usage reports. */
export interface TokenCounts {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/** What one kind of model use (agent jobs, or supervisor turns) settled, and how much of it reported usage. */
export interface UsageTally extends TokenCounts {
  /** Settled executions: agent jobs (and any other job that reported usage), or supervisor decide() turns. */
  count: number;
  /** Of them, those that reported token usage. */
  withUsage: number;
  /** Of them, those whose harness reported a cost. */
  withCost: number;
  /** The reported costs summed (dollars); 0 when none reported one. */
  costUsd: number;
}

/** The kinds an intervention counts: what the operator's resume carried, or their stop. */
export type InterventionKind =
  | "resume"
  | "answer"
  | "decline"
  | "approve"
  | "recheck"
  | "reconciled"
  | "update-plugin"
  | "update-executors"
  | "upgrade"
  | "supervisor"
  | "toolchain"
  | "stop";

export interface RunCostLedger {
  /** `"intake"`: kept since the run began, so every figure is the whole run's. Otherwise when this run began keeping it (ISO 8601). */
  since: string;
  jobs: UsageTally;
  supervisor: UsageTally;
  /** Each resume the operator gave (not an automatic continuation) and each operator stop counts once; `byKind` counts what each carried. */
  interventions: { count: number; byKind: Partial<Record<InterventionKind, number>> };
  /** When the run last left `running` (its first save as stopped, succeeded or failed); absent while it runs. */
  stoppedAt?: string;
  /**
   * The generation `stoppedAt` was recorded in. A resume bumps the generation, so a stop saved
   * later by a caller still holding the earlier stop's copy of the ledger is dated afresh.
   */
  stoppedGeneration?: number;
}

const emptyTally = (): UsageTally => ({ count: 0, withUsage: 0, withCost: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 });

/** A new run's ledger, kept since intake. */
export function freshRunCost(): RunCostLedger {
  return { since: "intake", jobs: emptyTally(), supervisor: emptyTally(), interventions: { count: 0, byKind: {} } };
}

/**
 * The ledger `state` keeps, or one started now for a run saved before it
 * existed. Started on a run that is not running, it marks the run stopped
 * already, so the stop it is in is neither dated now nor counted again.
 */
function ledgerOf(state: DurableRunState, now: Date): RunCostLedger {
  if (state.runCost !== undefined) return state.runCost;
  const at = now.toISOString();
  return { ...freshRunCost(), since: at, ...(state.status !== "running" ? { stoppedAt: at, stoppedGeneration: state.generation } : {}) };
}

function tally(t: UsageTally, usage: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number; costUsd?: number } | undefined): UsageTally {
  const next = { ...t, count: t.count + 1 };
  if (usage === undefined) return next;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
  next.withUsage += 1;
  next.inputTokens += n(usage.inputTokens);
  next.outputTokens += n(usage.outputTokens);
  next.cacheReadTokens += n(usage.cacheReadTokens);
  next.cacheWriteTokens += n(usage.cacheWriteTokens);
  if (typeof usage.costUsd === "number" && Number.isFinite(usage.costUsd) && usage.costUsd >= 0) {
    next.withCost += 1;
    next.costUsd += usage.costUsd;
  }
  return next;
}

/**
 * Book a settled job: every agent job counts (so coverage says how many
 * reported usage), and any other job that reported usage counts too.
 */
export function bookJobUsage(state: DurableRunState, job: { kind: string }, reported: unknown, now = new Date()): DurableRunState {
  const usage: ExecutorTokenUsage | undefined = tokenUsageOf(reported);
  if (job.kind !== "agent" && usage === undefined) return state;
  const ledger = ledgerOf(state, now);
  return { ...state, runCost: { ...ledger, jobs: tally(ledger.jobs, usage) } };
}

/** Book one supervisor decide() turn and the usage its harness reported (none from Pi). */
export function bookSupervisorTurn(state: DurableRunState, usage: HarnessUsage | undefined, now = new Date()): DurableRunState {
  const ledger = ledgerOf(state, now);
  const reported = usage !== undefined && Object.values(usage).some((v) => typeof v === "number" && Number.isFinite(v)) ? usage : undefined;
  return { ...state, runCost: { ...ledger, supervisor: tally(ledger.supervisor, reported) } };
}

/** Book one operator intervention carrying `kinds`; nothing for none. */
export function bookIntervention(state: DurableRunState, kinds: readonly InterventionKind[], now = new Date()): DurableRunState {
  if (kinds.length === 0) return state;
  const ledger = ledgerOf(state, now);
  const byKind = { ...ledger.interventions.byKind };
  for (const kind of new Set(kinds)) byKind[kind] = (byKind[kind] ?? 0) + 1;
  return { ...state, runCost: { ...ledger, interventions: { count: ledger.interventions.count + 1, byKind } } };
}

/**
 * The state as saveRunState writes it: a run saved running clears its stop
 * time; one saved stopped, succeeded or failed for the first time since it ran
 * records when, and an operator's stop counts as an intervention then. A run
 * without the ledger is left alone (it starts one when something is booked).
 */
export function bookRunClock(state: DurableRunState, now = new Date()): DurableRunState {
  const ledger = state.runCost;
  if (ledger === undefined || state === null || typeof state !== "object") return state;
  if (state.status === "running") {
    if (ledger.stoppedAt === undefined && ledger.stoppedGeneration === undefined) return state;
    const { stoppedAt: _stopped, stoppedGeneration: _generation, ...rest } = ledger;
    void _stopped;
    void _generation;
    return { ...state, runCost: rest };
  }
  // Already dated in this generation (a later save of the same stop); a stop of an older generation is a copy the resume left behind.
  if (ledger.stoppedAt !== undefined && (ledger.stoppedGeneration === undefined || ledger.stoppedGeneration === state.generation)) return state;
  const stopped: DurableRunState = { ...state, runCost: { ...ledger, stoppedAt: now.toISOString(), stoppedGeneration: state.generation } };
  return state.stopReason === "operator stop" && state.status === "stopped" ? bookIntervention(stopped, ["stop"], now) : stopped;
}

/** How far a figure can be trusted. */
export type CostExactness = "exact" | "lower bound" | "estimate" | "unknown";

export interface TokenFigure extends TokenCounts {
  /** The four kinds summed. */
  total: number;
}

export interface RunCostSummary {
  /** `ledger`: kept since intake. `partial ledger`: kept since `since`, so every count is a lower bound for the run. `none`: the run predates it. */
  source: "ledger" | "partial ledger" | "none";
  /** `intake`, or when the ledger began. */
  since?: string;
  tokens: {
    /** Agent jobs and supervisor turns together; absent when unknown. */
    total?: TokenFigure;
    jobs?: TokenFigure;
    supervisor?: TokenFigure;
    /**
     * `exact` when every agent job and supervisor turn since intake reported usage;
     * `lower bound` when some did not, or the ledger began mid-run; `unknown` without one.
     */
    exactness: CostExactness;
  };
  /** How many agent jobs and supervisor turns reported usage, of how many ran; absent when unknown. */
  coverage?: { jobs: { ran: number; reported: number }; supervisorTurns: { ran: number; reported: number } };
  /** Dollars only where a harness reported them; never estimated from a price table. */
  cost?: {
    /** The reported costs summed; absent when none was reported. */
    costUsd?: number;
    /** Executions (agent jobs and supervisor turns) that reported a cost, of `of`. */
    reported: number;
    of: number;
    jobs: { costUsd?: number; reported: number; of: number };
    supervisor: { costUsd?: number; reported: number; of: number };
  };
  wall: {
    /** Intake to the run's end, or now while it runs. */
    from?: string;
    to?: string;
    totalMs?: number;
    /** The controller ran the graph: the active clock as booked (while the run runs, up to its last save). */
    runningMs?: number;
    /** It waited on a clock while running (a usage-limit reset, a retry's backoff): the wait budget used. */
    clockWaitMs?: number;
    /** The rest: stopped for the operator, queued, or not running at all (a crashed controller's time is here); absent while it runs. */
    notRunningMs?: number;
    /** `exact` with the budget ledger and a recorded end; `lower bound` while it runs; `estimate` without the ledger; `unknown` without a start. */
    exactness: CostExactness;
  };
  interventions: {
    /** Absent when the run predates the ledger. */
    count?: number;
    byKind: Partial<Record<InterventionKind, number>>;
    /** Every resume the run recorded (`versionHistory`), automatic continuations included: context for `count`. */
    resumes: number;
    exactness: CostExactness;
  };
  /** The run's outcome, carried verbatim. */
  outcome: { status: string; stopReason?: string; label?: string; summary?: string; nothingToDeliver?: true; delivery?: RunOutcome["delivery"] };
}

const figure = (t: TokenCounts): TokenFigure => ({
  inputTokens: t.inputTokens,
  outputTokens: t.outputTokens,
  cacheReadTokens: t.cacheReadTokens,
  cacheWriteTokens: t.cacheWriteTokens,
  total: t.inputTokens + t.outputTokens + t.cacheReadTokens + t.cacheWriteTokens,
});

const sum = (a: TokenCounts, b: TokenCounts): TokenCounts => ({
  inputTokens: a.inputTokens + b.inputTokens,
  outputTokens: a.outputTokens + b.outputTokens,
  cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
  cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
});

const parse = (iso: unknown): number | undefined => {
  const t = typeof iso === "string" ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : undefined;
};

/** The latest timestamp the run's records carry: an old run's end when it recorded none. */
function latestRecorded(state: DurableRunState): number | undefined {
  const times: number[] = [];
  const add = (iso: unknown) => {
    const t = parse(iso);
    if (t !== undefined) times.push(t);
  };
  for (const v of state.versionHistory ?? []) add(v.at);
  for (const s of state.agentSessions ?? []) add(s.settledAt);
  for (const r of state.remedies ?? []) add(r.at);
  for (const r of state.supervisorEpisodes ?? []) add(r.at);
  return times.length > 0 ? Math.max(...times) : undefined;
}

function wallOf(state: DurableRunState, now: Date): RunCostSummary["wall"] {
  const history = state.versionHistory ?? [];
  const start = parse(history.find((v) => v.reason === "intake")?.at ?? history[0]?.at);
  if (start === undefined) return { exactness: "unknown" };
  const running = state.status === "running";
  const ledger = state.runCost;
  const recordedEnd = !running && ledger?.since === "intake" ? parse(ledger.stoppedAt) : undefined;
  const end = running ? now.getTime() : (recordedEnd ?? latestRecorded(state));
  if (end === undefined) return { exactness: "unknown" };
  const totalMs = Math.max(0, end - start);
  const used = budgetsUsed(state);
  const runningMs = Math.min(totalMs, used.activeMs ?? 0);
  const clockWaitMs = Math.min(totalMs - runningMs, used.waitMs ?? 0);
  const from = new Date(start).toISOString();
  const to = new Date(end).toISOString();
  // While it runs, the active clock is booked as the controller saves: the time since its last save is not
  // in it yet, so running is a lower bound and the rest is not yet known to be time it did not run.
  if (running) return { from, to, totalMs, runningMs, clockWaitMs, exactness: state.budgetUsage?.since === "intake" ? "lower bound" : "estimate" };
  const exact = state.budgetUsage?.since === "intake" && recordedEnd !== undefined;
  return { from, to, totalMs, runningMs, clockWaitMs, notRunningMs: Math.max(0, totalMs - runningMs - clockWaitMs), exactness: exact ? "exact" : "estimate" };
}

/** What `state` cost, as of `now`. Pure: reads only the state handed to it. */
export function runCostSummary(state: DurableRunState, now = new Date()): RunCostSummary {
  const ledger = state.runCost;
  const source: RunCostSummary["source"] = ledger === undefined ? "none" : ledger.since === "intake" ? "ledger" : "partial ledger";
  const outcome: RunCostSummary["outcome"] = {
    status: state.status,
    ...(state.status !== "running" && state.stopReason !== undefined ? { stopReason: state.stopReason } : {}),
    ...(state.status === "succeeded" && state.outcome !== undefined
      ? {
          label: state.outcome.label,
          summary: state.outcome.summary,
          ...(state.outcome.nothingToDeliver === true ? { nothingToDeliver: true as const } : {}),
          ...(state.outcome.delivery !== undefined ? { delivery: { ...state.outcome.delivery } } : {}),
        }
      : {}),
  };
  const resumes = (state.versionHistory ?? []).filter((v) => v.reason === "resume").length;
  const wall = wallOf(state, now);
  if (ledger === undefined) {
    return {
      source,
      tokens: { exactness: "unknown" },
      wall,
      interventions: { byKind: {}, resumes, exactness: "unknown" },
      outcome,
    };
  }
  const { jobs, supervisor } = ledger;
  const complete = source === "ledger" && jobs.withUsage === jobs.count && supervisor.withUsage === supervisor.count;
  const costOf = (t: UsageTally) => ({ ...(t.withCost > 0 ? { costUsd: t.costUsd } : {}), reported: t.withCost, of: t.count });
  const reportedCost = jobs.withCost + supervisor.withCost;
  return {
    source,
    since: ledger.since,
    tokens: {
      total: figure(sum(jobs, supervisor)),
      jobs: figure(jobs),
      supervisor: figure(supervisor),
      exactness: complete ? "exact" : "lower bound",
    },
    coverage: { jobs: { ran: jobs.count, reported: jobs.withUsage }, supervisorTurns: { ran: supervisor.count, reported: supervisor.withUsage } },
    cost: {
      ...(reportedCost > 0 ? { costUsd: jobs.costUsd + supervisor.costUsd } : {}),
      reported: reportedCost,
      of: jobs.count + supervisor.count,
      jobs: costOf(jobs),
      supervisor: costOf(supervisor),
    },
    wall,
    interventions: {
      count: ledger.interventions.count,
      byKind: { ...ledger.interventions.byKind },
      resumes,
      exactness: source === "ledger" ? "exact" : "lower bound",
    },
    outcome,
  };
}

/** The compact form `hub list --json` carries (`observation.cost`): flat numbers a digest can sum. */
export function hubRunCost(summary: RunCostSummary): HubRunCost {
  const t = summary.tokens.total;
  const c = summary.cost;
  return {
    tokens: t !== undefined ? { input: t.inputTokens, output: t.outputTokens, cacheRead: t.cacheReadTokens, cacheWrite: t.cacheWriteTokens, total: t.total } : null,
    tokensComplete: summary.tokens.exactness === "exact",
    // A run that made no model call at all cost nothing, exactly.
    costUsd: c?.costUsd ?? (summary.source === "ledger" && c?.of === 0 ? 0 : null),
    costComplete: summary.source === "ledger" && c !== undefined && c.reported === c.of,
    interventions: summary.interventions.count ?? null,
    wallMs: summary.wall.totalMs ?? null,
    runningMs: summary.wall.runningMs ?? null,
    since: summary.since ?? null,
  };
}
