// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The GraphLoom Authors
import { describe, expect, it } from "vitest";
import { parseProfile } from "../src/kit/profile.js";
import { createGraph, agentRoles, definitionFor } from "../src/graph.js";
import { SHIPPED, BANYANDB, simulate, qaOf, jobsOf } from "./support.js";

// Design §10.1: a profile without the report-checker and answer-checker roles runs no checker job and says so.
describe("an intake review without the claim and answer checkers (the shipped profile)", () => {
  it("names neither checker role and drops the requirements only they earn", () => {
    const profile = parseProfile(SHIPPED, "pr-intake-review");
    expect(profile.checkers).toEqual({ report: false, answer: false });
    expect(agentRoles(profile).map((r) => r.role)).not.toContain("report-checker");
    expect(agentRoles(profile).map((r) => r.role)).not.toContain("answer-checker");
    const ids = definitionFor(profile).requirements.map((r) => r.id);
    expect(ids).not.toContain("claims-checked");
    const checked = definitionFor(parseProfile(BANYANDB, "pr-intake-review")).requirements.length;
    expect(definitionFor(profile).requirements.length).toBeLessThan(checked);
    expect(createGraph().describe(SHIPPED).stages).toHaveLength(4);
  });

  it("runs no claim or answer check job, and records that the answers were not checked", () => {
    const sim = simulate({ config: SHIPPED, scenarioName: "design-clean", maxSteps: 900, through: "end" });
    expect(jobsOf(sim, "Check the answers").filter((j) => j.kind === "agent")).toEqual([]);
    expect(jobsOf(sim, "Check the claims").filter((j) => j.kind === "agent")).toEqual([]);
    const qa = JSON.stringify(qaOf(sim));
    expect(qa).toContain("unchecked");
    expect(sim.final.action.type).toBe("stop");
  });

  it("keeps an unchecked `unnecessary` N1 questionable, so every question is asked", () => {
    const sim = simulate({ config: SHIPPED, scenarioName: "necessity-unnecessary", maxSteps: 900, through: "end" });
    const n = qaOf(sim).necessity as unknown as { conclusion: string; decision: { action: string }; skipped: boolean };
    expect(n).toMatchObject({ conclusion: "questionable", decision: { action: "ask-all" }, skipped: false });
    expect(qaOf(sim).questions.length).toBeGreaterThan(1);
  });

  it("a profile still naming the checkers keeps working: the checker jobs run", () => {
    const sim = simulate({ config: BANYANDB, scenarioName: "design-clean", maxSteps: 900, through: "end" });
    expect(jobsOf(sim, "Check the answers").filter((j) => j.kind === "agent").length).toBeGreaterThan(0);
  });
});
