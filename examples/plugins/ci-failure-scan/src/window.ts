// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { HOUR_MS } from "./constants.js";

/**
 * A window is a half-open UTC interval aligned to the hour (docs/design-ci-failure-graph.md §2.1). Its key is
 * `window:<yyyy-mm-ddThhZ>`, the window's start: the hub's subject, the run's request and the ledger's directory name.
 */
export interface Window {
  key: string;
  /** `yyyy-mm-ddThhZ`, the key without its prefix. */
  name: string;
  startMs: number;
  endMs: number;
  start: string;
  end: string;
}

const NAME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})Z$/;
const ISO = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?Z$/;

/** The instant an ISO UTC time names, in milliseconds, or undefined (a date that does not exist is not one). */
export function instantMs(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const parts = ISO.exec(value);
  const ms = Date.parse(value);
  if (parts === null || !Number.isFinite(ms)) return undefined;
  return new Date(ms).toISOString().slice(0, 10) === `${parts[1]}-${parts[2]}-${parts[3]}` ? ms : undefined;
}

/** `2026-12-28T14Z` for the hour that starts at `ms` (which must be on the hour). */
export const nameOf = (ms: number): string => `${new Date(ms).toISOString().slice(0, 13)}Z`;

export function windowAt(startMs: number): Window {
  const name = nameOf(startMs);
  return { key: `window:${name}`, name, startMs, endMs: startMs + HOUR_MS, start: new Date(startMs).toISOString().replace(".000Z", "Z"), end: new Date(startMs + HOUR_MS).toISOString().replace(".000Z", "Z") };
}

/** The window a name (`2026-12-28T14Z`) or key (`window:2026-12-28T14Z`) means, or undefined. */
export function parseWindow(text: string): Window | undefined {
  const name = text.startsWith("window:") ? text.slice("window:".length) : text;
  const parts = NAME.exec(name);
  if (parts === null) return undefined;
  const ms = instantMs(`${parts[1]}-${parts[2]}-${parts[3]}T${parts[4]}:00:00Z`);
  return ms === undefined ? undefined : windowAt(ms);
}

/** The window a task's request names: the first `window:<name>` in it. */
export function windowOfRequest(request: string | undefined): Window | undefined {
  const found = /window:(\d{4}-\d{2}-\d{2}T\d{2}Z)/.exec(request ?? "");
  return found === null ? undefined : parseWindow(found[1]!);
}

/**
 * The windows a tick offers (§2.2): the last `maxWindows` full windows whose end plus `settleMinutes` is not after `now`,
 * oldest first. Pure; `now` is the only clock. Nothing older is offered, however long the loop was down.
 */
export function candidateWindows(nowMs: number, maxWindows: number, settleMinutes: number): Window[] {
  const lastEnd = Math.floor((nowMs - settleMinutes * 60_000) / HOUR_MS) * HOUR_MS;
  const out: Window[] = [];
  for (let i = maxWindows - 1; i >= 0; i -= 1) out.push(windowAt(lastEnd - (i + 1) * HOUR_MS));
  return out;
}

/** Whether a job that completed at `completedMs` belongs to the window: a failure belongs to the window its failing job completed in. */
export const inWindow = (w: Window, completedMs: number): boolean => completedMs >= w.startMs && completedMs < w.endMs;

/** The hourly windows from `fromMs` up to (not including) the window `w`, oldest first. */
export function windowsBefore(w: Window, hours: number): Window[] {
  return Array.from({ length: hours }, (_, i) => windowAt(w.startMs - (hours - i) * HOUR_MS));
}
