// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/** More runs to archive than one inventory page, one record or one write batch holds, and a hub over the high-water mark. */
import { describe, expect, it } from "vitest";
import { createGraph, parseObservations, parseProfile, plan, type Plan } from "../src/index.js";
import { MAX_ARCHIVE_PAGES, MAX_RECORD_BYTES } from "../src/constants.js";
import { bytesOf, planRecords } from "../src/plan.js";
import { scenarioOf } from "../src/rehearsal.js";
import { OBSERVED_AT, inspectPayloads, runOf, type LiveEntry, type World } from "../src/samples.js";
import { drive, type Reads } from "./driver.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const P = "graphloom.hub-maintenance/";
/** Entries of real length, `ageHours` old: about 75 of them fit the 16 KiB of one inventory reply. */
const PAGE = 75;
let next = 0;
const run = (state: LiveEntry["state"], ageHours: number, over: Partial<LiveEntry> = {}): LiveEntry => {
  const id = `${String(next++).padStart(8, "0")}-1111-2222-3333-444455556666`;
  return { id: `s-${id}`, runId: `hub-${id}`, state, updatedAt: new Date(Date.parse(OBSERVED_AT) - ageHours * HOUR).toISOString(), graph: "release", ...over };
};
const many = (n: number, state: LiveEntry["state"], ageHours: (i: number) => number, over: Partial<LiveEntry> = {}): LiveEntry[] => Array.from({ length: n }, (_, i) => run(state, ageHours(i), over));
const world = (inventories: NonNullable<World["inventories"]>, retained?: number, over: Partial<World> = {}): World => ({
  hub: { reachable: true, ...(retained !== undefined ? { counts: { succeeded: retained } } : {}) }, docker: { up: true, containers: [] }, freeGiB: 100, honourCutoff: true, pageSize: PAGE, inventories, ...over,
});
const profileOf = (history: Record<string, number> = {}, apply = false) => parseProfile({ name: "x", apply, history: { maxArchivesPerRun: 500, highWaterSubmissions: 500, ...history } });
const planOf = (w: World, profile = profileOf()): Plan => plan(parseObservations(inspectPayloads(w, profile), profile), profile);
const ids = (list: { id: string }[]): string[] => list.map((i) => i.id);
const age = (item: { expectUpdatedAt: string }): number => Date.parse(OBSERVED_AT) - Date.parse(item.expectUpdatedAt);
const pagesOf = (w: World, profile = profileOf()): number => inspectPayloads(w, profile).filter((p) => p["operation"] === "run-inventory" && p["notBefore"] !== undefined && p["scope"] === "live").length;
const oldest = (...lists: LiveEntry[][]): string[] => ids(lists.flat().sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt) || (a.id < b.id ? -1 : 1)));

