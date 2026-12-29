// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * `review.html` (design-pr-review-graph.md §6.11, §6.14), the page a maintainer reads first, in everyday words and with no code: the
 * summary box, the drawings, the open items for the author, the bug or design check, the parts of the change, and the questions and
 * answers as one table. The risk map, which names files and functions, is for `review-appendix.html`, which holds everything else.
 * Plugin code only, deterministic, no script: every text goes through `esc`.
 */
import { prose } from "./prose.js";
import { CHECK_LISTS, type CheckList } from "./kit/briefing.js";
import { esc } from "./kit/escape.js";
import { changesSection, diagramsSection, FIRST_PAGE_CSS, type CiteHtml } from "./kit/firstpage.js";
import type { HtmlInput, ReportDoc } from "./html.js";
import { necessityJson } from "./necessity.js";
import { openItems, type Round1Issue } from "./round1.js";
import { hotspots, hotspotText } from "./kit/scope.js";
import { squarify } from "./kit/treemap.js";
import { bugCheckSection, openItemsSection, qaTableSection, summarySection, SUMMARY_CSS } from "./summary.js";

/** The places the first page links to: the pull request, the commit it was read at, and the other file of the report. */
export interface VisualLinks {
  pull: string;
  head: string;
  appendix: string;
}

const FONT = 'font-family="system-ui, -apple-system, Segoe UI, Roboto, sans-serif"';

/** The checks as passed, failed and pending counts. */
export function checkCounts(checks: ReportDoc["checks"]): { passed: number; failed: number; pending: number } {
  const passed = checks.filter((c) => c.status === "completed" && ["success", "neutral", "skipped"].includes(c.conclusion ?? "")).length;
  const failed = checks.filter((c) => c.status === "completed" && !["success", "neutral", "skipped"].includes(c.conclusion ?? "")).length;
  return { passed, failed, pending: checks.length - passed - failed };
}

// ---- the risk map (the appendix) ----

/** What the briefing's check lists say of an area, from the most to the least serious. */
export const RISK_KINDS = ["risk", "compatibility", "behavior", "surface", "none"] as const;
export type RiskKind = (typeof RISK_KINDS)[number];

/** The list of `check` each kind comes from; the `tests` list says nothing of risk. */
const KIND_OF_LIST: Partial<Record<CheckList, RiskKind>> = { risks: "risk", compatibility: "compatibility", behavior: "behavior", surfaces: "surface" };

const RISK_FILL: Record<RiskKind, string> = { risk: "#e8847b", compatibility: "#f0a35e", behavior: "#f2d16b", surface: "#7fb2e0", none: "#e3e8ec" };
const RISK_NAMES: Record<RiskKind, string> = { risk: "risk", compatibility: "compatibility", behavior: "changed behavior", surface: "new surface", none: "nothing to check" };

export interface RiskArea {
  id: string;
  label: string;
  lines: number;
  paths: ReadonlySet<string>;
}

/** The areas of a large report; for any other report, the report's sections with the files their items cite (as the change map counts them). */
export function riskAreas(r: ReportDoc): RiskArea[] {
  const byPath = new Map(r.files.map((f) => [f.path, f] as const));
  const lines = (paths: ReadonlySet<string>): number => r.files.filter((f) => paths.has(f.path) || (f.previousPath != null && paths.has(f.previousPath))).reduce((n, f) => n + f.additions + f.deletions, 0);
  if (r.mode === "large" && r.areas !== undefined && r.areas.length > 0) {
    const labels = new Map(r.briefing.areas.map((a) => [a.id, a.label] as const));
    return r.areas.map((a) => ({ id: a.id, label: labels.get(a.id) ?? a.name, paths: new Set(a.paths), lines: lines(new Set(a.paths)) })).filter((a) => a.lines > 0);
  }
  return r.sections
    .filter((s) => s.id !== "measurements")
    .map((s) => {
      const paths = new Set([...new Set(s.items.flatMap((i) => i.cites.map((c) => c.path)))].filter((p) => byPath.has(p)));
      return { id: s.id, label: s.title, paths, lines: lines(paths) };
    })
    .filter((a) => a.lines > 0);
}

/**
 * What the briefing's check lists cite in an area. The kind is the most serious one cited, in this order: risk,
 * compatibility, changed behavior, new surface; an area no entry cites is `none`. `entries` are those entries, one line each.
 */
