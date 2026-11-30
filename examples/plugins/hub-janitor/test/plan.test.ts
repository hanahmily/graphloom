// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { parseObservations, parseProfile, plan, type Plan } from "../src/index.js";
import { drive, type Reads } from "./driver.js";
import { scenarioOf } from "../src/rehearsal.js";
import { MAX_PURGE_PAGES } from "../src/constants.js";
import { purgeCandidates } from "../src/observations.js";
import { CATEGORIES } from "../src/observations.js";
import { DEFAULT_PROFILE, HAPPY_WORLD, HUB_DOWN_WORLD, OBSERVED_AT, inspectPayloads, runOf, type ArchivedEntry, type LiveEntry, type World } from "../src/samples.js";
import { bytesOf } from "../src/plan.js";
import { MAX_RECORD_BYTES } from "../src/constants.js";
import type { Payload } from "../src/observations.js";

const DAY = 86_400_000;
const at = (daysAgo: number, extraMs = 0): string => new Date(Date.parse(OBSERVED_AT) - daysAgo * DAY + extraMs).toISOString();

function planOf(world: World, profile = DEFAULT_PROFILE, tweak?: (payloads: Payload[]) => void): Plan {
  const payloads = inspectPayloads(world, profile);
  tweak?.(payloads);
  return plan(parseObservations(payloads, profile), profile);
}

const live = (id: string, state: LiveEntry["state"], updatedAt: string, over: Partial<LiveEntry> = {}): LiveEntry => ({ id, runId: `run-${id}`, state, updatedAt, graph: "release", ...over });
const archived = (id: string, archivedAt: string, over: Partial<ArchivedEntry> = {}): ArchivedEntry => ({ id, runId: `run-${id}`, state: "succeeded", archivedAt, graph: "release", ...over });
const only = (inventories: NonNullable<World["inventories"]>, over: Partial<World> = {}): World => ({ hub: { reachable: true }, docker: { up: true, containers: [] }, freeGiB: 100, inventories, ...over });
const ids = (list: { id: string }[]): string[] => list.map((i) => i.id);

describe("plan on a world with candidates in every category", () => {
  const p = planOf(HAPPY_WORLD);

  it("archives the oldest first, across categories, each with only the state and time the hub showed", () => {
    expect(ids(p.archive)).toEqual(["s-fail-1", "s-succ-1", "s-can-1", "s-succ-2", "s-jan-1", "s-reh-2", "s-reh-1"]);
    expect(p.archive[0]).toEqual({ id: "s-fail-1", expectState: "failed", expectUpdatedAt: "2026-10-15T12:00:00.000Z" });
  });

  it("purges archived runs old enough that the hub's own dry run says it would purge, with the cutoff the executor re-checks", () => {
    expect(p.purge).toEqual([{ id: "s-old-1" }, { id: "s-old-2" }]);
    expect(p.purgeBefore).toBe("2026-09-01T03:00:00.000Z");
  });

  it("does not plan the purge the hub refuses, and says how the previews came out", () => {
    expect(ids(p.purge)).not.toContain("s-old-3");
    expect(p.candidates.purge).toEqual({ matched: 3, returned: 3, eligible: 3, oldestAgeDays: 107, previewed: 3, wouldPurge: 2, blocked: 1, unknown: 0 });
    expect(p.notes).toContain("purge: 3 previewed, 2 the hub would purge, 1 blocked by the hub, 0 unknown (not planned)");
  });

  it("removes only the stopped containers whose run the hub says is over and which are old enough, and counts the rest by lookup state", () => {
    expect(p.dockerRemove).toEqual(["c0ffee01", "c0ffee04"]);
    expect(p.notes).toContain("containers skipped: 1 not stopped");
    expect(p.notes).toContain("container runs by hub lookup: 1 live-terminal-drained, 1 archived, 1 live-nonterminal");
  });

  it("summarises every candidate category with its oldest age", () => {
    expect(p.candidates.succeeded).toEqual({ matched: 2, returned: 2, eligible: 2, oldestAgeDays: 28 });
    expect(p.candidates.failed).toEqual({ matched: 1, returned: 1, eligible: 1, oldestAgeDays: 45 });
    expect(Object.keys(p.candidates).sort()).toEqual(["canceled", "failed", "janitor", "purge", "rehearsal", "succeeded"]);
  });

  it("has no finding on a healthy host", () => {
    expect(p.findings).toEqual([]);
  });

  it("is deterministic and JSON-clean", () => {
    expect(planOf(HAPPY_WORLD)).toEqual(p);
    expect(JSON.parse(JSON.stringify(p))).toEqual(p);
    expect(p.observedAt).toBe(OBSERVED_AT);
  });
});

