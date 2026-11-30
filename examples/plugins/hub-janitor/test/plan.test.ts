// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { parseObservations, parseProfile, plan, type Plan } from "../src/index.js";
import { CATEGORIES } from "../src/observations.js";
import { DEFAULT_PROFILE, HAPPY_WORLD, HUB_DOWN_WORLD, OBSERVED_AT, inspectPayloads, type ArchivedEntry, type LiveEntry, type World } from "../src/samples.js";
import { bytesOf } from "../src/plan.js";
import { MAX_RECORD_BYTES } from "../src/constants.js";
import type { Payload } from "../src/observations.js";

const DAY = 86_400_000;
const at = (daysAgo: number, extraMs = 0): string => new Date(Date.parse(OBSERVED_AT) - daysAgo * DAY + extraMs).toISOString();

function planOf(world: World, profile = DEFAULT_PROFILE, tweak?: (payloads: Payload[]) => void): Plan {
  const payloads = inspectPayloads(world, profile);
  tweak?.(payloads);
  return plan(parseObservations(payloads), profile);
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

  it("purges archived runs old enough, with the cutoff the executor re-checks", () => {
    expect(p.purge).toEqual([{ id: "s-old-1" }, { id: "s-old-2" }]);
    expect(p.purgeBefore).toBe("2026-09-01T03:00:00.000Z");
  });

  it("removes only the stopped container whose run is terminal and which is old enough", () => {
    expect(p.dockerRemove).toEqual(["c0ffee01"]);
    expect(p.notes).toEqual(["containers skipped: 1 not stopped, 1 whose run the hub does not list as terminal"]);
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
    const world = only({ dockerLive: [live("s-t", "succeeded", at(2), { runId: "run-t" })] }, { docker: { up: true, containers } });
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
    return only({ succeeded: archives, purge: purges, dockerLive: [live("s-t", "succeeded", at(2), { runId: "run-t" })] }, { docker: { up: true, containers } });
  };

  it("holds all 50 archives, 20 purges and 50 removals with real-length ids, with margin, and no contradicting notes", () => {
    const p = planOf(fullCapsWorld());
    expect([p.archive.length, p.purge.length, p.dockerRemove.length]).toEqual([50, 20, 50]);
    expect(bytesOf(p)).toBeLessThanOrEqual(MAX_RECORD_BYTES - 500);
    expect(p.notes).toEqual([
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
    const p = planOf(only({ succeeded: many, purge: purges, dockerLive: [live("s-t", "succeeded", at(2), { runId: "run-t" })] }, { docker: { up: true, containers } }));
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
  const run = live("s-t", "succeeded", at(3), { runId: "run-t" });
  const container = (over: Record<string, string>) => ({ id: "c1", run: "run-t", createdAt: "2026-11-20 10:00:00 +0000 UTC", state: "exited", ...over });
  const planFor = (c: ReturnType<typeof container>, inv: NonNullable<World["inventories"]> = { dockerLive: [run] }) => planOf(only(inv, { docker: { up: true, containers: [c] } }));

  it("removes a stopped container of a terminal run past docker.minAgeHours", () => {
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
  it("skips a container whose run the hub does not list, which the executor would refuse anyway", () => {
    expect(planFor(container({ run: "run-unknown" })).dockerRemove).toEqual([]);
  });
  it("takes the run from an archived inventory too", () => {
    const p = planFor(container({ run: "run-old" }), { dockerArchived: [archived("s-old", at(40), { runId: "run-old" })] });
    expect(p.dockerRemove).toHaveLength(1);
  });
  it("never lets a run whose inventory row is undrained make its container removable", () => {
    const undrain = (payloads: Payload[]): void => {
      for (const payload of payloads) if (payload["operation"] === "run-inventory" && payload["scope"] === "live") for (const e of payload["entries"] as Payload[]) e["drained"] = false;
    };
    const p = planOf(only({ dockerLive: [run] }, { docker: { up: true, containers: [container({})] } }), DEFAULT_PROFILE, undrain);
    expect(p.dockerRemove).toEqual([]);
    expect(p.notes).toContain("containers skipped: 1 whose run the hub does not list as terminal");
    // The same run in a candidate inventory that is undrained does not count either.
    const q = planOf(only({ succeeded: [live("s-t", "succeeded", at(20), { runId: "run-t" })], dockerLive: [] }, { docker: { up: true, containers: [container({})] } }), DEFAULT_PROFILE, undrain);
    expect(q.dockerRemove).toEqual([]);
  });
  it("still removes a container of a drained terminal run, and of an archived one whatever its drained flag", () => {
    expect(planFor(container({})).dockerRemove).toEqual(["c1"]);
    const p = planOf(only({ dockerArchived: [archived("s-old", at(40), { runId: "run-old" })] }, { docker: { up: true, containers: [container({ run: "run-old" })] } }), DEFAULT_PROFILE, (payloads) => {
      for (const payload of payloads) if (payload["operation"] === "run-inventory" && payload["scope"] === "archived") for (const e of payload["entries"] as Payload[]) e["drained"] = false;
    });
    expect(p.dockerRemove).toEqual(["c1"]);
  });
  it("skips a container whose creation time cannot be read, and counts it", () => {
    const p = planFor(container({ createdAt: "last week" }));
    expect(p.dockerRemove).toEqual([]);
    expect(p.notes).toContain("containers skipped: 1 with an unreadable creation time");
  });
  it("follows docker.minAgeHours", () => {
    const profile = parseProfile({ name: "x", docker: { minAgeHours: 1000 } });
    expect(planOf(only({ dockerLive: [run] }, { docker: { up: true, containers: [container({})] } }), profile).dockerRemove).toEqual([]);
  });
});
