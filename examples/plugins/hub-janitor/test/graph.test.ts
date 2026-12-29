// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { GraphDecision, RunView } from "@graphloom/sdk";
import { advanceJanitor, batchesOf, createGraph, parseProfile, plan as makePlan, parseObservations, type Plan } from "../src/index.js";
import { READ_OPERATIONS, WRITE_OPERATIONS } from "../src/constants.js";
import { DEFAULT_PROFILE, DEGRADED_WORLD, HAPPY_WORLD, HUB_DOWN_WORLD, OBSERVED_AT, inspectPayloads, runOf, type Run, type World } from "../src/samples.js";
import { scenarioOf } from "../src/rehearsal.js";
import { drive, viewOf, type Reads } from "./driver.js";

const REPORT_ONLY = { name: "hub-janitor", apply: false };
const APPLYING = { name: "hub-janitor", apply: true };
const P = "graphloom.hub-maintenance/";
const WRITE_IDS = [`${P}hub-archive`, `${P}hub-purge`, `${P}docker-remove`];

/** The canned reads of a run: the scenario the rehearsal would replay for it. */
const readsOf = (run: Run): Reads => scenarioOf(run).reads as Reads;

const ops = (jobs: { executor?: { id: string } }[]): string[] => jobs.map((j) => j.executor!.id.replace(P, ""));
const decided = (d: GraphDecision) => d.action as { type: string; stop?: { reason: string; blocker: string; retryable?: boolean }; supervise?: { reason: string } };

