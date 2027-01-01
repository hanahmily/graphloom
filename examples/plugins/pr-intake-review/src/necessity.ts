// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The necessity question N1 (design §7.5). It is the first question of every
 * run, asked before every other: did the pull request fix a real thing? Its
 * answer has three parts, each with evidence: the problem it claims is real on
 * the base (a trace through the base code), the change fits the system's design
 * (a cited design statement and the changed lines), and no simpler or existing
 * way does it. It concludes (`necessary`, `questionable`, `unnecessary` or
 * `needs author`) in one line, which is the one answer allowed to conclude.
 * The checker verifies every cited statement, trace step and the conclusion,
 * and an `unnecessary` conclusion that the checker supports ends the questions.
 * When the profile names a design principles file, part 2 also gives one verdict per applicable
 * principle, and a break the checker supports makes `necessary` `questionable` (design §7.5.1).
 *
 * Two findings the answerer may add (design §5.6.2), each with its own citations and each judged by the checker on its own:
 * `rare-edge-case` (the failure the change fixes never or rarely happens on the base) and `over-strict-scope` (the change
 * tightens the scope or permissions the design chose). A finding the checker supports stops the run for the maintainer's
 * `pr-validity` decision before anything is asked or posted; the decision is recorded in `decision.validity`.
 *
 * The result contract is its own (`necessity-v1`); plugin code turns it into
 * an ordinary `Answer` so the citations are verified, the checker judges it and
 * the Q&A holds it like every other answer.
 */
import type { Answer, Citation, FinalAnswer, Search } from "./answers.js";
import type { PinnedText, Question } from "./questions.js";
import { quoteInPinned } from "./questions.js";
import { QUOTE_SOURCES } from "./kit/pinned.js";
import type { PrinciplesRecord } from "./kit/principles.js";
import { SEARCH_SCHEMA } from "./kit/searches.js";

export const NECESSITY_SCHEMA_NAME = "necessity-v1";
/** The same shape, asked again after the answer check found part of it unsupported. */
export const NECESSITY_REVISION_SCHEMA_NAME = "necessity-revision-v1";
export const NECESSITY_ID = "N1";
export const NECESSITY_KEY = "necessity";
export const NECESSITY_TEXT =
  "Is this change necessary? Does the problem it claims to fix exist on the base, does the fix fit the system's design, and is there a simpler or existing way?";
/** What review.md says in place of the questions a confirmed `unnecessary` conclusion skipped. */
export const SKIPPED_NOTE = "Remaining questions skipped: the change was judged unnecessary (see N1).";
export const NECESSITY_JSON_SCHEMA = "pr-necessity-v1";
/** Why Questions, Answers and Round 1 passed on a skip when the profile says `rounds: review-only` (design §3.2, version 0.23). */
export const ROUNDS_SKIP_REASON = "rounds: review-only";
/** What qa.json, review.md and review.html say in place of the Q&A when the operator chose `review-only`. */
export const ROUNDS_SKIP_NOTE = `Questions and Answers (N1 included) and round 1 were skipped by the operator's choice (${ROUNDS_SKIP_REASON}): none was asked or answered, and the review is round 2 only.`;

/** What review.md says in place of the questions a skip left unasked: the rule's note, or the maintainer's judgment that the pull request is invalid. */
export const skippedNote = (d: Pick<NecessityDecision, "validity">): string => (d.validity?.verdict === "invalid" ? "Remaining questions skipped: the maintainer judged the pull request invalid (see N1)." : SKIPPED_NOTE);

/** `necessity.json` of a `review-only` run: N1 was not asked, and the decision records the operator's skip. It holds no answer. */
export const roundsSkipJson = (): string =>
  JSON.stringify({ schema: NECESSITY_JSON_SCHEMA, question: { id: "N1", text: NECESSITY_TEXT }, conclusion: "not asked", decision: { action: "skip", reason: ROUNDS_SKIP_REASON, by: "operator" }, note: ROUNDS_SKIP_NOTE });
/** The contract's reference path of the principle ids. */
export const NECESSITY_REFERENCES = ["principles[].id"];

export const CONCLUSIONS = ["necessary", "questionable", "unnecessary", "needs author"] as const;
export type Conclusion = (typeof CONCLUSIONS)[number];
export const CAN_HAPPEN = ["yes", "no", "unclear"] as const;
export const DESIGN_EFFECTS = ["preserves", "breaks", "unrelated", "not stated"] as const;
/** The two findings that ask the maintainer whether the pull request is valid (design §5.6.2). */
export const FINDING_KINDS = ["rare-edge-case", "over-strict-scope"] as const;
export type FindingKind = (typeof FINDING_KINDS)[number];
/** The verdicts of the `pr-validity` approval's `verdict` input. */
export const VALIDITY_VERDICTS = ["valid", "invalid"] as const;
/** The verdict on one of the project's design principles (design §7.5.1). */
export const PRINCIPLE_VERDICTS = ["preserves", "breaks", "not-applicable"] as const;

