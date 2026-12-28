// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { emptyCite, emptyExample, exampleProblems, identifierIn, readFirstProblems, summaryWordProblem, wordCount, MAX_SUMMARY_WORDS, MAX_READ_FIRST, MAX_EXAMPLE_INPUT_CHARS, type Example } from "../src/kit/concise.js";
import { repairReporterOutput } from "../src/kit/repair.js";
import { detectStack, openPullsOf } from "../src/kit/stack.js";
import { emptyBriefing } from "../src/kit/briefing.js";
import { pullFile, type PullCommit, type PullFile } from "../src/kit/snapshot.js";
import { exampleLines, lookFirstLines, readFirstLines, stackLines } from "../src/kit/output.js";
import type { ReporterOutput } from "../src/kit/report.js";

const file = (path: string, patch: string): PullFile => pullFile({ path, status: "modified", previousPath: null, additions: 2, deletions: 1, sha: null, patch, patchOmitted: false })!;
const PATCH = "@@ -10,3 +10,4 @@\n a\n-return nil\n+return firstErr\n+// kept\n b";
const files = [file("pkg/a.go", PATCH), file("pkg/b.go", PATCH), file("docs/x.md", "@@ -1 +1,2 @@\n x\n+y")];
const cite = (path: string, start: number, end = start, side: "head" | "base" = "head") => ({ path, side, start, end, symbol: "" });
const fix = (over: Partial<Example> = {}): Example => ({ kind: "fix", label: "A batch that stores nothing", request: "Send a batch that every event fails", beforeResult: "The sender got a success reply", result: "The sender gets the first error", input: "return firstErr", before: "return nil", after: "return firstErr", cite: cite("pkg/a.go", 11), beforeCite: cite("pkg/a.go", 11, 11, "base"), ...over });
const problemsOf = (e: Example): string[] => {
  const p: string[] = [];
  exampleProblems(e, files, p);
  return p;
};

describe("the example of the summary", () => {
  it("accepts none with every field empty, and a fix whose quotes are in the lines it cites", () => {
    expect(problemsOf(emptyExample())).toEqual([]);
    expect(problemsOf(fix())).toEqual([]);
  });

  it("refuses a quote that is not in the cited lines: the example is never written by the model", () => {
    expect(problemsOf(fix({ after: "return invented" })).join(" ")).toMatch(/after is not in the lines pkg\/a.go:11-11/);
    expect(problemsOf(fix({ input: "something else" })).join(" ")).toMatch(/input is not in the lines/);
    expect(problemsOf(fix({ before: "return 7" })).join(" ")).toMatch(/before is not in the lines/);
  });

  it("wants before for a fix, none for a feature, and nothing at all for kind none", () => {
    expect(problemsOf(fix({ before: "" })).join(" ")).toMatch(/needs before/);
    expect(problemsOf(fix({ kind: "feature" })).join(" ")).toMatch(/a feature example has no before/);
    expect(problemsOf({ ...emptyExample(), label: "x" }).join(" ")).toMatch(/kind none has no text/);
  });

  it("wants the request and the results in plain words: no identifier, no assertion, no code", () => {
    expect(problemsOf(fix({ request: "Call `Write()` with a batch" })).join(" ")).toMatch(/request has a code identifier/);
    expect(problemsOf(fix({ result: "require.Equal(t, 3, got.chunks)" })).join(" ")).toMatch(/result has a code identifier/);
    expect(problemsOf(fix({ beforeResult: "returned firstErr_value" })).join(" ")).toMatch(/beforeResult has a code identifier/);
    expect(problemsOf(fix({ request: "" })).join(" ")).toMatch(/request is empty/);
    expect(problemsOf(fix({ beforeResult: "" })).join(" ")).toMatch(/needs beforeResult/);
    expect(problemsOf(fix({ kind: "feature", before: "", beforeResult: "x" })).join(" ")).toMatch(/a feature example has no beforeResult/);
    expect(problemsOf(fix({ request: Array.from({ length: 46 }, () => "w").join(" ") })).join(" ")).toMatch(/request is 46 words, more than 45/);
    expect(problemsOf({ ...emptyExample(), request: "x" }).join(" ")).toMatch(/kind none has no text/);
  });

  it("knows plain words from code", () => {
    for (const plain of ["Clients can now stream results as they are produced.", "A 10-row answer arrives as three chunks, then a closing message.", "Works over gRPC and on GitHub.", "e.g. a user sets 4.5 seconds."]) expect(identifierIn(plain), plain).toBeUndefined();
    for (const code of ["POST /api/v1/measure/data/stream", "call `foo`", "MeasureService.StreamQuery", "getRows()", "max_chunk_rows", "maxChunkRows", "https://x.y/z", "a -> b", "x = 3"]) expect(identifierIn(code), code).toBeDefined();
  });

  it("bounds each part", () => {
    expect(problemsOf(fix({ input: "x".repeat(MAX_EXAMPLE_INPUT_CHARS + 1) })).join(" ")).toMatch(/input is 401 characters, more than 400/);
  });

  it("refuses a cite that names no file of the pull request", () => {
    expect(problemsOf(fix({ cite: cite("pkg/zzz.go", 11) })).length).toBeGreaterThan(0);
  });
});

