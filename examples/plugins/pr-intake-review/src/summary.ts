// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The top of `review.html` (design §6.11): what a maintainer needs at a glance. A summary box (the kind of change, what it
 * does, why, and the verdicts), the open items for the author with their evidence, and the questions and answers as one
 * table. Plain words, not ids: each question is named by what it asks. Plugin code only, deterministic, no script; every
 * text goes through `esc`.
 */
import { prose } from "./prose.js";
import type { HtmlInput, ReportDoc } from "./html.js";
import type { Example, ReadFirst, Term } from "./kit/concise.js";
import { clip, esc } from "./kit/escape.js";
import { clipSentences, clipWords, LIMITS, type Limits } from "./budget.js";
import { effectiveConclusion, NECESSITY_ID } from "./necessity.js";
import { OPEN_ITEMS_LABEL, ROUND1_LABEL, type Round1Issue, type Round1Kind } from "./round1.js";
import { BUG_TYPE, DECISION_TYPE, DESIGN_TYPE, TEST_GAP_TYPE } from "./questions.js";

type Tone = "ok" | "warn" | "bad" | "grey";

/** What a verdict tile says: a label, the verdict in a word or two, its tone, and the sentence behind it. */
export interface Verdict {
  label: string;
  value: string;
  tone: Tone;
  why: string;
}

export interface Finding {
  outcome: string;
  case: string;
  command: string;
  observed: string;
  statement: string;
}

type QaQuestion = NonNullable<HtmlInput["qa"]>["questions"][number];

/** The places the summary links to; `cite` writes a citation as a link to the file at the pinned commit. */
export interface SummaryLinks {
  appendix: string;
  cite: (c: { path: string; side?: string; tree?: string; start: number; end: number }) => string;
}

export const KIND_NAMES: Record<string, string> = { feature: "New feature", fix: "Bug fix", mixed: "Feature or fix" };

const CONCLUSION_WORDS: Record<string, { value: string; tone: Tone }> = {
  necessary: { value: "needed", tone: "ok" },
  questionable: { value: "questionable", tone: "warn" },
  unnecessary: { value: "not needed", tone: "bad" },
  "needs author": { value: "unclear", tone: "grey" },
};

const STATUS_WORDS: Record<string, { value: string; tone: Tone }> = {
  answered: { value: "answered", tone: "ok" },
  "partially answered": { value: "partly answered", tone: "warn" },
  "needs author": { value: "needs the author", tone: "bad" },
  unanswered: { value: "not answered", tone: "grey" },
};

const badge = (tone: Tone, text: string): string => `<span class="badge ${tone}">${esc(text)}</span>`;

/** The finding of a B1 or B2 answer, or undefined when the question carries none. */
export function findingOf(q: QaQuestion | undefined): Finding | undefined {
  const f = (q?.answer as { finding?: Finding } | undefined)?.finding;
  return f !== undefined && f.outcome !== "none" ? f : undefined;
}

const questionOf = (i: HtmlInput, type: string): QaQuestion | undefined => i.qa?.questions.find((q) => q.type === type);

