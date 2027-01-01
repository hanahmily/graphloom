// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { acceptanceSummary, checkAcceptance, unverifiedSection, type ObservedCheck } from "../src/acceptance-evidence.js";
import { coverageProblems, namesTest } from "../src/acceptance.js";
import type { AcceptanceItem } from "../src/delivery-acceptance.js";

const SRC = "pkg/scheduler.go";
const SRC_TEST = "pkg/scheduler_test.go";
const files = new Map([
  [`d1\n${SRC}`, "package pkg\n\nfunc Wait() string {\n\treturn \"running\"\n}\n"],
  [`d1\n${SRC_TEST}`, "package pkg\n\n// TestPlanned covers the restart.\n/* TestAlsoPlanned */\nfunc TestWait(t *testing.T) {\n\tt.Run(\"waits // long\", nil)\n}\n"],
  ["d1\ndocs/operations.md", "# Operations\n\nThe timeout is five minutes.\n"],
  ["d0\npkg/old.go", "the old candidate's line\n"],
]);
const CHECKS: ObservedCheck[] = [
  { id: "regression", label: "the regression test TestWait", status: "passed", shows: { test: "TestWait" } },
  { id: "unit", label: "make test", status: "passed", shows: "suite" },
  { id: "build", label: "make build", status: "passed", shows: "nothing" },
  { id: "lint-tests", label: "make other", status: "failed", detail: "(exit 1): boom", shows: "suite" },
  { id: "gates", label: "make smoke", status: "passed", shows: "report" },
  { id: "bench", label: "make bench", status: "not run", detail: "it runs once code review passed", shows: "report" },
];
const exclusions = [
  { source: "issue", text: "Report it as running. The metric rename is a follow-up." },
  { source: "R1", text: "R1 on I2: implementation-stands. Retries stay out of this change." },
];
const QUOTE = { path: SRC, line: 4, text: 'return "running"' };
const item = (over: Partial<AcceptanceItem>): AcceptanceItem => ({ about: "change", requirement: "Report it as running.", verdict: "met", evidence: "e", behavioral: true, quotes: [QUOTE], tests: [], source: "", sourceQuote: "", ...over });
const check = (over: Partial<AcceptanceItem>) => {
  const { items, observe } = checkAcceptance([item(over)], { digest: "d1", files, checks: CHECKS, exclusions, body: "## Summary\nThe wait is bounded." });
  return { ...items[0]!, observe };
};
const cite = (id: string, file = "", name = "") => ({ tests: [{ check: id, file, name }] });

