// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { bookIntervention, bookJobUsage, bookRunClock, bookSupervisorTurn, freshRunCost, hubRunCost, runCostSummary } from "./run-cost.js";
import type { DurableRunState } from "./state.js";

const T0 = Date.parse("2026-12-01T00:00:00.000Z");
const at = (minutes: number) => new Date(T0 + minutes * 60_000);
const iso = (minutes: number) => at(minutes).toISOString();

/** A run kept with both ledgers since intake, at `T0`. */
function run(over: Partial<DurableRunState> = {}): DurableRunState {
  return {
    runId: "r1",
    status: "running",
    generation: 1,
    stateRevision: 0,
    activeVersion: "g@1",
    budgets: { activeMs: 14_400_000, waitMs: 3_600_000 },
    budgetUsage: { used: {}, saved: { activeMs: 14_400_000, waitMs: 3_600_000 }, since: "intake" },
    runCost: freshRunCost(),
    intake: { budgets: { activeMs: 14_400_000, waitMs: 3_600_000 } },
    versionHistory: [{ activeVersion: "g@1", generation: 1, reason: "intake", at: iso(0) }],
    ...over,
  } as unknown as DurableRunState;
}

const claude = { inputTokens: 1_000, outputTokens: 200, cacheReadTokens: 50_000, cacheWriteTokens: 3_000, costUsd: 0.4 };
const codex = { inputTokens: 2_000, outputTokens: 300, cacheReadTokens: 10_000, cacheWriteTokens: 0 };