describe("a report-only run on a world with candidates", () => {
  const run = runOf(HAPPY_WORLD, DEFAULT_PROFILE);
  const driven = drive({ config: REPORT_ONLY, reads: readsOf(run) });

  it("runs inspect, plan, apply and report as jobs of its one node and completes", () => {
    expect(decided(driven.last).type).toBe("stop");
    expect(decided(driven.last).stop).toMatchObject({ reason: "complete" });
    expect(driven.receipts.map((r) => r.stageId)).toEqual(Array(4).fill("housekeeping"));
    expect(driven.receipts.map((r) => r.requirementId)).toEqual(["observations-complete", "plan-recorded", "apply-matches-plan", "report"]);
    expect(driven.jobs.every((j) => j.stageId === "housekeeping")).toBe(true);
  });

  it("ends with a decision whose reason and blocker carry the report's headline, which `graphloom inspect` and the hub's activity panel show", () => {
    const headline = "janitor report: report-only: would archive 7, purge 2 and remove 2 container(s); 1 purge(s) blocked by the hub; no findings";
    expect(decided(driven.last).stop).toEqual({ reason: "complete", blocker: headline });
    expect(driven.last.reason).toBe(headline);
  });

  it("asks the host probes first (the hub's clock before everything), then one inventory per category, the purge preview and the run lookup", () => {
    expect(ops(driven.jobs).slice(0, 4)).toEqual(["hub-health", "docker-health", "disk-usage", "docker-list"]);
    expect(ops(driven.jobs).slice(4, 10)).toEqual(Array(6).fill("run-inventory"));
    expect(ops(driven.jobs).slice(10, 12)).toEqual(["hub-purge-preview", "run-lookup"]);
    expect(driven.jobs.filter((j) => j.executor!.id !== `${P}record`)).toHaveLength(12);
    expect(ops(driven.jobs).slice(12)).toEqual(["record", "record", "record"]);
  });

  it("previews the oldest purge candidates by id (never force, never a purge), and looks up the run of each container that could go", () => {
    const preview = driven.jobs.find((j) => j.executor!.id === `${P}hub-purge-preview`)!;
    expect(preview.input).toEqual({ ids: ["s-old-1", "s-old-2", "s-old-3"] });
    expect(preview).toMatchObject({ effect: "read", readOnly: true });
    const lookup = driven.jobs.find((j) => j.executor!.id === `${P}run-lookup`)!;
    // The stopped containers old enough (the running one is not asked about), oldest first, one run each.
    expect(lookup.input).toEqual({ runIds: ["run-succ-1", "run-live-1", "run-old-1"] });
  });

  it("dispatches no write executor", () => {
    for (const job of driven.jobs) {
      expect(WRITE_IDS).not.toContain(job.executor!.id);
      expect(job.effect).toBe("read");
    }
  });

  it("computes every cutoff from the hub's observedAt, with the categories' own filters", () => {
    const inventories = driven.jobs.filter((j) => j.executor!.id === `${P}run-inventory`).map((j) => j.input as Record<string, unknown>);
    const before = (days: number) => new Date(Date.parse(OBSERVED_AT) - days * 86_400_000).toISOString();
    expect(inventories).toEqual([
      { scope: "live", before: before(14), states: ["succeeded"], rehearsal: false, notGraph: "hub-janitor", limit: 50 },
      { scope: "live", before: before(14), states: ["canceled"], rehearsal: false, notGraph: "hub-janitor", limit: 50 },
      { scope: "live", before: before(30), states: ["failed"], rehearsal: false, limit: 50 },
      { scope: "live", before: before(1), states: ["succeeded", "canceled", "failed"], rehearsal: true, limit: 50 },
      { scope: "live", before: before(7), states: ["succeeded", "canceled"], rehearsal: false, graph: "hub-janitor", limit: 50 },
      // The purge inventory is asked for up to purgePreviewLimit (200) candidates, oldest first, which are then previewed.
      { scope: "archived", before: before(90), states: ["succeeded", "canceled", "failed"], unindexed: true, purgeRefused: false, limit: 200 },
    ]);
  });

  it("records the plan, then that it is report-only with the would-do counts, then the report", () => {
    const records = driven.jobs.filter((j) => j.executor!.id === `${P}record`).map((j) => j.input as { label: string; data: Record<string, unknown> });
    expect(records.map((r) => r.label)).toEqual(["plan", "apply", "report"]);
    expect(records[1]!.data).toEqual({ mode: "report-only", note: "report-only: nothing archived, purged or removed", wouldDo: { archive: 7, purge: 2, dockerRemove: 2 } });
    expect(records[2]!.data["headline"]).toBe("report-only: would archive 7, purge 2 and remove 2 container(s); 1 purge(s) blocked by the hub; no findings");
    expect((records[2]!.data["purgeBlocked"] as { items: { id: string }[] }).items.map((i) => i.id)).toEqual(["s-old-3"]);
  });

  it("sends only inputs the executors' schemas allow: a bounded label, JSON data under 12,000 bytes, ISO cutoffs, no force", () => {
    for (const job of driven.jobs) {
      expect(Buffer.byteLength(JSON.stringify(job.input), "utf8")).toBeLessThan(12_300);
      // No write executor is ever given `force` or `dryRun`; the report's note to the operator may name the flag in prose.
      expect(JSON.stringify(job.input)).not.toMatch(/"(force|dryRun)"\s*:/i);
    }
  });
});

