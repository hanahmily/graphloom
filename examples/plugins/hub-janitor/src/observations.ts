// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * What the read executors reported, as the plan reads it. Every parser is
 * tolerant of a missing optional field and records a problem for a wrong one;
 * none throws, and none reads a clock. The only "now" the graph has is the
 * `observedAt` of `hub-health`.
 */
import { evidenceOriginOf, type EvidenceRecord } from "@graphloom/sdk";
import {
  DAY_MS, EARLY_MIN_AGE_DAYS, EXECUTOR_PREFIX, HOUR_MS, LOOKUP_FACTOR, MAX_ARCHIVE_PAGES, MAX_INVENTORY_LIMIT, MAX_LOOKUP_BATCH, MAX_PREVIEW_BATCH, MAX_PURGE_PAGES,
  SAFE_RUN_ID, WRITE_OPERATIONS, type ReadOperation,
} from "./constants.js";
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

/**
 * The payloads of `stageId`'s jobs, in the order they were recorded. Only the janitor's own jobs speak for its observations
 * and records: a read or a record the supervisor or an operator ran (the controller's `EvidenceRecord.origin`) is not one of
 * its ordered observations, and counting it makes the evidence not fit the node. A record without an origin (a state from
 * before origins) is kept, as it was read before. A write is a host effect whoever ran it: `loadApplied` asks for every one
 * (`recovery: true`), so an effect outside the plan is never hidden.
 */
export function stagePayloads(evidence: readonly EvidenceRecord[], stageId: string, options: { recovery?: boolean } = {}): Payload[] {
  const out: Payload[] = [];
  for (const record of evidence) {
    if (options.recovery !== true && ["supervisor", "operator"].includes(evidenceOriginOf(record))) continue;
    const found = maintenanceOf(record);
    if (found !== undefined && found.stageId === stageId) out.push(found.payload);
  }
  return out;
}

/** The payloads of the stage's observing read jobs, in order: neither its `record` jobs nor its writes. */
export function observationPayloads(evidence: readonly EvidenceRecord[], stageId: string): Payload[] {
  return stagePayloads(evidence, stageId).filter((p) => p["operation"] !== "record" && !(WRITE_OPERATIONS as readonly string[]).includes(String(p["operation"])));
}

// ---------------------------------------------------------------------------
// Time

const ISO = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?Z$/;

/** Milliseconds of an ISO UTC instant as the executors write one, or undefined. */
export function instantMs(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  if (instants.has(value)) return instants.get(value);
  if (instants.size >= MAX_INSTANTS) instants.clear();
  const ms = parseInstant(value);
  instants.set(value, ms);
  return ms;
}

/** Instants read before: every decision replays the inventories, thousands of rows, from the evidence. */
const instants = new Map<string, number | undefined>();
const MAX_INSTANTS = 20_000;

