// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/** More archived runs to purge than one inventory page, one record or one write batch holds, and what the report says of the disk. */
import { describe, expect, it } from "vitest";
import { createGraph, parseObservations, parseProfile, plan, type Plan } from "../src/index.js";
import { GIB, MAX_RECORD_BYTES } from "../src/constants.js";
import { bytesOf, planRecords } from "../src/plan.js";
import { buildReport } from "../src/report.js";
import { scenarioOf } from "../src/rehearsal.js";
import { OBSERVED_AT, inspectPayloads, runOf, type ArchivedEntry, type World } from "../src/samples.js";
import { drive, type Reads } from "./driver.js";

const DAY = 86_400_000;
const P = "graphloom.hub-maintenance/";
const PAGE = 75;
const REFUSED = { refused: "its worktree has uncommitted changes (notes.txt); the janitor never forces" };
/** Entries of real length, oldest first, archived `days(i)` days ago. */
const many = (n: number, days: (i: number) => number, prefix = "a", over: Partial<ArchivedEntry> = {}): ArchivedEntry[] =>
  Array.from({ length: n }, (_, i) => {
    const id = `${prefix}${String(i).padStart(7, "0")}-1111-2222-3333-444455556666`;
    return { id: `s-${id}`, runId: `hub-${id}`, state: "succeeded", archivedAt: new Date(Date.parse(OBSERVED_AT) - days(i) * DAY).toISOString(), graph: "release", ...over };
  });
const world = (purge: ArchivedEntry[], refused: ArchivedEntry[] = [], over: Partial<World> = {}): World => ({
  hub: { reachable: true }, docker: { up: true, containers: [] }, freeGiB: 100, honourCutoff: true, pageSize: PAGE,
  inventories: { purge }, previews: Object.fromEntries(refused.map((e) => [e.id, REFUSED])), ...over,
});
const profileOf = (history: Record<string, number> = {}, apply = false) => parseProfile({ name: "x", apply, history: { maxPurgesPerRun: 500, ...history } });
const planOf = (w: World, profile = profileOf()): Plan => plan(parseObservations(inspectPayloads(w, profile), profile), profile);
const ids = (list: { id: string }[]): string[] => list.map((i) => i.id);
const reportOf = (w: World, profile = profileOf()): Record<string, any> => {
  const run = runOf(w, profile);
  return buildReport(parseObservations(run.payloads, profile), run.plan, profile, run.results);
};