const MAX_RATIONALE = 300;
const MAX_TEXT = 800;
const MAX_STEPS = 8;
const MAX_CITES = 6;
export const MAX_SEARCHES = 12;
const MAX_PATH_CHARS = 500;

const CITATION = {
  type: "object",
  additionalProperties: false,
  required: ["path", "tree", "start", "end", "quote"],
  properties: { path: { type: "string" }, tree: { type: "string", enum: ["base", "head"] }, start: { type: "integer" }, end: { type: "integer" }, quote: { type: "string" } },
} as const;

export const NECESSITY_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["conclusion", "rationale", "short", "problem", "reproduction", "design", "principles", "findings", "alternatives", "searches"],
  properties: {
    conclusion: { type: "string", enum: CONCLUSIONS },
    rationale: { type: "string" },
    // The conclusion and why, in one or two sentences of everyday words, for the report's first page.
    short: { type: "string" },
    problem: {
      type: "object",
      additionalProperties: false,
      required: ["claim", "quotes", "trace", "canHappen", "explanation"],
      properties: {
        claim: { type: "string" },
        quotes: { type: "array", items: { type: "object", additionalProperties: false, required: ["source", "quote"], properties: { source: { type: "string", enum: QUOTE_SOURCES }, quote: { type: "string" } } } },
        trace: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["step", "path", "tree", "start", "end", "quote"],
            properties: { step: { type: "string" }, path: { type: "string" }, tree: { type: "string", enum: ["base", "head"] }, start: { type: "integer" }, end: { type: "integer" }, quote: { type: "string" } },
          },
        },
        canHappen: { type: "string", enum: CAN_HAPPEN },
        explanation: { type: "string" },
      },
    },
    reproduction: { type: "string" },
    design: {
      type: "object",
      additionalProperties: false,
      required: ["statements", "changed", "effect", "explanation", "searches"],
      properties: {
        statements: { type: "array", items: CITATION },
        changed: { type: "array", items: CITATION },
        effect: { type: "string", enum: DESIGN_EFFECTS },
        explanation: { type: "string" },
        searches: { type: "array", items: SEARCH_SCHEMA },
      },
    },
    // One entry per principle that applies to the change; the job constrains `id` to those ids (references "principles[].id").
    principles: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "verdict", "explanation", "citations"],
        properties: { id: { type: "string" }, verdict: { type: "string", enum: PRINCIPLE_VERDICTS }, explanation: { type: "string" }, citations: { type: "array", items: CITATION } },
      },
    },
    // Zero, one or two entries, each kind at most once (design §5.6.2); empty unless the evidence is in the citations.
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["kind", "claim", "explanation", "evidence", "changed", "principle"],
        properties: { kind: { type: "string", enum: FINDING_KINDS }, claim: { type: "string" }, explanation: { type: "string" }, evidence: { type: "array", items: CITATION }, changed: { type: "array", items: CITATION }, principle: { type: "string" } },
      },
    },
    alternatives: {
      type: "object",
      additionalProperties: false,
      required: ["exists", "explanation", "citations"],
      properties: { exists: { type: "boolean" }, explanation: { type: "string" }, citations: { type: "array", items: CITATION } },
    },
    searches: { type: "array", items: SEARCH_SCHEMA },
  },
} as const;

type Cite = { path: string; tree: "base" | "head"; start: number; end: number; quote: string };

export interface PrincipleVerdict {
  id: string;
  verdict: (typeof PRINCIPLE_VERDICTS)[number];
  explanation: string;
  citations: Cite[];
}

/**
 * One finding of N1 (design §5.6.2). `rare-edge-case`: `claim` is the exact trigger condition of the failure the change fixes,
 * `explanation` why it is unreachable through the base's callers and validated inputs or reachable only outside a documented or
 * configured envelope, `evidence` the base code that shows it. `over-strict-scope`: `claim` is what the design intended,
 * `explanation` how the change departs from it, `evidence` the design statement or code comment (a `breaks` verdict on the
 * principle named in `principle` counts as one) and `changed` the lines that make it stricter.
 */
export interface NecessityFinding {
  kind: FindingKind;
  claim: string;
  explanation: string;
  evidence: Cite[];
  changed: Cite[];
  /** The id of a principle this answer judges `breaks`, whose citations stand as the design evidence; empty for none. */
  principle: string;
}

/** The checker's judgment of one finding, by its kind. */
export interface FindingCheck {
  kind: FindingKind;
  verdict: "supported" | "partial" | "unsupported";
  note: string;
}

/** The checker's judgment of one principle verdict: `supported` holds it, anything else does not. */
export interface PrincipleCheck {
  id: string;
  verdict: "supported" | "partial" | "unsupported";
  note: string;
}