function parseInstant(value: string): number | undefined {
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

/** The categories a run is archived from; the last of `CANDIDATE_CATEGORIES` is the purge. */
export const ARCHIVE_CATEGORIES: readonly CandidateCategory[] = ["succeeded", "canceled", "failed", "rehearsal", "janitor"];
export const CANDIDATE_CATEGORIES: readonly CandidateCategory[] = ["succeeded", "canceled", "failed", "rehearsal", "janitor", "purge"];

export interface CategoryDef {
  id: CandidateCategory;
  scope: "live" | "archived";
  states: readonly State[];
  rehearsal?: boolean;
  graph?: string;
  notGraph?: string;
  /** The age in days a record must exceed. */
  ageDays(profile: Profile): number;
  /** Most entries one inventory call asks for: for archives the per-run cap, within what one call may ask for, and for the purge inventory the number of candidates previewed. */
  limit(profile: Profile): number;
  label: string;
}

const archiveLimit = (p: Profile): number => Math.min(p.history.maxArchivesPerRun, MAX_INVENTORY_LIMIT);

export const CATEGORIES: Record<CandidateCategory, CategoryDef> = {
  succeeded: { id: "succeeded", scope: "live", states: ["succeeded"], rehearsal: false, notGraph: JANITOR_GRAPH, ageDays: (p) => p.history.archiveSucceededAfterDays, limit: archiveLimit, label: "succeeded runs to archive" },
  canceled: { id: "canceled", scope: "live", states: ["canceled"], rehearsal: false, notGraph: JANITOR_GRAPH, ageDays: (p) => p.history.archiveCanceledAfterDays, limit: archiveLimit, label: "canceled runs to archive" },
  failed: { id: "failed", scope: "live", states: ["failed"], rehearsal: false, ageDays: (p) => p.history.archiveFailedAfterDays, limit: archiveLimit, label: "failed runs to archive" },
  rehearsal: { id: "rehearsal", scope: "live", states: TERMINAL, rehearsal: true, ageDays: (p) => p.history.archiveRehearsalsAfterDays, limit: archiveLimit, label: "rehearsal runs to archive" },
  janitor: { id: "janitor", scope: "live", states: ["succeeded", "canceled"], rehearsal: false, graph: JANITOR_GRAPH, ageDays: (p) => p.history.archiveJanitorRunsAfterDays, limit: archiveLimit, label: "the janitor's own succeeded and canceled runs to archive" },
  purge: { id: "purge", scope: "archived", states: TERMINAL, ageDays: (p) => p.history.purgeAfterDays, limit: (p) => Math.min(previewLimit(p), MAX_INVENTORY_LIMIT), label: "archived runs to purge" },
};

/** How many submissions the hub retains, by its own counts per state; undefined when it gave none. */
export const retainedOf = (hub: Pick<HubObs, "counts">): number | undefined => (hub.counts === undefined ? undefined : Object.values(hub.counts).reduce((a, b) => a + b, 0));

/** Does the hub retain more submissions than the profile's `history.highWaterSubmissions`, if it sets one? Then succeeded runs may be archived before their age. */
export const overHighWater = (hub: Pick<HubObs, "counts">, profile: Profile): boolean => (retainedOf(hub) ?? 0) > (profile.history.highWaterSubmissions ?? Infinity);

/**
 * The `before` cutoff a category's inventory is asked for, from the hub's own clock. Over the high-water mark (`over`) the
 * succeeded runs are asked for from a day old, whatever their configured age.
 */
export function cutoffOf(def: CategoryDef, profile: Profile, observedMs: number, over = false): string {
  const age = def.ageDays(profile);
  return isoOf(observedMs - (over && def.id === "succeeded" ? Math.min(age, EARLY_MIN_AGE_DAYS) : age) * DAY_MS);
}

/** The run-inventory input for a category. */
export function inventoryInput(def: CategoryDef, profile: Profile, observedMs: number, over = false): Payload {
  return {
    scope: def.scope,
    before: cutoffOf(def, profile, observedMs, over),
    states: [...def.states],
    ...(def.rehearsal !== undefined ? { rehearsal: def.rehearsal } : {}),
    ...(def.graph !== undefined ? { graph: def.graph } : {}),
    ...(def.notGraph !== undefined ? { notGraph: def.notGraph } : {}),
    // Also the runs the hub's archive index has dropped: nothing but their age is known, which is all a purge goes by. The runs
    // whose last purge the hub refused are left for after the others (`walkPurge`): they stay on the disk for good unless
    // somebody looks, so they gather at the old end of the list and would take every preview.
    ...(def.id === "purge" ? { unindexed: true, purgeRefused: false } : {}),
    limit: def.limit(profile),
  };
}

/** An inventory entry that really belongs to the category: the executor filtered it, and the plan checks again. */
export function belongs(def: CategoryDef, entry: InventoryEntry, beforeMs: number): boolean {
  if (!(def.states as readonly string[]).includes(entry.state) && !(def.scope === "archived" && entry.unindexed === true)) return false;
  if (def.rehearsal !== undefined && entry.rehearsal !== def.rehearsal) return false;
  if (def.graph !== undefined && entry.graph !== def.graph) return false;
  // The janitor never archives a run of its own graph that is younger than its own age.
  if (def.notGraph !== undefined && entry.graph === def.notGraph) return false;
  if (def.scope === "live" && !entry.drained) return false;
  const at = instantMs(entry.at);
  return at !== undefined && at < beforeMs;
}

/** The inventory as the plan may use it: it answered, it answered the question that was asked, and (the caller's own check) the clock exists. */
export function usableInventory(def: CategoryDef, inv: InventoryObs | undefined, profile: Profile, observedMs: number, over = false): InventoryObs | undefined {
  if (inv === undefined || !inv.reachable) return undefined;
  if (inv.before !== cutoffOf(def, profile, observedMs, over) || (inv.scope !== undefined && inv.scope !== def.scope)) return undefined;
  return inv;
}

export const byAt = (a: { at: number; id: string }, b: { at: number; id: string }): number => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** A run the plan may archive. `early`: a succeeded run younger than its configured age, a candidate only over the high-water mark. */
export interface ArchiveCandidate { id: string; at: number; early: boolean; entry: InventoryEntry }

/** Runs past their configured age before early ones, each oldest first (then by id, as the executor lists them). */
const byArchiveOrder = (a: Omit<ArchiveCandidate, "entry">, b: Omit<ArchiveCandidate, "entry">): number => Number(a.early) - Number(b.early) || byAt(a, b);

export interface ArchiveSelection {
  /** The runs to archive, in order: at most `maxArchivesPerRun`, the early ones last. */
  chosen: ArchiveCandidate[];
  /** How many of `chosen` are early. */
  early: number;
  /** Every listed run past its configured age, in order. */
  due: ArchiveCandidate[];
  /** Every listed succeeded run that may be archived early, in order. */
  mayBeEarly: ArchiveCandidate[];
}

/**
 * What to archive of what the live inventories list so far. Runs past their configured age go first. Over the high-water mark,
 * succeeded runs from a day old follow, only as many as bring the hub back to the mark.
 */
export function selectArchives(inventories: Observations["inventories"], hub: Pick<HubObs, "counts">, profile: Profile, observedMs: number): ArchiveSelection {
  const over = overHighWater(hub, profile);
  const due: ArchiveCandidate[] = [];
  const mayBeEarly: ArchiveCandidate[] = [];
  const seen = new Set<string>();
  for (const category of ARCHIVE_CATEGORIES) {
    const def = CATEGORIES[category];
    const inv = usableInventory(def, inventories[category], profile, observedMs, over);
    if (inv === undefined) continue;
    const dueBefore = instantMs(cutoffOf(def, profile, observedMs))!;
    const beforeMs = instantMs(inv.before)!;
    for (const entry of inv.entries) {
      if (!belongs(def, entry, beforeMs) || seen.has(entry.id)) continue;
      seen.add(entry.id);
      const at = instantMs(entry.at)!;
      const early = at >= dueBefore;
      (early ? mayBeEarly : due).push({ id: entry.id, at, early, entry });
    }
  }
  due.sort(byAt);
  mayBeEarly.sort(byAt);
  const cap = profile.history.maxArchivesPerRun;
  const taken = due.slice(0, cap);
  const excess = over ? Math.max(0, retainedOf(hub)! - taken.length - profile.history.highWaterSubmissions!) : 0;
  const early = mayBeEarly.slice(0, Math.min(excess, cap - taken.length));
  return { chosen: [...taken, ...early], early: early.length, due, mayBeEarly };
}

/** The purge candidates the purge inventory lists and the plan accepts, oldest first (by archive time, then id), each once. */
export function purgeCandidates(inv: InventoryObs | undefined, profile: Profile, observedMs: number): InventoryEntry[] {
  const usable = usableInventory(CATEGORIES.purge, inv, profile, observedMs);
  if (usable === undefined) return [];
  const beforeMs = instantMs(usable.before)!;
  const seen = new Set<string>();
  const found: { at: number; id: string; entry: InventoryEntry }[] = [];
  for (const entry of usable.entries) {
    if (!belongs(CATEGORIES.purge, entry, beforeMs) || seen.has(entry.id)) continue;
    seen.add(entry.id);
    found.push({ at: instantMs(entry.at)!, id: entry.id, entry });
  }
  return found.sort(byAt).map((f) => f.entry);
}

/** Most purge candidates previewed (the hub's dry run) in one run: `history.purgePreviewLimit`. */
export const previewLimit = (profile: Profile): number => profile.history.purgePreviewLimit;

const chunk = <T>(items: readonly T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
};

export const STOPPED_STATES: readonly string[] = ["exited", "created", "dead"];

/** The containers that could be removed if their run is over: stopped, with a readable creation time at least `docker.minAgeHours` old, oldest first. */
export function removableContainers(containers: ContainersObs, profile: Profile, observedMs: number): Container[] {
  if (!containers.available) return [];
  const minAge = profile.docker.minAgeHours * HOUR_MS;
  const found: { at: number; id: string; container: Container }[] = [];
  for (const container of containers.items) {
    if (container.state === undefined || !STOPPED_STATES.includes(container.state)) continue;
    const created = dockerTimeMs(container.createdAt);
    if (created === undefined || observedMs - created < minAge) continue;
    found.push({ at: created, id: container.id, container });
  }
  return found.sort(byAt).map((f) => f.container);
}

/** The runs looked up for the containers: those of the oldest removable containers, at most twice the removal cap, distinct. */
export function lookupRuns(containers: ContainersObs, profile: Profile, observedMs: number): string[] {
  const runs: string[] = [];
  const seen = new Set<string>();
  for (const container of removableContainers(containers, profile, observedMs)) {
    // A label run-lookup's schema refuses would stall the whole inspect stage: it is never asked about (and never removed).
    if (!SAFE_RUN_ID.test(container.run) || seen.has(container.run)) continue;
    seen.add(container.run);
    runs.push(container.run);
  }
  return runs.slice(0, LOOKUP_FACTOR * profile.limits.maxRemovalsPerRun);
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
export interface DiskObs { ok: boolean; freeBytes?: number; totalBytes?: number; problem?: string; runFiles?: RunFilesObs }
/** What the hub's run directories take: the `measured` ones of `runs`, all of them when `complete`; and `measured` of the `count` worktrees of its runs. */
export type RunFilesObs = { ok: true; bytes: number; runs: number; measured: number; complete: boolean; worktrees?: { count: number; measured: number; bytes: number } } | { ok: false; problem: string };
export interface Container { id: string; run: string; name?: string; createdAt?: string; state?: string }
export interface ContainersObs { available: boolean; problem?: string; items: Container[]; total: number; truncated: boolean }
export interface InventoryEntry { id: string; runId: string; state: string; at: string; graph?: string; rehearsal: boolean; drained: boolean; /** The hub's archive index dropped it: its final state is unknown, and `at` is a time it was archived at or before. */ unindexed?: true }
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
  /** Purge inventory: how many the `purgeRefused: false` filter left out. */
  refused?: number;
  /** Purge inventory: the archived runs the hub has not purged, whatever their age, and how many of them it refused to purge last time; absent from a hub that does not say. */
  unpurged?: { total: number; refused: number; reasons: { reason: string; count: number }[] };
}

/** What a purge preview said about one candidate: the hub would purge it, the hub refuses it (with its reason), or it is not known. */
export type PreviewVerdict = { kind: "ok"; outcome: "would-remove" | "already-purged" } | { kind: "blocked"; reason: string } | { kind: "unknown"; reason: string };
/** The previews of the oldest purge candidates: the ids asked about (oldest first) and a verdict for each. */
export interface PreviewObs {
  asked: string[];
  verdicts: Record<string, PreviewVerdict>;
  problem?: string;
  /** Candidates left out because the hub refused them before and they were not asked about again (`walkPurge`). */
  refusedUnasked?: number;
}

export type RunState = "live-terminal-drained" | "live-terminal-undrained" | "live-nonterminal" | "archived" | "purged" | "unknown";
export const RUN_STATES: readonly RunState[] = ["live-terminal-drained", "live-terminal-undrained", "live-nonterminal", "archived", "purged", "unknown"];
/** The states of a run that is over: nothing will launch again, so its container may go (the same set docker-remove accepts). */
export const FINAL_RUN_STATES: readonly RunState[] = ["live-terminal-drained", "archived", "purged"];
/** What the hub said about the runs the containers name: the runs asked about and the state of each. */
export interface LookupObs { asked: string[]; states: Record<string, { state: RunState; reason?: string }>; problem?: string }

export interface Observations {
  observedAt?: string;
  hub: HubObs;
  docker: DockerObs;
  disk: DiskObs;
  containers: ContainersObs;
  inventories: Partial<Record<CandidateCategory, InventoryObs>>;
  previews: PreviewObs;
  lookups: LookupObs;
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
    ...(isRecord(disk["runFiles"]) ? { runFiles: parseRunFiles(disk["runFiles"]) } : {}),
    ...(text(disk["problem"]) !== undefined ? { problem: clip(text(disk["problem"])!) } : {}),
  };
}

