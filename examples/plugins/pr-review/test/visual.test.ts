// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The grids of review.html (design §6.11): the scope bar, the question grid and its links, the page rendered from a large-mode run; and
 * the risk map of the appendix, with the treemap under it, the colour of an area and the reason cards.
 */
import { describe, expect, it } from "vitest";
import type { Draft } from "../src/draft.js";
import { htmlPagesFrom, htmlProblems, parseReportDoc, renderAppendixHtml, renderReviewHtml, type ReportDoc } from "../src/html.js";
import { LARGE_LIMITS, REHEARSAL_HEAD, REHEARSAL_MERGE_BASE } from "../src/rehearsal.js";
import { readParts, recordedAppendix, recordedHtml } from "../src/kit/parts.js";
import { PART_BASE, REVIEW_APPENDIX_HTML, REVIEW_HTML } from "../src/kit/constants.js";
import { firstPageProblems } from "../src/kit/firstpage.js";
import { squarify } from "../src/kit/treemap.js";
import { areaAnchor, areaReasons, areaRisk, checkCounts, questionGroups, riskAreas, riskSection, scopeBarSvg, TYPE_ABBREVIATIONS, type QuestionTile } from "../src/visual.js";
import { simulate } from "./support.js";

const GITHUB = { owner: "apache", repo: "skywalking-banyandb", head: REHEARSAL_HEAD, base: REHEARSAL_MERGE_BASE };

describe("the squarified treemap", () => {
  const items = [{ id: "a", value: 60 }, { id: "b", value: 25 }, { id: "c", value: 25 }, { id: "d", value: 10 }, { id: "e", value: 5 }, { id: "f", value: 5 }];
  const rects = squarify(items, 0, 0, 960, 400);
  const overlap = (a: (typeof rects)[number], b: (typeof rects)[number]): number => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));

  it("is deterministic: the same items give the same rectangles, whatever their order, ties broken by id", () => {
    expect(squarify(items, 0, 0, 960, 400)).toEqual(rects);
    expect(squarify([...items].reverse(), 0, 0, 960, 400)).toEqual(rects);
    const ties = squarify([{ id: "y", value: 1 }, { id: "x", value: 1 }], 0, 0, 10, 10);
    expect(ties.map((r) => r.id)).toEqual(["x", "y"]);
  });

  it("tiles the box exactly: every rectangle inside it, none overlapping another, their areas adding up to the box", () => {
    expect(rects.map((r) => r.id).sort()).toEqual(["a", "b", "c", "d", "e", "f"]);
    for (const r of rects) {
      expect(r.x).toBeGreaterThanOrEqual(-1e-9);
      expect(r.y).toBeGreaterThanOrEqual(-1e-9);
      expect(r.x + r.w).toBeLessThanOrEqual(960 + 1e-6);
      expect(r.y + r.h).toBeLessThanOrEqual(400 + 1e-6);
      expect(r.w).toBeGreaterThan(0);
      expect(r.h).toBeGreaterThan(0);
    }
    for (let i = 0; i < rects.length; i += 1) for (let j = i + 1; j < rects.length; j += 1) expect(overlap(rects[i]!, rects[j]!)).toBeLessThan(1e-6);
    expect(rects.reduce((n, r) => n + r.w * r.h, 0)).toBeCloseTo(960 * 400, 3);
  });

  it("sizes each rectangle in proportion to its value", () => {
    const total = items.reduce((n, i) => n + i.value, 0);
    for (const r of rects) expect((r.w * r.h) / (960 * 400)).toBeCloseTo(items.find((i) => i.id === r.id)!.value / total, 6);
  });

  it("keeps the rectangles close to squares, and draws an item of no size as large as the smallest positive one", () => {
    for (const r of rects) expect(Math.max(r.w / r.h, r.h / r.w)).toBeLessThan(6);
    const zero = squarify([{ id: "big", value: 9 }, { id: "none", value: 0 }], 0, 0, 100, 100);
    expect(zero.find((r) => r.id === "none")!.w * zero.find((r) => r.id === "none")!.h).toBeCloseTo(100 * 100 / 2, 6);
    expect(squarify([], 0, 0, 10, 10)).toEqual([]);
    expect(squarify([{ id: "only", value: 3 }], 5, 7, 20, 30)).toEqual([{ id: "only", x: 5, y: 7, w: 20, h: 30 }]);
  });
});

