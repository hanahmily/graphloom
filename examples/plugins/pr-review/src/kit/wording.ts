// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The wording of a report (design-pr-review-graph.md §6.14): no text repeats the pull request's description, and the first page is in
 * everyday words, with no code. A result that is otherwise valid is sent back for its words `MAX_WORDING_CORRECTIONS` times; after that,
 * and wherever a validator judges a result the graph accepted, `settleWording` settles what is left: a copied sentence is dropped whole,
 * code on the first page is said in words, and a glossary word nothing explains gets the maintainer's meaning. Settling is a pure function of
 * the result, so the graph and the validators always hold the same report, and it leaves a result with nothing to settle as it is.
 */
import { CHECK_LISTS, MAX_BULLET_CHARS, MAX_CHANGE_SENTENCE_CHARS, MAX_CHANGE_TITLE_CHARS, type Bullet } from "./briefing.js";
import { emptyExample, MAX_EXAMPLE_LABEL_CHARS, MAX_EXAMPLE_PLAIN_WORDS, MAX_READ_FIRST_CHARS, MAX_SUMMARY_WORDS, newcomerProblems, wordCount } from "./concise.js";
import { copyProblem, textsIn, withoutCopies, type CopyCheck } from "./overlap.js";
import { plainProblem, plainWords, projectWords, unexplainedProblem, unexplainedWords, withMeaning } from "./plainwords.js";
import { MAX_ITEM_CHARS, MAX_NOTE_CHARS, MAX_OVERVIEW_CHARS, MAX_PART_CHARS, MAX_PURPOSE_CHARS, restOf, type ReporterOutput } from "./report.js";
import { splitSentences } from "./sentences.js";
import type { PullFile } from "./snapshot.js";

export interface WordingContext {
  files: readonly PullFile[];
  glossary?: Readonly<Record<string, string>> | undefined;
  /** The check against the pull request's description; absent when there is no description to repeat. */
  copies?: CopyCheck | undefined;
}

/** The fields that hold code, a place or an id, never a sentence. */
const NOT_PROSE: ReadonlySet<string> = new Set(["path", "side", "symbol", "id", "kind", "feature", "coreFiles", "facts", "from", "to"]);

/** The texts of a report without the example's quoted evidence, which is code of the diff. */
const proseOf = (o: ReporterOutput): Omit<ReporterOutput, "example"> & { example: Record<string, string> } => ({
  ...o,
  example: { label: o.example.label, request: o.example.request, beforeResult: o.example.beforeResult, result: o.example.result },
});

/** The texts of the first page, in the order a reader meets them. */
function pageTexts(o: ReporterOutput): Array<{ what: string; text: string }> {
  return [
    { what: "the purpose", text: o.purpose.text },
    { what: "the example's label", text: o.example.label },
    { what: "the example's request", text: o.example.request },
    { what: "the example's beforeResult", text: o.example.beforeResult },
    { what: "the example's result", text: o.example.result },
    { what: "the overview", text: o.overview },
    ...o.whatsNew.flatMap((w, i) => [
      { what: `the title of whatsNew ${i + 1}`, text: w.title },
      { what: `the overview of whatsNew ${i + 1}`, text: w.overview },
    ]),
  ];
}

/** The labels of the drawings, which the first page shows too: a few words each, so they are held to "no code" and not to an explanation. */
const drawingTexts = (o: ReporterOutput): Array<{ what: string; text: string }> =>
  o.features.flatMap((f, i) => [
    { what: `the name of feature ${i + 1}`, text: f.name },
    { what: `the summary of feature ${i + 1}`, text: f.summary },
    ...f.stages.map((s) => ({ what: `the label of stage ${JSON.stringify(s.id)} of feature ${i + 1}`, text: s.label })),
    ...f.flows.map((l, k) => ({ what: `the label of flow ${k + 1} of feature ${i + 1}`, text: l.label })),
  ]);

const MAX_OVERVIEW_SENTENCES = 6;