function parseRunFiles(value: Payload): RunFilesObs {
  const [bytes, runs, measured] = [num(value["bytes"]), num(value["runs"]), num(value["measured"])];
  if (value["ok"] !== true || bytes === undefined || runs === undefined || measured === undefined) return { ok: false, problem: clip(text(value["problem"]) ?? "disk-usage reported no measure of the run files") };
  const trees = isRecord(value["worktrees"]) ? value["worktrees"] : {};
  const [count, sampled, treeBytes] = [num(trees["count"]), num(trees["measured"]), num(trees["bytes"])];
  return { ok: true, bytes, runs, measured, complete: value["complete"] === true, ...(count !== undefined && sampled !== undefined && treeBytes !== undefined ? { worktrees: { count, measured: sampled, bytes: treeBytes } } : {}) };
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

const refusalReasons = (value: unknown): { reason: string; count: number }[] =>
  (Array.isArray(value) ? value : []).flatMap((item) => (isRecord(item) && text(item["reason"]) !== undefined && num(item["count"]) !== undefined ? [{ reason: clip(text(item["reason"])!), count: num(item["count"])! }] : [])).slice(0, 5);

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
      ...(row["unindexed"] === true ? { unindexed: true as const } : {}),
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
    ...(num(counts["refused"]) !== undefined ? { refused: num(counts["refused"])! } : {}),
    ...(isRecord(payload["unpurged"]) && num(payload["unpurged"]["total"]) !== undefined ? { unpurged: { total: num(payload["unpurged"]["total"])!, refused: num(payload["unpurged"]["refused"]) ?? 0, reasons: refusalReasons(payload["unpurged"]["reasons"]) } } : {}),
  };
}