describe("per-category age boundaries", () => {
  const cases: [string, keyof NonNullable<World["inventories"]>, LiveEntry["state"], number, Partial<LiveEntry>][] = [
    ["succeeded", "succeeded", "succeeded", 14, {}],
    ["canceled", "canceled", "canceled", 14, {}],
    ["failed", "failed", "failed", 30, {}],
    ["rehearsal", "rehearsal", "succeeded", 1, { rehearsal: true, graph: "hello" }],
    ["janitor", "janitor", "canceled", 7, { graph: "hub-janitor" }],
  ];
  for (const [name, category, state, days, over] of cases) {
    it(`${name}: a run exactly ${days}d old waits, one a millisecond older is archived`, () => {
      const exact = planOf(only({ [category]: [live("s-edge", state, at(days), over)] }));
      expect(exact.archive).toEqual([]);
      const older = planOf(only({ [category]: [live("s-edge", state, at(days, -1), over)] }));
      expect(ids(older.archive)).toEqual(["s-edge"]);
    });
  }

  it("purge: an archive entry exactly purgeAfterDays old waits", () => {
    expect(planOf(only({ purge: [archived("s-edge", at(90))] })).purge).toEqual([]);
    expect(ids(planOf(only({ purge: [archived("s-edge", at(90, -1))] })).purge)).toEqual(["s-edge"]);
  });

  it("follows the profile's ages", () => {
    const profile = parseProfile({ name: "x", history: { archiveFailedAfterDays: 10 } });
    const world = only({ failed: [live("s-f", "failed", at(11))] });
    expect(planOf(world, profile).archive).toHaveLength(1);
    expect(planOf(world).archive).toHaveLength(0);
  });
});

describe("what a category's entries must be", () => {
  it("excludes a succeeded or canceled run of the janitor's own graph from the general categories", () => {
    const p = planOf(only({ succeeded: [live("s-self", "succeeded", at(20), { graph: "hub-janitor" })], canceled: [live("s-self2", "canceled", at(20), { graph: "hub-janitor" })] }));
    expect(p.archive).toEqual([]);
  });

  it("covers only succeeded and canceled runs in the janitor category: a failed janitor run is not one", () => {
    const p = planOf(only({ janitor: [live("s-jf", "failed", at(8), { graph: "hub-janitor" }), live("s-jc", "canceled", at(8, -1000), { graph: "hub-janitor" })] }));
    expect(ids(p.archive)).toEqual(["s-jc"]);
  });

  it("archives a failed janitor run under the general failed rule: not before archiveFailedAfterDays", () => {
    const young = planOf(only({ failed: [live("s-jf", "failed", at(29), { graph: "hub-janitor" })] }));
    expect(young.archive).toEqual([]);
    const old = planOf(only({ failed: [live("s-jf", "failed", at(31), { graph: "hub-janitor" })] }));
    expect(ids(old.archive)).toEqual(["s-jf"]);
  });

  it("asks for the janitor's own runs by state, and a failed run of any graph under the failed rule", () => {
    expect(CATEGORIES.janitor).toMatchObject({ states: ["succeeded", "canceled"], graph: "hub-janitor", rehearsal: false });
    expect(CATEGORIES.failed.notGraph).toBeUndefined();
    expect(CATEGORIES.succeeded.notGraph).toBe("hub-janitor");
    expect(CATEGORIES.canceled.notGraph).toBe("hub-janitor");
  });

  it("treats a run whose summary has no graph as an everything-else run, not a janitor run", () => {
    const noGraph = (id: string, state: LiveEntry["state"], daysAgo: number): LiveEntry => ({ id, runId: `run-${id}`, state, updatedAt: at(daysAgo) });
    expect(ids(planOf(only({ succeeded: [noGraph("s-n1", "succeeded", 15)] })).archive)).toEqual(["s-n1"]);
    expect(planOf(only({ succeeded: [noGraph("s-n2", "succeeded", 8)] })).archive).toEqual([]);
    expect(planOf(only({ janitor: [noGraph("s-n3", "succeeded", 8)] })).archive).toEqual([]);
  });

  it("excludes a janitor run younger than its own age, even when the executor listed it", () => {
    const p = planOf(only({ janitor: [live("s-j-young", "succeeded", at(3), { graph: "hub-janitor" }), live("s-j-old", "succeeded", at(8), { graph: "hub-janitor" })] }));
    expect(ids(p.archive)).toEqual(["s-j-old"]);
  });

  it("excludes a rehearsal from a real-run category and a real run from the rehearsal category", () => {
    const p = planOf(only({
      succeeded: [live("s-reh-in-real", "succeeded", at(20), { rehearsal: true })],
      rehearsal: [live("s-real-in-reh", "succeeded", at(5), { rehearsal: false })],
    }));
    expect(p.archive).toEqual([]);
  });

  it("excludes a run of the wrong state for its category", () => {
    expect(planOf(only({ succeeded: [live("s-x", "failed", at(20))] })).archive).toEqual([]);
  });

  it("excludes a live run whose launch has not drained", () => {
    const p = planOf(only({ succeeded: [live("s-busy", "succeeded", at(20))] }), DEFAULT_PROFILE, (payloads) => {
      for (const payload of payloads) if (payload["operation"] === "run-inventory") for (const e of payload["entries"] as Payload[]) e["drained"] = false;
    });
    expect(p.archive).toEqual([]);
    expect(p.candidates.succeeded).toMatchObject({ returned: 1, eligible: 0 });
  });

  it("lists a run in one category only", () => {
    const same = live("s-dup", "succeeded", at(20));
    expect(planOf(only({ succeeded: [same], rehearsal: [{ ...same, rehearsal: true }] })).archive).toHaveLength(1);
  });

  it("never plans a purge for a run it archives in the same plan", () => {
    const p = planOf(only({ succeeded: [live("s-a", "succeeded", at(20))], purge: [archived("s-b", at(100))] }));
    expect(ids(p.archive)).toEqual(["s-a"]);
    expect(ids(p.purge)).toEqual(["s-b"]);
  });
});

