// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The words of the answers (design §5.8; design-pr-review-graph.md §6.14), as `wording.ts` is for the report: no answer repeats the
 * pull request's description, and every answer has a short form in everyday words for the first page. An answer that is otherwise valid
 * is sent back for its words `MAX_WORDING_CORRECTIONS` times by the stage that asks; after that, and wherever a validator judges what
 * the stage accepted, `settleAnswer` settles what is left. The evidence is not touched: citations, quotes of the code, searches and the
 * reproduction stay as they were checked. A quote of the description is checked against it and then not kept: what the record holds is
 * that the description says it, and the digest of the description it was found in.
 */
import { createHash } from "node:crypto";
import type { Answer, FinalAnswer, Stated } from "./answers.js";
import type { Necessity } from "./necessity.js";
import type { PinnedText, Question } from "./questions.js";
import { copyProblem, textsIn, type CopyCheck } from "./kit/overlap.js";
import { identifierIn, plainProblem, plainWords, projectWords, unexplainedProblem, unexplainedWords, withMeaning } from "./kit/plainwords.js";
import { splitSentences } from "./kit/sentences.js";
import type { PullFile } from "./kit/snapshot.js";
import { wordCount } from "./kit/concise.js";

/** The words a short answer is asked to keep to: two sentences a reader takes in at a glance. */
export const MAX_SHORT_WORDS = 45;

export interface AnswerWords {
  /** The check against the pull request's description; absent when there is none to repeat. */
  copies?: CopyCheck | undefined;
  /** The profile's `report.glossary`. */
  glossary?: Readonly<Record<string, string>> | undefined;
  files?: ReadonlyArray<Partial<Pick<PullFile, "parsed">>> | undefined;
  /** The pull request's text, whose digest a quote of the description leaves. */
  pinned?: readonly PinnedText[] | undefined;
}

/** The fields of an answer that hold code, a place, an id or a verdict, never a sentence of the answerer's own. */
const NOT_PROSE: ReadonlySet<string> = new Set([
  "question", "status", "citations", "searches", "inventory", "metrics", "proposal", "name", "cites", "uses", "outcome", "case", "command", "quote", "quotes", "digest", "source", "path", "tree", "symbol", "id", "kind", "verdict", "conclusion", "canHappen", "effect", "principle", "pattern", "statements", "changed", "evidence", "equivalent",
]);

/** What stands where every sentence of a text only repeated the description. */
const LEFT = "The cited code shows it; nothing more was said.";

/** The check for one answer: what it quotes from the code and the documents it cites may be said again. */
function checkFor(a: Pick<Answer, "citations">, copies: CopyCheck | undefined): CopyCheck | undefined {
  const quotes = a.citations.map((c) => c.quote).filter((q) => q.trim() !== "");
  return copies === undefined || quotes.length === 0 ? copies : copies.allowing(quotes);
}

/** Whether a finding holds what a program printed: output is evidence, whatever the description pasted. */
const isOutput = (f: Answer["finding"]): boolean => f !== undefined && (f.outcome === "fails-on-base" || f.outcome === "passes-on-base");

/** What the words of otherwise valid answers owe: the reasons they are sent back for, a bounded number of times. */
export function answerWordProblems(answers: readonly Answer[], w: AnswerWords): string[] {
  const out: string[] = [];
  const words = projectWords((w.files ?? []).filter((f): f is Pick<PullFile, "parsed"> => f.parsed !== undefined), w.glossary);
  for (const a of answers) {
    const copies = checkFor(a, w.copies);
    if (copies !== undefined) {
      for (const { at, text } of textsIn(isOutput(a.finding) ? { ...a, finding: { ...a.finding, observed: "" } } : a, NOT_PROSE)) {
        if (copies.run(text) !== undefined) out.push(copyProblem(`${a.question} ${at}`, text, copies));
      }
    }
    const short = (a.short ?? "").trim();
    const what = `${a.question}: the short answer`;
    if (short === "") { out.push(`${what} is empty: say the answer in one or two sentences of everyday words`); continue; }
    if (wordCount(short) > MAX_SHORT_WORDS) out.push(`${what} is ${wordCount(short)} words, more than ${MAX_SHORT_WORDS}`);
    const plain = plainProblem(what, short);
    if (plain !== undefined) out.push(plain);
    out.push(...unexplainedWords([{ what, text: short }], words).map(unexplainedProblem));
  }
  return out;
}

