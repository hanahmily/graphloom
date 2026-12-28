// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { checkTaskRequestTemplate, TaskRequestError } from "./task-request.js";

/** `maxStartsPerDay` is optional: a loop that omits it has no daily cap (its starts are bounded by the other two). */
export interface LoopLimits { maxStartsPerTick: number; maxLiveRuns: number; maxStartsPerDay?: number; maxLivePerGroup?: number }

/** How a tick turns a candidate into a submission's task: the request text and the grants the task carries. */
export interface LoopTask {
  /** 1 to 2000 characters; `{key}` and `{args}` are replaced, `{{` and `}}` are literal braces, no control character (newline included) and no other brace is allowed; see expandTaskRequest. */
  request: string;
  grants?: { sourceRepair?: boolean; validatorSubstitution?: boolean };
  /**
   * The toolchains every task of the loop declares, name to exact version or `from:<file>` (the version read from that repository
   * file at each run's base commit), the shape a task file's `toolchains:` block has once parsed (docs/design-toolchains.md).
   * Never a directory or a range; the hub resolves them against the operator's toolchains config.
   */
  toolchains?: Record<string, string>;
  /**
   * Where each run's base commit comes from (docs/design-run-hub.md §3.5): absent or `remote`, the repository's remote
   * fetched at the start and its default branch's head; `local`, the clone's checked-out HEAD. Written to the task as
   * `baseSource: local` only when set.
   */
  baseSource?: "remote" | "local";
}

/**
 * Run again soon after a run of the loop ends with one of these outcomes (docs/design-loop.md section 6.2): the plugin's outcome
 * label of a succeeded run (`merged`), `after` apart from the loop's last tick at the earliest. The loop's own limits and its
 * outcome scan still bound it: one extra tick per batch of ended runs, since the tick records what it saw.
 */
export interface LoopRetick {
  /** Outcome labels (1 to 8, each 1 to 64 characters from [A-Za-z0-9._-]) of a succeeded run. */
  on: string[];
  /** The least time between the last tick's start and the extra tick, as written ("1m") and in milliseconds. */
  after: string;
  afterMs: number;
}

export interface LoopDefinition {
  name: string;
  /** The interval as written ("15m") and in milliseconds. */
  every: string;
  everyMs: number;
  graph: string;
  profile: string;
  sink: "hub";
  limits: LoopLimits;
  version?: string;
  repo?: string;
  task?: LoopTask;
  retick?: LoopRetick;
  /**
   * What a run that becomes `blocked` does to the loop (docs/design-loop.md section 8.1). `loop` (the default, and what a file
   * that does not say gets): the first bad outcome holds the whole loop until the operator has looked. `subject`: a blocked run
   * stops only its own subject, which is skipped until the operator resolves the run; the other subjects start normally. A run
   * that ends `failed`, or is canceled while it was not blocked, holds the loop either way; under `subject` an operator's cancel
   * of a run that was blocked resolves its subject and holds nothing.
   */
  hold?: LoopHoldMode;
}

export type LoopHoldMode = "loop" | "subject";

export class LoopDefinitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LoopDefinitionError";
  }
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PROFILE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const EVERY = /^([1-9][0-9]{0,6})([smhd])$/;
const UNIT_MS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
/** setTimeout's largest delay is 2^31-1 ms (about 24.8 days); an interval must stay below it. */
const MIN_EVERY_MS = 60_000;
const MAX_EVERY_MS = 2_147_483_647;
const TOP = ["name", "every", "graph", "profile", "sink", "limits", "version", "repo", "task", "retick", "hold"];
const RETICK = ["on", "after"];
const OUTCOME_LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const MAX_RETICK_OUTCOMES = 8;
const TASK = ["request", "grants", "toolchains", "baseSource"];
/** The same name and version rules as a task file's toolchains block (the controller's TOOLCHAIN_NAME and TOOLCHAIN_VERSION; a test keeps them equal). */
export const TOOLCHAIN_NAME = /^[a-z][a-z0-9-]{0,31}$/;
export const TOOLCHAIN_VERSION = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/;
/** A version read from a repository file, `from:<relative path>` (the SDK's TOOLCHAIN_FROM; a test keeps them equal). */
export const TOOLCHAIN_FROM = /^from:(?!\.\.?(?:\/|$))[A-Za-z0-9._-]+(?:\/(?!\.\.?(?:\/|$))[A-Za-z0-9._-]+)*$/;
export const MAX_TOOLCHAIN_FROM = 200;
export const MAX_TOOLCHAINS = 8;
const GRANTS = ["sourceRepair", "validatorSubstitution"];
export const MAX_REQUEST_CHARS = 2000;
const LIMITS = ["maxStartsPerTick", "maxLiveRuns", "maxStartsPerDay", "maxLivePerGroup"];