// ---------------------------------------------------------------------------
// The inspect sequence

export type InspectKey = "hub-health" | "docker-health" | "disk-usage" | "docker-list" | CandidateCategory | `archive-page-${number}` | `purge-page-${number}` | `purge-preview-${number}` | `run-lookup-${number}`;

export interface InspectStep {
  key: InspectKey;
  operation: ReadOperation;
  input: Payload;
  instruction: string;
}

const BASE_KEYS: readonly InspectKey[] = ["hub-health", "docker-health", "disk-usage", "docker-list"];

export function operationOf(key: InspectKey): ReadOperation {
  if (key === "hub-health" || key === "docker-health" || key === "disk-usage" || key === "docker-list") return key;
  if (key.startsWith("purge-preview-")) return "hub-purge-preview";
  if (key.startsWith("run-lookup-")) return "run-lookup";
  return "run-inventory";
}

/** Where the purge inventory's first page sits among the payloads: after the four probes and the five other inventories. */
const PURGE_INDEX = BASE_KEYS.length + CANDIDATE_CATEGORIES.indexOf("purge");

/**
 * The further pages of the archive inventories, replayed from the payloads. One call lists what fits 16 KiB, about 75 entries, so
 * a backlog needs more: the next page is read from the category whose unlisted entries could still be among the runs the plan
 * takes, the one with the oldest of them first, until none could, a category is listed whole or `MAX_ARCHIVE_PAGES` were read.
 * A page starts at the category's newest entry so far (`notBefore`, inclusive). Like the purge phase, the validator replays it.
 */
export interface ArchiveWalk {
  /** The page keys so far, with the next step's key last when its payload is not in yet. */
  keys: InspectKey[];
  inputs: Record<string, Payload>;
  /** The category each page lists. */
  categories: Record<string, CandidateCategory>;
  done: boolean;
  /** The first page of each category as the plan reads it, with the entries of every valid further page merged in. */
  merged: Partial<Record<CandidateCategory, InventoryObs>>;
}

