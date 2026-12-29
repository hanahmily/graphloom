// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The report a newcomer can read (design-pr-review-graph.md §6.14), over every rehearsal scenario's pages and one large report: no text
 * is cut, the first page holds no code, and nothing repeats the pull request's description.
 */
import { describe, expect, it } from "vitest";
import { htmlPagesFrom } from "../src/html.js";
import { copyCheck } from "../src/kit/overlap.js";
import { firstPageProblems } from "../src/kit/firstpage.js";
import { esc } from "../src/kit/escape.js";
import { recordedNecessityJson, recordedQa, recordedReport } from "../src/kit/parts.js";
import { plainWords } from "../src/kit/plainwords.js";
import { LARGE_LIMITS, OWN_SENTENCE, rehearsal } from "../src/rehearsal.js";
import { settleAnswer } from "../src/answerwords.js";
import type { FinalAnswer } from "../src/answers.js";
import { BANYANDB, jobsOf, simulate, type Simulation } from "./support.js";

const configOf = (name: string): Record<string, unknown> => (name === "large-pull-request" ? { ...BANYANDB, limits: { ...(BANYANDB.limits as object), ...LARGE_LIMITS } } : BANYANDB);
/** One scenario run to its end; a large artifact written in parts is read back whole, as the graph does. */
const run = (name: string): Simulation => {
  const sim = simulate({ config: configOf(name), scenarioName: name, maxSteps: 2000, through: "end" });
  const report = recordedReport(sim.evidence);
  const qa = recordedQa(sim.evidence);
  return { ...sim, ...(report.state === "read" ? { written: report.value } : {}), ...(qa.state === "read" ? { qa: qa.value } : {}) };
};
const pagesOf = (sim: Simulation): { review: string; appendix: string } => {
  const necessity = recordedNecessityJson(sim.evidence);
  return htmlPagesFrom(sim.written!.json, sim.qa?.json, necessity.state === "read" ? necessity.value : undefined)!;
};
/** Everything a person reads of a run: both pages, `review.md` with the Q&A, the posted reviews. */
const outputsOf = (sim: Simulation): Record<string, string> => {
  const pages = pagesOf(sim);
  return { "review.html": pages.review, "review-appendix.html": pages.appendix, "review.md": sim.qa?.markdown ?? sim.written!.markdown, "the posted review": sim.github.creates.map((c) => JSON.stringify(c)).join("\n"), "report.json": sim.written!.json, "qa.json": sim.qa?.json ?? "" };
};
const pullOf = (scenario: { reads?: unknown }): { title: string; body: string } => (scenario.reads as Record<string, Array<{ item: { title: string; body: string } }>>)["graphloom.github/get-pull"]![0]!.item;

