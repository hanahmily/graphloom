// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The operator's answers to the questions the run asked (docs/design-issue-fix-graph.md,
 * "A maintainer's answer binds the run"). `resume --answer <id> --text …` records an
 * `operator-answer` evidence record (core design §19); the graph reads it the way it
 * reads an approval. Every later planner and implementer assignment quotes each answer
 * verbatim, with the question it answers, as a binding decision, and a blocked record
 * whose question quotes no answer is taken as asking an answered question again: the
 * graph sends it back with the answer instead of asking the operator twice.
 */
import type { EvidenceRecord, RunView } from "@graphloom/sdk";

export interface OperatorAnswer {
  record: EvidenceRecord;
  /** Its position in the run's evidence. */
  index: number;
  questionId: string;
  /** The question as the stop asked it. */
  question: string;
  /** The operator's answer, as given. */
  text: string;
  operator: string;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** The operator's answers in the run's evidence, oldest first. A decline answers nothing and is not listed. */
export function operatorAnswers(evidence: readonly EvidenceRecord[]): OperatorAnswer[] {
  const answers: OperatorAnswer[] = [];
  evidence.forEach((record, index) => {
    const p = object(record.payload);
    if (p?.type !== "operator-answer" || p.decision !== "answer") return;
    if (typeof p.text !== "string" || p.text.trim() === "" || typeof p.questionId !== "string") return;
    answers.push({
      record,
      index,
      questionId: p.questionId,
      question: typeof p.question === "string" ? p.question : "",
      text: p.text,
      operator: typeof p.operator === "string" && p.operator !== "" ? p.operator : "operator",
    });
  });
  return answers;
}

/** The line of an operator's answer that opens lint configuration to the change: `allowEdit: .golangci.yml`, several separated by commas. */
const ALLOW_EDIT = /^\s*allowEdit:(.*)$/gm;

/**
 * The `lintConfig` paths the operator opened in this run. Only an `operator-answer` record counts, which the controller
 * writes from the operator's own command, and only its exact line: no agent, issue or comment can open one, and no
 * prose is read.
 */
export function allowedEdits(evidence: readonly EvidenceRecord[]): string[] {
  return operatorAnswers(evidence).flatMap((a) => [...a.text.matchAll(ALLOW_EDIT)].flatMap((m) => m[1]!.split(",").map((p) => p.trim().replace(/^`|`$/g, "")).filter((p) => p !== "")));
}

/** One operator answer as an assignment states it: the question, the answer and who gave it. */
export interface StandingAnswer {
  questionId: string;
  question: string;
  answer: string;
  operator: string;
}

/**
 * The operator's answers as standing instructions: from the controller's `RunView.operatorAnswers` when it supplies them,
 * else from the run's `operator-answer` evidence (an older controller). Empty when there is none.
 */
export function standingAnswers(view: Pick<RunView, "operatorAnswers" | "evidence">): StandingAnswer[] {
  if (view.operatorAnswers !== undefined) {
    return view.operatorAnswers.filter((a) => a.answer.trim() !== "").map((a) => ({ questionId: a.questionId, question: a.question, answer: a.answer, operator: a.operator }));
  }
  return operatorAnswers(view.evidence).map((a) => ({ questionId: a.questionId, question: a.question, answer: a.text, operator: a.operator }));
}

/** What the operator's answers are to an agent that judges the change or works on it beside the implementer. */
export const ANSWERS_INTRO =
  "The operator's standing instructions. The operator answered these questions the run asked; each answer is binding for this run and is judged like the issue's own words (a later answer over an earlier text)";

/** Each question with its answer. */
export const answerLines = (answers: readonly StandingAnswer[]): string[] =>
  answers.flatMap((a, i) => [`${i + 1}. Question (${a.questionId}): ${a.question.trim()}`, `   Answer (${a.operator}): ${a.answer.trim()}`]);

/** What an assignment says about the operator's answers: each question and its answer verbatim, binding. Nothing when there are none. */
export function answersSection(answers: readonly OperatorAnswer[]): string[] {
  if (answers.length === 0) return [];
  return [
    "",
    "Operator decisions. The operator answered these questions this run asked; each answer below is quoted verbatim and is a binding decision for this run, over the plan and over any earlier record of yours. Follow it and do not ask it again.",
    `If a point an answer does not cover still blocks the fix, return status blocked with a draftComment that says exactly what is new and quotes, word for word, the part of the answer it builds on (at least ${MIN_QUOTED_WORDS} consecutive words, or the whole answer when it is shorter); a question that quotes no answer is sent back to you with the answers instead of reaching the operator.`,
    ...answers.flatMap((a, i) => [`${i + 1}. Question (${a.questionId}): ${a.question.trim()}`, `   Answer (${a.operator}): ${a.text.trim()}`]),
  ];
}

/** The fewest consecutive words of an answer a new question must quote to count as building on it. */
export const MIN_QUOTED_WORDS = 8;

/** Words, lower case, with the punctuation around each stripped; a path or an identifier inside a word stays whole. */
function words(text: string): string[] {
  return text
    .toLowerCase()
    .split(/\s+/)
    .map((w) => w.replace(/^[^\p{L}\p{N}/._-]+|[^\p{L}\p{N}/_-]+$/gu, ""))
    .filter((w) => w !== "");
}

/** Whether `text` quotes some answer: at least {@link MIN_QUOTED_WORDS} of its consecutive words, or all of a shorter one. */
export function quotesAnswer(text: string, answers: readonly OperatorAnswer[]): boolean {
  const said = ` ${words(text).join(" ")} `;
  return answers.some((a) => {
    const w = words(a.text);
    if (w.length === 0) return false;
    const n = Math.min(MIN_QUOTED_WORDS, w.length);
    for (let i = 0; i + n <= w.length; i += 1) if (said.includes(` ${w.slice(i, i + n).join(" ")} `)) return true;
    return false;
  });
}
