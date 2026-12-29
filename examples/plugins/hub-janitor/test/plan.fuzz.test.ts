// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * A seeded property test of `plan`: random worlds (inventories at the ages that sit on the rules' edges, containers
 * of every state and age, unreachable hubs, a broken clock) and the invariants every plan must keep, whatever the
 * world. The generator is a fixed-seed LCG, so a failure names a case that reproduces.
 */
import { describe, expect, it } from "vitest";
import { MAX_RECORD_BYTES, SAFE_RUN_ID } from "../src/constants.js";
import { lookupRuns } from "../src/observations.js";
import { CANDIDATE_CATEGORIES, CATEGORIES, FINAL_RUN_STATES, RUN_STATES, cutoffOf, dockerTimeMs, instantMs, previewLimit, purgeCandidates, type CandidateCategory, type InventoryEntry, type InventoryObs, type Observations, type PreviewVerdict } from "../src/observations.js";
import { bytesOf, plan, planRecords } from "../src/plan.js";
import { parseProfile, type Profile } from "../src/profile.js";
import { OBSERVED_AT, inspectPayloads, type PreviewSpec } from "../src/samples.js";
import { parseObservations } from "../src/observations.js";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const CASES = 3000;
const STATES = ["succeeded", "failed", "canceled", "running", "queued", "blocked", "paused", "waiting"];
const TERMINAL = ["succeeded", "failed", "canceled"];

function rng(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 1_103_515_245 + 12_345) % 2_147_483_648;
    return s / 2_147_483_648;
  };
}

const pick3 = (rnd: () => number): number => [0, 0.3, 0.8, 0.97][Math.floor(rnd() * 4)]!;

interface World { obs: Observations; profile: Profile; observedMs: number }

function makeWorld(seed: number): World {
  const rnd = rng(seed);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(rnd() * list.length)]!;
  const int = (n: number): number => Math.floor(rnd() * n);
  const ageDay = (): number => 1 + int(40);
  const profile = parseProfile({
    name: "x",
    apply: rnd() < 0.5,
    docker: { minAgeHours: 1 + int(72) },
    limits: { maxRemovalsPerRun: 1 + int(50) },
    history: {
      archiveSucceededAfterDays: ageDay(), archiveCanceledAfterDays: ageDay(), archiveFailedAfterDays: ageDay(), archiveRehearsalsAfterDays: ageDay(), archiveJanitorRunsAfterDays: ageDay(),
      purgeAfterDays: 41 + int(60), maxArchivesPerRun: 1 + int(50), maxPurgesPerRun: 1 + int(20), purgePreviewLimit: 20 + int(481),
    },
  });
  const observedMs = pick([Date.UTC(2028, 1, 29, 0, 0, 0), Date.UTC(2026, 2, 29, 1, 30, 0), Date.UTC(2026, 9, 25, 0, 59, 59, 999), Date.UTC(2026, 11, 31, 23, 59, 59), Date.UTC(2027, 0, 1, 0, 0, 0)]) + int(3);
  const observedAt = new Date(observedMs).toISOString();
  const ids = Array.from({ length: 30 }, (_, i) => `s${i}`);
  const runIds = ids.map((i) => `r-${i}`);

  // A submission is live or archived, never both: the archived scope has its own ids.
  const entry = (archivedScope = false): InventoryEntry => {
    const k = int(ids.length);
    const at = new Date(observedMs - pick([0, 1, 2, 6, 7, 8, 13, 14, 15, 29, 30, 31, 40, 89, 90, 91, 120]) * DAY + pick([-1, 0, 1, -1000, 1000, 0])).toISOString();
    const graph = pick(["hub-janitor", "issue-fix", undefined]);
    return { id: `${archivedScope ? "a" : ""}${ids[k]!}`, runId: `${archivedScope ? "a" : ""}${runIds[k]!}`, state: pick(STATES), at, ...(graph !== undefined ? { graph } : {}), rehearsal: rnd() < 0.3, drained: rnd() < 0.85 };
  };
  const inventories: Partial<Record<CandidateCategory, InventoryObs>> = {};
  for (const c of CANDIDATE_CATEGORIES) {
    if (rnd() < 0.1) continue;
    const def = CATEGORIES[c];
    const n = int(25);
    const entries = Array.from({ length: n }, () => entry(def.scope === "archived"));
    inventories[c] = { reachable: rnd() > 0.05, scope: def.scope, before: rnd() < 0.95 ? cutoffOf(def, profile, observedMs) : observedAt, windowComplete: rnd() < 0.8, entries, matched: n, returned: n, cut: rnd() < 0.2 };
  }
  const items = Array.from({ length: int(60) }, (_, i) => {
    const t = new Date(observedMs - pick([0, 1, 23, 24, 25, 48, 100, 1000]) * HOUR + pick([-1000, 0, 1000]));
    const iso = t.toISOString();
    return {
      id: `c${i}`,
      run: rnd() < 0.1 ? pick(["my app:v1", "x".repeat(199) + "…", "a/b", "", "run:1", "é"]) : rnd() < 0.8 ? pick(runIds) : "r-unknown",
      createdAt: rnd() < 0.95 ? (rnd() < 0.5 ? iso : `${iso.slice(0, 10)} ${iso.slice(11, 19)} +0000 UTC`) : "garbage",
      state: pick(["exited", "running", "created", "dead", "paused", "restarting", undefined]),
    };
  }) as Observations["containers"]["items"];
  // The hub's dry run of the oldest purge candidates: it would purge, refuses or did not say, each with some probability.
  const previews: Observations["previews"] = { asked: [], verdicts: {} };
  const lookups: Observations["lookups"] = { asked: [], states: {} };
  const purgeInv = inventories.purge;
  for (const e of purgeCandidates(purgeInv, profile, observedMs).slice(0, previewLimit(profile))) {
    previews.asked.push(e.id);
    const roll = rnd();
    const verdict: PreviewVerdict | undefined = roll < 0.55 ? { kind: "ok", outcome: rnd() < 0.8 ? "would-remove" : "already-purged" } : roll < 0.8 ? { kind: "blocked", reason: "its worktree has uncommitted changes" } : roll < 0.95 ? { kind: "unknown", reason: "timed out" } : undefined;
    if (verdict !== undefined) previews.verdicts[e.id] = verdict;
  }
  for (const run of [...runIds, ...runIds.map((r) => `a${r}`), "r-unknown", "my app:v1", "a/b", "run:1", "é", "x".repeat(199) + "…"]) if (rnd() < 0.8) lookups.states[run] = { state: pick(RUN_STATES) };
  const obs: Observations = {
    ...(rnd() < 0.97 ? { observedAt } : pick([{}, { observedAt: "1970-01-01" }, { observedAt: "2026-02-30T00:00:00Z" }, { observedAt: "garbage" }])),
    hub: { reachable: rnd() > 0.05, warnings: [], errors: {} },
    docker: { available: rnd() > 0.1 },
    disk: { ok: true, freeBytes: 1e12 },
    containers: { available: rnd() > 0.05, items, total: items.length, truncated: false },
    inventories,
    previews,
    lookups,
    problems: [],
  };
  return { obs, profile, observedMs };
}

