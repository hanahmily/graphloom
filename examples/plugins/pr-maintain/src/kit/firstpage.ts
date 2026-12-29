// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The change report on `review.html`, for a reader who has never seen the project (design-pr-review-graph.md §6.14): the problem, one
 * example, what the change does, its parts and their drawings, in everyday words. Every text is whole, and none holds a path, a name
 * from the code or a code block: what is code of a report goes to `review-appendix.html`, whose pieces are here too (the example's
 * quoted lines, the files to read first, the words of the project, and each part's files with the code it cites). Both review graphs
 * render their pages with these. Plugin code only, deterministic, no script; every text goes through `esc`.
 */
import type { FinalBriefing, FinalFeature } from "./briefing.js";
import type { ChangeCard, Excerpt } from "./cards.js";
import type { Example, ReadFirst, Term } from "./concise.js";
import type { DiagramsDoc } from "./diagrams.js";
import { esc } from "./escape.js";
import { featureSvg } from "./flowlayout.js";
import { identifierIn, plainWords } from "./plainwords.js";
import type { StackInfo } from "./stack.js";

/** What of a `report.json` the first page reads; the fields an older report lacks are optional. */
export interface PageReport {
  pull: { owner: string; repo: string; number: number; head: string; title: string };
  files: ReadonlyArray<{ path: string; status?: string | null; additions: number; deletions: number }>;
  checks: ReadonlyArray<{ status: string | null; conclusion: string | null }>;
  summary: { purpose: { text: string } | null; overview: string | null; example?: Example; terms?: Term[] };
  readFirst?: ReadFirst[];
  stack?: StackInfo;
  briefing: FinalBriefing;
  cards?: ChangeCard[];
  diagrams?: DiagramsDoc;
}

/** A place in the code as the appendix writes it: a link to the file at the pinned head or base. */
export type CiteHtml = (c: { path: string; side?: string; tree?: string; start: number; end: number }) => string;

/** A text of the first page: whole, with any code an older report left in it said in words. */
export const pageText = (text: string): string => esc(plainWords(text.replace(/\s+/g, " ").trim()));

/** `html` as it is, or whole in a closed fold named `name`. */
export const foldedWhen = (folded: boolean, name: string, html: string): string => (html === "" || !folded ? html : `<details class="fold"><summary>${esc(name)}</summary>${html}</details>`);

// ---- the header ----

/** The pull request's title for the first page: in words, without the prefix a commit convention puts before it (`feat(area):`). */
export const titleInWords = (title: string): string => plainWords(title.replace(/^\s*[a-z]+(?:\([^)]*\))?!?:\s+(?=\S)/, "").replace(/\s+/g, " ").trim());

/** The pull request, its title in words, the commit the review read, and the link to the appendix. The appendix has the title as it was written. */
export function pageHeader(r: PageReport, l: { pull: string; head: string; appendix: string }): string {
  return [
    `<header class="top vh"><h1><a href="${esc(l.pull)}">${esc(`${r.pull.owner}/${r.pull.repo}#${r.pull.number}`)}</a> <span class="title">${esc(titleInWords(r.pull.title))}</span></h1>`,
    `<p class="sub">Reviewed at <a href="${esc(l.head)}">commit ${esc(r.pull.head.slice(0, 7))}</a>. The code, the places and the evidence are in the <a href="${esc(l.appendix)}">appendix</a>.</p></header>`,
  ].join("");
}

// ---- what is never folded ----

const UNCONFIRMED = "could not be confirmed against the code; the appendix says why.";

/** The problem, before anything else. */
export const problemHtml = (r: PageReport): string =>
  `<p class="why"><strong>The problem.</strong> ${r.summary.purpose === null ? `<span class="muted">What this change is for ${UNCONFIRMED}</span>` : pageText(r.summary.purpose.text)}</p>`;

/** What the change does. */
export const overviewHtml = (r: PageReport): string =>
  `<p class="what"><strong>What the change does.</strong> ${r.summary.overview === null ? `<span class="muted">The summary ${UNCONFIRMED}</span>` : pageText(r.summary.overview)}</p>`;