export function areaRisk(area: RiskArea, check: ReportDoc["briefing"]["check"]): { kind: RiskKind; entries: string[] } {
  const found = new Map<RiskKind, string[]>();
  for (const list of CHECK_LISTS) {
    const kind = KIND_OF_LIST[list];
    if (kind === undefined) continue;
    for (const e of check[list]) {
      if (e.cites.some((c) => area.paths.has(c.path))) found.set(kind, [...(found.get(kind) ?? []), `${RISK_NAMES[kind]}: ${e.text}`]);
    }
  }
  const kind = RISK_KINDS.find((k) => k !== "none" && found.has(k)) ?? "none";
  return { kind, entries: RISK_KINDS.flatMap((k) => found.get(k) ?? []) };
}

/** One check entry that cites an area, with its kind and the cites inside the area. */
export interface AreaReason {
  kind: RiskKind;
  text: string;
  cites: ReportDoc["briefing"]["check"]["risks"][number]["cites"];
}

/** The entries of the check lists that cite an area, in the colour precedence (risk first), then the order of the list. */
export function areaReasons(area: RiskArea, check: ReportDoc["briefing"]["check"]): AreaReason[] {
  const found: AreaReason[] = [];
  for (const list of CHECK_LISTS) {
    const kind = KIND_OF_LIST[list];
    if (kind === undefined) continue;
    for (const e of check[list]) {
      const cites = e.cites.filter((c) => area.paths.has(c.path));
      if (cites.length > 0) found.push({ kind, text: e.text, cites });
    }
  }
  return RISK_KINDS.flatMap((k) => found.filter((f) => f.kind === k));
}

/** The element id of an area's reason card, the target of its rectangle's link. */
export const areaAnchor = (id: string): string => `area-${id.replace(/[^A-Za-z0-9_.:-]/g, "_")}`;

const MAX_CARD_CITES = 3;

/** The card of a coloured area: id, label and colour badge; one line for each check entry. */
function areaCard(area: RiskArea, kind: RiskKind, reasons: readonly AreaReason[], cite: CiteHtml): string {
  const lines = reasons.map((x) => {
    const shown = x.cites.slice(0, MAX_CARD_CITES).map((c) => cite(c)).join(" ");
    const more = x.cites.length > MAX_CARD_CITES ? ` <span class="muted" title="${esc(x.cites.slice(MAX_CARD_CITES).map((c) => c.path).join(", "))}">+${x.cites.length - MAX_CARD_CITES}</span>` : "";
    return `<div class="re"><span class="rk ${x.kind}">${esc(RISK_NAMES[x.kind])}</span> <span class="rt">${prose(x.text)}</span> <span class="cites">${shown}${more}</span></div>`;
  });
  return `<div class="rcard" id="${esc(areaAnchor(area.id))}"><div class="rh"><span class="aid">${esc(area.id)}</span> <span class="rl">${esc(area.label)}</span> <span class="rb ${kind}">${esc(RISK_NAMES[kind])}</span></div><div class="rlines">${lines.join("")}</div></div>`;
}

const MAP_W = 960;
const MAP_H = 400;
const CHAR_W = 6.4;

/** The three riskiest spots, each a file and its reason; the full map is below. */
function topSpots(areas: readonly RiskArea[], check: ReportDoc["briefing"]["check"], cite: CiteHtml): string {
  const spots: Array<{ kind: RiskKind; text: string; cite: AreaReason["cites"][number] }> = [];
  for (const k of RISK_KINDS) {
    for (const a of areas) for (const x of areaReasons(a, check)) if (x.kind === k && k !== "none") spots.push({ kind: k, text: x.text, cite: x.cites[0]! });
  }
  const seen = new Set<string>();
  const top = spots.filter((x) => (seen.has(`${x.cite.path}|${x.text}`) ? false : (seen.add(`${x.cite.path}|${x.text}`), true))).slice(0, 3);
  if (top.length === 0) return "";
  return `<h3>Where to look first</h3><ol class="spots">${top.map((x) => `<li><span class="rk ${x.kind}">${esc(RISK_NAMES[x.kind])}</span> ${cite(x.cite)} <span class="muted">${prose(x.text)}</span></li>`).join("")}</ol>`;
}

