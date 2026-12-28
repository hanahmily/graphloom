// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors
import { describe, expect, it } from "vitest";
import { answerProblems } from "../src/answers.js";
import { parsePrKind, prKindOf } from "../src/kit/prkind.js";
import { parseProfile } from "../src/kit/profile.js";
import { recordedRound1 } from "../src/round1.js";
import { BANYANDB, qaOf, simulate } from "./support.js";

const CFG = { feature: ["enhancement"], fix: ["bug"] };
const kinds = (sim: ReturnType<typeof simulate>) => qaOf(sim).questions.map((q) => `${q.id}:${q.type}`);
const items = (sim: ReturnType<typeof simulate>) => {
  const r = recordedRound1(sim.evidence);
  return r.state === "read" ? r.value.issues.map((i) => [i.id, i.kinds]) : r.state;
};
const run = (name: string) => simulate({ config: BANYANDB, scenarioName: name, maxSteps: 900, through: "end" });

describe("the pull request's kind (design §5.1.1)", () => {
  it("reads the labels against the profile's lists, and asks both sets when unsure", () => {
    expect(prKindOf(["bug"], CFG).kind).toBe("fix");
    expect(prKindOf(["Enhancement", "go"], CFG).kind).toBe("feature");
    expect(prKindOf(["bug", "enhancement"], CFG).kind).toBe("mixed");
    expect(prKindOf(["go"], CFG).kind).toBe("mixed");
    expect(prKindOf(["bug"], { feature: [], fix: [] }).kind).toBe("mixed");
  });

  it("parses the profile key, naming a bad field", () => {
    expect(parsePrKind(undefined)).toEqual({ feature: [], fix: [] });
    expect(parsePrKind({ fix: "bug" })).toEqual({ problem: "kind.fix must be a list of label names" });
    expect(parsePrKind({ other: [] })).toMatchObject({ problem: expect.stringContaining("kind.other") });
    expect(parseProfile(BANYANDB, "pr-intake-review").kind).toEqual(CFG);
  });

  it("a feature asks N1, purpose and existing-feature; a fix asks N1, B1, B2 and B3; an unlabelled one asks all", () => {
    expect(kinds(run("design-clean")).every((k) => !k.startsWith("B"))).toBe(true);
    expect(kinds(run("bug-fix-clean"))).toEqual(["N1:necessity", "B1:bug-real", "B2:design-decision", "B3:test-gap"]);
    expect(kinds(run("unlabelled-both-sets"))).toEqual(expect.arrayContaining(["B1:bug-real", "B2:design-decision", "Q1:purpose", "Q2:existing-feature"]));
  });
});

describe("a fix's two questions and the gate", () => {
  it("a reproduction that fails on the base and no design statement is clean, with the case recorded as evidence", () => {
    const sim = run("bug-fix-clean");
    expect(items(sim)).toEqual([]);
    const b1 = qaOf(sim).questions.find((q) => q.id === "B1") as unknown as { answer: { finding: { outcome: string; case: string; command: string; observed: string } } };
    expect(b1.answer.finding).toMatchObject({ outcome: "fails-on-base" });
    expect(b1.answer.finding.case).toContain("func Test");
    expect(sim.qa!.markdown).toContain("Reproduction on the base (fails-on-base)");
  });

  it("a case that passes on the base is an open item of kind not-reproduced", () => {
    expect(items(run("bug-fix-not-reproduced"))).toEqual([["B1", expect.arrayContaining(["not-reproduced"])]]);
  });

  it("a documented design decision or compromise is an open item of kind by-design", () => {
    expect(items(run("bug-fix-by-design"))).toEqual([["B2", ["by-design"]]]);
  });

  it("deterministic rules: an answered B1 shows the failing run; a decision is quoted and cited; other questions carry no finding", () => {
    const b1 = (finding: object, status = "answered") => ({ question: "B1", answer: "x", status, none_found: false, citations: [], searches: [], inventory: [], metrics: [], proposal: { kind: "none", splits: [], testFile: "", testName: "", cases: [], assertion: "" }, finding });
    const ctx = { questions: [{ id: "B1", type: "bug-real", item: "", text: "", origin: "required", key: "bug-real" }], groundwork: { inventory: { dependencies: [], packages: [], truncated: [] }, symbols: [] }, view: { items: [], records: [] }, packs: [], files: [] } as never;
    const none = { outcome: "none", case: "", command: "", observed: "", statement: "" };
    expect(answerProblems([b1({ ...none, outcome: "fails-on-base", case: "t", command: "go test", observed: "FAIL" }) as never], ctx)).toEqual([]);
    expect(answerProblems([b1({ ...none, outcome: "passes-on-base", case: "t", command: "go test", observed: "ok" }) as never], ctx).join()).toMatch(/passes on the base/);
    expect(answerProblems([b1({ ...none, outcome: "not-run", observed: "" }, "needs author") as never], ctx).join()).toMatch(/says why/);
    expect(answerProblems([b1(none) as never], ctx).join()).toMatch(/B1's finding.outcome/);
  });
});
