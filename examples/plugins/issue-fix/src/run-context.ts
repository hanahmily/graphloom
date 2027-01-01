// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * What the independent readers of a change are told about it (docs/design-issue-fix-graph.md, "What a read-only reader
 * can see"): the issue as the run pinned it, the operator's answers, and what the controller's own checks observed on the
 * current candidate. The implementer's pass reports (`summary`, `selfChecks`) are left out; what its decision record
 * states about the change is labelled an unverified claim.
 */
import { answersLines, type StandingAnswer } from "./answers.js";
import type { DecisionRecord } from "./decision-record.js";
import { reviewFile, spillOf, type FileSpill } from "./kit/fit.js";

/** The characters of the issue inlined in an assignment; a longer one is a file of its own, never cut. */
export const INLINE_ISSUE_CHARS = 12_000;

export interface ContextPart {
  lines: string[];
  spills: FileSpill[];
}

/** The pinned issue with its comments, whole: inline, or the file to read. */
export function issuePart(snapshot: string): ContextPart {
  const intro = "The issue as the run pinned it, with its comments, is the authority for this run (a later comment takes precedence over an earlier text)";
  if (snapshot.length <= INLINE_ISSUE_CHARS) return { lines: [`${intro}:`, "", snapshot], spills: [] };
  const spill = spillOf("issue-snapshot", `${snapshot}\n`);
  return { lines: [`${intro}. It is the file ${reviewFile(undefined, spill.name)} (${snapshot.length} characters): read all of it, its last comment included, before you judge anything.`], spills: [spill] };
}

/** What a reviewer or a verifier is told the change is for. `checks`: the controller's observations (validators.ts `observedChecks`). */
export function reviewBackground(args: { ref: string; title: string; snapshot: string; answers?: readonly StandingAnswer[]; checks: readonly string[]; record: DecisionRecord }): ContextPart {
  const { record } = args;
  const issue = issuePart(args.snapshot);
  const claims = [
    ...(record.test !== undefined ? [`- Regression test: ${record.test.name} in ${record.test.package}; expected value from ${record.test.expectedValueSource}.`] : []),
    ...record.decisions.map((d) => `- Decision: ${d.point}: ${d.chosen?.trim() || "left unchanged"}`),
    ...record.openQuestions.map((q) => `- Left unchanged for maintainers: ${q}`),
  ];
  return {
    lines: [
      `Fix for ${args.ref}: ${args.title}`,
      "",
      ...issue.lines,
      ...((args.answers ?? []).length > 0 ? ["", ...answersLines(args.answers!)] : []),
      "",
      "What the controller's own checks observed on this exact change:",
      ...args.checks.map((c) => `- ${c}`),
      ...(claims.length > 0 ? ["", "What the implementer's decision record states (unverified claims: check them against the issue and the code, and take none as evidence):", ...claims] : []),
    ],
    spills: issue.spills,
  };
}