describe("caps", () => {
  it("applies the archive cap across categories and says how many wait", () => {
    const many = Array.from({ length: 8 }, (_, i) => live(`s-${i}`, "succeeded", at(20 + i)));
    const p = planOf(only({ succeeded: many }), parseProfile({ name: "x", history: { maxArchivesPerRun: 5 } }));
    expect(p.archive).toHaveLength(5);
    // The oldest five.
    expect(ids(p.archive)).toEqual(["s-7", "s-6", "s-5", "s-4", "s-3"]);
    expect(p.notes).toContain("archive cap reached: 5 planned, 3 more candidate(s) wait for a later run");
  });

  it("applies the purge cap", () => {
    const many = Array.from({ length: 25 }, (_, i) => archived(`s-${String(i).padStart(2, "0")}`, at(100 + i)));
    const p = planOf(only({ purge: many }));
    expect(p.purge).toHaveLength(20);
    expect(p.notes).toContain("purge cap reached: 20 planned, 5 more candidate(s) wait for a later run");
  });

  it("applies the container removal cap", () => {
    const containers = Array.from({ length: 3 }, (_, i) => ({ id: `c${i}`, run: "run-t", createdAt: "2026-11-20 10:00:00 +0000 UTC", state: "exited" }));
    const world = only({}, { docker: { up: true, containers }, runStates: { "run-t": "live-terminal-drained" } });
    const p = planOf(world, parseProfile({ name: "x", limits: { maxRemovalsPerRun: 2 } }));
    expect(p.dockerRemove).toEqual(["c0", "c1"]);
    expect(p.notes).toContain("removal cap reached: 2 planned, 1 more container(s) wait for a later run");
  });

  it("has no byte-cap setting to note: the profile refuses it, so the plan never mentions one", () => {
    expect(planOf(HAPPY_WORLD).notes.some((n) => /maxBytes/.test(n))).toBe(false);
  });
});

