// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import type { EvidenceRecord } from "@graphloom/sdk";
import { codeReviewInstruction, findingLedger, parseProfile, pinnedRefs, principlesRef, shippedProfile } from "../src/index.js";
import { contextDocumentPaths } from "../src/context.js";
import { knownFindings, reviewPhase, toVerify } from "../src/findings.js";
import { isUnsettled } from "../src/issues.js";
import { isTracked } from "../src/ocr.js";
import { contextRefs } from "../src/profile.js";

const BANYANDB = shippedProfile("banyandb") as Record<string, unknown>;
const SHARED = {
  context: [{ path: "docs/design/storage.md" }, { repo: "owner/notes", path: "docs/plan.md", ref: "main" }],
  designDocs: ["docs/concept/**/*.md"],
  principles: { path: "skills/design-principles/SKILL.md" },
  rules: { maintainability: [{ path: "banyand/**", rule: "Reuse the package's existing helpers before adding one." }], security: [{ path: "**/*.go", rule: "Check every path read from a request." }] },
};

describe("the shared review profile (projectReview)", () => {
  it("parses as an empty section when absent, so every shipped profile reads as before", () => {
    for (const name of ["banyandb", "banyandb-ql", "canopy", "graphloom"] as const) {
      const p = parseProfile(shippedProfile(name));
      expect(p.projectReview.context, name).toEqual([]);
      expect(p.projectReview.designDocs, name).toEqual([]);
      expect(Object.values(p.projectReview.rules).flat(), name).toEqual([]);
    }
  });

  it("joins its documents to issues.context, the issue's own first and a document named twice once", () => {
    const p = parseProfile({ ...BANYANDB, issues: { owner: "apache", repo: "skywalking", context: [{ path: "docs/design/storage.md" }, { path: "docs/a.md" }] }, projectReview: SHARED });
    expect(contextRefs(p)).toEqual([{ path: "docs/design/storage.md" }, { path: "docs/a.md" }, { repo: "owner/notes", path: "docs/plan.md", ref: "main" }]);
    // The principles file is pinned after the documents, and the target repository's files are checked at the base.
    expect(principlesRef(p)).toEqual({ path: "skills/design-principles/SKILL.md" });
    expect(pinnedRefs(p).map((r) => r.path)).toEqual(["docs/design/storage.md", "docs/a.md", "docs/plan.md", "skills/design-principles/SKILL.md"]);
    expect(contextDocumentPaths(p)).toEqual(["docs/design/storage.md", "docs/a.md", "skills/design-principles/SKILL.md"]);
  });

  it("refuses a principles file named in both review.principles and projectReview", () => {
    expect(() => parseProfile({ ...BANYANDB, review: { ...(BANYANDB.review as object), principles: { path: "P.md" } }, projectReview: SHARED })).toThrow(/review\.principles and projectReview\.principles both name a principles file/);
  });

  it("names the section's problems as this profile's", () => {
    expect(() => parseProfile({ ...BANYANDB, projectReview: { rules: { style: [] } } })).toThrow(/^issue-fix profile: projectReview\.rules\.style is not an aspect/);
    expect(() => parseProfile({ ...BANYANDB, projectReview: { context: [{ path: "../x.md" }] } })).toThrow(/projectReview\.context\[0\]\.path/);
    expect(() => parseProfile({ ...BANYANDB, projectReview: { principles: { path: "P.txt" } } })).toThrow(/projectReview\.principles\.path must be a repository-relative path to a \.md file/);
    expect(() => parseProfile({ ...BANYANDB, projectReview: { owner: "x" } })).toThrow(/projectReview\.owner is not a field/);
  });

  it("gives the code reviewer the shared rules per aspect and the design documents, in discovery rounds", () => {
    const p = parseProfile({ ...BANYANDB, projectReview: SHARED });
    const text = codeReviewInstruction(p, { ocr: "/bin/ocr", base: "abc", background: "bg", round: 1 });
    expect(text).toContain("Project review rules (the project's shared review profile");
    expect(text).toContain("- maintainability, files matching `banyand/**`: Reuse the package's existing helpers before adding one.");
    expect(text).toContain("- security, files matching `**/*.go`: Check every path read from a request.");
    expect(text).toContain("Design and architecture documents the project's review profile names (globs; read the ones that bear on the change from the base with `git show HEAD:<path>`");
    expect(text).toContain("docs/concept/**/*.md");
    // A verification round raises nothing new: the rules are not given, the documents still are.
    const verifying = codeReviewInstruction(p, { ocr: "/bin/ocr", base: "abc", background: "bg", round: 4 });
    expect(verifying).not.toContain("Project review rules");
    expect(verifying).toContain("docs/concept/**/*.md");
    // Without the section the assignment is unchanged.
    expect(codeReviewInstruction(parseProfile(BANYANDB), { ocr: "/bin/ocr", base: "abc", background: "bg", round: 1 })).not.toContain("Project review rules");
  });
});