export function walkArchive(profile: Profile, payloads: readonly Payload[], problems: string[] = []): ArchiveWalk {
  const walk: ArchiveWalk = { keys: [], inputs: {}, categories: {}, done: false, merged: {} };
  const observedMs = instantMs(payloads[0]?.["observedAt"]);
  for (const [i, category] of ARCHIVE_CATEGORIES.entries()) {
    const payload = payloads[BASE_KEYS.length + i];
    if (payload !== undefined) walk.merged[category] = parseInventory(payload, category, problems);
  }
  if (observedMs === undefined || payloads.length <= PURGE_INDEX) return walk;
  const hub = parseHub(payloads[0], []);
  const over = overHighWater(hub, profile);
  const cap = profile.history.maxArchivesPerRun;
  /** Categories with entries the hub has not listed yet, and the last entry listed of each. */
  const open = new Map<CandidateCategory, Omit<ArchiveCandidate, "entry">>();
  const lastOf = (category: CandidateCategory): Omit<ArchiveCandidate, "entry"> | undefined => {
    const def = CATEGORIES[category];
    const dueBefore = instantMs(cutoffOf(def, profile, observedMs))!;
    return walk.merged[category]!.entries.map((e) => ({ id: e.id, at: instantMs(e.at)!, early: instantMs(e.at)! >= dueBefore })).sort(byAt).at(-1);
  };
  for (const category of ARCHIVE_CATEGORIES) {
    const inv = usableInventory(CATEGORIES[category], walk.merged[category], profile, observedMs, over);
    const last = inv?.cut === true ? lastOf(category) : undefined;
    if (last !== undefined) open.set(category, last);
  }
  for (let page = 1; page <= MAX_ARCHIVE_PAGES; page += 1) {
    const selected = selectArchives(walk.merged, hub, profile, observedMs);
    // What a category has not listed comes after its last entry: it matters while the plan does not have all it takes from before that.
    const matters = (last: Omit<ArchiveCandidate, "entry">): boolean => (last.early
      ? selected.early === selected.mayBeEarly.length && selected.chosen.length < cap && retainedOf(hub)! - selected.chosen.length > profile.history.highWaterSubmissions!
      : selected.due.filter((c) => byAt(c, last) <= 0).length < cap);
    const next = [...open].filter(([, last]) => matters(last)).sort(([, a], [, b]) => byArchiveOrder(a, b))[0];
    if (next === undefined) break;
    const [category, last] = next;
    const key: InspectKey = `archive-page-${page}`;
    walk.keys.push(key);
    walk.categories[key] = category;
    walk.inputs[key] = { ...inventoryInput(CATEGORIES[category], profile, observedMs, over), notBefore: isoOf(last.at) };
    const payload = payloads[PURGE_INDEX + page];
    if (payload === undefined) return walk;
    const pageInv = usableInventory(CATEGORIES[category], parseInventory(payload, category, problems), profile, observedMs, over);
    const inv = walk.merged[category]!;
    const known = new Set(inv.entries.map((e) => e.id));
    const added = (pageInv?.entries ?? []).filter((e) => !known.has(e.id));
    const entries = [...inv.entries, ...added];
    walk.merged[category] = { ...inv, entries, returned: entries.length, cut: inv.matched > entries.length };
    // A page that adds nothing new, or is not a usable answer, ends the category's paging (no loop on a hub that repeats itself).
    if (pageInv?.cut === true && added.length > 0) open.set(category, lastOf(category)!);
    else open.delete(category);
  }
  return { ...walk, done: true };
}

/**
 * The purge phase of the inspect stage, replayed from the payloads. The oldest purge candidates are previewed (the hub's
 * dry run) in batches of 20, oldest first, until `maxPurgesPerRun` of them are ones the hub would purge, the candidates
 * run out, or `purgePreviewLimit` have been previewed; when the page of candidates a run-inventory call returned is used
 * up and the hub listed more, the next page is read (from after the newest candidate so far: its time and, among those that share it, its id, since
 * runs the index dropped before their time was kept share one). Those
 * pages leave out the runs the hub refused before, and what the limits still allow after them goes to pages of the refused ones, oldest first, so a refusal that was dealt with is noticed. Each step depends on the payloads before it, so this is a state machine; the validator replays it from the evidence.
 */
export interface PurgeWalk {
  /** The purge phase's keys so far, with the next step's key last when its payload is not in yet. */
  keys: InspectKey[];
  /** The input of each step key (previews and pages). */
  inputs: Record<string, Payload>;
  /** No step is left in the purge phase (when false, the last key is the next job). */
  done: boolean;
  /** The first page as the plan reads it, with the entries of every valid page merged in. */
  merged: InventoryObs | undefined;
  /** Ids previewed (asked about, whose payload is in), oldest first. */
  asked: string[];
  verdicts: Record<string, PreviewVerdict>;
  problem?: string;
  /** Candidates the hub refused before that this run did not ask about. */
  refusedUnasked: number;
}

/** The last of `entries` in the order the executor lists them: where the next page goes on. */
const lastOf = (entries: readonly InventoryEntry[], from = { at: 0, id: "" }): { at: number; id: string } =>
  entries.map((e) => ({ at: instantMs(e.at)!, id: e.id })).reduce((a, b) => (byAt(a, b) < 0 ? b : a), from);