/** The answerer's necessity result (`necessity-v1`). */
export interface Necessity {
  conclusion: Conclusion;
  rationale: string;
  /** The conclusion in everyday words; absent or empty in a result recorded before 0.20.0. */
  short?: string;
  problem: {
    claim: string;
    /** Where the problem is stated. A quote of the description is checked and then not kept: it leaves the digest of the text it was in (answerwords.ts). */
    quotes: Array<{ source: PinnedText["source"]; quote: string; digest?: string }>;
    trace: Array<Cite & { step: string }>;
    canHappen: (typeof CAN_HAPPEN)[number];
    explanation: string;
  };
  /** What was run to reproduce the claim on the base, or why nothing was. */
  reproduction: string;
  design: { statements: Cite[]; changed: Cite[]; effect: (typeof DESIGN_EFFECTS)[number]; explanation: string; searches: Search[] };
  /** One verdict per design principle that applies to the change (empty when the project names none, or none applies). */
  principles: PrincipleVerdict[];
  /** The findings that ask whether the pull request is valid (design §5.6.2); absent in a result recorded before 0.19.0. */
  findings?: NecessityFinding[];
  alternatives: { exists: boolean; explanation: string; citations: Cite[] };
  searches: Search[];
}

const isRelative = (p: string): boolean => p !== "" && !p.startsWith("/") && !p.split("/").some((s) => s === ".." || s === "") && !/[\n\u0000|]/.test(p);

/** The status the necessity answer carries in the Q&A: the conclusion settles, doubts it, or asks the author. */
export function statusOf(conclusion: Conclusion): Answer["status"] {
  return conclusion === "needs author" ? "needs author" : conclusion === "questionable" ? "partially answered" : "answered";
}

/** Every citation of the necessity answer, in the order the Q&A shows them: the trace, the design statements, the changed lines, the principles', the findings', the alternatives. */
export function necessityCitations(n: Necessity): Citation[] {
  const cite = (c: Cite): Citation => ({ path: c.path, tree: c.tree, start: c.start, end: c.end, quote: c.quote });
  return [...n.problem.trace.map(cite), ...n.design.statements.map(cite), ...n.design.changed.map(cite), ...n.principles.flatMap((p) => p.citations.map(cite)), ...(n.findings ?? []).flatMap((f) => [...f.evidence.map(cite), ...f.changed.map(cite)]), ...n.alternatives.citations.map(cite)];
}

/** The necessity result as an ordinary answer: the verifier, the checker and the Q&A treat N1 like any other. */
export function necessityAnswer(n: Necessity, question = NECESSITY_ID): Answer {
  return {
    question,
    answer: `${n.conclusion}: ${n.rationale.trim()}`,
    ...((n.short ?? "").trim() !== "" ? { short: n.short!.trim() } : {}),
    status: statusOf(n.conclusion),
    none_found: false,
    citations: necessityCitations(n),
    searches: [...n.design.searches, ...n.searches],
    inventory: [],
    metrics: [],
    proposal: { kind: "none", splits: [], testFile: "", testName: "", cases: [], assertion: "" },
    necessity: n,
  };
}

/** Why an `unnecessary` conclusion stands: the grounds the answer cites. Empty when it has none. */
export function unnecessaryGrounds(n: Necessity): string[] {
  const grounds: string[] = [];
  if (n.problem.canHappen === "no" && n.problem.trace.length > 0) grounds.push("the claimed failure cannot happen on the base (traced)");
  if (n.design.effect === "breaks" && n.design.statements.length > 0 && n.design.changed.length > 0) grounds.push("the change breaks a cited design statement");
  if (n.alternatives.exists && n.alternatives.citations.length > 0) grounds.push("an existing way already does it (cited)");
  return grounds;
}

function citeProblems(list: readonly Cite[], at: string, trees: readonly string[], max: number): string[] {
  const out: string[] = [];
  if (list.length > max) out.push(`${at}: more than ${max} citations (cite the ones that settle it)`);
  list.forEach((c, i) => {
    const where = `${at} ${i + 1} (${c.path})`;
    if (c.start < 1 || c.end < c.start) out.push(`${where}: the lines ${c.start}-${c.end} are not a range`);
    if (!isRelative(c.path)) out.push(`${where}: a repository-relative path`);
    if (c.path.length > MAX_PATH_CHARS) out.push(`${where}: the path is longer than ${MAX_PATH_CHARS} characters`);
    if (!trees.includes(c.tree)) out.push(`${where}: the tree is ${c.tree}; it must be ${trees.join(" or ")}`);
    if (c.quote.trim() === "") out.push(`${where}: no quote`);
    if (c.quote.length > 400) out.push(`${where}: the quote is longer than 400 characters`);
  });
  return out;
}

