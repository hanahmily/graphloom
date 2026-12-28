// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { parseProfile } from "../src/kit/profile.js";
import { rehearsal, REHEARSAL_HEAD } from "../src/rehearsal.js";
import { BANYANDB, simulate, type Simulation } from "./support.js";

const MERGED = "b".repeat(40);

const { stageLabels: _on, ...PLAIN } = BANYANDB;
const CONFIG = { ...PLAIN, stageLabels: { consume: true } };

/** The scenario with the pull request carrying `labels`, as the maintainer's label starts a loop's run. */
function labelled(name: string, labels: string[]) {
  const scenario = structuredClone(rehearsal(CONFIG).scenarios[name]!);
  for (const read of scenario.reads?.["graphloom.github/get-pull"] ?? []) (read as { item: { labels: string[] } }).item.labels = labels;
  return scenario;
}
const run = (name: string, labels: string[]): Simulation => simulate({ scenario: labelled(name, labels), maxSteps: 900, through: "end", config: CONFIG });
const stopOf = (s: Simulation) => (s.final.action.type === "stop" ? s.final.action.stop : undefined);

describe("stageLabels.consume: the run removes the label that triggered it", () => {
  it("after a clean review is posted, removes gl:intake-review bound to the head, and sets no next stage (nothing chains)", () => {
    const sim = run("design-clean", ["enhancement", "gl:intake-review"]);
    expect(sim.github.creates).toHaveLength(1);
    expect(sim.github.transitions).toEqual([{ owner: "apache", repo: "skywalking-banyandb", number: 7, from: "gl:intake-review", to: "", expectedHead: REHEARSAL_HEAD, idempotencyKey: `design-${REHEARSAL_HEAD.slice(0, 12)}-consumed` }]);
    expect(stopOf(sim)?.reason).toBe("complete");
  });

  it("does the same when open items were posted: the maintainer's next label starts the next review", () => {
    const sim = run("needs-author-purpose", ["enhancement", "gl:intake-review"]);
    expect(sim.github.creates).toHaveLength(1);
    expect(sim.github.transitions.map((t) => [t.from, t.to])).toEqual([["gl:intake-review", ""]]);
  });

  it("leaves a pull request that carries another stage label, or none, alone", () => {
    for (const labels of [["enhancement"], ["enhancement", "gl:needs-maintainer"]]) {
      expect(run("design-clean", labels).github.transitions).toEqual([]);
    }
  });

  it("is a different setting from transition, and the two are exclusive", () => {
    expect(parseProfile({ ...PLAIN, stageLabels: { consume: true } }, "pr-intake-review")).toMatchObject({ stageLabels: { consume: true, transition: false } });
    expect(() => parseProfile({ ...PLAIN, stageLabels: { consume: true, transition: true } }, "pr-intake-review")).toThrow(/exclusive/);
    expect(() => parseProfile({ ...PLAIN, stageLabels: { consume: "yes" } }, "pr-intake-review")).toThrow(/stageLabels.consume/);
  });
});

describe("the trigger label is consumed when the head moved only by a merge of the base (kit/samechange.ts)", () => {
  const runLive = (live: NonNullable<NonNullable<Parameters<typeof simulate>[0]>["live"]>): Simulation => simulate({ scenario: labelled("design-clean", ["enhancement", "gl:intake-review"]), maxSteps: 900, through: "end", config: CONFIG, live });
  const bound = (s: Simulation) => s.github.transitions.map((t) => t.expectedHead);

  it("binds the write to the new head when the change is the reviewed one, under the reviewed head's idempotency key", () => {
    const sim = runLive({ heads: [MERGED] });
    expect(sim.github.transitions).toMatchObject([{ from: "gl:intake-review", to: "", expectedHead: MERGED, idempotencyKey: `design-${REHEARSAL_HEAD.slice(0, 12)}-consumed` }]);
  });
  it("binds the write to the head the catch-up reached when a line changed (the review covers it)", () => {
    const own = rehearsal(CONFIG).scenarios["design-clean"]!.reads!["graphloom.github/list-pull-files"]![0] as { items: Array<{ patch: string }> };
    const changed = structuredClone(own.items);
    changed[0]!.patch = `${changed[0]!.patch}\n+// pushed`;
    expect(bound(runLive({ heads: [MERGED], files: changed }))).toEqual([MERGED]);
    // A second push during the catch-up is not followed: the write stays bound to the reviewed head and finds the pull request stale.
    expect(bound(runLive({ heads: [MERGED, MERGED, "c".repeat(40)], files: changed }))).toEqual([REHEARSAL_HEAD]);
  });
  it("keeps the reviewed head (the write finds the pull request stale) when a read failed, or the head moved while its files were read", () => {
    expect(bound(runLive({ heads: [MERGED], fail: "files" }))).toEqual([REHEARSAL_HEAD]);
    expect(bound(runLive({ heads: [MERGED], fail: "pull" }))).toEqual([REHEARSAL_HEAD]);
    expect(bound(runLive({ heads: [MERGED, "c".repeat(40)] }))).toEqual([REHEARSAL_HEAD]);
  });
});
