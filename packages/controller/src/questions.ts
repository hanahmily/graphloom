// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Questions a supervisor stop asks the operator (docs/design-typescript-core.md
 * §19). A supervisor that needs a decision only the operator can make stops
 * with `StopSpec.question` (an id and a text); the run then waits for the
 * operator's answer rather than ending. `resume <run> --answer <id> --text
 * <answer>` records the answer as `operator-answer` evidence, adds it to the
 * case file, and opens a recovery episode (trigger `operator_answer`) that
 * starts with the question and the answer, from the run's existing state,
 * worktree and receipts. `--decline <id>` records the decline and leaves the
 * run stopped, as a final stop.
 *
 * Generic and controller-level: the controller checks ids and bounds and
 * never reads what a question or an answer means. A final supervisor stop
 * that names no question (one recorded before questions existed, or one the
 * supervisor did not phrase as a question) is answerable as question `stop`,
 * whose text is the stop's blocker.
 */
import { MAX_ANSWER_CHARS, MAX_CASE_ANSWERS, MAX_CASE_TEXT, QUESTION_ID, clipSentences, emptyCaseFile, type GraphAction } from "@graphloom/sdk";
import { randomUUID } from "node:crypto";
import { OPERATOR_ORIGIN, newEvidenceRef } from "./admit.js";
import { MAX_APPROVAL_REASON } from "./approvals.js";
import type { Inadmissible } from "./inadmissible.js";
import { noteOutcome } from "./settlement.js";
import { recordRemedy, type DurableRunState, type StopQuestion } from "./state.js";

/** The id a final supervisor stop without a question of its own is answered under. */
export const IMPLICIT_QUESTION_ID = "stop";
/** The implicit id when the graph declares an approval `stop`, so `--decline` never names both. */
export const IMPLICIT_QUESTION_ID_ALT = "supervisor-stop";

function implicitId(state: { definition?: { approvals?: Array<{ id: string }> } }): string {
  return (state.definition?.approvals ?? []).some((a) => a.id === IMPLICIT_QUESTION_ID) ? IMPLICIT_QUESTION_ID_ALT : IMPLICIT_QUESTION_ID;
}

/** The recovery trigger an answered question opens. */
export const OPERATOR_ANSWER_TRIGGER = "operator_answer";

/** The stop reason of a graph's stop that carried a question before graphs could ask (§19); kept so such runs still classify. */
export const GRAPH_QUESTION = "a stop's question is the supervisor's";

/**
 * The most characters of a stop's blocker the run records as its blocker (§8, §19): a longer one is recorded
 * whole as `stop-text` evidence, and the blocker keeps its first sentences and says where the rest is.
 */
export const MAX_STOP_BLOCKER_CHARS = 8_000;
/** A blocker kept beside a question's answer commands: shorter, so the hub's observation of it (4 KiB) keeps the commands. */
export const MAX_QUESTION_BLOCKER_CHARS = 800;
/** The most characters `stop-text` evidence keeps of one stop's text. */
export const MAX_STOP_TEXT_CHARS = 64 * 1024;

/** The `stop-text` evidence payload: a stop's whole text, when the blocker the run records is a summary of it. */
export interface StopTextPayload {
  type: "stop-text";
  /** What the text was: the stop's blocker. */
  field: "blocker";
  stopReason: string;
  text: string;
  /** True when even the evidence kept only the first `MAX_STOP_TEXT_CHARS` characters. */
  truncated?: true;
}

/**
 * The blocker a stop records, never cut mid-sentence silently: text within `max` is kept as is; a longer one is
 * recorded whole as `stop-text` evidence and the blocker keeps its first sentences, ending in a marker that names
 * the evidence (`graphloom inspect <run> --json` shows it).
 */
export function boundStopBlocker(state: DurableRunState, stopReason: string, text: string, max: number): { state: DurableRunState; blocker: string; ref?: string } {
  if (text.length <= max) return { state, blocker: text };
  const ref = newEvidenceRef(state);
  const truncated = text.length > MAX_STOP_TEXT_CHARS;
  const payload: StopTextPayload = { type: "stop-text", field: "blocker", stopReason, text: truncated ? text.slice(0, MAX_STOP_TEXT_CHARS) : text, ...(truncated ? { truncated: true as const } : {}) };
  const marker = `(clipped at ${max} of ${text.length} characters; full text: evidence ${ref}, graphloom inspect ${state.runId} shows it as stopText)`;
  return {
    ref,
    blocker: clipSentences(text, max, marker),
    state: { ...state, evidence: [...state.evidence, { ref, kind: "other", generation: state.generation, payload }] },
  };
}

const wordsOf = (text: string): Set<string> => new Set(text.toLowerCase().split(/[^\p{L}\p{N}_./:-]+/u).filter((w) => w.length > 1));

/** Whether two texts say the same thing: the same words, within a fifth of each, ignoring case, spacing and punctuation. */
export function sameBlockerText(a: string, b: string): boolean {
  const x = wordsOf(a);
  const y = wordsOf(b);
  if (x.size === 0 || y.size === 0) return false;
  let shared = 0;
  for (const word of x) if (y.has(word)) shared++;
  return shared / (x.size + y.size - shared) >= 0.8;
}

/**
 * The operator's answer a new stop repeats, or undefined: an answered question (`operator-answer` evidence, a decline
 * excluded) whose stop had the same reason and whose question or blocker says the same as one of `texts`. The supervisor
 * asked, the operator answered, and the run came back to the same blocker: asking again would loop
 * (docs/design-typescript-core.md §8.1).
 */
export function repeatedAfterAnswer(state: Pick<DurableRunState, "evidence">, stopReason: string, texts: readonly string[]): { questionId: string; answerRef: string } | undefined {
  for (const record of [...state.evidence].reverse()) {
    const payload = record.payload as Partial<OperatorAnswerPayload> | undefined;
    if (payload?.type !== "operator-answer" || payload.decision !== "answer" || payload.stopReason !== stopReason || typeof payload.question !== "string") continue;
    if (texts.some((t) => sameBlockerText(payload.question!, t))) return { questionId: payload.questionId!, answerRef: record.ref };
  }
  return undefined;
}

/** `graphloom resume <run> --answer <id> --text <answer>`, or a `--decline <id>` routed to the open question. */
export interface AnswerRequest {
  questionId: string;
  decision: "answer" | "decline";
  /** The answer (`--text`); required for an answer, absent for a decline. */
  text?: string;
  /** Why the operator declined (`--reason`). */
  reason?: string;
  /** Who answered: the operator's login name, recorded as given. */
  operator?: string;
}

/** The `operator-answer` evidence payload. */
export interface OperatorAnswerPayload {
  type: "operator-answer";
  questionId: string;
  /** The question as the stop asked it. */
  question: string;
  decision: "answer" | "decline";
  text?: string;
  reason?: string;
  /** The stop the question was asked with. */
  stopReason?: string;
  /** The evidence the stop cited. */
  evidenceRefs: string[];
  /** The episode that asked, when known. */
  askedIn?: string;
  operator: string;
  at: string;
  generation: number;
}

/** The run's open question: what its stop asks, and how to answer or decline it. */
export interface OpenQuestion {
  id: string;
  text: string;
  /** The stop's reason and the evidence it cites. */
  stopReason?: string;
  evidenceRefs: string[];
  askedAt?: string;
  episodeId?: string;
  /** True for a final supervisor stop that named no question: answered as `stop`, its text the blocker. */
  implicit?: true;
  /** Who asked: the graph's own stop, or the supervisor's (the default). Either way the answer opens a supervisor episode. */
  askedBy?: "graph" | "supervisor";
  /** The commands that answer and decline it. */
  answerCommand: string;
  declineCommand: string;
}

/** The commands that answer and decline question `id`. */
export function questionCommands(resumeCommand: string, id: string): { answerCommand: string; declineCommand: string } {
  return {
    answerCommand: `${resumeCommand} --answer ${id} --text "<answer>"`,
    declineCommand: `${resumeCommand} --decline ${id} --reason "<why>"`,
  };
}

/**
 * The question a stopped run waits on, or undefined. A stop with a question
 * (the supervisor's or the graph's) waits on it; a final supervisor stop
 * without one is answerable as `stop`. The class must belong to the current
 * stop reason (§8).
 */
export function openQuestion(state: Pick<DurableRunState, "runId" | "status" | "stopReason" | "stopClass" | "blocker" | "stopEvidenceRefs" | "recoveryEpisodeId" | "pendingQuestion"> & { definition?: { approvals?: Array<{ id: string }> } }): OpenQuestion | undefined {
  if (state.status !== "stopped") return undefined;
  const own = stopQuestion(state);
  if (own !== undefined) return own;
  // A resume's preflight stopped the run on something else before the question was answered.
  return state.pendingQuestion !== undefined ? { ...state.pendingQuestion, evidenceRefs: [...state.pendingQuestion.evidenceRefs] } : undefined;
}

/** The question the current stop itself asks. */
function stopQuestion(state: Pick<DurableRunState, "runId" | "stopReason" | "stopClass" | "blocker" | "stopEvidenceRefs" | "recoveryEpisodeId"> & { definition?: { approvals?: Array<{ id: string }> } }): OpenQuestion | undefined {
  const cls = state.stopClass;
  if (cls === undefined || cls.retryable) return undefined;
  // A stop that repeats the blocker the operator answered asks nothing again (docs/design-typescript-core.md §8.1).
  if (cls.loop !== undefined && (cls.reason === undefined || cls.reason === state.stopReason)) return undefined;
  // A graph's stop waits for an answer only when it asked a question itself (§19); its other final stops are resumed as §8 says.
  if (cls.by !== "supervisor" && !(cls.by === "graph" && cls.question !== undefined)) return undefined;
  if (cls.reason !== undefined && cls.reason !== state.stopReason) return undefined;
  const evidenceRefs = [...(state.stopEvidenceRefs ?? [])];
  const stopReason = state.stopReason !== undefined ? { stopReason: state.stopReason } : {};
  const q = cls.question;
  if (q?.declined !== undefined) return undefined;
  if (q !== undefined) {
    return {
      id: q.id,
      text: q.text,
      ...(cls.by === "graph" ? { askedBy: "graph" as const } : {}),
      ...stopReason,
      evidenceRefs,
      askedAt: q.askedAt,
      ...(q.episodeId !== undefined ? { episodeId: q.episodeId } : {}),
      ...questionCommands(q.resumeCommand, q.id),
    };
  }
  const id = implicitId(state);
  return {
    id,
    text: state.blocker ?? state.stopReason ?? "the supervisor stopped the run",
    ...stopReason,
    evidenceRefs,
    ...(state.recoveryEpisodeId !== undefined ? { episodeId: state.recoveryEpisodeId } : {}),
    implicit: true,
    ...questionCommands(`graphloom resume ${state.runId}`, id),
  };
}

/**
 * Why a stop's question is not admitted, or undefined: a complete stop asks
 * nothing, and a question's id may not be an approval's (so `--decline <id>`
 * names one of them only). The graph's stop may ask too (§19): a free question
 * whose answer goes to the supervisor, beside the approvals it declares.
 */
export function questionRefusal(state: Pick<DurableRunState, "mode" | "definition">, action: GraphAction): Inadmissible | undefined {
  if (action.type !== "stop" || action.stop.question === undefined) return undefined;
  if (action.stop.reason === "complete") return { precondition: "stop question", detail: "a complete stop asks no question" };
  const id = action.stop.question.id;
  if ((state.definition.approvals ?? []).some((a) => a.id === id)) {
    return { precondition: "stop question", detail: `question id ${JSON.stringify(id)} is an approval the graph declares; give the question another id` };
  }
  return undefined;
}

/** The question as recorded with the stop, and the blocker that names how to answer it. */
export function recordQuestion(
  state: Pick<DurableRunState, "recoveryEpisodeId">,
  question: { id: string; text: string },
  blocker: string,
  resumeCommand: string,
): { question: StopQuestion; blocker: string } {
  const recorded: StopQuestion = {
    id: question.id,
    text: question.text,
    askedAt: new Date().toISOString(),
    ...(state.recoveryEpisodeId !== undefined ? { episodeId: state.recoveryEpisodeId } : {}),
    resumeCommand,
  };
  const { answerCommand, declineCommand } = questionCommands(resumeCommand, question.id);
  // Bounded, so the hub observation that carries the blocker (at most 4 KiB) keeps it; the whole question stays in the class
  // (inspect's openQuestion), and a long blocker was already recorded whole as evidence (boundStopBlocker).
  const asked = clipSentences(question.text.trim(), 400, "(clipped; the whole question is inspect's openQuestion)");
  const ask = `\nWaiting for the operator's answer to question ${question.id}: ${asked}\nAnswer: ${answerCommand}\nor decline: ${declineCommand}`;
  return { question: recorded, blocker: `${blocker.trim()}${ask}` };
}