// The fuzz runs thousands of random worlds: about 5 s on a fast machine, so vitest's 5 s default timed it out on CI runners.
describe(`plan invariants over ${CASES} random worlds`, { timeout: 120_000 }, () => {
  it("holds every rule of the design for every plan", () => {
    const failures: string[] = [];
    const check = (ok: boolean, what: string, seed: number): void => {
      if (!ok && failures.length < 10) failures.push(`seed ${seed}: ${what}`);
    };
    let nonEmpty = 0;
    for (let seed = 1; seed <= CASES; seed++) {
      const { obs, profile, observedMs } = makeWorld(seed);
      const out = plan(obs, profile);
      const h = profile.history;
      const om = instantMs(obs.observedAt);

      // A missing or invalid clock, or an unreachable hub, plans nothing.
      if (om === undefined || !obs.hub.reachable) {
        check(out.archive.length + out.purge.length + out.dockerRemove.length === 0, "a plan without a clock or hub is not empty", seed);
        continue;
      }
      check(om === observedMs || obs.observedAt !== undefined, "clock", seed);

      const usable = (c: CandidateCategory): InventoryObs | undefined => {
        const inv = obs.inventories[c];
        return inv !== undefined && inv.reachable && inv.before === cutoffOf(CATEGORIES[c], profile, om) && inv.scope === CATEGORIES[c].scope ? inv : undefined;
      };
      const ageFor = (e: InventoryEntry): number | undefined => {
        if (e.rehearsal) return h.archiveRehearsalsAfterDays;
        if (e.graph === "hub-janitor" && (e.state === "succeeded" || e.state === "canceled")) return h.archiveJanitorRunsAfterDays;
        return ({ succeeded: h.archiveSucceededAfterDays, canceled: h.archiveCanceledAfterDays, failed: h.archiveFailedAfterDays } as Record<string, number>)[e.state];
      };

      // Archives: from a usable live entry that is terminal, drained and strictly older than its rule's age.
      for (const item of out.archive) {
        const sources = CANDIDATE_CATEGORIES.filter((c) => c !== "purge").flatMap((c) => usable(c)?.entries ?? []).filter((e) => e.id === item.id && e.at === item.expectUpdatedAt && e.state === item.expectState);
        check(sources.some((e) => TERMINAL.includes(e.state) && e.drained && instantMs(e.at)! < om - ageFor(e)! * DAY), `archive ${item.id} breaks a rule`, seed);
        check(!(item.expectState === "failed" && sources.every((e) => !e.rehearsal && instantMs(e.at)! >= om - h.archiveFailedAfterDays * DAY)), `failed ${item.id} archived early`, seed);
      }
      // Purges: only from the purge inventory, strictly older than purgeAfterDays, with the cutoff the executor re-checks,
      // and only what the hub's own dry run said it would purge: a refused or unknown candidate is never planned.
      const purgeInv = usable("purge");
      const window = new Set(purgeCandidates(obs.inventories.purge, profile, om).slice(0, previewLimit(profile)).map((e) => e.id));
      for (const item of out.purge) {
        check(purgeInv !== undefined && purgeInv.entries.some((e) => e.id === item.id && TERMINAL.includes(e.state) && instantMs(e.at)! < om - h.purgeAfterDays * DAY), `purge ${item.id} breaks a rule`, seed);
        check(window.has(item.id) && obs.previews.verdicts[item.id]?.kind === "ok", `purge ${item.id} is not one the hub would purge`, seed);
      }
      // ... and it is the FIRST maxPurgesPerRun of those the hub would purge, so a refused candidate never takes a slot.
      const wouldPurge = purgeCandidates(obs.inventories.purge, profile, om).slice(0, previewLimit(profile)).filter((e) => obs.previews.verdicts[e.id]?.kind === "ok").map((e) => e.id);
      const cutForSize = out.notes.some((n) => n.includes("dropped to fit"));
      const planned = out.purge.map((i) => i.id);
      check(JSON.stringify(planned) === JSON.stringify(wouldPurge.slice(0, planned.length)) && planned.length <= h.maxPurgesPerRun, "the plan's purges are not the first the hub would purge", seed);
      check(cutForSize || planned.length === Math.min(h.maxPurgesPerRun, wouldPurge.length), "a purge the hub would do was left out without a size cut", seed);
      if (out.purge.length > 0) check(out.purgeBefore === cutoffOf(CATEGORIES.purge, profile, om), "purgeBefore is not the cutoff", seed);
      else check(out.purgeBefore === undefined, "a purgeBefore without a purge", seed);

      // Containers: stopped, old enough, readable, and of a run the hub's lookup says is over.
      let lastCreated = -Infinity;
      for (const id of out.dockerRemove) {
        const container = obs.containers.items.find((x) => x.id === id)!;
        const created = dockerTimeMs(container.createdAt);
        check(["exited", "created", "dead"].includes(container.state ?? ""), `container ${id} is not stopped`, seed);
        check(created !== undefined && om - created >= profile.docker.minAgeHours * HOUR, `container ${id} is too young or unreadable`, seed);
        check(SAFE_RUN_ID.test(container.run), `container ${id} has a label run-lookup refuses`, seed);
        check(FINAL_RUN_STATES.includes(obs.lookups.states[container.run]?.state as never), `container ${id} belongs to no run the hub says is over`, seed);
        check(obs.docker.available && obs.containers.available, "containers planned without Docker", seed);
        if (created !== undefined) {
          check(created >= lastCreated, "removals are not oldest first", seed);
          lastCreated = created;
        }
      }

      // Every run asked about is one run-lookup's schema accepts.
      const looked = lookupRuns(obs.containers, profile, om);
      check(looked.every((r) => SAFE_RUN_ID.test(r)) && new Set(looked).size === looked.length && looked.length <= 100, "a lookup asks about an id the executor refuses", seed);

      // Caps, no duplicates, oldest first.
      check(out.archive.length <= h.maxArchivesPerRun && out.purge.length <= h.maxPurgesPerRun && out.dockerRemove.length <= profile.limits.maxRemovalsPerRun, "a cap is broken", seed);
      const all = [...out.archive.map((i) => i.id), ...out.purge.map((i) => i.id)];
      check(new Set(all).size === all.length, "a duplicate id", seed);
      check(new Set(out.dockerRemove).size === out.dockerRemove.length, "a duplicate container", seed);
      for (let i = 1; i < out.archive.length; i++) check(out.archive[i - 1]!.expectUpdatedAt <= out.archive[i]!.expectUpdatedAt, "archives are not oldest first", seed);
      if (purgeInv !== undefined) {
        const once = (id: string): InventoryEntry | undefined => (purgeInv.entries.filter((e) => e.id === id).length === 1 ? purgeInv.entries.find((e) => e.id === id) : undefined);
        for (let i = 1; i < out.purge.length; i++) {
          const a = once(out.purge[i - 1]!.id), b = once(out.purge[i]!.id);
          if (a !== undefined && b !== undefined) check(a.at <= b.at, "purges are not oldest first", seed);
        }
      }
      const parts = planRecords(out);
      check(parts.every((part) => bytesOf(part) <= MAX_RECORD_BYTES), "a part of the plan is over the record bound", seed);
      check(JSON.stringify(parts.flatMap((part) => part["archive"])) === JSON.stringify(out.archive), "the parts do not hold every archive once, in order", seed);
      check(JSON.stringify(plan(JSON.parse(JSON.stringify(obs)) as Observations, profile)) === JSON.stringify(out), "the plan is not deterministic", seed);
      if (out.archive.length + out.purge.length + out.dockerRemove.length > 0) nonEmpty += 1;
    }
    expect(failures).toEqual([]);
    // The generator must actually exercise the rules.
    expect(nonEmpty).toBeGreaterThan(CASES / 4);
  });

  it("pages through random refusal patterns and finds exactly the purges a full preview would: only previewed-purgeable ones, at most the cap, oldest first, strictly older than purgeAfterDays", () => {
    const failures: string[] = [];
    for (let seed = 1; seed <= 400; seed++) {
      const rnd = rng(seed * 7919);
      const int = (n: number): number => Math.floor(rnd() * n);
      const cap = 1 + int(20);
      const limit = cap + int(300);
      const profile = parseProfile({ name: "x", history: { maxPurgesPerRun: cap, purgePreviewLimit: Math.min(500, limit) } });
      const n = int(250);
      const refusedShare = pick3(rnd);
      const entries = Array.from({ length: n }, (_, i) => ({ id: `a-${String(i).padStart(4, "0")}`, runId: `run-a-${i}`, state: "succeeded" as const, archivedAt: new Date(Date.parse(OBSERVED_AT) - (91 + int(40)) * DAY - int(3) * 1000 * 60 - int(100_000) * 17 + (i % 2) * 0).toISOString() }));
      // Entries sharing one archive instant are rare and few (a page holds dozens): the cursor is inclusive, so up to a page of ties is safe.
      const previews: Record<string, PreviewSpec> = {};
      for (const e of entries) {
        const roll = rnd();
        if (roll < refusedShare) previews[e.id] = { refused: "its worktree has uncommitted changes" };
        else if (roll < refusedShare + 0.05) previews[e.id] = { timedOut: true };
      }
      // A page of 1/8 of the limit at least, so the ten pages a run may read can cover it; ties on archivedAt are real.
      const pageSize = Math.max(2, Math.ceil(profile.history.purgePreviewLimit / 8) + int(40));
      const payloads = inspectPayloads({ hub: { reachable: true }, docker: { up: true, containers: [] }, freeGiB: 100, inventories: { purge: entries }, previews, pageSize }, profile);
      const obs = parseObservations(payloads, profile);
      const out = plan(obs, profile);
      const cutoff = Date.parse(OBSERVED_AT) - profile.history.purgeAfterDays * DAY;
      const oracle = [...entries].filter((e) => Date.parse(e.archivedAt) < cutoff).sort((a, b) => Date.parse(a.archivedAt) - Date.parse(b.archivedAt) || (a.id < b.id ? -1 : 1))
        .slice(0, profile.history.purgePreviewLimit).filter((e) => previews[e.id] === undefined || !("refused" in previews[e.id]!) && !("timedOut" in previews[e.id]!)).slice(0, cap).map((e) => e.id);
      const planned = out.purge.map((i) => i.id);
      const ok = (cond: boolean, what: string): void => { if (!cond && failures.length < 10) failures.push(`seed ${seed}: ${what}`); };
      ok(JSON.stringify(planned) === JSON.stringify(oracle.slice(0, planned.length)) && planned.length <= cap, `planned ${planned.length} is not the oracle's prefix (${oracle.length})`);
      ok(planned.every((id) => previews[id] === undefined || (!("refused" in previews[id]!) && !("timedOut" in previews[id]!))), "a refused or unknown candidate was planned");
      ok(planned.every((id) => Date.parse(entries.find((e) => e.id === id)!.archivedAt) < cutoff), "a candidate not older than purgeAfterDays was planned");
      ok(payloads.length <= 4 + 5 + 10 + 25 + 2, `${payloads.length} inspect jobs`);
      ok(!obs.problems.length, "problems");
      if (!out.notes.some((x) => x.includes("dropped to fit"))) ok(planned.length === oracle.length, `the plan has ${planned.length} purges, a full preview ${oracle.length}`);
    }
    expect(failures).toEqual([]);
  });

  it("is a pure function of its inputs: the profile and observations are left as they were", () => {
    const { obs, profile } = makeWorld(7);
    const before = JSON.stringify([obs, profile]);
    plan(obs, profile);
    expect(JSON.stringify([obs, profile])).toBe(before);
  });
});