export function walkPurge(profile: Profile, payloads: readonly Payload[], archive: ArchiveWalk = walkArchive(profile, payloads)): PurgeWalk {
  const walk: PurgeWalk = { keys: [], inputs: {}, done: false, merged: undefined, asked: [], verdicts: {}, refusedUnasked: 0 };
  const observedMs = instantMs(payloads[0]?.["observedAt"]);
  const first = payloads[PURGE_INDEX];
  if (observedMs === undefined || first === undefined || !archive.done) return walk;
  const ignore: string[] = [];
  const firstInv = parseInventory(first, "purge", ignore);
  const def = CATEGORIES.purge;
  const usable = usableInventory(def, firstInv, profile, observedMs);
  if (usable === undefined) return { ...walk, done: true, merged: firstInv };
  const limit = previewLimit(profile);
  const cap = profile.history.maxPurgesPerRun;
  const entries = [...usable.entries];
  const known = new Set(entries.map((e) => e.id));
  /** The pages now read are those of the runs refused before: `refused` are the new ones they listed, and the last one listed is at `refusedUpTo`. */
  let askingRefused = false;
  const refused = new Set<string>();
  let refusedUpTo = { at: 0, id: "" };
  const refusedAsked = (): number => [...refused].filter((id) => previewed.has(id)).length;
  // A run refused before counts as listed only once it was asked about: the others are `refusedUnasked`.
  const mergedOf = (): InventoryObs => {
    const shown = entries.filter((e) => !refused.has(e.id) || previewed.has(e.id));
    const matched = usable.matched + refusedAsked();
    return { ...usable, entries: shown, matched, returned: shown.length, cut: matched > shown.length };
  };
  let lastCut = usable.cut;
  let pages = 1;
  let previewN = 0;
  let found = 0;
  const previewed = new Set<string>();
  let index = PURGE_INDEX + 1 + archive.keys.length;
  for (;;) {
    walk.merged = mergedOf();
    walk.refusedUnasked = Math.max(0, (usable.refused ?? 0) - refusedAsked());
    if (found >= cap || previewed.size >= limit) return { ...walk, done: true };
    const candidates = purgeCandidates({ ...usable, entries }, profile, observedMs);
    const next = candidates.filter((e) => !previewed.has(e.id)).slice(0, Math.min(MAX_PREVIEW_BATCH, limit - previewed.size)).map((e) => e.id);
    if (next.length > 0) {
      previewN += 1;
      const key: InspectKey = `purge-preview-${previewN}`;
      walk.keys.push(key);
      walk.inputs[key] = { ids: next };
      const payload = payloads[index];
      if (payload === undefined) return walk;
      const parsed = parsePreview(payload, next, []);
      for (const id of next) {
        previewed.add(id);
        walk.asked.push(id);
        walk.verdicts[id] = parsed.verdicts[id]!;
        if (parsed.verdicts[id]!.kind === "ok") found += 1;
      }
      if (parsed.problem !== undefined && walk.problem === undefined) walk.problem = parsed.problem;
      index += 1;
      // A preview that says the hub cannot be relied on has nothing more to teach: no further batches or pages.
      if (parsed.problem !== undefined) return { ...walk, merged: mergedOf(), done: true };
      continue;
    }
    // Every candidate in hand is previewed: read the next page when the hub listed more and the limits allow it.
    const turnToRefused: boolean = !lastCut && !askingRefused && walk.refusedUnasked > 0;
    if (pages >= MAX_PURGE_PAGES || (!turnToRefused && (!lastCut || candidates.length === 0))) return { ...walk, done: true };
    const newest = askingRefused ? refusedUpTo : lastOf(candidates);
    askingRefused ||= turnToRefused;
    const key: InspectKey = `purge-page-${pages}`;
    walk.keys.push(key);
    walk.inputs[key] = { ...inventoryInput(def, profile, observedMs), ...(askingRefused ? { purgeRefused: true } : {}), ...(turnToRefused ? {} : { notBefore: isoOf(newest.at), afterId: newest.id }) };
    const payload = payloads[index];
    if (payload === undefined) return walk;
    const pageInv = usableInventory(def, parseInventory(payload, "purge", ignore), profile, observedMs);
    let added = 0;
    for (const entry of pageInv?.entries ?? []) {
      if (known.has(entry.id)) continue;
      known.add(entry.id);
      entries.push(entry);
      if (askingRefused) refused.add(entry.id);
      added += 1;
    }
    // A page that adds nothing new, or is not a usable answer, ends the paging (no loop on a hub that repeats itself). One of the
    // refused runs may list only those this run was just refused: it goes on while its last one is later than the page's before.
    let onwards = added > 0;
    if (askingRefused) {
      const upTo = lastOf(pageInv?.entries ?? [], refusedUpTo);
      onwards ||= byAt(upTo, refusedUpTo) > 0;
      refusedUpTo = upTo;
    }
    lastCut = pageInv !== undefined && pageInv.cut && onwards;
    pages += 1;
    index += 1;
  }
}

/** The runs each lookup call asks about, in order: the runs of the containers that could go, in batches of at most 50. */
export function lookupBatches(profile: Profile, payloads: readonly Payload[]): string[][] {
  const observedMs = instantMs(payloads[0]?.["observedAt"]);
  if (observedMs === undefined || payloads[3] === undefined) return [];
  return chunk(lookupRuns(parseContainers(payloads[3], []), profile, observedMs), MAX_LOOKUP_BATCH);
}

/**
 * The jobs the inspect stage runs, in order, as far as the payloads so far decide them: the four host probes, then
 * (hub reachable) the six candidate inventories, then the further pages of the archive inventories (`walkArchive`), then the purge phase (`walkPurge`: previews of the oldest purge
 * candidates, and further inventory pages) and the lookups of the runs of the containers that could go (batches of 50).
 * The sequence is a function of the payloads and the profile alone, so the validator recomputes it. At most
 * 4 + 6 + 30 archive pages + 19 purge pages + about 70 previews (a partial batch per page) + 2 lookups = about 131 jobs.
 */
