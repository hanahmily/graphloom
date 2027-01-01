// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Whether the author's reply settles a question an earlier review left open, when the profile names no answer checker
 * (design-pr-intake-review.md §7.1). With a checker that is the checker's to say. Without one nobody could, and an item whose answer is a
 * fact about the code (the old behavior is a documented compromise) stayed open whatever the author wrote.
 *
 * One small read-only job in a fresh session judges it, by the checker's standard. It is not the answerer's own word, since the answerer
 * would judge the question it just answered; and it runs only when a replied question would still be an item, so a review without replies
 * pays nothing. A question without a verdict, or a job that failed, stays open. The necessity question is never given to it: it closes by its conclusion.
 */
import { createHash } from "node:crypto";
import { executorFailureOf, type EvidenceRecord } from "@graphloom/sdk";
import { REPLY_SETTLES, type FinalAnswer } from "./answers.js";
import { agentRuns, isObject, producer } from "./kit/evidence.js";
import { repliedItems } from "./kit/replies.js";
import { NECESSITY_ID, necessityJson, type NecessityRecord } from "./necessity.js";
import { answerWritesJson, type QaContext, type QuestionSet } from "./qaflow.js";
import type { Question } from "./questions.js";
import { itemIds, round1Record } from "./round1.js";

export const REPLY_JUDGE_SCHEMA_NAME = "reply-judgment-v1";
export const REPLY_JUDGE_JOB = "reply-judge";
export const REPLY_JUDGE_REFERENCES = ["verdicts[].question"];
export const REPLY_JUDGE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["verdicts"],
  properties: {
    verdicts: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["question", "reply", "note"],
        properties: { question: { type: "string" }, reply: { type: "string", enum: ["settles", "does-not-settle"] }, note: { type: "string" } },
      },
    },
  },
} as const;

export type ReplyJudgment =
  | { state: "judge"; questions: Question[]; answers: ReadonlyMap<string, FinalAnswer>; /** Names what the job was given, so a verdict is only read for the same answers and replies. */ tag: string }
  | { state: "done"; answers: FinalAnswer[] };

const withReply = (a: FinalAnswer, reply: "settles" | "does-not-settle"): FinalAnswer => ({ ...a, check: { ...a.check, reply }, ...(reply === "settles" ? { notes: [...a.notes, REPLY_SETTLES] } : {}) });

/** The answers with the judgment of the replies on each, or the job that gives it. A pure function of the evidence, so the graph and the validators agree. */
export function replyJudgment(evidence: readonly EvidenceRecord[], ctx: QaContext, set: QuestionSet, necessity: NecessityRecord, answers: FinalAnswer[]): ReplyJudgment {
  const replied = repliedItems(ctx.replies);
  if (ctx.unchecked !== true || replied.size === 0) return { state: "done", answers };
  const gate = round1Record({ head: ctx.pr.head, necessity: necessityJson(necessity), qa: answerWritesJson(ctx, set, answers, necessity), files: ctx.analysis.snapshot.files, itemCites: {} });
  const open = new Set((gate?.issues ?? []).flatMap(itemIds));
  const questions = set.questions.filter((q) => q.id !== NECESSITY_ID && q.carried === undefined && open.has(q.id) && replied.has(q.id));
  if (questions.length === 0) return { state: "done", answers };
  const mine = new Map(questions.flatMap((q) => answers.filter((a) => a.question === q.id).map((a) => [q.id, a] as const)));
  const tag = `${REPLY_JUDGE_JOB}:${createHash("sha256").update(JSON.stringify([[...mine.values()], ctx.replies])).digest("hex").slice(0, 32)}`;
  const given = evidence.filter((e) => (producer(e) as { tag?: unknown } | undefined)?.tag === tag);
  const run = agentRuns(given, REPLY_JUDGE_SCHEMA_NAME).filter((r) => r.status === "completed").at(-1);
  // A job that failed gives no verdict, and the review goes on with the items open.
  if (run === undefined && !given.some((e) => executorFailureOf(e) !== undefined)) return { state: "judge", questions, answers: mine, tag };
  const verdicts = verdictsOf(run?.output);
  return { state: "done", answers: answers.map((a) => (mine.has(a.question) && verdicts.has(a.question) ? withReply(a, verdicts.get(a.question)!) : a)) };
}

/** Each question's verdict; one judged twice is settled only when no verdict on it says otherwise. */
function verdictsOf(output: unknown): Map<string, "settles" | "does-not-settle"> {
  const out = new Map<string, "settles" | "does-not-settle">();
  for (const v of isObject(output) && Array.isArray(output.verdicts) ? output.verdicts.filter(isObject) : []) {
    if (typeof v.question !== "string") continue;
    if (v.reply === "does-not-settle" || (v.reply === "settles" && !out.has(v.question))) out.set(v.question, v.reply);
  }
  return out;
}