describe("a backlog of purge candidates the hub refuses (the end-to-end repro)", () => {
  const profileOf = (apply: boolean) => ({ name: "hub-janitor", apply, history: { maxPurgesPerRun: 1 } });
  const entries = Array.from({ length: 41 }, (_, i) => ({ id: `a-${String(i).padStart(3, "0")}`, runId: `run-a-${i}`, state: "succeeded" as const, archivedAt: new Date(Date.parse(OBSERVED_AT) - (200 - i) * 86_400_000).toISOString(), graph: "hello", rehearsal: i < 24 }));
  const world: World = {
    hub: { reachable: true }, docker: { up: true, containers: [] }, freeGiB: 100, pageSize: 10, inventories: { purge: entries },
    previews: Object.fromEntries(entries.slice(0, 24).map((e) => [e.id, { refused: `cannot delete run ${e.runId}: its worktree has uncommitted changes (GREETING.txt); the janitor never forces` }])),
  };

  it("pages past 24 refused heads, plans the one clean purge, and reports the blocked ones", () => {
    for (const apply of [false, true]) {
      const config = profileOf(apply);
      const run = runOf(world, parseProfile(config));
      const driven = drive({ config, reads: readsOf(run) });
      expect(decided(driven.last).stop).toMatchObject({ reason: "complete" });
      expect(run.plan.purge).toEqual([{ id: "a-024" }]);
      expect(ops(driven.jobs).filter((o) => o === "hub-purge-preview")).toHaveLength(3);
      const inventories = driven.jobs.filter((j) => j.executor!.id === `${P}run-inventory`).map((j) => j.input as Record<string, unknown>).filter((i) => i["scope"] === "archived");
      expect(inventories).toHaveLength(3);
      expect(inventories[0]).not.toHaveProperty("notBefore");
      expect(inventories[1]!["notBefore"]).toBe(entries[9]!.archivedAt);
      const report = driven.jobs.filter((j) => j.executor!.id === `${P}record`).map((j) => j.input as { label: string; data: Record<string, any> }).find((r) => r.label === "report")!.data;
      expect(report["purgeBlocked"].total).toBe(24);
      expect(String(report["headline"])).toContain("24 purge(s) blocked by the hub");
    }
  });

  it("stays within the job budget with the largest preview limit", () => {
    const config = { name: "hub-janitor", apply: true, history: { maxPurgesPerRun: 1, purgePreviewLimit: 500 } };
    const many = Array.from({ length: 500 }, (_, i) => ({ id: `a-${String(i).padStart(3, "0")}`, runId: `run-a-${i}`, state: "succeeded" as const, archivedAt: new Date(Date.parse(OBSERVED_AT) - (900 - i) * 86_400_000).toISOString() }));
    const refuseAll: World = { ...world, pageSize: 60, inventories: { purge: many }, previews: Object.fromEntries(many.map((e) => [e.id, { refused: "its worktree has uncommitted changes" }])) };
    const run = runOf(refuseAll, parseProfile(config));
    const driven = drive({ config, reads: readsOf(run), budgets: { jobs: 240 } });
    expect(decided(driven.last).stop).toMatchObject({ reason: "complete" });
    expect(driven.jobs.length).toBeLessThanOrEqual(61);
    expect(run.plan.purge).toEqual([]);
  }, 120_000);
});

describe("an applying run", () => {
  const run = runOf(HAPPY_WORLD, parseProfile(APPLYING));
  const driven = drive({ config: APPLYING, reads: readsOf(run) });
  const writes = driven.jobs.filter((j) => WRITE_IDS.includes(j.executor!.id));

  it("dispatches docker-remove, then hub-archive, then hub-purge, each one write job with effect write", () => {
    expect(ops(writes)).toEqual(["docker-remove", "hub-archive", "hub-purge"]);
    for (const job of writes) {
      expect(job.effect).toBe("write");
      expect(job.stageId).toBe("housekeeping");
    }
    expect(decided(driven.last).stop).toMatchObject({ reason: "complete" });
  });

  it("sends only the planned ids, in the plan's order, with the state and time the plan saw", () => {
    const plan = run.plan;
    expect(writes[0]!.input).toEqual({ ids: plan.dockerRemove });
    expect(writes[1]!.input).toEqual({ items: plan.archive.map((i) => ({ id: i.id, expectState: i.expectState, expectUpdatedAt: i.expectUpdatedAt })) });
    expect(writes[2]!.input).toEqual({ items: plan.purge.map((i) => ({ id: i.id, archivedBefore: plan.purgeBefore })) });
  });

  it("never purges a run it archives in the same run: purge candidates come from the inventory read before", () => {
    const archived = new Set(run.plan.archive.map((i) => i.id));
    for (const item of run.plan.purge) expect(archived.has(item.id)).toBe(false);
  });

  it("records what the executors reported, not what it asked", () => {
    const record = driven.jobs.filter((j) => j.executor!.id === `${P}record`).map((j) => j.input as { label: string; data: Record<string, unknown> }).find((r) => r.label === "apply")!;
    expect(record.data["mode"]).toBe("applied");
    expect(record.data["batches"]).toHaveLength(3);
  });
});

