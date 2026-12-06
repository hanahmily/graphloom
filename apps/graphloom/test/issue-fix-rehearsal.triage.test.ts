// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

// The issue-fix rehearsal's Triage scenario (full tier; test/tiers.ts), replayed offline from its recorded reads. The
// skips have no scenario (src/rehearsal.ts, triageScenarios).

import { describe, expect, it } from "vitest";
import { rehearse } from "../src/rehearsal.js";
import { GO, useRehearsal } from "./issue-fix-rehearsal.js";

const rehearsal = useRehearsal();

describe.skipIf(GO === undefined)("graphloom rehearse (L1) of issue-fix's Triage scenario", () => {
  it("goes on to Fix and Review when no pull request references the issue", async () => {
    const env = await rehearsal.ready();
    const report = await rehearse(env.taskPath, { offline: true, commands: "run", scenario: "triage-no-pull-request-proceeds" });
    expect(report.verdict, JSON.stringify({ blocker: report.blocker, convergence: report.convergence })).toBe("ready");
    expect(report.convergence.actual).toMatchObject({ status: "succeeded", path: ["triage", "fix", "review", "integrate"] });
    expect(report.convergence.actual.receipts.sort()).toEqual(["fix", "integrate", "review", "triage"]);
  }, 180_000);
});