function fail(rule: string): never {
  throw new LoopDefinitionError(`loop definition: ${rule}`);
}

function text(value: Record<string, unknown>, field: string): string {
  const v = value[field];
  if (typeof v !== "string" || v.trim() === "") fail(`${field} must be a non-empty string`);
  return v;
}

function count(value: Record<string, unknown>, field: string, fallback?: number): number {
  const v = value[field];
  if (v === undefined && fallback !== undefined) return fallback;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1) fail(`limits.${field} must be a positive integer`);
  return v;
}

function parseTask(value: unknown): LoopTask {
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail("task must be an object");
  const t = value as Record<string, unknown>;
  for (const key of Object.keys(t)) if (!TASK.includes(key)) fail(`unknown task property ${JSON.stringify(key)}`);
  const request = t.request;
  if (typeof request !== "string" || request.trim() === "") fail("task.request must be a non-empty string");
  const text = request as string;
  if (text.length > MAX_REQUEST_CHARS) fail(`task.request must be at most ${MAX_REQUEST_CHARS} characters`);
  try { checkTaskRequestTemplate(text); }
  catch (error) { if (error instanceof TaskRequestError) fail(error.message); throw error; }
  const task: LoopTask = { request: text };
  if (t.grants !== undefined) {
    const g = t.grants;
    if (g === null || typeof g !== "object" || Array.isArray(g)) fail("task.grants must be an object");
    const grants: NonNullable<LoopTask["grants"]> = {};
    for (const [key, flag] of Object.entries(g as Record<string, unknown>)) {
      if (!GRANTS.includes(key)) fail(`unknown task.grants property ${JSON.stringify(key)}`);
      if (typeof flag !== "boolean") fail(`task.grants.${key} must be a boolean`);
      grants[key as keyof typeof grants] = flag as boolean;
    }
    task.grants = grants;
  }
  if (t.toolchains !== undefined) {
    const v = t.toolchains;
    if (v === null || typeof v !== "object" || Array.isArray(v)) fail("task.toolchains must be an object of toolchain name to exact version");
    const entries = Object.entries(v as Record<string, unknown>);
    if (entries.length === 0) fail("task.toolchains names none; list each as \"go\": \"1.27.4\", or remove it");
    if (entries.length > MAX_TOOLCHAINS) fail(`task.toolchains names more than ${MAX_TOOLCHAINS} toolchains`);
    const toolchains: Record<string, string> = {};
    for (const [name, version] of entries) {
      if (!TOOLCHAIN_NAME.test(name)) fail(`task.toolchains: ${JSON.stringify(name)} is not a toolchain name (lower-case letters, digits and -)`);
      if (typeof version !== "string") fail(`task.toolchains.${name} must be a string, an exact version such as "1.27.4" or "from:go.mod"`);
      const v = version as string;
      if (!TOOLCHAIN_VERSION.test(v) && !(v.length <= MAX_TOOLCHAIN_FROM && TOOLCHAIN_FROM.test(v))) {
        fail(`task.toolchains.${name}: ${JSON.stringify(version)} is not an exact version such as "1.27.4" (no range, no path), nor "from:<file>" naming a repository file such as "from:go.mod"`);
      }
      toolchains[name] = version as string;
    }
    task.toolchains = toolchains;
  }
  if (t.baseSource !== undefined) {
    if (t.baseSource !== "remote" && t.baseSource !== "local") fail("task.baseSource must be \"remote\" or \"local\"");
    task.baseSource = t.baseSource;
  }
  return task;
}

