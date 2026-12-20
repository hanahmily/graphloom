// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors
import { describe, expect, it } from "vitest";
import { QUESTION_BATCH_SIZE } from "../src/kit/constants.js";
import { answerBatches } from "../src/qaflow.js";
import { parseProfile } from "../src/kit/profile.js";
import { agentRoles } from "../src/graph.js";
import { BANYANDB, SHIPPED, simulate } from "./support.js";

describe("answers in batches (design §5.7)", () => {
  it("a standard run answers its questions in one batch on the answerer role, recorded as evidence", () => {
    const sim = simulate({ config: BANYANDB, scenarioName: "design-clean", maxSteps: 900, through: "end" });
    const answerers = sim.jobs.filter((j) => j.kind === "agent" && j.stageId === "answers" && j.instruction.startsWith("Answer the questions"));
    expect(answerers).toHaveLength(1);
    expect(answerers[0]!.instruction).toBe("Answer the questions from the whole codebase");
    expect(sim.jobs.some((j) => j.kind === "command" && JSON.stringify(j.input).includes("answers-record-1"))).toBe(true);
  });

  it("never holds more than the batch size, whatever the number of questions", () => {
    const qs = Array.from({ length: 40 }, (_, i) => ({ id: `Q${i}`, item: `C${Math.floor(i / 7)}` })) as never[];
    const batches = answerBatches(qs);
    expect(batches.length).toBeGreaterThan(1);
    for (const b of batches) expect(b.length).toBeLessThanOrEqual(QUESTION_BATCH_SIZE);
    expect(batches.flat()).toHaveLength(40);
  });

  it("a profile that still names a batch-answerer parses, and the graph declares no such role", () => {
    const h = { ...(SHIPPED.harnesses as object), "batch-answerer": { harness: "claude-code", model: "sonnet" } };
    const profile = parseProfile({ ...SHIPPED, harnesses: h }, "pr-intake-review");
    expect(agentRoles(profile).map((r) => r.role)).not.toContain("batch-answerer");
  });
});
