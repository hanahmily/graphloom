// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { answerProblems } from "../src/answers.js";
import { designLink } from "../src/designlink.js";
import { requiredQuestions, finalQuestions } from "../src/questions.js";
import { parseProfile, ProfileError, DEFAULT_DESIGN_PATHS } from "../src/kit/profile.js";
import { recordedRound1 } from "../src/round1.js";
import { BANYANDB, qaOf, simulate } from "./support.js";

const PATHS = ["docs/design/**"];
const run = (name: string) => simulate({ config: BANYANDB, scenarioName: name, maxSteps: 900, through: "end" });
const kinds = (name: string) => qaOf(run(name)).questions.map((q) => q.id);
const items = (name: string) => {
  const r = recordedRound1(run(name).evidence);
  return r.state === "read" ? r.value.issues.map((i) => [i.id, i.kinds]) : r.state;
};
const profileWith = (over: Record<string, unknown>) => parseProfile({ ...BANYANDB, ...over }, "pr-intake-review");
const refusal = (over: Record<string, unknown>): string => {
  try {
    profileWith(over);
  } catch (err) {
    if (err instanceof ProfileError) return err.message;
    throw err;
  }
  return "accepted";
};

describe("is the pull request linked to a design (design §5.1.2)", () => {
  const repo = { owner: "apache", repo: "skywalking-banyandb" };
  const pin = (text: string, source: "title" | "body" | "commit" = "body") => [{ source, text }] as never;

  it("is linked by a changed or added design document, not by a removed one", () => {
    expect(designLink({ paths: PATHS, files: [{ path: "docs/design/a.md", status: "added" }, { path: "pkg/x.go", status: "modified" }], pinned: [], repo })?.docs).toEqual([{ path: "docs/design/a.md", how: "changed" }]);
    expect(designLink({ paths: PATHS, files: [{ path: "docs/design/a.md", status: "removed" }], pinned: [], repo })).toBeUndefined();
  });

  it("is linked by a path or a link into this repository's tree in the title, body or a commit", () => {
    expect(designLink({ paths: ["DESIGN.md"], files: [], pinned: pin("Implements DESIGN.md"), repo })?.docs).toEqual([{ path: "DESIGN.md", how: "mentioned", source: "body" }]);
    expect(designLink({ paths: PATHS, files: [], pinned: pin("Implements docs/design/streaming.md."), repo })?.docs).toEqual([{ path: "docs/design/streaming.md", how: "mentioned", source: "body" }]);
    expect(designLink({ paths: PATHS, files: [], pinned: pin("see https://github.com/apache/skywalking-banyandb/blob/main/docs/design/x.md#L3", "commit"), repo })?.docs[0]).toMatchObject({ path: "docs/design/x.md", source: "commit" });
  });

  it("is not linked by a document of another repository, by a path outside the design paths, or when no path is set", () => {
    expect(designLink({ paths: PATHS, files: [], pinned: pin("https://github.com/other/repo/blob/main/docs/design/x.md"), repo })).toBeUndefined();
    expect(designLink({ paths: PATHS, files: [], pinned: pin("docs/guide/x.md"), repo })).toBeUndefined();
    expect(designLink({ paths: [], files: [{ path: "docs/design/a.md", status: "added" }], pinned: [], repo })).toBeUndefined();
  });

  it("names a document once, the changed one first, and at most four", () => {
    const docs = designLink({ paths: PATHS, files: [{ path: "docs/design/a.md", status: "modified" }], pinned: pin("docs/design/a.md docs/design/b.md docs/design/c.md docs/design/d.md docs/design/e.md"), repo })!.docs;
    expect(docs.map((d) => d.path)).toEqual(["docs/design/a.md", "docs/design/b.md", "docs/design/c.md", "docs/design/d.md"]);
    expect(docs[0]!.how).toBe("changed");
  });
});

