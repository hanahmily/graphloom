// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { simulate } from "../src/index.js";
import { summaryBytes } from "../src/summary.js";
import { LOGS, WORKFLOWS, sampleConfig, type World } from "../src/samples.js";

const many = (n: number): World => ({
  runs: Array.from({ length: n }, (_, i) => ({ id: 1000 + i, workflow: WORKFLOWS.base, conclusion: "failure", event: "push", createdAt: "2026-12-28T13:40:00Z", updatedAt: "2026-12-28T14:20:00Z", actor: "a", headBranch: "main", headRepository: "acme/app" })),
  jobs: Array.from({ length: n }, (_, i) => ({ id: 5000 + i, runId: 1000 + i, name: "unit", conclusion: "failure", completedAt: "2026-12-28T14:20:00Z" })),
  logs: Object.fromEntries(Array.from({ length: n }, (_, i) => [5000 + i, LOGS.goTest(`TestCase${i}`, String(i))])),
});

describe("the summary", () => {
  it("stays within its byte bound however many clusters there are, and counts what it cut", () => {
    const r = simulate({ config: sampleConfig(), world: many(55) });
    const s = r.summary as { clusters: unknown[]; cut: { clusters: number; excerpts: number }; counts: { failedJobs: number; clusters: number }; notes: string[] };
    expect(summaryBytes(s)).toBeLessThanOrEqual(11_500);
    expect(s.counts).toMatchObject({ failedJobs: 55, clusters: 55 });
    expect(s.cut.clusters + s.clusters.length).toBe(55);
    expect(s.cut.clusters).toBeGreaterThan(0);
    expect(s.notes.join(" ")).toContain("not shown");
  });

  it("is the same for the same evidence: deterministic", () => {
    const a = simulate({ config: sampleConfig(), world: many(5) }).summary;
    const b = simulate({ config: sampleConfig(), world: many(5) }).summary;
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it("bounds the jobs it reads: maxJobs cuts the scan and says so, never silently", () => {
    const config = sampleConfig();
    (((config["graphs"] as Record<string, Record<string, unknown>>)["ci-failure-scan"]!["ci"] as Record<string, Record<string, unknown>>)["scan"]!)["maxJobs"] = 5;
    const r = simulate({ config, world: many(9) });
    const s = r.summary as { complete: boolean; counts: { failedJobs: number }; cut: { jobs: number } };
    expect(s.counts.failedJobs).toBe(5);
    expect(s.complete).toBe(false);
    expect(s.cut.jobs).toBe(4);
  });

  it("puts the result text within 1000 characters", () => {
    const r = simulate({ config: sampleConfig(), world: many(55) });
    expect(String((r.last.action as { stop: { blocker: string } }).stop.blocker).length).toBeLessThanOrEqual(1_000);
  });
});
