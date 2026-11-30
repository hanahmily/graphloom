// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The plan: a pure function of the observations and the profile. No clock (the
 * only "now" is the `observedAt` of `hub-health`), no random choice, bounded
 * output. The executors re-verify every item at the moment of the write, so the
 * plan is advice; its job is to be small, ordered, explained and the same every
 * time it is computed, which is how the validator checks it.
 */
import { DAY_MS, GIB, HOUR_MS, MAX_RECORD_BYTES } from "./constants.js";
import {
  CANDIDATE_CATEGORIES, CATEGORIES, LOOKUP_CATEGORIES, cutoffOf, instantMs, dockerTimeMs,
  type CandidateCategory, type CategoryDef, type InventoryEntry, type InventoryObs, type Observations, type State,
} from "./observations.js";
import type { Profile } from "./profile.js";

export interface Finding { code: string; detail: string }
/**
 * The recorded plan is compact: a full plan (50 archives, 20 purges, 50 removals, real-length ids) must fit the
 * record. It carries no per-item reasons (the validator recomputes the plan from the inspect evidence, so a reason
 * is derived, never evidence) and the purge cutoff once, not per item.
 */
export interface ArchiveItem { id: string; expectState: State; expectUpdatedAt: string }
export interface PurgeItem { id: string }
export interface CandidateSummary {
  /** What the hub matched for the category. */
  matched: number;
  /** What the inventory listed (the executor cuts a list to its limit and size). */
  returned: number;
  /** What the plan accepted after re-checking each entry against the category's rule. */
  eligible: number;
  oldestAgeDays?: number;
}

export interface Plan {
  observedAt?: string;
  findings: Finding[];
  archive: ArchiveItem[];
  purge: PurgeItem[];
  /** The cutoff every purge item is re-checked against by the executor; present only when `purge` is not empty. */
  purgeBefore?: string;
  /** Container ids. */
  dockerRemove: string[];
  notes: string[];
  candidates: Partial<Record<CandidateCategory, CandidateSummary>>;
}

const MAX_FINDINGS = 20;
const MAX_NOTES = 12;
const MAX_TEXT = 200;
const MAX_HUB_WARNINGS = 5;
const STOPPED = ["exited", "created", "dead"];

const clip = (s: string, max = MAX_TEXT): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
const byAt = (a: { at: number; id: string }, b: { at: number; id: string }): number => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const days = (ms: number): number => Math.max(0, Math.floor(ms / DAY_MS));

function emptyPlan(findings: Finding[], notes: string[], observedAt?: string): Plan {
  return { ...(observedAt !== undefined ? { observedAt } : {}), findings, archive: [], purge: [], dockerRemove: [], notes, candidates: {} };
}

/** An inventory entry that really belongs to the category: the executor filtered it, and the plan checks again. */
function belongs(def: CategoryDef, entry: InventoryEntry, beforeMs: number): boolean {
  if (!(def.states as readonly string[]).includes(entry.state)) return false;
  if (def.rehearsal !== undefined && entry.rehearsal !== def.rehearsal) return false;
  if (def.graph !== undefined && entry.graph !== def.graph) return false;
  // The janitor never archives a run of its own graph that is younger than its own age.
  if (def.notGraph !== undefined && entry.graph === def.notGraph) return false;
  if (def.scope === "live" && !entry.drained) return false;
  const at = instantMs(entry.at);
  return at !== undefined && at < beforeMs;
}

