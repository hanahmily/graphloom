// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { interruptedNextTick, jitterMs, nextDue, nextTickAfter, retickPlan } from "./schedule.js";

const every = (everyMs: number) => ({ everyMs });
const HOUR = 3_600_000;
const T0 = "2026-11-30T10:00:00.000Z";
const at = (ms: number) => new Date(Date.parse(T0) + ms);

describe("jitterMs", () => {
  it.each([
    [HOUR, 0, 0],
    [HOUR, 0.5, 150_000],
    [HOUR, 0.999999, 299_999],
    [24 * HOUR, 0.5, 150_000],
    [60_000, 0.5, 3_000],
    [HOUR, -1, 0],
    [HOUR, 7, 299_999],
    [HOUR, Number.NaN, 0],
  ])("every %i, random %f gives %i", (ms, random, expected) => { expect(jitterMs(ms, random)).toBe(expected); });
});

describe("nextTickAfter", () => {
  it("is the start plus the interval plus the jitter", () => {
    expect(nextTickAfter(every(HOUR), T0, () => 0.5)).toBe("2026-11-30T11:02:30.000Z");
  });
});

describe("nextDue", () => {
  const never = () => { throw new Error("random must not be asked"); };
  it("a disabled loop is never due", () => {
    expect(nextDue(every(HOUR), { enabled: false, lastTickStartedAt: T0 }, at(10 * HOUR), () => 0)).toEqual({ due: false });
  });
  it("a never-ticked enabled loop is due now", () => {
    expect(nextDue(every(HOUR), { enabled: true }, at(0), never)).toEqual({ due: true, at: T0 });
  });
  it("is not due before start + every + jitter and due at it", () => {
    const control = { enabled: true, lastTickStartedAt: T0 };
    expect(nextDue(every(HOUR), control, at(HOUR + 149_999), () => 0.5)).toEqual({ due: false, at: "2026-11-30T11:02:30.000Z" });
    expect(nextDue(every(HOUR), control, at(HOUR + 150_000), () => 0.5)).toEqual({ due: true, at: "2026-11-30T11:02:30.000Z" });
  });
  it("uses the persisted next time and does not ask for randomness", () => {
    const control = { enabled: true, lastTickStartedAt: T0, nextTickAt: "2026-11-30T10:30:00.000Z" };
    expect(nextDue(every(HOUR), control, at(29 * 60_000), never).due).toBe(false);
    expect(nextDue(every(HOUR), control, at(30 * 60_000), never).due).toBe(true);
  });
  it("a loop overdue after downtime is due once, and rescheduling from that tick's start is one interval ahead (no burst)", () => {
    const control = { enabled: true, lastTickStartedAt: T0, nextTickAt: "2026-11-30T11:00:00.000Z" };
    const now = at(30 * HOUR);
    expect(nextDue(every(HOUR), control, now, never).due).toBe(true);
    const next = nextTickAfter(every(HOUR), now.toISOString(), () => 0);
    expect(nextDue(every(HOUR), { enabled: true, lastTickStartedAt: now.toISOString(), nextTickAt: next }, now, never).due).toBe(false);
    expect(Date.parse(next) - now.getTime()).toBe(HOUR);
  });
  it("deferredUntil suppresses ticks before it and releases them at it", () => {
    const control = { enabled: true, lastTickStartedAt: T0, nextTickAt: "2026-11-30T11:00:00.000Z", deferredUntil: "2026-11-30T12:00:00.000Z" };
    expect(nextDue(every(HOUR), control, at(HOUR + 1), never)).toEqual({ due: false, at: "2026-11-30T12:00:00.000Z" });
    expect(nextDue(every(HOUR), control, at(2 * HOUR), never).due).toBe(true);
  });
  it("a deferral earlier than the next time changes nothing; one on a never-ticked loop holds it", () => {
    expect(nextDue(every(HOUR), { enabled: true, lastTickStartedAt: T0, nextTickAt: "2026-11-30T11:00:00.000Z", deferredUntil: "2026-11-30T10:10:00.000Z" }, at(30 * 60_000), never).due).toBe(false);
    expect(nextDue(every(HOUR), { enabled: true, deferredUntil: "2026-11-30T10:10:00.000Z" }, at(0), never).due).toBe(false);
  });
  it("an unparseable stored time is treated as absent", () => {
    expect(nextDue(every(HOUR), { enabled: true, lastTickStartedAt: T0, nextTickAt: "garbage" }, at(HOUR), () => 0).due).toBe(true);
  });
  it("a stored next time far past any schedule (the clock went backwards) is due now", () => {
    const far = { enabled: true, lastTickStartedAt: at(HOUR).toISOString(), nextTickAt: at(3 * HOUR).toISOString() };
    expect(nextDue(every(HOUR), far, at(0), never).due).toBe(true);
    expect(nextDue(every(HOUR), { enabled: true, lastTickStartedAt: at(10 * HOUR).toISOString() }, at(0), () => 0).due).toBe(true);
    const near = { enabled: true, lastTickStartedAt: T0, nextTickAt: at(HOUR + 60_000).toISOString() };
    expect(nextDue(every(HOUR), near, at(0), never).due).toBe(false);
  });
});