describe("the plan fits the record", () => {
  const FULL_ID = (i: number): string => `s-${String(i).padStart(8, "0")}-1111-2222-3333-444455556666`;
  const hex64 = (i: number): string => i.toString(16).padStart(64, "a");
  const fullCapsWorld = (): World => {
    const archives = Array.from({ length: 60 }, (_, i) => live(FULL_ID(i), "succeeded", at(20 + i)));
    const purges = Array.from({ length: 30 }, (_, i) => archived(FULL_ID(100 + i), at(100 + i)));
    const containers = Array.from({ length: 60 }, (_, i) => ({ id: hex64(i), run: "run-t", createdAt: "2026-11-20 10:00:00 +0000 UTC", state: "exited" }));
    return only({ succeeded: archives, purge: purges }, { docker: { up: true, containers }, runStates: { "run-t": "live-terminal-drained" } });
  };

  it("holds all 50 archives, 20 purges and 50 removals with real-length ids, with margin, and no contradicting notes", () => {
    const p = planOf(fullCapsWorld());
    expect([p.archive.length, p.purge.length, p.dockerRemove.length]).toEqual([50, 20, 50]);
    // 11,108 bytes of the record's 11,500 (the previews' counts and the lookup note added about 190 to the earlier plan).
    expect(bytesOf(p)).toBeLessThanOrEqual(MAX_RECORD_BYTES - 300);
    expect(p.notes).toEqual([
      "container runs by hub lookup: 60 live-terminal-drained",
      "archive cap reached: 50 planned, 10 more candidate(s) wait for a later run",
      "purge cap reached: 20 planned, 10 more candidate(s) wait for a later run",
      "removal cap reached: 50 planned, 10 more container(s) wait for a later run",
    ]);
  });

  it("keeps every category in a plan that is still too long, cutting round-robin, and states what was planned and dropped", () => {
    const longId = (i: number): string => `s-${String(i).padStart(3, "0")}-${"x".repeat(110)}`;
    const many = Array.from({ length: 50 }, (_, i) => live(longId(i), "succeeded", at(20 + i)));
    const purges = Array.from({ length: 20 }, (_, i) => archived(longId(100 + i), at(100 + i)));
    const containers = Array.from({ length: 50 }, (_, i) => ({ id: `${i.toString(16).padStart(3, "0")}${"c".repeat(100)}`, run: "run-t", createdAt: "2026-11-20 10:00:00 +0000 UTC", state: "exited" }));
    const p = planOf(only({ succeeded: many, purge: purges }, { docker: { up: true, containers }, runStates: { "run-t": "live-terminal-drained" } }));
    expect(bytesOf(p)).toBeLessThanOrEqual(MAX_RECORD_BYTES);
    // No category is starved or dropped entirely, and the counts differ by at most one round.
    expect(p.archive.length).toBeGreaterThan(0);
    expect(p.purge.length).toBeGreaterThan(0);
    expect(p.dockerRemove.length).toBeGreaterThan(0);
    expect(p.archive.length + p.purge.length + p.dockerRemove.length).toBeLessThan(120);
    expect(Math.abs(p.archive.length - p.dockerRemove.length)).toBeLessThanOrEqual(1);
    // What stays is the oldest of each category.
    expect(ids(p.archive)).toEqual(many.slice().reverse().slice(0, p.archive.length).map((e) => e.id));
    // The notes are written after the cut and agree with the plan.
    const a = p.archive.length, u = p.purge.length, r = p.dockerRemove.length;
    expect(p.notes).toContain(`archive: ${a} planned of 50 candidate(s), 0 over the cap of 50, ${50 - a} dropped to fit the ${MAX_RECORD_BYTES} byte record; ${50 - a} wait for a later run`);
    // Purge has only 20 items, so round-robin keeps all of them while the longer lists are cut: nothing to say about it.
    expect(u).toBe(20);
    expect(p.notes.some((n) => n.startsWith("purge"))).toBe(false);
    expect(p.notes).toContain(`removal: ${r} planned of 50 candidate(s), 0 over the cap of 50, ${50 - r} dropped to fit the ${MAX_RECORD_BYTES} byte record; ${50 - r} wait for a later run`);
    expect(p.notes.some((n) => /cap reached|plan cut/.test(n))).toBe(false);
  });

  it("recomputes the same compact plan a record carries", () => {
    const p = planOf(HAPPY_WORLD);
    expect(JSON.parse(JSON.stringify(p))).toEqual(p);
    expect(Object.keys(p.archive[0]!).sort()).toEqual(["expectState", "expectUpdatedAt", "id"]);
    expect(Object.keys(p.purge[0]!)).toEqual(["id"]);
  });
});

describe("a host that is not healthy is a finding, never a failure", () => {
  it("plans nothing, with the reason, when the hub is unreachable", () => {
    const p = planOf(HUB_DOWN_WORLD);
    expect(p.archive).toEqual([]);
    expect(p.purge).toEqual([]);
    expect(p.dockerRemove).toEqual([]);
    expect(p.findings).toEqual([{ code: "hub-unreachable", detail: "connect ENOENT /run/graphloom/hub.sock" }]);
    expect(p.notes[0]).toMatch(/hub is unreachable, so nothing is planned/);
    expect(p.observedAt).toBe(OBSERVED_AT);
  });

  it("reports Docker down and plans no container removal", () => {
    const p = planOf(only({}, { docker: { up: false, problem: "docker not found on PATH" } }));
    expect(p.findings).toEqual([{ code: "docker-unavailable", detail: "docker not found on PATH" }]);
    expect(p.dockerRemove).toEqual([]);
  });

  it("reports a low disk, and not one exactly at the floor", () => {
    expect(planOf(only({}, { freeGiB: 9.9 })).findings).toEqual([{ code: "disk-low", detail: "9.9 GiB free, below the 10 GiB the profile asks for" }]);
    expect(planOf(only({}, { freeGiB: 10 })).findings).toEqual([]);
  });

  it("reports an unreadable disk", () => {
    expect(planOf(only({}, { diskProblem: "cannot read the file system" })).findings.map((f) => f.code)).toEqual(["disk-unreadable"]);
  });

  it("reports a hub window that may hide older runs, and a cut inventory as more remaining", () => {
    const p = planOf(only({ succeeded: [live("s-1", "succeeded", at(20))] }, { incompleteWindows: ["succeeded"], cut: { succeeded: 400 } }));
    expect(p.findings.map((f) => f.code)).toEqual(["hub-window-incomplete", "more-remains"]);
    expect(p.findings[1]!.detail).toBe("succeeded runs to archive: 401 match, 1 listed; the rest wait for a later run");
    expect(p.archive).toHaveLength(1);
  });

  it("passes the hub's warnings and errors along, bounded", () => {
    const warnings = Array.from({ length: 8 }, (_, i) => `warning ${i}`);
    const p = planOf(only({}, { hub: { reachable: true, warnings } }));
    expect(p.findings.filter((f) => f.code === "hub-warning")).toHaveLength(5);
    expect(p.notes).toContain("3 more hub warning(s) not listed");
  });

  it("ignores an inventory that answered a different question than the one asked, and says so", () => {
    const p = planOf(only({ succeeded: [live("s-1", "succeeded", at(20))] }), DEFAULT_PROFILE, (payloads) => {
      for (const payload of payloads) if (payload["operation"] === "run-inventory" && payload["scope"] === "live") payload["before"] = "2026-11-29T00:00:00.000Z";
    });
    expect(p.archive).toEqual([]);
    expect(p.findings.some((f) => f.code === "inventory-mismatch")).toBe(true);
  });

  it("reports an inventory the hub could not answer", () => {
    const p = planOf(only({}), DEFAULT_PROFILE, (payloads) => {
      const failed = payloads.find((x) => x["operation"] === "run-inventory" && x["scope"] === "archived")!;
      failed["hub"] = { reachable: false, problem: "hub answered 503" };
      failed["entries"] = [];
    });
    expect(p.findings).toEqual([{ code: "inventory-unavailable", detail: "archived runs to purge: hub answered 503" }]);
  });

  it("plans nothing, and says why, without the hub's clock", () => {
    const p = planOf(only({}), DEFAULT_PROFILE, (payloads) => void delete payloads[0]!["observedAt"]);
    expect(p.findings.some((f) => f.code === "hub-clock-missing")).toBe(true);
    expect(p.archive).toEqual([]);
  });
});

