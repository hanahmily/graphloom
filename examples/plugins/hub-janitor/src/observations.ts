// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * What the read executors reported, as the plan reads it. Every parser is
 * tolerant of a missing optional field and records a problem for a wrong one;
 * none throws, and none reads a clock. The only "now" the graph has is the
 * `observedAt` of `hub-health`.
 */
import type { EvidenceRecord } from "@graphloom/sdk";
import { DAY_MS, EXECUTOR_PREFIX, MAX_INVENTORY_LIMIT, type ReadOperation } from "./constants.js";
import type { Profile } from "./profile.js";

export type Payload = Record<string, unknown>;

export const isRecord = (v: unknown): v is Payload => v !== null && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** The janitor's own graph id, as the hub lists it. */
export const JANITOR_GRAPH = "hub-janitor";

export type State = "succeeded" | "failed" | "canceled";
export const TERMINAL: readonly State[] = ["succeeded", "canceled", "failed"];

// ---------------------------------------------------------------------------
// Evidence

/** The `hubMaintenance` payload a job's evidence carries, with the stage that produced it. */
export function maintenanceOf(record: EvidenceRecord): { stageId: string | undefined; payload: Payload } | undefined {
  const payload = record.payload;
  if (!isRecord(payload) || !isRecord(payload["hubMaintenance"])) return undefined;
  const producer = payload["producer"];
  const executorId = isRecord(producer) ? text(producer["executorId"]) : undefined;
  // Only this package's executors speak for the host.
  if (executorId !== undefined && !executorId.startsWith(EXECUTOR_PREFIX)) return undefined;
  return { stageId: isRecord(producer) ? text(producer["stageId"]) : undefined, payload: payload["hubMaintenance"] };
}

