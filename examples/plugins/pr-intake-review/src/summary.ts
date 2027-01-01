// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The top of `review.html` (design-pr-review-graph.md §6.11, §6.14): what a maintainer needs at a glance, in everyday words. A summary
 * box (the verdicts, the problem, one example and what the change does), the open items for the author, and the questions and answers as one
 * table. Each question is named by what it asks, and answered by its short answer; the whole answer, its evidence and every place in the code
 * are in the appendix, which each links. No text is cut and none holds code. Plugin code only, deterministic, no script; every text goes
 * through `esc`.
 */
import { prose } from "./prose.js";
import type { HtmlInput, ReportDoc } from "./html.js";
import { esc } from "./kit/escape.js";
import { exampleHtml, foldedWhen, overviewHtml, pageText, problemHtml, sizeTiles, stackHtml } from "./kit/firstpage.js";
import { plainWords } from "./kit/plainwords.js";
import { pageQuestion, shortOf } from "./answerwords.js";
import { RECHECK_LINE } from "./incremental.js";
import { effectiveConclusion, NECESSITY_ID } from "./necessity.js";
import { NECESSITY_ASK, OPEN_ITEMS_LABEL, type Round1Issue, type Round1Kind } from "./round1.js";
import { BUG_TYPE, DECISION_TYPE, DESIGN_TYPE, TEST_GAP_TYPE } from "./questions.js";

type Tone = "ok" | "warn" | "bad" | "grey";

/** What a verdict tile says: a label, the verdict in a word or two, and its tone. */
export interface Verdict {
  label: string;
  value: string;
  tone: Tone;
}

export interface Finding {
  outcome: string;
  case: string;
  command: string;
  observed: string;
  statement: string;
}

type QaQuestion = NonNullable<HtmlInput["qa"]>["questions"][number];

/** The place the summary links to. */
export interface SummaryLinks {
  appendix: string;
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
  if (n === undefined) out.push({ label: "Is it needed?", value: skipped !== undefined ? "skipped" : "pending", tone: "grey" });
  else {
    const c = effectiveConclusion(n.final);
    const w = CONCLUSION_WORDS[c] ?? { value: c, tone: "grey" as Tone };
    out.push({ label: "Is it needed?", value: w.value, tone: w.tone });
  }
  const bug = questionOf(i, BUG_TYPE);
  if (bug !== undefined) {
    const f = findingOf(bug);
    const o = f?.outcome;
    out.push(
      o === "fails-on-base"
        ? { label: "Is the bug real?", value: "reproduced", tone: "ok" }
        : o === "passes-on-base"
          ? { label: "Is the bug real?", value: "not reproduced", tone: "bad" }
          : { label: "Is the bug real?", value: o === "not-run" ? "not run" : "pending", tone: "warn" },
    );
  }
  const dec = questionOf(i, DECISION_TYPE);
  if (dec !== undefined) {
    const o = findingOf(dec)?.outcome;
    out.push(
      o === "design-decision" || o === "compromise"
        ? { label: "By design?", value: o === "compromise" ? "a compromise" : "a design decision", tone: "bad" }
        : o === "not-a-decision"
          ? { label: "By design?", value: "no", tone: "ok" }
          : { label: "By design?", value: "unclear", tone: "warn" },
    );
  }
  const gap = questionOf(i, TEST_GAP_TYPE);
  if (gap !== undefined) {
    const f = findingOf(gap);
    const o = f?.outcome;
    out.push(
      o === "gap-closed"
        ? { label: "Test gap closed?", value: "yes", tone: "ok" }
        : o === "symptom-only"
          ? { label: "Test gap closed?", value: "only the symptom", tone: "bad" }
          : o === "not-closed"
            ? { label: "Test gap closed?", value: "no test", tone: "bad" }
            : { label: "Test gap closed?", value: "unclear", tone: "warn" },
    );
  }
  const design = questionOf(i, DESIGN_TYPE);
  if (design !== undefined) {
    const f = findingOf(design);
    const o = f?.outcome;
    out.push(
      o === "matches"
        ? { label: "Matches its design?", value: "yes", tone: "ok" }
        : o === "deviates"
          ? { label: "Matches its design?", value: "no", tone: "bad" }
          : { label: "Matches its design?", value: o === "design-not-found" ? "design not found" : "unclear", tone: "warn" },
    );
  }
  return out;
}

