// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { rm } from "node:fs/promises";
import { afterAll, describe, expect, it } from "vitest";
import { LedgerRepo, withLedger, type LedgerState } from "./ledgerrepo.js";
import { aspectPrior } from "../src/priorreview.js";
import { registryOf, type PriorItem, type PriorRegistry } from "../src/prior.js";
import { passReply, verifyReply } from "../src/rehearsal-review.js";

import { REVIEW_SCHEMA_NAME, VERIFY_SCHEMA_NAME } from "../src/review.js";
import { recordedAspect } from "../src/reviewdraft.js";
import { reviewLedgerJson, type DraftedFinding } from "../src/reviewledger.js";
import { findingMarker } from "../src/publish.js";
import type { LeadEntry } from "../src/kit/leads.js";
import { parsePatch } from "../src/kit/patch.js";
import type { PullFile } from "../src/kit/snapshot.js";
import { scenarioWith, simulate, type Simulation } from "./support.js";

const stopOf = (s: Simulation) => (s.final.action.type === "stop" ? s.final.action.stop : undefined);
const WITHHELD = [{ id: "graphloom.github/create-pull-review", effect: "write" as const, effectGranted: false }];
const PATH = "pkg/schema/ttl.go";
const HEAD1 = "1".repeat(40);
const HEAD2 = "2".repeat(40);

/** The reviewers' scripted replies: the aspects' passes in order (correctness, maintainability, security), and the verifiers'. */
const reviewers = (review: Array<Parameters<typeof passReply>>, verify: Array<ReturnType<typeof verifyReply>> = [], commands: Record<string, { exitCode: number; stdout?: string }> = {}) => (s: ReturnType<typeof scenarioWith>): void => {
  // The maintainability reviewer's first pass (the second reply) judges every lead it is given: none is an issue here.
  const given = (s.results[REVIEW_SCHEMA_NAME]![2]!.output as { leads: LeadEntry[] }).leads.map((l) => ({ ...l, status: "not-an-issue" as const, comment: -1, reason: "not an issue in this change" }));
  s.results[REVIEW_SCHEMA_NAME] = review.map((a, k) => (k === 1 ? passReply(a[0], a[1], a[2], given) : passReply(...a)));
  s.results[VERIFY_SCHEMA_NAME] = verify;
  Object.assign(s.commands!, commands);
};
const onLedger = (at: Pick<LedgerState, "reads">, change: (s: ReturnType<typeof scenarioWith>) => void) =>
  scenarioWith("review-layer", (s) => {
    withLedger(s, at);
    change(s);
  });
const aspectOf = (s: Simulation, aspect: "correctness" | "maintainability" | "security") => {
  const r = recordedAspect(s.evidence, aspect);
  if (r.state !== "read") throw new Error(`${aspect} was not recorded`);
  return r.value;
};
const finding = (l: LedgerState, id: string) => l.review!.findings.find((f) => f.id === id);

// The review-layer scenario's findings: correctness raises F1 (the 'w' case, P1 behavioral with no test: unproven, so under "Needs your
// judgment") and F2 (refuted: dismissed); maintainability raises F3 (non-behavioral P2: a comment).
const F1_AGAIN = { path: PATH, start_line: 26, end_line: 30, severity: "P0", content: "The 'w' case never runs: 7w is refused." };
const F2_AGAIN = { path: PATH, start_line: 34, end_line: 34, severity: "P2", content: "A bare number is accepted as hours." };
const F3_AGAIN = { path: PATH, start_line: 14, end_line: 16, aspect: "maintainability", kind: "non-behavioral", severity: "P0", content: "The loop that adds 0+1+2 to n is dead code." };
const NEW = { path: PATH, start_line: 20, end_line: 22, aspect: "maintainability", kind: "non-behavioral", severity: "P2", content: "The unit switch repeats the hour arithmetic for each case; name it once." };

