// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { MAX_DISPATCH_BATCH_JOBS, MAX_JOB_TAG_CHARS, assertGraphDecision, dispatchBatch, pinJobExecutor, type JobSpec } from "./index.js";

const probe = (i: number, extra: Partial<JobSpec> = {}): JobSpec => ({
  stageId: "review",
  kind: "agent",
  purpose: "diagnostic",
  readOnly: true,
  instruction: `probe-${i}`,
  ...extra,
});

describe("dispatch_batch", () => {
  it("is a decision of read-only diagnostic jobs of one stage, in the order given", () => {
    const decision = dispatchBatch([probe(0), probe(1)], "two", { limit: 2, privateState: "s" });
    expect(decision.action).toEqual({ type: "dispatch_batch", jobs: [probe(0), probe(1)], limit: 2 });
    expect(decision.privateState).toBe("s");
    expect(assertGraphDecision(decision)).toBe(decision);
  });

  it("refuses writers, other purposes, mixed stages, sessions, tools, and a size outside 1 to the cap", () => {
    const refused = (jobs: JobSpec[]) => () => dispatchBatch(jobs, "x");
    expect(refused([probe(0, { readOnly: false })])).toThrow(/read-only diagnostic/);
    expect(refused([probe(0, { readOnly: undefined as never })])).toThrow(/read-only diagnostic/);
    expect(refused([probe(0, { purpose: "review" })])).toThrow(/read-only diagnostic/);
    expect(refused([probe(0), probe(1, { stageId: "write" })])).toThrow(/share one stage/);
    expect(refused([probe(0, { continueFrom: "op-1" })])).toThrow(/no checkout, tools or continued session/);
    expect(refused([probe(0, { tools: [] })])).toThrow(/no checkout, tools or continued session/);
    expect(refused([])).toThrow(/1-8 jobs/);
    expect(refused(Array.from({ length: MAX_DISPATCH_BATCH_JOBS + 1 }, (_, i) => probe(i)))).toThrow(/1-8 jobs/);
    expect(() => dispatchBatch([probe(0)], "x", { limit: 0 })).toThrow(/limit/);
    expect(() => dispatchBatch([probe(0)], "x", { limit: 1.5 })).toThrow(/limit/);
  });

  it("is refused on the wire when a plugin builds it by hand", () => {
    const bad = { reason: "x", action: { type: "dispatch_batch", jobs: [probe(0, { purpose: "work" })] } };
    expect(() => assertGraphDecision(bad)).toThrow(/read-only diagnostic/);
    expect(() => assertGraphDecision({ reason: "x", action: { type: "dispatch_batch" } })).toThrow(/1-8 jobs/);
  });
});

describe("job tag", () => {
  it("is a bounded string", () => {
    expect(pinJobExecutor({ ...probe(0), tag: "F1,F2" }).tag).toBe("F1,F2");
    expect(() => pinJobExecutor({ ...probe(0), tag: "x".repeat(MAX_JOB_TAG_CHARS + 1) })).toThrow(/tag/);
    expect(() => pinJobExecutor({ ...probe(0), tag: 3 as never })).toThrow(/tag/);
  });
});