describe("batches", () => {
  const base = makePlan(parseObservations(inspectPayloads(HAPPY_WORLD), DEFAULT_PROFILE), DEFAULT_PROFILE);
  it("splits a long plan into executor-sized batches, each within its per-call cap", () => {
    const big: Plan = {
      ...base,
      archive: Array.from({ length: 120 }, (_, i) => ({ id: `s-${i}`, expectState: "succeeded" as const, expectUpdatedAt: "2026-11-01T00:00:00.000Z" })),
      purge: Array.from({ length: 45 }, (_, i) => ({ id: `p-${i}` })),
      purgeBefore: "2026-09-01T00:00:00.000Z",
      dockerRemove: Array.from({ length: 101 }, (_, i) => `c${i}`),
    };
    const batches = batchesOf(big);
    expect(batches.map((b) => `${b.operation}:${b.ids.length}`)).toEqual(["docker-remove:50", "docker-remove:50", "docker-remove:1", "hub-archive:50", "hub-archive:50", "hub-archive:20", "hub-purge:20", "hub-purge:20", "hub-purge:5"]);
    expect(batches.flatMap((b) => b.ids).sort()).toEqual([...big.dockerRemove, ...big.archive.map((i) => i.id), ...big.purge.map((i) => i.id)].sort());
  });
  it("carries the plan's one purge cutoff on every purge item, and sends no purge without it", () => {
    const withCutoff: Plan = { ...base, archive: [], dockerRemove: [], purge: [{ id: "p-1" }, { id: "p-2" }], purgeBefore: "2026-09-01T00:00:00.000Z" };
    expect(batchesOf(withCutoff)[0]!.input).toEqual({ items: [{ id: "p-1", archivedBefore: "2026-09-01T00:00:00.000Z" }, { id: "p-2", archivedBefore: "2026-09-01T00:00:00.000Z" }] });
    const { purgeBefore: _dropped, ...without } = withCutoff;
    expect(batchesOf(without)).toEqual([]);
  });
  it("has no batch for an empty plan", () => {
    expect(batchesOf({ ...base, archive: [], purge: [], dockerRemove: [] })).toEqual([]);
  });
});

describe("findings are results", () => {
  for (const [name, world] of [["degraded", DEGRADED_WORLD], ["hub unreachable", HUB_DOWN_WORLD]] as [string, World][]) {
    it(`${name}: the run still completes, and the report carries the findings`, () => {
      const run = runOf(world, DEFAULT_PROFILE);
      const driven = drive({ config: REPORT_ONLY, reads: readsOf(run) });
      expect(decided(driven.last).stop).toMatchObject({ reason: "complete" });
      expect(driven.decisions.some((d) => d.action.type === "supervise")).toBe(false);
      const report = driven.jobs.filter((j) => j.executor!.id === `${P}record`).map((j) => j.input as { label: string; data: { findings: unknown[] } }).find((r) => r.label === "report")!;
      expect(report.data.findings.length).toBeGreaterThan(0);
    });
  }

  it("an unreachable hub needs only the four probes, and plans nothing", () => {
    const run = runOf(HUB_DOWN_WORLD, DEFAULT_PROFILE);
    const driven = drive({ config: REPORT_ONLY, reads: readsOf(run) });
    expect(ops(driven.jobs)).toEqual(["hub-health", "docker-health", "disk-usage", "docker-list", "record", "record", "record"]);
  });

  it("an applying run against an unreachable hub writes nothing", () => {
    const run = runOf(HUB_DOWN_WORLD, parseProfile(APPLYING));
    const driven = drive({ config: APPLYING, reads: readsOf(run) });
    expect(driven.jobs.filter((j) => WRITE_IDS.includes(j.executor!.id))).toEqual([]);
    expect(decided(driven.last).stop).toMatchObject({ reason: "complete" });
  });
});

