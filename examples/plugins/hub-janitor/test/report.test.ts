// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { buildReport, parseObservations, parseProfile } from "../src/index.js";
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

  it("reports queue headroom against the hub's cap, before and after", () => {
    expect(report(runOf(HAPPY_WORLD)).queue).toEqual({ retained: 48, cap: 10_000, headroom: 9_952, afterwards: 41 });
    expect(report(runOf(DEGRADED_WORLD)).queue).toMatchObject({ retained: 9_702, headroom: 298 });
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

  it("is deterministic and JSON-clean", () => {
    const run = runOf(HAPPY_WORLD);
    expect(report(run)).toEqual(report(run));
    expect(JSON.parse(JSON.stringify(report(run)))).toEqual(report(run));
  });
});