export function plan(observations: Observations, profile: Profile): Plan {
  const obs = observations;
  const findings: Finding[] = [];
  const notes: string[] = [];
  const add = (code: string, detail: string): void => void findings.push({ code, detail: clip(detail) });

  for (const problem of obs.problems) add("observation-problem", problem);
  if (!obs.hub.reachable) add("hub-unreachable", obs.hub.problem ?? "the hub did not answer");
  for (const [key, value] of Object.entries(obs.hub.errors).sort(([a], [b]) => (a < b ? -1 : 1))) add("hub-error", `${key}: ${value}`);
  for (const warning of obs.hub.warnings.slice(0, MAX_HUB_WARNINGS)) add("hub-warning", warning);
  if (obs.hub.warnings.length > MAX_HUB_WARNINGS) notes.push(`${obs.hub.warnings.length - MAX_HUB_WARNINGS} more hub warning(s) not listed`);
  if (!obs.docker.available) add("docker-unavailable", obs.docker.problem ?? "the Docker daemon does not answer");
  else if (!obs.containers.available) add("docker-unavailable", obs.containers.problem ?? "Docker could not list containers");
  if (!obs.disk.ok) add("disk-unreadable", obs.disk.problem ?? "the free space could not be read");
  else if (obs.disk.freeBytes !== undefined && obs.disk.freeBytes < profile.health.minFreeDiskGiB * GIB) {
    add("disk-low", `${(obs.disk.freeBytes / GIB).toFixed(1)} GiB free, below the ${profile.health.minFreeDiskGiB} GiB the profile asks for`);
  }

  const observedMs = instantMs(obs.observedAt);
  if (observedMs === undefined) {
    add("hub-clock-missing", "hub-health returned no usable observedAt, the only clock the graph has");
    notes.push("nothing is planned: no clock");
    return emptyPlan(capFindings(findings), capNotes(notes));
  }
  if (!obs.hub.reachable) {
    notes.push("the hub is unreachable, so nothing is planned: archiving, purging and removing containers all go through it");
    return emptyPlan(capFindings(findings), capNotes(notes), obs.observedAt);
  }

  const candidates: Plan["candidates"] = {};
  const archiveFound: { at: number; id: string; item: ArchiveItem }[] = [];
  const purgeFound: { at: number; id: string; item: PurgeItem }[] = [];
  let purgeBefore: string | undefined;
  // The runs a container may belong to: terminal, and (live) drained. A live run still launching owns its containers.
  const terminalRuns = new Set<string>();
  const noteTerminal = (def: CategoryDef, entries: readonly InventoryEntry[]): void => {
    for (const entry of entries) if ((TERMINAL_STATES as readonly string[]).includes(entry.state) && (def.scope === "archived" || entry.drained)) terminalRuns.add(entry.runId);
  };
  const seen = new Set<string>();

  const usable = (def: CategoryDef, inv: InventoryObs | undefined): InventoryObs | undefined => {
    if (inv === undefined) return undefined;
    if (!inv.reachable) {
      add("inventory-unavailable", `${def.label}: ${inv.problem ?? "the hub did not answer"}`);
      return undefined;
    }
    const expected = cutoffOf(def, profile, observedMs);
    if (inv.before !== expected || (inv.scope !== undefined && inv.scope !== def.scope)) {
      add("inventory-mismatch", `${def.label}: the inventory answered ${inv.scope ?? "?"} before ${inv.before ?? "?"}, not ${def.scope} before ${expected}; it is ignored`);
      return undefined;
    }
    if (!inv.windowComplete) add("hub-window-incomplete", `${def.label}: the hub's list window may hide older runs`);
    if (inv.cut) add("more-remains", `${def.label}: ${inv.matched} match, ${inv.returned} listed; the rest wait for a later run`);
    return inv;
  };

  for (const category of CANDIDATE_CATEGORIES) {
    const def = CATEGORIES[category];
    const inv = usable(def, obs.inventories[category]);
    if (inv === undefined) continue;
    const beforeMs = instantMs(inv.before)!;
    const accepted = inv.entries.filter((e) => belongs(def, e, beforeMs));
    noteTerminal(def, inv.entries);
    const ages = accepted.map((e) => observedMs - instantMs(e.at)!);
    candidates[category] = {
      matched: inv.matched, returned: inv.returned, eligible: accepted.length,
      ...(ages.length > 0 ? { oldestAgeDays: days(Math.max(...ages)) } : {}),
    };
    for (const entry of accepted) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      const at = instantMs(entry.at)!;
      if (category === "purge") {
        purgeBefore = inv.before!;
        purgeFound.push({ at, id: entry.id, item: { id: entry.id } });
      } else {
        archiveFound.push({ at, id: entry.id, item: { id: entry.id, expectState: entry.state as State, expectUpdatedAt: entry.at } });
      }
    }
  }
  for (const category of LOOKUP_CATEGORIES) {
    const def = CATEGORIES[category];
    const inv = usable(def, obs.inventories[category]);
    if (inv !== undefined) noteTerminal(def, inv.entries);
  }

  archiveFound.sort(byAt);
  purgeFound.sort(byAt);
  const maxArchives = profile.history.maxArchivesPerRun;
  const maxPurges = profile.history.maxPurgesPerRun;

  const removeFound: { at: number; id: string; item: string }[] = [];
  if (obs.docker.available && obs.containers.available) {
    const minAge = profile.docker.minAgeHours * HOUR_MS;
    const skipped = { running: 0, unreadableAge: 0, young: 0, unknownRun: 0 };
    for (const container of obs.containers.items) {
      if (container.state === undefined || !STOPPED.includes(container.state)) { skipped.running += 1; continue; }
      const created = dockerTimeMs(container.createdAt);
      if (created === undefined) { skipped.unreadableAge += 1; continue; }
      if (observedMs - created < minAge) { skipped.young += 1; continue; }
      if (!terminalRuns.has(container.run)) { skipped.unknownRun += 1; continue; }
      removeFound.push({ at: created, id: container.id, item: container.id });
    }
    removeFound.sort(byAt);
    const parts = [
      skipped.running > 0 ? `${skipped.running} not stopped` : "",
      skipped.young > 0 ? `${skipped.young} younger than ${profile.docker.minAgeHours}h` : "",
      skipped.unreadableAge > 0 ? `${skipped.unreadableAge} with an unreadable creation time` : "",
      skipped.unknownRun > 0 ? `${skipped.unknownRun} whose run the hub does not list as terminal` : "",
    ].filter((p) => p !== "");
    if (parts.length > 0) notes.push(`containers skipped: ${parts.join(", ")}`);
    if (obs.containers.truncated) notes.push("docker-list cut its list: more containers exist than were read");
  }
  const maxRemovals = profile.limits.maxRemovalsPerRun;

  return fitPlan(
    {
      observedAt: obs.observedAt!,
      findings: capFindings(findings),
      archive: archiveFound.slice(0, maxArchives).map((f) => f.item),
      purge: purgeFound.slice(0, maxPurges).map((f) => f.item),
      ...(purgeFound.length > 0 && purgeBefore !== undefined ? { purgeBefore } : {}),
      dockerRemove: removeFound.slice(0, maxRemovals).map((f) => f.item),
      notes: capNotes(notes),
      candidates,
    },
    {
      archive: { candidates: archiveFound.length, cap: maxArchives },
      purge: { candidates: purgeFound.length, cap: maxPurges },
      dockerRemove: { candidates: removeFound.length, cap: maxRemovals },
    },
  );
}