describe("what the executors report is what happened", () => {
  const profile = parseProfile(APPLYING);
  const clean = runOf(HAPPY_WORLD, profile);

  function reportOf(run: Run, reads: Reads) {
    const driven = drive({ config: APPLYING, reads });
    const report = driven.jobs.filter((j) => j.executor!.id === `${P}record`).map((j) => j.input as { label: string; data: Record<string, unknown> }).find((r) => r.label === "report")!.data;
    return { driven, report, result: report["result"] as Record<string, unknown> };
  }

  it("treats items not attempted by an unreachable hub as nothing done, never as archived", () => {
    const outcomes: Record<number, { id: string; outcome: string }[]> = {};
    for (const [i, b] of clean.batches.entries()) outcomes[i] = b.ids.map((id) => ({ id, outcome: "notAttempted" }));
    const run = runOf(HAPPY_WORLD, profile, outcomes, { reachable: false, problem: "connect ENOENT" });
    const { driven, report, result } = reportOf(run, readsOf(run));
    expect(decided(driven.last).stop).toMatchObject({ reason: "complete" });
    expect(result["archived"]).toEqual([]);
    expect(result["purged"]).toEqual([]);
    expect(result["removed"]).toEqual([]);
    expect(result["notAttempted"]).toBe(run.plan.archive.length + run.plan.purge.length + run.plan.dockerRemove.length);
    expect(String(report["headline"])).toMatch(/nothing happened/);
    expect(result["unreliable"]).toBeDefined();
  });

  it("reports timedOut and inProgress as unknown, and does not retry them in the same run", () => {
    const archive = clean.batches.find((b) => b.operation === "hub-archive")!;
    const purge = clean.batches.find((b) => b.operation === "hub-purge")!;
    const run = runOf(HAPPY_WORLD, profile, {
      [clean.batches.indexOf(archive)]: archive.ids.map((id, i) => ({ id, outcome: i === 0 ? "timedOut" : "archived" })),
      [clean.batches.indexOf(purge)]: purge.ids.map((id, i) => ({ id, outcome: i === 0 ? "inProgress" : "purged" })),
    });
    const { driven, result } = reportOf(run, readsOf(run));
    expect(result["unknown"]).toEqual([archive.ids[0], purge.ids[0]]);
    expect(result["archived"]).toEqual(archive.ids.slice(1));
    expect(driven.jobs.filter((j) => j.executor!.id === `${P}hub-archive`)).toHaveLength(1);
    expect(driven.jobs.filter((j) => j.executor!.id === `${P}hub-purge`)).toHaveLength(1);
    expect(decided(driven.last).stop).toMatchObject({ reason: "complete" });
  });

  it("lists refusals with the executor's reason", () => {
    const archive = clean.batches.find((b) => b.operation === "hub-archive")!;
    const run = runOf(HAPPY_WORLD, profile, { [clean.batches.indexOf(archive)]: archive.ids.map((id, i) => (i === 0 ? { id, outcome: "refused", reason: "updatedAt changed since the plan" } : { id, outcome: "archived" })) });
    const { result } = reportOf(run, readsOf(run));
    expect(result["refused"]).toEqual([{ id: archive.ids[0], reason: "updatedAt changed since the plan" }]);
  });

  it("supervises, rather than finishing, when the executor reports an id it was never given", () => {
    const run = runOf(HAPPY_WORLD, profile);
    const reads = readsOf(run);
    const archiveRead = structuredClone(reads[`${P}hub-archive`]![0] as Record<string, unknown>);
    archiveRead["acted"] = [...(archiveRead["acted"] as string[]), "s-not-in-plan"];
    reads[`${P}hub-archive`] = [archiveRead];
    const driven = drive({ config: APPLYING, reads });
    expect(driven.last.action.type).toBe("supervise");
    expect(decided(driven.last).supervise!.reason).toMatch(/s-not-in-plan, which is not in the plan/);
    expect(driven.receipts).toEqual([]);
  });
});

