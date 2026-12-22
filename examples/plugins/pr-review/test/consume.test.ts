// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { rehearsal, REHEARSAL_HEAD } from "../src/rehearsal.js";
import { BANYANDB, simulate, type Simulation } from "./support.js";

const { stageLabels: _on, ...PLAIN } = BANYANDB;
const CONFIG = { ...PLAIN, stageLabels: { consume: true } };

function labelled(name: string, labels: string[]) {
  const scenario = structuredClone(rehearsal(CONFIG).scenarios[name]!);
  for (const read of scenario.reads?.["graphloom.github/get-pull"] ?? []) (read as { item: { labels: string[] } }).item.labels = labels;
  return scenario;
}
const run = (labels: string[], config: Record<string, unknown> = CONFIG): Simulation => simulate({ scenario: labelled("review-layer", labels), maxSteps: 700, through: "end", config });
const stopOf = (s: Simulation) => (s.final.action.type === "stop" ? s.final.action.stop : undefined);

describe("stageLabels.consume: the review removes gl:code-review once it is posted", () => {
  it("posts one review, then removes the trigger label bound to the head, and moves nothing on", () => {
    const sim = run(["enhancement", "gl:code-review"]);
    expect(sim.github.creates).toHaveLength(1);
    expect(sim.github.transitions).toEqual([{ owner: "apache", repo: "skywalking-banyandb", number: 7, from: "gl:code-review", to: "", expectedHead: REHEARSAL_HEAD, idempotencyKey: `review-${REHEARSAL_HEAD.slice(0, 12)}-consumed` }]);
    expect(stopOf(sim)?.reason).toBe("complete");
  });

  it("does nothing to a pull request that carries no trigger (a run by hand), or another stage label", () => {
    expect(run([]).github.transitions).toEqual([]);
    expect(run(["gl:needs-maintainer"]).github.transitions).toEqual([]);
  });

  it("is off unless the profile enables it", () => {
    const sim = run(["gl:code-review"], { stageLabels: { consume: false } });
    expect(sim.github.creates).toHaveLength(1);
    expect(sim.github.transitions).toEqual([]);
  });
});