/** The deterministic rules of the principle verdicts: each applicable id answered exactly once, none other, a citation behind every preserves or breaks. */
function principleProblems(list: readonly PrincipleVerdict[], applicable: readonly { id: string }[]): string[] {
  const out: string[] = [];
  const at = `${NECESSITY_ID} principle`;
  const ids = new Set(applicable.map((p) => p.id));
  const counts = new Map<string, number>();
  for (const p of list) counts.set(p.id, (counts.get(p.id) ?? 0) + 1);
  for (const [id, n] of counts) {
    if (!ids.has(id)) out.push(`${at} ${JSON.stringify(id)}: not a principle that applies to this change${ids.size > 0 ? ` (answer exactly: ${[...ids].join(", ")})` : " (none applies: leave principles empty)"}`);
    else if (n > 1) out.push(`${at} ${id}: answered ${n} times; answer each applicable principle exactly once`);
  }
  for (const id of ids) if (!counts.has(id)) out.push(`${at} ${id}: no verdict; answer each applicable principle (preserves, breaks or not-applicable)`);
  for (const p of list) {
    if (p.explanation.trim() === "") out.push(`${at} ${p.id}: the explanation is empty`);
    if (p.explanation.length > MAX_TEXT) out.push(`${at} ${p.id}: the explanation is ${p.explanation.length} characters, more than ${MAX_TEXT}`);
    out.push(...citeProblems(p.citations, `${at} ${p.id} citation`, ["base", "head"], MAX_CITES));
    if ((p.verdict === "preserves" || p.verdict === "breaks") && p.citations.length === 0) out.push(`${at} ${p.id}: "${p.verdict}" cites the code it is about (path:line with a quote, in the base or the head)`);
  }
  return out;
}

/**
 * What a finding cites, as the rules read it: no citation, no finding. A `rare-edge-case` cites base code (callers, bounds,
 * validation, a documented envelope); an `over-strict-scope` cites the design statement or code comment (or names a principle the
 * answer judges `breaks`, whose citations stand for it) and the changed lines that make the change stricter.
 */
export function findingGaps(f: NecessityFinding, principles: readonly PrincipleVerdict[] = []): string[] {
  const out: string[] = [];
  if (f.kind === "rare-edge-case") {
    if (f.evidence.length === 0) out.push("no base citation (the callers, bounds or validation that keep the trigger from happening, or the documented envelope it lies outside)");
  } else {
    const broken = f.principle !== "" ? principles.find((p) => p.id === f.principle && p.verdict === "breaks" && p.citations.length > 0) : undefined;
    if (f.evidence.length === 0 && broken === undefined) out.push("no citation of the design goal, statement or code comment that states the intended scope or permission (or a principle the answer judges breaks, named in principle)");
    if (f.changed.length === 0) out.push("no citation of the changed lines that make it stricter");
  }
  return out;
}

/** The deterministic rules of the findings: each kind at most once, text bounded, every citation resolvable and none missing. */
function findingProblems(list: readonly NecessityFinding[], principles: readonly PrincipleVerdict[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const f of list) {
    const at = `${NECESSITY_ID} finding ${f.kind}`;
    if (seen.has(f.kind)) out.push(`${at}: given more than once; give each finding at most once`);
    seen.add(f.kind);
    for (const [name, text] of [["claim", f.claim], ["explanation", f.explanation]] as const) {
      if (text.trim() === "") out.push(`${at}: the ${name} is empty`);
      if (text.length > MAX_TEXT) out.push(`${at}: the ${name} is ${text.length} characters, more than ${MAX_TEXT}`);
    }
    out.push(...citeProblems(f.evidence, `${at} evidence`, f.kind === "rare-edge-case" ? ["base"] : ["base", "head"], MAX_CITES));
    out.push(...citeProblems(f.changed, `${at} changed lines`, ["head", "base"], MAX_CITES));
    if (f.kind === "rare-edge-case" && f.principle !== "") out.push(`${at}: principle is for over-strict-scope; leave it empty`);
    if (f.kind === "over-strict-scope" && f.principle !== "" && !principles.some((p) => p.id === f.principle && p.verdict === "breaks")) out.push(`${at}: principle ${JSON.stringify(f.principle)} is not one this answer judges "breaks"`);
    for (const gap of findingGaps(f, principles)) out.push(`${at}: ${gap}; cite it or leave the finding out`);
  }
  return out;
}

/**
 * Drops the findings that lack their citations (no citation, no finding) and the second of a kind given twice, in code: a
 * correction round for a finding the answerer cannot cite would cost the answers stage a second attempt. Returns the repaired
 * result and the notes, or the result as is.
 */
