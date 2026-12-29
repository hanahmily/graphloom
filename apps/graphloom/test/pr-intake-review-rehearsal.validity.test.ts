// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

// The pr-intake-review rehearsal's pr-validity stop (design-pr-intake-review.md §5.6.2), through the real controller: a cited
// finding the checker supports (or, with no checker, any cited one) stops the run on the declared approval, and the maintainer's answers go on (valid) or to the review of an invalid
// pull request (full tier; test/tiers.ts). The offline stand-in never grants the post, so both ends stop at `posting not enabled`.

import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadRunState } from "@graphloom/controller";
import { rehearse, resumeRehearsal } from "../src/rehearsal.js";
import { bundle, GO, SUITE, useRehearsal } from "./pr-intake-review-rehearsal.js";

const rehearsal = useRehearsal();

/** The shipped profile with the answer checker named: a finding is stopped on only when a checker supports it (§5.6.2). */
async function checked(): Promise<Record<string, unknown>> {
  const shipped = JSON.parse(await readFile(path.join(bundle, "profiles", "banyandb.json"), "utf8")) as { harnesses: object };
  return { harnesses: { ...shipped.harnesses, "report-checker": { harness: "codex", effort: "medium" }, "answer-checker": { harness: "codex", effort: "medium" } } };
}

describe.skipIf(GO === undefined)(SUITE, () => {
  for (const scenario of ["finding-rare-edge-case", "finding-over-strict-scope"]) {
    for (const verdict of ["valid", "invalid"] as const) {
      it(`${scenario}: stops on pr-validity, then ${verdict} goes on to the post`, async () => {
        const env = await rehearsal.ready(await checked());
        let stateDir: string | undefined;
        const report = await rehearse(env.taskPath, { scenario, offline: true, commands: "stub", keep: true, onRunCreated: ({ stateDir: dir }: { stateDir: string }) => void (stateDir = dir) } as Parameters<typeof rehearse>[1]);
        expect(report.convergence.met, JSON.stringify(report.convergence)).toBe(true);
        expect(report.convergence.actual).toMatchObject({ status: "stopped", stopReason: "pr validity needs the maintainer" });
        expect(stateDir).toBeDefined();
        const before = await loadRunState(stateDir!);
        expect(before.receipts.filter((r) => r.valid).map((r) => r.stageId).includes("answers")).toBe(false);
        const resumed = await resumeRehearsal(stateDir!, { approval: { approvalId: "pr-validity", decision: "approve", inputs: { verdict, reason: "rehearsed" }, operator: "maintainer" } });
        expect(resumed.status, JSON.stringify(resumed)).toBe("stopped");
        const after = await loadRunState(stateDir!);
        expect(after.receipts.some((r) => r.stageId === "answers" && r.valid)).toBe(true);
        expect(rehearsal.github().requests).toEqual([]);
      }, 300_000);
    }
  }

  it("finding-rare-edge-case under the shipped profile (no answer checker) stops all the same, the finding said to be unchecked", async () => {
    const env = await rehearsal.ready();
    let stateDir: string | undefined;
    const report = await rehearse(env.taskPath, { scenario: "finding-rare-edge-case", offline: true, commands: "stub", keep: true, onRunCreated: ({ stateDir: dir }: { stateDir: string }) => void (stateDir = dir) } as Parameters<typeof rehearse>[1]);
    expect(report.convergence.met, JSON.stringify(report.convergence)).toBe(true);
    expect(report.convergence.actual).toMatchObject({ status: "stopped", stopReason: "pr validity needs the maintainer" });
    expect(stateDir).toBeDefined();
  }, 300_000);
});