export function expectedKeys(profile: Profile, payloads: readonly Payload[]): InspectKey[] {
  const keys: InspectKey[] = [...BASE_KEYS];
  if (payloads.length < BASE_KEYS.length) return keys;
  const hub = payloads[0] !== undefined && isRecord(payloads[0]["hub"]) ? payloads[0]["hub"] : undefined;
  if (hub === undefined || hub["reachable"] !== true) return keys;
  keys.push(...CANDIDATE_CATEGORIES);
  // What the previews, pages and lookups ask about is decided by the payloads before them: wait until they are in.
  if (payloads.length < keys.length) return keys;
  const archive = walkArchive(profile, payloads);
  keys.push(...archive.keys);
  if (!archive.done) return keys;
  const purge = walkPurge(profile, payloads, archive);
  keys.push(...purge.keys);
  if (!purge.done) return keys;
  keys.push(...lookupBatches(profile, payloads).map((_, i): InspectKey => `run-lookup-${i + 1}`));
  return keys;
}

export type InspectState =
  | { kind: "next"; step: InspectStep }
  | { kind: "done"; keys: InspectKey[] }
  | { kind: "problem"; problem: string };

const INSTRUCTIONS: Record<CandidateCategory | "hub-health" | "docker-health" | "disk-usage" | "docker-list", string> = {
  "hub-health": "Read the hub's health and the hub's own clock",
  "docker-health": "Check that Docker is installed and its daemon answers",
  "disk-usage": "Read the free space where the hub keeps its state, and what the run files take of it",
  "docker-list": "List the GraphLoom-labelled containers",
  succeeded: "List succeeded runs old enough to archive",
  canceled: "List canceled runs old enough to archive",
  failed: "List failed runs old enough to archive",
  rehearsal: "List rehearsal runs old enough to archive",
  janitor: "List the janitor's own runs old enough to archive",
  purge: "List archived runs old enough to purge",
};

/** What the inspect stage does next, given the payloads its jobs have recorded. */
export function inspectState(profile: Profile, payloads: readonly Payload[]): InspectState {
  const keys = expectedKeys(profile, payloads);
  for (const [i, payload] of payloads.entries()) {
    const key = keys[i];
    if (key === undefined) return { kind: "problem", problem: `${payloads.length} observations recorded, but the inspect stage has only ${keys.length} jobs` };
    if (payload["operation"] !== operationOf(key)) return { kind: "problem", problem: `observation ${i + 1} is ${String(payload["operation"])}, expected ${operationOf(key)} (${key})` };
    if (key === "hub-health" && instantMs(payload["observedAt"]) === undefined) return { kind: "problem", problem: "hub-health reported no usable observedAt" };
  }
  const key = keys[payloads.length];
  if (key === undefined) return { kind: "done", keys };
  const operation = operationOf(key);
  if (operation === "hub-purge-preview") {
    const ids = walkPurge(profile, payloads).inputs[key]!["ids"] as string[];
    return { kind: "next", step: { key, operation, input: { ids }, instruction: `Ask the hub, as a dry run, whether it would purge ${ids.length} archived run(s) (preview ${key.slice("purge-preview-".length)})` } };
  }
  if (key.startsWith("archive-page-")) {
    const { inputs, categories } = walkArchive(profile, payloads);
    return { kind: "next", step: { key, operation, input: inputs[key]!, instruction: `List the next page of ${CATEGORIES[categories[key]!].label} (page ${key.slice("archive-page-".length)} after the first of each kind)` } };
  }
  if (key.startsWith("purge-page-")) {
    return { kind: "next", step: { key, operation, input: walkPurge(profile, payloads).inputs[key]!, instruction: `List the next page of archived runs old enough to purge (page ${Number(key.slice("purge-page-".length)) + 1})` } };
  }
  if (operation === "run-lookup") {
    const runIds = lookupBatches(profile, payloads)[Number(key.slice("run-lookup-".length)) - 1]!;
    return { kind: "next", step: { key, operation, input: { runIds }, instruction: `Look up ${runIds.length} run(s) the containers name (${key.slice("run-lookup-".length)} of ${lookupBatches(profile, payloads).length})` } };
  }
  if (operation !== "run-inventory") return { kind: "next", step: { key, operation, input: key === "disk-usage" ? { runFiles: true } : {}, instruction: INSTRUCTIONS[key as keyof typeof INSTRUCTIONS] } };
  const observedMs = instantMs(payloads[0]?.["observedAt"]);
  if (observedMs === undefined) return { kind: "problem", problem: "hub-health reported no usable observedAt" };
  return { kind: "next", step: { key, operation, input: inventoryInput(CATEGORIES[key as CandidateCategory], profile, observedMs, overHighWater(parseHub(payloads[0], []), profile)), instruction: INSTRUCTIONS[key as CandidateCategory] } };
}

// ---------------------------------------------------------------------------
// Purge previews and run lookups