export function dropUncitedFindings<T extends { findings?: NecessityFinding[]; principles: PrincipleVerdict[] }>(n: T): { value: T; notes: string[] } {
  const list = n.findings ?? [];
  const notes: string[] = [];
  const kept: NecessityFinding[] = [];
  for (const f of list) {
    const gaps = findingGaps(f, n.principles);
    if (gaps.length > 0) notes.push(`the plugin dropped the ${f.kind} finding: ${gaps[0]}`);
    else if (kept.some((k) => k.kind === f.kind)) notes.push(`the plugin dropped a second ${f.kind} finding`);
    else kept.push(f);
  }
  return notes.length === 0 ? { value: n, notes } : { value: { ...n, findings: kept }, notes };
}

/** Every deterministic problem with a necessity result (design §7.5); empty when it passes. */
export function necessityProblems(n: Necessity, pinned: readonly PinnedText[], applicable: readonly { id: string }[] = []): string[] {
  const out: string[] = [];
  const at = NECESSITY_ID;
  if (n.rationale.trim() === "" || /\n/.test(n.rationale.trim())) out.push(`${at}: the rationale is one line`);
  if (n.rationale.length > MAX_RATIONALE) out.push(`${at}: the rationale is ${n.rationale.length} characters, more than ${MAX_RATIONALE}`);
  const p = n.problem;
  if (p.claim.trim() === "") out.push(`${at} problem: quote or state the claimed problem`);
  for (const [i, q] of p.quotes.entries()) {
    if (!quoteInPinned(q.quote, q.source, pinned)) out.push(`${at} problem quote ${i + 1}: the quote is not in the ${q.source === "issue" ? "linked issue" : `pull request's ${q.source}`} (copy it exactly; at least 12 characters)`);
  }
  if (p.quotes.length > MAX_CITES) out.push(`${at} problem: more than ${MAX_CITES} quotes`);
  out.push(...citeProblems(p.trace, `${at} trace step`, ["base"], MAX_STEPS));
  for (const [i, s] of p.trace.entries()) if (s.step.trim() === "") out.push(`${at} trace step ${i + 1}: say what the step shows`);
  if (p.canHappen !== "unclear" && p.trace.length === 0) out.push(`${at} problem: ${p.canHappen === "yes" ? "that the failure can happen" : "that it cannot"} needs a trace through the base code (steps with path:line citations in the base tree)`);
  for (const [name, text] of [["problem explanation", p.explanation], ["reproduction", n.reproduction], ["design explanation", n.design.explanation], ["alternatives explanation", n.alternatives.explanation]] as const) {
    if (text.trim() === "") out.push(`${at}: the ${name} is empty`);
    if (text.length > MAX_TEXT) out.push(`${at}: the ${name} is ${text.length} characters, more than ${MAX_TEXT}`);
  }
  const d = n.design;
  out.push(...citeProblems(d.statements, `${at} design statement`, ["base", "head"], MAX_CITES));
  out.push(...citeProblems(d.changed, `${at} changed lines`, ["head", "base"], MAX_CITES));
  if (d.searches.length === 0) out.push(`${at} design: list the searches of the design and architecture documents (and code comments) you ran, with their hit counts`);
  if (d.searches.length + n.searches.length > MAX_SEARCHES) out.push(`${at}: more than ${MAX_SEARCHES} searches`);
  if ((d.effect === "preserves" || d.effect === "breaks") && (d.statements.length === 0 || d.changed.length === 0)) out.push(`${at} design: "${d.effect}" cites the design statement and the changed lines it is about`);
  if (d.effect === "not stated" && d.statements.length > 0) out.push(`${at} design: the effect is "not stated" but design statements are cited`);
  out.push(...principleProblems(n.principles, applicable));
  out.push(...findingProblems(n.findings ?? [], n.principles));
  out.push(...citeProblems(n.alternatives.citations, `${at} alternative`, ["base", "head"], MAX_CITES));
  if (n.alternatives.exists && n.alternatives.citations.length === 0) out.push(`${at}: an existing or simpler way is cited (path:line in the base)`);
  if (p.quotes.length === 0 && (n.conclusion === "necessary" || n.conclusion === "unnecessary")) {
    out.push(`${at}: neither the pull request's text nor its linked issue states a problem to judge, so the conclusion is "questionable" or "needs author", not "${n.conclusion}"`);
  }
  if (n.conclusion === "unnecessary" && unnecessaryGrounds(n).length === 0) {
    out.push(`${at}: "unnecessary" rests on a ground with evidence: the claimed failure cannot happen (canHappen "no", traced), the change breaks a cited design statement (effect "breaks", with the statement and the changed lines), or an existing way is cited`);
  }
  if (n.conclusion === "necessary" && (p.canHappen !== "yes" || d.effect === "breaks" || n.alternatives.exists)) {
    out.push(`${at}: "necessary" needs the failure shown possible (canHappen "yes", traced), no design statement broken and no existing way`);
  }
  return out;
}

type Judged = { necessity?: Pick<Necessity, "conclusion"> & { principles?: readonly PrincipleVerdict[]; findings?: readonly NecessityFinding[] }; check: { verdict: string; principles?: readonly PrincipleCheck[]; findings?: readonly FindingCheck[] } };

/**
 * The findings the answerer gives and the checker supports (its judgment of that finding is `supported`): the ones that stop the
 * run for the maintainer. An unchecked or downgraded answer, and a `partial` or `unsupported` finding, stop nothing: they are
 * recorded in the report and change nothing (design §5.6.2).
 */
export function supportedFindings(a: Judged): FindingKind[] {
  const given = a.necessity?.findings ?? [];
  // No answer checker ran: the finding stands on the deterministic checks alone (cited, quotes located, citations resolved, searches re-run:
  // the answer reached here only after them), and the stop is only a question for the maintainer, whose answer is the independent check.
  // An uncited finding never stops (design §5.6.2).
  if (a.check.verdict === "unchecked") return FINDING_KINDS.filter((k) => given.some((f) => f.kind === k && findingGaps(f, a.necessity?.principles ?? []).length === 0));
  if (given.length === 0 || a.check.verdict === "downgraded" || a.check.verdict === "unsupported") return [];
  const ok = new Set((a.check.findings ?? []).filter((c) => c.verdict === "supported").map((c) => c.kind));
  return FINDING_KINDS.filter((k) => ok.has(k) && given.some((f) => f.kind === k));
}

/** The principles the answerer says the change breaks and the checker supports (its verdict on that principle is `supported`). */
export function supportedBreaks(a: Judged): string[] {
  // Unchecked, the answerer's own claim of a broken principle stands as the safe reading (more for the maintainer to see), and is said to be unchecked.
  if (a.check.verdict === "unchecked") return (a.necessity?.principles ?? []).filter((p) => p.verdict === "breaks").map((p) => p.id);
  const checked = new Set((a.check.principles ?? []).filter((c) => c.verdict === "supported").map((c) => c.id));
  return (a.necessity?.principles ?? []).filter((p) => p.verdict === "breaks" && checked.has(p.id)).map((p) => p.id);
}

/**
 * The conclusion as the Q&A shows it: the answerer's, unless its answer stayed unsupported after the correction, which makes
 * it `questionable`; and a design principle the checker supports as broken makes `necessary` `questionable` (design §7.5.1).
 * `questionable`, `unnecessary` and `needs author` stay as they are.
 */
export function effectiveConclusion(a: Judged): Conclusion {
  const stated = a.necessity?.conclusion ?? "needs author";
  // An unchecked `unnecessary` is only the answerer's word: it stays questionable, so every question is asked and the maintainer decides.
  const settled = (a.check.verdict === "downgraded" && stated !== "needs author") || (a.check.verdict === "unchecked" && stated === "unnecessary") ? "questionable" : stated;
  return settled === "necessary" && supportedBreaks(a).length > 0 ? "questionable" : settled;
}

const findingLabel: Record<FindingKind, { claim: string; explanation: string }> = {
  "rare-edge-case": { claim: "The condition that triggers the failure the change fixes", explanation: "Why it never or rarely happens" },
  "over-strict-scope": { claim: "What the design intended", explanation: "How the change departs from it" },
};
const spot = (c: Cite): string => `\`${c.path}:${c.start === c.end ? c.start : `${c.start}-${c.end}`}\` (${c.tree})`;
const oneLineText = (t: string): string => t.replace(/\s+/g, " ").trim();

/**
 * One finding as the maintainer and the author read it: what it claims, why, and the code it cites. Used by the stop's question,
 * the report, the round-1 item and the posted review, so they all say the same thing.
 */
export function findingText(f: NecessityFinding): string {
  const l = findingLabel[f.kind];
  const evidence = f.evidence.length > 0 ? ` Evidence: ${f.evidence.map(spot).join(", ")}.` : "";
  const changed = f.changed.length > 0 ? ` Changed lines: ${f.changed.map(spot).join(", ")}.` : "";
  return `${f.kind}. ${l.claim}: ${oneLineText(f.claim)} ${l.explanation}: ${oneLineText(f.explanation)}${evidence}${changed}`;
}

/** What a finding says of its checking when no answer checker ran. */
export const UNCHECKED_FINDING = "unchecked (no answer checker ran)";

const quoted = (c: Cite): string => `${spot(c)}: "${oneLineText(c.quote).slice(0, 160)}"`;
const MAX_QUOTED = 3;

/**
 * One finding with its citations' quotes inline, bounded, for the stop's question: the trigger condition and its cited quotes, or
 * the design statement (or the broken principle's citations) and the changed lines, so the maintainer can judge from the inbox
 * without opening a file. Every text is whole (the contract bounds each); a list holds at most three quotes and counts the rest.
 */
export function findingDetail(f: NecessityFinding, principles: readonly PrincipleVerdict[] = []): string {
  const l = findingLabel[f.kind];
  const lines = (title: string, cites: readonly Cite[]): string[] => (cites.length === 0 ? [] : [`  ${title}:`, ...cites.slice(0, MAX_QUOTED).map((c) => `    ${quoted(c)}`), ...(cites.length > MAX_QUOTED ? [`    (and ${cites.length - MAX_QUOTED} more in the report)`] : [])]);
  const principle = f.evidence.length === 0 && f.principle !== "" ? principles.find((p) => p.id === f.principle && p.verdict === "breaks") : undefined;
  const design = principle !== undefined ? lines(`Design principle ${principle.id} (broken)`, principle.citations as unknown as Cite[]) : lines(f.kind === "rare-edge-case" ? "Evidence in the base" : "Design statement", f.evidence);
  return [`${f.kind}. ${l.claim}: ${oneLineText(f.claim)}`, `  ${l.explanation}: ${oneLineText(f.explanation)}`, ...design, ...lines("Changed lines", f.changed)].join("\n");
}

/**
 * The findings that stop the run, in text (see `findingText`), each marked unchecked when no answer checker ran; empty when none stops.
 * `detail` gives the quotes inline (`findingDetail`).
 */
export function supportedFindingTexts(a: Judged, detail = false): string[] {
  const kinds = new Set<string>(supportedFindings(a));
  const note = a.check.verdict === "unchecked" ? ` [${UNCHECKED_FINDING}]` : "";
  return (a.necessity?.findings ?? []).filter((f) => kinds.has(f.kind)).map((f) => `${detail ? findingDetail(f, a.necessity?.principles ?? []) : findingText(f)}${note}`);
}

/** The sentence that names the principles a supported break rests on, or empty. */
export function brokenNote(a: Judged): string {
  const ids = supportedBreaks(a);
  return ids.length === 0 ? "" : `Design principle${ids.length > 1 ? "s" : ""} broken (${a.check.verdict === "unchecked" ? "as the answerer says; unchecked" : "the checker supports it"}): ${ids.join(", ")}.`;
}

/**
 * The maintainer's answer to the `pr-validity` approval (design §5.6.2), recorded in the decision once N1 has a supported finding:
 * `invalid` skips the other questions and ends the run in the closing of the pull request, `valid` goes on as the rule would.
 */
export interface ValidityDecision {
  verdict: (typeof VALIDITY_VERDICTS)[number];
  reason: string;
  operator: string;
  /** The supported findings the decision answers. */
  findings: FindingKind[];
}

export type NecessityDecision =
  | { action: "skip"; reason: string; validity?: ValidityDecision }
  | { action: "ask-all"; reason: string; override?: true; validity?: ValidityDecision };

/**
 * What N1's checked answer decides: a confirmed `unnecessary` skips the other questions, unless the operator asked for every
 * question (`askAll`) or the review only looks at a commit's open questions again (`"recheck"`, §7.2), whose other answers stand; a pull request the maintainer judged invalid (`validity`) skips them too; a principle break never skips.
 */
export function necessityDecision(a: Judged, askAll: boolean | "recheck", validity?: ValidityDecision): NecessityDecision {
  if (validity?.verdict === "invalid") return { action: "skip", reason: `the maintainer judged the pull request invalid (pr-validity): ${validity.reason}`, validity };
  const base = ruleDecision(a, askAll);
  return validity !== undefined ? { ...base, reason: `${base.reason}; the maintainer judged the pull request valid (pr-validity)`, validity } : base;
}

function ruleDecision(a: Judged, askAll: boolean | "recheck"): NecessityDecision {
  const conclusion = effectiveConclusion(a);
  if (conclusion === "unnecessary" && a.check.verdict === "supported") {
    if (askAll === "recheck") return { action: "ask-all", reason: "N1 concluded unnecessary and the answer checker supports it; the other answers are this commit's earlier review's, and they stand" };
    if (askAll) return { action: "ask-all", reason: "N1 concluded unnecessary and the checker supports it; the operator asked for every question anyway", override: true };
    return { action: "skip", reason: "N1 concluded unnecessary and the answer checker supports it" };
  }
  const broken = supportedBreaks(a);
  const why = a.check.verdict === "unchecked" ? "no answer checker ran, so N1's conclusion is the answerer's word and is not relied on to skip the other questions" : a.check.verdict === "downgraded" ? "the evidence for N1 stayed unsupported after one correction, so its conclusion is questionable" : conclusion === "unnecessary" ? `the checker's verdict on N1 is ${a.check.verdict}, not supported` : `N1 concluded ${conclusion}${broken.length > 0 ? ` (design principle${broken.length > 1 ? "s" : ""} broken: ${broken.join(", ")})` : ""}`;
  return { action: "ask-all", reason: `${why}; every question is asked` };
}

/** N1 as a question: first of every run, the plugin's own wording, never the questioner's. */
export const necessityQuestion = (): Question => ({ id: NECESSITY_ID, type: "necessity", item: "", text: NECESSITY_TEXT, origin: "required", key: NECESSITY_KEY });

/** N1's checked answer and the decision it led to: what `necessity.json` records. */
export interface NecessityRecord {
  final: FinalAnswer;
  decision: NecessityDecision;
  /** The design principles file read for this run (design §7.5.1), when the profile names one. */
  principles?: PrinciplesRecord;
  /** Set when a later head carried this record from the head it was answered on instead of asking N1 again (design §9.3). */
  carried?: { head: string };
}

/** `necessity.json` (`pr-necessity-v1`). */
export function necessityJson(r: NecessityRecord): string {
  return JSON.stringify({ schema: NECESSITY_JSON_SCHEMA, question: { id: NECESSITY_ID, text: NECESSITY_TEXT }, conclusion: effectiveConclusion(r.final), ...(r.carried !== undefined ? { carried: r.carried } : {}), ...(brokenNote(r.final) !== "" ? { conclusionNote: brokenNote(r.final) } : {}), ...(supportedFindings(r.final).length > 0 ? { supportedFindings: supportedFindings(r.final) } : {}), decision: r.decision, ...(r.principles !== undefined ? { principles: { ...r.principles, verdicts: r.final.necessity?.principles ?? [], checks: r.final.check.principles ?? [], broken: supportedBreaks(r.final) } } : {}), answer: r.final });
}

/** The record a `necessity.json` text holds, or undefined when it is not one. */
export function parseNecessityRecord(json: string): NecessityRecord | undefined {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return undefined;
  }
  const o = value as { schema?: unknown; carried?: { head?: unknown }; decision?: { action?: unknown; reason?: unknown; override?: unknown }; principles?: Record<string, unknown>; answer?: Partial<FinalAnswer> } | null;
  if (o === null || typeof o !== "object" || o.schema !== NECESSITY_JSON_SCHEMA) return undefined;
  const a = o.answer;
  if (a === undefined || a === null || typeof a !== "object" || a.question !== NECESSITY_ID || typeof a.necessity !== "object" || a.necessity === null || typeof a.check !== "object" || a.check === null) return undefined;
  const d = o.decision;
  if (d === undefined || d === null || (d.action !== "skip" && d.action !== "ask-all") || typeof d.reason !== "string") return undefined;
  const { verdicts: _v, checks: _c, broken: _b, ...recorded } = o.principles ?? {};
  return { final: a as FinalAnswer, decision: d as NecessityDecision, ...(typeof o.carried?.head === "string" ? { carried: { head: o.carried.head } } : {}), ...(o.principles !== undefined ? { principles: recorded as unknown as PrinciplesRecord } : {}) };
}