describe("the evidence of an acceptance judgement (0.48.0)", () => {
  it("counts a behavioral item as met only with a check that passed on the delivered change", () => {
    expect(check(cite("regression", SRC_TEST, "TestWait"))).toMatchObject({ verdict: "met", proof: "executed" });
    expect(check(cite("unit", SRC_TEST, "TestWait"))).toMatchObject({ verdict: "met", proof: "executed" });
    expect(check(cite("unit", SRC_TEST, "waits // long"))).toMatchObject({ verdict: "met", proof: "executed" });
    expect(check(cite("gates"))).toMatchObject({ verdict: "met", proof: "executed" });
    for (const [over, why] of [
      [{}, "only the source was read"],
      [cite("build"), "build runs no test"],
      [cite("unit"), "unit is cited without the test"],
      [cite("regression", SRC_TEST, "TestOther"), "regression runs only the test TestWait, not TestOther"],
      [cite("lint-tests", SRC_TEST, "TestWait"), "lint-tests failed on the delivered change"],
      [cite("gates", SRC_TEST), "gates is cited without the test"],
      [cite("e2e"), 'the controller runs no check "e2e"'],
    ] as const) {
      const judged = check(over);
      expect(judged.verdict, why).toBe("unverified");
      expect(judged.evidence).toContain(why);
    }
  });

  it("takes a test named only in a comment as no proof", () => {
    for (const name of ["TestPlanned", "TestAlsoPlanned", "TestWai"]) {
      expect(check(cite("unit", SRC_TEST, name))).toMatchObject({ verdict: "unverified", evidence: expect.stringContaining(`has no test "${name}" outside its comments`) });
    }
    const covered = (name: string) => coverageProblems([{ id: "A1", text: "It waits." }], [{ id: "A1", files: [], tests: [{ file: SRC_TEST, name }] }], (p) => ({ exists: true, bytes: files.get(`d1\n${p}`)! }), []);
    expect(covered("TestPlanned")).toEqual([expect.stringContaining("outside its comments")]);
    expect(covered("TestWait")).toEqual([]);
    expect(namesTest("# test_restart\ndef test_wait():\n    pass\n", "test_restart", "a_test.py")).toBe(false);
    expect(namesTest("def test_wait():\n    pass  # slow\n", "test_wait", "a_test.py")).toBe(true);
    expect(namesTest('it("keeps https://x.test", f)', "keeps https://x.test", "a.test.ts")).toBe(true);
  });

  it("reports an unrun benchmark as unverified, never as met", () => {
    const judged = check({ ...cite("bench"), requirement: "The benchmark shows no regression." });
    expect(judged).toMatchObject({ verdict: "unverified", evidence: expect.stringContaining("bench did not run on the delivered change") });
    const own = item({ verdict: "unverified", requirement: "The end-to-end test passes.", evidence: "no check ran it", quotes: [] });
    const met = check(cite("regression"));
    expect(acceptanceSummary([met, judged, own])).toMatch(/^acceptance: 1 met \(1 by a check the controller ran, 0 from the source alone\), 2 UNVERIFIED, not counted as met: The benchmark shows no regression\. \(.*\); The end-to-end test passes\. \(no check ran it\)$/);
    expect(unverifiedSection([met, judged, own]).join("\n")).toContain("- The end-to-end test passes.: no check ran it");
    expect(unverifiedSection([met])).toEqual([]);
  });

  it("refuses a quote that is not on the delivered change, one of an earlier candidate included", () => {
    expect(check({ quotes: [{ ...QUOTE, text: 'return "timed out"' }] }).problem).toContain(`${SRC}:4 does not hold`);
    expect(check({ quotes: [{ path: "pkg/old.go", line: 1, text: "the old candidate's line" }] })).toMatchObject({ observe: ["pkg/old.go"] });
    expect(check({ quotes: [] }).problem).toContain("met with no quoted line and no check");
    expect(check({ behavioral: false, quotes: [{ path: "pull request body", line: 1, text: "The wait is bounded." }] })).toMatchObject({ verdict: "met", proof: "source" });
    expect(check({ quotes: [{ path: "pull request body", line: 1, text: "The wait is endless." }] }).problem).toContain("the pull request body does not hold");
  });

  it("refuses an invented exclusion and takes one the issue or a ruling states", () => {
    const out = (source: string, sourceQuote: string) => check({ verdict: "out-of-scope", quotes: [], source, sourceQuote }).problem;
    expect(out("issue", "The metric rename is a follow-up.")).toBeUndefined();
    expect(out("R1", "Retries stay out of this change.")).toBeUndefined();
    expect(out("issue", "Restarts are not part of this work.")).toContain("its exclusion is not in issue");
    expect(out("issue", "")).toContain("(no quote)");
    expect(out("R9", "Retries stay out of this change.")).toContain('names "R9", which is none of issue, R1');
  });

  it("keeps a documentation-only item met on its quoted line, counted as from the source", () => {
    const judged = check({ behavioral: false, requirement: "Document the timeout.", quotes: [{ path: "docs/operations.md", line: 3, text: "The timeout is five minutes." }] });
    expect(judged).toMatchObject({ verdict: "met", proof: "source", observe: [] });
    expect(acceptanceSummary([judged])).toBe("acceptance: 1 met (0 by a check the controller ran, 1 from the source alone)");
  });

  it("takes a quote under eight characters only as the whole line", () => {
    const args = { digest: "d1", files: new Map([["d1\nversion.txt", "1.2.3\n"]]), checks: CHECKS, exclusions: [{ source: "issue", text: "Bound the wait.\n- No UI." }] };
    const problem = (over: Partial<AcceptanceItem>) => checkAcceptance([item({ behavioral: false, ...over })], args).items[0]!.problem;
    expect(problem({ quotes: [{ path: "version.txt", line: 1, text: "1.2.3" }] })).toBeUndefined();
    expect(problem({ quotes: [{ path: "version.txt", line: 1, text: "1.2" }] })).toContain("does not hold");
    expect(problem({ quotes: [{ path: "version.txt", line: 9, text: "1.2.3" }] })).toContain("does not hold");
    expect(problem({ verdict: "out-of-scope", quotes: [], source: "issue", sourceQuote: "No UI." })).toBeUndefined();
    expect(problem({ verdict: "out-of-scope", quotes: [], source: "issue", sourceQuote: "the" })).toContain("its exclusion is not in issue");
  });

  it("leaves a read under the earlier result contract as it was", () => {
    const old: AcceptanceItem = { requirement: "r", verdict: "met", evidence: "f.go:1", about: "change" };
    expect(checkAcceptance([old], { digest: "d1", files, checks: CHECKS, exclusions })).toEqual({ items: [old], observe: [] });
    expect(acceptanceSummary([old])).toBe("acceptance: 1 met");
  });
});
