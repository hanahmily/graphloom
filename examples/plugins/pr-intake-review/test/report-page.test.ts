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
    const { review, appendix, sim } = pagesOf("bug-fix-clean");
    expect(review).toContain("<small>Kind</small><strong>Bug fix</strong>");
    expect(review).toContain("<small>Is the bug real?</small><strong>reproduced</strong>");
    expect(review).toContain("<small>By design?</small><strong>no</strong>");
    expect(review).toContain("<small>Open items for the author</small><strong>0</strong>");
    expect(review).toContain("Nothing open");
    expect(review).toContain("A small test shows the fault before the change.");
    // The command, its output and the case are evidence: the appendix has them, the first page links them.
    expect(review).not.toContain("go test");
    expect(review).toContain('href="review-appendix.html#q-');
    expect(appendix).toContain("fails on the base: the bug is real");
    expect(appendix).toContain('<pre class="cmd">go test ./pkg/... -run TestReproducesTheBug</pre>');
    expect(appendix).toContain("--- FAIL: TestReproducesTheBug");
    expect(appendix).toContain("<summary>Reproducing test case</summary>");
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
    expect(review).toContain("It could not be shown.");
    expect(review).toContain("<td class=\"qn\">Is the reported bug real?</td>");
    expect(review).not.toContain("BUG-R");
    // The appendix shows the same evidence under the question.
    expect(appendix).toContain("passes on the base: the bug is not shown");
  });

  it("a documented design decision is an open item; the appendix quotes the statement", () => {
    const { review, appendix } = pagesOf("bug-fix-by-design");
    expect(review).toContain("<small>By design?</small><strong>a design decision</strong>");
    expect(review).toContain("The behavior may be intended");
    expect(review).toContain("The design says a write is confirmed as soon as it is in memory.");
    expect(appendix).toContain('<div class="quote">A write is acknowledged once it is buffered.</div>');
  });

  it("a feature has no bug check and no bug verdicts; its questions are named by the change", () => {
    const { review } = pagesOf("design-clean");
    expect(review).not.toContain("Is the bug real?");
    expect(review).not.toContain('id="bug-check"');
    expect(review).toContain("Does the project already have this");
  });

  it("an unlabelled pull request is `Feature or fix` and shows both sets", () => {
    const { review } = pagesOf("unlabelled-both-sets");
    expect(review).toContain("<small>Kind</small><strong>Feature or fix</strong>");
    expect(review).toContain("Is the bug real?");
    expect(review).toContain("Does the project already have this");
  });
});

describe("the concise first page (design-pr-review-graph §6.12)", () => {
  const render = (edit: (doc: Record<string, any>) => void) => {
    const { sim } = pagesOf("design-clean");
    const doc = JSON.parse(sim.written!.json) as Record<string, any>;
    edit(doc);
    const necessity = recordedNecessityJson(sim.evidence);
    return htmlPagesFrom(JSON.stringify(doc), sim.qa!.json, necessity.state === "read" ? necessity.value : undefined)!;
  };
  const example = { kind: "feature", label: "A sample request", request: "Ask for all rows of a stream", beforeResult: "", result: "Rows arrive one chunk at a time", input: "SELECT * FROM stream", before: "", after: "streams rows", cite: { path: "a.go", side: "head", start: 1, end: 1, symbol: "" }, beforeCite: { path: "", side: "head", start: 0, end: 0, symbol: "" } };

  it("shows the example in words, and the diagrams right under the summary; the quoted lines and the files to read first are in the appendix", () => {
    const { review: html, appendix } = render((d) => {
      d.summary.example = example;
      d.readFirst = [{ path: "pkg/a.go", why: "the logic" }, { path: "pkg/b.go", why: "its caller" }, { path: "docs/x.md", why: "the doc" }];
    });
    expect(html).toContain("<strong>Example.</strong> A sample request");
    expect(html).toContain("<small>You do</small><p>Ask for all rows of a stream</p>");
    expect(html).toContain("<small>You get</small><p>Rows arrive one chunk at a time</p>");
    expect(html).not.toContain("SELECT");
    expect(html).not.toContain("pkg/a.go");
    expect(appendix).toContain("<pre>input: SELECT * FROM stream");
    expect(appendix).toMatch(/<code>pkg\/a\.go<\/code><\/a> the logic/);
    // What a newcomer needs comes in this order: the problem, the example, what the change does.
    const at = ["<strong>The problem.</strong>", "<strong>Example.</strong>", "<strong>What the change does.</strong>"].map((t) => html.indexOf(t));
    expect(at.every((x) => x > 0)).toBe(true);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    const o = order(html, ["summary", "flows", "open-items", "changes"]).filter((x) => x > 0);
    expect(o).toEqual([...o].sort((a, b) => a - b));
    expect(html).not.toContain('id="risk"');
    expect(appendix).toContain('id="risk"');
  });

  it("shows no example block for kind none", () => {
    const html = render(() => undefined).review;
    expect(html).not.toContain("<strong>Example.</strong>");
    expect(html).not.toContain("<strong>Before and after.</strong>");
  });

  it("says a pull request is stacked, and folds the changes it inherits", () => {
    const { review: html } = render((d) => {
      d.stack = { number: 1555, title: "the design", headSha: "a".repeat(40), inherited: 3, own: 1 };
      d.briefing.whatsNew.forEach((w: Record<string, unknown>) => (w.inherited = true));
    });
    expect(html).toContain("<strong>Stacked on #1555.</strong>");
    expect(html).toContain("3 inherited commits, 1 new");
    expect(html).toMatch(/<summary>Carried from #1555 \(\d+\)<\/summary>/);
  });

  it("keeps a part of the change to its title and one line; its files and code are in the appendix, which it links", () => {
    const { review: html, appendix } = render(() => undefined);
    expect(html).toContain('<div class="chg" id="W1"><div class="ch">A period of time can be written as text</div>');
    expect(html).toContain('href="review-appendix.html#change-W1"');
    expect(html).not.toContain("ttl.go");
    expect(appendix).toContain('id="change-W1"');
    expect(appendix).toMatch(/<div class="ex"><div class="exh"><a href="[^"]*\/blob\/[^"]*pkg\/schema\/ttl\.go/);
  });

  it("lists at most three spots to look first, above the risk map of the appendix", () => {
    const { appendix: html } = render((d) => {
      const at = (n: number) => ({ path: d.files[0].path, side: "head", start: 1, end: 1, symbol: "" }) as const;
      d.briefing.check.risks = ["one", "two", "three", "four"].map((t, n) => ({ text: `risk ${t}`, cites: [at(n)] }));
    });
    const spots = html.match(/<ol class="spots">[\s\S]*?<\/ol>/)?.[0] ?? "";
    expect((spots.match(/<li>/g) ?? []).length).toBe(3);
    expect(html.indexOf('class="spots"')).toBeLessThan(html.indexOf("Risk map of"));
  });
});