const TERMINAL_STATES: readonly string[] = ["succeeded", "failed", "canceled"];

function capFindings(findings: Finding[]): Finding[] {
  if (findings.length <= MAX_FINDINGS) return findings;
  return [...findings.slice(0, MAX_FINDINGS - 1), { code: "more-findings", detail: `${findings.length - MAX_FINDINGS + 1} more finding(s) not listed` }];
}

function capNotes(notes: string[]): string[] {
  const clipped = notes.map((n) => clip(n));
  return clipped.length <= MAX_NOTES ? clipped : [...clipped.slice(0, MAX_NOTES - 1), `${clipped.length - MAX_NOTES + 1} more note(s) not listed`];
}

export const bytesOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");

export type Cut = "archive" | "purge" | "dockerRemove";
/** What the world offered for a category and the profile's cap on it; the plan holds at most the smaller, less what the record cannot carry. */
export interface Demand { candidates: number; cap: number }
export type Demands = Record<Cut, Demand>;

const NOUN: Record<Cut, string> = { archive: "archive", purge: "purge", dockerRemove: "removal" };
const REST: Record<Cut, string> = { archive: "candidate(s)", purge: "candidate(s)", dockerRemove: "container(s)" };

/** The note about a category that holds back candidates, from the final count, so a note never contradicts the plan. */
function holdNote(cut: Cut, demand: Demand, planned: number): string | undefined {
  const overCap = Math.max(0, demand.candidates - demand.cap);
  const withinCap = demand.candidates - overCap;
  const droppedForSize = withinCap - planned;
  if (overCap === 0 && droppedForSize === 0) return undefined;
  if (droppedForSize === 0) return `${NOUN[cut]} cap reached: ${planned} planned, ${overCap} more ${REST[cut]} wait for a later run`;
  return `${NOUN[cut]}: ${planned} planned of ${demand.candidates} candidate(s), ${overCap} over the cap of ${demand.cap}, ${droppedForSize} dropped to fit the ${MAX_RECORD_BYTES} byte record; ${demand.candidates - planned} wait for a later run`;
}