describe("a draft that was never posted is carried to the next run (design §9.1, §9.3)", () => {
  const dirs: string[] = [];
  afterAll(async () => {
    for (const d of dirs) await rm(d, { recursive: true, force: true });
  });
  const state: { repo?: LedgerRepo; l1?: LedgerState } = {};

  it("run 1 stops with posting not enabled; its Draft write records every finding: drafted (comment and judgment) and withdrawn", async () => {
    state.repo = await new LedgerRepo().init(dirs, "pr-review-carry-");
    const a = simulate({ scenario: scenarioWith("review-layer", () => undefined), executors: WITHHELD, maxSteps: 800 });
    expect(stopOf(a)).toMatchObject({ reason: "posting not enabled" });
    expect(a.github.creates).toEqual([]);
    const l = await state.repo.advance(a, HEAD1);
    state.l1 = l;
    expect(l.review!.heads).toEqual([expect.objectContaining({ sha: HEAD1, context: { source: "prelude" } })]);
    expect(l.review!.heads[0]).not.toHaveProperty("reviewId");
    expect(finding(l, "F1")).toMatchObject({ head: HEAD1, state: "drafted", bucket: "judgment", aspect: "correctness", declared: "correctness", kind: "behavioral", severity: "P2", proof: { state: "unproven" }, proofHead: HEAD1, key: expect.stringMatching(/^correctness\|pkg\/schema\/ttl\.go\|/), anchorText: expect.any(String), history: [{ head: HEAD1, status: "drafted" }] });
    expect(finding(l, "F2")).toMatchObject({ state: "withdrawn", aspect: "correctness", history: [{ head: HEAD1, status: "withdrawn" }] });
    expect(finding(l, "F2")).not.toHaveProperty("severity");
    expect(finding(l, "F3")).toMatchObject({ state: "drafted", bucket: "comment", aspect: "maintainability", kind: "non-behavioral", severity: "P2", text: expect.stringContaining("0+1+2"), history: [{ head: HEAD1, status: "drafted" }] });
    expect(finding(l, "F3")).not.toHaveProperty("github");
    // The ids stay reserved: a later run numbers on after them.
    const registry = registryOf({ schema: "graphloom-pr-ledger-v2", review: l.review });
    expect(registry.nextF).toBe(4);
    expect(registry.items.map((i) => [i.id, i.status])).toEqual([["F1", "drafted"], ["F2", "withdrawn"], ["F3", "drafted"]]);
  });

  it("run 2 re-checks the drafted findings in their aspects' first passes, drops the comments over them, and posts the one that still holds as a new comment", async () => {
    const c = simulate({
      scenario: onLedger(
        state.l1!,
        reviewers(
          [
            [1, [F1_AGAIN, F2_AGAIN], [{ finding: "F1", status: "still_present" }]],
            [1, [F3_AGAIN, NEW], [{ finding: "F3", status: "still_present" }]],
            [1, []],
            [1, []],
          ],
          [
            verifyReply([{ finding: "F1", verdict: "confirmed", witness: `${PATH}:28`, reason: "7w is still refused" }]),
            verifyReply([
              { finding: "F3", verdict: "confirmed", kind: "non-behavioral", witness: `${PATH}:14`, reason: "the loop is still there", fixes: false },
              { finding: "F4", verdict: "confirmed", kind: "non-behavioral", witness: `${PATH}:20`, reason: "the arithmetic is repeated", fixes: false },
            ]),
          ],
        ),
      ),
      maxSteps: 800,
    });
    expect(stopOf(c)).toMatchObject({ reason: "complete" });
    // The first passes were given F1 and F3 as drafted findings; the comments over them, and over the withdrawn F2, were dropped.
    const asked = c.jobs.filter((j) => j.instruction.startsWith("Review the")).map((j) => (j.input as { assignment: string }).assignment).join("\n");
    expect(asked).toContain("raised or drafted and the author has had a chance to fix");
    expect(asked).toMatch(/F1 \[behavioral, P2\] pkg\/schema\/ttl\.go:26-30 \(head\) \(drafted by an earlier review and not posted\)/);
    expect(aspectOf(c, "correctness")).toMatchObject({ findings: [], passes: [{ raised: [], suppressed: 2 }], carried: [{ id: "F1", state: "confirmed", carried: { head: HEAD1 } }] });
    expect(aspectOf(c, "correctness").prior).toBeUndefined();
    expect(aspectOf(c, "maintainability")).toMatchObject({ findings: [{ id: "F4", state: "confirmed" }], passes: [{ raised: ["F4"], suppressed: 1 }, { raised: [] }], carried: [{ id: "F3", state: "confirmed", distinct: false }] });
    // F3 still holds: it is posted now, as a new comment under its id, at its final priority; F1 is still for the maintainer's judgment.
    const body = String(c.github.creates[0]!.body);
    expect(body.split("\n")[0]).toBe("Changes requested: 2 open");
    expect(body).not.toContain("Earlier items");
    const comments = c.github.creates[0]!.comments as Array<{ body: string }>;
    expect(comments.map((x) => x.body.match(/graphloom-finding: (F\d+)/)?.[1]).sort()).toEqual(["F3", "F4"]);
    expect(comments.find((x) => x.body.includes(findingMarker("F3")))!.body).toMatch(/^\*\*\[P2\] minor\*\*/);
    expect(comments.find((x) => x.body.includes(findingMarker("F3")))!.body).not.toContain("Still open");
    expect([body, ...comments.map((x) => x.body)].join("\n")).not.toContain(findingMarker("F1"));
    expect(c.receipts.filter((r) => !r.valid).map((r) => r.requirementId)).toEqual([]);
    // Publish makes the posted ones open, first posted on this head; the judgment one stays drafted.
    const l = await state.repo!.advance(c, HEAD2);
    expect(finding(l, "F3")).toMatchObject({ head: HEAD2, state: "open", github: { head: HEAD2, inline: true }, history: [{ head: HEAD1, status: "drafted" }, { head: HEAD2, status: "open" }] });
    expect(finding(l, "F3")).not.toHaveProperty("bucket");
    expect(finding(l, "F3")).not.toHaveProperty("proof");
    expect(finding(l, "F4")).toMatchObject({ head: HEAD2, state: "open" });
    expect(finding(l, "F1")).toMatchObject({ head: HEAD1, state: "drafted", bucket: "judgment", history: [{ head: HEAD1, status: "drafted" }, { head: HEAD2, status: "drafted" }] });
    expect(finding(l, "F1")).not.toHaveProperty("github");
    expect(finding(l, "F2")).toMatchObject({ state: "withdrawn" });
    expect(l.review!.heads.find((h) => h.sha === HEAD2)).toMatchObject({ verdict: "changes-requested", open: 2 });
  });

  it("run 2, otherwise: a drafted finding the reviewer finds gone or the verifier refutes is recorded withdrawn, and never raised again", async () => {
    const refuted = verifyReply([{ finding: "F3", verdict: "refuted", quotes: [{ path: PATH, line: 15, text: "for k := 0; k < 3; k++ {" }], reason: "the loop bounds the trailing check" }]);
    const c = simulate({
      scenario: onLedger(state.l1!, reviewers([[1, [], [{ finding: "F1", status: "fixed", reason: "the 'w' case is reachable" }]], [1, [], [{ finding: "F3", status: "still_present" }]], [1, []]], [refuted], { "rvq-maintainability-1-1": { exitCode: 0, stdout: "1 ok\nchecked 1\n" } })),
      executors: WITHHELD,
      maxSteps: 800,
    });
    expect(stopOf(c)).toMatchObject({ reason: "posting not enabled" });
    expect(aspectOf(c, "correctness").carried).toMatchObject([{ id: "F1", state: "dismissed", notes: [expect.stringMatching(/^drafted on 1111111/), expect.stringMatching(/^the reviewer found it no longer present: /)] }]);
    expect(aspectOf(c, "maintainability").carried).toMatchObject([{ id: "F3", state: "dismissed", verdict: { verdict: "refuted" } }]);
    expect(c.receipts.filter((r) => !r.valid).map((r) => r.requirementId)).toEqual([]);
    const repo = await new LedgerRepo().init(dirs, "pr-review-carry-b-");
    // The same ledger run 1 left, in a repository of its own, then this run's Draft write on it.
    await repo.advance(simulate({ scenario: scenarioWith("review-layer", () => undefined), executors: WITHHELD, maxSteps: 800 }), HEAD1);
    const l = await repo.advance(c, HEAD2);
    expect(finding(l, "F1")).toMatchObject({ head: HEAD1, state: "withdrawn", history: [{ head: HEAD1, status: "drafted" }, { head: HEAD2, status: "withdrawn" }] });
    expect(finding(l, "F1")).not.toHaveProperty("severity");
    expect(finding(l, "F3")).toMatchObject({ state: "withdrawn" });
    // A later run drops a comment over either place before verification.
    const d = simulate({ scenario: onLedger(l, reviewers([[1, [F1_AGAIN]], [1, [F3_AGAIN]], [1, []]])), executors: WITHHELD, maxSteps: 800 });
    expect(d.jobs.filter((j) => j.instruction.startsWith("Verify")).length).toBe(0);
    expect(aspectOf(d, "correctness")).toMatchObject({ findings: [], passes: [{ raised: [], suppressed: 1 }] });
    expect(aspectOf(d, "maintainability")).toMatchObject({ findings: [], passes: [{ raised: [], suppressed: 1 }] });
    expect(aspectOf(d, "correctness").carried).toBeUndefined();
  });
});