/**
 * Route `--decline <id>` to the open question when the graph declares no
 * approval of that id and the run's open question has it. Question ids never
 * collide with declared approval ids (`questionRefusal`).
 */
export function routeQuestionDecline<T extends { approval?: { approvalId: string; decision: "approve" | "decline"; reason?: string; operator?: string; inputs?: Record<string, string> }; answer?: AnswerRequest }>(
  state: DurableRunState,
  request: T,
): T {
  const approval = request.approval;
  if (approval === undefined || approval.decision !== "decline" || request.answer !== undefined) return request;
  if ((state.definition.approvals ?? []).some((a) => a.id === approval.approvalId)) return request;
  if (openQuestion(state)?.id !== approval.approvalId) return request;
  const { approval: _approval, ...rest } = request;
  void _approval;
  return {
    ...rest,
    answer: {
      questionId: approval.approvalId,
      decision: "decline",
      ...(approval.reason !== undefined ? { reason: approval.reason } : {}),
      ...(approval.operator !== undefined ? { operator: approval.operator } : {}),
    },
  } as T;
}

/** Why this answer cannot be recorded, or undefined. Checked before the resume changes anything. */
export function answerRefusal(state: DurableRunState, request: AnswerRequest): string | undefined {
  if (state.status === "succeeded" || state.status === "failed") {
    return `run ${state.runId} has ${state.status}; there is no question to ${request.decision}`;
  }
  if (state.status !== "stopped") return `run ${state.runId} is ${state.status}; ${request.decision} a question when it has stopped on one`;
  const open = openQuestion(state);
  if (open === undefined) {
    return `run ${state.runId} waits for no answer: its stop (${state.stopReason ?? "stopped"}) asks no question; only a stop that asks one, or a supervisor's final stop, does`;
  }
  if (open.id !== request.questionId) {
    return `run ${state.runId} waits for an answer to question ${JSON.stringify(open.id)}, not ${JSON.stringify(request.questionId)}`;
  }
  if (request.decision === "answer") {
    const text = request.text ?? "";
    if (text.trim() === "") return "--answer needs a non-empty --text";
    if (text.length > MAX_ANSWER_CHARS) return `--text is ${text.length} characters, more than ${MAX_ANSWER_CHARS}`;
    // Line breaks and tabs are kept; any other control character is refused.
    if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(text)) return "--text holds a control character";
    if (request.reason !== undefined) return "--reason goes with --decline";
  } else {
    if (request.text !== undefined) return "--text goes with --answer";
    if (request.reason !== undefined && request.reason.length > MAX_APPROVAL_REASON) return `--reason is ${request.reason.length} characters, more than ${MAX_APPROVAL_REASON}`;
  }
  return undefined;
}

