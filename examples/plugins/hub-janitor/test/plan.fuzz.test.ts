// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * A seeded property test of `plan`: random worlds (inventories at the ages that sit on the rules' edges, containers
 * of every state and age, unreachable hubs, a broken clock) and the invariants every plan must keep, whatever the
 * world. The generator is a fixed-seed LCG, so a failure names a case that reproduces.
 */
import { describe, expect, it } from "vitest";
import { MAX_RECORD_BYTES } from "../src/constants.js";
import { CANDIDATE_CATEGORIES, CATEGORIES, LOOKUP_CATEGORIES, cutoffOf, dockerTimeMs, instantMs, type InventoryCategory, type InventoryEntry, type InventoryObs, type Observations } from "../src/observations.js";
import { bytesOf, plan } from "../src/plan.js";
import { parseProfile, type Profile } from "../src/profile.js";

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
      purgeAfterDays: 41 + int(60), maxArchivesPerRun: 1 + int(50), maxPurgesPerRun: 1 + int(20),
    },
  });
  const observedMs = pick([Date.UTC(2028, 1, 29, 0, 0, 0), Date.UTC(2026, 2, 29, 1, 30, 0), Date.UTC(2026, 9, 25, 0, 59, 59, 999), Date.UTC(2026, 11, 31, 23, 59, 59), Date.UTC(2027, 0, 1, 0, 0, 0)]) + int(3);
  const observedAt = new Date(observedMs).toISOString();
  const ids = Array.from({ length: 30 }, (_, i) => `s${i}`);
  const runIds = ids.map((i) => `r-${i}`);

  const entry = (): InventoryEntry => {
    const k = int(ids.length);
    const at = new Date(observedMs - pick([0, 1, 2, 6, 7, 8, 13, 14, 15, 29, 30, 31, 40, 89, 90, 91, 120]) * DAY + pick([-1, 0, 1, -1000, 1000, 0])).toISOString();
    const graph = pick(["hub-janitor", "issue-fix", undefined]);
    return { id: ids[k]!, runId: runIds[k]!, state: pick(STATES), at, ...(graph !== undefined ? { graph } : {}), rehearsal: rnd() < 0.3, drained: rnd() < 0.85 };
  };
  const inventories: Partial<Record<InventoryCategory, InventoryObs>> = {};
  for (const c of [...CANDIDATE_CATEGORIES, ...LOOKUP_CATEGORIES]) {
    if (rnd() < 0.1) continue;
    const def = CATEGORIES[c];
    const n = int(25);
    const entries = Array.from({ length: n }, entry);
    inventories[c] = { reachable: rnd() > 0.05, scope: def.scope, before: rnd() < 0.95 ? cutoffOf(def, profile, observedMs) : observedAt, windowComplete: rnd() < 0.8, entries, matched: n, returned: n, cut: rnd() < 0.2 };
  }
  const items = Array.from({ length: int(60) }, (_, i) => {
    const t = new Date(observedMs - pick([0, 1, 23, 24, 25, 48, 100, 1000]) * HOUR + pick([-1000, 0, 1000]));
    const iso = t.toISOString();
    return {
      id: `c${i}`,
      run: rnd() < 0.8 ? pick(runIds) : "r-unknown",
      createdAt: rnd() < 0.95 ? (rnd() < 0.5 ? iso : `${iso.slice(0, 10)} ${iso.slice(11, 19)} +0000 UTC`) : "garbage",
      state: pick(["exited", "running", "created", "dead", "paused", "restarting", undefined]),
    };
  }) as Observations["containers"]["items"];
  const obs: Observations = {
    ...(rnd() < 0.97 ? { observedAt } : pick([{}, { observedAt: "1970-01-01" }, { observedAt: "2026-02-30T00:00:00Z" }, { observedAt: "garbage" }])),
    hub: { reachable: rnd() > 0.05, warnings: [], errors: {} },
    docker: { available: rnd() > 0.1 },
    disk: { ok: true, freeBytes: 1e12 },
    containers: { available: rnd() > 0.05, items, total: items.length, truncated: false },
    inventories,
    problems: [],
  };
  return { obs, profile, observedMs };
}

describe(`plan invariants over ${CASES} random worlds`, () => {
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

      const usable = (c: InventoryCategory): InventoryObs | undefined => {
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
      // Purges: only from the purge inventory, strictly older than purgeAfterDays, with the cutoff the executor re-checks.
      const purgeInv = usable("purge");
      for (const item of out.purge) {
        check(purgeInv !== undefined && purgeInv.entries.some((e) => e.id === item.id && TERMINAL.includes(e.state) && instantMs(e.at)! < om - h.purgeAfterDays * DAY), `purge ${item.id} breaks a rule`, seed);
      }
      if (out.purge.length > 0) check(out.purgeBefore === cutoffOf(CATEGORIES.purge, profile, om), "purgeBefore is not the cutoff", seed);
      else check(out.purgeBefore === undefined, "a purgeBefore without a purge", seed);

      // Containers: stopped, old enough, readable, and of a drained terminal run (an archived row needs no launch).
      const terminal = new Set<string>();
      for (const c of [...CANDIDATE_CATEGORIES, ...LOOKUP_CATEGORIES]) {
        const inv = usable(c);
        if (inv !== undefined) for (const e of inv.entries) if (TERMINAL.includes(e.state) && (CATEGORIES[c].scope === "archived" || e.drained)) terminal.add(e.runId);
      }
      let lastCreated = -Infinity;
      for (const id of out.dockerRemove) {
        const container = obs.containers.items.find((x) => x.id === id)!;
        const created = dockerTimeMs(container.createdAt);
        check(["exited", "created", "dead"].includes(container.state ?? ""), `container ${id} is not stopped`, seed);
        check(created !== undefined && om - created >= profile.docker.minAgeHours * HOUR, `container ${id} is too young or unreadable`, seed);
        check(terminal.has(container.run), `container ${id} belongs to no drained terminal run`, seed);
        check(obs.docker.available && obs.containers.available, "containers planned without Docker", seed);
        if (created !== undefined) {
          check(created >= lastCreated, "removals are not oldest first", seed);
          lastCreated = created;
        }
      }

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
      check(bytesOf(out) <= MAX_RECORD_BYTES, "the plan is over the record bound", seed);
      check(JSON.stringify(plan(JSON.parse(JSON.stringify(obs)) as Observations, profile)) === JSON.stringify(out), "the plan is not deterministic", seed);
      if (out.archive.length + out.purge.length + out.dockerRemove.length > 0) nonEmpty += 1;
    }
    expect(failures).toEqual([]);
    // The generator must actually exercise the rules.
    expect(nonEmpty).toBeGreaterThan(CASES / 4);
  });

  it("is a pure function of its inputs: the profile and observations are left as they were", () => {
    const { obs, profile } = makeWorld(7);
    const before = JSON.stringify([obs, profile]);
    plan(obs, profile);
    expect(JSON.stringify([obs, profile])).toBe(before);
  });
});
