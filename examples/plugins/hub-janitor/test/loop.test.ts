// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { validateLoopReply } from "@graphloom/sdk";
import { describe, expect, it } from "vitest";
import { createGraph, loopCandidates } from "../src/index.js";

const input = (over: Record<string, unknown> = {}) => ({ protocol: 1 as const, profile: { name: "hub-janitor", loop: {} }, now: "2026-03-04T05:06:07.000Z", round: 0, results: [], ...over });

describe("loopCandidates", () => {
  it("returns one candidate keyed by the UTC day of now, with no task arguments", () => {
    expect(loopCandidates(input())).toEqual({ candidates: [{ key: "day:2026-03-04", taskArgs: [] }] });
  });

  it("gives the same key all day and a new one at midnight UTC", () => {
    const key = (now: string) => (loopCandidates(input({ now })) as { candidates: { key: string }[] }).candidates[0]!.key;
    expect(key("2026-03-04T00:00:00.000Z")).toBe(key("2026-03-04T23:59:59.999Z"));
    expect(key("2026-03-05T00:00:00.000Z")).toBe("day:2026-03-05");
  });

  it("produces a reply the loop engine accepts", () => {
    expect(() => validateLoopReply(loopCandidates(input()), { maxReadsPerRound: 8, maxCandidates: 100 })).not.toThrow();
  });

  it("asks for no reads", () => {
    expect(loopCandidates(input())).not.toHaveProperty("reads");
  });

  for (const now of ["", "yesterday", "2026-03-04", "2026-02-30T00:00:00.000Z", "2026-03-04T05:06:07+01:00"]) {
    it(`refuses an invalid now (${JSON.stringify(now)})`, () => {
      const reply = loopCandidates(input({ now })) as { refused: string };
      expect(reply.refused).toMatch(/now is not an ISO UTC instant/);
    });
  }

  it("refuses a profile with no loop section", () => {
    expect((loopCandidates(input({ profile: { name: "hub-janitor" } })) as { refused: string }).refused).toMatch(/no loop section/);
  });

  it("refuses a profile the plugin refuses, on one line", () => {
    const reply = loopCandidates(input({ profile: { name: "x", loop: {}, docker: { minAgeHours: 0 } } })) as { refused: string };
    expect(reply.refused).toMatch(/docker\.minAgeHours/);
    expect(reply.refused).not.toMatch(/[\r\n]/);
    for (const profile of [null, [], "x", 5]) expect(loopCandidates(input({ profile }))).toHaveProperty("refused");
  });

  it("is on the graph the plugin host loads", () => {
    expect(typeof createGraph().loopCandidates).toBe("function");
  });
});