/** The digest of the pull request's text of one source, which stands for a quote that is not kept. */
export const sourceDigest = (source: PinnedText["source"], pinned: readonly PinnedText[]): string =>
  createHash("sha256").update(pinned.filter((p) => p.source === source).map((p) => p.text.replace(/\s+/g, " ").trim()).join("\n")).digest("hex").slice(0, 16);

type Quoted = { source: PinnedText["source"] | "none"; quote: string; digest?: string };

/** A quote as the record keeps it: one of the description, or of a commit message that copies it, leaves the digest of its source. */
function keptQuote<T extends Quoted>(q: T, w: AnswerWords): T {
  if (q.source === "none" || q.quote === "" || q.source === "issue" || q.source === "title") return q;
  if (q.source !== "body" && w.copies?.run(q.quote) === undefined) return q;
  return { ...q, quote: "", digest: sourceDigest(q.source, w.pinned ?? []) };
}

/** Whether a quote the record did not keep still stands: the text it was found in is the same. */
export const strippedQuoteHolds = (q: Quoted, pinned: readonly PinnedText[]): boolean => q.source !== "none" && q.quote === "" && q.digest !== undefined && q.digest === sourceDigest(q.source, pinned);

/** The text without its copied sentences. A line that opens with a label (`Deviates:`) keeps the label. */
function dropped(text: string, copies: CopyCheck): string {
  if (copies.run(text) === undefined) return text;
  const lines = text.split("\n").map((line) => {
    if (copies.run(line) === undefined) return line;
    const label = /^\s*(?:[-*]\s+)?[A-Z][A-Za-z ]{1,30}:/.exec(line)?.[0];
    if (label === undefined) return copies.drop(line);
    const rest = copies.drop(line.slice(label.length).trim());
    return `${label} ${rest === "" ? LEFT : rest}`;
  });
  const kept = copies.drop(lines.join("\n"));
  return kept.trim() === "" && text.trim() !== "" ? LEFT : kept;
}

/** Every prose field of `value` without its copied sentences. */
function withoutDescription<T>(value: T, copies: CopyCheck): T {
  const walk = (v: unknown, key: string): unknown => {
    if (NOT_PROSE.has(key)) return v;
    if (typeof v === "string") return dropped(v, copies);
    if (Array.isArray(v)) return v.map((x) => (typeof x === "string" ? dropped(x, copies) : walk(x, "")));
    if (v !== null && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, k)]));
    return v;
  };
  return walk(value, "") as T;
}

/** N1's result without its copied sentences; its citations are as they were. */
function necessityWithout(n: Necessity, copies: CopyCheck): Necessity {
  const t = (s: string): string => dropped(s, copies);
  return {
    ...n,
    rationale: t(n.rationale),
    problem: { ...n.problem, claim: t(n.problem.claim), explanation: t(n.problem.explanation), trace: n.problem.trace.map((s) => ({ ...s, step: t(s.step) })) },
    reproduction: t(n.reproduction),
    design: { ...n.design, explanation: t(n.design.explanation) },
    principles: n.principles.map((p) => ({ ...p, explanation: t(p.explanation) })),
    ...(n.findings !== undefined ? { findings: n.findings.map((f) => ({ ...f, claim: t(f.claim), explanation: t(f.explanation) })) } : {}),
    alternatives: { ...n.alternatives, explanation: t(n.alternatives.explanation) },
  };
}

