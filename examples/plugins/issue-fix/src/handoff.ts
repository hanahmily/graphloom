// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The hand-off a fresh implementer session gets when the fresh-session policy ended the continued one
 * (fresh-session.ts; docs/design-issue-fix-graph.md, "A fresh implementer session on a long run (0.41.0)"). A
 * continued session's assignment leans on what the session remembers; a fresh one is told it from the run's durable
 * state instead: the candidate change
 * in the worktree (its files against the base commit, and how to read it), the predecessor's last report and whether
 * its last turn ended without a result, the regression tests pinned to the change, and the review issues still open.
 * The issue, the request, the decision record, the design rulings, the operator's answers, the context documents and the
 * feedback are in every implementer assignment (run-context.ts), and the hand-off says they bind.
 *
 * It is fitted like the rest of the assignment (fit-assignment.ts): whole while the assignment fits, otherwise the
 * lists are cut with a note of where the rest is.
 */
import { clipText, fitLines } from "./kit/fit.js";
import { ISSUES_FILE } from "./issues.js";

export interface Handoff {
  /** Why the policy started fresh (fresh-session.ts chainDescription). */
  why: string;
  /** The base commit the change sits on, when a check recorded it. */
  base?: string;
  /** A read-only job, which cannot run Git; `diff` is then the change as a file, when it was written. */
  readOnly?: boolean;
  diff?: string;
  /** The files the change touches against the base, from the newest candidate checkout. */
  changed: readonly string[];
  /** Whether `changed` is of the current candidate (false: of an earlier one; the worktree has moved on). */
  changedCurrent: boolean;
  /** The predecessor's last report: its decision record's summary, or what its last job returned. */
  previous?: string;
  /** Set when the predecessor's last turn ended without a result: what the run recorded about it. */
  ended?: string;
  /** Regression tests pinned to the change, one phrase each. */
  pinned: readonly string[];
  /** Whether the run tracks review issues (the issues file exists). */
  issuesFile: boolean;
  /** The review issues still open (open, reopened, contested), one line each. */
  issues: readonly string[];
}

/** The characters of each list at scale 1 once the assignment must be fitted, and of the report. */
const HANDOFF_LIST_CHARS = 3_000;
const HANDOFF_REPORT_CHARS = 2_000;
/** The longest report inlined in a hand-off that fits whole. */
const WHOLE_REPORT_CHARS = 6_000;

/**
 * The hand-off as lines of an assignment: whole when `scale` is undefined, else fitted at `scale` (each part's budget
 * times it): the lists and the report are cut with a note.
 */
export function handoffLines(h: Handoff, scale?: number): string[] {
  const whole = scale === undefined;
  const budget = (n: number): number => Math.floor(n * (scale ?? 1));
  const list = (items: readonly string[], rest: (left: number) => string): string[] =>
    (whole ? [...items] : fitLines(items, budget(HANDOFF_LIST_CHARS), rest)).map((line) => `  - ${line}`);
  const report = h.previous !== undefined ? clipText(h.previous, whole ? WHOLE_REPORT_CHARS : budget(HANDOFF_REPORT_CHARS)) : undefined;
  const files0 =
    h.changed.length === 0
      ? "No check has listed its files yet."
      : h.changedCurrent
      ? "It changes these files:"
      : "At its last check it changed these files (the worktree may hold later edits):";
  const read = h.diff !== undefined ? `Read ${h.diff}, its diff, first` : h.readOnly === true ? "Read these files first" : "Run `git status --short` and `git diff HEAD` first and read the change";
  return [
    `You start a fresh session: GraphLoom ended the implementer's session (${h.why}), so that a long, compacted context cannot lose the run's constraints. Nothing of that session carries over but this hand-off, the rest of this assignment and the worktree. Rebuild your context from them before you change anything:`,
    `- The worktree holds the run's candidate change, not committed, on top of the base commit${h.base !== undefined ? ` ${h.base.slice(0, 12)}` : ""}. ${files0}`,
    ...list(h.changed, (left) => h.diff !== undefined ? `… and ${left} more, all in ${h.diff}` : `… and ${left} more${h.readOnly === true ? "" : "; \`git status --short\` lists every one"}`),
    `  ${read}: build on it and keep what already passes, rather than starting over.`,
    ...(report !== undefined && report !== "" ? [`- Your predecessor's last report (its own words, unverified): ${report}`] : []),
    ...(h.ended !== undefined ? [`- Its last turn ended without a result (${clipText(h.ended, 600)}): its unfinished edits, if any, are in the worktree; check what is done before you go on.`] : []),
    ...(h.pinned.length > 0
      ? ["- Regression tests pinned to the change: keep each file as it is (the graph compares it with its pin and runs it on every change):", ...list(h.pinned, (left) => `… and ${left} more, each named in its issue's regressionTest in ${ISSUES_FILE}`)]
      : []),
    ...(h.issuesFile
      ? [
          `- The run's review issues are in ${ISSUES_FILE}, each with its history${h.issues.length > 0 ? "; still open:" : "; none is open now."}`,
          ...list(h.issues, (left) => `… and ${left} more, in ${ISSUES_FILE}`),
        ]
      : []),
    "- The issue in this assignment is the authority for this run. The decision record, the design rulings and the operator's answers were settled earlier in this run: they bind you as they bound your predecessor.",
    "",
  ];
}