/**
 * Whether a recorded decision is one N1's checked answer allows: the rule's own, or, where the rule skips, the
 * operator's override to ask every question anyway, or a second look at a commit whose other answers stand (more questions never weaken a requirement). With a supported finding the
 * decision carries the maintainer's `pr-validity` answer, and only then: `invalid` skips, `valid` is the rule's decision.
 */
export function admissibleDecision(final: FinalAnswer, decision: NecessityDecision): boolean {
  const same = (a: NecessityDecision, b: NecessityDecision): boolean => JSON.stringify(a) === JSON.stringify(b);
  const found = supportedFindings(final);
  const v = decision.validity;
  if (found.length === 0) {
    if (v !== undefined) return false;
    const rule = necessityDecision(final, false);
    return same(decision, rule) || (rule.action === "skip" && ([true, "recheck"] as const).some((all) => same(decision, necessityDecision(final, all))));
  }
  if (v === undefined || (v.verdict !== "valid" && v.verdict !== "invalid") || JSON.stringify(v.findings) !== JSON.stringify(found)) return false;
  const rule = necessityDecision(final, false, v);
  return same(decision, rule) || (rule.action === "skip" && v.verdict === "valid" && ([true, "recheck"] as const).some((all) => same(decision, necessityDecision(final, all, v))));
}

/**
 * Keeps the first MAX_SEARCHES searches of N1's result (the design searches, then the others) and drops the rest, in code: a
 * correction round for a count would cost the answers stage a second attempt. Returns the repaired result and a note, or the result as is.
 */
export function capSearches<T extends { design: { searches: Search[] }; searches: Search[] }>(n: T): { value: T; note?: string } {
  const total = n.design.searches.length + n.searches.length;
  if (total <= MAX_SEARCHES) return { value: n };
  const design = n.design.searches.slice(0, MAX_SEARCHES);
  const rest = n.searches.slice(0, MAX_SEARCHES - design.length);
  return { value: { ...n, design: { ...n.design, searches: design }, searches: rest }, note: `kept the first ${MAX_SEARCHES} of ${total} searches` };
}