/** A well-formed question id, for the CLI's own check. */
export function validQuestionId(id: string): boolean {
  return QUESTION_ID.test(id);
}

function payloadOf(state: DurableRunState, open: OpenQuestion, request: AnswerRequest): OperatorAnswerPayload {
  return {
    type: "operator-answer",
    questionId: open.id,
    question: open.text,
    decision: request.decision,
    ...(request.decision === "answer" && request.text !== undefined ? { text: request.text } : {}),
    ...(request.decision === "decline" && request.reason !== undefined && request.reason !== "" ? { reason: request.reason } : {}),
    ...(open.stopReason !== undefined ? { stopReason: open.stopReason } : {}),
    evidenceRefs: open.evidenceRefs,
    ...(open.episodeId !== undefined ? { askedIn: open.episodeId } : {}),
    operator: request.operator ?? "operator",
    at: new Date().toISOString(),
    generation: state.generation,
  };
}

function withEvidence(state: DurableRunState, payload: OperatorAnswerPayload): { state: DurableRunState; ref: string } {
  const ref = newEvidenceRef(state);
  return {
    ref,
    state: {
      ...state,
      evidence: [...state.evidence, { ref, kind: "other", generation: state.generation, origin: OPERATOR_ORIGIN, payload }],
      stateRevision: state.stateRevision + 1,
    },
  };
}