/** The one example: what a user does and what they get, before and now. */
export function exampleHtml(r: PageReport): string {
  const e = r.summary.example;
  if (e === undefined || e.kind === "none") return "";
  const label = e.kind === "fix" ? "Before and after" : "Example";
  const row = (name: string, text: string | undefined): string => (text === undefined || text.trim() === "" ? "" : `<div class="exc"><small>${name}</small><p>${pageText(text)}</p></div>`);
  const rows = [row("You do", e.request), row("Before", e.beforeResult), row(e.kind === "fix" ? "Now" : "You get", e.result)].join("");
  return `<div class="exm"><strong>${label}.</strong> ${pageText(e.label)}${rows === "" ? "" : `<div class="exg">${rows}</div>`}</div>`;
}

/** The pull request this one is stacked on, so a reader knows what is inherited. */
export function stackHtml(r: PageReport): string {
  const st = r.stack;
  if (st === undefined) return "";
  return `<p class="stack"><strong>Stacked on #${st.number}.</strong> <span class="muted">${esc(titleInWords(st.title))}: ${st.inherited} inherited commit${st.inherited === 1 ? "" : "s"}, ${st.own} new; the inherited changes are folded.</span></p>`;
}

/** The size and GitHub's checks, as two tiles. */
export function sizeTiles(r: PageReport): string {
  const added = r.files.reduce((a, f) => a + f.additions, 0);
  const deleted = r.files.reduce((a, f) => a + f.deletions, 0);
  const done = r.checks.filter((c) => c.status === "completed");
  const passed = done.filter((c) => ["success", "neutral", "skipped"].includes(c.conclusion ?? "")).length;
  const failed = done.length - passed;
  const total = r.checks.length;
  const tone = total === 0 ? "grey" : failed > 0 ? "bad" : passed < total ? "warn" : "ok";
  return [
    `<span class="tile grey vt"><small>Size</small><strong>${r.files.length} file${r.files.length === 1 ? "" : "s"}</strong><span class="sz"><span class="plus">+${added}</span> <span class="minus">−${deleted}</span></span></span>`,
    `<span class="tile ${tone} vt"><small>GitHub checks</small><strong>${total === 0 ? "none" : `${passed} of ${total} passed`}</strong>${failed > 0 ? `<span class="sz">${failed} failed</span>` : passed < total ? `<span class="sz">${total - passed} pending</span>` : ""}</span>`,
  ].join("");
}

// ---- the drawings ----

const unescape = (t: string): string => t.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");

