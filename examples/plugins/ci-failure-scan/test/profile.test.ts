// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { ProfileError, createGraph, parseProfile } from "../src/index.js";
import { sampleConfig } from "../src/samples.js";

const section = (extra: Record<string, unknown>): unknown => ({ project: "acme/app", graphs: { "ci-failure-scan": { ci: { scan: { workflows: [{ path: ".github/workflows/ci.yml", kind: "base" }] } }, ...extra } } });
const refused = (config: unknown): string => {
  try {
    parseProfile(config);
  } catch (err) {
    if (err instanceof ProfileError) return err.message;
    throw err;
  }
  return "";
};

describe("the profile", () => {
  it("parses the sample with the documented defaults", () => {
    const p = parseProfile(sampleConfig());
    expect(p.project).toBe("acme/app");
    expect(p.scan.workflows.map((w) => w.kind)).toEqual(["pull_request", "base", "scheduled", "flaky"]);
    expect(p.scan.conclusions).toEqual(["failure", "timed_out", "startup_failure"]);
    expect(p.scan.window).toEqual({ maxWindows: 3, settleMinutes: 5 });
    expect(p.scan.maxRuns).toBe(300);
    expect(p.scan.maxJobs).toBe(60);
    expect(p.extract.maxBytesPerJob).toBe(6000);
    expect(p.cluster.crossPullThreshold).toBe(3);
    expect(p.ledger.retainDays).toBe(14);
  });

  it("refuses a profile without the project or the workflows", () => {
    expect(refused({ graphs: {} })).toMatch(/project/);
    expect(refused({ project: "acme/app", graphs: { "ci-failure-scan": {} } })).toMatch(/workflows/);
    expect(refused(undefined)).not.toBe("");
    expect(refused({ project: "not-a-repo", graphs: {} })).toMatch(/project/);
  });

  it("refuses unknown keys, kinds and bounds instead of ignoring them", () => {
    expect(refused(section({ colour: 1 }))).toMatch(/colour/);
    expect(refused({ project: "acme/app", graphs: { "ci-failure-scan": { ci: { scan: { workflows: [{ path: ".github/workflows/a.yml", kind: "nightly" }] } } } } })).toMatch(/kind/);
    expect(refused(section({ extract: { maxBytesPerJob: 10 } }))).toMatch(/maxBytesPerJob/);
    expect(refused(section({ ci: { scan: { workflows: [{ path: ".github/workflows/a.yml", kind: "base" }], window: { maxWindows: 99 } } } }))).toMatch(/maxWindows/);
  });

  it("takes branches on a base workflow and on a pull request workflow that also runs on push, and on no other", () => {
    const wf = (kind: string): unknown => ({ project: "acme/app", graphs: { "ci-failure-scan": { ci: { scan: { workflows: [{ path: ".github/workflows/ci.yml", kind, branches: ["main"] }] } } } } });
    expect(refused(wf("base"))).toBe("");
    expect(refused(wf("pull_request"))).toBe("");
    expect(refused(wf("scheduled"))).toMatch(/branches/);
  });

  it("holds the later phases off: a profile that turns one on is refused until it is built", () => {
    expect(refused(section({ fix: { enabled: true } }))).not.toBe("");
    expect(refused(section({ report: { publish: true } }))).not.toBe("");
    expect(refused(section({ fix: { enabled: false } }))).toBe("");
  });

  it("describes the graph: nine nodes, Scan, Summarize, Analyze, Already covered?, Fix and Deliver terminal, a jobs budget from the bounds", () => {
    const d = createGraph().describe(sampleConfig());
    expect(d.stages.map((s) => s.id)).toEqual(["scan", "extract", "cluster", "summarize", "analyze", "covered", "fix", "review", "deliver"]);
    expect(d.terminal).toEqual(["scan", "summarize", "analyze", "covered", "fix", "review", "deliver"]);
    expect(d.start).toBe("scan");
    expect(d.defaultBudgets?.jobs).toBeGreaterThan(300);
    expect(() => createGraph().describe({})).toThrow();
  });
});
