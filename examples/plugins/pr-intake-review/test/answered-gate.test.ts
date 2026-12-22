// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

// What the round-1 gate publishes (design-pr-intake-review.md, "What is an open item"): only what needs the author. An answered
// question stays in the report; a reproduction that was not run is the environment's; a duplicate with a stated reason is noted.

import { describe, expect, it } from "vitest";
import type { HtmlInput } from "../src/html.js";
import { round1Record } from "../src/round1.js";
import { reviewSummaryLines } from "../src/summary.js";

const HEAD = "6".repeat(40);
const finding = (outcome: string, observed = "") => ({ outcome, case: outcome === "not-run" ? "" : "func TestX(t *testing.T) {}", command: outcome === "not-run" ? "" : "go test", observed, statement: "" });
const proposal = { kind: "none", splits: [], testFile: "", testName: "", cases: [], assertion: "" };
const question = (id: string, type: string, status: string, f: ReturnType<typeof finding>, extra: object = {}) => ({
  id,
  type,
  item: "",
  stable: `${type}|${id}`,
  text: `${id}?`,
  origin: "required",
  answer: { answer: `${id} answered`, status, none_found: false, citations: [], searches: [], inventory: [], metrics: [], proposal, finding: f, notes: [], check: { verdict: "supported", note: "", searches: [] }, history: [], ...extra },
});
const qaOf = (questions: object[]): string => JSON.stringify({ schema: "pr-qa-v1", kind: "fix", questions: [{ id: "N1", type: "necessity", item: "", stable: "necessity|N1", text: "Needed?" }, ...questions] });
const none = finding("none");
const gate = (qa: string) => round1Record({ head: HEAD, necessity: undefined, qa, files: [], itemCites: {} });

describe("a reproduction that was not run", () => {
  it("is noted, not an item, even though its answer needs the author", () => {
    const r = gate(qaOf([question("B1", "bug-real", "needs author", finding("not-run", "no Go toolchain in the sandbox"))]));
    // N1 has no record here, so its own item is the only one: the point is that B1 raises none.
    expect(r!.issues.map((x) => x.id)).toEqual(["N1"]);
    expect(r!.noted?.map((n) => [n.id, n.note])).toEqual([["B1", expect.stringContaining("not run here")]]);
  });

  it("still raises the item for a case that passes on the base, and for a decision that is by design", () => {
    const r = gate(qaOf([question("B1", "bug-real", "partially answered", finding("passes-on-base", "ok")), question("B2", "design-decision", "answered", finding("design-decision"))]));
    expect(r!.issues.filter((x) => x.id !== "N1").map((x) => [x.id, x.kinds])).toEqual([["B1", ["partial", "not-reproduced"]], ["B2", ["by-design"]]]);
  });
});

describe("the review's summary", () => {
  const input = (questions: object[]): HtmlInput =>
    ({ report: { files: [{ additions: 3, deletions: 1 }], summary: { overview: null, purpose: null } }, qa: JSON.parse(qaOf(questions)) }) as unknown as HtmlInput;

  it("says how many questions the report answered and that a reproduction was not run", () => {
    const lines = reviewSummaryLines(input([question("Q1", "existing-feature", "answered", none), question("Q2", "purpose", "answered", none), question("B1", "bug-real", "needs author", finding("not-run", "no toolchain"))]), { passed: 1, total: 1 });
    expect(lines).toContain("**Answered in the report:** 2 questions.");
    expect(lines.join("\n")).toContain("**Not verified:** the bug reproduction was not run (B1)");
  });

  it("adds neither line when nothing was answered or skipped", () => {
    expect(reviewSummaryLines(input([]), { passed: 0, total: 0 }).join("\n")).not.toMatch(/Answered in the report|Not verified/);
  });
});
