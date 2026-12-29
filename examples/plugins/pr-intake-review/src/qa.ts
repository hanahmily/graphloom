// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The Q&A as output (design §7.4): `qa.json` (`pr-qa-v1`), which the
 * validators, the ledger and the review layer read, and the Q&A part of
 * `review.md`, grouped by change item and then by symbol. `needs author`
 * entries are marked so they stand out, proposals follow their answers, and
 * an unexported helper's "none found" answers are shown compactly under its
 * item, each with its searches.
 */
import type { FinalAnswer } from "./answers.js";
import type { Groundwork } from "./kit/groundwork.js";
import { brokenNote, effectiveConclusion, NECESSITY_ID, necessityJson, skippedNote, findingText, UNCHECKED_FINDING, supportedBreaks, type NecessityRecord } from "./necessity.js";
import { incrementalLine, type IncrementalNote } from "./incremental.js";
import { describeReasons, type ReviewMode } from "./kit/mode.js";
import { BUG_TYPE, DECISION_TYPE, DESIGN_TYPE, TEST_GAP_TYPE, type PurposeRecord, type Question } from "./questions.js";
import { pageQuestion, shortOf } from "./answerwords.js";
import { itemIds, NO_OPEN_ITEMS, OPEN_ITEMS_LABEL, openItems, ROUND1_LABEL, type GateFile, type Round1Issue } from "./round1.js";
import { searchLine, withMeasure } from "./searchview.js";
import { questionItems, type ReportView } from "./kit/reportview.js";
import type { PullRequest } from "./kit/request.js";
import type { SymbolDef } from "./kit/symbols.js";

export const QA_FILE_SCHEMA = "pr-qa-v1";
/** What the Q&A says of the detail questions round 1 no longer asks (design-pr-review-split §3.2). */
export const DETAIL_NOTE = "not asked: tests, splits, complexity and per-symbol reuse are the PR review's (pr-review), as leads for its reviewers";

export interface QaInput {
  pr: PullRequest;
  base: string | undefined;
  view: ReportView;
  groundwork: Groundwork;
  /** The pull request's changed files: what the gate counts as the change when it judges an `existing` item (design §8). */
  files: readonly GateFile[];
  purposes: PurposeRecord[];
  questions: Question[];
  answers: FinalAnswer[];
  /** N1's checked answer and what it decided (design §7.5). */
  necessity?: NecessityRecord;
  /** The other questions were skipped: N1 concluded unnecessary and the checker supports it. */
  skipped?: boolean;
  /** Standard or large (design §7.6); absent means standard. */
  mode?: ReviewMode;
  /** The kind of change, which set of questions was asked (design §5.1.1); the report leads with it. */
  kind?: { kind: string; why: string };
  /** Large mode: how many batches of questions the answerer worked through. */
  batches?: number;
  /** How this head's round 1 went when an earlier head's ledger exists: what was asked and carried, or why it was a full round (design §6.7). */
  incremental?: IncrementalNote;
}

const oneLine = (s: string): string => s.replace(/\s*\n\s*/g, " ").trim();
/** A quote of code, or a search pattern, as evidence shows it: cut where it is long, which only code is. */
const codeExcerpt = (s: string, n: number): string => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);

/** Where the text around the change says what the answer states (design §5.8): the title, a commit or the issue is quoted, the description is only named. */
export function statedLine(s: { source: string; quote: string } | undefined): string | undefined {
  if (s === undefined || s.source === "none") return undefined;
  if (s.source === "body" || s.quote === "") return "The pull request itself says this; its words are not repeated here.";
  return `Stated in the ${s.source === "issue" ? "linked issue" : s.source === "commit" ? "commit messages" : "pull request's title"}: "${oneLine(s.quote)}"`;
}