describe("the files to read first", () => {
  const check = (list: Array<{ path: string; why: string }>): string[] => {
    const p: string[] = [];
    readFirstProblems(list, files, p);
    return p;
  };
  it("wants three files of the pull request, once each, one line each", () => {
    expect(check([{ path: "pkg/a.go", why: "the fix" }, { path: "pkg/b.go", why: "its caller" }, { path: "docs/x.md", why: "the doc" }])).toEqual([]);
    expect(check([{ path: "pkg/a.go", why: "the fix" }]).join(" ")).toMatch(/name 3/);
    expect(check([{ path: "pkg/a.go", why: "a" }, { path: "pkg/a.go", why: "b" }, { path: "docs/x.md", why: "c" }]).join(" ")).toMatch(/appears twice/);
    expect(check([{ path: "pkg/q.go", why: "a" }, { path: "pkg/a.go", why: "b" }, { path: "docs/x.md", why: "c" }]).join(" ")).toMatch(/not a file of the pull request/);
    expect(check([{ path: "pkg/a.go", why: "a\nb" }, { path: "pkg/b.go", why: "c" }, { path: "docs/x.md", why: "d" }]).join(" ")).toMatch(/line break/);
    expect(check(Array.from({ length: MAX_READ_FIRST + 1 }, (_, i) => ({ path: `pkg/${i}.go`, why: "w" }))).join(" ")).toMatch(/more than 3/);
  });
});

describe("the word budget of the summary", () => {
  it("counts the purpose and the overview together", () => {
    const words = (n: number): string => Array.from({ length: n }, () => "w").join(" ");
    expect(wordCount(words(5))).toBe(5);
    expect(summaryWordProblem(words(60), words(60))).toBeUndefined();
    expect(summaryWordProblem("Clients stream results.", "It now uses `StreamQuery`.")).toMatch(/code identifier/);
    expect(summaryWordProblem(words(60), words(61))).toMatch(new RegExp(`more than ${MAX_SUMMARY_WORDS}`));
  });
});

