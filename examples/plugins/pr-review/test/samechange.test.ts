// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { rehearsal, REHEARSAL_HEAD } from "../src/rehearsal.js";
import { evidencePull } from "../src/kit/analysis.js";
import { sameChange } from "../src/kit/samechange.js";
import { pullFile } from "../src/kit/snapshot.js";
import { BANYANDB, simulate, type Simulation } from "./support.js";

const file = (over: Record<string, unknown> = {}) =>
  pullFile({ path: "a.go", status: "modified", previousPath: null, additions: 2, deletions: 1, patch: "@@ -10,4 +10,5 @@ func f() {\n ctx1\n-old\n+new\n+more\n ctx2", patchOmitted: false, ...over })!;

describe("sameChange: the added and removed lines of the changed files, fail closed", () => {
  it("is the same when only the context and the line numbers moved (a merge of the base)", () => {
    const moved = file({ patch: "@@ -310,4 +320,5 @@ func other() {\n different\n-old\n+new\n+more\n context" });
    expect(sameChange([file()], [moved]).same).toBe(true);
  });
  it("is another change when a line differs, a file is added or removed, or a file is renamed", () => {
    expect(sameChange([file()], [file({ patch: "@@ -10,4 +10,5 @@\n ctx1\n-old\n+newer\n+more\n ctx2" })]).same).toBe(false);
    expect(sameChange([file()], [file(), file({ path: "b.go" })]).same).toBe(false);
    expect(sameChange([file()], [file({ path: "c.go" })]).same).toBe(false);
    expect(sameChange([file()], [file({ previousPath: "old.go", status: "renamed" })]).same).toBe(false);
  });
  it("is unknown, so changed, when a patch is missing, cut or the lists are empty", () => {
    expect(sameChange([file({ patch: null })], [file({ patch: null })]).same).toBe(false);
    expect(sameChange([file({ patchOmitted: true })], [file({ patchOmitted: true })]).same).toBe(false);
    expect(sameChange([], [])).toMatchObject({ same: false });
  });
  it("does not depend on the order of the files", () => {
    const b = { path: "b.go", patch: "@@ -1 +1 @@\n-x\n+y" };
    expect(sameChange([file(), file(b)], [file(b), file()]).same).toBe(true);
  });
});

const { stageLabels: _on, ...PLAIN } = BANYANDB;
const CONFIG = { ...PLAIN, stageLabels: { consume: true } };
const MERGED = "b".repeat(40);

function labelled(name: string) {
  const scenario = structuredClone(rehearsal(CONFIG).scenarios[name]!);
  for (const read of scenario.reads?.["graphloom.github/get-pull"] ?? []) (read as { item: { labels: string[] } }).item.labels = ["enhancement", "gl:code-review"];
  return scenario;
}
const run = (live?: NonNullable<Parameters<typeof simulate>[0]>["live"]): Simulation => simulate({ scenario: labelled("review-layer"), maxSteps: 700, through: "end", config: CONFIG, ...(live !== undefined ? { live } : {}) });
const bound = (s: Simulation) => s.github.transitions.map((t) => t.expectedHead);

describe("the trigger label is consumed when the head moved only by a merge of the base", () => {
  it("binds the write to the new head when the change is the reviewed one, with the same idempotency key", () => {
    const sim = run({ heads: [MERGED] });
    expect(sim.github.creates).toHaveLength(1);
    expect(sim.github.transitions).toEqual([{ owner: "apache", repo: "skywalking-banyandb", number: 7, from: "gl:code-review", to: "", expectedHead: MERGED, idempotencyKey: `review-${REHEARSAL_HEAD.slice(0, 12)}-consumed` }]);
  });
  it("binds the write to the head the catch-up reached when a line changed (the review covers it); a later push finds it stale", () => {
    const own = rehearsal(CONFIG).scenarios["review-layer"]!.reads!["graphloom.github/list-pull-files"]![0] as { items: Array<{ patch: string }> };
    const changed = structuredClone(own.items);
    changed[0]!.patch = changed[0]!.patch.replace("+\tif n > max && max > 0 {", "+\tif n >= max && max > 0 {");
    expect(bound(run({ heads: [MERGED], files: changed }))).toEqual([MERGED]);
    expect(bound(run({ heads: [MERGED, MERGED, "c".repeat(40)], files: changed }))).toEqual([REHEARSAL_HEAD]);
  });
  it("fails closed when a read fails, or the head moves again while its files are read", () => {
    expect(bound(run({ heads: [MERGED], fail: "files" }))).toEqual([REHEARSAL_HEAD]);
    expect(bound(run({ heads: [MERGED], fail: "pull" }))).toEqual([REHEARSAL_HEAD]);
    expect(bound(run({ heads: [MERGED, "c".repeat(40)] }))).toEqual([REHEARSAL_HEAD]);
  });
  it("the run still validates: the Publish stage's own read of the moved head is not the pull request the run reviewed (s-3100a03b: a posted review ended blocked)", () => {
    const sim = run({ heads: [MERGED] });
    expect(sim.final).toMatchObject({ action: { type: "stop", stop: { reason: "complete" } } });
    expect(sim.receipts.filter((r) => r.stageId === "publish").length).toBeGreaterThan(0);
    expect(sim.receipts.every((r) => r.valid)).toBe(true);
    // The validators' pull request is the pinned one, not the later head the Publish stage read.
    expect(evidencePull(sim.evidence, { owner: "apache", repo: "skywalking-banyandb", project: "apache/skywalking-banyandb" })?.head).toBe(REHEARSAL_HEAD);
  });
  it("reads no files when the head did not move", () => {
    const sim = run();
    expect(bound(sim)).toEqual([REHEARSAL_HEAD]);
    expect(sim.jobs.filter((j) => j.stageId === "publish" && j.executor?.id === "graphloom.github/list-pull-files")).toEqual([]);
  });
});