/**
 * Decline the open question: record the decline and leave the run stopped on
 * the same stop, final and no longer waiting for an answer. Called under the
 * run lock, after `answerRefusal`, on the run as it stopped.
 */
export function applyQuestionDecline(state: DurableRunState, request: AnswerRequest): DurableRunState {
  const open = openQuestion(state);
  if (open === undefined || open.id !== request.questionId) throw new Error(`run ${state.runId} waits for no question ${request.questionId}`);
  const recorded = withEvidence(state, payloadOf(state, open, request));
  if (stopQuestion(state)?.id !== open.id) {
    // A question kept past a preflight stop: the decline closes it, and the current stop stays as it is.
    const { pendingQuestion: _pending, ...rest } = recorded.state;
    void _pending;
    return recordRemedy(rest, { condition: `operator declined question ${open.id}`, remedy: "closed the question the supervisor asked; the run's current stop is unchanged", detail: clip(open.text, 500) });
  }
  const cls = state.stopClass!;
  const declined = { at: new Date().toISOString(), evidenceRef: recorded.ref };
  const question: StopQuestion = cls.question !== undefined
    ? { ...cls.question, declined }
    : { id: open.id, text: clip(open.text, 600), askedAt: declined.at, resumeCommand: `graphloom resume ${state.runId}`, declined };
  const why = request.reason !== undefined && request.reason !== "" ? `: ${clip(request.reason, 300)}` : "";
  return recordRemedy(
    {
      ...recorded.state,
      // A declined question leaves an ordinary final stop: the implicit one is not offered again.
      stopClass: { ...cls, retryable: false, question },
      blocker: `the operator declined question ${open.id}${why} (${recorded.ref}); the run stays stopped. The question was: ${clip(open.text, 600)}`,
      stopEvidenceRefs: [...open.evidenceRefs, recorded.ref],
    },
    { condition: `operator declined question ${open.id}`, remedy: "kept the run stopped: the operator declined the supervisor's question", detail: clip(open.text, 500) },
  );
}

