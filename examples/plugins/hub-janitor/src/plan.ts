// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The plan: a pure function of the observations and the profile. No clock (the
 * only "now" is the `observedAt` of `hub-health`), no random choice, bounded
 * output. The executors re-verify every item at the moment of the write, so the
 * plan is advice; its job is to be small, ordered, explained and the same every
 * time it is computed, which is how the validator checks it.
 */
import { DAY_MS, GIB, HOUR_MS, LOOKUP_FACTOR, MAX_PURGE_BATCH, MAX_RECORD_BYTES, SAFE_RUN_ID } from "./constants.js";
import {
  CANDIDATE_CATEGORIES, CATEGORIES, FINAL_RUN_STATES, STOPPED_STATES, belongs, byAt, cutoffOf, dockerTimeMs, instantMs, overHighWater, purgeCandidates, retainedOf, selectArchives,
  type CandidateCategory, type CategoryDef, type InventoryObs, type Observations, type RunState, type State,
} from "./observations.js";
import type { Profile } from "./profile.js";

export interface Finding { code: string; detail: string }
/**
 * The recorded plan is compact: it carries no per-item reasons (the validator recomputes the plan from the inspect evidence, so
 * a reason is derived, never evidence) and the purge cutoff once, not per item. A plan with more archives and purges than one
 * record carries is recorded in parts (`planRecords`).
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
  /** Succeeded only, over the high-water mark: listed runs younger than their configured age, which may be archived early (`matched` and `returned` count them too). */
  mayBeEarly?: number;
  /** Purge only: how the hub's own dry run judged the oldest candidates (`previewed` of them). */
  previewed?: number;
  wouldPurge?: number;
  blocked?: number;
  unknown?: number;
}

