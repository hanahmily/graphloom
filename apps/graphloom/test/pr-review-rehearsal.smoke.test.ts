// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

// The pr-review rehearsal's smoke set, run on every pull request: the check, the prelude scenario and a second review
// after a reply. The other
// scenarios are in pr-review-rehearsal.<group>.test.ts, the full tier (test/tiers.ts).

import { describe, expect, it } from "vitest";
import { loadRunState } from "@graphloom/controller";
import { check, rehearseStopAt } from "../src/rehearsal.js";
import { contextTest, GO, SUITE, useRehearsal } from "./pr-review-rehearsal.js";

const rehearsal = useRehearsal();

describe.skipIf(GO === undefined)(SUITE, () => {
  it("checks: the stage list, the recorded replies walked through the real validators, and the environment", async () => {
    const env = await rehearsal.ready();
    const report = await check(env.taskPath);
    expect(report.ok, JSON.stringify(report.problems)).toBe(true);
    expect(report.supervisor).toMatchObject({ status: "selected", harness: "pi", source: "plugin" });
  }, 60_000);

  contextTest(rehearsal, "prelude");

  it("a second review of a commit after the author's reply reaches Draft with the open finding's verifier as its one agent", async () => {
    const env = await rehearsal.ready();
    const stopped = await rehearseStopAt(env.taskPath, "draft", { scenario: "re-review-after-reply", offline: true, commands: "stub" });
    expect(stopped.ok, JSON.stringify(stopped)).toBe(true);
    const state = await loadRunState(stopped.stateDir);
    expect([...new Set(state.receipts.filter((r) => r.valid).map((r) => r.stageId))].sort()).toEqual(["draft", "fetch", "report", "review"]);
    const agents = ["change-report-v1", "pr-code-review-v2", "pr-finding-verification-v2"];
    expect(state.evidence.flatMap((e) => (agents.includes(e.resultSchema ?? "") ? [e.resultSchema] : []))).toEqual(["pr-finding-verification-v2"]);
  }, 180_000);
});