describe("a finding's id follows its place, not the order the reviewer listed it in (design §9.1)", () => {
  it("numbers the same findings the same way whatever order a pass lists them in", () => {
    const ids = (order: "as-is" | "reversed") =>
      simulate({
        scenario: scenarioWith("review-layer", (s) => {
          const out = s.results[REVIEW_SCHEMA_NAME]![0]!.output as { comments: unknown[] };
          if (order === "reversed") out.comments.reverse();
        }),
        executors: WITHHELD,
        maxSteps: 800,
      });
    const a = ids("as-is");
    const b = ids("reversed");
    const placed = (s: Simulation) => aspectOf(s, "correctness").findings.map((f) => [f.id, f.startLine, f.state]);
    expect(placed(a)).toEqual([["F1", 26, "confirmed"], ["F2", 34, "dismissed"]]);
    expect(placed(b)).toEqual(placed(a));
  });
});

describe("the registry and the sweeps read a drafted finding", () => {
  const patch = "@@ -0,0 +1,3 @@\n+a\n+the anchor\n+c";
  const file = (path: string): PullFile => ({ path, status: "added", previousPath: null, additions: 3, deletions: 0, patch, patchOmitted: false, parsed: parsePatch(patch) });
  const drafted = (id: string, over: Record<string, unknown> = {}) => ({ head: "a".repeat(40), id, origin: "round2", key: `correctness|pkg/a.go|${id}`, state: "drafted", path: "pkg/a.go", line: 2, endLine: 2, side: "RIGHT", aspect: "correctness", kind: "behavioral", severity: "P2", anchorText: "the anchor", text: "The anchor is wrong.", bucket: "judgment", proof: { state: "unproven", reason: "no test" }, proofHead: "a".repeat(40), declared: "security", history: [{ head: "a".repeat(40), status: "drafted" }], ...over });

  it("reads a section written before 1.2.0 as it was (no drafted finding), and a drafted one with what its draft recorded", () => {
    const old = { schema: "graphloom-pr-ledger-v2", review: { schema: "pr-review-ledger-v1", heads: [], findings: [{ head: "a".repeat(40), id: "F2", origin: "round2", key: "k", state: "open", path: "pkg/a.go", line: 2, text: "**[P1] major** · correctness\n\nx", severity: "P0", github: { reviewId: 1, commentId: 2, inline: true }, history: [] }] } };
    expect(registryOf(old)).toMatchObject({ nextF: 3, items: [{ id: "F2", status: "open", severity: "P1" }] });
    expect(registryOf(old).items[0]).not.toHaveProperty("drafted");
    const now = registryOf({ schema: "graphloom-pr-ledger-v2", review: { schema: "pr-review-ledger-v1", heads: [], findings: [...old.review.findings, drafted("F7")] } });
    expect(now.nextF).toBe(8);
    expect(now.items[1]).toMatchObject({ id: "F7", status: "drafted", severity: "P2", drafted: { bucket: "judgment", proof: { state: "unproven" }, declared: "security" } });
  });

  it("gives a drafted finding to its own aspect's first pass, suppresses its place for the others, and leaves one it cannot judge as it is", () => {
    const registry = registryOf({ schema: "graphloom-pr-ledger-v2", review: { schema: "pr-review-ledger-v1", heads: [], findings: [drafted("F1"), drafted("F2", { path: "pkg/gone.go" }), drafted("F3", { path: "pkg/out.go" })] } });
    const files = [file("pkg/a.go"), file("pkg/out.go")];
    const own = aspectPrior(registry, "correctness", files, new Set(["pkg/a.go"]));
    expect(own.given).toMatchObject([{ id: "F1", startLine: 2, outdated: false, severity: "P2", drafted: { head: "a".repeat(40), aspect: "security", proof: { state: "unproven" } } }]);
    // Never raised, so nothing is settled for the ones it cannot judge: they stay drafted.
    expect(own.settled).toEqual([]);
    expect(own.suppress).toEqual(expect.arrayContaining([{ path: "pkg/a.go", side: "RIGHT", start: 2, end: 2 }, { path: "pkg/out.go", side: "RIGHT", start: 2, end: 2 }]));
    const other = aspectPrior(registry, "maintainability", files, new Set(["pkg/a.go"]));
    expect(other.given).toEqual([]);
    expect(other.suppress).toContainEqual({ path: "pkg/a.go", side: "RIGHT", start: 2, end: 2 });
  });

  it("covers a drafted finding linked into an entry that was posted: it only suppresses its place, and is re-judged when that entry was not posted either", () => {
    const posted = { id: "F1", origin: "round2", state: "open", path: "pkg/a.go", line: 2, aspect: "security", text: "posted", history: [] };
    const linked = drafted("F2", { linkedTo: "F1" });
    const covered = aspectPrior(registryOf({ schema: "graphloom-pr-ledger-v2", review: { findings: [posted, linked] } }), "correctness", [file("pkg/a.go")], new Set(["pkg/a.go"]));
    expect(covered.given).toEqual([]);
    expect(covered.suppress).toContainEqual({ path: "pkg/a.go", side: "RIGHT", start: 2, end: 2 });
    const both = aspectPrior(registryOf({ schema: "graphloom-pr-ledger-v2", review: { findings: [drafted("F1", { aspect: "security" }), linked] } }), "correctness", [file("pkg/a.go")], new Set(["pkg/a.go"]));
    expect(both.given.map((g) => g.id)).toEqual(["F2"]);
  });

  it("records a linked finding with the entry it is linked into, and a proven one with its test", async () => {
    const { draftedFindings } = await import("../src/reviewledger.js");
    const repro = { dir: "pkg", name: "TestX", text: "package pkg", expect: "assertion" as const, oracle: "the docs" };
    const proof = { state: "proven" as const, record: { language: "go" as const, dir: "pkg", name: "TestX", expect: "assertion" as const, sha256: "s", runs: ["failed", "failed"] } };
    const f = (id: string, aspect: string, over: Record<string, unknown> = {}) => ({ id, aspect, raisedBy: aspect, pass: 1, path: "pkg/a.go", side: "RIGHT", startLine: 2, endLine: 2, severity: "P1", kind: "behavioral", content: `claim ${id}`, suggestion: "", evidence: "", distinct: false, state: "confirmed", reaffirmed: [], notes: [], ...over });
    const entry = { id: "F1", kind: "finding", aspects: ["correctness", "security"], severity: "P1", path: "pkg/a.go", side: "RIGHT", line: 2, anchored: true, body: "b", linked: ["F2"] };
    const draft = { head: "h".repeat(40), comments: [entry], judgment: [], review: { findings: [f("F1", "correctness", { proof, repro }), f("F2", "security")] } } as never;
    const out = draftedFindings(draft, [file("pkg/a.go")]);
    expect(out[0]).toMatchObject({ id: "F1", bucket: "comment", proof: { state: "proven" }, proofHead: "h".repeat(40), repro });
    expect(out[0]).not.toHaveProperty("linkedTo");
    expect(out[1]).toMatchObject({ id: "F2", bucket: "comment", linkedTo: "F1" });
    expect(out[1]).not.toHaveProperty("repro");
    expect(registryOf({ schema: "graphloom-pr-ledger-v2", review: { findings: out.map((d) => ({ head: "h".repeat(40), ...d, history: [] })) } }).items[0]!.drafted).toMatchObject({ repro, proofHead: "h".repeat(40) });
  });

  it("merges a draft into the section: new ones appended, a drafted one updated for this head, a posted one never rewritten", () => {
    const head = { sha: "b".repeat(40), context: { source: "prelude" as const }, round1: null, leads: { given: 0, raised: 0 } };
    const prior = { heads: [], findings: [drafted("F1"), { id: "F2", origin: "round2", state: "open", text: "posted", history: [] }] };
    const mine = (id: string, state: DraftedFinding["state"]): DraftedFinding => ({ id, origin: "round2", state, key: `k|${id}`, path: "pkg/a.go", line: 2, endLine: 2, side: "RIGHT", text: "t" });
    const out = JSON.parse(reviewLedgerJson(prior, head, [mine("F1", "withdrawn"), mine("F2", "drafted"), mine("F5", "drafted")])) as { findings: Array<Record<string, unknown>> };
    expect(out.findings.map((f) => [f.id, f.state, f.head])).toEqual([["F1", "withdrawn", "a".repeat(40)], ["F2", "open", undefined], ["F5", "drafted", "b".repeat(40)]]);
    expect(out.findings[0]!.history).toEqual([{ head: "a".repeat(40), status: "drafted" }, { head: "b".repeat(40), status: "withdrawn" }]);
    expect(out.findings[0]).not.toHaveProperty("bucket");
  });

  it("keeps a drafted finding out of the earlier items a review lists and counts", async () => {
    const { priorLines } = await import("../src/publish.js");
    const registry: PriorRegistry = { items: [{ ...(registryOf({ schema: "graphloom-pr-ledger-v2", review: { findings: [drafted("F1")] } }).items[0] as PriorItem) }], qa: [], nextQ: 1, nextF: 2, heads: [] };
    expect(priorLines(registry, { owner: "o", repo: "r", number: 1 }, [], [], [])).toEqual([]);
  });
});
