// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { TRANSITION_STAGE_LABEL } from "../src/kit/stagelabels.js";
import { REHEARSAL_HEAD } from "../src/rehearsal.js";
import { BANYANDB, simulate, type Simulation } from "./support.js";

const { stageLabels: _on, ...PLAIN } = BANYANDB;
const CONFIG = { ...PLAIN, stageLabels: { transition: true } };
const end = (scenarioName: string, over: Parameters<typeof simulate>[0] = {}): Simulation => simulate({ scenarioName, maxSteps: 900, through: "end", config: CONFIG, ...over });
const stopOf = (s: Simulation) => (s.final.action.type === "stop" ? s.final.action.stop : undefined);
const TRANSITION_GRANTED = [{ id: TRANSITION_STAGE_LABEL.id, version: "1", effectGranted: true }];

describe("the stage-label transition at Publish (design-pr-triage-loop §6)", () => {
  it("a clean round 1 moves gl:code-review, bound to the head, after its clean review is posted", () => {
    const sim = end("design-clean");
    expect(sim.github.creates).toHaveLength(1);
    expect(sim.github.transitions).toEqual([{ owner: "apache", repo: "skywalking-banyandb", number: 7, from: "", to: "gl:code-review", expectedHead: REHEARSAL_HEAD, idempotencyKey: `design-${REHEARSAL_HEAD.slice(0, 12)}-code-review` }]);
    expect(stopOf(sim)?.reason).toBe("complete");
  });

  it("open items for the author move gl:awaiting-author after the review is posted and recorded", () => {
    const sim = end("needs-author-purpose");
    expect(sim.github.creates).toHaveLength(1);
    expect(sim.github.transitions.map((t) => t.to)).toEqual(["gl:awaiting-author"]);
    const order = sim.jobs.map((j) => j.executor?.id ?? j.instruction.slice(0, 30));
    expect(order.indexOf(TRANSITION_STAGE_LABEL.id)).toBeGreaterThan(order.findIndex((x) => x.startsWith("Record this head's outcome")));
  });

  it("an open N1 (the change is judged unnecessary) moves gl:needs-maintainer", () => {
    const sim = end("necessity-unnecessary");
    expect(sim.github.transitions.map((t) => t.to)).toEqual(["gl:needs-maintainer"]);
  });

  it("is off unless the profile enables it: no write, no label", () => {
    const sim = simulate({ scenarioName: "design-clean", maxSteps: 900, through: "end", config: { stageLabels: { transition: false } } });
    expect(sim.github.transitions).toEqual([]);
  });

  it("a head that moved on (stale) or a label someone else changed (moved) ends the run with the label untouched", () => {
    for (const transition of ["stale", "moved"] as const) {
      const sim = end("design-clean", { transition });
      expect(sim.github.transitions).toHaveLength(1);
      expect(stopOf(sim)?.reason).toBe("complete");
    }
  });

  it("a failed write is tried again, then goes to the supervisor", () => {
    const sim = end("design-clean", { transition: "lost" });
    expect(sim.github.transitions).toHaveLength(3);
    expect(sim.final.action.type).toBe("supervise");
  });

  it("stops without writing when the runner withholds the transition's write", () => {
    const sim = end("design-clean", { executors: [{ ...TRANSITION_GRANTED[0]!, effectGranted: false }] });
    expect(sim.github.transitions).toEqual([]);
    expect(stopOf(sim)?.reason).toBe("posting not enabled");
    expect(stopOf(sim)?.needs).toBe("authority");
  });
});

describe("the profile's loop and stageLabels", () => {
  it("refuses unknown keys and a missing author", async () => {
    const { parseProfile } = await import("../src/kit/profile.js");
    expect(() => parseProfile({ ...PLAIN, loop: {} }, "pr-intake-review")).toThrow(/loop.author is required/);
    expect(() => parseProfile({ ...PLAIN, loop: { author: "m", extra: 1 } }, "pr-intake-review")).toThrow(/loop.extra/);
    expect(() => parseProfile({ ...PLAIN, stageLabels: { transition: "yes" } }, "pr-intake-review")).toThrow(/stageLabels.transition/);
    expect(parseProfile({ ...PLAIN, loop: { author: "m", documents: ["docs/design/**"] }, stageLabels: { transition: true } }, "pr-intake-review")).toMatchObject({ loop: { author: "m", documents: ["docs/design/**"] }, stageLabels: { transition: true } });
  });
});
