// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { RehearsalScenario } from "@graphloom/sdk";
import { describe, expect, it } from "vitest";
import { rehearsal, REHEARSAL_HEAD } from "../src/rehearsal.js";
import { CATCHUP_SCHEMA_NAME } from "../src/kit/catchup.js";
import { parsePatch } from "../src/kit/patch.js";
import { BANYANDB, simulate, type Simulation } from "./support.js";

// A review pins the commit it started on and finishes it (docs/design-pr-triage-loop.md §6.2); see pr-review's pin.test.ts for the
// kit's own cases. Here: the intake review's Publish, clean and with open items.

const { stageLabels: _on, ...PLAIN } = BANYANDB;
const CONFIG = { ...PLAIN, stageLabels: { consume: true } };
const PINNED = REHEARSAL_HEAD;
const MERGED = "b".repeat(40);
const LATER = "c".repeat(40);
const short = (s: string): string => s.slice(0, 12);

const scenario = (name: string): RehearsalScenario => {
  const s = structuredClone(rehearsal(CONFIG).scenarios[name]!);
  for (const read of s.reads?.["graphloom.github/get-pull"] ?? []) (read as { item: { labels: string[] } }).item.labels = ["enhancement", "gl:intake-review"];
  return s;
};
const pushed = (s: RehearsalScenario) => {
  const files = structuredClone((s.reads!["graphloom.github/list-pull-files"]![0] as { items: Array<{ path: string; patch: string }> }).items);
  files[0]!.patch = `${files[0]!.patch}\n+// pushed`;
  return files;
};
const run = (name: string, live?: NonNullable<Parameters<typeof simulate>[0]>["live"], items?: unknown[]): Simulation => {
  const s = scenario(name);
  const live2 = live;
  if (items !== undefined) s.results[CATCHUP_SCHEMA_NAME] = [{ output: { items } } as never];
  return simulate({ scenario: s, maxSteps: 900, through: "end", config: CONFIG, ...(live2 !== undefined ? { live: live2 } : {}) });
};
const catchups = (sim: Simulation) => sim.jobs.filter((j) => j.resultSchema === CATCHUP_SCHEMA_NAME);

describe("the intake review pins its commit", () => {
  it("a base merge: a clean review is posted on the pinned commit with the line that the pull request's own diff did not change", () => {
    const sim = run("design-clean", { heads: [MERGED] });
    expect(sim.final).toMatchObject({ action: { type: "stop", stop: { reason: "complete" } } });
    expect(sim.github.creates).toHaveLength(1);
    const post = sim.github.creates[0]!;
    expect(post.commitId).toBe(PINNED);
    const body = String(post.body);
    expect(body.split("\n")[0]).toBe("Intake review: no open items");
    expect(body).toContain(`Reviewed at \`${short(PINNED)}\`; the head has since moved to \`${short(MERGED)}\` (no change to the pull request's own diff).`);
    expect(body).toContain(`<!-- graphloom-intake-review: ${PINNED} `);
    expect(catchups(sim)).toEqual([]);
    expect(sim.receipts.every((r) => r.valid)).toBe(true);
  });

  it("an author's push: one catch-up over the delta; its item makes the clean review open, and the review is on the new head", () => {
    const s = scenario("design-clean");
    const path = (s.reads!["graphloom.github/list-pull-files"]![0] as { items: Array<{ path: string; patch: string }> }).items[0]!.path;
    const line = parsePatch(pushed(s)[0]!.patch).lines.filter((l) => l.kind === "add").at(-1)!.line;
    const sim = run("design-clean", { heads: [MERGED], files: pushed(s) }, [{ path, line, text: "The pushed line is not what the description says." }, { path, line: 100000, text: "not in the delta" }]);
    expect(catchups(sim)).toHaveLength(1);
    expect(sim.github.creates).toHaveLength(1);
    expect(sim.github.creates[0]!.commitId).toBe(MERGED);
    const body = String(sim.github.creates[0]!.body);
    expect(body).toContain(`Reviewed at \`${short(PINNED)}\`, caught up to \`${short(MERGED)}\`.`);
    expect(body).toContain(`<!-- graphloom-intake-review: ${MERGED} `);
    // The new item is open: the clean review's first line and its "no open item" note no longer hold.
    expect(body.split("\n")[0]).toBe("Changes requested: 1 open");
    expect(body).toContain("The pushed line is not what the description says.");
    expect(body).not.toContain("not in the delta");
    expect(body).not.toContain("found no open item on this head");
    expect(sim.final).toMatchObject({ action: { type: "stop", stop: { reason: "complete" } } });
    expect(sim.receipts.every((r) => r.valid)).toBe(true);
    expect(sim.github.transitions.map((t) => t.expectedHead)).toEqual([MERGED]);
  });

  it("a second push during the catch-up: one catch-up, the head said, the label write stale", () => {
    const s = scenario("design-clean");
    const sim = run("design-clean", { heads: [MERGED, MERGED, LATER], files: pushed(s) }, []);
    expect(catchups(sim)).toHaveLength(1);
    expect(sim.github.creates[0]!.commitId).toBe(MERGED);
    expect(String(sim.github.creates[0]!.body)).toContain(`the head has since moved again to \`${short(LATER)}\``);
    expect(sim.github.transitions.map((t) => t.expectedHead)).toEqual([PINNED]);
  });

  it("open items stay on the pinned commit's lines when only the base merged", () => {
    const sim = run("needs-author-purpose", { heads: [MERGED] });
    const post = sim.github.creates[0]!;
    expect(post.commitId).toBe(PINNED);
    expect(String(post.body)).toContain("(no change to the pull request's own diff)");
    expect(String(post.body).split("\n")[0]).toMatch(/^Changes requested: \d+ open$/);
  });
});