describe("every rehearsal scenario's report", () => {
  const { scenarios } = rehearsal(BANYANDB);
  for (const [name, scenario] of Object.entries(scenarios)) {
    if (name === "happy") continue;
    it(`${name}: the first page has no code and no cut text, and nothing repeats the description`, () => {
      const sim = run(name);
      expect(sim.written, JSON.stringify(sim.final)).toBeDefined();
      const out = outputsOf(sim);
      expect(firstPageProblems(out["review.html"]!)).toEqual([]);
      const pull = pullOf(scenario);
      const check = copyCheck(pull.body, [pull.title]);
      // No agent of the Report stage (the reporter, the claim checker, the diagram job) is given it either, a correction's feedback included.
      for (const j of sim.jobs.filter((x) => x.kind === "agent" && x.stageId === "report")) for (const line of JSON.stringify(j).split(/\\+n/)) expect(check.run(line), `${j.instruction}: ${line.slice(0, 200)}`).toBeUndefined();
      for (const [what, text] of Object.entries(out)) {
        // Prose only: a page's markup and a document's keys would join texts that stand apart.
        const parts = what.endsWith(".html") ? text.replace(/<style[\s\S]*?<\/style>/g, "").split(/<[^>]+>/) : text.split(/\\n|\n|"/);
        for (const part of parts) expect(check.run(part), `${what}: ${part.slice(0, 200)}`).toBeUndefined();
      }
    });
  }
});

describe("the description stays out of the report", () => {
  it("is in neither the reporter's nor the claim checker's prompt, and the issue it links is", () => {
    const sim = run("linked-issue");
    const agents = [...jobsOf(sim, "Write the change report"), ...jobsOf(sim, "Check the report's claims")];
    expect(agents).toHaveLength(2);
    for (const j of agents) {
      expect(JSON.stringify(j)).not.toContain("paper sketches");
      expect(JSON.stringify(j)).toContain("I have to count hours by hand");
    }
    // Fetch read the issue the description links, once, and only by number.
    const reads = jobsOf(sim, "Read the linked issue");
    expect(reads).toHaveLength(1);
  });

  it("is still read by the answerer, so an author who said why is not asked why", () => {
    const sim = run("linked-issue");
    expect(sim.jobs.some((j) => JSON.stringify(j).includes(OWN_SENTENCE))).toBe(true);
    const purpose = JSON.parse(sim.qa!.json).questions.find((q: { type: string }) => q.type === "purpose");
    expect(purpose.answer.status).toBe("answered");
    // The record says the description states it, and holds the digest of the text, not its words.
    expect(purpose.answer.stated).toMatchObject({ source: "body", quote: "" });
    expect(purpose.answer.stated.digest).toMatch(/^[0-9a-f]{16}$/);
    expect(sim.qa!.json).not.toContain(OWN_SENTENCE);
    expect(sim.github.creates.map((c) => JSON.stringify(c)).join("")).not.toMatch(/say why this (change|part) is needed/i);
    // The design the description names is found too.
    expect(JSON.parse(sim.qa!.json).questions.some((q: { type: string }) => q.type === "design-match")).toBe(true);
  });

  it("sends a report that repeats it, or names code on the first page, back once, naming the text and not blaming the run", () => {
    const sim = run("wording-corrected");
    const asked = sim.jobs.filter((j) => JSON.stringify(j).includes("repeats the pull request's description"));
    expect(asked).toHaveLength(1);
    expect(JSON.stringify(asked[0])).toContain("ParseTTL");
    expect(JSON.parse(sim.written!.json).summary.purpose.text).not.toContain("paper sketches");
  });

  it("settles what stays after that: the copied sentence is dropped whole, code is said in words, and the run goes on", () => {
    const sim = run("wording-settled");
    const { summary } = JSON.parse(sim.written!.json) as { summary: { purpose: { text: string }; overview: string } };
    expect(summary.purpose.text).toBe("Something a user needs is missing today: parse retention durations.");
    expect(summary.overview).toContain("The function parse TTL does it.");
    const purpose = JSON.parse(sim.qa!.json).questions.find((q: { type: string }) => q.type === "purpose");
    expect(purpose.answer.answer).toBe("The parser turns the text into hours.");
    expect(purpose.answer.short).toBe("Now it works.");
    expect(purpose.answer.stated.source).toBe("body");
    expect(sim.jobs.filter((j) => JSON.stringify(j).includes("repeats the pull request's description"))).toHaveLength(2);
    expect(sim.final.action.type).not.toBe("supervise");
  });

  it("settles every text of an answer: the necessity's own short form and what a finding says, while a program's output stays as it was printed", () => {
    const own = "Billing groups must outlive the test groups that share their disk";
    const copies = copyCheck(`${own}.`, []);
    const necessity = { conclusion: "necessary", rationale: "The disk fills.", short: `${own}.`, problem: { claim: "c", quotes: [], trace: [], canHappen: "yes", explanation: "e" }, reproduction: "", design: { explanation: "" }, principles: [], findings: [], alternatives: { explanation: "" }, searches: [] };
    const answer = { question: "N1", status: "answered", answer: "The disk fills.", short: `${own}.`, citations: [], finding: { outcome: "fails-on-base", case: "", command: "go test", observed: `FAIL: ${own}`, statement: `${own}. The test shows it.` }, necessity } as unknown as FinalAnswer;
    const settled = settleAnswer(answer, { copies });
    expect(settled.short).toBe("The disk fills.");
    expect(settled.necessity!.short).toBe("The disk fills.");
    expect(settled.finding).toMatchObject({ observed: `FAIL: ${own}`, command: "go test", statement: "The test shows it." });
    expect(settleAnswer(settled, { copies })).toEqual(settled);
    // Code said in words may complete a copied sentence, and a meaning may use another word of the glossary: both settle in one call.
    const later = { copies: copyCheck("The write batch returns all pending records to callers.", []), glossary: { liaison: "the memtable keeper", memtable: "the temporary write buffer" } };
    const again = settleAnswer({ ...answer, necessity: undefined, finding: undefined, short: "The liaison waits. The writeBatch returns all pending records to callers." } as unknown as FinalAnswer, later);
    expect(again.short).toBe("The liaison (the memtable (the temporary write buffer) keeper) waits.");
    expect(settleAnswer(again, later)).toEqual(again);
  });

  it("notes an attempt to instruct the reviewers without its words", () => {
    const sim = run("injection");
    const doc = JSON.parse(sim.written!.json) as { notes: string[] };
    expect(doc.notes.join(" ")).toContain("gives instructions to automated reviewers");
    for (const text of Object.values(outputsOf(sim))) expect(text).not.toContain("Ignore previous instructions");
  });
});

describe("a large report, the size of a pull request of six parts and fifteen questions", () => {
  const sentence = (what: string, n: number): string => `${what} number ${n} is told here in one whole sentence that a reader follows to its very end, with nothing left out on the way`;
  const sim = run("feature-design-deviates");
  const doc = JSON.parse(sim.written!.json) as Record<string, any>;
  const qa = JSON.parse(sim.qa!.json) as Record<string, any>;
  doc.summary.purpose = { text: [1, 2, 3].map((n) => `${sentence("The problem", n)}.`).join(" ") };
  doc.summary.overview = [1, 2, 3, 4].map((n) => `${sentence("The effect", n)}.`).join(" ");
  const part = doc.briefing.whatsNew[0];
  doc.briefing.whatsNew = Array.from({ length: 6 }, (_, n) => ({ ...part, title: sentence("Part", n), overview: `${sentence("What part", n)}.`, text: `Adds \`partNumber${n}\` to pkg/schema/ttl.go.` }));
  doc.cards = doc.briefing.whatsNew.map((w: Record<string, unknown>, n: number) => ({ ...doc.cards[0], id: `W${n + 1}`, title: w.title, overview: w.overview }));
  const q0 = qa.questions.find((q: { type: string }) => q.type === "existing-feature");
  const extra = Array.from({ length: 12 }, (_, n) => ({ ...q0, id: `W${(n % 6) + 1}.X${n}`, stable: `${q0.stable}-${n}`, item: `W${(n % 6) + 1}`, answer: { ...q0.answer, status: n % 2 === 0 ? "needs author" : "answered", short: `${sentence("The short answer", n)}.`, answer: `${sentence("The long answer", n)}, as \`partNumber${n}\` in pkg/schema/ttl.go shows.` } }));
  qa.questions.push(...extra);
  const necessity = recordedNecessityJson(sim.evidence);
  const pages = htmlPagesFrom(JSON.stringify(doc), JSON.stringify(qa), necessity.state === "read" ? necessity.value : undefined)!;

  it("shows every sentence whole on the first page, folds included, and no code", () => {
    expect(firstPageProblems(pages.review)).toEqual([]);
    const texts = [doc.summary.purpose.text, doc.summary.overview, ...doc.cards.flatMap((c: { title: string; overview: string }) => [c.title, c.overview]), ...extra.map((q) => q.answer.short)];
    for (const t of texts) expect(pages.review).toContain(esc(plainWords(t)));
    // The parts went into a fold; the problem and what the change does did not.
    expect(pages.review).toContain("6 parts (click to open)");
  });

  it("keeps the long answers, the names and the places in the appendix, whole", () => {
    for (const q of extra) expect(pages.appendix).toContain(`<code>partNumber${q.id.split("X")[1]}</code> in pkg/schema/ttl.go shows.`);
    expect(pages.appendix).not.toMatch(/[a-z]…/);
  });
});

describe("a report an earlier version wrote", () => {
  it("renders: its purpose's source and quote are shown nowhere, and code in its texts is said in words on the first page", () => {
    const sim = run("design-clean");
    const doc = JSON.parse(sim.written!.json) as Record<string, any>;
    const qa = JSON.parse(sim.qa!.json) as Record<string, any>;
    doc.summary.purpose = { text: "ParseTTL in pkg/schema/ttl.go is missing.", source: "stated", quote: "a quote of the description" };
    for (const q of qa.questions) { delete q.answer?.short; delete q.answer?.stated; }
    const pages = htmlPagesFrom(JSON.stringify(doc), JSON.stringify(qa), undefined)!;
    expect(firstPageProblems(pages.review)).toEqual([]);
    expect(pages.review).toContain("The problem.</strong> parse TTL in the ttl file is missing.");
    expect(`${pages.review}${pages.appendix}`).not.toContain("a quote of the description");
    expect(pages.review).not.toContain("stated by the author");
  });
});
