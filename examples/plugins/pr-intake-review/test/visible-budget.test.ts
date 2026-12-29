// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { htmlBudgetProblems, overBudgetNote, VISIBLE_WORDS_BUDGET, visibleText, visibleWords, withinBudget } from "../src/kit/pagebudget.js";
import { writtenHtmlProblems } from "../src/validators.js";
import { htmlPagesFrom } from "../src/html.js";
import { recordedNecessityJson } from "../src/kit/parts.js";
import { BANYANDB, simulate } from "./support.js";

const words = (n: number, w = "word"): string => Array.from({ length: n }, () => w).join(" ");

describe("what a reader sees without opening a fold", () => {
  it("leaves out the head, styles, drawings and the bodies of closed folds, and keeps their summaries and the open ones", () => {
    const html = `<html><head><title>t t t</title><style>.a{}</style></head><body><p>one two</p><svg><text>no no</text></svg><details><summary>three</summary><p>hidden hidden</p></details><details open><summary>four</summary><p>five</p><details><summary>six</summary>seven</details></details></body></html>`;
    expect(visibleText(html)).toBe("one two three four five six");
    expect(visibleWords(html)).toBe(6);
  });

  it("says nothing of a page that fits, and names the breach of one that does not", () => {
    expect(overBudgetNote(VISIBLE_WORDS_BUDGET, "a.html")).toBe("");
    expect(overBudgetNote(VISIBLE_WORDS_BUDGET + 1, "a.html")).toContain(`${VISIBLE_WORDS_BUDGET + 1} words`);
    expect(overBudgetNote(VISIBLE_WORDS_BUDGET + 1, "a.html")).toContain('href="a.html"');
  });

  it("folds one more whole block at a time, in the order given, and writes the page whole with a note when that is not enough", () => {
    const page = (size: Record<string, number>) => (folded: ReadonlySet<string>, note: string): string => `<body>${Object.entries(size).map(([k, n]) => (folded.has(k) ? `<details><summary>${k}</summary>${words(n, k)}</details>` : words(n, k))).join(" ")}${note}</body>`;
    const small = withinBudget(["a", "b"], page({ keep: 100, a: 100, b: 100 }), "x.html");
    expect(small).not.toContain("<details>");
    const one = withinBudget(["a", "b"], page({ keep: 400, a: 300, b: 100 }), "x.html");
    expect(one).toContain("<summary>a</summary>");
    expect(one).not.toContain("<summary>b</summary>");
    const over = withinBudget(["a", "b"], page({ keep: 700, a: 300, b: 100 }), "x.html");
    expect(over).toContain(words(700, "keep"));
    expect(over).toContain(words(300, "a"));
    expect(over).toContain("budget-note");
  });
});

