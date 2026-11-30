// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { checkTaskRequestTemplate, TaskRequestError } from "./task-request.js";

export interface LoopLimits { maxStartsPerTick: number; maxLiveRuns: number; maxStartsPerDay: number }

/** How a tick turns a candidate into a submission's task: the request text and the grants the task carries. */
export interface LoopTask {
  /** 1 to 2000 characters; `{key}` and `{args}` are replaced, `{{` and `}}` are literal braces, no control character (newline included) and no other brace is allowed; see expandTaskRequest. */
  request: string;
  grants?: { sourceRepair?: boolean; validatorSubstitution?: boolean };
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
}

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
const TOP = ["name", "every", "graph", "profile", "sink", "limits", "version", "repo", "task"];
const TASK = ["request", "grants"];
const GRANTS = ["sourceRepair", "validatorSubstitution"];
export const MAX_REQUEST_CHARS = 2000;
const LIMITS = ["maxStartsPerTick", "maxLiveRuns", "maxStartsPerDay"];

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
  return task;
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
      maxStartsPerDay: count(l, "maxStartsPerDay"),
    },
  };
  if (o.version !== undefined) definition.version = text(o, "version");
  if (o.repo !== undefined) definition.repo = text(o, "repo");
  if (o.task !== undefined) definition.task = parseTask(o.task);
  return definition;
}