describe("B3 and D1 are asked by kind and by design link", () => {
  const view = { items: [], changes: [], records: [] } as never;
  const groundwork = { symbols: [], testMap: new Map() } as never;
  const design = { docs: [{ path: "docs/design/a.md", how: "changed" as const }] };
  const types = (kind: "fix" | "feature" | "mixed", withDesign: boolean) => requiredQuestions({ view, groundwork, kind, ...(withDesign ? { design } : {}) }).map((q) => q.type);

  it("asks B3 of a fix and of an unsure kind, never of a feature", () => {
    expect(types("fix", false)).toEqual(["bug-real", "design-decision", "test-gap"]);
    expect(types("mixed", false)).toEqual(["bug-real", "design-decision", "test-gap"]);
    expect(types("feature", false)).toEqual([]);
  });

  it("asks D1 of a feature or an unsure kind with a linked design, never of a fix, and nothing when no design is linked", () => {
    expect(types("feature", true)).toEqual(["design-match"]);
    expect(types("mixed", true)).toEqual(["bug-real", "design-decision", "test-gap", "design-match"]);
    expect(types("fix", true)).toEqual(["bug-real", "design-decision", "test-gap"]);
    expect(types("feature", false)).not.toContain("design-match");
    expect(finalQuestions(requiredQuestions({ view, groundwork, kind: "mixed", design })).map((q) => q.id)).toEqual(["B1", "B2", "B3", "D1"]);
  });

  it("asks them in the rehearsed runs: B3 for a fix, D1 only when the body names a design document", () => {
    expect(kinds("bug-fix-clean")).toEqual(["N1", "B1", "B2", "B3"]);
    expect(kinds("feature-design-matches")).toContain("D1");
    expect(kinds("design-clean")).not.toContain("D1");
    expect(kinds("bug-fix-clean")).not.toContain("D1");
  });
});

describe("what round 1 publishes of B3 and D1", () => {
  it("keeps a closed gap and a matching design in the report and publishes nothing", () => {
    expect(items("bug-fix-clean")).toEqual([]);
    expect(items("feature-design-matches")).toEqual([]);
  });

  it("publishes a test that only asserts the symptom, and a fix with no test at all, as test-gap", () => {
    expect(items("bug-fix-test-symptom-only")).toEqual([["B3", expect.arrayContaining(["test-gap"])]]);
    expect(items("bug-fix-no-test")).toEqual([["B3", ["test-gap"]]]);
  });

  it("publishes a deviation from the design as design-mismatch", () => {
    expect(items("feature-design-deviates")).toEqual([["D1", expect.arrayContaining(["design-mismatch"])]]);
  });

  it("states the problem, the example and the terms in the published review of a clean run", () => {
    const body = String(run("bug-fix-clean").github.creates[0]?.body);
    expect(body).toMatch(/\*\*The problem:\*\* /);
    expect(body).toMatch(/\*\*What the change does:\*\* /);
  });
});