/** The payloads of `stageId`'s jobs, in the order they were recorded. */
export function stagePayloads(evidence: readonly EvidenceRecord[], stageId: string): Payload[] {
  const out: Payload[] = [];
  for (const record of evidence) {
    const found = maintenanceOf(record);
    if (found !== undefined && found.stageId === stageId) out.push(found.payload);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Time

const ISO = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?Z$/;

/** Milliseconds of an ISO UTC instant as the executors write one, or undefined. */
export function instantMs(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const parts = ISO.exec(value);
  const ms = Date.parse(value);
  if (parts === null || !Number.isFinite(ms)) return undefined;
  return new Date(ms).toISOString().slice(0, 10) === `${parts[1]}-${parts[2]}-${parts[3]}` ? ms : undefined;
}

/** Docker's `CreatedAt` (`2026-11-29 10:15:32 +0000 UTC`), or an ISO instant, in milliseconds. */
export function dockerTimeMs(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const iso = instantMs(value);
  if (iso !== undefined) return iso;
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.\d+)? ([+-])(\d{2})(\d{2})(?: [A-Za-z]+)?$/.exec(value);
  if (m === null) return undefined;
  const ms = Date.parse(`${m[1]}T${m[2]}${m[3]}${m[4]}:${m[5]}`);
  return Number.isFinite(ms) ? ms : undefined;
}

export const isoOf = (ms: number): string => new Date(ms).toISOString();

// ---------------------------------------------------------------------------
// Inventory categories

export type CandidateCategory = "succeeded" | "canceled" | "failed" | "rehearsal" | "janitor" | "purge";
export type LookupCategory = "dockerLive" | "dockerArchived";
export type InventoryCategory = CandidateCategory | LookupCategory;

export const CANDIDATE_CATEGORIES: readonly CandidateCategory[] = ["succeeded", "canceled", "failed", "rehearsal", "janitor", "purge"];
export const LOOKUP_CATEGORIES: readonly LookupCategory[] = ["dockerLive", "dockerArchived"];

export interface CategoryDef {
  id: InventoryCategory;
  scope: "live" | "archived";
  states: readonly State[];
  rehearsal?: boolean;
  graph?: string;
  notGraph?: string;
  /** The age in days a record must exceed; 0 for a lookup, which takes every terminal run. */
  ageDays(profile: Profile): number;
  limit(profile: Profile): number;
  label: string;
}

export const CATEGORIES: Record<InventoryCategory, CategoryDef> = {
  succeeded: { id: "succeeded", scope: "live", states: ["succeeded"], rehearsal: false, notGraph: JANITOR_GRAPH, ageDays: (p) => p.history.archiveSucceededAfterDays, limit: (p) => p.history.maxArchivesPerRun, label: "succeeded runs to archive" },
  canceled: { id: "canceled", scope: "live", states: ["canceled"], rehearsal: false, notGraph: JANITOR_GRAPH, ageDays: (p) => p.history.archiveCanceledAfterDays, limit: (p) => p.history.maxArchivesPerRun, label: "canceled runs to archive" },
  failed: { id: "failed", scope: "live", states: ["failed"], rehearsal: false, ageDays: (p) => p.history.archiveFailedAfterDays, limit: (p) => p.history.maxArchivesPerRun, label: "failed runs to archive" },
  rehearsal: { id: "rehearsal", scope: "live", states: TERMINAL, rehearsal: true, ageDays: (p) => p.history.archiveRehearsalsAfterDays, limit: (p) => p.history.maxArchivesPerRun, label: "rehearsal runs to archive" },
  janitor: { id: "janitor", scope: "live", states: ["succeeded", "canceled"], rehearsal: false, graph: JANITOR_GRAPH, ageDays: (p) => p.history.archiveJanitorRunsAfterDays, limit: (p) => p.history.maxArchivesPerRun, label: "the janitor's own succeeded and canceled runs to archive" },
  purge: { id: "purge", scope: "archived", states: TERMINAL, ageDays: (p) => p.history.purgeAfterDays, limit: (p) => p.history.maxPurgesPerRun, label: "archived runs to purge" },
  dockerLive: { id: "dockerLive", scope: "live", states: TERMINAL, ageDays: () => 0, limit: () => MAX_INVENTORY_LIMIT, label: "terminal runs the hub holds (container lookup)" },
  dockerArchived: { id: "dockerArchived", scope: "archived", states: TERMINAL, ageDays: () => 0, limit: () => MAX_INVENTORY_LIMIT, label: "archived runs (container lookup)" },
};

/** The `before` cutoff a category's inventory is asked for, from the hub's own clock. */
export function cutoffOf(def: CategoryDef, profile: Profile, observedMs: number): string {
  return isoOf(observedMs - def.ageDays(profile) * DAY_MS);
}

/** The run-inventory input for a category. */
export function inventoryInput(def: CategoryDef, profile: Profile, observedMs: number): Payload {
  return {
    scope: def.scope,
    before: cutoffOf(def, profile, observedMs),
    states: [...def.states],
    ...(def.rehearsal !== undefined ? { rehearsal: def.rehearsal } : {}),
    ...(def.graph !== undefined ? { graph: def.graph } : {}),
    ...(def.notGraph !== undefined ? { notGraph: def.notGraph } : {}),
    limit: def.limit(profile),
  };
}

// ---------------------------------------------------------------------------
// Parsed observations

export interface HubObs {
  reachable: boolean;
  problem?: string;
  counts?: Record<string, number>;
  maxConcurrentRuns?: number;
  occupiedSlots?: number;
  warnings: string[];
  errors: Record<string, string>;
}
export interface DockerObs { available: boolean; problem?: string }
export interface DiskObs { ok: boolean; freeBytes?: number; totalBytes?: number; problem?: string }
export interface Container { id: string; run: string; name?: string; createdAt?: string; state?: string }
export interface ContainersObs { available: boolean; problem?: string; items: Container[]; total: number; truncated: boolean }
export interface InventoryEntry { id: string; runId: string; state: string; at: string; graph?: string; rehearsal: boolean; drained: boolean }
export interface InventoryObs {
  reachable: boolean;
  problem?: string;
  scope?: string;
  before?: string;
  windowComplete: boolean;
  entries: InventoryEntry[];
  matched: number;
  returned: number;
  /** The executor cut its list (the limit or its size bound): more remains than the entries show. */
  cut: boolean;
}

export interface Observations {
  observedAt?: string;
  hub: HubObs;
  docker: DockerObs;
  disk: DiskObs;
  containers: ContainersObs;
  inventories: Partial<Record<InventoryCategory, InventoryObs>>;
  /** Things an executor said that could not be read; each is reported as a finding. */
  problems: string[];
}

const clip = (s: string, max = 300): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

export function parseHub(payload: Payload | undefined, problems: string[]): HubObs {
  const hub = payload !== undefined && isRecord(payload["hub"]) ? payload["hub"] : undefined;
  if (hub === undefined || typeof hub["reachable"] !== "boolean") {
    problems.push("hub-health reported no hub.reachable");
    return { reachable: false, problem: "hub-health reported no hub.reachable", warnings: [], errors: {} };
  }
  const errors: Record<string, string> = {};
  if (isRecord(hub["errors"])) for (const [k, v] of Object.entries(hub["errors"])) if (typeof v === "string") errors[k] = clip(v);
  const counts: Record<string, number> = {};
  if (isRecord(hub["counts"])) for (const [k, v] of Object.entries(hub["counts"])) if (num(v) !== undefined) counts[k] = v as number;
  return {
    reachable: hub["reachable"],
    ...(text(hub["problem"]) !== undefined ? { problem: clip(text(hub["problem"])!) } : {}),
    ...(isRecord(hub["counts"]) ? { counts } : {}),
    ...(num(hub["maxConcurrentRuns"]) !== undefined ? { maxConcurrentRuns: num(hub["maxConcurrentRuns"])! } : {}),
    ...(num(hub["occupiedSlots"]) !== undefined ? { occupiedSlots: num(hub["occupiedSlots"])! } : {}),
    warnings: Array.isArray(hub["warnings"]) ? hub["warnings"].filter((w): w is string => typeof w === "string").map((w) => clip(w)) : [],
    errors,
  };
}

export function parseDocker(payload: Payload | undefined, problems: string[]): DockerObs {
  const docker = payload !== undefined && isRecord(payload["docker"]) ? payload["docker"] : undefined;
  if (docker === undefined) {
    problems.push("docker-health reported no docker section");
    return { available: false, problem: "docker-health reported no docker section" };
  }
  const available = docker["daemon"] === true;
  return { available, ...(text(docker["problem"]) !== undefined ? { problem: clip(text(docker["problem"])!) } : {}) };
}

export function parseDisk(payload: Payload | undefined, problems: string[]): DiskObs {
  const disk = payload !== undefined && isRecord(payload["disk"]) ? payload["disk"] : undefined;
  if (disk === undefined || typeof disk["ok"] !== "boolean") {
    problems.push("disk-usage reported no disk section");
    return { ok: false, problem: "disk-usage reported no disk section" };
  }
  return {
    ok: disk["ok"],
    ...(num(disk["freeBytes"]) !== undefined ? { freeBytes: num(disk["freeBytes"])! } : {}),
    ...(num(disk["totalBytes"]) !== undefined ? { totalBytes: num(disk["totalBytes"])! } : {}),
    ...(text(disk["problem"]) !== undefined ? { problem: clip(text(disk["problem"])!) } : {}),
  };
}

export function parseContainers(payload: Payload | undefined, problems: string[]): ContainersObs {
  const docker = payload !== undefined && isRecord(payload["docker"]) ? payload["docker"] : undefined;
  if (payload === undefined || docker === undefined || typeof docker["available"] !== "boolean") {
    problems.push("docker-list reported no docker.available");
    return { available: false, problem: "docker-list reported no docker.available", items: [], total: 0, truncated: false };
  }
  const items: Container[] = [];
  let malformed = 0;
  for (const row of Array.isArray(payload["containers"]) ? payload["containers"] : []) {
    if (!isRecord(row) || typeof row["id"] !== "string" || typeof row["run"] !== "string") {
      malformed += 1;
      continue;
    }
    items.push({
      id: row["id"], run: row["run"],
      ...(text(row["name"]) !== undefined ? { name: text(row["name"])! } : {}),
      ...(text(row["createdAt"]) !== undefined ? { createdAt: text(row["createdAt"])! } : {}),
      ...(text(row["state"]) !== undefined ? { state: text(row["state"])! } : {}),
    });
  }
  if (malformed > 0) problems.push(`docker-list: ${malformed} container row(s) could not be read`);
  const total = num(payload["total"]) ?? items.length;
  return {
    available: docker["available"],
    ...(text(docker["problem"]) !== undefined ? { problem: clip(text(docker["problem"])!) } : {}),
    items,
    total,
    truncated: isRecord(payload["truncated"]) && payload["truncated"]["containers"] !== undefined,
  };
}

export function parseInventory(payload: Payload | undefined, label: string, problems: string[]): InventoryObs {
  const dead = (problem: string): InventoryObs => ({ reachable: false, problem, windowComplete: false, entries: [], matched: 0, returned: 0, cut: false });
  if (payload === undefined) return dead(`${label}: not read`);
  const hub = isRecord(payload["hub"]) ? payload["hub"] : undefined;
  if (hub === undefined || typeof hub["reachable"] !== "boolean") {
    problems.push(`${label}: run-inventory reported no hub.reachable`);
    return dead("run-inventory reported no hub.reachable");
  }
  if (!hub["reachable"] || !Array.isArray(payload["entries"])) {
    return dead(text(hub["problem"]) ?? "the hub did not answer");
  }
  const scope = text(payload["scope"]);
  const entries: InventoryEntry[] = [];
  let malformed = 0;
  for (const row of payload["entries"]) {
    const at = isRecord(row) ? (scope === "archived" ? text(row["archivedAt"]) : text(row["updatedAt"])) : undefined;
    if (!isRecord(row) || typeof row["id"] !== "string" || typeof row["runId"] !== "string" || typeof row["state"] !== "string" || at === undefined || instantMs(at) === undefined) {
      malformed += 1;
      continue;
    }
    entries.push({
      id: row["id"], runId: row["runId"], state: row["state"], at,
      ...(text(row["graph"]) !== undefined ? { graph: text(row["graph"])! } : {}),
      rehearsal: row["rehearsal"] === true,
      // A live row the executor lists is drained; an archived one has no launch.
      drained: row["drained"] !== false,
    });
  }
  if (malformed > 0) problems.push(`${label}: ${malformed} inventory row(s) could not be read`);
  const counts = isRecord(payload["counts"]) ? payload["counts"] : {};
  const matched = num(counts["matched"]) ?? entries.length;
  const returned = num(counts["returned"]) ?? entries.length;
  return {
    reachable: true,
    ...(scope !== undefined ? { scope } : {}),
    ...(text(payload["before"]) !== undefined ? { before: text(payload["before"])! } : {}),
    windowComplete: payload["windowComplete"] === true,
    entries,
    matched,
    returned,
    cut: matched > returned || isRecord(payload["truncated"]),
  };
}

// ---------------------------------------------------------------------------
// The inspect sequence

export type InspectKey = "hub-health" | "docker-health" | "disk-usage" | "docker-list" | InventoryCategory;

export interface InspectStep {
  key: InspectKey;
  operation: ReadOperation;
  input: Payload;
  instruction: string;
}

const BASE_KEYS: readonly InspectKey[] = ["hub-health", "docker-health", "disk-usage", "docker-list"];

const operationOf = (key: InspectKey): ReadOperation => (key === "hub-health" || key === "docker-health" || key === "disk-usage" || key === "docker-list" ? key : "run-inventory");

/**
 * The jobs the inspect stage runs, in order, as far as the payloads so far decide them: the four host probes,
 * then (hub reachable) the six candidate inventories, then (Docker answered with containers) the two lookups
 * that say which containers' runs are terminal. The sequence is a function of the payloads alone, so the
 * validator recomputes it.
 */
export function expectedKeys(payloads: readonly Payload[]): InspectKey[] {
  const keys: InspectKey[] = [...BASE_KEYS];
  if (payloads.length < BASE_KEYS.length) return keys;
  const hub = payloads[0] !== undefined && isRecord(payloads[0]["hub"]) ? payloads[0]["hub"] : undefined;
  if (hub === undefined || hub["reachable"] !== true) return keys;
  keys.push(...CANDIDATE_CATEGORIES);
  const containers = parseContainers(payloads[3], []);
  if (containers.available && containers.total > 0) keys.push(...LOOKUP_CATEGORIES);
  return keys;
}

export type InspectState =
  | { kind: "next"; step: InspectStep }
  | { kind: "done"; keys: InspectKey[] }
  | { kind: "problem"; problem: string };

const INSTRUCTIONS: Record<InspectKey, string> = {
  "hub-health": "Read the hub's health and the hub's own clock",
  "docker-health": "Check that Docker is installed and its daemon answers",
  "disk-usage": "Read the free space where the hub keeps its state",
  "docker-list": "List the GraphLoom-labelled containers",
  succeeded: "List succeeded runs old enough to archive",
  canceled: "List canceled runs old enough to archive",
  failed: "List failed runs old enough to archive",
  rehearsal: "List rehearsal runs old enough to archive",
  janitor: "List the janitor's own runs old enough to archive",
  purge: "List archived runs old enough to purge",
  dockerLive: "List the terminal runs the hub still holds, to match containers to runs",
  dockerArchived: "List archived runs, to match containers to runs",
};

/** What the inspect stage does next, given the payloads its jobs have recorded. */
export function inspectState(profile: Profile, payloads: readonly Payload[]): InspectState {
  const keys = expectedKeys(payloads);
  for (const [i, payload] of payloads.entries()) {
    const key = keys[i];
    if (key === undefined) return { kind: "problem", problem: `${payloads.length} observations recorded, but the inspect stage has only ${keys.length} jobs` };
    if (payload["operation"] !== operationOf(key)) return { kind: "problem", problem: `observation ${i + 1} is ${String(payload["operation"])}, expected ${operationOf(key)} (${key})` };
    if (key === "hub-health" && instantMs(payload["observedAt"]) === undefined) return { kind: "problem", problem: "hub-health reported no usable observedAt" };
  }
  const key = keys[payloads.length];
  if (key === undefined) return { kind: "done", keys };
  const operation = operationOf(key);
  if (operation !== "run-inventory") return { kind: "next", step: { key, operation, input: {}, instruction: INSTRUCTIONS[key] } };
  const observedMs = instantMs(payloads[0]?.["observedAt"]);
  if (observedMs === undefined) return { kind: "problem", problem: "hub-health reported no usable observedAt" };
  return { kind: "next", step: { key, operation, input: inventoryInput(CATEGORIES[key as InventoryCategory], profile, observedMs), instruction: INSTRUCTIONS[key] } };
}

/** The observations a completed (or partial) inspect stage holds. */
export function parseObservations(payloads: readonly Payload[]): Observations {
  const problems: string[] = [];
  const keys = expectedKeys(payloads);
  const byKey = new Map<InspectKey, Payload>();
  for (const [i, payload] of payloads.entries()) {
    const key = keys[i];
    if (key !== undefined && payload["operation"] === operationOf(key)) byKey.set(key, payload);
  }
  const health = byKey.get("hub-health");
  const inventories: Partial<Record<InventoryCategory, InventoryObs>> = {};
  for (const category of [...CANDIDATE_CATEGORIES, ...LOOKUP_CATEGORIES]) {
    const payload = byKey.get(category);
    if (payload !== undefined) inventories[category] = parseInventory(payload, category, problems);
  }
  const observedAt = health !== undefined && instantMs(health["observedAt"]) !== undefined ? (health["observedAt"] as string) : undefined;
  return {
    ...(observedAt !== undefined ? { observedAt } : {}),
    hub: parseHub(health, problems),
    docker: parseDocker(byKey.get("docker-health"), problems),
    disk: parseDisk(byKey.get("disk-usage"), problems),
    containers: parseContainers(byKey.get("docker-list"), problems),
    inventories,
    problems,
  };
}