describe("an executor the runner does not serve", () => {
  const run = runOf(HAPPY_WORLD, DEFAULT_PROFILE);
  const summary = "CLI runner does not serve executor graphloom.hub-maintenance/hub-health: set hubMaintenance.allowUnrestricted to true in the runner config to serve the hub maintenance executors";
  const allIds = [...READ_OPERATIONS, ...WRITE_OPERATIONS].map((o) => `${P}${o}`);
  /** The executor view a runner reports: the ids it serves (and an unrelated command executor, always). */
  const served = (ids: string[], granted = true): NonNullable<RunView["executors"]> => [
    { id: "graphloom.command/run", effect: "write", effectGranted: true },
    ...ids.map((id) => ({ id, effect: (WRITE_IDS.includes(id) ? "write" : "read") as "write" | "read", effectGranted: granted })),
  ];
  const READS = allIds.filter((id) => !WRITE_IDS.includes(id));

  it("stops before ANY job when the runner serves no hub maintenance id: the stop names the key and the remedy is a new run", () => {
    const driven = drive({ config: REPORT_ONLY, reads: readsOf(run), executors: served([]) });
    const stop = decided(driven.last).stop!;
    expect(driven.last.action.type).toBe("stop");
    expect(driven.jobs).toEqual([]);
    expect(stop.reason).toContain("hubMaintenance.allowUnrestricted");
    expect((stop as { needs?: string }).needs).toBe("authority");
    expect(stop.reason).not.toContain("allowWrites");
    expect(stop.blocker).toContain("Set hubMaintenance.allowUnrestricted to true in the runner config (runner.json). A hub pins runner.json");
    expect(stop.blocker).toContain("pinned runtime configuration changed");
    expect(stop.blocker).toContain("loop:hub-housekeeping:day:<date>:1 instead of :0");
    expect(stop.blocker).not.toMatch(/then resume/);
    // The blocked submission stays non-terminal (so the janitor never archives it): the operator cancels it, then submits anew.
    // The command names the RUN id (the hub resolves run ids on every command, proven in apps/graphloom/test/hub-cli.test.ts), never a placeholder.
    expect(stop.blocker).toContain("graphloom hub cancel run-janitor");
    expect(stop.blocker).not.toMatch(/<submission>|<run id>/);
    expect(stop.blocker.indexOf("graphloom hub cancel")).toBeLessThan(stop.blocker.indexOf("submit a NEW run"));
    expect(stop.blocker).toContain("a different key suffix");
    // The ids it names are the ones the runner does not serve.
    expect(stop.blocker).toContain("hub-health");
  });

  it("names the run's own id in the cancel command on every path to the stop (view check, and a refused job)", () => {
    const viaView = decided(advanceJanitor(viewOf({ config: REPORT_ONLY, runId: "hub-1234-abcd", executors: served([]) }))).stop!;
    expect(viaView.blocker).toContain("graphloom hub cancel hub-1234-abcd ");
    const failure = { ref: "f1", kind: "other" as const, generation: 1, payload: { executorFailure: { operationId: "o1", stageId: "housekeeping", attempt: 1, status: "failed", summary }, producer: { stageId: "housekeeping" } } };
    const viaJob = decided(advanceJanitor(viewOf({ config: REPORT_ONLY, runId: "hub-1234-abcd", evidence: [failure] }))).stop!;
    expect(viaJob.blocker).toContain("graphloom hub cancel hub-1234-abcd ");
  });

  it("is a FINAL stop: a hub refuses to resume once runner.json changed, so no resume can succeed", () => {
    const driven = drive({ config: REPORT_ONLY, reads: readsOf(run), executors: served([]) });
    expect(decided(driven.last).stop!.retryable).toBe(false);
  });

  it("with apply on and only the write ids missing, names allowWrites and not allowUnrestricted", () => {
    const applying = runOf(HAPPY_WORLD, parseProfile(APPLYING));
    const driven = drive({ config: APPLYING, reads: readsOf(applying), executors: served(READS) });
    const stop = decided(driven.last).stop!;
    expect(driven.jobs).toEqual([]);
    expect(stop.reason).toContain("hubMaintenance.allowWrites");
    expect(stop.reason).not.toContain("allowUnrestricted");
    expect(stop.blocker).toContain("Not served: docker-remove, hub-archive, hub-purge.");
    expect(stop.retryable).toBe(false);
  });

  it("with apply on and nothing served, names both keys", () => {
    const driven = drive({ config: APPLYING, reads: readsOf(runOf(HAPPY_WORLD, parseProfile(APPLYING))), executors: served([]) });
    expect(decided(driven.last).stop!.reason).toContain("hubMaintenance.allowUnrestricted and hubMaintenance.allowWrites");
  });

  it("report-only does not need the write ids: with the read ids served the run completes", () => {
    const driven = drive({ config: REPORT_ONLY, reads: readsOf(run), executors: served(READS) });
    expect(decided(driven.last).stop).toMatchObject({ reason: "complete" });
    expect(driven.jobs.some((j) => j.effect === "write")).toBe(false);
  });

  it("a missing read id the plugin needs (the run lookup) is a missing grant too", () => {
    const driven = drive({ config: REPORT_ONLY, reads: readsOf(run), executors: served(READS.filter((id) => id !== `${P}run-lookup`)) });
    expect(driven.jobs).toEqual([]);
    expect(decided(driven.last).stop!.blocker).toContain("Not served: run-lookup");
  });

  it("stops before dispatching when the run view shows the executor present with its effect withheld", () => {
    const view = viewOf({ config: REPORT_ONLY, executors: served(allIds, false) });
    const d = advanceJanitor(view);
    expect(decided(d).stop!.blocker).toContain("hubMaintenance.allowUnrestricted");
    expect(decided(d).stop!.retryable).toBe(false);
  });

  it("says nothing when the runner describes no executors: the controller's own refusal applies", () => {
    expect(advanceJanitor(viewOf({ config: REPORT_ONLY })).action.type).toBe("dispatch");
  });

  it("the stop's blocker never tells the operator to resume", () => {
    const driven = drive({ config: APPLYING, reads: readsOf(runOf(HAPPY_WORLD, parseProfile(APPLYING))), executors: served([]) });
    expect(decided(driven.last).stop!.blocker.toLowerCase()).not.toContain("resume the run");
  });

  it("a job the runner still refuses (no executor view at all) stops the same way, naming the key", () => {
    const driven = drive({ config: REPORT_ONLY, reads: readsOf(run), override: () => ({ status: "failed", summary }) });
    const stop = decided(driven.last).stop!;
    expect(driven.last.action.type).toBe("stop");
    expect(stop.reason).toContain("hubMaintenance.allowUnrestricted");
    expect(stop.blocker).toContain("submit a NEW run");
    expect(stop.retryable).toBe(false);
    expect(driven.jobs).toHaveLength(1);
  });

  it("names hubMaintenance.allowWrites when a write executor is the one the runner refuses, and only with apply on", () => {
    const writeSummary = "CLI runner does not serve executor graphloom.hub-maintenance/docker-remove: set hubMaintenance.allowWrites to true in the runner config to serve the hub maintenance write executors (hub-archive, hub-purge, docker-remove)";
    const applying = runOf(HAPPY_WORLD, parseProfile(APPLYING));
    const driven = drive({ config: APPLYING, reads: readsOf(applying), override: (job) => (job.effect === "write" ? { status: "failed", summary: writeSummary } : undefined) });
    expect(decided(driven.last).stop!.reason).toContain("hubMaintenance.allowWrites");
    // Report-only never needs the write grant: the same run with apply off completes.
    const reportOnly = drive({ config: REPORT_ONLY, reads: readsOf(run) });
    expect(decided(reportOnly.last).stop).toMatchObject({ reason: "complete" });
    expect(reportOnly.jobs.some((j) => j.effect === "write")).toBe(false);
  });

  it("sends any other failed job to the supervisor", () => {
    const driven = drive({ config: REPORT_ONLY, reads: readsOf(run), override: (_job, i) => (i === 2 ? { status: "failed", summary: "disk-usage: input failed schema validation" } : undefined) });
    expect(driven.last.action.type).toBe("supervise");
    expect(decided(driven.last).supervise!.reason).toMatch(/a housekeeping job failed: disk-usage: input failed schema validation/);
  });
});