const tile = (v: Verdict): string => `<span class="tile ${v.tone} vt"><small>${esc(v.label)}</small><strong>${esc(v.value)}</strong></span>`;

/** The summary box: the verdicts, the open-item count and the size, then the problem, the example and what the change does. None of it is ever folded. */
export function summarySection(i: HtmlInput, open: readonly Round1Issue[] | undefined): string {
  const r = i.report;
  const kind = i.qa?.kind;
  const kindTile = kind === undefined ? "" : `<span class="tile grey vt"><small>Kind</small><strong>${esc(KIND_NAMES[kind] ?? kind)}</strong></span>`;
  const openTile =
    open === undefined
      ? `<span class="tile grey vt"><small>${esc(OPEN_ITEMS_LABEL)}</small><strong>pending</strong></span>`
      : `<a class="tile ${open.length > 0 ? "bad" : "ok"} vt" href="#open-items"><small>${esc(OPEN_ITEMS_LABEL)}</small><strong>${open.length}</strong></a>`;
  return [
    `<section class="vis sum" id="summary"><h2>Summary</h2>`,
    `<div class="tiles">${kindTile}${verdicts(i).map(tile).join("")}${openTile}${sizeTiles(r)}</div>`,
    problemHtml(r),
    exampleHtml(r),
    overviewHtml(r),
    stackHtml(r),
    `</section>`,
  ].join("");
}

// ---- the questions, in everyday words ----

/** The title of the change a question is about, when it is about one. */
export function itemTitle(r: ReportDoc, item: string): string | undefined {
  const w = /^W(\d+)$/.exec(item);
  return w === null ? undefined : r.briefing.whatsNew[Number(w[1]) - 1]?.title;
}

/** A question as its asker would say it, for a reader who has not seen the ids. */
export const questionName = (r: ReportDoc, q: Pick<QaQuestion, "type" | "item"> | undefined): string => pageQuestion((q ?? { type: "necessity" }) as Parameters<typeof pageQuestion>[0], q === undefined ? undefined : itemTitle(r, q.item));

/** The short answer to a question; N1's is its own record's. Empty when nobody answered. */
function shortAnswer(i: HtmlInput, id: string): string {
  if (id === NECESSITY_ID) {
    const n = i.necessity?.final;
    return n === undefined ? "" : shortOf({ short: n.short, answer: n.necessity?.rationale ?? n.answer, status: n.status });
  }
  const a = i.qa?.questions.find((q) => q.id === id)?.answer;
  return a === undefined ? "" : shortOf(a);
}

const answerLink = (l: SummaryLinks, id: string): string => `<a href="${esc(l.appendix)}#q-${esc(id)}">The answer and its evidence</a>`;

// ---- evidence ----

