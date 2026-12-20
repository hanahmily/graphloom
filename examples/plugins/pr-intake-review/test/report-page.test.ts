// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { htmlPagesFrom } from "../src/html.js";
import { recordedNecessityJson } from "../src/kit/parts.js";
import { BANYANDB, simulate } from "./support.js";

const pagesOf = (name: string) => {
  const sim = simulate({ config: BANYANDB, scenarioName: name, maxSteps: 900, through: "end" });
  const necessity = recordedNecessityJson(sim.evidence);
  const pages = htmlPagesFrom(sim.written!.json, sim.qa!.json, necessity.state === "read" ? necessity.value : undefined)!;
  return { sim, ...pages };
};

/** The order of the sections of review.html: what a maintainer reads first comes first. */
const order = (html: string, ids: string[]): number[] => ids.map((id) => html.indexOf(`id="${id}"`));

describe("review.html leads with what a maintainer needs (design §6.11)", () => {
  it("a clean fix: the summary names the kind and the verdicts, the bug check shows the reproduction on the base", () => {
    const { review, sim } = pagesOf("bug-fix-clean");
    expect(review).toContain("<small>Kind</small><strong>Bug fix</strong>");
    expect(review).toContain("<small>Is the bug real?</small><strong>reproduced</strong>");
    expect(review).toContain("<small>By design?</small><strong>no</strong>");
    expect(review).toContain("<small>Open items for the author</small><strong>0</strong>");
    expect(review).toContain("Nothing open");
    expect(review).toContain("fails on the base: the bug is real");
    // The case is folded, the command and its output are shown.
    expect(review).toContain("<summary>Reproducing test case</summary>");
    const o = order(review, ["summary", "open-items", "bug-check", "changes", "questions"]);
    expect(o.every((x) => x > 0)).toBe(true);
    expect(o).toEqual([...o].sort((a, b) => a - b));
    expect(sim.qa!.markdown).toContain("- Kind of change: bug fix");
    expect(sim.qa!.markdown).toContain("- Is the bug real: reproduced");
  });

  it("a case that passes on the base is an open item with its evidence; the plain-language names replace the ids", () => {
    const { review, appendix } = pagesOf("bug-fix-not-reproduced");
    expect(review).toContain("<small>Is the bug real?</small><strong>not reproduced</strong>");
    expect(review).toContain("The bug is not shown to fail on the base");
    expect(review).toContain("Show a failing test on the base");
    expect(review).toContain("passes on the base: the bug is not shown");
    expect(review).toContain("<td class=\"qn\">Is the bug real?</td>");
    expect(review).not.toContain("BUG-R");
    // The appendix shows the same evidence under the question.
    expect(appendix).toContain("passes on the base: the bug is not shown");
  });

  it("a documented design decision is an open item, with the statement quoted", () => {
    const { review } = pagesOf("bug-fix-by-design");
    expect(review).toContain("<small>By design?</small><strong>a design decision</strong>");
    expect(review).toContain("The behavior may be intended");
    expect(review).toContain('<div class="quote">');
  });

  it("a feature has no bug check and no bug verdicts; its questions are named by the change", () => {
    const { review } = pagesOf("design-clean");
    expect(review).not.toContain("Is the bug real?");
    expect(review).not.toContain('id="bug-check"');
    expect(review).toContain("Does the codebase already have:");
  });

  it("an unlabelled pull request is `Feature or fix` and shows both sets", () => {
    const { review } = pagesOf("unlabelled-both-sets");
    expect(review).toContain("<small>Kind</small><strong>Feature or fix</strong>");
    expect(review).toContain("Is the bug real?");
    expect(review).toContain("Does the codebase already have:");
  });
});
