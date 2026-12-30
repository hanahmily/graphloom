// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * pr-maintain's contributor loop end to end: every shape of run holds to the graph's declared edges.
 */
import { describe, expect, it } from "vitest";
import { loadRunState } from "@graphloom/controller";
import type { FakeReview } from "@graphloom/executor-github/testing";
import { HEAD, CI_WORKFLOW, run, pr, forwardRefusalsOf } from "./pr-maintain-contributor.js";

/**
 * Every shape of contributor run through the real controller, which holds the graph to its declared edges with its own
 * traversal predicate (`forwardRefusal`, packages/controller/src/traversal.ts): a decision for a node the tail's edges do
 * not reach stops the run `undeclared edge`. So a run of every shape that ends `succeeded`, with its receipts on declared
 * edges, is the test and the runtime agreeing. Found live on apache/skywalking-banyandb #1564 (0.12.0): Route's second read of
 * the pull request, made once GitHub had computed `behind`, turned Describe's route to Update from a tail Route.
 */
describe("pr-maintain's contributor loop: every shape of run decides only nodes its edges reach", () => {
  const trusted = {
    ci: { autoApprove: true, trustedWorkflows: [CI_WORKFLOW] },
    baseFiles: [{ path: CI_WORKFLOW, ref: "main", content: "on: pull_request\njobs:\n  test:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: go test ./...\n" }],
  };
  const approvedBy: FakeReview[] = [{ id: 1, user: "maintainer", body: "", state: "APPROVED", commitId: "d".repeat(40), comments: [] }];
  const states = {
    blocked: { mergeState: "BLOCKED", mergeable: "MERGEABLE" as const },
    behind: { mergeState: "BEHIND", mergeable: "MERGEABLE" as const, updateDelayReads: 1 },
    conflicting: { mergeState: "DIRTY", mergeable: "CONFLICTING" as const },
    // The #1564 shape: Inspect reads `blocked`, a later read (Approve's, Route's, ...) says `behind`.
    "blocked, behind on a later read": { mergeState: "BLOCKED", mergeable: "MERGEABLE" as const, mergeStateLater: { afterReads: 1, state: "BEHIND" } },
  };
  // `pipeline` (docs/design-pr-maintain.md §17): the review pipeline's options all on (intakeFirst, advance, re-review, ci.approveBeforeReview); only with Route on, where they act.
  type Shape = [approved: boolean, state: keyof typeof states, scope: "default" | "all", route: boolean, kind: "code" | "docs", waiting: boolean, pipeline: boolean, ci: "green" | "red"];
  const shapes: Shape[] = [];
  const names = Object.keys(states) as Array<keyof typeof states>;
  for (const approved of [false, true]) for (const state of names) for (const scope of ["default", "all"] as const) for (const route of [false, true]) {
    // A code change with runs waiting for approval or none (the #1564 path ends in Route only when nothing waits); a documents-only one needs no runs.
    for (const pipeline of route ? [false, true] : [false]) {
      for (const waiting of [false, true]) shapes.push([approved, state, scope, route, "code", waiting, pipeline, "green"]);
      if (state !== "conflicting") shapes.push([approved, state, scope, route, "docs", false, pipeline, "green"]);
      // Red CI on a head with no branch work due, up to date or behind its base (#579).
      if (route && state !== "conflicting" && scope === "default") shapes.push([approved, state, scope, route, "code", false, pipeline, "red"]);
    }
  }

  it.each(shapes)("approved %s, %s, update.scope %s, route %s, %s change, runs waiting %s, pipeline %s, CI %s: succeeds on declared edges", async (approved, state, scope, route, kind, waiting, pipeline, ci) => {
    // A run id is at most 64 characters: the shape's index names the run.
    const id = `prc-sweep-${shapes.findIndex((x) => x[0] === approved && x[1] === state && x[2] === scope && x[3] === route && x[4] === kind && x[5] === waiting && x[6] === pipeline && x[7] === ci)}`;
    const { report, github } = await run(id, {
      ...trusted,
      ...(pipeline ? { ci: { ...trusted.ci, approveBeforeReview: true } } : {}),
      ...(approved ? { reviews: approvedBy } : {}),
      ...(route ? { route: pipeline ? { enabled: true, intakeFirst: true, advance: { enabled: true }, reReview: { enabled: true }, unknownKind: "lean" } : { enabled: true } } : {}),
      ...(scope === "all" ? { maintain: { update: { scope: "all" } } } : {}),
      files: kind === "docs" ? ["docs/design/x.md"] : ["server/widget.go"],
      workflowRuns: waiting ? [{ id: 501, name: "CI", path: CI_WORKFLOW, headSha: HEAD }] : [],
      pull: { labels: kind === "docs" ? ["documentation"] : ["bug"], milestone: 1, ...structuredClone(states[state]), updateRuns: [{ id: 601, name: "CI", path: CI_WORKFLOW }], checkSuites: [{ status: "completed", conclusion: ci === "green" ? "success" : "failure" }], commitStatuses: [{ context: "ci/legacy", state: "success" }] },
    });
    expect(`${report.stopReason ?? ""} ${report.blocker ?? ""}`).not.toMatch(/undeclared edge|no route of declared edges/);
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
    const st = await loadRunState(report.stateDir);
    expect(forwardRefusalsOf(st)).toEqual([]);
    // Where a code change ends in Route (no conflict, no update due, no run waiting), its label is its review's when CI is green, behind or
    // not (#579); red CI is the author's only on a head that is not behind.
    if (route && kind === "code" && !waiting && state !== "conflicting" && !(state === "behind" && scope === "all")) {
      const stage = (pr(github).labels ?? []).filter((l) => l.startsWith("gl:"));
      expect(stage).toEqual(ci === "green" ? [pipeline ? "gl:intake-review" : "gl:code-review"] : state === "blocked" ? ["gl:awaiting-author"] : []);
    }
  }, 180_000);
});