describe("interruptedNextTick", () => {
  it("is a minute after the cut-off tick's start, or the loop's own retick.after, and never later than the schedule's time", () => {
    const next = at(3_600_000).toISOString();
    expect(interruptedNextTick({}, T0, next)).toBe(at(60_000).toISOString());
    expect(interruptedNextTick({}, T0, undefined)).toBe(at(60_000).toISOString());
    expect(interruptedNextTick({ retick: { on: ["merged"], after: "5m", afterMs: 300_000 } }, T0, next)).toBe(at(300_000).toISOString());
    expect(interruptedNextTick({}, T0, at(30_000).toISOString())).toBe(at(30_000).toISOString());
  });
});

describe("retickPlan", () => {
  const definition = { retick: { on: ["merged"], after: "1m", afterMs: 60_000 } };
  const merged = (key: string) => ({ key, outcome: "succeeded (merged)", bad: false });
  const next = new Date(Date.parse(T0) + HOUR).toISOString();

  it("moves the next tick to `after` past the last tick's start, never before now", () => {
    expect(retickPlan(definition, [merged("a")], new Set(), { lastTickStartedAt: T0 }, next, at(10_000))).toEqual({ keys: ["a"], at: at(60_000).toISOString() });
    expect(retickPlan(definition, [merged("a")], new Set(), { lastTickStartedAt: T0 }, next, at(600_000))).toEqual({ keys: ["a"], at: at(600_000).toISOString() });
    expect(retickPlan(definition, [merged("a")], new Set(), {}, next, at(5_000))).toEqual({ keys: ["a"], at: at(5_000).toISOString() });
  });
  it("matches an archived run, and answers each ended run once", () => {
    expect(retickPlan(definition, [{ key: "a", outcome: "succeeded (merged) (archived)", bad: false }], new Set(), { lastTickStartedAt: T0 }, next, at(0))?.keys).toEqual(["a"]);
    expect(retickPlan(definition, [merged("a")], new Set(["a"]), { lastTickStartedAt: T0 }, next, at(0))).toBeUndefined();
    expect(retickPlan(definition, [merged("a"), merged("b")], new Set(["a"]), { lastTickStartedAt: T0 }, next, at(0))?.keys).toEqual(["b"]);
  });
  it("does nothing for another outcome, a bad one, a loop without retick, or a next tick already sooner", () => {
    for (const outcome of ["succeeded", "succeeded (skipped)", "failed", "blocked", "archived"]) {
      expect(retickPlan(definition, [{ key: "a", outcome, bad: outcome === "failed" || outcome === "blocked" }], new Set(), {}, next, at(0))).toBeUndefined();
    }
    expect(retickPlan({}, [merged("a")], new Set(), {}, next, at(0))).toBeUndefined();
    // Already due sooner than the extra tick: the keys are remembered, the time is left alone.
    expect(retickPlan(definition, [merged("a")], new Set(), { lastTickStartedAt: T0 }, at(30_000).toISOString(), at(10_000))).toEqual({ keys: ["a"], at: undefined });
  });
});