describe("profile sets", () => {
  const set = { description: "every graph", projectReview: SHARED, graphs: { "issue-fix": BANYANDB, "pr-review": { name: "banyandb" } } };

  it("reads issue-fix's entry with the set's projectReview", () => {
    const p = parseProfile(set);
    expect(p.name).toBe("banyandb");
    expect(p.projectReview.designDocs).toEqual(["docs/concept/**/*.md"]);
    expect(p.projectReview.rules.maintainability).toHaveLength(1);
    // The resolved profile is issue-fix's own: the set's keys are not part of it.
    expect((p as unknown as Record<string, unknown>).graphs).toBeUndefined();
  });

  it("refuses a set without an issue-fix entry, an entry with its own projectReview, and an unknown set key", () => {
    expect(() => parseProfile({ graphs: { "pr-review": {} } })).toThrow(/the profile set has no issue-fix profile under graphs \(it has pr-review\)/);
    expect(() => parseProfile({ ...set, graphs: { "issue-fix": { ...BANYANDB, projectReview: SHARED } } })).toThrow(/graphs\.issue-fix\.projectReview: the set's projectReview is every graph's/);
    expect(() => parseProfile({ ...set, name: "x" })).toThrow(/name is not a profile set field/);
    expect(() => parseProfile({ graphs: { "issue-fix": [] } })).toThrow(/graphs\.issue-fix must be a profile object/);
  });

  it("describes the same graph from a set as from its entry alone", async () => {
    const { createGraph } = await import("../src/index.js");
    const alone = createGraph().describe({ ...BANYANDB, projectReview: SHARED });
    const fromSet = createGraph().describe(set);
    expect(fromSet).toEqual(alone);
  });
});

// The last discovery round's medium comments (decision C).
const SUMMARY = { total_files: 1, reviewed_files: 1, skipped: [] };
let n = 0;
const agent = (purpose: string, digest: string, output: unknown): EvidenceRecord => ({
  ref: `m-${++n}`,
  kind: "other",
  generation: 1,
  candidateDigest: digest,
  payload: {
    codingAgent: { status: "completed", output },
    producer: { operationId: `op-m-${n}`, stageId: "review", purpose, readOnly: true, kind: "agent", executorId: "graphloom.coding-agent/run" },
  },
});
const pass = (digest: string, comments: Array<Record<string, unknown>>, statuses: Record<string, string> = {}) =>
  agent("review", digest, { contract: "dedupe-1", comments, prior: Object.entries(statuses).map(([finding, status]) => ({ finding, status, reason: `${finding} ${status}` })), summary: SUMMARY });
const confirm = (digest: string, ...ids: string[]) =>
  agent("diagnostic", digest, { verdicts: ids.map((finding) => ({ finding, verdict: "confirmed", reason: `${finding} is real`, quotes: [{ path: "a.go", line: 1, text: "x" }] })) });
const comment = (severity: string, start: number, content: string, extra: Record<string, unknown> = {}) => ({ path: "a.go", start_line: start, end_line: start + 2, category: "bug", severity, content, ...extra });
const HIGH = comment("high", 10, "Close waits forever");
const MEDIUM = comment("medium", 40, "The retry counter is never reset after a success");