/** `qa.json`: the symbols, the purposes, the inventory, and every question with its answer. */
export function qaJson(i: QaInput): string {
  const answers = new Map(i.answers.map((a) => [a.question, a] as const));
  const inv = i.groundwork.inventory;
  return JSON.stringify({
    schema: QA_FILE_SCHEMA,
    mode: (i.mode ?? { mode: "standard" }).mode,
    ...(i.kind !== undefined ? { kind: i.kind.kind, kindWhy: i.kind.why } : {}),
    ...(i.incremental !== undefined ? { incremental: i.incremental } : {}),
    ...(i.mode?.mode === "large" ? { modeReasons: i.mode.reasons, ...(i.batches !== undefined ? { batches: i.batches } : {}) } : {}),
    pull: { owner: i.pr.owner, repo: i.pr.repo, number: i.pr.number, head: i.pr.head, ...(i.base !== undefined ? { base: i.base } : {}) },
    symbols: i.groundwork.symbols.map((s) => ({
      id: s.id,
      path: s.path,
      qualified: s.qualified,
      kind: s.kind,
      change: s.change,
      exported: s.exported,
      startLine: s.startLine,
      endLine: s.endLine,
      ...(s.item !== undefined ? { item: s.item } : {}),
      similar: i.groundwork.candidates.filter((c) => c.symbol === s.id && c.similarity > 0).map((c) => ({ path: c.path, line: c.line, score: c.similarity })),
      tests: (i.groundwork.testMap.get(s.id) ?? []).length,
    })),
    purposes: i.purposes,
    ...(i.necessity !== undefined ? { necessity: { conclusion: effectiveConclusion(i.necessity.final), ...(supportedBreaks(i.necessity.final).length > 0 ? { principlesBroken: supportedBreaks(i.necessity.final) } : {}), ...(i.necessity.principles !== undefined ? { principles: i.necessity.principles } : {}), decision: i.necessity.decision, ...(i.necessity.carried !== undefined ? { carried: i.necessity.carried } : {}), skipped: i.skipped === true, ...(i.skipped === true ? { note: skippedNote(i.necessity.decision) } : {}), detail: i.necessity.final.necessity } } : {}),
    inventory: { dependencies: inv.dependencies, packages: inv.packages.length, truncated: inv.truncated },
    details: DETAIL_NOTE,
    questions: i.questions.map((q) => {
      const a = answers.get(q.id);
      const { question: _id, ...rest } = a ?? ({} as Partial<FinalAnswer>);
      return { id: q.id, type: q.type, item: q.item, ...(q.symbol !== undefined ? { symbol: q.symbol } : {}), ...(q.fn !== undefined ? { function: q.fn } : {}), ...(q.fnPath !== undefined ? { functionPath: q.fnPath } : {}), text: q.text, origin: q.origin, ...(q.stable !== undefined ? { stable: q.stable } : {}), ...(q.carried !== undefined ? { carried: { head: q.carried } } : {}), ...(a !== undefined ? { answer: rest } : {}) };
    }),
  });
}

/** An existing-feature answer's equivalents, each with whether the pull request uses it and what the checker said of that claim. */
export function reuseText(a: Pick<FinalAnswer, "equivalents" | "check">): string {
  const checks = new Map((a.check.reuse ?? []).map((c) => [c.equivalent, c] as const));
  return (a.equivalents ?? [])
    .map((e, i) => {
      if (!e.reusedByPullRequest) return `\`${oneLine(e.name)}\` (not used by the pull request${(e.justification ?? "").trim() !== "" ? `; the answer gives a reason: ${oneLine(e.justification ?? "")}` : ""})`;
      const c = checks.get(i + 1);
      const sites = e.uses.map((u) => `\`${u.path}:${u.start === u.end ? u.start : `${u.start}-${u.end}`}\``).join(", ");
      return `\`${oneLine(e.name)}\` (used by the pull request at ${sites}; checker: ${c === undefined ? "not judged" : `${c.verdict}${c.note !== "" ? `: ${oneLine(c.note)}` : ""}`})`;
    })
    .join(", ");
}

