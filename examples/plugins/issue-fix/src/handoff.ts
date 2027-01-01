// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The hand-off a fresh implementer session gets when the fresh-session policy ended the continued one
 * (fresh-session.ts; docs/design-issue-fix-graph.md, "A fresh implementer session on a long run (0.41.0)"). A
 * continued session's assignment leans on what the session remembers; a fresh one is told it from the run's durable
 * state instead: the issue snapshot (the planner read it, no implementer assignment carries it), the candidate change
 * in the worktree (its files against the base commit, and how to read it), the predecessor's last report and whether
 * its last turn ended without a result, the regression tests pinned to the change, and the review issues still open.
 * The decision record, the design rulings, the operator's answers, the context documents and the feedback are in
 * every implementer assignment already, and the hand-off says they bind.
 *
 * It is fitted like the rest of the assignment (fit-assignment.ts): whole while the assignment fits, otherwise the
 * snapshot is a file of its own and the lists are cut with a note of where the rest is.
 */
import { clipText, fitLines, reviewFile, spillOf, type FileSpill } from "./kit/fit.js";
import { ISSUES_FILE } from "./issues.js";

export interface Handoff {
  /** Why the policy started fresh (fresh-session.ts chainDescription). */
  why: string;
  /** The issue snapshot as the planner got it; undefined when the run cannot rebuild it whole. */
  snapshot?: string;
  /** The issue, `owner/repo#N`, for a snapshot that is not available. */
  issueRef: string;
  /** The operator's request for the run as the planner got it (its `Decisions:` block among it); absent when empty. */
  request?: string;
  /** The base commit the change sits on, when a check recorded it. */
  base?: string;
  /** The change's diff as a file, for a read-only job, which cannot run Git. */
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

/** The characters of the issue snapshot inlined at scale 1 once the assignment must be fitted, and of each list. */
export const HANDOFF_SNAPSHOT_CHARS = 16_000;
const HANDOFF_REQUEST_CHARS = 4_000;
const HANDOFF_LIST_CHARS = 3_000;
const HANDOFF_REPORT_CHARS = 2_000;
/** The longest report inlined in a hand-off that fits whole. */
const WHOLE_REPORT_CHARS = 6_000;

export interface FittedHandoff {
  lines: string[];
  spills: FileSpill[];
  /** Lines of the "files for this pass" block, for the files the hand-off points to. */
  files: string[];
}

/**
 * The hand-off as lines of an assignment: whole when `scale` is undefined, else fitted at `scale` (each part's budget
 * times it): the snapshot is a file past its budget, and the lists and the report are cut with a note.
 */
export function handoffLines(h: Handoff, scale?: number): FittedHandoff {
  const whole = scale === undefined;
  const budget = (n: number): number => Math.floor(n * (scale ?? 1));
  const list = (items: readonly string[], rest: (left: number) => string): string[] =>
    (whole ? [...items] : fitLines(items, budget(HANDOFF_LIST_CHARS), rest)).map((line) => `  - ${line}`);
  const spills: FileSpill[] = [];
  const files: string[] = [];
  let snapshot: string[];
  if (h.snapshot === undefined) {
    snapshot = [`Read the issue ${h.issueRef} in full: it is the authority for this run.`];
  } else if (whole || h.snapshot.length <= budget(HANDOFF_SNAPSHOT_CHARS)) {
    snapshot = ["The issue snapshot, the authority for this run (comments posted later are not part of it):", h.snapshot];
  } else {
    const spill = spillOf("issue-snapshot", `${h.snapshot}\n`);
    const where = reviewFile(undefined, spill.name);
    spills.push(spill);
    files.push(`${where}: the issue snapshot, the authority for this run, complete (${h.snapshot.length} characters)`);
    snapshot = [`The issue snapshot, the authority for this run, is the file ${where} (${h.snapshot.length} characters): read it whole before you start.`];
  }
  // The request, like the snapshot, is never cut: past its budget it is a file of its own.
  let request: string[] = [];
  if (h.request !== undefined && h.request.trim() !== "") {
    const intro = "The operator's request for this run (it may add answers in a Decisions: block; the issue stays the authority)";
    if (whole || h.request.length <= budget(HANDOFF_REQUEST_CHARS)) {
      request = ["", `${intro}:`, h.request.trim()];
    } else {
      const spill = spillOf("operator-request", `${h.request.trim()}\n`);
      const where = reviewFile(undefined, spill.name);
      spills.push(spill);
      files.push(`${where}: the operator's request for this run, complete (${h.request.length} characters)`);
      request = ["", `${intro} is the file ${where} (${h.request.length} characters): read it whole before you start.`];
    }
  }
  const report = h.previous !== undefined ? clipText(h.previous, whole ? WHOLE_REPORT_CHARS : budget(HANDOFF_REPORT_CHARS)) : undefined;
  const files0 =
    h.changed.length === 0
      ? "No check has listed its files yet."
      : h.changedCurrent
      ? "It changes these files:"
      : "At its last check it changed these files (the worktree may hold later edits):";
  const lines = [
    `You start a fresh session: GraphLoom ended the implementer's session (${h.why}), so that a long, compacted context cannot lose the run's constraints. Nothing of that session carries over but this hand-off, the rest of this assignment and the worktree. Rebuild your context from them before you change anything:`,
    `- The worktree holds the run's candidate change, not committed, on top of the base commit${h.base !== undefined ? ` ${h.base.slice(0, 12)}` : ""}. ${files0}`,
    ...list(h.changed, (left) => h.diff !== undefined ? `… and ${left} more, all in ${h.diff}` : `… and ${left} more; \`git status --short\` lists every one`),
    `  ${h.diff !== undefined ? `Read ${h.diff}, its diff, first` : "Run `git status --short` and `git diff HEAD` first and read the change"}: build on it and keep what already passes, rather than starting over.`,
    ...(report !== undefined && report !== "" ? [`- Your predecessor's last report: ${report}`] : []),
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
    "- The decision record, the design rulings and the operator's answers in this assignment were settled earlier in this run: they bind you as they bound your predecessor.",
    "",
    ...snapshot,
    ...request,
    "",
  ];
  return { lines, spills, files };
}
