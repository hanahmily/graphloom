// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import { compareDrafts, comparedDraft, comparisonText } from "../src/compare.js";

const sh = promisify(execFile);
const HEAD = "c".repeat(40);

/** A synthesized draft.json: its comments and its judgment entries, each `[id, aspect, path, start, end, severity]`. */
type Row = [string, string, string, number, number, string];
const entry = ([id, aspect, p, start, end, severity]: Row) => ({ id, kind: "finding", aspects: [aspect], severity, path: p, side: "RIGHT", ...(end > start ? { startLine: start } : {}), line: end, anchored: true, body: "…" });
const draft = (comments: Row[], judgment: Row[] = [], head = HEAD) => ({ schema: "pr-review-draft-v2", head, comments: comments.map(entry), judgment: judgment.map(entry), review: { findings: [] } });

describe("comparing the drafts of K runs on one head", () => {
  // Run A and run B find the same three issues, under other ids and with slightly other ranges; B ranks one differently and puts
  // another under judgment; run C finds one of them and one of its own.
  const a = draft([["F1", "correctness", "pkg/a.go", 10, 12, "P1"], ["F2", "maintainability", "pkg/b.go", 30, 30, "P2"]], [["F3", "security", "pkg/c.go", 5, 6, "P2"]]);
  const b = draft([["F2", "correctness", "pkg/a.go", 11, 14, "P2"], ["F1", "security", "pkg/c.go", 6, 6, "P2"]], [["F3", "maintainability", "pkg/b.go", 28, 31, "P2"]]);
  const c = draft([["F1", "correctness", "pkg/a.go", 12, 12, "P1"], ["F2", "correctness", "pkg/z.go", 1, 1, "P2"]]);
  const cmp = (...ds: unknown[]) => compareDrafts(ds.map((d, k) => comparedDraft(`run${k + 1}`, d)));

  it("matches entries by aspect, file and overlapping lines, whatever their ids, and reports each issue's presence", () => {
    const r = cmp(a, b, c);
    expect(r.issues.map((x) => [x.presence, x.aspect, x.path, x.per.map((p) => p?.id ?? null)])).toEqual([
      [3, "correctness", "pkg/a.go", ["F1", "F2", "F1"]],
      [2, "maintainability", "pkg/b.go", ["F2", "F3", null]],
      [2, "security", "pkg/c.go", ["F3", "F1", null]],
      [1, "correctness", "pkg/z.go", [null, null, "F2"]],
    ]);
    expect(r.issues[0]).toMatchObject({ start: 10, end: 14 });
  });

  it("gives the Jaccard index pairwise, their mean, and over all K", () => {
    const r = cmp(a, b, c);
    expect(r.pairwise.map((p) => [p.a, p.b, p.jaccard])).toEqual([[0, 1, 1], [0, 2, 0.25], [1, 2, 0.25]]);
    expect(r.jaccardMean).toBeCloseTo(0.5);
    expect(r.jaccardAll).toBe(0.25);
  });

  it("says where priority and bucket (comment or judgment) disagree, among the issues two drafts or more have", () => {
    const r = cmp(a, b, c);
    expect(r.issues.map((x) => [x.path, x.priorityAgrees, x.bucketAgrees])).toEqual([["pkg/a.go", false, true], ["pkg/b.go", true, false], ["pkg/c.go", true, false], ["pkg/z.go", true, true]]);
    expect(r).toMatchObject({ shared: 3, priorityAgreement: { agree: 2, of: 3 }, bucketAgreement: { agree: 1, of: 3 } });
    const text = comparisonText(r);
    expect(text).toContain("3 drafts of head cccccccccccc");
    expect(text).toContain("3/3 correctness pkg/a.go:10-14 | F1 P1 comment | F2 P2 comment | F1 P1 comment | priority differs");
    expect(text).toContain("2/3 maintainability pkg/b.go:28-31 | F2 P2 comment | F3 P2 judgment | - | bucket differs");
  });

  it("never matches across aspects, files or sides, or ranges that do not overlap; two identical drafts agree in full", () => {
    const one = draft([["F1", "correctness", "pkg/a.go", 10, 12, "P1"]]);
    expect(cmp(one, draft([["F1", "security", "pkg/a.go", 10, 12, "P1"]])).jaccardAll).toBe(0);
    expect(cmp(one, draft([["F1", "correctness", "pkg/b.go", 10, 12, "P1"]])).jaccardAll).toBe(0);
    expect(cmp(one, draft([["F1", "correctness", "pkg/a.go", 13, 20, "P1"]])).jaccardAll).toBe(0);
    expect(cmp(a, a)).toMatchObject({ jaccardAll: 1, jaccardMean: 1, priorityAgreement: { agree: 3, of: 3 }, bucketAgreement: { agree: 3, of: 3 } });
    expect(cmp(draft([]), draft([]))).toMatchObject({ jaccardAll: 1, issues: [] });
  });

  it("refuses fewer than two drafts, drafts of different heads, and a file that is not a draft", () => {
    expect(() => cmp(a)).toThrow(/at least two/);
    expect(() => cmp(a, draft([], [], "d".repeat(40)))).toThrow(/different heads/);
    expect(() => comparedDraft("x.json", { schema: "other" })).toThrow(/x\.json is not a pr-review draft\.json/);
    expect(() => comparedDraft("y.json", { ...a, comments: [{ id: "F1" }] })).toThrow(/y\.json: an entry of its comments has no id, path or line/);
  });
});

describe("the compare-drafts script", () => {
  const dirs: string[] = [];
  afterAll(async () => {
    for (const d of dirs) await rm(d, { recursive: true, force: true });
  });
  const script = path.join(import.meta.dirname, "..", "scripts", "compare-drafts.mjs");

  it("prints the comparison of the files it is given, as text or JSON, from the built module", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compare-drafts-"));
    dirs.push(dir);
    const one = draft([["F1", "correctness", "pkg/a.go", 10, 12, "P1"]]);
    const two = draft([["F4", "correctness", "pkg/a.go", 12, 12, "P2"]], [["F5", "security", "pkg/c.go", 5, 5, "P2"]]);
    await writeFile(path.join(dir, "1.json"), JSON.stringify(one));
    await writeFile(path.join(dir, "2.json"), JSON.stringify(two));
    const text = await sh(process.execPath, [script, "1.json", "2.json"], { env: { ...process.env, INIT_CWD: dir } });
    expect(text.stdout).toContain("2/2 correctness pkg/a.go:10-12 | F1 P1 comment | F4 P2 comment | priority differs");
    const json = await sh(process.execPath, [script, "--json", path.join(dir, "1.json"), path.join(dir, "2.json")]);
    expect(JSON.parse(json.stdout)).toMatchObject({ schema: "pr-review-draft-comparison-v1", jaccardAll: 0.5, shared: 1 });
    await expect(sh(process.execPath, [script, path.join(dir, "1.json")])).rejects.toMatchObject({ code: 2 });
  });
});