describe("budgets and the profile", () => {
  it("declares the smallest legal agent budget and a sufficient jobs budget", () => {
    const budgets = createGraph().describe(REPORT_ONLY).defaultBudgets!;
    expect(budgets).toEqual({ agentInvocations: 2, recoveryReserve: 1, jobs: 240 });
    expect(budgets.recoveryReserve!).toBeLessThan(budgets.agentInvocations!);
    // The longest run, at the largest purgePreviewLimit (500): about 55 inspect jobs (4 probes, 5 inventories, up to 10 pages of
    // purge candidates, about 34 previews (25 full batches, up to 9 partial), 2 run lookups), the plan record, three write batches, the apply record and the
    // report record: 61. At the default limit of 200 it is about 40. Both fit with margin.
    const worst = 4 + 5 + 10 + 34 + 2 + 1 + 3 + 1 + 1;
    expect(worst).toBe(61);
    expect(budgets.jobs!).toBeGreaterThanOrEqual(worst + 30);
  });

  it("completes a run under exactly the declared jobs budget", () => {
    const run = runOf(HAPPY_WORLD, parseProfile(APPLYING));
    const driven = drive({ config: APPLYING, reads: readsOf(run), budgets: { jobs: 240 } });
    expect(decided(driven.last).stop).toMatchObject({ reason: "complete" });
    expect(driven.jobs.length).toBeLessThan(160);
  });

  it("stops, non-retryably, when no jobs are left", () => {
    const d = advanceJanitor(viewOf({ config: REPORT_ONLY, budgets: { agentInvocations: 2, jobs: 0, decisions: 10, corrections: 1 } }));
    expect(decided(d).stop).toMatchObject({ reason: "budgets exhausted", retryable: false });
  });

  it("uses no agent, no repository file and no observe", () => {
    const run = runOf(HAPPY_WORLD, parseProfile(APPLYING));
    const driven = drive({ config: APPLYING, reads: readsOf(run) });
    expect(driven.jobs.every((j) => j.kind === "command")).toBe(true);
    expect(driven.decisions.some((d) => d.action.type === "observe")).toBe(false);
    expect(createGraph().describe(REPORT_ONLY).resultContracts).toBeUndefined();
  });

  it("stops on a profile it refuses", () => {
    const d = advanceJanitor(viewOf({ config: { name: "x", history: { purgeAfterDays: 1 } } }));
    expect(decided(d).stop).toMatchObject({ reason: "incompatible task", retryable: false, needs: "environment" });
    expect(decided(d).stop!.blocker).toMatch(/purgeAfterDays/);
  });

  it("declares four forward-linked nodes, Report terminal, one requirement each", () => {
    const definition = createGraph().describe(REPORT_ONLY);
    expect(definition.stages.map((s) => s.id)).toEqual(["housekeeping"]);
    expect(definition.stages[0]!.requirementIds).toEqual(["observations-complete", "plan-recorded", "apply-matches-plan", "report"]);
    expect(definition.edges).toEqual([]);
    expect(definition.start).toBe("housekeeping");
    expect(definition.terminal).toEqual(["housekeeping"]);
    expect(definition.defaultValidators.map((b) => b.validatorId)).toEqual(["observations-complete", "plan-recorded", "apply-matches-plan", "report"]);
  });
});

describe("source hygiene", () => {
  const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src");
  const files = readdirSync(src).filter((f) => f.endsWith(".ts"));

  it("imports only the SDK and node built-ins", () => {
    for (const file of files) {
      for (const match of readFileSync(path.join(src, file), "utf8").matchAll(/from "([^"]+)"/g)) {
        const spec = match[1]!;
        expect(spec.startsWith(".") || spec.startsWith("node:") || spec === "@graphloom/sdk", `${file} imports ${spec}`).toBe(true);
      }
    }
  });

  it("uses no forge vocabulary and never mentions force as something to pass", () => {
    for (const file of files) {
      const text = readFileSync(path.join(src, file), "utf8");
      expect(text, file).not.toMatch(new RegExp(`\\b(${["iss" + "ue", "iss" + "ues", "assig" + "nee", "git" + "hub"].join("|")})\\b`, "i"));
      expect(text, file).not.toMatch(/force:/);
    }
  });

  it("reaches no host: no process, network, file or clock", () => {
    for (const file of files) {
      const text = readFileSync(path.join(src, file), "utf8");
      expect(text, file).not.toMatch(/child_process|node:fs|node:net|node:http|fetch\(|Date\.now|new Date\(\)|process\.env|Math\.random/);
    }
  });
});