/** What a short answer says when the answer has none in everyday words: its status, with where the answer is. */
const BY_STATUS: Record<Answer["status"], string> = {
  answered: "Yes, this was settled; the appendix has the answer and its evidence.",
  "partially answered": "Only part of this could be settled; the appendix says which part.",
  "needs author": "Only the author can answer this; the appendix says what was looked at.",
};

/**
 * The short answer the first page shows: the answerer's own when it has one, else the first sentences of the answer that hold no code,
 * else what its status says. Always whole sentences in everyday words.
 */
export function shortOf(a: { short?: string | undefined; answer: string; status: string }, glossary: Readonly<Record<string, string>> = {}, copies?: CopyCheck): string {
  const own = (a.short ?? "").trim();
  for (const said of [own === LEFT ? "" : own, firstPlain(a.answer) ?? ""]) {
    const text = settledShort(said, glossary, copies);
    if (text !== "") return text;
  }
  return settledShort(BY_STATUS[a.status as Answer["status"]] ?? BY_STATUS["needs author"], glossary, undefined);
}

/** A short answer in words, with no copied sentence and the glossary's meanings, until nothing changes: one of these may call for another. */
function settledShort(said: string, glossary: Readonly<Record<string, string>>, copies: CopyCheck | undefined): string {
  let text = said;
  for (let pass = 0; pass < 100; pass += 1) {
    const plain = plainWords(text);
    let next = copies === undefined ? plain : copies.drop(plain).trim();
    const first = unexplainedWords([{ what: "short", text: next }], Object.keys(glossary))[0];
    if (first !== undefined) next = withMeaning(next, first.word, glossary[first.word]!);
    if (next === text) break;
    text = next;
  }
  return text;
}

/** The opening sentences of a text that are plain, up to the length of a short answer; undefined when the first is not. */
function firstPlain(text: string): string | undefined {
  const kept: string[] = [];
  for (const s of splitSentences(text)) {
    if (identifierIn(s) !== undefined || wordCount([...kept, s].join(" ")) > MAX_SHORT_WORDS) break;
    kept.push(s);
  }
  return kept.length === 0 ? undefined : kept.join(" ");
}

/** An answer as the record holds it: no copied sentence, no quote of the description, and a short form in everyday words. Settling a settled answer changes nothing. */
export function settleAnswer(f: FinalAnswer, w: AnswerWords): FinalAnswer {
  const copies = checkFor(f, w.copies);
  const { necessity, ...rest } = f;
  const clean = copies === undefined ? rest : { ...withoutDescription(rest, copies), ...(isOutput(f.finding) ? { finding: { ...withoutDescription(f.finding!, copies), observed: f.finding!.observed } } : {}) };
  const stated: Stated | undefined = clean.stated === undefined ? undefined : keptQuote(clean.stated, w);
  const n = necessity === undefined ? undefined : copies === undefined ? necessity : necessityWithout(necessity, copies);
  const short = shortOf(clean, w.glossary, copies);
  return {
    ...clean,
    short,
    ...(stated !== undefined ? { stated } : {}),
    ...(n !== undefined ? { necessity: { ...n, ...(n.short !== undefined ? { short } : {}), problem: { ...n.problem, quotes: n.problem.quotes.map((q) => keptQuote(q, w)) } } } : {}),
  };
}

/** What the first page asks, in everyday words: the question's kind, about the change's own title. */
export function pageQuestion(q: Pick<Question, "type">, title?: string): string {
  const about = title === undefined || title.trim() === "" ? "" : `: “${plainWords(title).replace(/[.!?]+$/, "")}”`;
  switch (q.type) {
    case "necessity": return "Is this change needed?";
    case "purpose": return `What is this part for${about}?`;
    case "existing-feature": return `Does the project already have this${about}?`;
    case "bug-real": return "Is the reported bug real?";
    case "design-decision": return "Was the old behavior intended?";
    case "test-gap": return "Why did the tests not catch the bug?";
    case "design-match": return "Does the change match its design?";
  }
  return "Another question about the change.";
}