/** The risk of each part of the change, for the appendix: the riskiest spots, the map, and a card for each area with something to check. */
export function riskSection(r: ReportDoc, cite: CiteHtml): string {
  const areas = riskAreas(r);
  if (areas.length === 0) return `<section class="vis" id="risk"><h2>Risk by area</h2><p class="muted">No area has changed lines.</p></section>`;
  const rects = squarify(areas.map((a) => ({ id: a.id, value: a.lines })), 0, 0, MAP_W, MAP_H);
  const byId = new Map(areas.map((a) => [a.id, a] as const));
  const cells: string[] = [];
  const kinds = new Map<string, RiskKind>();
  const counts = new Map<RiskKind, number>();
  const where = new Map<string, { x: number; y: number; w: number; h: number }>();
  for (const rect of rects) {
    const area = byId.get(rect.id)!;
    where.set(area.id, rect);
    const { kind, entries } = areaRisk(area, r.briefing.check);
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
    kinds.set(area.id, kind);
    const room = Math.floor((rect.w - 10) / CHAR_W);
    const full = `${area.id} ${area.label}`;
    const text = rect.h < 18 || room < area.id.length ? "" : full.length <= room ? full : area.id;
    const tip = [`${area.id} ${area.label} (${area.lines} lines changed)`, ...(entries.length === 0 ? [RISK_NAMES.none] : entries)].join("\n");
    const cell = [
      `<g><title>${esc(tip)}</title><rect x="${rect.x.toFixed(1)}" y="${rect.y.toFixed(1)}" width="${rect.w.toFixed(1)}" height="${rect.h.toFixed(1)}" fill="${RISK_FILL[kind]}" stroke="#ffffff" stroke-width="2"/>`,
      text === "" ? "" : `<text x="${(rect.x + 6).toFixed(1)}" y="${(rect.y + 15).toFixed(1)}" font-size="11" font-weight="600" fill="#1d2733">${esc(text)}</text>`,
      `</g>`,
    ].join("");
    // A coloured area links to its reason card; an area with nothing to check has none.
    cells.push(kind === "none" ? cell : `<a href="#${esc(areaAnchor(area.id))}">${cell}</a>`);
  }
  // The hotspot functions, as dots at the bottom of their area, left to right.
  const dots: string[] = [];
  const used = new Map<string, number>();
  for (const h of hotspots(r.measurements.records ?? [], undefined, true)) {
    const area = areas.find((a) => a.paths.has(h.path));
    const box = area === undefined ? undefined : where.get(area.id);
    if (area === undefined || box === undefined) continue;
    const k = used.get(area.id) ?? 0;
    used.set(area.id, k + 1);
    const perRow = Math.max(1, Math.floor((box.w - 12) / 14));
    const cx = box.x + 10 + (k % perRow) * 14;
    const cy = box.y + box.h - 10 - Math.floor(k / perRow) * 14;
    if (cy < box.y + 6) continue;
    dots.push(`<g><title>${esc(`${hotspotText(h)} — ${h.path}:${h.startLine}`)}</title><circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="5" fill="#1d2733" stroke="#ffffff" stroke-width="1.5"/></g>`);
  }
  const svg = [`<svg viewBox="0 0 ${MAP_W} ${MAP_H}" width="${MAP_W}" height="${MAP_H}" role="img" aria-label="${esc(`Risk map of ${areas.length} areas, sized by lines changed`)}" ${FONT}>`, ...cells, ...dots, `</svg>`].join("");
  const legend = RISK_KINDS.map((k) => `<span class="key"><span class="sw" style="background:${RISK_FILL[k]}"></span>${esc(RISK_NAMES[k])} ${counts.get(k) ?? 0}</span>`).join("");
  const hot = `<span class="key"><span class="sw dot"></span>hotspot function</span>`;
  const cards = RISK_KINDS.flatMap((k) => areas.filter((a) => kinds.get(a.id) === k && k !== "none")).map((a) => areaCard(a, kinds.get(a.id)!, areaReasons(a, r.briefing.check), cite));
  const top = topSpots(areas, r.briefing.check, cite);
  return `<section class="vis" id="risk"><h2>Risk by area</h2>${top}<div class="scroll">${svg}</div><div class="legend">${legend}${hot}</div>${cards.length > 0 ? `<div class="rcards">${cards.join("")}</div>` : ""}</section>`;
}

