// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { EvidenceRecord } from "@graphloom/sdk";
import { describe, expect, it } from "vitest";
import { createIssue, emptyIssueTable, findingLedger, issueFileJson, issueMarkdown, MAX_READ_BYTES, MAX_SWEEP_PASSES, passYields, roundSummary, writtenIssues } from "../src/index.js";

const SUMMARY = { total_files: 1, reviewed_files: 1, skipped: [] };
const QUOTE = { path: "a.go", line: 7, text: "s.wait(ctx)" };
const RESOLVED = (ids: string[]) => Object.fromEntries(ids.map((id) => [id, "resolved"]));
const STILL = (ids: string[]) => Object.fromEntries(ids.map((id) => [id, "still_present"]));

/** A run's evidence, one record per call, as the controller keeps it. */
function run() {
  const evidence: EvidenceRecord[] = [];
  const add = (purpose: string, digest: string, output: unknown, status = "completed") => {
    const n = evidence.length + 1;
    evidence.push({
      ref: `ev-${n}`, kind: "other", generation: 1, candidateDigest: digest,
      payload: { codingAgent: { status, output }, producer: { operationId: `op-${n}`, stageId: "review", purpose, readOnly: true, kind: "agent", executorId: "graphloom.coding-agent/run" } },
    });
  };
  let line = 0;
  return {
    evidence,
    finding: (category: string | undefined, severity = "high") => ({ path: "a.go", start_line: (line += 10), end_line: line, severity, content: `problem at ${line}`, ...(category !== undefined ? { category } : {}) }),
    pass: (digest: string, comments: Array<Record<string, unknown>> = [], statuses: Record<string, string> = {}, status?: string) =>
      add("review", digest, { comments, prior: Object.entries(statuses).map(([finding, s]) => ({ finding, status: s, reason: s })), summary: SUMMARY }, status),
    verify: (digest: string, verdicts: Record<string, string>) => add("diagnostic", digest, { verdicts: Object.entries(verdicts).map(([finding, verdict]) => ({ finding, verdict, reason: verdict, quotes: [QUOTE] })) }),
    file: (digest: string) => evidence.push({ ref: `ev-${evidence.length + 1}`, kind: "file", generation: 1, candidateDigest: digest, payload: { path: "a.go", bytes: `${"\n".repeat(6)}${QUOTE.text}\n` } }),
  };
}