/** A finding as evidence, for the appendix: the result, then for B1 the command, what it printed and the case, for the others the statements, each whole. */
export function findingHtml(f: Finding, type: string): string {
  if (type === BUG_TYPE) {
    const tone: Tone = f.outcome === "fails-on-base" ? "ok" : f.outcome === "passes-on-base" ? "bad" : "warn";
    const words = f.outcome === "fails-on-base" ? "fails on the base: the bug is real" : f.outcome === "passes-on-base" ? "passes on the base: the bug is not shown" : "could not be run";
    return [
      `<div class="evid"><p>${badge(tone, "Reproduction")} <strong>${esc(words)}</strong></p>`,
      f.command !== "" ? `<p class="k">Command run on the base</p><pre class="cmd">${esc(f.command)}</pre>` : "",
      f.observed !== "" ? `<p class="k">${f.outcome === "not-run" ? "Why it was not run" : "What it printed"}</p><pre class="out">${esc(f.observed)}</pre>` : "",
      f.case !== "" ? `<details class="fold"><summary>Reproducing test case</summary><pre class="case">${esc(f.case)}</pre></details>` : "",
      `</div>`,
    ].join("");
  }
  if (type === TEST_GAP_TYPE) {
    const tone: Tone = f.outcome === "gap-closed" ? "ok" : f.outcome === "symptom-only" || f.outcome === "not-closed" ? "bad" : "warn";
    const words = f.outcome === "gap-closed" ? "the test this pull request adds closes the gap" : f.outcome === "symptom-only" ? "the test this pull request adds only checks the symptom" : f.outcome === "not-closed" ? "no existing test covers this and the pull request adds none" : "unclear";
    return [
      `<div class="evid"><p>${badge(tone, "Tests")} <strong>${esc(words)}</strong></p>`,
      f.statement !== "" ? `<p class="k">Why the existing tests missed it</p><div class="quote">${prose(f.statement)}</div>` : "",
      f.observed !== "" ? `<p class="k">What this pull request's test checks</p><div class="quote">${prose(f.observed)}</div>` : "",
      `</div>`,
    ].join("");
  }
  if (type === DESIGN_TYPE) {
    const tone: Tone = f.outcome === "matches" ? "ok" : f.outcome === "deviates" ? "bad" : "warn";
    const words = f.outcome === "matches" ? "matches its design" : f.outcome === "deviates" ? "deviates from its design in a way the author should settle" : f.outcome === "design-not-found" ? "the linked design was not found" : "unclear";
    return [
      `<div class="evid"><p>${badge(tone, "Design")} <strong>${esc(words)}</strong></p>`,
      f.observed !== "" ? `<p class="k">What does not match</p><div class="quote">${prose(f.observed)}</div>` : "",
      f.statement !== "" ? `<p class="k">The comparison</p><div class="quote">${prose(f.statement)}</div>` : "",
      `</div>`,
    ].join("");
  }
  const tone: Tone = f.outcome === "design-decision" || f.outcome === "compromise" ? "bad" : f.outcome === "not-a-decision" ? "ok" : "warn";
  const words = f.outcome === "design-decision" ? "a documented design decision" : f.outcome === "compromise" ? "a documented compromise" : f.outcome === "not-a-decision" ? "not a design decision: nothing in the base says it is intended" : "unclear";
  return `<div class="evid"><p>${badge(tone, "Finding")} <strong>${esc(words)}</strong></p>${f.statement !== "" ? `<div class="quote">${prose(f.statement)}</div>` : ""}</div>`;
}

// ---- the bug check ----

/** For a fix: whether the bug is real, whether the old behavior was intended and why the tests missed it; for a feature linked to a design, whether it matches. Only the questions that left no open item, which the next section shows. */
export function bugCheckSection(i: HtmlInput, l: SummaryLinks, open: readonly Round1Issue[] | undefined, folded = false): string {
  const shown = new Set((open ?? []).map((x) => x.id));
  const parts = [questionOf(i, BUG_TYPE), questionOf(i, DECISION_TYPE), questionOf(i, TEST_GAP_TYPE), questionOf(i, DESIGN_TYPE)].filter((q): q is QaQuestion => q !== undefined && !shown.has(q.id));
  if (parts.length === 0) return "";
  const body = parts.map((q) => {
    const said = shortAnswer(i, q.id);
    return `<div class="bugq"><h3>${esc(questionName(i.report, q))}</h3>${said === "" ? `<p class="muted">Not answered.</p>` : `<p>${pageText(said)} ${answerLink(l, q.id)}</p>`}</div>`;
  });
  const title = parts.some((q) => q.type !== DESIGN_TYPE) ? "Bug check" : "Design check";
  return `<section class="vis" id="bug-check"><h2>${title}</h2>${foldedWhen(folded, `${parts.length} question${parts.length === 1 ? "" : "s"} settled (click to open)`, body.join(""))}</section>`;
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
  necessity: NECESSITY_ASK.reason,
  "needs-author": "The review could not answer this from the code; please answer it.",
  partial: "Part of this could not be answered from the code; please fill in the rest.",
  existing: "Say why the existing code or library does not already cover this, or reuse it.",
  "not-reproduced": "Show a failing test on the base, or say why the bug cannot be reproduced.",
  "by-design": "The behavior fixed here appears intended: say why it should change anyway.",
  "test-gap": "Add a test that fails without the fix because it exercises the cause (not only the visible symptom), or say why the existing tests are enough.",
  "design-mismatch": "Update the change to match the design, or say why it deviates (and update the design if the design should change).",
};