function evidenceLine(a: FinalAnswer): string {
  const parts: string[] = [];
  if (a.citations.length > 0) parts.push(`cites ${a.citations.map((c) => `${c.tree === "base" ? "" : `${c.tree} `}\`${c.path}${c.start < 1 ? "" : c.start === c.end ? `:${c.start}` : `:${c.start}-${c.end}`}\`${c.quote.trim() !== "" ? ` "${codeExcerpt(oneLine(c.quote), 70)}"` : ""}`).join(", ")}`);
  if (a.searches.length > 0) parts.push(`searches ${a.searches.map((s) => searchLine(s, 80)).join("; ")}`);
  if (a.inventory.length > 0) parts.push(`inventory ${a.inventory.map((d) => `${d.name}@${d.version}`).join(", ")}`);
  if (a.metrics.length > 0) parts.push(`metrics ${a.metrics.map((m) => `${m.function} (${m.path}) ${m.name} ${m.value}`).join(", ")}`);
  if ((a.equivalents ?? []).length > 0) parts.push(`equivalents ${reuseText(a)}`);
  const check =a.check.verdict === "unchecked" ? "not checked (no answer checker ran)" : a.check.verdict === "downgraded" ? `downgraded to needs author${a.check.note !== "" ? ` (${oneLine(a.check.note)})` : ""}` : `${a.check.verdict}${a.check.note !== "" ? `: ${oneLine(a.check.note)}` : ""}`;
  return `  Evidence: ${parts.length === 0 ? "none" : parts.join("; ")}. Checker: ${check}.${a.check.searches.length > 0 ? ` Its own searches: ${a.check.searches.map((s) => searchLine(s, 60)).join("; ")}.` : ""}`;
}

function proposalLines(a: FinalAnswer): string[] {
  const p = a.proposal;
  if (p.kind === "split") return [`  Proposal: ${p.splits.map((s) => `\`${s.name}\` (lines ${s.startLine}–${s.endLine}): ${oneLine(s.responsibility)}`).join("; ")}.`];
  if (p.kind === "test") return [`  Proposal: \`${p.testName}\` in ${p.testFile}${p.cases.length > 0 ? `, cases ${p.cases.map((c) => `${oneLine(c.input)} (${oneLine(c.branches)})`).join("; ")}` : ""}.`];
  if (p.kind === "assertion") return [`  Proposal: ${oneLine(p.assertion)}`];
  return [];
}