describe("a backlog of runs to purge", () => {
  it("purges 500 runs in one run, oldest first, in batches of 20, within the declared job budget, and reports it", () => {
    const config = { name: "hub-janitor", apply: true, history: { maxPurgesPerRun: 500 } };
    const entries = many(620, (i) => 200 - i / 10);
    const run500 = runOf(world(entries), parseProfile(config));
    const jobs = createGraph().describe(config).defaultBudgets!.jobs!;
    const driven = drive({ config, reads: scenarioOf(run500).reads as Reads, budgets: { jobs }, maxSteps: 2 * jobs });
    expect(driven.last.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const purges = driven.jobs.filter((j) => j.executor!.id === `${P}hub-purge`).map((j) => (j.input as { items: { id: string; archivedBefore: string }[] }).items);
    expect(purges.map((items) => items.length)).toEqual(Array(25).fill(20));
    expect(purges.flat().map((i) => i.id)).toEqual(ids(entries.slice(0, 500)));
    expect(new Set(purges.flat().map((i) => i.archivedBefore))).toEqual(new Set([new Date(Date.parse(OBSERVED_AT) - 90 * DAY).toISOString()]));
    expect(driven.jobs.length).toBeLessThanOrEqual(80);
    for (const job of driven.jobs) if (job.executor!.id === `${P}record`) expect(bytesOf((job.input as { data: unknown }).data)).toBeLessThanOrEqual(MAX_RECORD_BYTES);
    const report = (driven.jobs.at(-1)!.input as { data: Record<string, any> }).data;
    expect(report["headline"]).toMatch(/^applied: archived 0, purged 500/);
    // 500 ids do not fit the record: the report keeps the oldest beside its findings and notes and says where the rest are.
    expect(report["result"].purged.length).toBeGreaterThanOrEqual(150);
    expect(report["result"].purged.length + report["cut"]["result.purged"]).toBe(500);
    expect(report["actedCut"]).toMatch(/whole/);
    expect(report["notes"]).toContain("purge cap reached: 500 planned, 120 more candidate(s) wait for a later run");
  }, 120_000);

  it("never plans a run archived at or after the cutoff, whatever the inventory lists", () => {
    const old = many(30, () => 91);
    const young = many(30, () => 90, "b");
    for (const honourCutoff of [true, false]) expect(ids(planOf(world([...old, ...young], [], { honourCutoff })).purge)).toEqual(ids(old));
  });

  it("stays within the declared budget at the largest settings a profile allows, half of the candidates refused", () => {
    const config = { name: "hub-janitor", apply: true, history: { maxArchivesPerRun: 1000, maxPurgesPerRun: 500, purgePreviewLimit: 1000 } };
    const entries = many(1200, (i) => 400 - i / 10);
    const live = Array.from({ length: 1200 }, (_, i) => ({ id: `s-live-${String(i).padStart(30, "0")}`, runId: `hub-live-${i}`, state: "succeeded" as const, updatedAt: new Date(Date.parse(OBSERVED_AT) - (60 * DAY - i * 1000)).toISOString() }));
    const w = world(entries, entries.filter((_, i) => i % 2 === 0), { pageSize: 55 });
    w.inventories!.succeeded = live;
    const biggest = runOf(w, parseProfile(config));
    expect(biggest.plan.archive).toHaveLength(1000);
    expect(biggest.plan.purge).toHaveLength(500);
    const jobs = createGraph().describe(config).defaultBudgets!.jobs!;
    const driven = drive({ config, reads: scenarioOf(biggest).reads as Reads, budgets: { jobs }, maxSteps: 2 * jobs });
    expect(driven.last.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(driven.jobs.length).toBeLessThanOrEqual(195);
  }, 240_000);
});

describe("runs the hub refused before", () => {
  const stuck = many(1500, (i) => 400 - i / 10, "a", { graph: "pr-review" });
  const clean = many(200, (i) => 120 - i / 10, "b");

  it("do not keep the others from being purged, however many there are, and are asked about again with what the limit leaves", () => {
    const w = world([...stuck, ...clean], stuck, { refusedBefore: ids(stuck) });
    const p = planOf(w);
    expect(ids(p.purge)).toEqual(ids(clean));
    expect(p.candidates.purge).toMatchObject({ previewed: 1000, wouldPurge: 200, blocked: 800 });
    expect(p.notes.join("\n")).toMatch(/^700 more archived run\(s\) old enough to purge were refused by the hub before and not asked about again$/m);
    expect(p.notes.join("\n")).not.toMatch(/purge candidates were not previewed/);
  });

  it("are purged once the hub would, and cost nothing when it refused none", () => {
    const w = world([...stuck.slice(0, 100), ...clean], stuck.slice(3, 100), { refusedBefore: ids(stuck.slice(0, 100)) });
    expect(new Set(ids(planOf(w).purge))).toEqual(new Set([...ids(stuck.slice(0, 3)), ...ids(clean)]));
    const asked = inspectPayloads(world(clean), profileOf()).filter((payload) => payload["operation"] === "run-inventory" && payload["scope"] === "archived");
    expect(asked).toHaveLength(3);
  });

  it("are listed past the ones this run was just refused", () => {
    // The hub remembers a refusal at once, so its list of refused ones starts with a whole page of those of this run's own previews.
    const now = many(PAGE + 10, (i) => 300 - i / 10);
    const before = many(20, (i) => 100 - i / 10, "b");
    const w = world([...now, ...before], now, { refusedBefore: ids(before) });
    const lists = inspectPayloads(w, profileOf()).filter((payload) => payload["operation"] === "run-inventory" && payload["scope"] === "archived");
    expect((lists[2]!["entries"] as { id: string }[]).map((e) => e.id)).toEqual(ids(now.slice(0, PAGE)));
    expect(lists).toHaveLength(4);
    expect(ids(planOf(w).purge)).toEqual(ids(before));
  });
});

describe("runs the hub's archive index has dropped", () => {
  it("are asked for, planned by their age alone, and never before the cutoff", () => {
    const dropped = many(5, () => 91, "a", { state: "unknown" as never, unindexed: true });
    const young = many(5, () => 89, "b", { state: "unknown" as never, unindexed: true });
    const indexed = many(3, () => 95, "c");
    for (const profile of [profileOf(), parseProfile({ name: "x" })]) {
      expect(ids(planOf(world([...dropped, ...young, ...indexed], [], { honourCutoff: false }), profile).purge)).toEqual(ids([...indexed, ...dropped]));
    }
    // Dropped by an older hub they have no time of their own and share one: the pages go on by id.
    const shared = many(500, () => 91, "d", { state: "unknown" as never, unindexed: true });
    expect(ids(planOf(world(shared)).purge)).toEqual(ids(shared));
    const refusedShared = world([...shared, ...indexed], shared, { refusedBefore: ids(shared) });
    expect(planOf(refusedShared).candidates.purge).toMatchObject({ previewed: 503, wouldPurge: 3, blocked: 500 });
    // An unknown state without that mark is not one the plan may act on.
    expect(planOf(world(many(5, () => 91, "a", { state: "unknown" as never }))).purge).toEqual([]);
  });
});

describe("a profile written before these settings", () => {
  it("behaves as it did: at most 20 purges in one call, the oldest the hub would purge", () => {
    const entries = many(130, (i) => 200 - i / 10);
    const w = world(entries, entries.slice(0, 30), { refusedBefore: ids(entries.slice(0, 30)) });
    const old = runOf(w, parseProfile({ name: "x", apply: true }));
    expect(old.batches.map((b) => [b.operation, b.ids.length])).toEqual([["hub-purge", 20]]);
    expect(ids(old.plan.purge)).toEqual(ids(entries.slice(30, 50)));
    // Asked for the first time, before the hub remembers any refusal, the same runs go.
    expect(ids(planOf(world(entries, entries.slice(0, 30)), parseProfile({ name: "x" })).purge)).toEqual(ids(old.plan.purge));
    expect(planRecords(old.plan)).toHaveLength(1);
  });
});

describe("refused runs older than every other", () => {
  it("cannot fill the previews of any profile for good: each is met once, and then the others are reached", () => {
    const [stuck, clean] = [many(400, (i) => 400 - i / 10), many(30, (i) => 120 - i / 10, "b")];
    const old = parseProfile({ name: "x" });
    const w = world([...stuck, ...clean], stuck);
    // Never asked before, they take the 200 previews; the hub remembers those, then the next 200, then the others' turn comes.
    const remembered: string[] = [];
    for (let run = 0; run < 2; run++) {
      const obs = parseObservations(inspectPayloads({ ...w, refusedBefore: [...remembered] }, old), old);
      expect(plan(obs, old).purge).toEqual([]);
      remembered.push(...obs.previews.asked);
    }
    const third = { ...w, refusedBefore: remembered };
    expect(ids(planOf(third, old).purge)).toEqual(ids(clean.slice(0, 20)));
    // They were not asked about again, and the report still counts them with the reason.
    expect(reportOf(third, old)["runFiles"]).toMatchObject({ refusedBefore: 400, refusedReasons: [{ reason: "its worktree has uncommitted changes", count: 400 }] });
  });
});

describe("a plan with more purges than one record holds", () => {
  it("is recorded in numbered parts that hold every purge once, after the archives, each within the bound", () => {
    const w = world(many(500, (i) => 200 - i / 10));
    w.inventories!.failed = Array.from({ length: 50 }, (_, i) => ({ id: `s-failed-${i}`, runId: `hub-failed-${i}`, state: "failed" as const, updatedAt: new Date(Date.parse(OBSERVED_AT) - 40 * DAY - i).toISOString() }));
    const p = planOf(w);
    const parts = planRecords(p);
    expect(p.purge).toHaveLength(500);
    expect(parts.length).toBeGreaterThan(2);
    expect(parts[0]).toMatchObject({ purgeBefore: expect.any(String), parts: parts.length });
    expect(parts.flatMap((part) => part["archive"])).toEqual(p.archive);
    expect(parts.flatMap((part) => part["purge"] ?? [])).toEqual(p.purge);
    for (const part of parts) expect(bytesOf(part)).toBeLessThanOrEqual(MAX_RECORD_BYTES);
  });
});

describe("what the report says of the run files", () => {
  const w = world(many(5, () => 91), [], { refusedBefore: ids(many(2, () => 91)) });

  it("gives the size and the runs not purged", () => {
    expect(reportOf({ ...w, runFiles: { ok: true, bytes: 53 * GIB, runs: 950, measured: 950, complete: true } })["runFiles"]).toEqual({
      text: "53.0 GiB in 950 run directories; the runs' worktrees, which come on top, were not measured; 45 archived run(s) not purged; the hub had refused to purge 2 before this run (2: its worktree has uncommitted changes)",
      bytes: 53 * GIB, runs: 950, measured: 950, complete: true, notPurged: 45, refusedBefore: 2, refusedReasons: [{ reason: "its worktree has uncommitted changes", count: 2 }],
    });
  });

  it("says at least, and about how much in all, when the measure ran out of time", () => {
    const report = reportOf({ ...w, runFiles: { ok: true, bytes: 10 * GIB, runs: 900, measured: 300, complete: false } });
    expect(report["runFiles"]).toMatchObject({ text: expect.stringMatching(/^at least 10\.0 GiB in the 300 of 900 run directories measured in time, about 30\.0 GiB in all; /), aboutBytes: 30 * GIB });
    expect(reportOf({ ...w, runFiles: { ok: true, bytes: 0, runs: 900, measured: 0, complete: false } })["runFiles"].text).toMatch(/^the run files were not measured in time \(900 run directories\); /);
    const trees = (worktrees: Record<string, number>) => reportOf({ ...w, runFiles: { ok: true, bytes: GIB, runs: 9, measured: 9, complete: true, worktrees } })["runFiles"];
    expect(trees({ count: 900, measured: 10, bytes: GIB })).toMatchObject({ text: expect.stringMatching(/^1\.0 GiB in 9 run directories; about 90\.0 GiB in 900 worktrees \(10 measured\); 45 archived/), worktrees: { count: 900, measured: 10, bytes: GIB, aboutBytes: 90 * GIB } });
    expect(trees({ count: 3, measured: 3, bytes: GIB }).text).toMatch(/; 1\.0 GiB in 3 worktrees; /);
    expect(trees({ count: 3, measured: 0, bytes: 0 }).text).toMatch(/; 3 worktrees, not measured in time; /);
    expect(reportOf({ ...w, runFiles: { ok: false, problem: "du: not found" } })["runFiles"]).toMatchObject({ text: expect.stringMatching(/^the run files could not be measured: du: not found; /), notPurged: 45 });
  });
});
