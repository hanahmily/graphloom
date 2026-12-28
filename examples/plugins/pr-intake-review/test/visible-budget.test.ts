// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { clipSentences, clipWords, htmlBudgetProblems, LIMITS, overBudgetNote, VISIBLE_WORDS_BUDGET, visibleText, visibleWords } from "../src/budget.js";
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

  it("clips by words and by sentences, saying nothing when the text fits", () => {
    expect(clipWords("a b c", 5)).toBe("a b c");
    expect(clipWords("a b c d e f", 3)).toBe("a b c…");
    expect(clipWords(undefined, 3)).toBe("");
    expect(clipSentences("One two. Three four five. Six.", 4)).toBe("One two.");
    expect(clipSentences("One two three four five six.", 3)).toBe("One two three…");
  });

  it("says nothing of a page that fits, and names the breach of one that does not", () => {
    expect(overBudgetNote(VISIBLE_WORDS_BUDGET, "a.html")).toBe("");
    expect(overBudgetNote(VISIBLE_WORDS_BUDGET + 1, "a.html")).toContain(`${VISIBLE_WORDS_BUDGET + 1} words`);
    expect(overBudgetNote(VISIBLE_WORDS_BUDGET + 1, "a.html")).toContain('href="a.html"');
  });

  it("has levels that only ever say less", () => {
    for (let k = 1; k < LIMITS.length; k++) for (const key of Object.keys(LIMITS[0]!) as Array<keyof (typeof LIMITS)[0]>) expect(LIMITS[k]![key]).toBeLessThanOrEqual(LIMITS[k - 1]![key]);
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

  it("holds for the worst report: a long summary, an example, three long files-to-read lines, six long cards, a stack and many open items", () => {
    const pages = render("bug-fix-not-reproduced", (d) => {
      d.summary.overview = `${words(60)}. ${words(60)}. ${words(60)}.`;
      d.summary.purpose = { text: words(80), source: "inferred", quote: "" };
      d.summary.example = { kind: "fix", label: words(40), request: words(30), beforeResult: words(30), result: words(30), input: "i", before: "b", after: "a", cite: { path: "a.go", side: "head", start: 1, end: 1, symbol: "" }, beforeCite: { path: "a.go", side: "base", start: 1, end: 1, symbol: "" } };
      d.readFirst = [0, 1, 2].map((n) => ({ path: d.files[n % d.files.length].path, why: words(25) }));
      d.stack = { number: 9, title: words(40), headSha: "a".repeat(40), inherited: 4, own: 2 };
      const w = d.briefing.whatsNew[0];
      d.briefing.whatsNew = Array.from({ length: 6 }, (_, k) => ({ ...w, title: `${words(30)} ${k}`, overview: words(40) }));
      d.cards = d.cards?.map((c: Record<string, unknown>) => ({ ...c, title: words(30), overview: words(40) }));
    });
    expect(visibleWords(pages.review)).toBeLessThanOrEqual(VISIBLE_WORDS_BUDGET);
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

  it("holds when an open item carries long evidence and citations: they are folded, not counted away", () => {
    const { pages } = renderBloated();
    expect(visibleWords(pages.review)).toBeLessThanOrEqual(VISIBLE_WORDS_BUDGET);
    // Nothing is dropped: what the page clips above the fold is in the appendix (the output up to its own cap of 1,500 characters).
    // Each text is clipped on its own (the findings of B1, B3 and D1 sit side by side, so the text with tags removed runs them together).
    for (const segment of pages.review.replace(/<details[\s\S]*?<\/details>/g, "").split(/<[^>]+>/)) expect(segment).not.toContain(words(100, "observed"));
    expect(visibleWords(pages.review)).toBeLessThanOrEqual(VISIBLE_WORDS_BUDGET);
    expect(pages.appendix).toContain(words(100, "observed"));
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