/** The verdict tiles of the summary: necessity always, then for a fix whether the bug is real and whether it is by design. */
export function verdicts(i: HtmlInput): Verdict[] {
  const out: Verdict[] = [];
  const n = i.necessity;
  const skipped = i.qa?.roundsSkipped;
  if (n === undefined) out.push({ label: "Is it needed?", value: skipped !== undefined ? "skipped" : "pending", tone: "grey", why: skipped?.note ?? "the question is answered after the report" });
  else {
    const c = effectiveConclusion(n.final);
    const w = CONCLUSION_WORDS[c] ?? { value: c, tone: "grey" as Tone };
    out.push({ label: "Is it needed?", value: w.value, tone: w.tone, why: n.final.necessity?.rationale ?? "" });
  }
  const bug = questionOf(i, BUG_TYPE);
  if (bug !== undefined) {
    const f = findingOf(bug);
    const o = f?.outcome;
    out.push(
      o === "fails-on-base"
        ? { label: "Is the bug real?", value: "reproduced", tone: "ok", why: "A test written for the report fails on the base." }
        : o === "passes-on-base"
          ? { label: "Is the bug real?", value: "not reproduced", tone: "bad", why: "The test written for the report passes on the base." }
          : { label: "Is the bug real?", value: o === "not-run" ? "not run" : "pending", tone: "warn", why: f?.observed ?? "The reproduction was not run." },
    );
  }
  const dec = questionOf(i, DECISION_TYPE);
  if (dec !== undefined) {
    const o = findingOf(dec)?.outcome;
    out.push(
      o === "design-decision" || o === "compromise"
        ? { label: "By design?", value: o === "compromise" ? "a compromise" : "a design decision", tone: "bad", why: findingOf(dec)?.statement ?? "" }
        : o === "not-a-decision"
          ? { label: "By design?", value: "no", tone: "ok", why: "Nothing in the base says this behavior is intended." }
          : { label: "By design?", value: "unclear", tone: "warn", why: "" },
    );
  }
  const gap = questionOf(i, TEST_GAP_TYPE);
  if (gap !== undefined) {
    const f = findingOf(gap);
    const o = f?.outcome;
    out.push(
      o === "gap-closed"
        ? { label: "Test gap closed?", value: "yes", tone: "ok", why: f?.statement ?? "" }
        : o === "symptom-only"
          ? { label: "Test gap closed?", value: "only the symptom", tone: "bad", why: f?.observed ?? "" }
          : o === "not-closed"
            ? { label: "Test gap closed?", value: "no test", tone: "bad", why: f?.statement ?? "" }
            : { label: "Test gap closed?", value: "unclear", tone: "warn", why: "" },
    );
  }
  const design = questionOf(i, DESIGN_TYPE);
  if (design !== undefined) {
    const f = findingOf(design);
    const o = f?.outcome;
    out.push(
      o === "matches"
        ? { label: "Matches its design?", value: "yes", tone: "ok", why: f?.statement ?? "" }
        : o === "deviates"
          ? { label: "Matches its design?", value: "no", tone: "bad", why: f?.observed ?? "" }
          : { label: "Matches its design?", value: o === "design-not-found" ? "design not found" : "unclear", tone: "warn", why: f?.statement ?? "" },
    );
  }
  return out;
}

const tile = (v: Verdict): string => `<span class="tile ${v.tone} vt" title="${esc(v.why)}"><small>${esc(v.label)}</small><strong>${esc(v.value)}</strong></span>`;