describe("medium findings in the last discovery round", () => {
  it("tracks a medium comment only in round 3", () => {
    expect([1, 2, 3, 4, 5].map((round) => isTracked({ severity: "medium" }, round))).toEqual([false, false, true, false, false]);
    expect(isTracked({ severity: "high" }, 1)).toBe(true);
    expect(isTracked({ severity: "low" }, 3)).toBe(false);
  });

  it("leaves a medium comment of rounds 1 and 2 out, as before", () => {
    const ledger = findingLedger([pass("d1", [HIGH, MEDIUM]), confirm("d1", "F1"), pass("d2", [MEDIUM], { F1: "resolved" })]);
    expect(ledger.findings.map((f) => [f.id, f.comment.severity, f.state])).toEqual([["F1", "high", "fixed"]]);
  });

  // Rounds 1 and 2 on d1 and d2; round 3 on d3 raises the medium; round 4 on d4 verifies it.
  const upToRound3 = [pass("d1", [HIGH]), confirm("d1", "F1"), pass("d2", [], { F1: "resolved" }), pass("d3", [MEDIUM])];

  it("makes a round-3 medium comment a finding that the verifier judges, tracked at P2", () => {
    const ledger = findingLedger(upToRound3);
    expect(reviewPhase(ledger, "d3")).toEqual({ round: 3, phase: "discovery" });
    expect(ledger.findings.map((f) => [f.id, f.comment.severity, f.state])).toEqual([["F1", "high", "fixed"], ["F2", "medium", "pending"]]);
    expect(toVerify(ledger, "d3").map((f) => f.id)).toEqual(["F2"]);
    expect(ledger.passes.at(-1)!.raised).toEqual(["F2"]);
  });

  it("blocks once confirmed, until a later candidate fixes it", () => {
    const confirmed = findingLedger([...upToRound3, confirm("d3", "F2")]);
    expect(confirmed.findings[1]!.state).toBe("confirmed");
    const issue = confirmed.issues.issues.find((i) => i.id === "I2")!;
    expect([issue.severity, issue.status]).toEqual(["P2", "open"]);
    expect(isUnsettled(issue)).toBe(true);
    expect(knownFindings(confirmed).open.map((f) => f.id)).toEqual(["I2"]);
    // Round 4 is verify-only: the reviewer's status still moves it.
    const still = findingLedger([...upToRound3, confirm("d3", "F2"), pass("d4", [], { F2: "still_present" })]);
    expect(still.findings[1]!.state).toBe("confirmed");
    const fixed = findingLedger([...upToRound3, confirm("d3", "F2"), pass("d4", [], { F2: "resolved" })]);
    expect(fixed.findings[1]!.state).toBe("fixed");
    expect(isUnsettled(fixed.issues.issues.find((i) => i.id === "I2")!)).toBe(false);
  });

  it("reopens a fixed medium finding named again later, and raises no new medium after round 3", () => {
    const fixed = [...upToRound3, confirm("d3", "F2"), pass("d4", [], { F2: "resolved" })];
    const again = findingLedger([...fixed, pass("d5", [{ ...MEDIUM, finding: "I2" }])]);
    expect(again.findings[1]!.state).toBe("pending");
    expect(again.findings[1]!.regressedOn).toBe("d5");
    const fresh = findingLedger([...fixed, pass("d5", [comment("medium", 70, "Another medium problem")])]);
    expect(fresh.findings).toHaveLength(2);
    expect(fresh.followUps).toEqual([]);
  });

  it("asks the reviewer for every issue, and leaves rejecting one to the verifier", () => {
    const p = parseProfile(BANYANDB);
    const at = (round: number) => codeReviewInstruction(p, { ocr: "/bin/ocr", base: "abc", background: "bg", round });
    for (const round of [1, 2, 3]) {
      expect(at(round)).toContain("do not filter for importance or confidence");
      expect(at(round)).toMatch(/not sure of (it|a medium issue), report it and say in `evidence` what is uncertain/);
      expect(at(round)).not.toContain("Drop likely false positives");
    }
    // A verification round raises nothing new.
    expect(at(4)).not.toContain("Report every issue you find");
    expect(at(4)).toContain("do not look for new issues");
  });

  it("tells the round-3 reviewer that mediums are tracked and must be fixed", () => {
    const p = parseProfile(BANYANDB);
    const text = codeReviewInstruction(p, { ocr: "/bin/ocr", base: "abc", background: "bg", round: 3, sweep: true, issues: { file: ".graphloom/issues.json", markdown: ".graphloom/issues.md" } });
    expect(text).toContain("the last discovery round");
    expect(text).toContain("medium findings are tracked too");
    expect(text).toContain("The run tracks critical, high and medium findings as issues");
    expect(text).toContain("report every issue, of any severity, that is not on the list");
    const round2 = codeReviewInstruction(p, { ocr: "/bin/ocr", base: "abc", background: "bg", round: 2, sweep: true, issues: { file: ".graphloom/issues.json", markdown: ".graphloom/issues.md" } });
    expect(round2).not.toContain("medium findings are tracked too");
    expect(round2).toContain("report every issue, of any severity, that is not on the list");
  });
});
