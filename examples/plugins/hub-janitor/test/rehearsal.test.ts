// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { parseProfile } from "../src/index.js";
import { rehearsal, rehearsalFor } from "../src/rehearsal.js";
import { drive, type Reads } from "./driver.js";

const REPORT_ONLY = { name: "hub-janitor", apply: false };
const APPLYING = { name: "hub-janitor", apply: true };

describe("rehearsal scenarios", () => {
  it("are happy, degraded, hub-down, blocked-backlog, archive-backlog and purge-backlog for a report-only profile, and gain apply for an applying one", () => {
    expect(Object.keys(rehearsal(REPORT_ONLY)!.scenarios)).toEqual(["happy", "degraded", "hub-down", "blocked-backlog", "archive-backlog", "purge-backlog"]);
    expect(Object.keys(rehearsal(APPLYING)!.scenarios)).toEqual(["happy", "degraded", "hub-down", "blocked-backlog", "archive-backlog", "purge-backlog", "apply"]);
  });

  it("have none for a profile the plugin refuses", () => {
    expect(rehearsal({ name: "x", apply: "maybe" })).toBeUndefined();
    expect(rehearsal(undefined)).toBeUndefined();
  });

  for (const [label, config] of [["report-only", REPORT_ONLY], ["applying", APPLYING]] as const) {
    for (const [name, scenario] of Object.entries(rehearsalFor(parseProfile(config)).scenarios)) {
      it(`${label} ${name}: drives the graph to its expected end, calling each executor as often as the scenario says`, () => {
        const driven = drive({ config, reads: scenario.reads as Reads });
        expect(driven.last.action).toMatchObject({ type: "stop", stop: { reason: "complete" } });
        expect([...new Set(driven.receipts.map((r) => r.stageId))]).toEqual(scenario.expect.receipts!.flatMap((s) => [s]));
        const calls: Record<string, number> = {};
        for (const job of driven.jobs) calls[job.executor!.id] = (calls[job.executor!.id] ?? 0) + 1;
        expect(calls).toEqual(scenario.expect.executorCalls);
        expect(scenario.expect.status).toBe("succeeded");
      });
    }
  }

  it("the apply scenario mixes outcomes, so the unknown and refused paths are rehearsed", () => {
    const scenario = rehearsalFor(parseProfile(APPLYING)).scenarios["apply"]!;
    const purge = scenario.reads!["graphloom.hub-maintenance/hub-purge"]![0] as { counts: Record<string, number> };
    expect(purge.counts["timedOut"]).toBe(1);
    const archive = scenario.reads!["graphloom.hub-maintenance/hub-archive"]![0] as { counts: Record<string, number> };
    expect(archive.counts["refused"]).toBe(1);
    expect(archive.counts["already"]).toBe(1);
  });

  it("calls no write executor in a report-only scenario", () => {
    for (const scenario of Object.values(rehearsalFor(parseProfile(REPORT_ONLY)).scenarios)) {
      expect(Object.keys(scenario.reads!).filter((id) => /\/(hub-archive|hub-purge|docker-remove)$/.test(id))).toEqual([]);
    }
  });
});