describe("review.html answers to its visible budget (design §6.12)", () => {
  const render = (name: string, edit?: (doc: Record<string, any>) => void) => {
    const sim = simulate({ config: BANYANDB, scenarioName: name, maxSteps: 900, through: "end" });
    const doc = JSON.parse(sim.written!.json) as Record<string, any>;
    edit?.(doc);
    const necessity = recordedNecessityJson(sim.evidence);
    return htmlPagesFrom(JSON.stringify(doc), sim.qa!.json, necessity.state === "read" ? necessity.value : undefined)!;
  };

  it("holds for a plain report, and the questions table is folded", () => {
    const { review } = render("design-clean");
    expect(visibleWords(review)).toBeLessThanOrEqual(VISIBLE_WORDS_BUDGET);
    expect(htmlBudgetProblems(review)).toEqual([]);
    expect(review).toMatch(/<details class="vis-fold"><summary><h2>Questions and answers<\/h2>/);
    expect(visibleText(review)).not.toContain("Answer in brief");
  });

  it("folds the parts and the open items of a big report, and never the problem, the example or what the change does", () => {
    const pages = render("bug-fix-not-reproduced", (d) => {
      d.summary.overview = `${words(60)}. ${words(60)}. ${words(60)}.`;
      d.summary.purpose = { text: words(80, "problem") };
      d.summary.example = { kind: "fix", label: words(40), request: words(30, "asked"), beforeResult: words(30), result: words(30), input: "i", before: "b", after: "a", cite: { path: "a.go", side: "head", start: 1, end: 1, symbol: "" }, beforeCite: { path: "a.go", side: "base", start: 1, end: 1, symbol: "" } };
      d.cards = Array.from({ length: 6 }, (_, k) => ({ ...d.cards[0], id: `W${k + 1}`, title: words(30, "title"), overview: words(40, "part") }));
    });
    expect(visibleWords(pages.review)).toBeLessThanOrEqual(VISIBLE_WORDS_BUDGET);
    const seen = visibleText(pages.review);
    for (const t of [words(80, "problem"), words(30, "asked"), `${words(60)}. ${words(60)}. ${words(60)}.`]) expect(seen).toContain(t);
    // Folded, and whole.
    expect(seen).not.toContain("title title");
    expect(pages.review).toContain(words(30, "title"));
    expect(pages.review).toContain(words(40, "part"));
    expect(pages.review).not.toContain("…");
  });

  it("stays over the budget, whole and with a note, when what is never folded is too long", () => {
    const { review } = render("design-clean", (d) => (d.summary.overview = `${words(700, "does")}.`));
    expect(visibleText(review)).toContain(words(700, "does"));
    expect(review).toContain("budget-note");
  });

  // apache/skywalking-banyandb#1573 (a fix with an open reproduction item): the evidence of an open item (a reproduction's output, a
  // quoted statement) and its citations were never counted against the budget, so the page showed 711 words and the run stopped.
  const bloat = (qa: Record<string, any>, doc: Record<string, any>): void => {
    const cite = (n: number) => ({ path: doc.files[0].path, side: "head", start: 1, end: 2, symbol: "", quote: words(n) });
    for (const q of qa.questions) {
      if (q.answer === undefined) continue;
      q.answer.answer = words(300);
      q.answer.citations = [cite(30), cite(30), cite(30), cite(30), cite(30)];
      if (q.answer.finding !== undefined) Object.assign(q.answer.finding, { observed: words(400, "observed"), command: words(50), statement: words(200) });
    }
  };
  const renderBloated = () => {
    const sim = simulate({ config: BANYANDB, scenarioName: "bug-fix-not-reproduced", maxSteps: 900, through: "end" });
    const doc = JSON.parse(sim.written!.json) as Record<string, any>;
    const qa = JSON.parse(sim.qa!.json) as Record<string, any>;
    bloat(qa, doc);
    const necessity = recordedNecessityJson(sim.evidence);
    return { doc, pages: htmlPagesFrom(JSON.stringify(doc), JSON.stringify(qa), necessity.state === "read" ? necessity.value : undefined)! };
  };

  it("holds when an answer carries long evidence and citations: they are in the appendix, whole", () => {
    const { pages } = renderBloated();
    expect(visibleWords(pages.review)).toBeLessThanOrEqual(VISIBLE_WORDS_BUDGET);
    expect(pages.review).not.toContain("observed");
    expect(pages.appendix).toContain(words(400, "observed"));
    expect(pages.appendix).toContain(words(200));
  });

  it("never makes a breach a problem of the run: the written page is checked for what it is, not for its words", () => {
    const { doc, pages } = renderBloated();
    const over = pages.review.replace("</main>", `<p>${words(900)}</p></main>`);
    expect(visibleWords(over)).toBeGreaterThan(VISIBLE_WORDS_BUDGET + 40);
    expect(htmlBudgetProblems(over)).not.toEqual([]);
    const pr = { owner: doc.pull.owner, repo: doc.pull.repo, head: doc.pull.head } as Parameters<typeof writtenHtmlProblems>[1];
    expect(writtenHtmlProblems(over, pr, doc.pull.base).filter((p) => /words|budget/.test(p))).toEqual([]);
  });
});