/** The lengths the reporter is asked to keep: a text over one is sent back, and is shown whole when it stays so. */
function lengthProblems(o: ReporterOutput): string[] {
  const out: string[] = [];
  const chars = (what: string, text: string, max: number): void => {
    if (text.length > max) out.push(`${what} is ${text.length} characters, more than ${max}: say less, in whole sentences`);
  };
  chars("the purpose text", o.purpose.text, MAX_PURPOSE_CHARS);
  chars("the overview", o.overview, MAX_OVERVIEW_CHARS);
  const sentences = splitSentences(o.overview).length;
  if (sentences > MAX_OVERVIEW_SENTENCES) out.push(`the overview has ${sentences} sentences; two to four describe the mechanism of the whole change`);
  const words = wordCount(o.purpose.text) + wordCount(o.overview);
  if (words > MAX_SUMMARY_WORDS) out.push(`the summary text (purpose and overview together) is ${words} words, more than ${MAX_SUMMARY_WORDS}: say what the change does for a user in plain words`);
  chars("example: label", o.example.label, MAX_EXAMPLE_LABEL_CHARS);
  for (const name of ["request", "beforeResult", "result"] as const) if (wordCount(o.example[name]) > MAX_EXAMPLE_PLAIN_WORDS) out.push(`example: ${name} is ${wordCount(o.example[name])} words, more than ${MAX_EXAMPLE_PLAIN_WORDS}`);
  o.readFirst.forEach((r, i) => chars(`readFirst ${i + 1}: the line`, r.why, MAX_READ_FIRST_CHARS));
  o.whatsNew.forEach((w, i) => {
    chars(`whatsNew ${i + 1}: the title`, w.title, MAX_CHANGE_TITLE_CHARS);
    chars(`whatsNew ${i + 1}: the overview`, w.overview, MAX_CHANGE_SENTENCE_CHARS);
    chars(`whatsNew ${i + 1}: the text`, w.text, MAX_BULLET_CHARS);
  });
  for (const list of CHECK_LISTS) o.check[list].forEach((b, i) => chars(`check.${list} ${i + 1}: the text`, b.text, MAX_BULLET_CHARS));
  for (const s of o.sections) {
    s.items.forEach((item, i) => {
      const at = `${s.id} item ${i + 1}`;
      chars(`${at}: the text`, item.text, MAX_ITEM_CHARS);
      item.state.forEach((e, k) => {
        for (const { at: field, text } of textsIn({ scope: e.scope, initial: e.initial, transitions: e.transitions, reads: e.reads }, NOT_PROSE)) chars(`${at} state ${k + 1}: ${field}`, text, MAX_PART_CHARS);
      });
      item.behavior.forEach((b, k) => { for (const name of ["case", "before", "after"] as const) chars(`${at} behavior ${k + 1}: ${name}`, b[name], MAX_PART_CHARS); });
    });
  }
  o.notes.forEach((n, i) => chars(`note ${i + 1}`, n, MAX_NOTE_CHARS));
  return out;
}

/** What the words of an otherwise valid report owe: the reasons it is sent back for, a bounded number of times. */
export function wordingProblems(o: ReporterOutput, ctx: WordingContext): string[] {
  const out = lengthProblems(o);
  // Written for a newcomer (concise.ts): short sentences, the problem first, a worked example with values.
  newcomerProblems({ purpose: o.purpose.text, overview: o.overview, example: o.example, readFirst: o.readFirst, terms: o.terms, rest: restOf(o) }, out);
  if (ctx.copies !== undefined) {
    for (const { at, text } of textsIn(proseOf(o), NOT_PROSE)) {
      if (ctx.copies.run(text) !== undefined) out.push(copyProblem(at, text, ctx.copies));
    }
  }
  const page = pageTexts(o);
  for (const { what, text } of [...page, ...drawingTexts(o)]) {
    const p = plainProblem(what, text);
    if (p !== undefined) out.push(p);
  }
  out.push(...unexplainedWords(page, projectWords(ctx.files, ctx.glossary)).map(unexplainedProblem));
  return out;
}

/** What stands in for a text of the first page or the appendix that was dropped whole. */
const LEFT = {
  title: "Another part of the change",
  overview: "What it does is told in the appendix.",
  cited: "See the cited code.",
  file: "One of the files the change is made in.",
  feature: "The path of the data",
  step: "a step of the path",
} as const;

/** The passes settling takes at most; each but the last changes the report, and every one shortens it or explains one word more. */
const MAX_SETTLE_PASSES = 100;

/**
 * `output` with its wording settled (see the module's comment). One change may call for another (code said in words may complete a copied
 * sentence; a meaning may use another word of the glossary), so it runs until nothing changes: settling a settled report changes nothing.
 */
export function settleWording(output: ReporterOutput, ctx: WordingContext): ReporterOutput {
  let o = output;
  for (let pass = 0; pass < MAX_SETTLE_PASSES; pass += 1) {
    const next = settleOnce(o, ctx);
    if (JSON.stringify(next) === JSON.stringify(o)) return o;
    o = next;
  }
  return o;
}