describe("the run's cost ledger", () => {
  it("sums agent jobs across harnesses, counting those that reported no usage, and reports cost only where a harness did", () => {
    let state = run();
    state = bookJobUsage(state, { kind: "agent" }, claude); // Claude Code: tokens and cost
    state = bookJobUsage(state, { kind: "agent" }, codex); // Codex: tokens, no cost
    state = bookJobUsage(state, { kind: "agent" }, undefined); // Pi: nothing reported
    state = bookJobUsage(state, { kind: "agent" }, { inputTokens: -1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }); // malformed: not usage
    state = bookJobUsage(state, { kind: "command" }, undefined); // a command job is not an agent job
    expect(state.runCost!.jobs).toEqual({ count: 4, withUsage: 2, withCost: 1, inputTokens: 3_000, outputTokens: 500, cacheReadTokens: 60_000, cacheWriteTokens: 3_000, costUsd: 0.4 });
    const cost = runCostSummary(state, at(10));
    expect(cost.tokens.exactness).toBe("lower bound");
    expect(cost.tokens.jobs).toEqual({ inputTokens: 3_000, outputTokens: 500, cacheReadTokens: 60_000, cacheWriteTokens: 3_000, total: 66_500 });
    expect(cost.coverage).toEqual({ jobs: { ran: 4, reported: 2 }, supervisorTurns: { ran: 0, reported: 0 } });
    expect(cost.cost).toEqual({ costUsd: 0.4, reported: 1, of: 4, jobs: { costUsd: 0.4, reported: 1, of: 4 }, supervisor: { reported: 0, of: 0 } });
  });

  it("adds the supervisor's turns to the jobs', as a total and split", () => {
    let state = bookJobUsage(run(), { kind: "agent" }, claude);
    state = bookSupervisorTurn(state, { inputTokens: 500, outputTokens: 50, cacheReadTokens: 4_000, costUsd: 0.1 });
    state = bookSupervisorTurn(state, undefined); // Pi reports none
    const cost = runCostSummary(state, at(1));
    expect(cost.tokens.supervisor).toEqual({ inputTokens: 500, outputTokens: 50, cacheReadTokens: 4_000, cacheWriteTokens: 0, total: 4_550 });
    expect(cost.tokens.total).toEqual({ inputTokens: 1_500, outputTokens: 250, cacheReadTokens: 54_000, cacheWriteTokens: 3_000, total: 58_750 });
    expect(cost.coverage!.supervisorTurns).toEqual({ ran: 2, reported: 1 });
    expect(cost.cost).toMatchObject({ reported: 2, of: 3, supervisor: { costUsd: 0.1, reported: 1, of: 2 } });
    expect(cost.cost!.costUsd).toBeCloseTo(0.5);
    // Every execution reported usage: exact.
    const whole = runCostSummary(bookSupervisorTurn(bookJobUsage(run(), { kind: "agent" }, codex), { inputTokens: 1, outputTokens: 1 }), at(1));
    expect(whole.tokens.exactness).toBe("exact");
    expect(hubRunCost(whole)).toMatchObject({ tokens: { input: 2_001, output: 301, cacheRead: 10_000, cacheWrite: 0, total: 12_302 }, tokensComplete: true, costUsd: null, costComplete: false, since: "intake" });
  });

  it("splits wall time into running, waiting on a clock and not running", () => {
    // Ran 90 minutes (the active clock) and waited 20 on a usage-limit reset; stopped at minute 240.
    const stopped = run({
      status: "succeeded",
      budgets: { activeMs: 14_400_000 - 90 * 60_000, waitMs: 3_600_000 - 20 * 60_000 },
      runCost: { ...freshRunCost(), stoppedAt: iso(240) },
      versionHistory: [
        { activeVersion: "g@1", generation: 1, reason: "intake", at: iso(0) },
        { activeVersion: "g@1", generation: 2, reason: "resume", at: iso(180) },
      ],
    } as Partial<DurableRunState>);
    const wall = runCostSummary(stopped, at(999)).wall;
    expect(wall).toEqual({ from: iso(0), to: iso(240), totalMs: 240 * 60_000, runningMs: 90 * 60_000, clockWaitMs: 20 * 60_000, notRunningMs: 130 * 60_000, exactness: "exact" });
    // While it runs, the active clock is booked as the controller saves: running is what is booked so far,
    // a lower bound, and the rest is not yet known to be time it did not run.
    const running = runCostSummary({ ...stopped, status: "running", runCost: freshRunCost() }, at(200)).wall;
    expect(running).toEqual({ from: iso(0), to: iso(200), totalMs: 200 * 60_000, runningMs: 90 * 60_000, clockWaitMs: 20 * 60_000, exactness: "lower bound" });
  });

  it("counts interventions: what each resume carried, and an operator stop once per stop", () => {
    let state = bookIntervention(run({ status: "stopped" }), ["answer", "recheck"]);
    state = bookIntervention(state, ["resume"]);
    state = bookIntervention(state, []);
    expect(state.runCost!.interventions).toEqual({ count: 2, byKind: { answer: 1, recheck: 1, resume: 1 } });
    // The first save of an operator's stop records when it stopped and counts it; saving it again does not.
    const operatorStop = { ...run(), status: "stopped", stopReason: "operator stop" } as DurableRunState;
    const once = bookRunClock(operatorStop, at(30));
    expect(once.runCost).toMatchObject({ stoppedAt: iso(30), interventions: { count: 1, byKind: { stop: 1 } } });
    const again = bookRunClock(once, at(40));
    expect(again.runCost).toEqual(once.runCost);
    // Running again clears the stop; a stop for any other reason is not the operator's.
    const resumed = bookRunClock({ ...again, status: "running", generation: 2 }, at(50));
    expect(resumed.runCost!.stoppedAt).toBeUndefined();
    // A caller still holding the earlier stop's ledger (a resume that saved running, then stopped again before
    // reloading) has its new stop dated afresh: the resume bumped the generation.
    const stale = bookRunClock({ ...again, generation: 2, stopReason: "pin mismatch" }, at(55));
    expect(stale.runCost).toMatchObject({ stoppedAt: iso(55), stoppedGeneration: 2, interventions: { count: 1 } });
    const failed = bookRunClock({ ...resumed, status: "stopped", stopReason: "job failed: x" }, at(60));
    expect(bookRunClock(failed, at(70)).runCost!.stoppedAt).toBe(iso(60));
    expect(failed.runCost).toMatchObject({ stoppedAt: iso(60), interventions: { count: 1 } });
    expect(runCostSummary(failed, at(61)).interventions).toEqual({ count: 1, byKind: { stop: 1 }, resumes: 0, exactness: "exact" });
  });

  it("reports a run that predates the ledger as unknown, not zero, and one that began it mid-run as a lower bound since then", () => {
    const { runCost: _none, budgetUsage: _legacy, ...rest } = run({
      status: "succeeded",
      outcome: { label: "delivered", summary: "done", delivery: { branch: "fix/1", commit: "a".repeat(40) } },
      versionHistory: [
        { activeVersion: "g@1", generation: 1, reason: "intake", at: iso(0) },
        { activeVersion: "g@1", generation: 2, reason: "resume", at: iso(60) },
      ],
    } as Partial<DurableRunState>);
    void _none;
    void _legacy;
    const old = rest as DurableRunState;
    const cost = runCostSummary(old, at(500));
    expect(cost.source).toBe("none");
    expect(cost.tokens).toEqual({ exactness: "unknown" });
    expect(cost.coverage).toBeUndefined();
    expect(cost.cost).toBeUndefined();
    expect(cost.interventions).toEqual({ byKind: {}, resumes: 1, exactness: "unknown" });
    // Its end is the latest time it recorded, an estimate.
    expect(cost.wall).toMatchObject({ totalMs: 60 * 60_000, exactness: "estimate" });
    expect(cost.outcome).toEqual({ status: "succeeded", label: "delivered", summary: "done", delivery: { branch: "fix/1", commit: "a".repeat(40) } });
    expect(hubRunCost(cost)).toEqual({ tokens: null, tokensComplete: false, costUsd: null, costComplete: false, interventions: null, wallMs: 60 * 60_000, runningMs: 0, since: null });
    // Saving it books nothing new: a ledger starts only with something to book.
    expect(bookRunClock(old, at(501)).runCost).toBeUndefined();

    // Resumed on this release, it books from then on: a lower bound, and the stop it was in is neither dated now nor counted.
    const started = bookIntervention({ ...old, status: "stopped", stopReason: "operator stop" } as DurableRunState, ["resume"], at(600));
    expect(started.runCost).toMatchObject({ since: iso(600), stoppedAt: iso(600), interventions: { count: 1, byKind: { resume: 1 } } });
    expect(bookRunClock(started, at(601)).runCost!.interventions.count).toBe(1);
    const partial = runCostSummary(bookJobUsage({ ...started, status: "running" }, { kind: "agent" }, codex, at(610)), at(620));
    expect(partial).toMatchObject({ source: "partial ledger", since: iso(600), tokens: { exactness: "lower bound" }, interventions: { count: 1, exactness: "lower bound" } });
    expect(hubRunCost(partial)).toMatchObject({ tokensComplete: false, since: iso(600) });
  });

  it("is exactly nothing for a run that made no model call", () => {
    const cost = hubRunCost(runCostSummary(bookJobUsage(run(), { kind: "command" }, undefined), at(5)));
    expect(cost).toMatchObject({ tokens: { total: 0 }, tokensComplete: true, costUsd: 0, costComplete: true, interventions: 0 });
  });
});
