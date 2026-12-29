// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { applyRecord, buildReport, parseObservations, parseProfile } from "../src/index.js";
import { MAX_RECORD_BYTES } from "../src/constants.js";
import { bytesOf } from "../src/plan.js";
import { DEGRADED_WORLD, HAPPY_WORLD, runOf } from "../src/samples.js";

const report = (run: ReturnType<typeof runOf>) => buildReport(parseObservations(run.payloads, run.profile), run.plan, run.profile, run.results) as Record<string, any>;

describe("the report", () => {
  it("says what a report-only run would do, by id, and that nothing was changed", () => {
    const r = report(runOf(HAPPY_WORLD));
    expect(r.mode).toBe("report-only");
    expect(r.result).toEqual({ note: "report-only: nothing archived, purged or removed" });
    expect(r.wouldDo.archive).toHaveLength(7);
    expect(r.wouldDo.archive[0]).toBe("s-fail-1");
    expect(r.wouldDo.purge).toEqual(["s-old-1", "s-old-2"]);
    expect(r.wouldDo.dockerRemove).toEqual(["c0ffee01", "c0ffee04"]);
    expect(r.candidates.failed).toEqual({ matched: 1, returned: 1, eligible: 1, oldestAgeDays: 45 });
  });

  it("names each purge the hub refuses, with its reason and how an operator may act, and never plans it", () => {
    const r = report(runOf(HAPPY_WORLD));
    expect(r.purgeBlocked).toEqual({
      total: 1,
      note: "the hub refuses these purges and the janitor never forces; an operator who has looked can run `graphloom hub purge <id> --force` deliberately",
      items: [{ id: "s-old-3", reason: "cannot delete run run-old-3: its worktree has uncommitted changes (GREETING.txt); the janitor never forces" }],
    });
    expect(r.wouldDo.purge).not.toContain("s-old-3");
    expect(r.headline).toContain("1 purge(s) blocked by the hub");
  });

  it("has no purgeBlocked section when the hub refused nothing", () => {
    expect(report(runOf({ ...HAPPY_WORLD, previews: {} }))).not.toHaveProperty("purgeBlocked");
  });

  it("puts the finding codes in the headline", () => {
    expect(report(runOf(DEGRADED_WORLD)).headline).toBe("report-only: would archive 1, purge 1 and remove 0 container(s); findings: hub-warning, docker-unavailable, disk-low, hub-window-incomplete, more-remains");
  });

  it("reports how many submissions the hub retains against the high-water mark, before and after", () => {
    expect(report(runOf(HAPPY_WORLD)).queue).toEqual({ retained: 48, afterwards: 41 });
    expect(report(runOf(DEGRADED_WORLD, parseProfile({ name: "x", history: { highWaterSubmissions: 500 } }))).queue).toEqual({ retained: 9_702, highWater: 500, afterwards: 9_701 });
  });

  it("lists what was archived, purged and removed once applied, by the executors' own lists", () => {
    const run = runOf(HAPPY_WORLD, parseProfile({ name: "x", apply: true }));
    const r = report(run);
    expect(r.mode).toBe("applied");
    expect(r.result.archived).toEqual(run.plan.archive.map((i) => i.id));
    expect(r.result.removed).toEqual(["c0ffee01", "c0ffee04"]);
    expect(r.queue.afterwards).toBe(48 - 7);
    expect(r.headline).toBe("applied: archived 7, purged 2, removed 2 container(s); 0 unknown, 0 refused, 0 failed; 1 purge(s) blocked by the hub; no findings");
  });

  it("carries the degraded world's findings and its notes", () => {
    const r = report(runOf(DEGRADED_WORLD));
    expect(r.findings.map((f: { code: string }) => f.code)).toEqual(["hub-warning", "docker-unavailable", "disk-low", "hub-window-incomplete", "more-remains", "hub-window-incomplete", "hub-window-incomplete", "hub-window-incomplete", "hub-window-incomplete"]);
  });

  it("stays within the record bound, cutting lists and counting the cut", () => {
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `s-${String(i).padStart(3, "0")}-${"x".repeat(100)}`);
    const run = runOf(HAPPY_WORLD, parseProfile({ name: "x", apply: true }));
    const big = { ...run, plan: { ...run.plan, archive: ids(50).map((id) => ({ id, expectState: "succeeded" as const, expectUpdatedAt: "2026-11-01T00:00:00.000Z" })), purge: ids(20).map((id) => ({ id })), purgeBefore: "2026-09-01T00:00:00.000Z", dockerRemove: ids(50) }, results: [] };
    const r = buildReport(parseObservations(big.payloads, big.profile), big.plan, parseProfile({ name: "x" }), []);
    expect(bytesOf(r)).toBeLessThanOrEqual(MAX_RECORD_BYTES);
    expect((r as { cut?: Record<string, number> }).cut).toBeDefined();
    expect((r as { planned: { archive: number } }).planned.archive).toBe(50);
  });

  it("stays within the record bound with the full blocked list: 60 refused purges with real-length reasons", () => {
    const ids = Array.from({ length: 60 }, (_, i) => `s-${String(i).padStart(8, "0")}-1111-2222-3333-444455556666`);
    const refusal = (id: string) => `cannot delete run hub-${id}: its worktree has uncommitted changes (GREETING.txt, notes/very/long/path/file.md); the janitor never forces`;
    const world = { ...HAPPY_WORLD, inventories: { ...HAPPY_WORLD.inventories, purge: ids.map((id, i) => ({ id, runId: `hub-${id}`, state: "succeeded" as const, archivedAt: new Date(Date.UTC(2026, 7, 1) + i * 3_600_000).toISOString() })) }, previews: Object.fromEntries(ids.map((id) => [id, { refused: refusal(id) }])) };
    const r = report(runOf(world));
    expect(r.purgeBlocked.total).toBe(60);
    expect(bytesOf(r)).toBeLessThanOrEqual(MAX_RECORD_BYTES);
    expect(r.purgeBlocked.items.length + (r.cut?.["purgeBlocked.items"] ?? 0)).toBe(60);
  });

  it("names purgeNotPreviewed exactly when the preview limit left candidates unasked and too few purgeable ones were found", () => {
    const entries = Array.from({ length: 40 }, (_, i) => ({ id: `s-${String(i).padStart(3, "0")}`, runId: `run-${i}`, state: "succeeded" as const, archivedAt: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString() }));
    const refusedAll = Object.fromEntries(entries.map((e) => [e.id, { refused: "its worktree has uncommitted changes" }]));
    const base = { hub: { reachable: true }, docker: { up: true, containers: [] }, freeGiB: 100, inventories: { purge: entries } };
    const limited = report(runOf({ ...base, previews: refusedAll }, parseProfile({ name: "x", history: { maxPurgesPerRun: 1, purgePreviewLimit: 15 } })));
    expect(limited.purgeNotPreviewed).toEqual({
      count: 25,
      note: "25 purge candidates were not previewed; if blocked entries persist, review them with `graphloom hub purge <id> --dry-run` and purge them deliberately with --force",
    });
    // Absent: every candidate was asked about (the limit covers them all) ...
    expect(report(runOf({ ...base, previews: refusedAll }, parseProfile({ name: "x", history: { maxPurgesPerRun: 1, purgePreviewLimit: 100 } })))).not.toHaveProperty("purgeNotPreviewed");
    // ... or enough purgeable ones were found, though candidates remain unasked.
    expect(report(runOf({ ...base }, parseProfile({ name: "x", history: { maxPurgesPerRun: 2, purgePreviewLimit: 15 } })))).not.toHaveProperty("purgeNotPreviewed");
    // ... or there is nothing to purge at all.
    expect(report(runOf(HAPPY_WORLD))).not.toHaveProperty("purgeNotPreviewed");
  });

  it("never cuts what was acted on: 400 blocked purges are cut (their count kept) before a single archived, purged or removed id", () => {
    const id = (kind: string, i: number): string => `${kind}-${String(i).padStart(4, "0")}-${"x".repeat(128 - 7 - String(i).padStart(4, "0").length)}`;
    const live = Array.from({ length: 40 }, (_, i) => ({ id: id("s", i), runId: `run-${id("s", i)}`.slice(0, 128), state: "succeeded" as const, updatedAt: new Date(Date.UTC(2026, 9, 1) + i * 1000).toISOString(), graph: "release" }));
    const blockedEntries = Array.from({ length: 400 }, (_, i) => ({ id: id("b", i), runId: `r-b-${i}`, state: "succeeded" as const, archivedAt: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString() }));
    const cleanEntries = Array.from({ length: 20 }, (_, i) => ({ id: id("c", i), runId: `r-c-${i}`, state: "succeeded" as const, archivedAt: new Date(Date.UTC(2026, 3, 1) + i * 1000).toISOString() }));
    const containers = Array.from({ length: 20 }, (_, i) => ({ id: `${i.toString(16).padStart(2, "0")}${"c".repeat(62)}`, run: "run-t", createdAt: "2026-11-20 10:00:00 +0000 UTC", state: "exited" }));
    const world = {
      hub: { reachable: true }, docker: { up: true, containers }, freeGiB: 100, runStates: { "run-t": "live-terminal-drained" as const },
      inventories: { succeeded: live, purge: [...blockedEntries, ...cleanEntries] },
      previews: Object.fromEntries(blockedEntries.map((e) => [e.id, { refused: `cannot delete run ${e.runId}: its worktree has uncommitted changes (GREETING.txt, notes/x.md); the janitor never forces` }])),
    };
    const run = runOf(world, parseProfile({ name: "x", apply: true, history: { purgePreviewLimit: 500 } }));
    const r = report(run);
    expect(bytesOf(r)).toBeLessThanOrEqual(MAX_RECORD_BYTES);
    const acted = run.results.flatMap((x) => x.acted);
    expect(acted.length).toBeGreaterThan(60);
    // Every acted id is in the report, whole; the blocked list is what was cut, and its total is kept.
    expect([...r.result.archived, ...r.result.purged, ...r.result.removed].sort()).toEqual([...acted].sort());
    expect(r.result.unknown).toEqual([]);
    expect(r.purgeBlocked.total).toBe(400);
    expect(r.cut?.["purgeBlocked.items"]).toBeGreaterThan(0);
    expect(r.cut?.["result.archived"]).toBeUndefined();
    expect(r.cut?.["result.purged"]).toBeUndefined();
    expect(r.cut?.["result.removed"]).toBeUndefined();
    expect(r.actedCut).toBeUndefined();
  });

  it("says loudly when even the acted lists must be cut, after every informational list is emptied", () => {
    const longId = (i: number): string => `s-${String(i).padStart(4, "0")}-${"y".repeat(100)}`;
    const run = runOf(HAPPY_WORLD, parseProfile({ name: "x", apply: true }));
    // Doctor the results so the acted ids alone are over the record: 200 ids of 108 characters.
    const results = run.results.map((x) => (x.operation === "hub-archive" ? { ...x, acted: Array.from({ length: 200 }, (_, i) => longId(i)) } : x));
    const r = buildReport(parseObservations(run.payloads, run.profile), run.plan, run.profile, results) as Record<string, any>;
    expect(bytesOf(r)).toBeLessThanOrEqual(MAX_RECORD_BYTES);
    expect(r.actedCut).toMatch(/acted/i);
    expect(r.cut["result.archived"]).toBeGreaterThan(0);
  });

  it("keeps the apply record within its bound when every batch of the largest run met a problem whose text escapes to six bytes a character", () => {
    const run = runOf(HAPPY_WORLD, parseProfile({ name: "x", apply: true }));
    const one = run.results.find((x) => x.operation === "hub-archive")!;
    const record = (problem: string, n: number) => applyRecord(run.plan, run.profile, [], Array.from({ length: n }, () => ({ ...one, unreliable: problem }))) as { batches: { unreliable: string }[] };
    for (const text of ["\u0001".repeat(300), "é".repeat(300), "x".repeat(300)]) {
      expect(bytesOf(record(text, 22))).toBeLessThanOrEqual(MAX_RECORD_BYTES);
      expect(record(text, 22).batches).toHaveLength(22);
      expect(record(text, 2).batches[0]!.unreliable).toBe(text);
    }
  });

  it("is deterministic and JSON-clean", () => {
    const run = runOf(HAPPY_WORLD);
    expect(report(run)).toEqual(report(run));
    expect(JSON.parse(JSON.stringify(report(run)))).toEqual(report(run));
  });
});