export interface Plan {
  observedAt?: string;
  findings: Finding[];
  archive: ArchiveItem[];
  /** How many of `archive`, the last ones, are succeeded runs younger than their configured age, taken because the hub is over the high-water mark. */
  archiveEarly?: number;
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

const clip = (s: string, max = MAX_TEXT): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
const days = (ms: number): number => Math.max(0, Math.floor(ms / DAY_MS));

function emptyPlan(findings: Finding[], notes: string[], observedAt?: string): Plan {
  return { ...(observedAt !== undefined ? { observedAt } : {}), findings, archive: [], purge: [], dockerRemove: [], notes, candidates: {} };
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
  const over = overHighWater(obs.hub, profile);
  let unlistedDue = 0;
  const hostFindings = findings.length;
  let purgeBefore: string | undefined;

  const usable = (def: CategoryDef, inv: InventoryObs | undefined): InventoryObs | undefined => {
    if (inv === undefined) return undefined;
    if (!inv.reachable) {
      add("inventory-unavailable", `${def.label}: ${inv.problem ?? "the hub did not answer"}`);
      return undefined;
    }
    const expected = cutoffOf(def, profile, observedMs, over);
    if (inv.before !== expected || (inv.scope !== undefined && inv.scope !== def.scope)) {
      add("inventory-mismatch", `${def.label}: the inventory answered ${inv.scope ?? "?"} before ${inv.before ?? "?"}, not ${def.scope} before ${expected}; it is ignored`);
      return undefined;
    }
    if (!inv.windowComplete) add("hub-window-incomplete", `${def.label}: the hub's list window may hide older runs`);
    // Over the high-water mark the succeeded inventory lists younger runs too: once it reached them, nothing past its age is left unlisted.
    const dueBefore = instantMs(cutoffOf(def, profile, observedMs))!;
    if (inv.cut && !inv.entries.some((e) => instantMs(e.at)! >= dueBefore)) {
      add("more-remains", `${def.label}: ${inv.matched} match, ${inv.returned} listed; the rest wait for a later run`);
      if (def.id !== "purge" && inv.before === cutoffOf(def, profile, observedMs)) unlistedDue += Math.max(0, inv.matched - inv.returned);
    }
    return inv;
  };

  for (const category of CANDIDATE_CATEGORIES) {
    const def = CATEGORIES[category];
    const inv = usable(def, obs.inventories[category]);
    if (inv === undefined) continue;
    const beforeMs = instantMs(inv.before)!;
    const dueBefore = instantMs(cutoffOf(def, profile, observedMs))!;
    const old = inv.entries.filter((e) => belongs(def, e, beforeMs));
    const accepted = old.filter((e) => instantMs(e.at)! < dueBefore);
    const ages = accepted.map((e) => observedMs - instantMs(e.at)!);
    candidates[category] = {
      matched: inv.matched, returned: inv.returned, eligible: accepted.length,
      ...(ages.length > 0 ? { oldestAgeDays: days(Math.max(...ages)) } : {}),
      ...(old.length > accepted.length ? { mayBeEarly: old.length - accepted.length } : {}),
    };
    if (category === "purge" && accepted.length > 0) purgeBefore = inv.before!;
  }

  const selected = selectArchives(obs.inventories, obs.hub, profile, observedMs);
  const maxArchives = profile.history.maxArchivesPerRun;
  const waiting = selected.due.length + unlistedDue - (selected.chosen.length - selected.early);
  // Below the cap nothing listed waits: what a hub matched and did not list has its own finding.
  if (selected.chosen.length === maxArchives && waiting > 0) notes.push(`archive cap reached: ${maxArchives} planned, ${waiting} more candidate(s) wait for a later run`);
  if (over) {
    const retained = retainedOf(obs.hub)!;
    const mark = profile.history.highWaterSubmissions!;
    const left = retained - selected.chosen.length;
    // Before the inventories' own findings, so the headline names it.
    findings.splice(hostFindings, 0, { code: "over-high-water", detail: clip(`${retained} submissions retained, over the mark of ${mark}: ${selected.early} succeeded run(s) planned before their ${profile.history.archiveSucceededAfterDays} days, oldest first, none under a day old; ${left} left${left > mark ? ", still over the mark" : ""}`) });
  }

  // Purges: only what the hub's own dry run says it would purge. The oldest candidates were previewed (the hub refuses a
  // dirty worktree, extra branch commits or a live controller, and the janitor never forces), so a candidate the hub
  // refuses cannot take a slot every day; one whose preview did not answer is not planned this run.
  const purgeVerdicts = purgePreviewOf(obs, profile, observedMs);
  if (candidates.purge !== undefined) {
    candidates.purge = { ...candidates.purge, previewed: purgeVerdicts.previewed, wouldPurge: purgeVerdicts.ok.length, blocked: purgeVerdicts.blocked.length, unknown: purgeVerdicts.unknown.length };
  }
  if (obs.previews.problem !== undefined) add("purge-preview-unavailable", `the hub's purge preview: ${obs.previews.problem}`);
  if (purgeVerdicts.previewed > 0 && purgeVerdicts.previewed > purgeVerdicts.ok.length) {
    notes.push(`purge: ${purgeVerdicts.previewed} previewed, ${purgeVerdicts.ok.length} the hub would purge, ${purgeVerdicts.blocked.length} blocked by the hub, ${purgeVerdicts.unknown.length} unknown (not planned)`);
  }
  if (purgeVerdicts.notPreviewed > 0) notes.push(notPreviewedText(purgeVerdicts.notPreviewed));
  if (obs.previews.refusedUnasked !== undefined) notes.push(`${obs.previews.refusedUnasked} more archived run(s) old enough to purge were refused by the hub before and not asked about again`);

  const maxPurges = profile.history.maxPurgesPerRun;

  const removeFound: { at: number; id: string; item: string }[] = [];
  if (obs.docker.available && obs.containers.available) {
    const minAge = profile.docker.minAgeHours * HOUR_MS;
    const skipped = { running: 0, unreadableAge: 0, young: 0, notLooked: 0, badLabel: 0 };
    const byState: Partial<Record<RunState, number>> = {};
    for (const container of obs.containers.items) {
      if (container.state === undefined || !STOPPED_STATES.includes(container.state)) { skipped.running += 1; continue; }
      const created = dockerTimeMs(container.createdAt);
      if (created === undefined) { skipped.unreadableAge += 1; continue; }
      if (observedMs - created < minAge) { skipped.young += 1; continue; }
      if (!SAFE_RUN_ID.test(container.run)) { skipped.badLabel += 1; continue; }
      // Its run is over only if the hub's own lookup of that run says so (the lookup `docker-remove` repeats before every removal).
      const lookup = obs.lookups.states[container.run];
      if (lookup === undefined) { skipped.notLooked += 1; continue; }
      byState[lookup.state] = (byState[lookup.state] ?? 0) + 1;
      if (FINAL_RUN_STATES.includes(lookup.state)) removeFound.push({ at: created, id: container.id, item: container.id });
    }
    removeFound.sort(byAt);
    const parts = [
      skipped.running > 0 ? `${skipped.running} not stopped` : "",
      skipped.young > 0 ? `${skipped.young} younger than ${profile.docker.minAgeHours}h` : "",
      skipped.unreadableAge > 0 ? `${skipped.unreadableAge} with an unreadable creation time` : "",
    ].filter((p) => p !== "");
    if (parts.length > 0) notes.push(`containers skipped: ${parts.join(", ")}`);
    const looked = RUN_STATES_ORDER.filter((state) => (byState[state] ?? 0) > 0).map((state) => `${byState[state]} ${state}`);
    if (looked.length > 0 || skipped.notLooked > 0) {
      notes.push(`container runs by hub lookup: ${[...looked, ...(skipped.notLooked > 0 ? [`${skipped.notLooked} not looked up (beyond the cap of ${LOOKUP_FACTOR * profile.limits.maxRemovalsPerRun} runs)`] : [])].join(", ")}`);
    }
    if (skipped.badLabel > 0) notes.push(`${skipped.badLabel} container(s) with a label that is not a valid run id: never removed`);
    if (obs.lookups.problem !== undefined) add("run-lookup-unavailable", `the hub's run lookup: ${obs.lookups.problem}`);
    if (obs.containers.truncated) notes.push("docker-list cut its list: more containers exist than were read");
  }
  const maxRemovals = profile.limits.maxRemovalsPerRun;

  return fitPlan(
    {
      observedAt: obs.observedAt!,
      findings: capFindings(findings),
      archive: selected.chosen.map(({ entry }) => ({ id: entry.id, expectState: entry.state as State, expectUpdatedAt: entry.at })),
      ...(selected.early > 0 ? { archiveEarly: selected.early } : {}),
      purge: purgeVerdicts.ok.slice(0, maxPurges).map((id) => ({ id })),
      ...(purgeVerdicts.ok.length > 0 && purgeBefore !== undefined ? { purgeBefore } : {}),
      dockerRemove: removeFound.slice(0, maxRemovals).map((f) => f.item),
      notes: capNotes(notes),
      candidates,
    },
    {
      // Candidates not previewed because the cap was already met still wait for a later run (otherwise the not-previewed note says so).
      purge: { candidates: purgeVerdicts.ok.length + (purgeVerdicts.ok.length >= maxPurges ? purgeVerdicts.unasked : 0), cap: maxPurges },
      dockerRemove: { candidates: removeFound.length, cap: maxRemovals },
    },
  );
}

const RUN_STATES_ORDER: readonly RunState[] = ["live-terminal-drained", "archived", "purged", "live-terminal-undrained", "live-nonterminal", "unknown"];

/** Said when the preview limit (or the end of the pages) left purge candidates unasked and fewer than `maxPurgesPerRun` purgeable ones were found. */
export const notPreviewedText = (n: number): string => `${n} purge candidates were not previewed; if blocked entries persist, review them with \`graphloom hub purge <id> --dry-run\` and purge them deliberately with --force`;

/** What the hub's dry run said about the previewed purge candidates, oldest first. */
export interface PurgePreviewResult {
  /** Candidates the purge inventory listed and the plan accepted. */
  candidates: number;
  /** How many of them were previewed (the oldest). */
  previewed: number;
  /** Ids the hub would purge. */
  ok: string[];
  blocked: { id: string; reason: string }[];
  unknown: { id: string; reason: string }[];
  /** Candidates left unasked when the run ended without finding `maxPurgesPerRun` purgeable ones. */
  notPreviewed: number;
  /** Candidates not previewed, whatever the reason (the cap stopped the previews, or the limit did). */
  unasked: number;
}

/**
 * The purge candidates the hub was asked about (oldest first), sorted into what the hub would purge, what it refuses (with
 * its reason) and what is not known (no answer, a timeout, a hub that could not be relied on). Pure; a previewed candidate
 * with no verdict is unknown, never purgeable. `notPreviewed` counts the candidates the preview limit (or the end of the
 * pages) left unasked, which matters only when fewer than `maxPurgesPerRun` purgeable ones were found.
 */
export function purgePreviewOf(obs: Observations, profile: Profile, observedMs: number | undefined = instantMs(obs.observedAt)): PurgePreviewResult {
  const candidates = observedMs === undefined ? [] : purgeCandidates(obs.inventories.purge, profile, observedMs);
  const asked = new Set(obs.previews.asked);
  const window = candidates.filter((e) => asked.has(e.id));
  const result: PurgePreviewResult = { candidates: candidates.length, previewed: window.length, ok: [], blocked: [], unknown: [], notPreviewed: 0, unasked: 0 };
  for (const { id } of window) {
    const verdict = obs.previews.verdicts[id];
    if (verdict?.kind === "ok") result.ok.push(id);
    else if (verdict?.kind === "blocked") result.blocked.push({ id, reason: verdict.reason });
    else result.unknown.push({ id, reason: verdict?.reason ?? "no preview answered for it" });
  }
  const matched = obs.inventories.purge?.matched ?? candidates.length;
  result.unasked = Math.max(0, Math.max(candidates.length, matched) - window.length);
  if (result.ok.length < profile.history.maxPurgesPerRun) result.notPreviewed = result.unasked;
  return result;
}

function capFindings(findings: Finding[]): Finding[] {
  if (findings.length <= MAX_FINDINGS) return findings;
  return [...findings.slice(0, MAX_FINDINGS - 1), { code: "more-findings", detail: `${findings.length - MAX_FINDINGS + 1} more finding(s) not listed` }];
}

function capNotes(notes: string[]): string[] {
  const clipped = notes.map((n) => clip(n));
  return clipped.length <= MAX_NOTES ? clipped : [...clipped.slice(0, MAX_NOTES - 1), `${clipped.length - MAX_NOTES + 1} more note(s) not listed`];
}

export const bytesOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");

export type Cut = "purge" | "dockerRemove";
/** What the world offered for a category and the profile's cap on it; the plan holds at most the smaller, less what the record cannot carry. */
export interface Demand { candidates: number; cap: number }
export type Demands = Record<Cut, Demand>;

const NOUN: Record<Cut, string> = { purge: "purge", dockerRemove: "removal" };
const REST: Record<Cut, string> = { purge: "candidate(s)", dockerRemove: "container(s)" };

/** The note about a category that holds back candidates, from the final count, so a note never contradicts the plan. */
function holdNote(cut: Cut, demand: Demand, planned: number): string | undefined {
  const overCap = Math.max(0, demand.candidates - demand.cap);
  const withinCap = demand.candidates - overCap;
  const droppedForSize = withinCap - planned;
  if (overCap === 0 && droppedForSize === 0) return undefined;
  if (droppedForSize === 0) return `${NOUN[cut]} cap reached: ${planned} planned, ${overCap} more ${REST[cut]} wait for a later run`;
  return `${NOUN[cut]}: ${planned} planned of ${demand.candidates} candidate(s), ${overCap} over the cap of ${demand.cap}, ${droppedForSize} dropped to fit the ${MAX_RECORD_BYTES} byte record; ${demand.candidates - planned} wait for a later run`;
}

const CATEGORY_ORDER: readonly Cut[] = ["purge", "dockerRemove"];

/** More purges than one batch are spread over the plan's records like its archives; one batch stays in the first record. */
const spreadsPurges = (plan: Plan): boolean => plan.purge.length > MAX_PURGE_BATCH;

/** The plan's first record without its archives (and more than a batch of purges), which further records can carry. */
const headOf = (plan: Plan): Record<string, unknown> => ({ ...plan, archive: [], ...(spreadsPurges(plan) ? { purge: [] } : {}), parts: 99 });

/**
 * The plan within what its records carry: everything but the archives in one record of at most MAX_RECORD_BYTES. `full` holds
 * the capped lists and the notes that do not concern the lists. Over the bound, purges and removals are kept round-robin (the
 * oldest of each first), so neither is starved while the other keeps its items, as many as fit. The archives, and purges of
 * more than one batch, are never cut: `planRecords` spreads them. The notes about caps and cuts are written last, from what the plan finally holds.
 */
export function fitPlan(full: Plan, demands: Demands = demandsOf(full)): Plan {
  const spread = spreadsPurges(full);
  const keep = (n: number): Plan => {
    const kept: Record<Cut, number> = { purge: spread ? full.purge.length : 0, dockerRemove: 0 };
    for (let picked = 0, progress = true; picked < n && progress;) {
      progress = false;
      for (const cut of CATEGORY_ORDER) {
        if (picked < n && kept[cut] < full[cut].length) { kept[cut] += 1; picked += 1; progress = true; }
      }
    }
    const out: Plan = { ...full, purge: full.purge.slice(0, kept.purge), dockerRemove: full.dockerRemove.slice(0, kept.dockerRemove) };
    if (out.purge.length === 0) delete out.purgeBefore;
    const holds = CATEGORY_ORDER.map((cut) => holdNote(cut, demands[cut], out[cut].length)).filter((note): note is string => note !== undefined);
    out.notes = [...full.notes, ...holds];
    return out;
  };
  const total = (spread ? 0 : full.purge.length) + full.dockerRemove.length;
  const over = (plan: Plan): boolean => bytesOf(headOf(plan)) > MAX_RECORD_BYTES;
  const fits = (n: number): boolean => !over(keep(n));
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
  while (over(out) && out.notes.length > base) out.notes.splice(base, 1);
  while (over(out) && out.notes.length > 0) out.notes.pop();
  while (over(out) && out.findings.length > 0) out.findings.pop();
  return out;
}

function demandsOf(plan: Plan): Demands {
  return {
    purge: { candidates: plan.purge.length, cap: plan.purge.length },
    dockerRemove: { candidates: plan.dockerRemove.length, cap: plan.dockerRemove.length },
  };
}

/**
 * The plan as the `record` jobs carry it, each within MAX_RECORD_BYTES: the plan itself when it fits one, else the plan with the
 * first of its archives and `parts`, and then as many `{ part, parts, archive }` as the rest takes, with `purge` where more than a
 * batch of purges follows the archives. Together they hold every planned item once, in the plan's order.
 */
export function planRecords(plan: Plan): Record<string, unknown>[] {
  if (bytesOf(plan) <= MAX_RECORD_BYTES) return [{ ...plan }];
  const spread = spreadsPurges(plan);
  const groups: { archive: ArchiveItem[]; purge: PurgeItem[] }[] = [{ archive: [], purge: [] }];
  let room = MAX_RECORD_BYTES - bytesOf(headOf(plan));
  const partRoom = MAX_RECORD_BYTES - bytesOf({ part: 99, parts: 99, archive: [], ...(spread ? { purge: [] } : {}) });
  const groupFor = (item: ArchiveItem | PurgeItem): { archive: ArchiveItem[]; purge: PurgeItem[] } => {
    const size = bytesOf(item) + 1;
    if (size > room) { groups.push({ archive: [], purge: [] }); room = partRoom; }
    room -= size;
    return groups.at(-1)!;
  };
  for (const item of plan.archive) groupFor(item).archive.push(item);
  if (spread) for (const item of plan.purge) groupFor(item).purge.push(item);
  return groups.map(({ archive, purge }, i) => (i === 0
    ? { ...plan, archive, ...(spread ? { purge } : {}), parts: groups.length }
    : { part: i + 1, parts: groups.length, archive, ...(purge.length > 0 ? { purge } : {}) }));
}