const CATEGORY_ORDER: readonly Cut[] = ["archive", "purge", "dockerRemove"];

/**
 * The plan as the record executor will carry it: at most MAX_RECORD_BYTES serialized. `full` holds the capped
 * lists and the notes that do not concern the lists. Over the bound, items are kept round-robin across the three
 * categories (the oldest of each first), so no category is starved while another keeps its items, as many as fit.
 * The notes about caps and cuts are written last, from what the plan finally holds.
 */
export function fitPlan(full: Plan, demands: Demands = demandsOf(full)): Plan {
  const keep = (n: number): Plan => {
    const kept: Record<Cut, number> = { archive: 0, purge: 0, dockerRemove: 0 };
    for (let picked = 0, progress = true; picked < n && progress;) {
      progress = false;
      for (const cut of CATEGORY_ORDER) {
        if (picked < n && kept[cut] < full[cut].length) { kept[cut] += 1; picked += 1; progress = true; }
      }
    }
    const out: Plan = { ...full, archive: full.archive.slice(0, kept.archive), purge: full.purge.slice(0, kept.purge), dockerRemove: full.dockerRemove.slice(0, kept.dockerRemove) };
    if (out.purge.length === 0) delete out.purgeBefore;
    const holds = CATEGORY_ORDER.map((cut) => holdNote(cut, demands[cut], out[cut].length)).filter((note): note is string => note !== undefined);
    out.notes = [...full.notes, ...holds];
    return out;
  };
  const total = full.archive.length + full.purge.length + full.dockerRemove.length;
  const fits = (n: number): boolean => bytesOf(keep(n)) <= MAX_RECORD_BYTES;
  if (fits(total)) return keep(total);
  let lo = 0;
  let hi = total;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(mid)) lo = mid;
    else hi = mid - 1;
  }
  while (lo > 0 && !fits(lo)) lo -= 1;
  const out = keep(lo);
  // A plan whose findings and notes alone are too long gives up their tails too: the record must fit.
  const base = full.notes.length;
  while (bytesOf(out) > MAX_RECORD_BYTES && out.notes.length > base) out.notes.splice(base, 1);
  while (bytesOf(out) > MAX_RECORD_BYTES && out.notes.length > 0) out.notes.pop();
  while (bytesOf(out) > MAX_RECORD_BYTES && out.findings.length > 0) out.findings.pop();
  return out;
}

function demandsOf(plan: Plan): Demands {
  return {
    archive: { candidates: plan.archive.length, cap: plan.archive.length },
    purge: { candidates: plan.purge.length, cap: plan.purge.length },
    dockerRemove: { candidates: plan.dockerRemove.length, cap: plan.dockerRemove.length },
  };
}