describe("code repair of the concise fields", () => {
  const base = (over: Partial<ReporterOutput> = {}): ReporterOutput => ({
    purpose: { text: "Reports a failed batch.", source: "inferred", quote: "" },
    overview: Array.from({ length: 8 }, (_, i) => `Sentence ${i} has a handful of plain words in it for the count.`).join(" "),
    sections: [],
    notes: [],
    ...emptyBriefing(),
    example: emptyExample(),
    readFirst: [],
    terms: [],
    ...over,
  });
  it("cuts the overview to the word budget, the example to its bounds, and readFirst to three", () => {
    const o = base({
      example: fix({ input: "return firstErr" }),
      readFirst: ["pkg/a.go", "pkg/b.go", "docs/x.md", "img.png"].map((path) => ({ path, why: "line one\nline two" })),
    });
    const { output, repairs } = repairReporterOutput(o, { files });
    expect(wordCount(`${output.purpose.text} ${output.overview}`)).toBeLessThanOrEqual(MAX_SUMMARY_WORDS);
    expect(output.readFirst).toHaveLength(3);
    expect(output.readFirst.every((r) => !r.why.includes("\n"))).toBe(true);
    expect(repairs.length).toBeGreaterThan(0);
  });
  it("clears inherited when the pull request is not stacked", () => {
    const o = base({ whatsNew: [{ text: "t", cites: [], title: "T", overview: "O.", coreFiles: [], feature: "", inherited: true }] });
    expect(repairReporterOutput(o, { files }).output.whatsNew[0]!.inherited).toBe(false);
    expect(repairReporterOutput(o, { files, stacked: true }).output.whatsNew[0]!.inherited).toBe(true);
  });
});

describe("stacked pull requests", () => {
  const sha = (c: string): string => c.repeat(40);
  const commit = (c: string): PullCommit => ({ sha: sha(c), message: `commit ${c}` }) as unknown as PullCommit;
  const commits = ["1", "2", "3", "4"].map(commit);
  const open = openPullsOf([
    { number: 1555, title: "design doc", head: { sha: sha("2") } },
    { number: 1500, title: "older", head: { sha: sha("9") } },
    { number: 1556, title: "this", head: { sha: sha("4") } },
    { number: 1, title: "bad", head: { sha: "x" } },
  ]);
  it("reads the open pull requests, dropping an entry with no usable head", () => {
    expect(open.map((o) => o.number)).toEqual([1555, 1500, 1556]);
  });
  it("finds the pull request whose head this one carries, and splits the commits", () => {
    expect(detectStack({ number: 1556, head: sha("4") }, commits, open)).toEqual({ number: 1555, title: "design doc", headSha: sha("2"), inherited: 2, own: 2 });
  });
  it("is none when no other head is among the commits, or when the other head is this head", () => {
    expect(detectStack({ number: 1556, head: sha("4") }, commits, [open[1]!])).toBeUndefined();
    expect(detectStack({ number: 7, head: sha("4") }, commits, [{ number: 8, title: "same", headSha: sha("4") }])).toBeUndefined();
  });
  it("prefers the deepest pull request when several are carried", () => {
    const more = [...open, { number: 1499, title: "deeper", headSha: sha("3") }];
    expect(detectStack({ number: 1556, head: sha("4") }, commits, more)?.number).toBe(1499);
  });
});

describe("the concise review.md briefing", () => {
  it("states the stack, the example, the files to read and the top three spots, in a few lines", () => {
    expect(stackLines(undefined)).toEqual([]);
    expect(stackLines({ number: 1555, title: "design doc", headSha: "a", inherited: 2, own: 1 }).join("\n")).toMatch(/Stacked on #1555.*2 commits are carried from it, 1 is/);
    expect(exampleLines(emptyExample())).toEqual([]);
    expect(exampleLines(fix()).join("\n")).toMatch(/return nil[\s\S]*return firstErr/);
    expect(readFirstLines([{ path: "pkg/a.go", why: "the fix" }]).join("\n")).toContain("`pkg/a.go`: the fix");
    const risk = (t: string) => ({ text: t, cites: [cite("pkg/a.go", 11)] });
    const b = { ...emptyBriefing(), check: { ...emptyBriefing().check, risks: [risk("r1"), risk("r2"), risk("r3"), risk("r4")], compatibility: [risk("c1")] } };
    const lines = lookFirstLines(b as never);
    expect(lines.filter((l) => l.startsWith("- "))).toHaveLength(3);
  });
  it("keeps emptyCite empty", () => {
    expect(emptyCite().path).toBe("");
  });
});