describe("yield per review pass", () => {
  it("counts each pass's new findings by kind and by the verifier's verdict, apart from the known ones it saw again", () => {
    const r = run();
    r.pass("d1", [r.finding("bug"), r.finding("test"), r.finding("security")]);
    r.verify("d1", { F1: "confirmed", F2: "uncertain", F3: "refuted" });
    r.file("d1");
    r.pass("d1", [r.finding("bug")], STILL(["F1", "F2"]));
    // F2, uncertain, is judged again on the same change: the later verdict is the one that counts for the pass that raised it.
    r.verify("d1", { F2: "confirmed", F4: "confirmed" });
    r.pass("d1", [], STILL(["F1", "F2", "F4"]));
    const ledger = findingLedger(r.evidence);
    const yields = passYields(ledger);
    // The verifier's two runs are no passes.
    expect(yields).toHaveLength(3);
    expect(yields[0]).toEqual({
      round: 1, candidate: "d1", aspect: "correctness", pass: 1, kind: "discovery", usable: true,
      new: { bug: 1, test: 1, other: 1 }, verdicts: { confirmed: 2, uncertain: 0, refuted: 1, none: 0 }, reopened: 0, stillPresent: 0,
    });
    expect(yields[1]).toMatchObject({ pass: 2, new: { bug: 1, test: 0, other: 0 }, verdicts: { confirmed: 1 }, reopened: 0, stillPresent: 2 });
    expect(yields[1]!.end).toBeUndefined();
    expect(yields[2]).toMatchObject({ pass: 3, new: { bug: 0, test: 0, other: 0 }, stillPresent: 3, end: "dry" });
    expect(roundSummary(ledger, "d1", ledger.passes)).toMatch(
      /; by pass: correctness #1 3 new \(1 bug, 1 test request, 1 other; 2 confirmed, 1 refuted\), #2 1 new \(1 bug; 1 confirmed\), 2 still present, #3 0 new, 3 still present, ended dry$/,
    );
  });

  it("says whether a sweep ended dry or at the pass limit", () => {
    const sweep = (last: string) => {
      const r = run();
      for (let n = 1; n <= MAX_SWEEP_PASSES; n += 1) {
        r.pass("d1", [r.finding("bug")], STILL(Array.from({ length: n - 1 }, (_, i) => `F${i + 1}`)));
        r.file("d1");
        r.verify("d1", { [`F${n}`]: n === MAX_SWEEP_PASSES ? last : "confirmed" });
      }
      return findingLedger(r.evidence);
    };
    const capped = sweep("confirmed");
    expect(passYields(capped).map((y) => y.end)).toEqual([undefined, undefined, undefined, "limit"]);
    expect(roundSummary(capped, "d1", capped.passes)).toContain("#4 1 new (1 bug; 1 confirmed), 3 still present, stopped at the 4-pass limit");
    // The last allowed pass raised only what the verifier refuted: dry, as the graph's own rule has it.
    expect(passYields(sweep("refuted")).at(-1)).toMatchObject({ pass: 4, new: { bug: 1 }, verdicts: { refuted: 1 }, end: "dry" });
  });

  it("keeps a sweep open while its last finding waits for the verifier, and counts that finding as not judged", () => {
    const r = run();
    r.pass("d1", [r.finding("bug")]);
    const [y] = passYields(findingLedger(r.evidence));
    expect(y).toMatchObject({ verdicts: { confirmed: 0, none: 1 } });
    expect(y!.end).toBeUndefined();
  });

  it("counts a fix that did not hold as reopened, never as new", () => {
    const r = run();
    const f = r.finding("bug");
    r.pass("d1", [f]);
    r.verify("d1", { F1: "confirmed" });
    r.pass("d2", [], RESOLVED(["F1"]));
    r.pass("d3", [{ ...f, finding: "F1" }]);
    r.verify("d3", { F1: "refuted" });
    const yields = passYields(findingLedger(r.evidence));
    expect(yields.map((y) => [y.round, y.new.bug, y.reopened, y.stillPresent])).toEqual([[1, 1, 0, 0], [2, 0, 0, 0], [3, 0, 1, 0]]);
    // The verdict on the regression is not the verdict on the discovery.
    expect(yields[0]!.verdicts).toEqual({ confirmed: 1, uncertain: 0, refuted: 0, none: 0 });
  });

  it("counts an issue the fixer marked fixed and the reviewer still sees as reopened", () => {
    const r = run();
    r.pass("d1", [r.finding("bug"), r.finding("bug")]);
    r.verify("d1", { F1: "confirmed", F2: "confirmed" });
    const command = (id: string, argv: string[], more: object) => r.evidence.push({ ref: `ev-${r.evidence.length + 1}`, kind: "command", generation: 1, candidateDigest: "d2", payload: { command: { id, argv, exitCode: 0, ...more } } } as EvidenceRecord);
    const json = issueFileJson(findingLedger(r.evidence).issues, { passes: passYields(findingLedger(r.evidence)) });
    command("issues-write", ["sh", "-c", "", "issues-write", "1", json], { stdoutTail: "written\n" });
    const file = JSON.parse(json) as { issues: Array<{ status: string; history: unknown[] }> };
    file.issues[0]!.status = "fixed";
    file.issues[0]!.history.push({ actor: "fixer", from: "open", to: "fixed", note: "a.go:10" });
    command("issues-read", ["sh"], { stdoutTail: "present\n", report: { text: JSON.stringify(file), truncated: false } });
    r.pass("d2", [], STILL(["F1", "F2"]));
    const ledger = findingLedger(r.evidence);
    // The extra list in the file is not an edit of an issue.
    expect(ledger.issues.rejections).toEqual([]);
    expect(passYields(ledger).at(-1)).toMatchObject({ new: { bug: 0 }, reopened: 1, stillPresent: 1 });
  });

  it("never counts a verify-only pass as discovery, whatever it raises", () => {
    const r = run();
    for (const d of ["d1", "d2", "d3"]) r.pass(d);
    r.pass("d4", [r.finding("bug")]);
    const ledger = findingLedger(r.evidence);
    expect(ledger.followUps).toHaveLength(1);
    const last = passYields(ledger).at(-1)!;
    expect(last).toMatchObject({ round: 4, aspect: "all", kind: "verification", new: { bug: 0, test: 0, other: 0 } });
    expect(last.end).toBeUndefined();
    expect(roundSummary(ledger, "d4", [ledger.passes.at(-1)!])).toMatch(/; by pass: verification #1 nothing open$/);
  });

  it("credits a medium comment tracked once its round passed to the pass that made it", () => {
    const r = run();
    r.pass("d1", [r.finding("documentation", "medium")]);
    r.pass("d1");
    r.pass("d1");
    const before = passYields(findingLedger(r.evidence))[0]!;
    expect(before).toMatchObject({ new: { other: 1 }, verdicts: { none: 1 }, end: "dry" });
    r.verify("d1", { F1: "confirmed" });
    expect(passYields(findingLedger(r.evidence))[0]).toMatchObject({ new: { other: 1 }, verdicts: { confirmed: 1, none: 0 }, end: "dry" });
  });

  it("summarises a pass that did not finish, and evidence whose comments carry no category", () => {
    const r = run();
    r.pass("d1", [], {}, "failed");
    r.pass("d1", [r.finding(undefined)]);
    expect(passYields(findingLedger(r.evidence))).toMatchObject([{ usable: false, pass: 1 }, { usable: true, pass: 2, new: { bug: 0, test: 0, other: 1 } }]);
  });
});

describe("the yield in the issues file", () => {
  const passes = (n: number) => {
    const r = run();
    for (let i = 1; i <= n; i += 1) r.pass(`d${i}`);
    return passYields(findingLedger(r.evidence));
  };
  const table = (n: number, text: string) => {
    const t = emptyIssueTable();
    for (let i = 1; i <= n; i += 1) {
      createIssue(t, { id: `F${i}`, comment: { path: `${text.slice(0, 200)}.go`, start_line: 1, end_line: 1, severity: "high", content: text } }, { status: "open", actor: "verifier", note: text, raisedIn: 1, ctx: { round: 1, digest: "d1", ref: "ev-1" } });
    }
    return t;
  };

  it("is a list a script reads and a table an operator reads, and changes nothing without passes", () => {
    const t = table(1, "leak");
    const list = passes(4);
    const json = issueFileJson(t, { round: 4, phase: "verify-only", passes: list });
    expect((JSON.parse(json) as { reviewPasses: unknown }).reviewPasses).toEqual(list);
    expect(writtenIssues(json)!.size).toBe(1);
    expect(JSON.parse(issueFileJson(t, { round: 4, phase: "verify-only" }))).not.toHaveProperty("reviewPasses");
    const md = issueMarkdown(t, { passes: list });
    expect(md).toContain("| 1 | d1 | correctness 1 | 0 / 0 / 0 |  | 0 | 0 | ended dry |");
    expect(md).toContain("| 4 | d4 | all 1 | verification only |  | 0 | 0 |  |");
    expect(issueMarkdown(t)).not.toContain("Review passes");
  });

  it("stays small enough to read back: issue texts are cut first, and the list is left out rather than an issue", () => {
    const list = passes(60);
    const cut = issueFileJson(table(40, "x".repeat(3_000)), { passes: list });
    expect(Buffer.byteLength(cut)).toBeLessThan(MAX_READ_BYTES);
    expect((JSON.parse(cut) as { reviewPasses: unknown[] }).reviewPasses).toHaveLength(60);
    const full = issueFileJson(table(70, "x".repeat(3_000)), { passes: list });
    expect(JSON.parse(full)).not.toHaveProperty("reviewPasses");
    expect((JSON.parse(full) as { issues: unknown[] }).issues).toHaveLength(70);
    expect(Buffer.byteLength(full)).toBeLessThan(MAX_READ_BYTES);
  });
});
