// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { BASE_REFRESH_SCHEMA, topologyProblem, type EvidenceRecord, type Receipt, type ValidationResult } from "@graphloom/sdk";
import { describe, expect, it } from "vitest";
import { advancePullRequest, definitionFor } from "../src/graph.js";
import { guardCommand, GUARD_NO_HEAD } from "../src/kit/commands.js";
import { pullRef } from "../src/kit/loopfetch.js";
import { REHEARSAL_HEAD, REHEARSAL_PULL, REHEARSAL_REQUEST } from "../src/rehearsal.js";
import { validatorById } from "../src/validators.js";
import { BANYANDB, profileOf, viewOf, type Simulation } from "./support.js";

// A review pins the commit it started on (docs/design-pr-triage-loop.md §6.1): a head that merely moved on is reviewed as pinned.
// Only a pinned commit that cannot be fetched (the guard, run again after the pull ref was fetched, still finds it missing) ends the
// run as a successful no-op, not a blocked run: Fetch is a terminal node accepted on that evidence, and the graph stops `complete`
// with the outcome `superseded`.

const MOVED = "c".repeat(40);
const producer = { operationId: "op", stageId: "fetch", attempt: 1, purpose: "work", readOnly: false, kind: "command" };
const guard: EvidenceRecord = { ref: "g1", kind: "command", candidateDigest: "d0", payload: { producer, command: { id: "head-guard", argv: guardCommand(REHEARSAL_HEAD).argv, exitCode: GUARD_NO_HEAD, stdoutTail: "", stderrTail: "" } } };
const guardAgain: EvidenceRecord = { ...guard, ref: "g2" };
const refresh = (head: string): EvidenceRecord => ({ ref: "r1", kind: "other", candidateDigest: "d0", payload: { schema: BASE_REFRESH_SCHEMA, stageId: "fetch", source: "remote", ref: pullRef(REHEARSAL_PULL.number), head, previous: "a".repeat(40), base: "a".repeat(40), rebase: false, moved: false, behind: true, fastForward: true, incoming: [], incomingTotal: 0, conflicts: [], conflictTotal: 0 } });

const definition = definitionFor(profileOf());
const fetchReceipts = (): Receipt[] =>
  definition.stages.find((s) => s.id === "fetch")!.requirementIds.map((requirementId, i) => ({ id: `rc${i}`, stageId: "fetch", requirementId, validatorBinding: { requirementId, validatorId: "v", version: "1" }, candidateFingerprint: "f", evidenceRefs: ["g1", "r1", "g2"], valid: true, candidateDigest: "d0" }));
const at = (evidence: EvidenceRecord[], receipts: Receipt[] = []) => viewOf({ evidence, receipts } as unknown as Simulation, { task: { request: REHEARSAL_REQUEST } });

describe("a review whose pinned commit cannot be fetched", () => {
  it("declares Fetch terminal, with a valid topology", () => {
    expect(topologyProblem(definition)).toBeUndefined();
    expect(definition.terminal).toContain("fetch");
    // The implicit chain's back edges stay, so a supervisor's reentry of an earlier stage is still admitted.
    const edges = new Set(definition.edges!.map((e) => `${e.from}>${e.to}`));
    expect(edges.has("publish>fetch") && edges.has("fetch>report") && edges.has("report>fetch")).toBe(true);
    const n = definition.stages.length;
    expect(definition.edges).toHaveLength(n - 1 + (n * (n - 1)) / 2);
    expect(definition.stages.map((s) => s.id)).toEqual(["fetch", "report", "review", "draft", "publish"]);
  });

  it("is accepted by Fetch's validators on the evidence of a pinned commit the fetch did not bring", () => {
    const evidence = [guard, refresh(MOVED), guardAgain];
    for (const id of ["pr-snapshot", "head-tree", "review-scope"]) {
      const result = validatorById(id)!.evaluate({ requirementId: id, statement: "", evidence, config: BANYANDB, request: REHEARSAL_REQUEST }) as ValidationResult;
      expect(result.status, id).toBe("passed");
      expect(result.reason).toContain("superseded");
    }
  });

  it("does not pass Fetch's validators when the ref stands at the head the request names, or the head only moved on", () => {
    for (const evidence of [[guard, refresh(REHEARSAL_HEAD)], [guard, refresh(MOVED)]]) {
      const result = validatorById("pr-snapshot")!.evaluate({ requirementId: "pr-snapshot", statement: "", evidence, config: BANYANDB, request: REHEARSAL_REQUEST }) as ValidationResult;
      expect(result.status).not.toBe("passed");
    }
  });

  it("checks out the pinned commit when the fetch brought it, whatever the ref stands at now", () => {
    const decision = advancePullRequest(at([guard, refresh(MOVED)]));
    expect(decision.action).toMatchObject({ type: "dispatch", job: { stageId: "fetch", purpose: "work" } });
    expect(JSON.stringify(decision.action)).toContain("head-checkout");
  });

  it("validates Fetch, then ends succeeded with the outcome superseded, dispatching and writing nothing", () => {
    const evidence = [guard, refresh(MOVED), guardAgain];
    const first = advancePullRequest(at([guard]));
    expect(first.action.type).toBe("refresh_base");
    const decisions = [advancePullRequest(at(evidence)), advancePullRequest(at(evidence, fetchReceipts()))];
    expect(decisions[0]!.action).toMatchObject({ type: "validate", validate: { stageId: "fetch" } });
    expect(decisions[1]!.action).toMatchObject({ type: "stop", stop: { reason: "complete", outcome: "superseded", nothingToDeliver: true } });
    expect(JSON.stringify(decisions[1]!.action)).toContain("nothing was reviewed or posted");
    // No job at all (so no GitHub read or write, no agent) was planned after the refresh.
    expect(decisions.map((d) => d.action.type)).toEqual(["validate", "stop"]);
  });
});