function questionLines(q: Question, a: FinalAnswer | undefined): string[] {
  const mark = a?.status === "needs author" ? " ▶ needs author" : "";
  const lines = [`- **${q.id} [${q.type}]${mark}**${q.carried !== undefined ? ` (carried from ${q.carried.slice(0, 7)})` : ""} ${oneLine(q.text)}`];
  if (a === undefined) return [...lines, "  **A — not answered.**"];
  lines.push(`  **A — ${a.status}${a.proposal.kind === "split" && a.status === "answered" ? " (proposal)" : ""}.** ${oneLine(a.answer)}`, ...(statedLine(a.stated) !== undefined ? [`  ${statedLine(a.stated)}`] : []), evidenceLine(a), ...proposalLines(a));
  const f = a.finding;
  if (q.type === "bug-real" && f !== undefined) {
    lines.push(f.outcome === "not-run" ? `  Reproduction: not run — ${oneLine(f.observed)}` : `  Reproduction on the base (${f.outcome}): \`${oneLine(f.command)}\` printed "${codeExcerpt(oneLine(f.observed), 300)}"`);
    if (f.case.trim() !== "") lines.push("  Case:", "  ```", ...f.case.split("\n").map((l) => `  ${l}`), "  ```");
  }
  if (q.type === "design-decision" && f !== undefined && f.outcome !== "none") lines.push(`  Finding: ${f.outcome}${f.statement !== "" ? ` — ${oneLine(f.statement)}` : ""}`);
  if (q.type === TEST_GAP_TYPE && f !== undefined && f.outcome !== "none") lines.push(`  Test gap (${f.outcome}): ${oneLine(f.statement)}${f.observed !== "" ? ` This pull request's test: ${oneLine(f.observed)}` : ""}`);
  if (q.type === DESIGN_TYPE && f !== undefined && f.outcome !== "none") lines.push(`  Design (${f.outcome}): ${oneLine(f.statement)}${f.observed !== "" ? ` Does not match: ${oneLine(f.observed)}` : ""}`);
  if (a.notes.length > 0) lines.push(`  Note: ${a.notes.join("; ")}.`);
  if (a.history.length > 1) lines.push(`  Statements before the ${a.check.verdict === "downgraded" ? "downgrade" : "correction"}: ${a.history.map((h, n) => `${n === 0 ? "first" : "corrected"} (${h.status}): "${oneLine(h.answer)}"`).join("; ")}.`);
  return lines;
}

const COMPACT: ReadonlySet<string> = new Set(["existing-feature"]);

/** The Q&A part of `review.md` (design §7.4). */
export function renderQa(i: QaInput): string {
  const asked = i.questions.filter((q) => q.id !== NECESSITY_ID);
  const since = i.incremental !== undefined ? [incrementalLine(i.incremental)] : [];
  if (i.skipped === true) return ["# Q&A", ...since, `${NECESSITY_ID} is answered above, under Necessity.`, skippedNote(i.necessity?.decision ?? {}), ""].join("\n");
  const answers = new Map(i.answers.map((a) => [a.question, a] as const));
  const by = (s: FinalAnswer["status"]): number => i.answers.filter((a) => a.question !== NECESSITY_ID && a.status === s).length;
  const lines = [
    "# Q&A",
    ...since,
    ...(i.mode?.mode === "large" ? [`Mode: large (${describeReasons(i.mode.reasons)}): the questions follow the large-mode rules (asked per high-level change, W1…: its purpose when the pull request does not state it, one question on whether the codebase already has it, a library can do it or common logic exists, and which tests cover it)${i.batches !== undefined ? `, answered in ${i.batches} batch(es) of at most 15 questions` : ""}.`] : []),
    ...(i.necessity !== undefined ? [`${NECESSITY_ID} (necessity) is answered above, under Necessity: ${effectiveConclusion(i.necessity.final)}; ${i.necessity.decision.reason}.`] : []),
    `${asked.length} question${asked.length === 1 ? "" : "s"} (${asked.filter((q) => q.origin === "required").length} required, ${asked.filter((q) => q.origin === "added").length} added by the questioner): ${by("answered")} answered, ${by("partially answered")} partially answered, ${by("needs author")} needs author. Detail questions: ${DETAIL_NOTE}.`,
    `Dependency inventory: ${i.groundwork.inventory.dependencies.length} declared dependencies (${i.groundwork.inventory.dependencies.filter((d) => d.source !== undefined).length} with source available, ${i.groundwork.inventory.dependencies.filter((d) => d.source === undefined).length} source unavailable), ${i.groundwork.inventory.packages.length} internal directories${i.groundwork.inventory.truncated.length > 0 ? `; ${i.groundwork.inventory.truncated.join("; ")}` : ""}.`,
    "",
  ];
  const symbols = new Map(i.groundwork.symbols.map((s) => [s.id, s] as const));
  const itemIds = [...new Set([...questionItems(i.view).map((x) => x.id)].filter((id) => asked.some((q) => q.item === id)))];
  const itemById = new Map(questionItems(i.view).map((x) => [x.id, x] as const));
  for (const id of itemIds) {
    const item = itemById.get(id)!;
    lines.push(`### ${id}. ${oneLine(item.text)}`);
    lines.push("");
    const here = asked.filter((q) => q.item === id);
    const own = here.filter((q) => q.symbol === undefined && q.fn === undefined);
    for (const q of own) lines.push(...questionLines(q, answers.get(q.id)));
    if (own.length > 0) lines.push("");
    // A symbol's questions, with an unexported helper's "none found" answers set apart.
    const compact: Array<{ sym: SymbolDef; searches: string[] }> = [];
    const symbolIds = [...new Set(here.filter((q) => q.symbol !== undefined).map((q) => q.symbol!))];
    for (const sid of symbolIds.sort((a, b) => i.groundwork.symbols.findIndex((s) => s.id === a) - i.groundwork.symbols.findIndex((s) => s.id === b))) {
      const sym = symbols.get(sid);
      if (sym === undefined) continue;
      const qs = here.filter((q) => q.symbol === sid);
      const quiet = (q: Question): boolean => !sym.exported && COMPACT.has(q.type) && answers.get(q.id)?.none_found === true && answers.get(q.id)?.status !== "needs author";
      const quietQs = qs.filter(quiet);
      if (quietQs.length > 0) compact.push({ sym, searches: [...new Set(quietQs.flatMap((q) => answers.get(q.id)!.searches.map((s) => `\`${codeExcerpt(oneLine(s.pattern), 60)}\``)))] });
      const shown = qs.filter((q) => !quiet(q));
      if (shown.length === 0) continue;
      lines.push(`#### \`${sym.qualified}\` — ${sym.path}:${sym.startLine} (${sym.change})`);
      for (const q of shown) lines.push(...questionLines(q, answers.get(q.id)));
      lines.push("");
    }
    const fnQs = here.filter((q) => q.symbol === undefined && q.fn !== undefined);
    for (const q of fnQs) {
      lines.push(`#### \`${q.fn}\``);
      lines.push(...questionLines(q, answers.get(q.id)), "");
    }
    if (compact.length > 0) {
      lines.push("<details>", `<summary>Unexported helpers with no existing equivalent, library or shared logic found (${compact.length})</summary>`, "");
      for (const c of compact) lines.push(`- \`${c.sym.name}\` (${c.sym.path}:${c.sym.startLine}): searched ${c.searches.length > 0 ? c.searches.join(", ") : "the base tree"}; the ${i.groundwork.inventory.dependencies.length} declared dependencies: ${i.groundwork.inventory.dependencies.filter((d) => d.source === undefined).length} with source unavailable → none.`);
      lines.push("", "</details>", "");
    }
  }
  const orphans = asked.filter((q) => !itemById.has(q.item));
  if (orphans.length > 0) {
    lines.push(orphans.every((q) => q.type === "bug-real" || q.type === "design-decision" || q.type === TEST_GAP_TYPE) ? "### Bug questions" : orphans.every((q) => q.type === DESIGN_TYPE) ? "### Design question" : "### Other questions");
    for (const q of orphans) lines.push(...questionLines(q, answers.get(q.id)));
    lines.push("");
  }
  if (i.groundwork.notes.length > 0) lines.push(`Notes on the groundwork: ${i.groundwork.notes.join(" | ")}`, "");
  return lines.join("\n");
}


const cite = (c: { path: string; tree: string; start: number; end: number; quote: string }): string => `${c.tree === "base" ? "" : `${c.tree} `}\`${c.path}${c.start === c.end ? `:${c.start}` : `:${c.start}-${c.end}`}\` "${codeExcerpt(oneLine(c.quote), 160)}"`;

/** The Principles block of part 2 (design §7.5.1): the source, a line per applicable principle with the checker's judgment, the ones that did not apply, and the flags. */
function principleBlock(r: NecessityRecord): string[] {
  const rec = r.principles;
  if (rec === undefined) return [];
  const at = rec.ref ?? rec.commit.slice(0, 12);
  if (rec.file === "absent") return [`Principles: no principles file at ${at}:${rec.path}.`, ...(rec.changedByPullRequest ? [`This pull request changes ${rec.path}; it was judged by the version at ${at}.`] : [])];
  const n = r.final.necessity!;
  const checks = new Map((r.final.check.principles ?? []).map((c) => [c.id, c]));
  const applicable = rec.principles.filter((p) => p.applicable);
  const judged = (id: string): string => {
    const c = checks.get(id);
    return c === undefined ? "checker: no judgment" : `checker: ${c.verdict}${c.note !== "" ? ` (${oneLine(c.note)})` : ""}`;
  };
  return [
    `Principles: \`${rec.path}\` at \`${rec.commit.slice(0, 12)}\`${rec.ref !== undefined ? ` (${rec.ref})` : ""}.`,
    ...n.principles.map((p) => `- ${p.id} — ${p.verdict} — ${oneLine(p.explanation)} — ${p.citations.length > 0 ? p.citations.map(cite).join(", ") : "no citations"}; ${judged(p.id)}`),
    ...(applicable.length === 0 ? ["No principle applies to this change."] : []),
    ...(rec.principles.some((p) => !p.applicable) ? [`Principles that did not apply: ${rec.principles.filter((p) => !p.applicable).map((p) => p.id).join(", ")}.`] : []),
    ...(rec.notes.length > 0 ? [`Notes on the principles file: ${rec.notes.join("; ")}.`] : []),
    ...(rec.changedByPullRequest ? [`This pull request changes ${rec.path}; it was judged by the version at ${at}.`] : []),
  ];
}

/** The findings N1 gave (design §5.6.2) with the checker's judgment of each, and the maintainer's decision when one was asked. */
function findingBlock(r: NecessityRecord): string[] {
  const n = r.final.necessity!;
  const given = n.findings ?? [];
  if (given.length === 0) return [];
  const judged = new Map((r.final.check.findings ?? []).map((c) => [c.kind, c] as const));
  const v = r.decision.validity;
  return [
    "Findings (the maintainer decides whether the pull request is valid when the checker supports one, or, with no answer checker, when the finding is cited):",
    ...given.map((f) => {
      const c = judged.get(f.kind);
      return `- ${findingText(f)} Checker: ${c === undefined ? (r.final.check.verdict === "unchecked" ? UNCHECKED_FINDING : "not judged") : `${c.verdict}${c.note !== "" ? `: ${oneLine(c.note)}` : ""}`}.`;
    }),
    ...(v !== undefined ? [`The maintainer's decision (pr-validity, by ${v.operator}): **${v.verdict}**. ${oneLine(v.reason)}`] : []),
  ];
}

/** The Necessity part of `review.md` (design §7.5): N1 first, before the report, with its three parts and their evidence. */
export function renderNecessity(r: NecessityRecord): string {
  const a = r.final;
  const n = a.necessity!;
  const conclusion = effectiveConclusion(a);
  const check = a.check.verdict === "unchecked" ? "not checked (no answer checker ran)" : a.check.verdict === "downgraded" ? `downgraded to needs author${a.check.note !== "" ? ` (${oneLine(a.check.note)})` : ""}` : `${a.check.verdict}${a.check.note !== "" ? `: ${oneLine(a.check.note)}` : ""}`;
  const lines = [
    "# Necessity",
    `**${NECESSITY_ID} — Is this change necessary?** Conclusion: **${conclusion}**. ${oneLine(n.rationale)}${brokenNote(a) !== "" ? ` ${brokenNote(a)}` : ""}`,
    `Checker: ${check}.${conclusion !== n.conclusion ? ` The answerer concluded ${n.conclusion}; ${a.check.verdict === "downgraded" ? "its evidence did not hold after one correction" : a.check.verdict === "unchecked" ? "no checker ran, so an unnecessary conclusion or a broken principle is not relied on as confirmed" : "the checker supports a broken design principle"}, so the conclusion is ${conclusion}.` : ""} ${r.decision.action === "skip" ? skippedNote(r.decision) : `All questions follow: ${r.decision.reason}.`}`,
    "",
    "## 1. Is the problem real on the base?",
    `Claimed: ${oneLine(n.problem.claim)}`,
    ...n.problem.quotes.flatMap((q) => statedLine(q) ?? []).filter((l, k, all) => all.indexOf(l) === k),
    `Can the claimed failure happen on the base: **${n.problem.canHappen}**. ${oneLine(n.problem.explanation)}`,
    ...n.problem.trace.map((s, k) => `${k + 1}. ${oneLine(s.step)} — ${cite(s)}`),
    `Reproduction: ${oneLine(n.reproduction)}`,
    "",
    "## 2. Does the fix fit the system's design?",
    `Effect: **${n.design.effect}**. ${oneLine(n.design.explanation)}`,
    ...n.design.statements.map((s) => `- Design statement: ${cite(s)}`),
    ...n.design.changed.map((s) => `- Changed lines: ${cite(s)}`),
    ...principleBlock(r),
    ...findingBlock(r),
    `Searched: ${n.design.searches.map((s) => searchLine(withMeasure(s, a.searches), 80)).join("; ")}.`,
    "",
    "## 3. Is there a simpler or existing way?",
    `${n.alternatives.exists ? "Yes" : "None found"}. ${oneLine(n.alternatives.explanation)}`,
    ...n.alternatives.citations.map((s) => `- ${cite(s)}`),
    ...(n.searches.length > 0 ? [`Other searches: ${n.searches.map((s) => searchLine(withMeasure(s, a.searches), 80)).join("; ")}.`] : []),
    ...(a.check.searches.length > 0 ? [`The checker's own searches: ${a.check.searches.map((s) => searchLine(s, 60)).join("; ")}.`] : []),
    ...(a.notes.length > 0 ? [`Note: ${a.notes.join("; ")}.`] : []),
    ...(a.history.length > 1 ? [`Statements before the ${a.check.verdict === "downgraded" ? "downgrade" : "correction"}: ${a.history.map((h, k) => `${k === 0 ? "first" : "corrected"}: "${oneLine(h.answer)}"`).join("; ")}.`] : []),
    ...(r.carried !== undefined ? [`Carried from ${r.carried.head.slice(0, 7)}: nothing this answer cites changed since, so N1 was not asked again (design §9.3).`] : []),
    ...(r.decision.action === "ask-all" && r.decision.override === true ? ["Override: the operator asked for every question, so none was skipped."] : []),
    "",
  ];
  return lines.join("\n");
}

/** The label of an open item in the briefing: what its posted comment says it is (`ROUND1_LABEL`). */
export const itemLabel = (x: Pick<Round1Issue, "kinds">): string => x.kinds.map((k) => ROUND1_LABEL[k]).join("; ");

/**
 * What the briefing of `review.md` says of the Q&A (design §5.5): the verdict (N1's conclusion, the principles it touched
 * with their verdicts, how many open items round 1 has for the author) and those open items (the questions not among them
 * are a count, their text is in the appendix). The open items are the gate's own (`openItems`, the function the Round 1 stage
 * records `round1.json` with), computed from the `qa.json` and `necessity.json` this stage writes, so the briefing, the
 * gate and the posted review always name the same items.
 */
export function briefingQa(i: QaInput): { verdict: string; open: string } {
  const conclusion = i.necessity !== undefined ? effectiveConclusion(i.necessity.final) : undefined;
  const principles = i.necessity?.final.necessity?.principles ?? [];
  const items = openItems({ qa: qaJson(i), necessity: i.necessity !== undefined ? necessityJson(i.necessity) : undefined, files: i.files, github: { owner: i.pr.owner, repo: i.pr.repo, head: i.pr.head, base: i.base } }) ?? [];
  const byId = new Map(i.questions.map((q) => [q.id, q] as const));
  const answers = new Map(i.answers.map((a) => [a.question, a] as const));
  const inItems = new Set(items.flatMap(itemIds));
  const bug = i.questions.find((q) => q.type === BUG_TYPE);
  const dec = i.questions.find((q) => q.type === DECISION_TYPE);
  const bugOutcome = answers.get(bug?.id ?? "")?.finding?.outcome;
  const decOutcome = answers.get(dec?.id ?? "")?.finding?.outcome;
  const gap = i.questions.find((q) => q.type === TEST_GAP_TYPE);
  const gapOutcome = answers.get(gap?.id ?? "")?.finding?.outcome;
  const design = i.questions.find((q) => q.type === DESIGN_TYPE);
  const designOutcome = answers.get(design?.id ?? "")?.finding?.outcome;
  const verdict = [
    ...(i.kind !== undefined ? [`- Kind of change: ${i.kind.kind === "fix" ? "bug fix" : i.kind.kind === "feature" ? "new feature" : "feature or fix (the labels do not say; both question sets were asked)"}`] : []),
    `- Is it needed: ${conclusion ?? "pending"}${i.necessity !== undefined ? ` — ${shortOf({ ...i.necessity.final, answer: i.necessity.final.necessity?.rationale ?? i.necessity.final.answer })}` : ""}`,
    ...(bug !== undefined ? [`- Is the bug real: ${bugOutcome === "fails-on-base" ? "reproduced (a test fails on the base)" : bugOutcome === "passes-on-base" ? "not reproduced (the test passes on the base)" : bugOutcome === "not-run" ? "not run (see the appendix for why)" : "pending"}`] : []),
    ...(dec !== undefined ? [`- Design decision or compromise: ${decOutcome === "design-decision" ? "yes, a design decision" : decOutcome === "compromise" ? "yes, a compromise" : decOutcome === "not-a-decision" ? "no" : "unclear"}`] : []),
    ...(gap !== undefined ? [`- Why the existing tests missed the bug: ${gapOutcome === "gap-closed" ? "the test this pull request adds closes the gap" : gapOutcome === "symptom-only" ? "the test this pull request adds only asserts the symptom" : gapOutcome === "not-closed" ? "no existing test covers it and the pull request adds none" : "unclear"}`] : []),
    ...(design !== undefined ? [`- Matches its design: ${designOutcome === "matches" ? "yes" : designOutcome === "deviates" ? "no (see the open items)" : designOutcome === "design-not-found" ? "the linked design was not found" : "unclear"}`] : []),
    `- Principles touched: ${i.necessity === undefined ? "pending" : principles.length === 0 ? "none" : principles.map((p) => `${p.id} ${p.verdict}`).join("; ")}`,
    `- ${OPEN_ITEMS_LABEL}: ${items.length}`,
    "",
  ].join("\n");
  const titles = new Map((i.view.changes ?? []).map((c) => [c.id, c.title ?? ""] as const));
  const line = (x: Round1Issue): string => {
    const q = byId.get(x.id);
    const a = x.id === NECESSITY_ID ? i.necessity?.final : answers.get(x.id);
    const said = a === undefined ? "" : shortOf(x.id === NECESSITY_ID ? { ...a, answer: a.necessity?.rationale ?? a.answer } : a);
    return `- **${x.id} [${q?.type ?? "necessity"}] ${itemLabel(x)}${x.id === NECESSITY_ID ? `: ${conclusion ?? "needs author"}` : ""}**${(x.covers ?? []).length > 0 ? ` (also ${x.covers!.join(", ")})` : ""} ${pageQuestion(q ?? { type: "necessity" }, titles.get(q?.item ?? ""))}${said !== "" ? ` ${said}` : ""}`;
  };
  const rest = i.questions.filter((q) => !inItems.has(q.id)).length;
  const open = [
    ...(items.length === 0 ? [NO_OPEN_ITEMS] : items.map(line)),
    `${rest} other question${rest === 1 ? "" : "s"} answered — see the appendix.`,
    "",
  ].join("\n");
  return { verdict, open };
}