describe("the colour of an area on the risk map", () => {
  const cite = (path: string) => [{ path, side: "head" as const, start: 1, end: 2, symbol: "" }];
  const area = { id: "A1", label: "the write path", lines: 10, paths: new Set(["pkg/a.go", "pkg/b.go"]) };
  const check = (over: Partial<ReportDoc["briefing"]["check"]>): ReportDoc["briefing"]["check"] => ({ surfaces: [], behavior: [], compatibility: [], risks: [], tests: [], ...over });

  it("is none when no entry of the check lists cites a file of the area, and the tests list says nothing of risk", () => {
    expect(areaRisk(area, check({})).kind).toBe("none");
    expect(areaRisk(area, check({ risks: [{ text: "elsewhere", cites: cite("pkg/z.go") }] })).kind).toBe("none");
    expect(areaRisk(area, check({ tests: [{ text: "a test", cites: cite("pkg/a.go") }] }))).toEqual({ kind: "none", entries: [] });
  });

  it("takes the most serious kind cited: risk, then compatibility, then changed behavior, then new surface", () => {
    const entry = (text: string, path = "pkg/a.go") => ({ text, cites: cite(path) });
    expect(areaRisk(area, check({ surfaces: [entry("s")] })).kind).toBe("surface");
    expect(areaRisk(area, check({ surfaces: [entry("s")], behavior: [entry("b")] })).kind).toBe("behavior");
    expect(areaRisk(area, check({ surfaces: [entry("s")], behavior: [entry("b")], compatibility: [entry("c")] })).kind).toBe("compatibility");
    const all = areaRisk(area, check({ surfaces: [entry("s")], behavior: [entry("b")], compatibility: [entry("c")], risks: [entry("r", "pkg/b.go")] }));
    expect(all.kind).toBe("risk");
    // The tooltip's entries, most serious first, one line each.
    expect(all.entries).toEqual(["risk: r", "compatibility: c", "changed behavior: b", "new surface: s"]);
  });
});

describe("the scope bar", () => {
  const scope = { production: { files: 3, added: 600, deleted: 40 }, tests: { files: 2, added: 300, deleted: 10 }, docs: { files: 1, added: 90, deleted: 0 }, generated: { files: 1, added: 10, deleted: 5 } };

  it("is one stacked bar of the lines added, split four ways in proportion, with counts as labels, and a thin bar of the lines deleted", () => {
    const svg = scopeBarSvg(scope);
    const widths = [...svg.matchAll(/<rect x="[\d.]+" y="0" width="([\d.]+)" height="30"/g)].map((m) => Number(m[1]));
    expect(widths).toHaveLength(4);
    expect(widths.reduce((a, b) => a + b, 0)).toBeCloseTo(960, 0);
    expect(widths[0]! / 960).toBeCloseTo(0.6, 2);
    expect(widths[1]! / 960).toBeCloseTo(0.3, 2);
    expect(svg).toContain(">Production code +600<");
    expect(svg).toContain(">Tests +300<");
    // The small segments do not fit a label; the legend names every kind with its counts.
    expect(svg).toContain("Generated / other +10 −5");
    expect(svg).toContain("Docs +90 −0");
    expect(svg.match(/height="8"/g)).toHaveLength(3);
    expect(svg).toContain("<title>Production code: 3 files, +600 −40</title>");
  });

  it("says so when no line changed", () => {
    expect(scopeBarSvg({ production: { files: 0, added: 0, deleted: 0 }, tests: { files: 0, added: 0, deleted: 0 }, docs: { files: 0, added: 0, deleted: 0 }, generated: { files: 0, added: 0, deleted: 0 } })).toContain("no changed lines");
  });

  it("counts the checks as passed, failed and pending", () => {
    expect(checkCounts([{ status: "completed", conclusion: "success" }, { status: "completed", conclusion: "failure" }, { status: "in_progress", conclusion: null }, { status: "completed", conclusion: "skipped" }])).toEqual({ passed: 2, failed: 1, pending: 1 });
  });
});