function settleOnce(output: ReporterOutput, ctx: WordingContext): ReporterOutput {
  let o = output;
  if (ctx.copies !== undefined && textsIn(proseOf(o), NOT_PROSE).some((t) => ctx.copies!.run(t.text) !== undefined)) {
    const { example, ...rest } = withoutCopies(proseOf(o), ctx.copies, NOT_PROSE, "");
    const or = (text: string, left: string): string => (text.trim() === "" ? left : text);
    const bullets = (list: readonly Bullet[]): Bullet[] => list.filter((b) => b.text.trim() !== "");
    // An example told only in the author's words is no example of the report's: it goes whole, never in part.
    const gone = (["label", "request", "beforeResult", "result"] as const).some((k) => o.example[k].trim() !== "" && example[k]!.trim() === "");
    o = {
      ...rest,
      example: gone ? emptyExample() : { ...o.example, label: example.label!, request: example.request!, beforeResult: example.beforeResult!, result: example.result! },
      whatsNew: rest.whatsNew.map((w) => ({ ...w, title: or(w.title, LEFT.title), overview: or(w.overview, LEFT.overview), text: or(w.text, LEFT.cited) })),
      features: rest.features.map((f) => ({ ...f, name: or(f.name, LEFT.feature), summary: or(f.summary, LEFT.cited), stages: f.stages.map((s) => ({ ...s, label: or(s.label, LEFT.step) })), flows: f.flows.map((l) => ({ ...l, label: or(l.label, LEFT.step) })) })),
      check: { surfaces: bullets(rest.check.surfaces), behavior: bullets(rest.check.behavior), compatibility: bullets(rest.check.compatibility), risks: bullets(rest.check.risks), tests: bullets(rest.check.tests) },
      areas: rest.areas.filter((a) => a.label.trim() !== ""),
      readFirst: rest.readFirst.map((r) => ({ ...r, why: or(r.why, LEFT.file) })),
      terms: rest.terms.filter((t) => t.term.trim() !== "" && t.meaning.trim() !== ""),
      sections: rest.sections.map((s) => ({
        ...s,
        items: s.items.map((i) => ({
          ...i,
          text: or(i.text, LEFT.cited),
          state: i.state.map((e) => ({ ...e, scope: or(e.scope, LEFT.cited), initial: or(e.initial, LEFT.cited), transitions: e.transitions.map((t) => ({ ...t, when: or(t.when, LEFT.cited), effect: or(t.effect, LEFT.cited) })), reads: e.reads.map((r) => ({ ...r, where: or(r.where, LEFT.cited), decision: or(r.decision, LEFT.cited) })) })),
          behavior: i.behavior.map((b) => ({ case: or(b.case, LEFT.cited), before: or(b.before, LEFT.cited), after: or(b.after, LEFT.cited) })),
        })),
      })),
      notes: rest.notes.filter((n) => n.trim() !== ""),
    };
  }
  // The first page holds no code: what is left of it is said in words.
  o = {
    ...o,
    purpose: { text: plainWords(o.purpose.text) },
    overview: plainWords(o.overview),
    example: { ...o.example, label: plainWords(o.example.label), request: plainWords(o.example.request), beforeResult: plainWords(o.example.beforeResult), result: plainWords(o.example.result) },
    whatsNew: o.whatsNew.map((w) => ({ ...w, title: plainWords(w.title), overview: plainWords(w.overview) })),
    features: o.features.map((f) => ({ ...f, name: plainWords(f.name), summary: plainWords(f.summary), stages: f.stages.map((s) => ({ ...s, label: plainWords(s.label) })), flows: f.flows.map((l) => ({ ...l, label: plainWords(l.label) })) })),
  };
  // A glossary word the first page uses unexplained gets the maintainer's own meaning, once, where it is first used.
  for (const { word, what } of unexplainedWords(pageTexts(o), Object.keys(ctx.glossary ?? {}))) {
    const meaning = ctx.glossary![word]!;
    const part = /^the (title|overview) of whatsNew (\d+)$/.exec(what);
    if (part !== null) {
      const field = part[1] as "title" | "overview";
      o = { ...o, whatsNew: o.whatsNew.map((w, i) => (i + 1 === Number(part[2]) ? { ...w, [field]: withMeaning(w[field], word, meaning) } : w)) };
    } else if (what === "the purpose") o = { ...o, purpose: { text: withMeaning(o.purpose.text, word, meaning) } };
    else if (what === "the overview") o = { ...o, overview: withMeaning(o.overview, word, meaning) };
    else {
      const field = what.replace("the example's ", "") as "label" | "request" | "beforeResult" | "result";
      o = { ...o, example: { ...o.example, [field]: withMeaning(o.example[field], word, meaning) } };
    }
  }
  return o;
}
