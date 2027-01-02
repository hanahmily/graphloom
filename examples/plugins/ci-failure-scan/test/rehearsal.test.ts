// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseProfile } from "../src/profile.js";
import { anyRehearsalConfig, fixRehearsalConfig, flakyRehearsalConfig, rehearsal, rehearsalFor } from "../src/rehearsal.js";
import { sampleConfig } from "../src/samples.js";

describe("the rehearsal scenarios", () => {
  const scenarios = rehearsalFor(sampleConfig()).scenarios;

  it("cover a quiet window, each owner and class, the mixed failures and a window already scanned", () => {
    expect(Object.keys(scenarios).sort()).toEqual(["flaky", "happy", "mixed", "no-run-twice", "pr-caused", "quiet", "repo-wide"]);
  });

  it("replay reads in the order the graph asks, with the call counts they expect", () => {
    for (const [name, s] of Object.entries(scenarios)) {
      const counts = Object.fromEntries(Object.entries(s.reads ?? {}).map(([id, list]) => [id, list.length]));
      expect(s.expect.executorCalls, name).toEqual(counts);
      expect(s.expect.status).toBe("succeeded");
    }
  });

  it("a quiet scenario stubs the two ledger commands and no summary; a scanned one also the summary", () => {
    expect(Object.keys(scenarios["quiet"]!.commands!).sort()).toEqual(["ledger-read", "ledger-write"]);
    expect(Object.keys(scenarios["happy"]!.commands!).sort()).toEqual(["ledger-read", "ledger-write", "summary-record"]);
    expect(scenarios["quiet"]!.expect.receipts).toEqual(["scan"]);
    expect(scenarios["no-run-twice"]!.reads!["graphloom.github/get-job-log"]).toBeUndefined();
  });

  it("has no agent reply: the graph has no model", () => {
    for (const s of Object.values(scenarios)) expect(s.results).toEqual({});
  });

  it("is offered for the shipped example profile only: a profile the plugin refuses or whose workflows differ has none", () => {
    expect(rehearsal({ project: "x" })).toBeUndefined();
    expect(rehearsal(sampleConfig())).toBeDefined();
    expect(rehearsal(JSON.parse(readFileSync(new URL("../profiles/example.json", import.meta.url), "utf8")))).toBeDefined();
    const other = sampleConfig();
    (((other["graphs"] as Record<string, Record<string, unknown>>)["ci-failure-scan"]!["ci"] as Record<string, Record<string, unknown>>)["scan"]!)["maxJobs"] = 7;
    expect(rehearsal(other)).toBeUndefined();
  });

  it("offers the fix-branch scenario for the fix sample profile only: every agent reply is recorded and the reads are counted", () => {
    const fix = rehearsal(fixRehearsalConfig())!.scenarios;
    expect(Object.keys(fix)).toEqual(["fix-branch"]);
    const s = fix["fix-branch"]!;
    expect(Object.keys(s.results).sort()).toEqual(["ci-fix-review-v1", "ci-fix-v1", "ci-root-cause-v1"]);
    expect(s.results["ci-fix-v1"]![0]!.effects!.map((e) => e.path)).toEqual(["series/merge_test.go", "series/merge.go"]);
    expect(s.expect.receipts).toEqual(["scan", "extract", "cluster", "summarize", "analyze", "covered", "fix", "review", "deliver"]);
    expect(s.commands).toEqual({});
    expect(rehearsal(sampleConfig())!.scenarios["fix-branch"]).toBeUndefined();
  });

  it("offers the fix-flaky scenario for its sample profile only: the reproduction and the proof runs are the graph's commands, the agents' replies are recorded", () => {
    const flaky = rehearsal(flakyRehearsalConfig())!.scenarios;
    expect(Object.keys(flaky)).toEqual(["fix-flaky"]);
    const s = flaky["fix-flaky"]!;
    expect(Object.keys(s.results).sort()).toEqual(["ci-fix-review-v1", "ci-fix-v1", "ci-root-cause-v1"]);
    expect(s.results["ci-fix-v1"]![0]!.effects!.map((e) => e.path)).toEqual(["series/merge.go"]);
    expect(s.expect.receipts).toEqual(["scan", "extract", "cluster", "summarize", "analyze", "covered", "fix", "review", "deliver"]);
    expect(rehearsal(fixRehearsalConfig())!.scenarios["fix-flaky"]).toBeUndefined();
    expect(rehearsal(sampleConfig())!.scenarios["fix-flaky"]).toBeUndefined();
    // The shipped example profile for the flaky scope parses and has no rehearsal of its own (its commands are Go's).
    const example = JSON.parse(readFileSync(new URL("../profiles/fix-flaky.json", import.meta.url), "utf8"));
    expect(parseProfile(example).fix).toMatchObject({ scope: "reproduced", repro: { commands: { test: expect.any(Array) } } });
    expect(rehearsal(example)).toBeUndefined();
  });

  it("offers the pr-introduced scenario for the analyze.scope any profile only: the changed files are read once and one agent reply is recorded", () => {
    const pr = rehearsal(anyRehearsalConfig())!.scenarios;
    expect(Object.keys(pr)).toEqual(["pr-introduced"]);
    const s = pr["pr-introduced"]!;
    expect(Object.keys(s.results)).toEqual(["ci-root-cause-v1"]);
    expect(s.expect.receipts).toEqual(["scan", "extract", "cluster", "summarize", "analyze"]);
    expect(s.expect.executorCalls!["graphloom.github/list-pull-files"]).toBe(1);
    expect(s.expect.executorCalls!["graphloom.github/list-pulls"]).toBeUndefined();
    expect(Object.keys(rehearsal(JSON.parse(readFileSync(new URL("../profiles/analyze-any.json", import.meta.url), "utf8")))!.scenarios)).toEqual(["pr-introduced"]);
    expect(rehearsal(sampleConfig())!.scenarios["pr-introduced"]).toBeUndefined();
    expect(rehearsal(fixRehearsalConfig())!.scenarios["pr-introduced"]).toBeUndefined();
  });
});
