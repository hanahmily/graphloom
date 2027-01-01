// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The context that governs a run, as every agent job after the plan gets it, whether its session is fresh or continued
 * (docs/design-issue-fix-graph.md, "The run's context"): the issue as the run pinned it with its comments, the operator's
 * request and answers, the pinned design documents, the design rulings and the repository's test rules. What is long is a
 * file the assignment names, never cut; what the run does not hold is listed as missing.
 *
 * And what the independent readers of a change are told about it ("What a read-only reader can see"): that context and
 * what the controller's own checks observed on the current candidate. The implementer's pass reports (`summary`,
 * `selfChecks`) are left out; what its decision record states about the change is labelled an unverified claim.
 */
import { ANSWERS_INTRO, answerLines, type StandingAnswer } from "./answers.js";
import { contextPrompt, type ContextDocument } from "./context.js";
import type { DecisionRecord } from "./decision-record.js";
import { reviewFile, spillOf, type FileSpill } from "./kit/fit.js";

/** The characters of the issue inlined in an assignment; a longer one is a file of its own, never cut. */
export const INLINE_ISSUE_CHARS = 12_000;
/** The characters of the operator's request, of the operator's answers and of the rulings inlined, each. */
export const INLINE_PART_CHARS = 6_000;

export interface ContextPart {
  lines: string[];
  spills: FileSpill[];
}

/** What governs the run (graph.ts `runContext` reads it from the evidence). */
export interface RunContext {
  /** The issue with its comments, whole; absent when the run does not hold it whole (`missing` says why). */
  snapshot?: string;
  /** The operator's request for the run. */
  request?: string;
  documents?: ContextDocument[];
  answers?: readonly StandingAnswer[];
  /** The design rulings that hold, one paragraph each. */
  rulings?: readonly string[];
  /** The repository's testing rules and regression runners. */
  testRules?: readonly string[];
  /** What the run needs and does not hold, each with why. */
  missing?: readonly string[];
}

/** `text` under `intro`: inline up to `max` characters, else the file to read. */
function bounded(stem: string, intro: string, text: string, max: number, note = ""): ContextPart {
  if (text.length <= max) return { lines: ["", `${intro}:`, text], spills: [] };
  const spill = spillOf(stem, `${text}\n`);
  return { lines: ["", `${intro}. It is the file ${reviewFile(undefined, spill.name)} (${text.length} characters): read all of it before you start${note}.`], spills: [spill] };
}

/** The context as lines of an assignment, and the files they name. `scale` shrinks what is inlined, never what is handed over. */
export function contextPart(c: RunContext, scale = 1): ContextPart {
  const rulings = c.rulings ?? [];
  const parts: ContextPart[] = [
    ...(c.snapshot !== undefined
      ? [bounded("issue-snapshot", "The issue as the run pinned it, with its comments, is the authority for this run (a later comment takes precedence over an earlier text)", c.snapshot, INLINE_ISSUE_CHARS * scale, ", its last comment included")]
      : []),
    ...((c.missing ?? []).length > 0
      ? [{ lines: ["", "MISSING CONTEXT. The run does not hold these; where your work depends on one, say so in your result instead of assuming what it says:", ...c.missing!.map((m) => `- ${m}`)], spills: [] }]
      : []),
    ...((c.request ?? "").trim() !== "" ? [bounded("operator-request", "The operator's request for this run (it may add answers in a Decisions: block; the issue stays the authority)", c.request!.trim(), INLINE_PART_CHARS * scale)] : []),
    ...((c.answers ?? []).length > 0 ? [bounded("operator-answers", ANSWERS_INTRO, answerLines(c.answers!).join("\n"), INLINE_PART_CHARS * scale)] : []),
    { lines: contextPrompt(c.documents), spills: [] },
    ...(rulings.length > 0 ? [bounded("design-rulings", "Design rulings settled earlier in this run. They bind: a point one of them rules on is decided as it says", rulings.map((r) => `- ${r}`).join("\n"), INLINE_PART_CHARS * scale)] : []),
    ...((c.testRules ?? []).length > 0 ? [{ lines: ["", ...c.testRules!], spills: [] }] : []),
  ];
  return { lines: parts.flatMap((p) => p.lines).slice(1), spills: parts.flatMap((p) => p.spills) };
}

/**
 * What a reviewer or a verifier is told the change is for. `checks`: the controller's observations (validators.ts
 * `observedChecks`). Their assignments carry the design documents and the rulings in places of their own.
 */
export function reviewBackground(args: { ref: string; title: string; context: RunContext; checks: readonly string[]; record: DecisionRecord }): ContextPart {
  const { record } = args;
  const { documents: _documents, rulings: _rulings, ...rest } = args.context;
  const context = contextPart(rest);
  const claims = [
    ...(record.test !== undefined ? [`- Regression test: ${record.test.name} in ${record.test.package}; expected value from ${record.test.expectedValueSource}.`] : []),
    ...record.decisions.map((d) => `- Decision: ${d.point}: ${d.chosen?.trim() || "left unchanged"}`),
    ...record.openQuestions.map((q) => `- Left unchanged for maintainers: ${q}`),
  ];
  return {
    lines: [
      `Fix for ${args.ref}: ${args.title}`,
      "",
      ...context.lines,
      "",
      "What the controller's own checks observed on this exact change:",
      ...args.checks.map((c) => `- ${c}`),
      ...(claims.length > 0 ? ["", "What the implementer's decision record states (unverified claims: check them against the issue and the code, and take none as evidence):", ...claims] : []),
    ],
    spills: context.spills,
  };
}