describe("containers", () => {
  const container = (over: Record<string, string>) => ({ id: "c1", run: "run-t", createdAt: "2026-11-20 10:00:00 +0000 UTC", state: "exited", ...over });
  const planFor = (c: ReturnType<typeof container>, runStates: World["runStates"] = { "run-t": "live-terminal-drained" }, profile = DEFAULT_PROFILE) =>
    planOf(only({}, { docker: { up: true, containers: [c] }, ...(runStates !== undefined ? { runStates } : {}) }), profile);

  it("removes a stopped container of a run the hub says is over, past docker.minAgeHours", () => {
    expect(planFor(container({})).dockerRemove).toEqual(["c1"]);
  });
  it("accepts every stopped state", () => {
    for (const state of ["exited", "created", "dead"]) expect(planFor(container({ state })).dockerRemove).toHaveLength(1);
  });
  it("keeps a running, paused or restarting container", () => {
    for (const state of ["running", "paused", "restarting"]) expect(planFor(container({ state })).dockerRemove).toEqual([]);
  });
  it("keeps a container younger than the minimum age, and removes one exactly at it", () => {
    expect(planFor(container({ createdAt: "2026-11-29 03:00:01 +0000 UTC" })).dockerRemove).toEqual([]);
    expect(planFor(container({ createdAt: "2026-11-29 03:00:00 +0000 UTC" })).dockerRemove).toHaveLength(1);
  });
  it("reads a time zone offset", () => {
    expect(planFor(container({ createdAt: "2026-11-29 05:00:00 +0200 UTC" })).dockerRemove).toHaveLength(1);
    expect(planFor(container({ createdAt: "2026-11-29 05:00:01 +0200 UTC" })).dockerRemove).toEqual([]);
  });
  it("removes a container whose run was archived or purged, which the inventories no longer list", () => {
    expect(planFor(container({ run: "run-a" }), { "run-a": "archived" }).dockerRemove).toEqual(["c1"]);
    expect(planFor(container({ run: "run-p" }), { "run-p": "purged" }).dockerRemove).toEqual(["c1"]);
  });
  it("keeps the container of a run that is not over, or that the hub does not know, and counts each by its lookup state", () => {
    for (const state of ["live-terminal-undrained", "live-nonterminal", "unknown"] as const) {
      const p = planFor(container({}), { "run-t": state });
      expect(p.dockerRemove, state).toEqual([]);
      expect(p.notes, state).toContain(`container runs by hub lookup: 1 ${state}`);
    }
    expect(planFor(container({}), {}).notes).toContain("container runs by hub lookup: 1 unknown");
  });
  it("counts exactly, by lookup state, across containers", () => {
    const containers = [container({ id: "c1" }), container({ id: "c2" }), container({ id: "c3", run: "run-b" }), container({ id: "c4", run: "run-c" }), container({ id: "c5", run: "run-d" })];
    const p = planOf(only({}, { docker: { up: true, containers }, runStates: { "run-t": "live-terminal-drained", "run-b": "live-nonterminal", "run-c": "purged" } }));
    expect(p.dockerRemove).toEqual(["c1", "c2", "c4"]);
    expect(p.notes).toContain("container runs by hub lookup: 2 live-terminal-drained, 1 purged, 1 live-nonterminal, 1 unknown");
  });
  it("never looks up or removes a container whose run label is not a valid run id (a space, a colon, over 128 characters), and counts them", () => {
    const labels = ["my app:v1", "x".repeat(130), "a/b", ""];
    const containers = [container({ id: "ok" }), ...labels.map((run, i) => container({ id: `bad${i}`, run }))];
    const world = only({}, { docker: { up: true, containers }, runStates: { "run-t": "live-terminal-drained" } });
    const payloads = inspectPayloads(world, DEFAULT_PROFILE);
    const lookups = payloads.filter((x) => x["operation"] === "run-lookup");
    // The inspect stage finishes: the only run asked about is the valid one (so the executor's schema accepts the input).
    expect(lookups).toHaveLength(1);
    expect((lookups[0]!["items"] as { runId: string }[]).map((i) => i.runId)).toEqual(["run-t"]);
    const p = plan(parseObservations(payloads, DEFAULT_PROFILE), DEFAULT_PROFILE);
    expect(p.dockerRemove).toEqual(["ok"]);
    expect(p.notes).toContain("4 container(s) with a label that is not a valid run id: never removed");
  });
  it("a container with an illegal label alone asks no lookup at all", () => {
    const payloads = inspectPayloads(only({}, { docker: { up: true, containers: [container({ run: "my app:v1" })] } }), DEFAULT_PROFILE);
    expect(payloads.some((x) => x["operation"] === "run-lookup")).toBe(false);
  });
  it("reports a hub that could not be relied on during the lookups, and removes nothing", () => {
    const p = planOf(only({}, { docker: { up: true, containers: [container({})] }, lookupHubProblem: "hub answered 503" }));
    expect(p.dockerRemove).toEqual([]);
    expect(p.findings).toContainEqual({ code: "run-lookup-unavailable", detail: "the hub's run lookup: hub answered 503" });
  });
  it("a container beyond the lookup cap (twice the removal cap) is not removed, and the count says so", () => {
    const profile = parseProfile({ name: "x", limits: { maxRemovalsPerRun: 1 } });
    const containers = [1, 2, 3].map((n) => container({ id: `c${n}`, run: `run-${n}`, createdAt: `2026-11-2${n} 10:00:00 +0000 UTC` }));
    const p = planOf(only({}, { docker: { up: true, containers }, runStates: { "run-1": "live-terminal-drained", "run-2": "live-terminal-drained", "run-3": "live-terminal-drained" } }), profile);
    expect(p.dockerRemove).toEqual(["c1"]);
    expect(p.notes).toContain("container runs by hub lookup: 2 live-terminal-drained, 1 not looked up (beyond the cap of 2 runs)");
  });
  it("skips a container whose creation time cannot be read, and counts it", () => {
    const p = planFor(container({ createdAt: "last week" }));
    expect(p.dockerRemove).toEqual([]);
    expect(p.notes).toContain("containers skipped: 1 with an unreadable creation time");
  });
  it("follows docker.minAgeHours", () => {
    const profile = parseProfile({ name: "x", docker: { minAgeHours: 1000 } });
    expect(planFor(container({}), undefined, profile).dockerRemove).toEqual([]);
  });
});