/**
 * Record the answer at the resume's new generation and open the recovery
 * episode that starts with it. Called under the run lock after the resume
 * bumped the generation, on the run as it is about to run again; `open` is
 * the question as the run stopped on it. The asking episode's offers carry
 * over: the answer continues its handover.
 */
export function applyAnswer(
  state: DurableRunState,
  open: OpenQuestion,
  request: AnswerRequest,
  askingTrigger: DurableRunState["recoveryTrigger"],
): DurableRunState {
  const payload = payloadOf(state, open, request);
  const recorded = withEvidence(state, payload);
  const file = state.caseFile ?? emptyCaseFile();
  const answers = [
    ...(file.answers ?? []),
    {
      questionId: open.id,
      question: clip(open.text, MAX_CASE_TEXT * 4),
      answer: payload.text ?? "",
      evidenceRef: recorded.ref,
      ...(open.episodeId !== undefined ? { askedIn: open.episodeId } : {}),
      operator: payload.operator,
      at: payload.at,
      generation: state.generation,
    },
  ].slice(-MAX_CASE_ANSWERS);
  const message =
    `The operator answered question ${open.id} that ${open.askedBy === "graph" ? "the graph" : open.episodeId !== undefined ? `episode ${open.episodeId}` : "the supervisor"} stopped on (${recorded.ref}). ` +
    `Question: ${clip(open.text, 800)} Answer: ${clip(payload.text ?? "", 1_000)}`;
  let next: DurableRunState = {
    ...recorded.state,
    caseFile: { ...file, answers },
    mode: "recovery",
    recoveryEpisodeId: `ep-${randomUUID().slice(0, 8)}`,
    recoveryTrigger: {
      code: OPERATOR_ANSWER_TRIGGER,
      message,
      evidenceRefs: [recorded.ref, ...open.evidenceRefs].slice(0, 16),
      ...(askingTrigger?.offers !== undefined && askingTrigger.offers.length > 0 ? { offers: askingTrigger.offers.map((o) => ({ ...o })) } : {}),
    },
  };
  next = recordRemedy(next, {
    condition: `operator answered question ${open.id}`,
    remedy: "opened a recovery episode that starts with the question and the answer, from the run's existing state",
    detail: clip(payload.text ?? "", 500),
    episodeId: next.recoveryEpisodeId!,
  });
  return noteOutcome(next, `the operator answered question ${open.id} (${recorded.ref}); this episode starts with the answer`);
}

function clip(text: string, max: number): string {
  const flat = text.trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}
