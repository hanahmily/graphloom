// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

// Replay tests from real run states (docs/design-typescript-core.md §11.2). Each fixture is a stopped live run's state, cut at the
// moment of a decision and neutralized (packages/testkit/fixtures/replay); the test gives the current plugin the view the
// controller builds from it and asserts the decision. Reads the plugin built under examples/plugins (`npm run build`).

import path from "node:path";
import { describe, expect, it } from "vitest";
import { checkSupervisorEvidence, decisionOutcome, exampleBundle, fixtureOfView, loadBundlePlugin, loadReplayFixture, replayDecision, replayView, viewWith } from "@graphloom/testkit";
import { repoRoot } from "./cli-env.js";

const FIXTURES = path.join(repoRoot, "packages/testkit/fixtures/replay");

describe("replay: issue-fix, the acceptance-coverage check reads a supervisor's record (live run hub-a48bc99c, cut at ev-g2-144-205261b6)", () => {
  const fixture = path.join(FIXTURES, "issue-fix-coverage-restate");

  it("starts from the state the run was in: corrections spent, the newest record a supervisor work job's", () => {
    const loaded = loadReplayFixture(fixture);
    expect(loaded.source).toMatchObject({ graphId: "issue-fix", activeVersion: "issue-fix@0.40.0", cutRef: "ev-g2-144-205261b6" });
    const view = replayView(loaded);
    expect(JSON.parse(view.privateState ?? "{}")).toMatchObject({ corrections: 2 });
    expect(view.current).toEqual({ stageId: "fix", attempt: 1 });
    const keys = new Set(view.agentSessions?.map((s) => s.dispatchKey));
    expect(keys).toEqual(new Set(["implementer", "work:graphloom.coding-agent/run"]));
    expect(view.agentSessions?.filter((s) => s.dispatchKey.startsWith("work:")).map((s) => s.operationId.split("-").slice(0, 2).join("-"))).toEqual(["op-111", "op-137", "op-150"]);
  });

  it("decides the implementer's restatement of its record, not supervise", async () => {
    const { decision } = await replayDecision(fixture, { bundlePath: exampleBundle("issue-fix") });
    expect(decision.action.type).toBe("dispatch");
    if (decision.action.type !== "dispatch") return;
    const job = decision.action.job;
    expect(job).toMatchObject({ kind: "agent", jobId: "implementer", stageId: "fix", purpose: "work" });
    const assignment = String((job.input as { assignment?: unknown } | undefined)?.assignment);
    expect(assignment).toContain("Recovery work (a supervisor's job, not yours) gave the latest decision record");
    expect(assignment).toContain("A1 ");
    // It spends no correction, and marks the candidate so the restatement is asked once.
    expect(JSON.parse(decision.privateState ?? "{}")).toMatchObject({ corrections: 2, coverageRestated: expect.any(String) });
  });

  it("is not moved by what recovery produces on top of it (#539): the real state read again with supervisor evidence added and substituted", async () => {
    const plugin = await loadBundlePlugin(exampleBundle("issue-fix"));
    const view = replayView(loadReplayFixture(fixture));
    // The run is from before evidence origins: the controller's session list tells the supervisor's jobs (`work:<executor>`) from the graph's.
    const sessions = view.agentSessions ?? [];
    const own = (r: { payload?: unknown }) => {
      const producer = (r.payload as { producer?: { operationId?: string; kind?: string } } | undefined)?.producer;
      const session = sessions.find((s) => s.operationId === producer?.operationId);
      return producer !== undefined && !(session?.dispatchKey ?? "").startsWith("work:");
    };
    const report = checkSupervisorEvidence(fixtureOfView(view), {
      read: (f) => decisionOutcome(plugin.advance(viewWith(view, f)) as never),
      options: { isGraphJob: own },
      // A supervisor's recheck of a graph check is the controller's own rerun of it: its output stands in the graph's.
      exempt: (v) => (v.kind === "recheck" && v.mode === "replaced" ? "a supervisor's recheck of a graph check is the controller's own rerun of it" : undefined),
    });
    expect(report.checked).toBeGreaterThan(5);
    expect(report.violations).toEqual([]);
  });
});