export const sentences = (text: string, n: number): string => {
  // A sentence ends at . ! or ? followed by a space and a capital (or a quote); a dot inside `validation.ts` ends nothing.
  const flat = text.replace(/\s+/g, " ").trim();
  const out: string[] = [];
  let from = 0;
  for (const m of flat.matchAll(/[.!?](?=\s+["'`(A-Z])/g)) {
    out.push(flat.slice(from, m.index + 1));
    from = m.index + 1;
    if (out.length === n) break;
  }
  if (out.length < n && from < flat.length) out.push(flat.slice(from));
  return out.join("").trim();
};

/** The line naming the pull request this one is stacked on, so a reader knows what is inherited. */
function stackHtml(r: ReportDoc, lim: Limits): string {
  const st = r.stack;
  if (st === undefined) return "";
  const title = lim.stack === 0 ? "" : `${esc(clipWords(st.title, lim.stack))}: `;
  return `<p class="stack"><strong>Stacked on #${st.number}.</strong> <span class="muted">${title}${st.inherited} inherited commit${st.inherited === 1 ? "" : "s"}, ${st.own} new; the inherited changes are folded.</span></p>`;
}

/** The one concrete example, in plain words: what a user does and what they get, before and now; the quoted evidence is folded. */
function exampleHtml(e: Example | undefined, lim: Limits): string {
  if (e === undefined || e.kind === "none") return "";
  const label = e.kind === "fix" ? "Before and after" : "Example";
  if (lim.example === 0 || !e.request || !e.result) return `<p class="exm"><strong>${label}.</strong> ${esc(clipWords(e.label, 14))}</p>`;
  const row = (name: string, text: string): string => (text === "" ? "" : `<div class="exc"><small>${name}</small><p>${esc(clipWords(text, lim.example))}</p></div>`);
  const evidence = `<details class="also"><summary>from the code</summary><pre>${esc([`input: ${e.input}`, ...(e.before !== "" ? [`before: ${e.before}`] : []), `after: ${e.after}`].join("\n"))}</pre><div class="muted">${esc(`${e.cite.path}:${e.cite.start}${e.cite.end > e.cite.start ? `-${e.cite.end}` : ""}`)}</div></details>`;
  return `<div class="exm"><strong>${label}.</strong> ${esc(clipWords(e.label, 14))}<div class="exg">${row("You do", e.request)}${row("Before", e.beforeResult)}${row(e.kind === "fix" ? "Now" : "You get", e.result)}</div>${evidence}</div>`;
}

/** The files to read first, one line each. */
function readFirstHtml(list: readonly ReadFirst[] | undefined, lim: Limits): string {
  if (list === undefined || list.length === 0) return "";
  return `<div class="rf"><strong>Read these first.</strong><ol>${list.map((x) => `<li><code>${esc(x.path)}</code> ${lim.readFirst === 0 ? "" : `<span class="muted">${esc(clipWords(x.why, lim.readFirst))}</span>`}</li>`).join("")}</ol></div>`;
}

/** The terms the summary text uses, each in one plain sentence, so a reader who has never seen the project can follow; folded whole when the level of the page leaves no room. */
function termsHtml(terms: readonly Term[] | undefined, lim: Limits): string {
  if (terms === undefined || terms.length === 0) return "";
  const list = (items: readonly Term[]): string => `<ul class="terms">${items.map((t) => `<li><strong>${esc(t.term)}</strong>: ${esc(clipWords(t.meaning, Math.max(lim.terms, 12)))}</li>`).join("")}</ul>`;
  if (lim.termCount === 0) return `<details class="also"><summary>Terms used (${terms.length})</summary>${list(terms)}</details>`;
  const shown = terms.slice(0, lim.termCount);
  const rest = terms.slice(lim.termCount);
  return `<div class="trm"><strong>Terms used.</strong>${list(shown)}${rest.length === 0 ? "" : `<details class="also"><summary>${rest.length} more term${rest.length === 1 ? "" : "s"}</summary>${list(rest)}</details>`}</div>`;
}

/** The summary box: the kind, what the change does and why in a few sentences, the verdicts, the open-item count and the size. */
export function summarySection(i: HtmlInput, open: readonly Round1Issue[] | undefined, files: number, added: number, deleted: number, checks: { passed: number; failed: number; pending: number; total: number }, lim: Limits = LIMITS[0]!): string {
  const r = i.report;
  const kind = i.qa?.kind;
  const kindTile = kind === undefined ? "" : `<span class="tile grey vt" title="${esc(i.qa?.kindWhy ?? "")}"><small>Kind</small><strong>${esc(KIND_NAMES[kind] ?? kind)}</strong></span>`;
  const openTile =
    open === undefined
      ? `<span class="tile grey vt"><small>${esc(OPEN_ITEMS_LABEL)}</small><strong>pending</strong></span>`
      : `<a class="tile ${open.length > 0 ? "bad" : "ok"} vt" href="#open-items" title="${esc(open.length === 0 ? "Round 1 found nothing for the author to settle." : "Round 1 found these for the author to settle.")}"><small>${esc(OPEN_ITEMS_LABEL)}</small><strong>${open.length}</strong></a>`;
  const overview = r.summary.overview;
  const purpose = r.summary.purpose;
  const checkTone: Tone = checks.total === 0 ? "grey" : checks.failed > 0 ? "bad" : checks.pending > 0 ? "warn" : "ok";
  const size = [
    `<span class="tile grey vt"><small>Size</small><strong>${files} file${files === 1 ? "" : "s"}</strong><span class="sz"><span class="plus">+${added}</span> <span class="minus">−${deleted}</span></span></span>`,
    `<span class="tile ${checkTone} vt" title="${esc(`${checks.passed} of ${checks.total} GitHub checks passed`)}"><small>GitHub checks</small><strong>${checks.total === 0 ? "none" : `${checks.passed}/${checks.total}`}</strong>${checks.failed > 0 ? `<span class="sz">${checks.failed} failed</span>` : checks.pending > 0 ? `<span class="sz">${checks.pending} pending</span>` : ""}</span>`,
  ].join("");
  return [
    `<section class="vis sum" id="summary"><h2>Summary</h2>`,
    `<div class="tiles">${kindTile}${verdicts(i).map(tile).join("")}${openTile}${size}</div>`,
    // For a reader who has never seen the project: the problem first, one worked example of it, then what the change does and the words it uses.
    purpose === null ? "" : `<p class="why"><strong>The problem.</strong> ${prose(clipWords(purpose.text, lim.purpose))}${purpose.source === "stated" ? ` <span class="muted">(stated by the author)</span>` : ` <span class="muted">(inferred from the change)</span>`}</p>`,
    exampleHtml(r.summary.example, lim),
    overview === null ? "" : `<p class="what"><strong>What the change does.</strong> ${prose(clipSentences(overview, lim.overview))}</p>`,
    termsHtml(r.summary.terms, lim),
    stackHtml(r, lim),
    readFirstHtml(r.readFirst, lim),
    `</section>`,
  ].join("");
}

// ---- naming the questions ----

/** The title of the change a question is about, from the briefing's list of changes or the report's items. */
export function itemTitle(r: ReportDoc, item: string): string {
  const w = /^W(\d+)$/.exec(item);
  if (w !== null) return r.briefing.whatsNew[Number(w[1]) - 1]?.title ?? item;
  const it = r.sections.flatMap((s) => s.items).find((x) => x.id === item);
  return it !== undefined ? clip(it.text, 90) : item;
}

/** A question as its asker would say it, for a reader who has not seen the ids. */
export function questionName(r: ReportDoc, q: Pick<QaQuestion, "id" | "type" | "item" | "symbol" | "function">): string {
  switch (q.type) {
    case "necessity":
      return "Is this change needed?";
    case BUG_TYPE:
      return "Is the bug real?";
    case DECISION_TYPE:
      return "Is the behavior a design decision or compromise?";
    case TEST_GAP_TYPE:
      return "Why did the existing tests not catch the bug?";
    case DESIGN_TYPE:
      return "Does the change match its design?";
    case "purpose":
      return `Why: ${itemTitle(r, q.item)}`;
    case "existing-feature":
      return `Does the codebase already have: ${itemTitle(r, q.item)}`;
    default:
      return q.id;
  }
}

// ---- evidence ----

/** A B1 or B2 finding as evidence: the result, then for B1 the command and what it printed with the case folded, for B2 the quoted statement. */
export function findingHtml(f: Finding, type: string, cap?: number): string {
  // `cap` (words) limits what the page shows of the free texts above a fold; the appendix passes none and shows them whole.
  const capped = (text: string, chars: number): string => (cap === undefined ? clip(text, chars) : clipWords(clip(text, chars), cap));
  if (type === BUG_TYPE) {
    const tone: Tone = f.outcome === "fails-on-base" ? "ok" : f.outcome === "passes-on-base" ? "bad" : "warn";
    const words = f.outcome === "fails-on-base" ? "fails on the base: the bug is real" : f.outcome === "passes-on-base" ? "passes on the base: the bug is not shown" : "could not be run";
    return [
      `<div class="evid"><p>${badge(tone, "Reproduction")} <strong>${esc(words)}</strong></p>`,
      f.command !== "" ? `<p class="k">Command run on the base</p><pre class="cmd">${esc(cap === undefined ? f.command : clipWords(f.command, Math.max(cap, 12)))}</pre>` : "",
      f.observed !== "" ? `<p class="k">${f.outcome === "not-run" ? "Why it was not run" : "What it printed"}</p><pre class="out">${esc(capped(f.observed, 1500))}</pre>` : "",
      f.case !== "" ? `<details class="fold"><summary>Reproducing test case</summary><pre class="case">${esc(f.case)}</pre></details>` : "",
      `</div>`,
    ].join("");
  }
  if (type === TEST_GAP_TYPE) {
    const tone: Tone = f.outcome === "gap-closed" ? "ok" : f.outcome === "symptom-only" || f.outcome === "not-closed" ? "bad" : "warn";
    const words = f.outcome === "gap-closed" ? "the test this pull request adds closes the gap" : f.outcome === "symptom-only" ? "the test this pull request adds only checks the symptom" : f.outcome === "not-closed" ? "no existing test covers this and the pull request adds none" : "unclear";
    return [
      `<div class="evid"><p>${badge(tone, "Tests")} <strong>${esc(words)}</strong></p>`,
      f.statement !== "" ? `<p class="k">Why the existing tests missed it</p><div class="quote">${esc(capped(f.statement, 900))}</div>` : "",
      f.observed !== "" ? `<p class="k">What this pull request's test checks</p><div class="quote">${esc(capped(f.observed, 900))}</div>` : "",
      `</div>`,
    ].join("");
  }
  if (type === DESIGN_TYPE) {
    const tone: Tone = f.outcome === "matches" ? "ok" : f.outcome === "deviates" ? "bad" : "warn";
    const words = f.outcome === "matches" ? "matches its design" : f.outcome === "deviates" ? "deviates from its design in a way the author should settle" : f.outcome === "design-not-found" ? "the linked design was not found" : "unclear";
    return [
      `<div class="evid"><p>${badge(tone, "Design")} <strong>${esc(words)}</strong></p>`,
      f.observed !== "" ? `<p class="k">What does not match</p><div class="quote">${esc(capped(f.observed, 900))}</div>` : "",
      f.statement !== "" ? `<p class="k">The comparison</p><div class="quote">${esc(capped(f.statement, 900))}</div>` : "",
      `</div>`,
    ].join("");
  }
  const tone: Tone = f.outcome === "design-decision" || f.outcome === "compromise" ? "bad" : f.outcome === "not-a-decision" ? "ok" : "warn";
  const words = f.outcome === "design-decision" ? "a documented design decision" : f.outcome === "compromise" ? "a documented compromise" : f.outcome === "not-a-decision" ? "not a design decision: nothing in the base says it is intended" : "unclear";
  return `<div class="evid"><p>${badge(tone, "Finding")} <strong>${esc(words)}</strong></p>${f.statement !== "" ? `<div class="quote">${esc(capped(f.statement, 900))}</div>` : ""}</div>`;
}

const citations = (q: QaQuestion | undefined, l: SummaryLinks, max = 4, quoteWords = 18): string => {
  const cs = (q?.answer?.citations ?? []).slice(0, max);
  return cs.length === 0 ? "" : `<p class="cites"><span class="k">Evidence</span> ${cs.map((c) => `<span class="ev">${l.cite(c)}${c.quote.trim() !== "" ? ` <q>${esc(clipWords(clip(c.quote, 110), quoteWords))}</q>` : ""}</span>`).join("")}</p>`;
};

/** `html` as it is, or in a closed fold named `name` when the level of the page leaves no room for it above the fold. */
const foldedUnless = (room: boolean, name: string, html: string): string => (html === "" || room ? html : `<details class="fold"><summary>${esc(name)}</summary>${html}</details>`);

// ---- the bug check ----

/** For a fix: the reproduction on the base, the design-decision and test-gap findings, and for a feature linked to a design its comparison, as evidence, when they did not leave an open item (an open item shows its own). */
export function bugCheckSection(i: HtmlInput, l: SummaryLinks, open: readonly Round1Issue[] | undefined, lim: Limits = LIMITS[0]!): string {
  const shown = new Set((open ?? []).map((x) => x.id));
  // An open item already carries its evidence, so only the questions that left none are shown here.
  const parts = [questionOf(i, BUG_TYPE), questionOf(i, DECISION_TYPE), questionOf(i, TEST_GAP_TYPE), questionOf(i, DESIGN_TYPE)].filter((q): q is QaQuestion => q !== undefined && !shown.has(q.id));
  if (parts.length === 0) return "";
  const r = i.report;
  const body = parts.map((q) => {
    const f = findingOf(q);
    const a = q.answer?.answer ?? "";
    return [
      `<div class="bugq"><h3>${esc(questionName(r, q))}</h3>`,
      a === "" ? `<p class="muted">Not answered.</p>` : `<p>${prose(clipWords(clip(sentences(a, 3), 600), Math.max(lim.bugAnswer, 12)))}</p>`,
      // At the levels with no room, the evidence (the reproduction's output, the quoted statement) and the citations are folded.
      foldedUnless(lim.bugAnswer > 0, "Evidence", [f !== undefined ? findingHtml(f, q.type, Math.max(lim.bugAnswer, 12)) : "", citations(q, l, Math.max(lim.cites, 3), lim.bugAnswer > 0 ? 12 : 18)].join("")),
      `<p class="muted"><a href="${esc(l.appendix)}#q-${esc(q.id)}">Full answer</a></p></div>`,
    ].join("");
  });
  const bug = parts.some((q) => q.type !== DESIGN_TYPE);
  return `<section class="vis" id="bug-check"><h2>${bug ? "Bug check" : "Design check"}</h2>${body.join("")}</section>`;
}

// ---- open items ----

const KIND_TITLE: Record<Round1Kind, string> = {
  necessity: "Necessity is not shown",
  "needs-author": "Needs the author",
  partial: "Only partly answered",
  existing: "The codebase may already do this",
  "not-reproduced": "The bug is not shown to fail on the base",
  "by-design": "The behavior may be intended",
  "test-gap": "The tests would still miss this bug",
  "design-mismatch": "The change does not match its design",
};

/** What each kind asks of the author, one sentence. */
const KIND_ASK: Record<Round1Kind, string> = {
  necessity: "Say why this change is needed, or what in the system's design it follows.",
  "needs-author": "The review could not answer this from the code; please answer it.",
  partial: "Part of this could not be answered from the code; please fill in the rest.",
  existing: "Say why the existing code or library does not already cover this, or reuse it.",
  "not-reproduced": "Show a failing test on the base, or say why the bug cannot be reproduced.",
  "by-design": "The behavior fixed here appears intended: say why it should change anyway.",
  "test-gap": "Add a test that fails without the fix because it exercises the cause (not only the visible symptom), or say why the existing tests are enough.",
  "design-mismatch": "Update the change to match the design, or say why it deviates (and update the design if the design should change).",
};

/** The open items for the author, each with its question, its answer and its evidence; or the sentence that there is none. */
export function openItemsSection(i: HtmlInput, open: readonly Round1Issue[] | undefined, l: SummaryLinks, lim: Limits = LIMITS[0]!): string {
  const head = `<section class="vis" id="open-items"><h2>Open items for the author${open !== undefined ? ` <span class="count ${open.length > 0 ? "bad" : "ok"}">${open.length}</span>` : ""}</h2>`;
  if (open === undefined) return `${head}<p class="muted">The questions are answered after the report.</p></section>`;
  if (open.length === 0) return `${head}<p class="allclear">${badge("ok", "Nothing open")} The intake review found nothing the author has to settle.</p></section>`;
  const r = i.report;
  // The words of the answers above the fold are shared by the items listed (the budget of the page); the rest is folded.
  const shown = open.slice(0, lim.openItems);
  const perItem = shown.length === 0 ? 0 : Math.floor(lim.openAnswers / shown.length);
  const card = (it: Round1Issue, above: boolean): string => {
    const q = i.qa?.questions.find((x) => x.id === it.id);
    const isN1 = it.id === NECESSITY_ID;
    const name = q !== undefined ? questionName(r, q) : isN1 ? "Is this change needed?" : it.id;
    const kinds = it.kinds.filter((k) => k !== "necessity" || isN1);
    const title = kinds.map((k) => KIND_TITLE[k]).join("; ");
    const ask = kinds.map((k) => KIND_ASK[k]).filter((s, n, a) => a.indexOf(s) === n).join(" ");
    const finding = findingOf(q);
    const nec = isN1 ? i.necessity?.final.necessity : undefined;
    const answer = isN1 ? (nec?.rationale ?? "") : (q?.answer?.answer ?? "");
    const brief = above && perItem >= 8 ? clipSentences(answer, perItem) : "";
    return [
      `<details class="item"${above ? " open" : ""}><summary><span class="ititle">${esc(name)}</span> ${badge(it.status === "needs author" ? "bad" : "warn", title)}</summary>${brief === "" ? "" : `<p class="found">${prose(brief)}</p>`}<div class="body">`,
      `<details class="fold"><summary>What was asked of the author</summary><p class="ask">${esc(ask)}</p></details>`,
      answer === "" ? "" : `<details class="fold"><summary>What the review found</summary><p>${prose(clip(answer, 2000))}</p></details>`,
      // The evidence and the citations of an item above the fold answer to the level's room; with none they are folded whole.
      foldedUnless(above && lim.evidence > 0, "Evidence", [finding !== undefined && q !== undefined ? findingHtml(finding, q.type, lim.evidence > 0 ? lim.evidence : undefined) : "", isN1 ? "" : citations(q, l, lim.cites > 0 ? lim.cites : 4, lim.evidence > 0 ? 12 : 18)].join("")),
      `<p class="muted"><a href="${esc(l.appendix)}#q-${esc(it.id)}">Full question and answer</a></p>`,
      `</div></details>`,
    ].join("");
  };
  const rest = open.slice(lim.openItems);
  return `${head}${shown.map((it) => card(it, true)).join("")}${rest.length === 0 ? "" : `<details class="fold"><summary>${rest.length} more open item${rest.length === 1 ? "" : "s"}</summary>${rest.map((it) => card(it, false)).join("")}</details>`}</section>`;

}

// ---- questions and answers ----

/** Every question as a row: what it asks, how it came out in a few words, and a link to the whole answer. */
export function qaTableSection(i: HtmlInput, l: SummaryLinks): string {
  const head = `<section class="vis" id="questions"><h2>Questions and answers</h2>`;
  const qa = i.qa;
  if (qa === undefined) return `${head}<p class="muted">The questions follow the report.</p></section>`;
  if (qa.roundsSkipped !== undefined) return `${head}<p class="muted">${esc(qa.roundsSkipped.note)}</p></section>`;
  const r = i.report;
  const rows = qa.questions.map((q) => {
    const isN1 = q.id === NECESSITY_ID;
    const status = isN1 && i.necessity !== undefined ? (CONCLUSION_WORDS[effectiveConclusion(i.necessity.final)] ?? { value: "—", tone: "grey" as Tone }) : (STATUS_WORDS[q.answer?.status ?? "unanswered"] ?? { value: q.answer?.status ?? "—", tone: "grey" as Tone });
    const f = findingOf(q);
    const text = isN1 ? (i.necessity?.final.necessity?.rationale ?? "") : (q.answer?.answer ?? "");
    return `<tr><td class="qn">${esc(questionName(r, q))}</td><td>${badge(status.tone, status.value)}</td><td class="qa-a">${prose(clip(sentences(text, 2), 220))}${f !== undefined && q.type === BUG_TYPE && f.command !== "" ? ` <span class="muted">Ran <code>${esc(clip(f.command, 80))}</code></span>` : ""}</td><td><a href="${esc(l.appendix)}#q-${esc(q.id)}">details</a></td></tr>`;
  });
  // Folded: the table is reference, the open items above it are what a reader acts on (the visible budget, design §6.12).
  const settled = qa.questions.filter((q) => (q.answer?.status ?? "unanswered") === "answered").length;
  return `<section class="vis" id="questions"><details class="vis-fold"><summary><h2>Questions and answers</h2> <span class="muted">${qa.questions.length} questions, ${settled} answered (click to open)</span></summary><table class="qat"><thead><tr><th>Question</th><th>Result</th><th>Answer in brief</th><th></th></tr></thead><tbody>${rows.join("")}</tbody></table></details></section>`;
}

export const SUMMARY_CSS = `
.stack{margin:6px 0}.exm{margin:8px 0}.exg{display:flex;flex-wrap:wrap;gap:8px;margin-top:4px}.exc{flex:1 1 220px;min-width:0}.exc small{color:var(--muted)}.exc pre{margin:2px 0;font-size:12px;white-space:pre-wrap;overflow-wrap:anywhere;background:#f6f8fa;border:1px solid var(--line);border-radius:4px;padding:4px 6px}
.trm{margin:8px 0}.trm ul.terms,details.also ul.terms{margin:2px 0 0 18px;padding:0}.trm li{margin:2px 0}
.rf{margin:8px 0}.rf ol{margin:2px 0 0 18px;padding:0}.rf li{margin:2px 0}
section.sum .what,section.sum .why{margin:8px 0 0;font-size:15px;line-height:1.5;max-width:70em}
.tile.vt{min-width:96px;padding:6px 12px}.tile.vt small{font-size:11px;text-transform:none;letter-spacing:0;opacity:.85}.tile.vt strong{font-size:16px;text-transform:none}.tile.vt .sz{font-size:12px}
.badge.ok{background:var(--okbg)}.badge.bad{background:var(--badbg)}.badge.warn{background:var(--warnbg)}
.count{display:inline-block;min-width:24px;text-align:center;border-radius:12px;padding:0 8px;font-size:14px;border:1px solid var(--line)}.count.bad{background:var(--badbg);border-color:var(--bad)}.count.ok{background:var(--okbg);border-color:var(--ok)}
.allclear{margin:4px 0}section.vis .bugq h3{margin:12px 0 4px;font-size:15px;text-transform:none;letter-spacing:0;color:inherit}
details.item{border:1px solid var(--line);border-radius:8px;margin:8px 0;background:#fffdfb}details.item>summary{cursor:pointer;padding:8px 12px;font-weight:600}details.item>.body{padding:0 14px 12px}
details.item .ititle{margin-right:8px}.ask{background:var(--greybg);border-radius:6px;padding:6px 10px}.k{margin:8px 0 2px;font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted);font-weight:600}
.evid{border-left:3px solid var(--line);padding:2px 0 2px 12px;margin:10px 0}.evid pre{margin:2px 0;padding:8px 10px;background:#0f1720;color:#e6edf3;border-radius:6px;font-size:12px;line-height:1.4;overflow:auto;white-space:pre-wrap;word-break:break-word;max-height:320px}
.evid pre.out{background:#1b1b1b}.evid .quote{margin:6px 0;padding:6px 12px;border-left:3px solid #90a4ae;background:var(--greybg)}
details.fold{margin:6px 0}details.fold>summary{cursor:pointer;color:var(--muted);font-size:13px}
.cites .ev{display:inline-block;margin:2px 10px 2px 0}
table.qat{width:100%;border-collapse:collapse;font-size:14px}table.qat th{text-align:left;font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted);padding:4px 8px;border-bottom:1px solid var(--line)}
table.qat td{padding:7px 8px;border-bottom:1px solid var(--line);vertical-align:top}td.qn{font-weight:600;min-width:200px}td.qa-a{color:#33414f}
details.vis-fold>summary{cursor:pointer;list-style:none}details.vis-fold>summary h2{display:inline}
`;

/**
 * The posted review's summary (design §9): three to five plain lines, from the report and the Q&A as written: the kind and the
 * verdicts, what the change does, why, and its size and checks. Plugin code, deterministic; the text is the report's own, cut to a few sentences.
 */
export function reviewSummaryLines(i: HtmlInput, checks: { passed: number; total: number }): string[] {
  const r = i.report;
  const kind = i.qa?.kind;
  const added = r.files.reduce((a, f) => a + f.additions, 0);
  const deleted = r.files.reduce((a, f) => a + f.deletions, 0);
  const flat = (t: string): string => t.replace(/\s+/g, " ").trim();
  const head = [...(kind !== undefined ? [`**Kind:** ${KIND_NAMES[kind] ?? kind}`] : []), ...verdicts(i).map((v) => `**${v.label.replace(/\?$/, "")}:** ${v.value}`)];
  const out = [head.join(" · ")];
  // For a reader who has never seen the project: the problem, one worked example of it, what the change does, and the words it uses.
  if (r.summary.purpose !== null) out.push(`**The problem:** ${clip(flat(r.summary.purpose.text), 320)}${r.summary.purpose.source === "inferred" ? " (inferred from the change)" : ""}`);
  const ex = r.summary.example;
  if (ex !== undefined && ex.kind !== "none" && ex.request !== "" && ex.result !== "") {
    const part = (name: string, text: string): string => `${name}: ${clip(flat(text), 280).replace(/[.!?]$/, "")}.`;
    out.push(`**${ex.kind === "fix" ? "Before and after" : "Example"}${ex.label !== "" ? ` (${clip(flat(ex.label), 80)})` : ""}:** ${[part("You do", ex.request), ...(ex.beforeResult !== "" ? [part("Before", ex.beforeResult)] : []), part(ex.kind === "fix" ? "Now" : "You get", ex.result)].join(" ")}`);
  }
  if (r.summary.overview !== null) out.push(`**What the change does:** ${sentences(flat(r.summary.overview), 3)}`);
  if ((r.summary.terms ?? []).length > 0) out.push(`**Terms:** ${(r.summary.terms ?? []).map((t) => `${t.term}: ${clip(flat(t.meaning), 200)}`).join("; ")}`);
  out.push(`**Size:** ${r.files.length} file${r.files.length === 1 ? "" : "s"}, +${added} −${deleted}; GitHub checks ${checks.total === 0 ? "none" : `${checks.passed}/${checks.total} passed`}.`);
  // What the report answered that asks nothing of the author, and what was not verified here (design §round-1 gate): the review lists only what needs the author.
  const asked = (i.qa?.questions ?? []).filter((q) => q.type !== "necessity" && q.answer !== undefined);
  const answered = asked.filter((q) => q.answer?.status === "answered").length;
  if (answered > 0) out.push(`**Answered in the report:** ${answered} question${answered === 1 ? "" : "s"}.`);
  const notRun = asked.filter((q) => findingOf(q)?.outcome === "not-run").map((q) => q.id);
  if (notRun.length > 0) out.push(`**Not verified:** the bug reproduction was not run (${notRun.join(", ")}); that is the environment's to settle, and the report has what was tried.`);
  return out;
}
