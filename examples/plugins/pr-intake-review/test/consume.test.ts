// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { parseProfile } from "../src/kit/profile.js";
import { rehearsal, REHEARSAL_HEAD } from "../src/rehearsal.js";
import { BANYANDB, simulate, type Simulation } from "./support.js";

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