/** The texts an SVG shows or says: its text nodes and the labels in its attributes. */
export const svgTexts = (svg: string): string[] =>
  [...[...svg.matchAll(/>([^<>]+)</g)].map((m) => m[1]!), ...[...svg.matchAll(/\s(?:aria-label|title)="([^"]*)"/g)].map((m) => m[1]!)].map((t) => unescape(t).trim()).filter((t) => t !== "");

/** A feature with every label in words, for the plugin's own drawing on the first page. */
const plainFeature = (f: FinalFeature): FinalFeature => ({ ...f, name: plainWords(f.name), summary: plainWords(f.summary), stages: f.stages.map((s) => ({ ...s, label: plainWords(s.label) })), flows: f.flows.map((l) => ({ ...l, label: plainWords(l.label) })) });

/** One drawing: the skill's when nothing it says is code, else the plugin's own in words (the appendix keeps the skill's). */
function flowFigure(r: PageReport, f: FinalFeature, k: number): string {
  const d = r.diagrams?.features[f.id];
  const svg = d?.via === "diagram-design" && !svgTexts(d.svg).some((t) => identifierIn(t) !== undefined) ? d.svg : featureSvg(plainFeature(f), `fl${k + 1}`);
  return `<div class="flow" id="${esc(f.id)}"><div class="cap">${pageText(f.name)}</div><div class="scroll">${svg}</div></div>`;
}

/** How the data moves, one drawing for each feature with a path; a drawing is a picture, not words, so it is never folded. */
export function diagramsSection(r: PageReport): string {
  const fs = r.briefing.features;
  return fs.length === 0 ? "" : `<section class="vis" id="flows"><h2>How it works, as a picture</h2>${fs.map((f, k) => flowFigure(r, f, k)).join("")}</section>`;
}

// ---- the parts of the change ----

const changeAnchor = (id: string): string => `change-${id}`;

/** The parts of the change: each its title and its one or two sentences, with a link to its files and code. Those a stacked pull request inherits are always folded. */
export function changesSection(r: PageReport, appendix: string, folded = false): string {
  const cards = r.cards ?? [];
  const head = `<section class="vis" id="changes"><h2>The parts of the change</h2>`;
  if (cards.length === 0) return `${head}<p class="muted">The report names no separate part; the appendix has the detail.</p></section>`;
  const one = (c: ChangeCard): string => `<div class="chg" id="${esc(c.id)}"><div class="ch">${pageText(c.title)}</div><p class="co">${pageText(c.overview)} <a href="${esc(`${appendix}#${changeAnchor(c.id)}`)}">Its code</a></p></div>`;
  const inherited = (n: number): boolean => r.briefing.whatsNew[n]?.inherited === true;
  const own = cards.filter((_, n) => !inherited(n));
  const old = cards.filter((_, n) => inherited(n));
  const from = r.stack === undefined ? "the base" : `#${r.stack.number}`;
  return `${head}${foldedWhen(folded, `${own.length} part${own.length === 1 ? "" : "s"} (click to open)`, own.map(one).join(""))}${old.length === 0 ? "" : foldedWhen(true, `Carried from ${from} (${old.length})`, old.map(one).join(""))}</section>`;
}

// ---- the code of the report, for the appendix ----

const lineMark = { add: "+", del: "-", ctx: " " } as const;

/** One cite's excerpt: its link, the patch lines it covers with their numbers and marks, and how many lines the bounds left out. */
function excerptHtml(e: Excerpt, cite: CiteHtml): string {
  const width = String(Math.max(...e.lines.map((x) => x.line))).length;
  const pre = e.lines.map((x) => `<span class="l ${x.kind}">${esc(`${lineMark[x.kind]} ${String(x.line).padStart(width, " ")}  ${x.text}`)}</span>`).join("");
  const base = e.cite.side === "base" ? ' <span class="muted">(base side)</span>' : "";
  return `<div class="ex"><div class="exh">${cite(e.cite)}${base}</div><pre>${pre}</pre>${e.more > 0 ? `<div class="muted">… ${e.more} more line${e.more === 1 ? "" : "s"}, at the link</div>` : ""}</div>`;
}

/** A part's files and code: its core files, the other places it cites, the files changed along, and the cited lines. */
function changeCode(r: PageReport, c: ChangeCard, n: number, cite: CiteHtml): string {
  const cites = r.briefing.whatsNew[n]?.cites ?? [];
  const fileCite = (path: string, lines: boolean): { path: string; side: "head" | "base"; start: number; end: number } => {
    const own = lines ? cites.find((x) => x.path === path && x.start >= 1) : undefined;
    if (own !== undefined) return own;
    return { path, side: r.files.find((f) => f.path === path)?.status === "removed" ? "base" : "head", start: 0, end: 0 };
  };
  const core = c.core.map((p) => cite(fileCite(p, true)));
  const seen = new Set(core);
  const rest = cites.map((x) => cite(x)).filter((x) => !seen.has(x));
  const chips = (list: readonly string[], cls: string): string => (list.length === 0 ? "" : `<div class="chips">${list.map((x) => `<span class="corechip${cls}">${x}</span>`).join("")}</div>`);
  const also = c.synced.length + c.syncedMore;
  const code = c.excerpts.map((e) => excerptHtml(e, cite)).join("");
  return [
    `<div class="chg" id="${esc(changeAnchor(c.id))}"><div class="ch"><span class="rid">${esc(c.id)}</span> ${esc(c.title)}</div>`,
    r.briefing.whatsNew[n]?.text === undefined ? "" : `<p class="co">${esc(r.briefing.whatsNew[n]!.text)}</p>`,
    chips(core, ""),
    chips(rest, " sm"),
    also === 0 ? "" : `<details class="also"><summary>also changed (${also})</summary>${chips(c.synced.map((p) => cite(fileCite(p, false))), " sm")}${c.syncedMore > 0 ? `<span class="muted">+${c.syncedMore} more</span>` : ""}</details>`,
    code,
    c.excerptsMore > 0 ? `<div class="muted">… ${c.excerptsMore} more lines of other cites, at their links</div>` : "",
    `</div>`,
  ].join("");
}

/** Every part of the change with its files and the code it cites. */
export const changesCode = (r: PageReport, cite: CiteHtml): string => (r.cards ?? []).map((c, n) => changeCode(r, c, n, cite)).join("");

/** The example's quoted lines: the values the first page tells in words, as the diff has them. */
export function exampleCode(r: PageReport, cite: CiteHtml): string {
  const e = r.summary.example;
  if (e === undefined || e.kind === "none") return "";
  const lines = [...(e.input !== "" ? [`input: ${e.input}`] : []), ...(e.before !== "" ? [`before: ${e.before}`] : []), ...(e.after !== "" ? [`after: ${e.after}`] : [])];
  const places = [e.cite, ...(e.before !== "" && e.beforeCite !== undefined ? [e.beforeCite] : [])].filter((c) => c !== undefined && c.path !== "").map((c) => cite(c)).filter((c, n, all) => all.indexOf(c) === n);
  return `<p>${esc(e.label)}</p>${lines.length === 0 ? "" : `<pre>${esc(lines.join("\n"))}</pre>`}<p class="cites">${places.join(" ")}</p>`;
}

/** The files to read first, each with its line. */
export const readFirstHtml = (r: PageReport, cite: CiteHtml): string =>
  (r.readFirst ?? []).length === 0 ? "" : `<ol class="rf">${r.readFirst!.map((x) => `<li>${cite({ path: x.path, side: r.files.find((f) => f.path === x.path)?.status === "removed" ? "base" : "head", start: 0, end: 0 })} ${esc(x.why)}</li>`).join("")}</ol>`;

/** The words of the project the rest of the report uses, each in one sentence. */
export const termsHtml = (r: PageReport): string =>
  (r.summary.terms ?? []).length === 0 ? "" : `<ul class="terms">${r.summary.terms!.map((t) => `<li><strong>${esc(t.term)}</strong>: ${esc(t.meaning)}</li>`).join("")}</ul>`;

export const FIRST_PAGE_CSS = `
.vh h1 a{color:inherit;text-decoration:none}
.stack{margin:6px 0}.exm{margin:8px 0;font-size:15px}.exg{display:flex;flex-wrap:wrap;gap:8px 20px;margin-top:4px}.exc{flex:1 1 220px;min-width:0}.exc small{color:var(--muted)}.exc p{margin:2px 0}
section.sum .what,section.sum .why{margin:10px 0 0;font-size:16px;line-height:1.55;max-width:70em}
.tile.vt{min-width:96px;padding:6px 12px}.tile.vt small{font-size:11px;text-transform:none;letter-spacing:0;opacity:.85}.tile.vt strong{font-size:16px;text-transform:none}.tile.vt .sz{font-size:12px}
.chg{border:1px solid var(--line);border-radius:8px;padding:8px 12px 10px;margin:10px 0;background:#fcfdfe}.ch{font-weight:600;font-size:15px}.co{margin:4px 0 6px;font-size:14px}
.chips{display:flex;flex-wrap:wrap;gap:4px 6px;margin:6px 0}.corechip{display:inline-block;border:1px solid #b0c4d8;background:#eef4fa;border-radius:4px;padding:0 6px;font-size:12px}.corechip.sm{background:var(--greybg);border-color:var(--line)}
details.also{margin:4px 0}details.also>summary{cursor:pointer;color:var(--muted);font-size:12px}
details.fold{margin:6px 0}details.fold>summary{cursor:pointer;color:var(--muted);font-size:13px}
.ex{margin:6px 0}.exh{font-size:12px}.ex pre{margin:2px 0;font-size:12px;line-height:1.35;white-space:pre}.ex .l{display:block}.ex .l.add{background:#e6f4ec}.ex .l.del{background:#fbe4e2}
ol.rf li,ul.terms li{margin:3px 0}
.flow{margin:8px 0 14px}.flow .cap{font-weight:600;margin:0 0 4px}
`;

/**
 * What on a written `review.html` a first page must not hold: a code block, a link to a file, a piece of code in any text or label (the pull
 * request's own name in the header aside), or an ellipsis, the mark of a cut. A measure for tests, like `htmlBudgetProblems`: the renderer holds to it by construction.
 */
export function firstPageProblems(html: string): string[] {
  const body = html.replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/(<h1><a [^>]*>)[^<]*(<\/a>)/, "$1$2").replace(/(<title>)[\w.-]+\/[\w.-]+#\d+: /, "$1");
  const out: string[] = [];
  for (const tag of ["code", "pre"]) if (new RegExp(`<${tag}[\\s>]`, "i").test(body)) out.push(`a <${tag}> block`);
  if (/href="[^"]*\/blob\//.test(body)) out.push("a link to a file");
  for (const t of svgTexts(body)) {
    const code = identifierIn(t);
    if (code !== undefined) out.push(`the code ${JSON.stringify(code)} in ${JSON.stringify(t.slice(0, 80))}`);
    if (t.includes("…")) out.push(`a cut text: ${JSON.stringify(t.slice(0, 80))}`);
  }
  return out;
}