/** The open items for the author, each with its question, what is asked and the short answer; or the sentence that there is none. The question and the verdict stay when the rest is folded. */
export function openItemsSection(i: HtmlInput, open: readonly Round1Issue[] | undefined, l: SummaryLinks, folded = false): string {
  const head = `<section class="vis" id="open-items"><h2>Open items for the author${open !== undefined ? ` <span class="count ${open.length > 0 ? "bad" : "ok"}">${open.length}</span>` : ""}</h2>${i.qa?.incremental?.recheck !== undefined ? `<p class="muted">${esc(RECHECK_LINE)}</p>` : ""}`;
  if (open === undefined) return `${head}<p class="muted">The questions are answered after the report.</p></section>`;
  if (open.length === 0) return `${head}<p class="allclear">${badge("ok", "Nothing open")} The intake review found nothing the author has to settle.</p></section>`;
  const card = (it: Round1Issue): string => {
    const q = i.qa?.questions.find((x) => x.id === it.id);
    const isN1 = it.id === NECESSITY_ID;
    const kinds = it.kinds.filter((k) => k !== "necessity" || isN1);
    const title = kinds.map((k) => KIND_TITLE[k]).join("; ");
    const stated = (i.necessity?.final.necessity?.problem.quotes ?? []).length > 0;
    const ask = kinds.map((k) => (k === "necessity" && stated ? NECESSITY_ASK.stated : KIND_ASK[k])).filter((s, n, a) => a.indexOf(s) === n).join(" ");
    const said = shortAnswer(i, it.id);
    const also = (it.covers ?? []).length;
    return [
      `<details class="item"${folded ? "" : " open"}><summary><span class="ititle">${esc(questionName(i.report, q))}</span> ${badge(it.status === "needs author" ? "bad" : "warn", title)}</summary><div class="body">`,
      said === "" ? "" : `<p class="found">${pageText(said)}</p>`,
      `<p class="ask"><strong>To settle it:</strong> ${esc(ask)}${also === 0 ? "" : ` The same holds for ${also} other question${also === 1 ? "" : "s"}.`}</p>`,
      `<p class="muted">${answerLink(l, it.id)}</p>`,
      `</div></details>`,
    ].join("");
  };
  return `${head}${open.map(card).join("")}</section>`;
}

// ---- questions and answers ----

/** Every question as a row: what it asks, how it came out, its short answer, and a link to the whole answer. Always folded: it is reference, the open items above it are what a reader acts on. */
export function qaTableSection(i: HtmlInput, l: SummaryLinks): string {
  const head = `<section class="vis" id="questions"><h2>Questions and answers</h2>`;
  const qa = i.qa;
  if (qa === undefined) return `${head}<p class="muted">The questions follow the report.</p></section>`;
  if (qa.roundsSkipped !== undefined) return `${head}<p class="muted">No question was asked: the operator chose to skip them in this run.</p></section>`;
  const rows = qa.questions.map((q) => {
    const status = q.id === NECESSITY_ID && i.necessity !== undefined ? (CONCLUSION_WORDS[effectiveConclusion(i.necessity.final)] ?? { value: "—", tone: "grey" as Tone }) : (STATUS_WORDS[q.answer?.status ?? "unanswered"] ?? { value: q.answer?.status ?? "—", tone: "grey" as Tone });
    return `<tr><td class="qn">${esc(questionName(i.report, q))}</td><td>${badge(status.tone, status.value)}</td><td class="qa-a">${pageText(shortAnswer(i, q.id))}</td><td><a href="${esc(l.appendix)}#q-${esc(q.id)}">details</a></td></tr>`;
  });
  const settled = qa.questions.filter((q) => (q.answer?.status ?? "unanswered") === "answered").length;
  return `<section class="vis" id="questions"><details class="vis-fold"><summary><h2>Questions and answers</h2> <span class="muted">${qa.questions.length} questions, ${settled} answered (click to open)</span></summary><table class="qat"><thead><tr><th>Question</th><th>Result</th><th>Answer in brief</th><th></th></tr></thead><tbody>${rows.join("")}</tbody></table></details></section>`;
}

