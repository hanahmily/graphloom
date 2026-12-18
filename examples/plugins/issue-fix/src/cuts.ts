// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * A requirement the run read only in part (docs/design-issue-fix-graph.md, "A cut requirement stops the run (0.37.0)").
 * The issue's body and its comments are the run's authority; a GitHub read that cut one of them (past GitHub's own
 * 65,536 characters, or silently at 4,000 by an executor-github before 0.10.0, as apache/skywalking#14296's last section
 * was) hands the planner a prefix that looks whole. The graph never plans from it: Triage (for the body) and Fix (for
 * the comments) stop with the formal question `issue-text-cut`, naming each cut text and how much is missing. The
 * operator's answer (the missing text, or how to treat it) lets the run go on, and every later planner and implementer
 * assignment quotes it as binding; the snapshot then marks each cut text as cut.
 */
import type { EvidenceRecord } from "@graphloom/sdk";
import type { OperatorAnswer } from "./answers.js";
import type { Issue, IssueComment } from "./evidence.js";
import { describeCut, type TextCut } from "./kit/textcut.js";

/** The id of the question a cut requirement asks (not an approval's id). */
export const TEXT_CUT_QUESTION = "issue-text-cut";

/** A text of the issue the read cut: which one, the cut, and the evidence record that read it. */
export interface RequirementCut {
  source: string;
  cut: TextCut;
  record: EvidenceRecord;
}

/** The issue's texts the reads cut: its body, then each comment, in order. */
export function requirementCuts(
  ref: string,
  issue: { record: EvidenceRecord; issue: Issue },
  comments?: { record: EvidenceRecord; comments: IssueComment[] },
): RequirementCut[] {
  const cuts: RequirementCut[] = [];
  if (issue.issue.cut !== undefined) cuts.push({ source: `the body of ${ref}`, cut: issue.issue.cut, record: issue.record });
  comments?.comments.forEach((c, i) => {
    if (c.cut !== undefined) cuts.push({ source: `comment ${i + 1} on ${ref}${c.author !== null ? ` by ${c.author}` : ""}${c.createdAt !== null ? ` at ${c.createdAt}` : ""}`, cut: c.cut, record: comments.record });
  });
  return cuts;
}

/**
 * The cuts no operator answer covers: an answer to {@link TEXT_CUT_QUESTION} recorded after the read that cut a text
 * covers that text. `indexOf` gives a record's position in the run's evidence.
 */
export function unansweredCuts(cuts: readonly RequirementCut[], answers: readonly OperatorAnswer[], indexOf: (record: EvidenceRecord) => number): RequirementCut[] {
  const answered = answers.filter((a) => a.questionId === TEXT_CUT_QUESTION);
  return cuts.filter((c) => !answered.some((a) => a.index > indexOf(c.record)));
}

/** Whether any cut was made by an executor that did not say how long the text was (older than executor-github 0.10.0). */
const silent = (cuts: readonly RequirementCut[]): boolean => cuts.some((c) => c.cut.length === null);

/** What the stop asks: a self-contained question naming each cut text and how much of it is missing. */
export function cutQuestionText(ref: string, cuts: readonly RequirementCut[]): string {
  const list = cuts.map((c) => `${c.source} was ${describeCut(c.cut)}`).join("; ");
  return [
    `The GitHub read of ${ref} returned part of a requirement, not the whole: ${list}.`,
    "The run will not plan or implement from part of the issue, since the missing part may assign scope or acceptance criteria.",
    "Answer with the missing text, or with how the run should treat it (for example: it adds no scope, or the scope it adds), and the run goes on with your answer as a binding decision.",
  ].join(" ");
}

/** The stop's blocker: the question, the evidence and what else the operator can do. */
export function cutBlocker(ref: string, cuts: readonly RequirementCut[]): string {
  return [
    cutQuestionText(ref, cuts),
    "",
    ...cuts.map((c) => `- ${c.source}: ${describeCut(c.cut)} (evidence ${c.record.ref})`),
    "",
    silent(cuts)
      ? "An executor-github before 0.10.0 cut the text at 4,000 characters without saying so; 0.10.0 returns a body whole up to GitHub's 65,536. Either answer, or decline and start a new run with executor-github 0.10.0 or later, which reads the issue again."
      : "A read returns at most GitHub's own maximum of 65,536 characters of a text. Either answer, or decline, shorten the text (split the issue, or move detail into a document the profile names in issues.context) and start a new run.",
  ].join("\n");
}

/** The line the snapshot gives a cut text once the operator answered: it is cut, and the answer covers the rest. */
export function cutNote(cut: TextCut): string {
  return `[This text is ${describeCut(cut)} by the GitHub read. The operator's answer to question ${TEXT_CUT_QUESTION}, under Operator decisions, stands for the missing part.]`;
}