describe("the deterministic rules of B3 and D1", () => {
  const empty = { outcome: "none", case: "", command: "", observed: "", statement: "" };
  const answer = (id: string, finding: object, over: object = {}) => ({ question: id, answer: "x", status: "answered", none_found: false, citations: [], searches: [], inventory: [], metrics: [], proposal: { kind: "none", splits: [], testFile: "", testName: "", cases: [], assertion: "" }, finding: { ...empty, ...finding }, ...over }) as never;
  const ctx = (id: string, type: string, files: string[] = [], design?: object) => ({ questions: [{ id, type, item: "", text: "", origin: "required", key: type }], groundwork: { inventory: { dependencies: [], packages: [], truncated: [] }, symbols: [] }, view: { items: [], records: [] }, packs: [], files: files.map((path) => ({ path })), ...(design !== undefined ? { design } : {}) }) as never;
  const search = [{ pattern: "func Test", tree: "base", paths: [], ignoreCase: false, hits: 2 }];
  const why = "The existing tests only parse valid input, so none sent the failing one.";

  it("B3 wants a reason, what the added test checks, and a look at the tests", () => {
    const c = ctx("B3", "test-gap");
    expect(answerProblems([answer("B3", { outcome: "not-closed", statement: why, observed: "the pull request adds no test" }, { searches: search })], c)).toEqual([]);
    expect(answerProblems([answer("B3", { outcome: "not-closed", statement: "no", observed: "" }, { searches: [] })], c).join("\n")).toMatch(/says why the existing tests did not catch/);
    expect(answerProblems([answer("B3", empty)], c).join("\n")).toMatch(/B3's finding.outcome is one of/);
  });

  it("B3 checks its outcome against the test files the pull request changes", () => {
    const withTest = ctx("B3", "test-gap", ["pkg/a.go", "pkg/a_test.go"]);
    // A changed test file does not say it tests this bug: not-closed stands (it may be unrelated), as it does for a deleted test.
    expect(answerProblems([answer("B3", { outcome: "not-closed", statement: why, observed: "none" }, { searches: search })], withTest)).toEqual([]);
    const removed = { questions: (ctx("B3", "test-gap") as any).questions, groundwork: (ctx("B3", "test-gap") as any).groundwork, view: { items: [], records: [] }, packs: [], files: [{ path: "pkg/a_test.go", status: "removed", additions: 0 }] } as never;
    expect(answerProblems([answer("B3", { outcome: "not-closed", statement: why, observed: "none" }, { searches: search })], removed)).toEqual([]);
    expect(answerProblems([answer("B3", { outcome: "gap-closed", statement: why, observed: "checks the cause" }, { searches: search })], removed).join("\n")).toMatch(/adds no line to a test file/);
    expect(answerProblems([answer("B3", { outcome: "gap-closed", statement: why, observed: "checks the cause" }, { searches: search })], withTest).join("\n")).toMatch(/cite the test the pull request adds/);
    expect(answerProblems([answer("B3", { outcome: "gap-closed", statement: why, observed: "checks the cause" }, { searches: search, citations: [{ path: "pkg/a_test.go", tree: "head", start: 1, end: 2, quote: "x" }] })], withTest).join("\n")).not.toMatch(/cite the test|adds no line/);
    expect(answerProblems([answer("B3", { outcome: "symptom-only", statement: why, observed: "the symptom" }, { searches: search })], ctx("B3", "test-gap", ["pkg/a.go"])).join("\n")).toMatch(/adds no line to a test file/);
  });

  it("D1 wants the three labelled lines and the design document cited, and a deviation its code and what needs the author", () => {
    const d = { docs: [{ path: "docs/design/a.md", how: "changed" }] };
    const c = ctx("D1", "design-match", [], d);
    const statement = "Implements: the parser.\nDeviates: none.\nLeaves out: none.";
    const cites = [{ path: "docs/design/a.md", tree: "base", start: 1, end: 2, quote: "x" }];
    expect(answerProblems([answer("D1", { outcome: "matches", statement }, { citations: cites })], c).join("\n")).not.toMatch(/Implements|Deviates|Leaves out|cite the design/);
    expect(answerProblems([answer("D1", { outcome: "matches", statement: "It matches." }, { citations: [] })], c).join("\n")).toMatch(/line starting "Implements:"[\s\S]*cite the design document \(docs\/design\/a.md\)/);
    expect(answerProblems([answer("D1", { outcome: "deviates", statement, observed: "" }, { citations: cites })], c).join("\n")).toMatch(/lists each deviation[\s\S]*cites the code/);
    expect(answerProblems([answer("D1", { outcome: "design-not-found", statement: "looked in docs/design" }, { status: "answered" })], c).join("\n")).toMatch(/partially answered or needs the author/);
  });
});

describe("the profile keys report.glossary and design.paths", () => {
  it("defaults to no glossary and the default design paths", () => {
    const p = profileWith({});
    expect(p.glossary).toEqual({});
    expect(p.design.paths).toEqual(DEFAULT_DESIGN_PATHS);
  });

  it("reads a glossary and design paths, and keeps report.sections", () => {
    const p = profileWith({ report: { ...(BANYANDB.report as object), glossary: { "liaison node": "The server that accepts a client's writes and passes them on." } }, design: { paths: ["docs/design/**"] } });
    expect(p.glossary).toEqual({ "liaison node": "The server that accepts a client's writes and passes them on." });
    expect(p.design.paths).toEqual(["docs/design/**"]);
    expect(p.sections.length).toBeGreaterThan(0);
  });

  it("refuses a meaning that is too short or too long, jargon, and a bad design path", () => {
    const g = (term: string, meaning: unknown) => refusal({ report: { ...(BANYANDB.report as object), glossary: { [term]: meaning } } });
    expect(g("bucket", "A group.")).toMatch(/is 2 words/);
    expect(g("bucket", Array.from({ length: 31 }, () => "word").join(" "))).toMatch(/is 31 words/);
    expect(g("bucket", 3)).toMatch(/must be text/);
    expect(g("b", "A group of stored rows.")).toMatch(/the term is 2 to 40 characters/);
    expect(refusal({ design: { paths: ["/abs/**"] } })).toMatch(/repository-relative/);
    expect(refusal({ design: { other: [] } })).toMatch(/design/);
    expect(refusal({ report: { ...(BANYANDB.report as object), glossary: ["x"] } })).toMatch(/report.glossary must be an object/);
  });
});
