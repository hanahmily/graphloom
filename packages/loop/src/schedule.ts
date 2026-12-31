// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { LoopDefinition } from "./definition.js";
import { succeededLabel } from "./tick.js";

/** The most a tick's start is spread past its interval: 10% of the interval, at most five minutes. */
export const MAX_JITTER_MS = 5 * 60_000;

/** What a schedule needs of a loop's control state; instants are ISO 8601 UTC strings. */
export interface ScheduleControl {
  enabled: boolean;
  /** When the loop's latest scheduled (or live) tick started. */
  lastTickStartedAt?: string;
  /** The persisted next due time; absent, it is computed from `lastTickStartedAt`. */
  nextTickAt?: string;
  /** Scheduled ticks before this instant do not run (a tick's `deferred` outcome). */
  deferredUntil?: string;
}

export interface Due {
  due: boolean;
  /** When the loop is (or was) next due, an ISO instant; absent for a disabled loop. */
  at?: string;
}

/** The spread added to an interval: `random` (in [0, 1)) times min(10% of the interval, five minutes), whole milliseconds. */
export function jitterMs(everyMs: number, random: number): number {
  const r = Number.isFinite(random) ? Math.min(Math.max(random, 0), 0.999999) : 0;
  return Math.floor(r * Math.min(everyMs * 0.1, MAX_JITTER_MS));
}

/** The next tick time after a tick that started at `startedAt`: `startedAt + everyMs + jitter`. */
export function nextTickAfter(definition: Pick<LoopDefinition, "everyMs">, startedAt: string, random: () => number): string {
  return new Date(Date.parse(startedAt) + definition.everyMs + jitterMs(definition.everyMs, random())).toISOString();
}

const instant = (value: string | undefined): number | undefined => {
  if (value === undefined) return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : ms;
};

/**
 * Whether a loop's next scheduled tick is due at `now`. Pure: `random` supplies the jitter, and is only called when no next time
 * is persisted. A disabled loop is never due. A loop that never ticked is due now. A loop overdue after downtime is due once
 * (the caller reschedules from the tick's start, so there is no burst of catch-up ticks). `deferredUntil` holds back a
 * scheduled tick until that instant.
 */
export function nextDue(definition: Pick<LoopDefinition, "everyMs">, control: ScheduleControl, now: Date, random: () => number): Due {
  if (!control.enabled) return { due: false };
  const t = now.getTime();
  const last = instant(control.lastTickStartedAt);
  let at: number;
  if (last === undefined) at = t;
  else {
    // A stored time further ahead than any schedule could put it means the clock went backwards: due now.
    const horizon = t + definition.everyMs + MAX_JITTER_MS;
    const stored = instant(control.nextTickAt);
    at = stored ?? last + definition.everyMs + jitterMs(definition.everyMs, random());
    if (last > horizon || at > horizon) at = t;
  }
  const deferred = instant(control.deferredUntil);
  if (deferred !== undefined && deferred > at) at = deferred;
  return { due: t >= at, at: new Date(at).toISOString() };
}

/** The least time between the start of a tick the hub's stop cut off and the next one, for a loop without its own `retick.after`. */
export const INTERRUPTED_TICK_SPACING_MS = 60_000;

/**
 * Pure: when a loop ticks again after a tick the hub's own stop cut off before it started anything (docs/design-loop.md section
 * 6.1): the minimum spacing of an extra tick (`retick.after`, else a minute) past that tick's start, so however often the hub
 * restarts, ticks come no faster than that; never later than `scheduledAt`, the time the schedule already gave.
 */
export function interruptedNextTick(definition: Pick<LoopDefinition, "retick">, startedAt: string, scheduledAt: string | undefined): string {
  const soon = Date.parse(startedAt) + (definition.retick?.afterMs ?? INTERRUPTED_TICK_SPACING_MS);
  const scheduled = instant(scheduledAt);
  return new Date(scheduled === undefined ? soon : Math.min(soon, scheduled)).toISOString();
}

/**
 * Pure: whether a loop that ended runs with a `retick` outcome ticks again before its schedule says (docs/design-loop.md section
 * 6.2). `settled` are the outcomes the loop's runs reached that no tick has recorded yet (the outcome scan's); `seen` the keys an
 * earlier call already answered, so one ended run asks for at most one extra tick; `currentAt` the loop's next due time. The
 * extra tick is `after` past the last tick's start at the earliest (the minimum spacing), never before `now`, and only when it
 * is sooner than `currentAt`. Returns the new keys to remember and the time to move the next tick to.
 */
export function retickPlan(
  definition: Pick<LoopDefinition, "retick">,
  settled: ReadonlyArray<{ key: string; outcome: string; bad: boolean }>,
  seen: ReadonlySet<string>,
  control: Pick<ScheduleControl, "lastTickStartedAt">,
  currentAt: string | undefined,
  now: Date,
): { keys: string[]; at: string | undefined } | undefined {
  const retick = definition.retick;
  if (retick === undefined) return undefined;
  const keys = settled.filter((o) => {
    const label = o.bad ? undefined : succeededLabel(o.outcome);
    return label !== undefined && retick.on.includes(label) && !seen.has(o.key);
  }).map((o) => o.key);
  if (keys.length === 0) return undefined;
  const last = instant(control.lastTickStartedAt);
  const earliest = Math.max(now.getTime(), last === undefined ? 0 : last + retick.afterMs);
  const current = instant(currentAt);
  return { keys, at: current === undefined || earliest < current ? new Date(earliest).toISOString() : undefined };
}
