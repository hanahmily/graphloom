// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { EvidenceRecord } from "@graphloom/sdk";
import { describe, expect, it } from "vitest";
import { pullSnapshot } from "../src/evidence.js";

const HEAD = "a".repeat(40);

function read(stageId: string, seq: number, mergeableState: string): EvidenceRecord {
  const producer = { operationId: `op-${seq}`, stageId, purpose: "diagnostic", readOnly: true, kind: "command", executorId: "graphloom.github/get-pull" };
  const item = { number: 7, title: "fix: x", state: "open", head: { sha: HEAD, ref: "fix" }, base: { ref: "main" }, labels: ["bug"], mergeable: true, mergeableState };
  return { ref: `ev-${seq}`, kind: "other", payload: { github: { item }, producer } };
}

describe("the run's own pull request snapshot", () => {
  // Found live on apache/skywalking-banyandb #1564: Route read the pull request again, GitHub had meanwhile computed its merge
  // state as `behind`, and that read replaced Inspect's as the snapshot, so Describe's route turned from Approve to Update and
  // the graph asked for the Update node from a tail Route, an edge it does not declare.
  it.each(["route", "merge", "approve"])("is Inspect's read, never %s's read again", (stage) => {
    const evidence = [read("inspect", 1, "blocked"), read(stage, 2, "behind")];
    expect(pullSnapshot(evidence, 7)?.pull.mergeableState).toBe("blocked");
    expect(pullSnapshot(evidence, 7)?.record.ref).toBe("ev-1");
  });

  it("is the latest Inspect read when Inspect read it more than once", () => {
    expect(pullSnapshot([read("inspect", 1, "unknown"), read("inspect", 2, "behind")], 7)?.pull.mergeableState).toBe("behind");
  });
});