describe("purges the hub refuses do not take slots (its own dry run decides)", () => {
  const refusal = (id: string): string => `cannot delete run run-${id}: its worktree has uncommitted changes (GREETING.txt); the janitor never forces`;
  const many = (n: number) => Array.from({ length: n }, (_, i) => archived(`s-${String(i).padStart(2, "0")}`, at(100 + n - i)));

  it("plans the first candidates the hub would purge, skipping the refused ones at the front", () => {
    const profile = parseProfile({ name: "x", history: { maxPurgesPerRun: 2 } });
    const candidates = many(6);
    const previews = { "s-00": { refused: refusal("s-00") }, "s-01": { refused: refusal("s-01") } };
    const p = planOf(only({ purge: candidates }, { previews }), profile);
    expect(ids(p.purge)).toEqual(["s-02", "s-03"]);
    expect(p.candidates.purge).toMatchObject({ eligible: 6, previewed: 6, wouldPurge: 4, blocked: 2, unknown: 0 });
  });

  it("stops previewing as soon as maxPurgesPerRun purgeable candidates are found, and previews no more than needed", () => {
    const profile = parseProfile({ name: "x", history: { maxPurgesPerRun: 2 } });
    const payloads = inspectPayloads(only({ purge: many(100) }), profile);
    // The first two previewed are purgeable: one batch of 20 is enough.
    expect(payloads.filter((x) => x["operation"] === "hub-purge-preview")).toHaveLength(1);
    const p = plan(parseObservations(payloads, profile), profile);
    expect(p.purge).toHaveLength(2);
    expect(p.candidates.purge).toMatchObject({ previewed: 20, wouldPurge: 20, blocked: 0 });
  });

  it("starvation cannot happen while an eligible candidate is within the previewed window", () => {
    const profile = parseProfile({ name: "x", history: { maxPurgesPerRun: 1 } });
    const previews = { "s-00": { refused: refusal("s-00") }, "s-01": { refused: refusal("s-01") } };
    expect(ids(planOf(only({ purge: many(5) }, { previews }), profile).purge)).toEqual(["s-02"]);
  });

  it("does not plan a candidate whose preview timed out or never answered: it is unknown", () => {
    const profile = parseProfile({ name: "x", history: { maxPurgesPerRun: 2 } });
    const p = planOf(only({ purge: many(4) }, { previews: { "s-00": { timedOut: true } } }), profile);
    expect(ids(p.purge)).toEqual(["s-01", "s-02"]);
    expect(p.candidates.purge).toMatchObject({ blocked: 0, unknown: 1 });
    const down = planOf(only({ purge: many(4) }, { previewHubProblem: "hub answered 503" }), profile);
    expect(down.purge).toEqual([]);
    expect(down.purgeBefore).toBeUndefined();
    expect(down.candidates.purge).toMatchObject({ wouldPurge: 0, unknown: 4 });
    expect(down.findings).toContainEqual({ code: "purge-preview-unavailable", detail: "the hub's purge preview: hub answered 503" });
  });

  it("treats a candidate with no files on disk (the preview says already-purged) as purgeable: the purge marks it", () => {
    const p = planOf(only({ purge: many(2) }, { previews: { "s-00": { outcome: "already-purged" } } }));
    expect(ids(p.purge)).toEqual(["s-00", "s-01"]);
  });

  it("plans no purge, and no cutoff, when every previewed candidate is refused", () => {
    const p = planOf(only({ purge: many(2) }, { previews: { "s-00": { refused: refusal("s-00") }, "s-01": { refused: refusal("s-01") } } }));
    expect(p.purge).toEqual([]);
    expect(p.purgeBefore).toBeUndefined();
  });

  it("pages through refused heads: 24 refused entries in front of clean ones still yields the one purge (the end-to-end repro)", () => {
    const profile = parseProfile({ name: "x", history: { maxPurgesPerRun: 1 } });
    const candidates = many(41);
    const previews = Object.fromEntries(candidates.slice(0, 24).map((c) => [c.id, { refused: refusal(c.id) }]));
    const payloads = inspectPayloads(only({ purge: candidates }, { previews, pageSize: 10 }), profile);
    // Inventory pages of 10 (each after the first starts at the newest candidate so far, inclusive, so it adds 9 new ones) are read as the candidates in hand run out.
    expect(payloads.filter((x) => x["operation"] === "hub-purge-preview").map((c) => (c["items"] as unknown[]).length)).toEqual([10, 9, 9]);
    expect(payloads.filter((x) => x["operation"] === "run-inventory" && x["scope"] === "archived")).toHaveLength(3);
    const p = plan(parseObservations(payloads, profile), profile);
    expect(ids(p.purge)).toEqual(["s-24"]);
    expect(p.candidates.purge).toMatchObject({ matched: 41, previewed: 28, wouldPurge: 4, blocked: 24, unknown: 0 });
  });

  it("with no limit in the way, pages until the candidates are exhausted and plans nothing when every one is refused", () => {
    const profile = parseProfile({ name: "x", history: { maxPurgesPerRun: 1 } });
    const candidates = many(35);
    const previews = Object.fromEntries(candidates.map((c) => [c.id, { refused: refusal(c.id) }]));
    const p = planOf(only({ purge: candidates }, { previews, pageSize: 10 }), profile);
    expect(p.purge).toEqual([]);
    expect(p.purgeBefore).toBeUndefined();
    expect(p.candidates.purge).toMatchObject({ previewed: 35, blocked: 35, wouldPurge: 0 });
    // Every candidate was asked about, so nothing is "not previewed".
    expect(p.notes.some((n) => /not previewed/.test(n))).toBe(false);
  });

  it("stops at history.purgePreviewLimit and says how many candidates were not previewed", () => {
    const profile = parseProfile({ name: "x", history: { maxPurgesPerRun: 1, purgePreviewLimit: 12 } });
    const candidates = many(40);
    const previews = Object.fromEntries(candidates.map((c) => [c.id, { refused: refusal(c.id) }]));
    const p = planOf(only({ purge: candidates }, { previews, pageSize: 10 }), profile);
    expect(p.purge).toEqual([]);
    expect(p.candidates.purge).toMatchObject({ previewed: 12, blocked: 12 });
    expect(p.notes).toContain("28 purge candidates were not previewed; if blocked entries persist, review them with `graphloom hub purge <id> --dry-run` and purge them deliberately with --force");
  });

  it("does not count a candidate whose preview timed out or never answered as blocked, and does not plan it", () => {
    const profile = parseProfile({ name: "x", history: { maxPurgesPerRun: 2 } });
    const p = planOf(only({ purge: many(5) }, { previews: { "s-00": { timedOut: true }, "s-01": { refused: refusal("s-01") } } }), profile);
    expect(ids(p.purge)).toEqual(["s-02", "s-03"]);
    expect(p.candidates.purge).toMatchObject({ blocked: 1, unknown: 1 });
  });

  /** Drives the graph over `world` with the executors' reads given by `reads` (the last read of an id repeats). */
  const driveWith = (world: World, profile: ReturnType<typeof parseProfile>, config: unknown, edit: (reads: Record<string, unknown[]>) => void = () => undefined) => {
    const reads = structuredClone(scenarioOf(runOf(world, profile)).reads) as Record<string, unknown[]>;
    edit(reads);
    return drive({ config, reads: reads as Reads });
  };
  const sequence = (jobs: { executor?: { id: string }; input?: unknown }[]): string[] =>
    jobs.map((j) => j.executor!.id.replace("graphloom.hub-maintenance/", "") + ((j.input as Record<string, unknown>)?.["scope"] === "archived" ? ((j.input as Record<string, unknown>)["notBefore"] !== undefined ? "(page)" : "(purge)") : ""));

  it("a hub that keeps returning the same page ends the paging after that page: the graph terminates with the exact job sequence", () => {
    const config = { name: "x", history: { maxPurgesPerRun: 1 } };
    const profile = parseProfile(config);
    const candidates = many(40);
    const previews = Object.fromEntries(candidates.map((c) => [c.id, { refused: refusal(c.id) }]));
    // A hub that ignores the cursor: every page after the purge list's first is that first page again.
    const driven = driveWith(only({ purge: candidates }, { previews, pageSize: 2, repeatFirstPage: true }), profile, config);
    expect(driven.last.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    expect(sequence(driven.jobs)).toEqual([
      "hub-health", "docker-health", "disk-usage", "docker-list", "run-inventory", "run-inventory", "run-inventory", "run-inventory", "run-inventory", "run-inventory(purge)",
      "hub-purge-preview", "run-inventory(page)", "record", "record", "record",
    ]);
  });

  it("a page that repeats the cursor entry or entries already in hand adds each candidate once: no id is previewed twice", () => {
    const config = { name: "x", history: { maxPurgesPerRun: 1 } };
    const profile = parseProfile(config);
    const candidates = many(9);
    const previews = Object.fromEntries(candidates.map((c) => [c.id, { refused: refusal(c.id) }]));
    const driven = driveWith(only({ purge: candidates }, { previews, pageSize: 4 }), profile, config);
    const asked = driven.jobs.filter((j) => j.executor!.id.endsWith("/hub-purge-preview")).flatMap((j) => (j.input as { ids: string[] }).ids);
    expect(asked).toEqual(candidates.map((c) => c.id));
    expect(new Set(asked).size).toBe(asked.length);
  });

  it("reads at most MAX_PURGE_PAGES pages of candidates, then stops, with candidates left", () => {
    const config = { name: "x", history: { maxPurgesPerRun: 1 } };
    const profile = parseProfile(config);
    const candidates = many(200);
    const previews = Object.fromEntries(candidates.map((c) => [c.id, { refused: refusal(c.id) }]));
    const driven = driveWith(only({ purge: candidates }, { previews, pageSize: 5 }), profile, config);
    expect(driven.last.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
    const pages = sequence(driven.jobs).filter((x) => x.startsWith("run-inventory(")).length;
    expect(pages).toBe(MAX_PURGE_PAGES);
    const p = planOf(only({ purge: candidates }, { previews, pageSize: 5 }), profile);
    expect(p.notes.some((n) => /purge candidates were not previewed/.test(n))).toBe(true);
  });

  it("stops sending preview batches once a preview says the hub cannot be relied on", () => {
    const config = { name: "x", history: { maxPurgesPerRun: 1 } };
    const profile = parseProfile(config);
    const candidates = many(60);
    const down = driveWith(only({ purge: candidates }, { previewHubProblem: "hub answered 503" }), profile, config);
    expect(sequence(down.jobs).filter((x) => x === "hub-purge-preview")).toHaveLength(1);
    const p = planOf(only({ purge: candidates }, { previewHubProblem: "hub answered 503" }), profile);
    expect(p.purge).toEqual([]);
    expect(p.candidates.purge).toMatchObject({ blocked: 0, unknown: 20 });
  });

  it("orders entries that share an archive instant by id in code-point order, as the executor does", () => {
    const same = at(100);
    const entriesTied = [archived("s-a", same), archived("s-B", same), archived("s-C", same)];
    const obs = parseObservations(inspectPayloads(only({ purge: entriesTied }), DEFAULT_PROFILE), DEFAULT_PROFILE);
    expect(purgeCandidates(obs.inventories.purge, DEFAULT_PROFILE, Date.parse(OBSERVED_AT)).map((e) => e.id)).toEqual(["s-B", "s-C", "s-a"]);
  });

});
