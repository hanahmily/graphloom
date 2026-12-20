// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors
import { describe, expect, it } from "vitest";
import { createGraph, definitionFor } from "../src/graph.js";
import { parseProfile } from "../src/kit/profile.js";
import { recordedRound1 } from "../src/round1.js";
import { BANYANDB, SHIPPED, qaOf, simulate } from "./support.js";

// Design §2.1: four stages, no questioner, no `other` question, the open-item gate the last step of Answers.
describe("the merged Answers stage", () => {
  it("has four stages, and the gate's requirement belongs to Answers", () => {
    const d = definitionFor(parseProfile(SHIPPED, "pr-intake-review"));
    expect(d.stages.map((s) => s.id)).toEqual(["fetch", "report", "answers", "publish"]);
    expect(d.stages.find((s) => s.id === "answers")!.requirementIds).toEqual(["questions-complete", "answers-complete", "round1-gated"].filter((id) => d.requirements.some((r) => r.id === id)));
    expect(createGraph().describe(SHIPPED).stages.map((s) => s.name)).toEqual(["Fetch", "Report", "Answers", "Publish"]);
  });

  it("runs no questioner, asks only N1, purpose and existing-feature, and records round1.json inside Answers", () => {
    const sim = simulate({ config: BANYANDB, scenarioName: "design-clean", maxSteps: 900, through: "end" });
    expect(sim.jobs.filter((j) => j.instruction.startsWith("Ask the questions"))).toEqual([]);
    expect(sim.jobs.filter((j) => j.stageId === "questions" || j.stageId === "round1")).toEqual([]);
    expect([...new Set(qaOf(sim).questions.map((q) => q.type))].sort()).toEqual(["existing-feature", "necessity", "purpose"]);
    expect(recordedRound1(sim.evidence).state).toBe("read");
    expect(sim.receipts.filter((r) => r.valid && r.stageId === "answers").map((r) => r.requirementId).sort()).toContain("round1-gated");
  });

  it("a profile that still names a questioner keeps working", () => {
    const h = { ...(SHIPPED.harnesses as object), questioner: { harness: "claude-code" } };
    expect(() => parseProfile({ ...SHIPPED, harnesses: h }, "pr-intake-review")).not.toThrow();
  });
});