function parseRetick(value: unknown, everyMs: number): LoopRetick {
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail("retick must be an object");
  const r = value as Record<string, unknown>;
  for (const key of Object.keys(r)) if (!RETICK.includes(key)) fail(`unknown retick property ${JSON.stringify(key)}`);
  const on = r.on;
  if (!Array.isArray(on) || on.length < 1 || on.length > MAX_RETICK_OUTCOMES) fail(`retick.on must list 1 to ${MAX_RETICK_OUTCOMES} outcome labels`);
  const labels: string[] = [];
  for (const label of on as unknown[]) {
    if (typeof label !== "string" || !OUTCOME_LABEL.test(label)) fail("retick.on: each outcome label is 1 to 64 characters from [A-Za-z0-9._-], starting alphanumeric");
    if (!labels.includes(label as string)) labels.push(label as string);
  }
  const after = r.after === undefined ? "1m" : r.after;
  const match = typeof after === "string" ? EVERY.exec(after) : null;
  if (!match) fail('retick.after must be a positive count and a unit s, m, h or d, such as "1m"');
  const afterMs = Number(match![1]) * UNIT_MS[match![2] as keyof typeof UNIT_MS];
  if (afterMs < MIN_EVERY_MS || afterMs > everyMs) fail("retick.after must be at least 1m and at most the loop's interval");
  return { on: labels, after: after as string, afterMs };
}

/** Validate a parsed loop definition (from YAML or JSON); pure. */
export function parseLoopDefinition(value: unknown): LoopDefinition {
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail("must be an object");
  const o = value as Record<string, unknown>;
  for (const key of Object.keys(o)) if (!TOP.includes(key)) fail(`unknown property ${JSON.stringify(key)}`);
  const name = text(o, "name");
  if (!NAME.test(name)) fail("name must be 1 to 64 characters from [A-Za-z0-9._-], starting alphanumeric");
  const every = text(o, "every");
  const match = EVERY.exec(every);
  if (!match) fail('every must be a positive count and a unit s, m, h or d, such as "15m"');
  const everyMs = Number(match![1]) * UNIT_MS[match![2] as keyof typeof UNIT_MS];
  if (everyMs < MIN_EVERY_MS || everyMs > MAX_EVERY_MS) fail("every must be between 1m and 24d (the timer limit of 2^31-1 ms)");
  const graph = text(o, "graph");
  if (!NAME.test(graph)) fail("graph must be a graph id");
  const profile = text(o, "profile");
  if (!PROFILE.test(profile)) fail("profile must be a plain profile name: 1 to 64 characters from [A-Za-z0-9_-], starting alphanumeric, with no dot or extension");
  if (o.sink !== "hub") fail('sink must be "hub"');
  const rawLimits = o.limits;
  if (rawLimits === null || typeof rawLimits !== "object" || Array.isArray(rawLimits)) fail("limits must be an object");
  const l = rawLimits as Record<string, unknown>;
  for (const key of Object.keys(l)) if (!LIMITS.includes(key)) fail(`unknown limits property ${JSON.stringify(key)}`);
  const definition: LoopDefinition = {
    name,
    every,
    everyMs,
    graph,
    profile,
    sink: "hub",
    limits: {
      maxStartsPerTick: count(l, "maxStartsPerTick", 1),
      maxLiveRuns: count(l, "maxLiveRuns"),
    },
  };
  if (l.maxStartsPerDay !== undefined) definition.limits.maxStartsPerDay = count(l, "maxStartsPerDay");
  if (l.maxLivePerGroup !== undefined) definition.limits.maxLivePerGroup = count(l, "maxLivePerGroup");
  if (o.version !== undefined) definition.version = text(o, "version");
  if (o.repo !== undefined) definition.repo = text(o, "repo");
  if (o.task !== undefined) definition.task = parseTask(o.task);
  if (o.retick !== undefined) definition.retick = parseRetick(o.retick, everyMs);
  if (o.hold !== undefined) {
    if (o.hold !== "loop" && o.hold !== "subject") fail('hold must be "loop" (a blocked run holds the whole loop, the default) or "subject" (it stops only its own subject)');
    definition.hold = o.hold;
  }
  return definition;
}