describe("the question grid's order and labels", () => {
  const q = (id: string, item: string, type = "purpose", status = "answered"): QuestionTile => ({ id, type, item, text: `${id}?`, status });

  it("puts N1 first, then groups the questions by the change they are about, in the order asked", () => {
    const g = questionGroups([q("Q2", "W2"), q("N1", "", "necessity"), q("Q1", "W1"), q("Q3", "W2", "missing-test"), q("Q4", "W1", "missing-test")]);
    expect(g.n1.map((x) => x.id)).toEqual(["N1"]);
    expect(g.groups.map((x) => [x.item, x.tiles.map((t) => t.id)])).toEqual([["W2", ["Q2", "Q3"]], ["W1", ["Q1", "Q4"]]]);
  });

  it("has a short label for every question type", () => {
    for (const t of ["necessity", "purpose", "existing-reuse-common", "missing-test", "split-function", "complexity-coverage", "weak-test", "other"]) expect(TYPE_ABBREVIATIONS[t]).toMatch(/^[A-Z]{3,5}$/);
  });
});

describe("review.html of a large-mode run", () => {
  const sim = simulate({ scenarioName: "large-pull-request", config: { limits: LARGE_LIMITS }, maxSteps: 250 });
  const written = recordedHtml(sim.evidence, false);
  const appendixWritten = recordedAppendix(sim.evidence, false);
  if (written.state !== "read" || appendixWritten.state !== "read") throw new Error("the pages were not written");
  const html = written.value;
  const appendix = appendixWritten.value;
  const report = parseReportDoc(sim.written!.json)!;

  it("has the sections of the first page after the header, in order, holds no code and passes the inertness check", () => {
    const at = ["<header", "<h2>Summary</h2>", "<h2>How it works, as a picture</h2>", "<h2>The parts of the change</h2>", "<h2>Questions</h2>"].map((s) => html.indexOf(s));
    expect(at.every((n) => n > 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(htmlProblems(html, GITHUB)).toEqual([]);
    expect(firstPageProblems(html)).toEqual([]);
    expect(html).not.toMatch(/<(script|link|img|iframe|ul|ol|table)\b/);
  });

  it("has one card for each high-level change (W1…): the reporter's sentence on the page, its core files and bounded cited code in the appendix", () => {
    const changes = report.briefing.whatsNew;
    expect(changes.length).toBeGreaterThan(0);
    expect(report.cards!.map((c) => c.id)).toEqual(changes.map((_, n) => `W${n + 1}`));
    const paths = new Set(report.files.map((f) => f.path));
    for (const [n, c] of report.cards!.entries()) {
      expect(c.overview).toBe(changes[n]!.overview);
      expect(c.core.length).toBeGreaterThan(0);
      for (const p of c.core) expect(paths.has(p), p).toBe(true);
      expect(c.excerpts.reduce((a, e) => a + e.lines.length, 0)).toBeLessThanOrEqual(36);
      for (const e of c.excerpts) expect(e.lines.length).toBeLessThanOrEqual(12);
      expect(html).toContain(`<div class="chg" id="W${n + 1}">`);
      expect(html).toContain(`href="review-appendix.html#change-W${n + 1}"`);
      expect(appendix).toContain(`<div class="chg" id="change-W${n + 1}">`);
    }
    expect(appendix).toContain('<div class="ex">');
  });

  it("is deterministic", () => {
    expect(renderReviewHtml({ report })).toBe(renderReviewHtml({ report }));
    expect(htmlPagesFrom(sim.written!.json, undefined, undefined, undefined, { noDesign: "none" })!.review).toBe(htmlPagesFrom(sim.written!.json, undefined, undefined, undefined, { noDesign: "none" })!.review);
  });

  it("draws one rectangle for each area with changed lines, each sized by its lines and carrying a tooltip with its label", () => {
    const risk = appendix.slice(appendix.indexOf("<h2>Risk map</h2>"), appendix.indexOf("<h2>Data flow per new feature</h2>"));
    const areas = riskAreas(report);
    expect(areas.length).toBeGreaterThanOrEqual(3);
    const cells = [...risk.matchAll(/<g><title>([^<]*)<\/title><rect x="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="([\d.]+)"/g)];
    expect(cells).toHaveLength(areas.length);
    const total = areas.reduce((n, a) => n + a.lines, 0);
    for (const a of areas) {
      const cell = cells.find((c) => c[1]!.startsWith(`${a.id} `))!;
      expect(cell[1]).toContain(`(${a.lines} lines changed)`);
      expect((Number(cell[4]) * Number(cell[5])) / (960 * 400)).toBeCloseTo(a.lines / total, 2);
    }
    // The legend names the five colours with counts.
    for (const name of ["risk", "compatibility", "changed behavior", "new surface", "nothing to check"]) expect(risk).toContain(`</span>${name} `);
    expect(risk).toContain("hotspot function");
  });

  it("puts the hotspot functions as at most five dots, each with a tooltip", () => {
    const dots = [...appendix.matchAll(/<g><title>([^<]*)<\/title><circle /g)];
    expect(dots.length).toBeGreaterThan(0);
    expect(dots.length).toBeLessThanOrEqual(5);
    for (const d of dots) expect(d[1]).toMatch(/CRAP .*complexity .*— .+:\d+$/);
  });

  it("says in the question grid that there is no intake review in this run", () => {
    const grid = html.slice(html.indexOf("<h2>Questions</h2>"));
    expect(grid).toContain("No intake review is part of this run");
    expect(grid).not.toMatch(/href="review-appendix.html#q-Q/);
  });
});

describe("the question grid of a run whose context is the intake review", () => {
  const sim = simulate({ scenarioName: "intake-review" });
  const final = readParts(sim.evidence, PART_BASE.finalHtml, REVIEW_HTML);
  const finalAppendix = readParts(sim.evidence, PART_BASE.finalAppendix, REVIEW_APPENDIX_HTML);
  if (final.state !== "read" || finalAppendix.state !== "read") throw new Error("the pages were not written");
  const html = final.value;

  it("shows every question of the intake review as a tile that links to its anchor in the appendix, grouped by high-level change", () => {
    const grid = html.slice(html.indexOf("<h2>Questions</h2>"));
    const tiles = [...grid.matchAll(/<a class="tile (ok|warn|bad|grey) (?:q)" href="review-appendix.html#q-([A-Za-z0-9]+)">/g)];
    expect(tiles.map((t) => t[2])).toEqual(["Q1"]);
    // A group is named by the part of the change it is about, whole.
    const w1 = /<div class="chg" id="W1"><div class="ch">([^<]*)<\/div>/.exec(html)![1]!;
    expect(w1.length).toBeGreaterThan(10);
    expect(grid).toContain(`<span>${w1}</span>`);
    for (const t of tiles) expect(finalAppendix.value).toMatch(new RegExp(`<details id="q-${t[2]}"`));
    expect(html).toContain('<a class="tile bad q" href="review-appendix.html#q-Q1"');
    expect(firstPageProblems(html)).toEqual([]);
    expect(grid).toContain("</span>needs author 1</span>");
  });
});

describe("the reason cards under the risk map of the appendix", () => {
  const base = parseReportDoc(simulate({ scenarioName: "large-pull-request", config: { limits: LARGE_LIMITS }, maxSteps: 250 }).written!.json)!;
  const areas = riskAreas(base);
  const pathOf = (a: (typeof areas)[number]): string => [...a.paths][0]!;
  const cite = (path: string, start = 3) => ({ path, side: "head" as const, start, end: start + 1, symbol: "" });
  const long = `${"a long risk ".repeat(30)}end`;
  const report: ReportDoc = {
    ...base,
    briefing: {
      ...base.briefing,
      check: {
        surfaces: [{ text: "a new surface", cites: [cite(pathOf(areas[2]!))] }],
        behavior: [],
        compatibility: [{ text: "<b>compat</b> & more", cites: [cite(pathOf(areas[1]!), 7)] }],
        risks: [{ text: long, cites: [cite(pathOf(areas[0]!)), cite(pathOf(areas[2]!), 20)] }],
        tests: [{ text: "only a test", cites: [cite(pathOf(areas[3]!))] }],
      },
    },
  };
  const finding = { id: "F7", aspect: "correctness", raisedBy: "correctness", pass: 1, path: pathOf(areas[1]!), side: "RIGHT", startLine: 4, endLine: 4, severity: "P2", kind: "non-behavioral", content: "a finding", suggestion: "", evidence: "", distinct: true, state: "confirmed", reaffirmed: [], notes: [] };
  const gone = { ...finding, id: "F8", state: "dismissed" };
  const elsewhere = { ...finding, id: "F9", path: pathOf(areas[3]!) };
  const draft = { recommended: "comment", review: { aspects: [{ aspect: "correctness" }], findings: [finding, gone, elsewhere] } } as unknown as Draft;
  const html = renderAppendixHtml({ report });
  const withFindings = riskSection(report, (c) => c.path, draft);
  const risk = html.slice(html.indexOf("<h2>Risk map</h2>"), html.indexOf("<h2>Data flow per new feature</h2>"));
  const github = { owner: report.pull.owner, repo: report.pull.repo, head: report.pull.head, ...(report.pull.base !== undefined ? { base: report.pull.base } : {}) };
  const kindOf = (a: (typeof areas)[number]): string => areaRisk(a, report.briefing.check).kind;
  const cardOf = (a: (typeof areas)[number], page = risk): string => page.slice(page.indexOf(`id="${areaAnchor(a.id)}"`)).split('<div class="rcard"')[0]!;

  it("has a card for each coloured area, in the colour precedence then the area order, and none for a grey one", () => {
    const ids = [...risk.matchAll(/<div class="rcard" id="area-([A-Za-z0-9_.:-]+)">/g)].map((m) => m[1]);
    const order = ["risk", "compatibility", "behavior", "surface"];
    const expected = order.flatMap((k) => areas.filter((a) => kindOf(a) === k).map((a) => a.id));
    expect(expected.length).toBeGreaterThanOrEqual(3);
    expect(ids).toEqual(expected);
    for (const a of areas.filter((x) => kindOf(x) === "none")) {
      expect(risk).not.toContain(`id="${areaAnchor(a.id)}"`);
      expect(risk).not.toContain(`href="#${areaAnchor(a.id)}"`);
    }
  });

  it("shows each entry with its category tag, its whole text, and its cites as GitHub links", () => {
    expect(risk).toContain('<span class="rk risk">risk</span>');
    expect(risk).toContain('<span class="rk compatibility">compatibility</span>');
    expect(risk).toContain('<span class="rk surface">new surface</span>');
    expect(risk).toContain(`>${long}<`);
    expect(risk).toContain("&lt;b&gt;compat&lt;/b&gt; &amp; more");
    expect(risk).toContain(`href="https://github.com/${github.owner}/${github.repo}/blob/${github.head}/${pathOf(areas[1]!).split("/").map(encodeURIComponent).join("/")}#L7-L8"`);
    // The risk entry cites two areas; each card shows the cites inside its own area only.
    expect(cardOf(areas[2]!)).toContain("#L20-L21");
    expect(cardOf(areas[0]!)).not.toContain("#L20-L21");
  });

  it("shows the live findings located in the area's files as chips that link to the finding, and none when the review layer did not run", () => {
    expect(cardOf(areas[1]!, withFindings)).toContain('<a class="fchip confirmed" href="#f-F7" title="F7 P2 confirmed: a finding (');
    expect(cardOf(areas[1]!, withFindings)).toContain(">F7 P2</a>");
    expect(withFindings).not.toContain("#f-F8");
    expect(withFindings).not.toContain("#f-F9");
    expect(renderAppendixHtml({ report })).not.toContain('class="fchip');
    // The first page names no finding by its place: it counts them.
    const page = renderReviewHtml({ report, review: draft });
    expect(page).toContain("<h2>Review</h2>");
    expect(firstPageProblems(page)).toEqual([]);
  });

  it("links each coloured rectangle to its card and keeps the tooltip, and links no grey one", () => {
    const cells = [...risk.matchAll(/(<a href="#area-[^"]+">)?<g><title>([^<]*)<\/title><rect /g)];
    expect(cells).toHaveLength(areas.length);
    for (const a of areas) {
      const cell = cells.find((c) => c[2]!.startsWith(`${a.id} `))!;
      expect(cell[1]).toBe(kindOf(a) === "none" ? undefined : `<a href="#${areaAnchor(a.id)}">`);
      if (kindOf(a) !== "none") expect(risk).toContain(`id="${areaAnchor(a.id)}"`);
    }
    expect(areaReasons(areas[0]!, report.briefing.check).map((x) => x.kind)).toEqual(["risk"]);
  });

  it("styles the target card, runs no script and passes the inertness check; only in-page fragments are new", () => {
    expect(html).toContain(".rcard:target{outline");
    expect(html).not.toMatch(/<script\b/);
    expect(htmlProblems(html, github)).toEqual([]);
    const page = (href: string): string => `<!doctype html><html><body><a href="${href}">x</a></body></html>`;
    expect(htmlProblems(page("#area-A1"), github)).toEqual([]);
    expect(htmlProblems(page("https://example.com/#area-A1"), github)).not.toEqual([]);
    expect(htmlProblems(page("javascript:alert(1)"), github)).not.toEqual([]);
    expect(htmlProblems(page("#a b"), github)).not.toEqual([]);
    expect(htmlProblems(`<!doctype html><html><body><script>1</script></body></html>`, github)).not.toEqual([]);
  });
});
