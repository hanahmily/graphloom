// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createGraph, loopCandidates } from "../src/index.js";
import { sampleConfig } from "../src/samples.js";

const looped = sampleConfig();
const input = (now: string, profile: unknown = looped) => ({ profile, now, since: "2026-12-28T00:00:00.000Z" }) as never;

describe("loopCandidates", () => {
  it("offers the last three settled windows, oldest first, with their bounds as arguments", () => {
    const r = loopCandidates(input("2026-12-28T15:06:07.000Z")) as { candidates: Array<{ key: string; taskArgs: string[] }> };
    expect(r.candidates).toEqual([
      { key: "window:2026-12-28T12Z", taskArgs: ["2026-12-28T12:00:00Z", "2026-12-28T13:00:00Z"] },
      { key: "window:2026-12-28T13Z", taskArgs: ["2026-12-28T13:00:00Z", "2026-12-28T14:00:00Z"] },
      { key: "window:2026-12-28T14Z", taskArgs: ["2026-12-28T14:00:00Z", "2026-12-28T15:00:00Z"] },
    ]);
  });

  it("is the same answer for the same clock: pure, no cursor", () => {
    expect(loopCandidates(input("2026-12-28T15:06:07.000Z"))).toEqual(loopCandidates(input("2026-12-28T15:06:07.000Z")));
  });

  it("refuses a profile that is not marked loopable, a bad clock and a bad profile, with a reason", () => {
    const plain = sampleConfig();
    delete ((plain["graphs"] as Record<string, Record<string, unknown>>)["ci-failure-scan"] as Record<string, unknown>)["loop"];
    expect(loopCandidates(input("2026-12-28T15:06:07.000Z", plain))).toMatchObject({ refused: expect.stringMatching(/loop/) });
    expect(loopCandidates(input("yesterday"))).toMatchObject({ refused: expect.stringMatching(/ISO/) });
    expect(loopCandidates(input("2026-12-28T15:06:07.000Z", { project: "x" }))).toHaveProperty("refused");
  });

  it("is the graph's hook", () => {
    expect(createGraph().loopCandidates).toBe(loopCandidates);
  });

  it("ships a loop file that is hourly, holds by subject and caps nothing per day", () => {
    const loop = JSON.parse(readFileSync(new URL("../loops/banyandb-ci-scan.json", import.meta.url), "utf8")) as Record<string, unknown>;
    expect(loop).toMatchObject({ every: "1h", graph: "ci-failure-scan", sink: "hub", hold: "subject", limits: { maxStartsPerTick: 1, maxLiveRuns: 3 }, retick: { on: ["quiet", "scanned"], after: "1m" } });
    expect((loop["limits"] as Record<string, unknown>)["maxStartsPerDay"]).toBeUndefined();
    expect(loop["task"]).toEqual({ request: "Scan CI failures for {key}." });
    expect(loop["repo"]).toBeUndefined();
  });
});