/**
 * Round 1's open items as the gate computes them (`openItems`, design §8) from the documents the pages are rendered from:
 * `qa.json`, `necessity.json` and the changed files `report.json` lists. Undefined while the Q&A is pending or skipped.
 */
export function htmlOpenItems(i: HtmlInput): Round1Issue[] | undefined {
  if (i.qa === undefined || i.qa.roundsSkipped !== undefined) return undefined;
  return openItems({ qa: JSON.stringify(i.qa), necessity: i.necessity !== undefined ? necessityJson(i.necessity) : undefined, files: i.report.files.map((f) => ({ path: f.path, previousPath: f.previousPath ?? null })), github: { owner: i.report.pull.owner, repo: i.report.pull.repo, head: i.report.pull.head, base: i.report.pull.base } });
}

/** The blocks of the first page a closed fold may take, in the order they go when the page is over its budget; the questions and answers are always folded, and the problem, the example and what the change does never are. */
export const FOLD_ORDER = ["bug-check", "parts", "open-items"] as const;
export type FoldBlock = (typeof FOLD_ORDER)[number];

/** The sections of `review.html` after the header, in order: the summary, the drawings, the open items, the bug or design check, the parts of the change, the questions and answers. */
export function visualSections(i: HtmlInput, l: VisualLinks, folded: ReadonlySet<FoldBlock> = new Set()): string[] {
  const open = htmlOpenItems(i);
  return [
    summarySection(i, open),
    diagramsSection(i.report),
    openItemsSection(i, open, l, folded.has("open-items")),
    bugCheckSection(i, l, open, folded.has("bug-check")),
    changesSection(i.report, l.appendix, folded.has("parts")),
    qaTableSection(i, l),
  ].filter((x) => x !== "");
}

export const VISUAL_CSS = FIRST_PAGE_CSS + SUMMARY_CSS + `
section.vis{background:var(--card);border:1px solid var(--line);border-radius:8px;margin:12px 0;padding:10px 14px 14px}
section.vis>h2{display:block;margin:0 0 8px}section.vis h3{display:block;margin:10px 0 4px;font-size:12px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted)}
.tiles{display:flex;flex-wrap:wrap;gap:6px;align-items:stretch}
.tile{display:inline-flex;flex-direction:column;justify-content:center;border:1px solid var(--line);border-radius:6px;padding:4px 10px;min-width:44px;text-align:center;text-decoration:none;color:var(--ink);background:var(--greybg);font-size:13px}
.tile small{font-size:10px;letter-spacing:.04em;opacity:.8}.tile strong{font-size:14px}
.tile.ok{background:var(--okbg);border-color:var(--ok)}.tile.warn{background:var(--warnbg);border-color:var(--warn)}.tile.bad{background:var(--badbg);border-color:var(--bad)}.tile.grey{background:var(--greybg);border-color:#90a4ae}
.legend{display:flex;flex-wrap:wrap;gap:4px 16px;margin-top:8px;font-size:12px;color:var(--muted)}.key{display:inline-flex;align-items:center;gap:5px}
.sw{display:inline-block;width:12px;height:12px;border-radius:2px;border:1px solid #b0bec5}.sw.ok{background:var(--okbg);border-color:var(--ok)}.sw.warn{background:var(--warnbg);border-color:var(--warn)}.sw.bad{background:var(--badbg);border-color:var(--bad)}.sw.grey{background:var(--greybg)}.sw.dot{background:#1d2733;border-radius:50%}
.rcards{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:8px;margin-top:10px}
.rcard{border:1px solid var(--line);border-radius:6px;padding:6px 8px;font-size:12px;background:var(--greybg)}.rcard:target{outline:3px solid #1f4f82;outline-offset:1px;background:#fff}
.rh{display:flex;gap:6px;align-items:center;flex-wrap:wrap}.aid{font-weight:700}.rl{flex:1;min-width:0}
.rb,.rk{display:inline-block;border-radius:3px;padding:0 5px;font-size:10px;font-weight:600;color:#1d2733;white-space:nowrap}
.rb.risk,.rk.risk{background:#e8847b}.rb.compatibility,.rk.compatibility{background:#f0a35e}.rb.behavior,.rk.behavior{background:#f2d16b}.rb.surface,.rk.surface{background:#7fb2e0}
.rlines{margin:4px 0 0}.re{margin:3px 0}.rcard .cites{font-size:11px}
`;