export function parsePreview(payload: Payload | undefined, asked: readonly string[], problems: string[]): { verdicts: Record<string, PreviewVerdict>; problem?: string } {
  const verdicts: Record<string, PreviewVerdict> = {};
  const unknown = (reason: string): void => {
    for (const id of asked) verdicts[id] = { kind: "unknown", reason: clip(reason, 160) };
  };
  const hub = payload !== undefined && isRecord(payload["hub"]) ? payload["hub"] : undefined;
  if (hub === undefined || typeof hub["reachable"] !== "boolean" || !Array.isArray(payload!["items"])) {
    problems.push("hub-purge-preview reported no hub.reachable and items");
    unknown("the preview reported no usable answer");
    return { verdicts, problem: "hub-purge-preview reported no usable answer" };
  }
  const problem = text(hub["problem"]) !== undefined ? clip(text(hub["problem"])!) : undefined;
  const rows = new Map<string, Payload>();
  for (const row of payload!["items"] as unknown[]) if (isRecord(row) && typeof row["id"] === "string") rows.set(row["id"], row);
  for (const id of asked) {
    const row = rows.get(id);
    const outcome = row === undefined ? undefined : text(row["outcome"]);
    if (row === undefined) verdicts[id] = { kind: "unknown", reason: clip(problem ?? "the hub did not answer for it", 160) };
    else if (outcome === "would-remove" || outcome === "already-purged") verdicts[id] = { kind: "ok", outcome };
    else if (outcome === "refused" && row["timedOut"] === true) verdicts[id] = { kind: "unknown", reason: clip(text(row["reason"]) ?? "the preview timed out", 160) };
    else if (outcome === "refused") verdicts[id] = { kind: "blocked", reason: clip(text(row["reason"]) ?? "the hub refused it", 160) };
    else verdicts[id] = { kind: "unknown", reason: "the preview reported an outcome the plugin does not know" };
  }
  return { verdicts, ...(problem !== undefined ? { problem } : {}) };
}

export function parseLookup(payload: Payload | undefined, asked: readonly string[], problems: string[]): { states: LookupObs["states"]; problem?: string } {
  const states: LookupObs["states"] = {};
  const hub = payload !== undefined && isRecord(payload["hub"]) ? payload["hub"] : undefined;
  if (hub === undefined || typeof hub["reachable"] !== "boolean" || !Array.isArray(payload!["items"])) {
    problems.push("run-lookup reported no hub.reachable and items");
    for (const run of asked) states[run] = { state: "unknown", reason: "the lookup reported no usable answer" };
    return { states, problem: "run-lookup reported no usable answer" };
  }
  const problem = text(hub["problem"]) !== undefined ? clip(text(hub["problem"])!) : undefined;
  const rows = new Map<string, Payload>();
  for (const row of payload!["items"] as unknown[]) if (isRecord(row) && typeof row["runId"] === "string") rows.set(row["runId"], row);
  for (const run of asked) {
    const row = rows.get(run);
    const state = row === undefined ? undefined : text(row["state"]);
    if (row === undefined) states[run] = { state: "unknown", reason: clip(problem ?? "the hub did not answer for it", 160) };
    else if (RUN_STATES.includes(state as RunState)) states[run] = { state: state as RunState, ...(text(row["reason"]) !== undefined ? { reason: clip(text(row["reason"])!, 160) } : {}) };
    else states[run] = { state: "unknown", reason: "the lookup reported a state the plugin does not know" };
  }
  return { states, ...(problem !== undefined ? { problem } : {}) };
}

/** The observations a completed (or partial) inspect stage holds. */
export function parseObservations(payloads: readonly Payload[], profile: Profile): Observations {
  const problems: string[] = [];
  const keys = expectedKeys(profile, payloads);
  const byKey = new Map<InspectKey, Payload>();
  for (const [i, payload] of payloads.entries()) {
    const key = keys[i];
    if (key !== undefined && payload["operation"] === operationOf(key)) byKey.set(key, payload);
  }
  const health = byKey.get("hub-health");
  // The pages of the archive inventories and the purge phase are replayed from the payloads and merged into the first pages.
  const archive = byKey.has("succeeded") ? walkArchive(profile, payloads, problems) : undefined;
  const inventories: Partial<Record<CandidateCategory, InventoryObs>> = { ...archive?.merged };
  const purgeFirst = byKey.get("purge");
  if (purgeFirst !== undefined) inventories.purge = parseInventory(purgeFirst, "purge", problems);
  const purge = walkPurge(profile, payloads, archive);
  if (purge.merged !== undefined) inventories.purge = purge.merged;
  const previews: PreviewObs = { asked: purge.asked, verdicts: purge.verdicts, ...(purge.problem !== undefined ? { problem: purge.problem } : {}), ...(purge.refusedUnasked > 0 ? { refusedUnasked: purge.refusedUnasked } : {}) };
  const lookups: LookupObs = { asked: [], states: {} };
  for (const [i, runs] of lookupBatches(profile, payloads).entries()) {
    lookups.asked.push(...runs);
    const parsed = parseLookup(byKey.get(`run-lookup-${i + 1}`), runs, problems);
    Object.assign(lookups.states, parsed.states);
    if (parsed.problem !== undefined && lookups.problem === undefined) lookups.problem = parsed.problem;
  }
  const observedAt = health !== undefined && instantMs(health["observedAt"]) !== undefined ? (health["observedAt"] as string) : undefined;
  return {
    ...(observedAt !== undefined ? { observedAt } : {}),
    hub: parseHub(health, problems),
    docker: parseDocker(byKey.get("docker-health"), problems),
    disk: parseDisk(byKey.get("disk-usage"), problems),
    containers: parseContainers(byKey.get("docker-list"), problems),
    inventories,
    previews,
    lookups,
    problems,
  };
}