export const SUMMARY_CSS = `
.badge.ok{background:var(--okbg)}.badge.bad{background:var(--badbg)}.badge.warn{background:var(--warnbg)}
.count{display:inline-block;min-width:24px;text-align:center;border-radius:12px;padding:0 8px;font-size:14px;border:1px solid var(--line)}.count.bad{background:var(--badbg);border-color:var(--bad)}.count.ok{background:var(--okbg);border-color:var(--ok)}
.allclear{margin:4px 0}section.vis .bugq h3{margin:12px 0 4px;font-size:15px;text-transform:none;letter-spacing:0;color:inherit}
details.item{border:1px solid var(--line);border-radius:8px;margin:8px 0;background:#fffdfb}details.item>summary{cursor:pointer;padding:8px 12px;font-weight:600}details.item>.body{padding:0 14px 12px}
details.item .ititle{margin-right:8px}.ask{background:var(--greybg);border-radius:6px;padding:6px 10px}.k{margin:8px 0 2px;font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted);font-weight:600}
.evid{border-left:3px solid var(--line);padding:2px 0 2px 12px;margin:10px 0}.evid pre{margin:2px 0;padding:8px 10px;background:#0f1720;color:#e6edf3;border-radius:6px;font-size:12px;line-height:1.4;overflow:auto;white-space:pre-wrap;word-break:break-word}
.evid pre.out{background:#1b1b1b}.evid .quote{margin:6px 0;padding:6px 12px;border-left:3px solid #90a4ae;background:var(--greybg)}
table.qat{width:100%;border-collapse:collapse;font-size:14px}table.qat th{text-align:left;font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted);padding:4px 8px;border-bottom:1px solid var(--line)}
table.qat td{padding:7px 8px;border-bottom:1px solid var(--line);vertical-align:top}td.qn{font-weight:600;min-width:200px}td.qa-a{color:#33414f}
details.vis-fold>summary{cursor:pointer;list-style:none}details.vis-fold>summary h2{display:inline}
`;

/**
 * The posted review's summary (design §9): a few plain lines, from the report and the Q&A as written: the kind and the verdicts, the
 * problem, one example, what the change does, and its size and checks. Plugin code, deterministic; the texts are the first page's own, whole.
 */
export function reviewSummaryLines(i: HtmlInput, checks: { passed: number; total: number }): string[] {
  const r = i.report;
  const kind = i.qa?.kind;
  const added = r.files.reduce((a, f) => a + f.additions, 0);
  const deleted = r.files.reduce((a, f) => a + f.deletions, 0);
  const flat = (t: string): string => plainWords(t.replace(/\s+/g, " ").trim());
  const head = [...(kind !== undefined ? [`**Kind:** ${KIND_NAMES[kind] ?? kind}`] : []), ...verdicts(i).map((v) => `**${v.label.replace(/\?$/, "")}:** ${v.value}`)];
  const out = [head.join(" · ")];
  // For a reader who has never seen the project: the problem, one worked example of it, and what the change does.
  if (r.summary.purpose !== null) out.push(`**The problem:** ${flat(r.summary.purpose.text)}`);
  const ex = r.summary.example;
  if (ex !== undefined && ex.kind !== "none" && ex.request !== "" && ex.result !== "") {
    const part = (name: string, text: string): string => `${name}: ${flat(text).replace(/[.!?]$/, "")}.`;
    out.push(`**${ex.kind === "fix" ? "Before and after" : "Example"}${ex.label !== "" ? ` (${flat(ex.label)})` : ""}:** ${[part("You do", ex.request), ...(ex.beforeResult !== "" ? [part("Before", ex.beforeResult)] : []), part(ex.kind === "fix" ? "Now" : "You get", ex.result)].join(" ")}`);
  }
  if (r.summary.overview !== null) out.push(`**What the change does:** ${flat(r.summary.overview)}`);
  out.push(`**Size:** ${r.files.length} file${r.files.length === 1 ? "" : "s"}, +${added} −${deleted}; GitHub checks ${checks.total === 0 ? "none" : `${checks.passed}/${checks.total} passed`}.`);
  // What the report answered that asks nothing of the author, and what was not verified here (design §round-1 gate): the review lists only what needs the author.
  const asked = (i.qa?.questions ?? []).filter((q) => q.type !== "necessity" && q.answer !== undefined);
  const answered = asked.filter((q) => q.answer?.status === "answered").length;
  if (answered > 0) out.push(`**Answered in the report:** ${answered} question${answered === 1 ? "" : "s"}.`);
  const notRun = asked.filter((q) => findingOf(q)?.outcome === "not-run").map((q) => q.id);
  if (notRun.length > 0) out.push(`**Not verified:** the bug reproduction was not run (${notRun.join(", ")}); that is the environment's to settle, and the report has what was tried.`);
  return out;
}