describe("a backlog of runs past their age", () => {
  it("archives all 500 due runs in one run, in batches of 50, within the declared job budget, and reports it", () => {
    const config = { name: "hub-janitor", apply: true, history: { maxArchivesPerRun: 500, highWaterSubmissions: 500 } };
    const inventories = { succeeded: many(400, "succeeded", (i) => 24 * 20 + i), canceled: many(60, "canceled", (i) => 24 * 16 + i * 3), failed: many(40, "failed", (i) => 24 * 31 + i) };
    const driven500 = runOf(world(inventories, 700), parseProfile(config));
    const jobs = createGraph().describe(config).defaultBudgets!.jobs!;
    const driven = drive({ config, reads: scenarioOf(driven500).reads as Reads, budgets: { jobs }, maxSteps: 2 * jobs });
    expect(driven.last.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const archives = driven.jobs.filter((j) => j.executor!.id === `${P}hub-archive`).map((j) => (j.input as { items: { id: string }[] }).items);
    expect(archives.map((items) => items.length)).toEqual(Array(10).fill(50));
    expect(archives.flat().map((i) => i.id)).toEqual(oldest(inventories.succeeded, inventories.canceled, inventories.failed));
    expect(driven.jobs.length).toBeLessThanOrEqual(45);
    for (const job of driven.jobs) if (job.executor!.id === `${P}record`) expect(bytesOf((job.input as { data: unknown }).data)).toBeLessThanOrEqual(MAX_RECORD_BYTES);
    const report = (driven.jobs.at(-1)!.input as { data: Record<string, any> }).data;
    expect(report["headline"]).toMatch(/^applied: archived 500, purged 0/);
    expect(report["queue"]).toEqual({ retained: 700, highWater: 500, afterwards: 200 });
    // 500 ids do not fit the record: the report keeps the oldest beside its findings and notes and says where the rest are.
    expect(report["result"].archived.length).toBeGreaterThanOrEqual(150);
    expect(report["result"].archived.length + report["cut"]["result.archived"]).toBe(500);
    expect(report["actedCut"]).toMatch(/whole/);
    expect(report["findings"].map((f: { code: string }) => f.code)).toEqual(["over-high-water"]);
  });

  it("stays within the declared budget at the largest settings a profile allows: 1,000 archives, 500 refused purge previews", () => {
    const config = { name: "hub-janitor", apply: true, history: { maxArchivesPerRun: 1000, purgePreviewLimit: 500 } };
    const purge = Array.from({ length: 500 }, (_, i) => ({ id: `s-old-${i}`, runId: `run-old-${i}`, state: "succeeded" as const, archivedAt: new Date(Date.parse(OBSERVED_AT) - (900 - i) * DAY).toISOString() }));
    const w = world({ succeeded: many(300, "succeeded", (i) => 24 * 20 + i), canceled: many(300, "canceled", (i) => 24 * 20 + i), failed: many(300, "failed", (i) => 24 * 31 + i), rehearsal: many(300, "succeeded", (i) => 24 * 20 + i, { rehearsal: true }), purge }, 1500,
      { pageSize: 48, previews: Object.fromEntries(purge.map((e) => [e.id, { refused: "its worktree has uncommitted changes" }])) });
    const biggest = runOf(w, parseProfile(config));
    expect(biggest.plan.archive).toHaveLength(1000);
    const jobs = createGraph().describe(config).defaultBudgets!.jobs!;
    const driven = drive({ config, reads: scenarioOf(biggest).reads as Reads, budgets: { jobs }, maxSteps: 2 * jobs });
    expect(driven.last.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(driven.jobs.length).toBeLessThanOrEqual(121);
  }, 120_000);

  it("reads only the pages that can change the plan, from the category that is furthest behind", () => {
    // 150 canceled runs all older than any succeeded one: a cap of 100 is met by the canceled ones, so the succeeded are not paged.
    const w = world({ succeeded: many(200, "succeeded", (i) => 24 * 20 + i), canceled: many(150, "canceled", (i) => 24 * 60 + i) });
    const p = planOf(w, profileOf({ maxArchivesPerRun: 100 }));
    expect(pagesOf(w, profileOf({ maxArchivesPerRun: 100 }))).toBe(1);
    expect(ids(p.archive)).toEqual(oldest(w.inventories!["canceled"] as LiveEntry[]).slice(0, 100));
    expect(p.notes).toContain("archive cap reached: 100 planned, 250 more candidate(s) wait for a later run");
  });

  it("ends a category's paging when a page adds nothing new, archives what it has, and reads at most MAX_ARCHIVE_PAGES", () => {
    const repeat = world({ succeeded: many(200, "succeeded", (i) => 24 * 20 + i) }, undefined, { repeatFirstPage: true });
    expect(pagesOf(repeat)).toBe(1);
    const p = planOf(repeat);
    expect(p.archive).toHaveLength(PAGE);
    expect(p.findings).toEqual([{ code: "more-remains", detail: "succeeded runs to archive: 200 match, 75 listed; the rest wait for a later run" }]);
    // More runs than a page holds sharing one instant: the listed ones go this run, so the next run lists the others.
    expect(planOf(world({ succeeded: many(100, "succeeded", () => 24 * 20) })).archive).toHaveLength(PAGE);
    expect(pagesOf(world({ succeeded: many(200, "succeeded", (i) => 24 * 20 + i) }, undefined, { pageSize: 3 }))).toBe(MAX_ARCHIVE_PAGES);
  });

  it("plans, over random worlds, exactly what a hub that listed everything in one call would give", () => {
    let seed = 20261229;
    const int = (n: number): number => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return Math.floor((seed / 2_147_483_648) * n); };
    for (let i = 0; i < 150; i++) {
      const inventories = {
        succeeded: many(int(160), "succeeded", () => 1 + int(24 * 30)), canceled: many(int(90), "canceled", () => 1 + int(24 * 30)), failed: many(int(60), "failed", () => 1 + int(24 * 60)),
        rehearsal: many(int(40), "failed", () => 1 + int(24 * 5), { rehearsal: true }), janitor: many(int(20), "succeeded", () => 1 + int(24 * 20), { graph: "hub-janitor" }),
      };
      const retained = Object.values(inventories).reduce((n, list) => n + list.length, 0) + int(50);
      const profile = profileOf({ maxArchivesPerRun: 1 + int(250), highWaterSubmissions: 1 + int(400) });
      const paged = planOf(world(inventories, retained, { pageSize: 12 + int(80) }), profile);
      const whole = planOf(world(inventories, retained, { pageSize: 10_000 }), profile);
      expect({ archive: ids(paged.archive), early: paged.archiveEarly }, `case ${i}`).toEqual({ archive: ids(whole.archive), early: whole.archiveEarly });
      const before = new Set(paged.archive.slice(0, paged.archive.length - (paged.archiveEarly ?? 0)));
      for (const item of paged.archive) if (!before.has(item)) expect(item.expectState === "succeeded" && age(item) > DAY && age(item) <= 14 * DAY).toBe(true);
    }
  }, 120_000);
});

describe("over the high-water mark", () => {
  it("archives succeeded runs before their age, oldest first, only until the hub is back at the mark, and says so", () => {
    const due = many(10, "succeeded", (i) => 24 * 20 + i);
    const young = many(200, "succeeded", (i) => 25 + i);
    const w = world({ succeeded: [...due, ...young] }, 612);
    const p = planOf(w);
    expect(p.archiveEarly).toBe(102);
    expect(ids(p.archive)).toEqual([...oldest(due), ...oldest(young).slice(0, 102)]);
    expect(p.findings).toEqual([{ code: "over-high-water", detail: "612 submissions retained, over the mark of 500: 102 succeeded run(s) planned before their 14 days, oldest first, none under a day old; 500 left" }]);
    expect(p.candidates.succeeded).toMatchObject({ eligible: 10, mayBeEarly: expect.any(Number) });
    const applied = runOf(w, profileOf({}, true));
    const report = scenarioOf(applied).reads![`${P}record`]!.at(-1) as { data: Record<string, any> };
    expect(report.data["headline"]).toMatch(/^applied: archived 112 \(102 early\)/);
    expect(report.data["planned"]).toMatchObject({ archive: 112, archiveEarly: 102 });
  });

  it("never takes a run of a day or younger, nor a canceled, failed, rehearsal or janitor run before its age, however full the hub is", () => {
    const w = world({
      succeeded: [run("succeeded", 24), run("succeeded", 23), run("succeeded", 24.001)], canceled: many(3, "canceled", () => 24 * 13), failed: many(3, "failed", () => 24 * 29),
      rehearsal: many(3, "succeeded", () => 23, { rehearsal: true }), janitor: many(3, "succeeded", () => 24 * 6, { graph: "hub-janitor" }),
    }, 3000);
    // Whatever the inventories list: the plan checks each entry's age itself.
    for (const honourCutoff of [true, false]) {
      const p = planOf({ ...w, honourCutoff });
      expect(ids(p.archive)).toEqual([w.inventories!["succeeded"]![2]!.id]);
      expect(p.archiveEarly).toBe(1);
      expect(p.findings[0]!.detail).toMatch(/2999 left, still over the mark$/);
    }
  });

  it("runs past their age go first, and early ones only within what maxArchivesPerRun leaves", () => {
    const inventories = { succeeded: [...many(30, "succeeded", (i) => 24 * 15 + i), ...many(100, "succeeded", (i) => 30 + i)], failed: many(20, "failed", (i) => 24 * 31 + i) };
    expect(planOf(world(inventories, 900), profileOf({ maxArchivesPerRun: 50 })).archiveEarly).toBeUndefined();
    expect(planOf(world(inventories, 900), profileOf({ maxArchivesPerRun: 60 }))).toMatchObject({ archiveEarly: 10 });
  });

  it("changes nothing at the mark, under it, or when the hub gives no counts", () => {
    const inventories = { succeeded: many(20, "succeeded", (i) => 30 + i) };
    for (const retained of [500, 20, undefined]) {
      const p = planOf(world(inventories, retained));
      expect(p.archive).toEqual([]);
      expect(p.archiveEarly).toBeUndefined();
      expect(p.findings).toEqual([]);
    }
    expect(planOf(world(inventories, 501)).archive).toHaveLength(1);
    expect(planOf(world(inventories, 100), profileOf({ highWaterSubmissions: 90 })).archive).toHaveLength(10);
  });
});

describe("a profile written before these settings", () => {
  it("behaves as it did: at most 50 archives in one call, nothing before its age however many the hub retains, and no finding", () => {
    const w = world({ succeeded: [...many(60, "succeeded", (i) => 24 * 20 + i), ...many(100, "succeeded", (i) => 30 + i)] }, 700, { pageSize: 50 });
    const profile = parseProfile({ name: "x", apply: true });
    const old = runOf(w, profile);
    expect(old.payloads).toHaveLength(10);
    expect(old.batches.map((b) => [b.operation, b.ids.length])).toEqual([["hub-archive", 50]]);
    expect(old.plan.archive.every((i) => age(i) > 14 * DAY)).toBe(true);
    expect(old.plan.archiveEarly).toBeUndefined();
    expect(planRecords(old.plan)).toHaveLength(1);
    expect(old.plan.findings.map((f) => f.code)).toEqual(["more-remains"]);
  });
});

describe("a plan longer than one record", () => {
  it("is recorded in numbered parts that hold every archive once, in order, each within the bound", () => {
    const p = planOf(world({ succeeded: many(500, "succeeded", (i) => 24 * 20 + i) }));
    const parts = planRecords(p);
    expect(parts).toHaveLength(6);
    expect(parts[0]).toMatchObject({ observedAt: OBSERVED_AT, parts: 6 });
    expect(parts.slice(1).map((part) => [part["part"], part["parts"]])).toEqual([[2, 6], [3, 6], [4, 6], [5, 6], [6, 6]]);
    expect(parts.flatMap((part) => part["archive"])).toEqual(p.archive);
    for (const part of parts) expect(bytesOf(part)).toBeLessThanOrEqual(MAX_RECORD_BYTES);
  });
});
