// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The answers (design §7.3): the answerer's result contract `answers-v1`,
 * the deterministic checks on it (every question answered with evidence and
 * a status; every citation resolves in the tree it names; every cited number
 * equals its measurement record; every proposal's lines lie inside its
 * function and its names are new to the package), the answer checker's
 * `answer-check-v1`, and the flow that corrects once and then downgrades
 * what is still unsupported to `needs author`, keeping both statements.
 */
import { validateResultShape } from "@graphloom/sdk";
import { createHash } from "node:crypto";
import type { EnvironmentCommand, EvidenceRecord } from "@graphloom/sdk";
import { COMMAND, MAX_WORDING_CORRECTIONS } from "./kit/constants.js";
import { agentRuns, commandRuns, reportText, succeeded, type AgentRun } from "./kit/evidence.js";
import type { Groundwork } from "./kit/groundwork.js";
import { sourceDirs } from "./kit/inventory.js";
import { resolveId } from "./kit/ids.js";
import { matchesGeneratedGlob } from "./kit/metrics/generated.js";
import type { FullPack } from "./kit/packs.js";
import { parsePatch } from "./kit/patch.js";
import type { PullFile } from "./kit/snapshot.js";
import type { MetricsRecord } from "./kit/metrics/record.js";
import { crapRounded } from "./kit/metrics/crap.js";
import { capSearches, dropUncitedFindings, effectiveConclusion, FINDING_KINDS, NECESSITY_ID, NECESSITY_SCHEMA, NECESSITY_REVISION_SCHEMA_NAME, NECESSITY_SCHEMA_NAME, necessityAnswer, necessityProblems, statusOf, type FindingCheck, type Necessity, type PrincipleCheck } from "./necessity.js";
import type { Principle } from "./kit/principles.js";
import { BUG_TYPE, DECISION_TYPE, DESIGN_TYPE, FEATURE_TYPE, TEST_GAP_TYPE, hasFinding, quoteInPinned, type PinnedText, type Question } from "./questions.js";
import type { ReportView } from "./kit/reportview.js";
import { MAX_RERUN_SEARCHES, readSearchReport, searchCommand, searchKey, searchProblems, searchWhere, SEARCH_SCHEMA, type MeasuredSearch, type Search } from "./kit/searches.js";
import { packOf, type SymbolDef } from "./kit/symbols.js";
import type { DesignLink } from "./designlink.js";
import { answerWordProblems, settleAnswer, strippedQuoteHolds, type AnswerWords } from "./answerwords.js";
import type { CopyCheck } from "./kit/overlap.js";
import { QUOTE_SOURCES } from "./kit/pinned.js";

export type { MeasuredSearch, Search } from "./kit/searches.js";

export const ANSWERS_SCHEMA_NAME = "answers-v1";
/** The same shape, asked again after the answer check, so the evidence itself says which result is the correction. */
export const ANSWERS_REVISION_SCHEMA_NAME = "answers-revision-v1";
export const ANSWER_CHECK_SCHEMA_NAME = "answer-check-v1";
export const MAX_ANSWER_CORRECTIONS = 2;
export const MAX_ANSWER_CHECK_RETRIES = 2;
export const MAX_ANSWER_CHARS = 2_000;
/** An existing-feature answer covers two concerns (the codebase already has it, a declared library does it) in one statement. */
export const MAX_COMBINED_ANSWER_CHARS = 4_000;
const MAX_LIST = 12;
/** Citations one verification command carries: four arguments each beside five fixed ones, within the executor's 64. */
const CITES_PER_COMMAND = 14;
const MAX_PATH_CHARS = 500;

export const STATUSES = ["answered", "partially answered", "needs author"] as const;
export type AnswerStatus = (typeof STATUSES)[number];
export const VERDICTS = ["supported", "partial", "unsupported"] as const;
export type AnswerVerdict = (typeof VERDICTS)[number];

/** The id fields of the answerer's and the checker's contracts: each is constrained, per job, to the ids the assignment lists. */
export const ANSWERS_REFERENCES = ["answers[].question"];
export const ANSWER_CHECK_REFERENCES = ["verdicts[].question", "verdicts[].principles[].id"];

/** B1's outcomes (a reproduction that failed or passed on the base, or one that could not be run) and B2's (the behavior is, or is not, a design decision or compromise); `none` for every other question. */
export const REPRODUCTION_OUTCOMES = ["fails-on-base", "passes-on-base", "not-run"] as const;
export const DECISION_OUTCOMES = ["not-a-decision", "design-decision", "compromise", "unclear"] as const;
/** B3's outcomes (0.16.0): the pull request's test closes the gap the existing tests left; only asserts the symptom; the gap stays (no covering test, none added); or the answer could not tell. */
export const TEST_GAP_OUTCOMES = ["gap-closed", "symptom-only", "not-closed", "unclear"] as const;
/** D1's outcomes: the pull request matches its design (deviations, if any, are reasonable); it deviates or leaves out something that needs the author; the linked design could not be found; unclear. */
export const DESIGN_OUTCOMES = ["matches", "deviates", "design-not-found", "unclear"] as const;
export const FINDING_OUTCOMES = ["none", ...new Set([...REPRODUCTION_OUTCOMES, ...DECISION_OUTCOMES, ...TEST_GAP_OUTCOMES, ...DESIGN_OUTCOMES])];
export type FindingOutcome = (typeof FINDING_OUTCOMES)[number];
export interface Finding {
  outcome: FindingOutcome;
  /** B1: the reproducing test case, whole. B3, D1: unused (empty). */
  case: string;
  /** B1: the command that ran it on the base. */
  command: string;
  /** B1: what the run printed; why it could not run, for `not-run`. B3: what the pull request's own test checks, or that it adds none. D1: the deviations and omissions that need the author, each with why. */
  observed: string;
  /** B2: the quoted statement of the design decision or compromise; what was searched, for `not-a-decision`. B3: why the existing tests missed the bug. D1: the comparison with the design (`Implements:`, `Deviates:` and `Leaves out:` lines). */
  statement: string;
}

export const ANSWERS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["answers"],
  properties: {
    answers: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["question", "answer", "short", "stated", "status", "none_found", "reusable", "equivalents", "citations", "searches", "inventory", "metrics", "proposal", "finding"],
        properties: {
          question: { type: "string" },
          answer: { type: "string" },
          // The answer in one or two sentences of everyday words, for the report's first page (design §5.8).
          short: { type: "string" },
          // Where the pull request's own text or its linked issue says what a purpose answer states; source "none" with an empty quote otherwise.
          stated: { type: "object", additionalProperties: false, required: ["source", "quote"], properties: { source: { type: "string", enum: ["none", ...QUOTE_SOURCES] }, quote: { type: "string" } } },
          status: { type: "string", enum: STATUSES },
          none_found: { type: "boolean" },
          reusable: { type: "boolean" },
          // An existing-feature answer: each equivalent it names, the citations that show it, and whether the pull request already
          // uses it, with the added head lines of the diff that call or import it (design §5.4); empty for every other answer.
          equivalents: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["name", "cites", "reusedByPullRequest", "justification", "uses"],
              properties: {
                name: { type: "string" },
                cites: { type: "array", items: { type: "integer" } },
                reusedByPullRequest: { type: "boolean" },
                justification: { type: "string" },
                uses: { type: "array", items: { type: "object", additionalProperties: false, required: ["path", "start", "end", "quote"], properties: { path: { type: "string" }, start: { type: "integer" }, end: { type: "integer" }, quote: { type: "string" } } } },
              },
            },
          },
          // The bug questions' structured finding (design §5.1.1): B1's reproduction run on the base, B2's design-decision verdict;
          // outcome "none" for every other question.
          finding: {
            type: "object",
            additionalProperties: false,
            required: ["outcome", "case", "command", "observed", "statement"],
            properties: {
              outcome: { type: "string", enum: FINDING_OUTCOMES },
              case: { type: "string" },
              command: { type: "string" },
              observed: { type: "string" },
              statement: { type: "string" },
            },
          },
          citations: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["path", "tree", "start", "end", "quote"],
              properties: { path: { type: "string" }, tree: { type: "string", enum: ["base", "head", "dependency"] }, start: { type: "integer" }, end: { type: "integer" }, quote: { type: "string" } },
            },
          },
          searches: { type: "array", items: SEARCH_SCHEMA },
          inventory: { type: "array", items: { type: "object", additionalProperties: false, required: ["name", "version"], properties: { name: { type: "string" }, version: { type: "string" } } } },
          metrics: {
            type: "array",
            items: { type: "object", additionalProperties: false, required: ["function", "path", "name", "value"], properties: { function: { type: "string" }, path: { type: "string" }, name: { type: "string", enum: ["complexity", "nesting", "crap"] }, value: { type: "number" } } },
          },
          proposal: {
            type: "object",
            additionalProperties: false,
            required: ["kind", "splits", "testFile", "testName", "cases", "assertion"],
            properties: {
              kind: { type: "string", enum: ["none", "split", "test", "assertion"] },
              splits: { type: "array", items: { type: "object", additionalProperties: false, required: ["name", "startLine", "endLine", "responsibility"], properties: { name: { type: "string" }, startLine: { type: "integer" }, endLine: { type: "integer" }, responsibility: { type: "string" } } } },
              testFile: { type: "string" },
              testName: { type: "string" },
              cases: { type: "array", items: { type: "object", additionalProperties: false, required: ["input", "branches"], properties: { input: { type: "string" }, branches: { type: "string" } } } },
              assertion: { type: "string" },
            },
          },
        },
      },
    },
  },
} as const;

/** The checker's judgment of what the author replied to an earlier review about a question left open (design §7.1). */
export const REPLY_VERDICTS = ["none", "settles", "does-not-settle"] as const;

export const ANSWER_CHECK_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["verdicts"],
  properties: {
    verdicts: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["question", "verdict", "note", "searches", "principles", "findings", "reuse", "reply"],
        properties: {
          question: { type: "string" },
          verdict: { type: "string", enum: VERDICTS },
          note: { type: "string" },
          searches: { type: "array", items: SEARCH_SCHEMA },
          // N1 only: the judgment of each design principle verdict (design §7.5.1); empty for every other question.
          principles: {
            type: "array",
            items: { type: "object", additionalProperties: false, required: ["id", "verdict", "note"], properties: { id: { type: "string" }, verdict: { type: "string", enum: VERDICTS }, note: { type: "string" } } },
          },
          // N1 only: the judgment of each finding the answer gives, by its kind (design §5.6.2); empty for every other question.
          findings: {
            type: "array",
            items: { type: "object", additionalProperties: false, required: ["kind", "verdict", "note"], properties: { kind: { type: "string", enum: FINDING_KINDS }, verdict: { type: "string", enum: VERDICTS }, note: { type: "string" } } },
          },
          // An existing-feature answer only: the judgment of each equivalent it says the pull request already reuses, by the
          // equivalent's 1-based number in the answer (design §5.4); empty for every other question.
          reuse: {
            type: "array",
            items: { type: "object", additionalProperties: false, required: ["equivalent", "verdict", "note"], properties: { equivalent: { type: "integer" }, verdict: { type: "string", enum: VERDICTS }, note: { type: "string" } } },
          },
          // Whether the author's reply to an earlier review settles this question (design §7.1); `none` when no reply was given for it.
          reply: { type: "string", enum: REPLY_VERDICTS },
        },
      },
    },
  },
} as const;

export interface Citation {
  path: string;
  tree: "base" | "head" | "dependency";
  start: number;
  end: number;
  quote: string;
}
/** Head lines of the diff where the pull request calls or imports an equivalent. */
export interface ReuseSite {
  path: string;
  start: number;
  end: number;
  quote: string;
}
/**
 * One equivalent an existing-feature answer names (design §5.4): its name as the code writes it, the 1-based numbers of the
 * answer's citations that show it, and whether the pull request already uses it, at the added head lines of the diff in `uses`.
 */
export interface Equivalent {
  name: string;
  cites: number[];
  reusedByPullRequest: boolean;
  /**
   * When the pull request does not use it: the reason the answer shows for the pull request keeping its own (it behaves differently, or the
   * change says why), at most MAX_JUSTIFICATION characters; empty when the pull request uses it, or when it duplicates it with no reason (an item
   * for the author). Absent in an answer recorded before 0.12.3, which counts as empty.
   */
  justification?: string;
  uses: ReuseSite[];
}
/** The checker's judgment of one reuse claim, by the equivalent's 1-based number in the answer. */
export interface ReuseCheck {
  equivalent: number;
  verdict: AnswerVerdict;
  note: string;
}
export interface Proposal {
  kind: "none" | "split" | "test" | "assertion";
  splits: Array<{ name: string; startLine: number; endLine: number; responsibility: string }>;
  testFile: string;
  testName: string;
  cases: Array<{ input: string; branches: string }>;
  assertion: string;
}
/** Where the text around the change says what an answer states. A quote of the description is checked and then not kept (answerwords.ts). */
export interface Stated {
  source: "none" | PinnedText["source"];
  quote: string;
  digest?: string;
}
export interface Answer {
  question: string;
  answer: string;
  /** The answer in everyday words, for the first page; absent in an answer recorded before 0.20.0. */
  short?: string;
  /** Absent in an answer recorded before 0.20.0. */
  stated?: Stated;
  status: AnswerStatus;
  none_found: boolean;
  /**
   * An existing-feature answer: whether it names an existing feature, mechanism or library outside the code the pull request
   * changes that the change could use or should share (design §7.3). Absent in an answer recorded before 0.26.3.
   */
  reusable?: boolean;
  /** An existing-feature answer: the equivalents it names and whether the pull request reuses each. Absent before 0.1.9. */
  equivalents?: Equivalent[];
  citations: Citation[];
  searches: Search[];
  inventory: Array<{ name: string; version: string }>;
  metrics: Array<{ function: string; path: string; name: "complexity" | "nesting" | "crap"; value: number }>;
  proposal: Proposal;
  /** The structured necessity answer, on N1 alone (design §7.5). */
  necessity?: Necessity;
  /** The bug questions' finding (B1, B2); `none` on every other answer. Absent in an answer recorded before 0.7.0. */
  finding?: Finding;
}
export interface AnswersOutput {
  answers: Answer[];
}
export interface CheckVerdict {
  question: string;
  verdict: AnswerVerdict;
  note: string;
  searches: Search[];
  principles: PrincipleCheck[];
  /** N1: the judgment of each finding; absent in a result recorded before 0.19.0. */
  findings?: FindingCheck[];
  /** Absent in a result recorded before 0.1.9. */
  reuse?: ReuseCheck[];
  /** Absent in a result recorded before 0.21.0. */
  reply?: (typeof REPLY_VERDICTS)[number];
}

export interface AnswerContext {
  questions: readonly Question[];
  groundwork: Groundwork;
  view: ReportView;
  packs: readonly FullPack[];
  /** The pull request's own text, which a necessity answer's quotes must match. */
  pinned?: readonly PinnedText[];
  /** The design principles that apply to the change, which N1's answer must each judge once (design §7.5.1). */
  principles?: readonly Principle[];
  /**
   * The pull request's changed files with their patches: a reuse claim's sites must be added head lines of the diff that name
   * the equivalent (design §5.4). A claim no file here shows is sent back.
   */
  files?: ReadonlyArray<Pick<PullFile, "path"> & Partial<Pick<PullFile, "patch" | "parsed" | "status" | "additions">>>;
  /** No answer checker runs (the profile names none): every answer stands as the answerer gave it, marked `unchecked`. */
  unchecked?: boolean;
  /** The questions an earlier review left open and the author replied to since (kit/replies.ts): the ones a reply may settle (design §7.1). */
  replied?: ReadonlySet<string>;
  /** The design documents the pull request is linked to (designlink.ts): what D1 compares against and must cite. */
  design?: DesignLink;
  /** The check against the pull request's description, which no answer repeats (answerwords.ts). */
  copies?: CopyCheck;
  /** The profile's `report.glossary`. */
  glossary?: Readonly<Record<string, string>>;
  /** Set by the graph's Answers stage alone: valid answers are sent back for their words a bounded number of times. A validator judges what the stage accepted, so it never asks. */
  askWording?: boolean;
}

const wordsOf = (ctx: AnswerContext): AnswerWords => ({ copies: ctx.copies, glossary: ctx.glossary, files: ctx.files, pinned: ctx.pinned });

/** Whether the text around the change says what the answer states: its quote lies there, or did in the same text when it was checked. */
function isStated(a: Pick<Answer, "answer" | "stated">, pinned: readonly PinnedText[]): boolean {
  const s = a.stated;
  // An answer recorded before 0.20.0 quoted the text in its own words.
  if (s === undefined) return [...a.answer.matchAll(/"([^"]+)"|\u201c([^\u201d]+)\u201d/g)].map((m) => m[1] ?? m[2] ?? "").some((q) => (["title", "body", "commit"] as const).some((source) => quoteInPinned(q, source, pinned)));
  return s.source !== "none" && (quoteInPinned(s.quote, s.source, pinned) || strippedQuoteHolds(s, pinned));
}

const isRelative = (p: string): boolean => p !== "" && !p.startsWith("/") && !p.split("/").some((s) => s === ".." || s === "") && !/[\n\u0000|]/.test(p);

/** The function a question is about: its file, language, name, directory and lines. */
export function functionOf(q: Question, ctx: Pick<AnswerContext, "groundwork" | "view">): { path: string; language: string; dir: string; name: string; start: number; end: number; record?: MetricsRecord; symbol?: SymbolDef } | undefined {
  const sym = q.symbol !== undefined ? ctx.groundwork.symbols.find((s) => s.id === q.symbol) : undefined;
  // A symbol's own record: its qualified name, else its own lines (never a closure inside it).
  const record =
    sym !== undefined
      ? (ctx.view.records.find((r) => r.path === sym.path && r.function === sym.qualified) ?? ctx.view.records.find((r) => r.path === sym.path && r.startLine === sym.startLine && r.endLine === sym.endLine))
      : ctx.view.records.find((r) => q.fn !== undefined && r.function === q.fn && (q.fnPath === undefined || r.path === q.fnPath));
  if (sym !== undefined) return { path: sym.path, language: sym.language, dir: sym.dir, name: sym.name, start: sym.startLine, end: sym.endLine, ...(record !== undefined ? { record } : {}), symbol: sym };
  if (record !== undefined) {
    const dir = record.path.includes("/") ? record.path.slice(0, record.path.lastIndexOf("/")) : ".";
    return { path: record.path, language: record.path.endsWith(".go") ? "go" : "typescript", dir, name: record.function.split(".").at(-1) ?? record.function, start: record.startLine, end: record.endLine, record };
  }
  return undefined;
}

const NEEDS_OWN_SEARCH: ReadonlySet<string> = new Set(["necessity"]);
/** Whether the checker must run searches of its own for this answer: every "none found", and N1. */
export const needsOwnSearch = (q: Question, a: Pick<Answer, "none_found">): boolean => a.none_found || NEEDS_OWN_SEARCH.has(q.type);

/** Every deterministic problem with `answers` for the `scope` questions (design §7.3, check 1). Empty when it passes. */
export function answerProblems(answers: readonly Answer[], ctx: AnswerContext, scope?: ReadonlySet<string>): string[] {
  const problems: string[] = [];
  const byId = new Map(ctx.questions.map((q) => [q.id, q]));
  const seen = new Set<string>();
  const dirs = sourceDirs(ctx.groundwork.inventory);
  const declared = new Set(ctx.groundwork.inventory.dependencies.map((d) => `${d.name}@${d.version}`));
  for (const a of answers) {
    const q = byId.get(a.question);
    if (q === undefined) {
      problems.push(`${JSON.stringify(a.question)} is not a question id`);
      continue;
    }
    if (scope !== undefined && !scope.has(a.question)) problems.push(`${a.question} was not asked again; answer only ${[...scope].join(", ")}`);
    if (seen.has(a.question)) problems.push(`${a.question} is answered twice`);
    seen.add(a.question);
    problems.push(...answerProblemsOf(a, q, ctx, dirs, declared));
  }
  for (const q of ctx.questions) {
    if ((scope === undefined || scope.has(q.id)) && !seen.has(q.id)) problems.push(`${q.id} has no answer`);
  }
  return problems;
}

function answerProblemsOf(a: Answer, q: Question, ctx: AnswerContext, dirs: readonly string[], declared: ReadonlySet<string>): string[] {
  const out: string[] = [];
  const at = a.question;
  if (a.answer.trim() === "") out.push(`${at}: the answer is empty`);
  const maxChars = q.type === FEATURE_TYPE ? MAX_COMBINED_ANSWER_CHARS : MAX_ANSWER_CHARS;
  if (a.answer.length > maxChars) out.push(`${at}: the answer is ${a.answer.length} characters, more than ${maxChars}`);
  // The necessity answer has its own bounds (necessityProblems): its trace, design statements and changed lines are citations too.
  if (q.type !== "necessity" && (a.citations.length > MAX_LIST || a.searches.length > MAX_LIST || a.inventory.length > MAX_LIST * 4 || a.metrics.length > MAX_LIST)) out.push(`${at}: more than ${MAX_LIST} citations, searches or metrics (cite the ones that settle it)`);
  // B1's evidence is its reproduction (the case, the command and what it printed on the base; or why it was not run).
  const reproduced = q.type === BUG_TYPE && a.finding !== undefined && a.finding.observed.trim() !== "";
  if (a.citations.length + a.searches.length + a.inventory.length === 0 && !reproduced) out.push(`${at}: it has no evidence: cite the code, list the searches run, or name the inventory entries read`);
  for (const s of a.searches) out.push(...searchProblems(s, at, dirs));
  a.citations.forEach((c, i) => {
    const where = `${at} citation ${i + 1} (${c.path})`;
    if (c.start < 1 || c.end < c.start) out.push(`${where}: the lines ${c.start}-${c.end} are not a range`);
    if (c.tree === "dependency") {
      if (!c.path.startsWith("/") || c.path.includes("..") || /[\n\u0000|]/.test(c.path) || !dirs.some((d) => c.path.startsWith(`${d}/`))) out.push(`${where}: a dependency citation must be an absolute path inside one of the inventory's source directories${dirs.length === 0 ? " (none is available here)" : ""}`);
    } else if (!isRelative(c.path)) out.push(`${where}: a ${c.tree} citation is a repository-relative path`);
    if (c.quote.length > 400) out.push(`${where}: the quote is longer than 400 characters`);
    if (c.path.length > MAX_PATH_CHARS) out.push(`${where}: the path is longer than ${MAX_PATH_CHARS} characters`);
  });
  for (const inv of a.inventory) if (!declared.has(`${inv.name}@${inv.version}`)) out.push(`${at}: inventory entry ${inv.name}@${inv.version} is not in the dependency inventory`);
  for (const m of a.metrics) {
    const r = ctx.view.records.find((x) => x.function === m.function && x.path === m.path);
    if (r === undefined) {
      out.push(`${at}: the metric names ${JSON.stringify(m.function)} in ${JSON.stringify(m.path)}, which no measurement record has`);
      continue;
    }
    const truth = m.name === "complexity" ? r.complexity : m.name === "nesting" ? r.nesting : r.crap ?? crapRounded(r.complexity, r.coverage);
    if (truth !== m.value) out.push(`${at}: ${m.function} ${m.name} is ${truth} in its measurement record, not ${m.value}`);
  }
  // Only a search of the whole base tree grounds an absence: one scoped to some paths covers less than the repository.
  const baseSearches = a.searches.filter((s) => s.tree === "base" && s.paths.length === 0).length;
  switch (q.type) {
    case "necessity":
      if (a.necessity === undefined) out.push(`${at}: the necessity answer is missing`);
      else out.push(...necessityProblems(a.necessity, ctx.pinned ?? [], ctx.principles ?? []));
      break;
    case "purpose":
      if (a.status === "answered" && a.citations.length === 0 && !isStated(a, ctx.pinned ?? [])) out.push(`${at}: a purpose is answered only from cited code, comments or documents, or from the linked issue or the pull request's own text, whose exact words go in stated (its source and a quote of at least 12 characters); otherwise it needs the author`);
      if (a.stated !== undefined && a.stated.source !== "none" && !isStated(a, ctx.pinned ?? [])) out.push(`${at}: the quote in stated is not in the ${a.stated.source === "issue" ? "linked issue" : `pull request's ${a.stated.source}`} (copy it exactly; at least 12 characters), or set stated.source to "none" with an empty quote`);
      break;
    case FEATURE_TYPE:
      if (a.none_found) {
        const need = absenceNeed(q);
        if (baseSearches < need) out.push(`${at}: a "none found" answer lists the whole-repository searches that found nothing (${need} or more over the whole base tree, with no paths: names and variants, signatures, key tokens; a search scoped to paths is supplementary), not ${baseSearches}`);
        if (a.reusable === true) out.push(`${at}: a "none found" answer cannot also be reusable: set none_found false when the answer names an existing feature, mechanism or library`);
        // An unavailable dependency source is a limit of the inventory, recorded as a note on the answer (assemble), not a lower
        // status; the answerer says "partially answered" itself when the answer relies on a dependency it could not read.
      } else if (a.reusable !== false && a.citations.length === 0 && a.status !== "needs author") out.push(`${at}: an answer that names an existing feature, mechanism or library cites it`);
      out.push(...equivalentProblems(a, ctx));
      break;
    case BUG_TYPE:
      out.push(...reproductionProblems(a, at));
      break;
    case DECISION_TYPE:
      out.push(...decisionProblems(a, at, baseSearches));
      break;
    case TEST_GAP_TYPE:
      out.push(...testGapProblems(a, at, ctx));
      break;
    case DESIGN_TYPE:
      out.push(...designProblems(a, at, ctx));
      break;
    default:
      if ((a.equivalents ?? []).length > 0) out.push(`${at}: only an existing-feature answer lists equivalents: leave equivalents empty`);
      break;
  }
  if (!hasFinding(q.type) && a.finding !== undefined && a.finding.outcome !== "none") out.push(`${at}: only B1, B2, B3 and D1 carry a finding: set finding.outcome to "none"`);
  // The intake review asks no detail question (design-pr-review-split §3.1): no split, test outline or assertion is proposed.
  if (a.proposal.kind !== "none") out.push(`${at}: an intake review proposes no ${a.proposal.kind} (that answered a detail question, which pr-review judges now): set proposal.kind to "none"`);
  return out;
}

/** B1 (design §5.1.1): the reproduction is the case, the command that ran it on the base, and what it printed; an answered B1 shows the failing run. */
function reproductionProblems(a: Answer, at: string): string[] {
  const f = a.finding;
  if (f === undefined || !(REPRODUCTION_OUTCOMES as readonly string[]).includes(f.outcome)) return [`${at}: B1's finding.outcome is one of ${REPRODUCTION_OUTCOMES.join(", ")}`];
  const out: string[] = [];
  if (f.outcome === "not-run") {
    if (f.observed.trim() === "") out.push(`${at}: a reproduction that was not run says why in finding.observed`);
    if (a.status === "answered") out.push(`${at}: B1 is answered only by a reproduction that failed on the base; a case that could not be run is partially answered or needs the author`);
    return out;
  }
  if (f.case.trim() === "") out.push(`${at}: finding.case is the reproducing test case, whole`);
  if (f.command.trim() === "") out.push(`${at}: finding.command is the command that ran the case on the base commit`);
  if (f.observed.trim() === "") out.push(`${at}: finding.observed is what the run printed on the base`);
  if (f.outcome === "passes-on-base" && a.status === "answered") out.push(`${at}: a case that passes on the base does not show the bug: B1 is partially answered or needs the author`);
  return out;
}

/** B2 (design §5.1.1): a design decision or compromise is shown by a quoted statement and a citation; "not a decision" by searches that found none. */
function decisionProblems(a: Answer, at: string, baseSearches: number): string[] {
  const f = a.finding;
  if (f === undefined || !(DECISION_OUTCOMES as readonly string[]).includes(f.outcome)) return [`${at}: B2's finding.outcome is one of ${DECISION_OUTCOMES.join(", ")}`];
  const out: string[] = [];
  if ((f.outcome === "design-decision" || f.outcome === "compromise") && (f.statement.trim() === "" || a.citations.length === 0)) out.push(`${at}: a design decision or compromise quotes the statement in finding.statement and cites where it is made`);
  if (f.outcome === "not-a-decision" && baseSearches < 1) out.push(`${at}: "not a design decision" lists the whole-repository searches that found no such statement (design documents, comments, history; no paths)`);
  if (f.outcome === "unclear" && a.status === "answered") out.push(`${at}: an unclear finding is partially answered or needs the author`);
  return out;
}

/** Whether a path is a test file: the profile's language packs say so, else the common names (`_test.go`, `.test.ts`, a `test/` directory, `Test.java`). */
export function isTestFilePath(path: string, packs: readonly FullPack[] = []): boolean {
  if (isTestPath(packs, path)) return true;
  return /(^|\/)(?:tests?|__tests__|testdata|e2e|integration)\//i.test(path) || /(?:_test|\.test|\.spec|_spec)\.[A-Za-z]+$/.test(path) || /(?:Test|Tests|IT)\.(?:java|kt|scala|cs)$/.test(path);
}

/**
 * B3 (design §5.1.1): why the existing tests did not catch the bug, and whether the pull request's own test closes that gap. The
 * answer looks at the repository's tests near the changed code (a search or a cited test), says in `statement` which test should have
 * caught it and what it does not check, and in `observed` what the pull request's test asserts, or that it adds none. The claim about
 * the pull request's tests is checked against its changed files: a test that is not among them (a test file with an added line) cannot
 * close the gap. A changed test file does not make `not-closed` wrong: it may be unrelated, or deleted.
 */
function testGapProblems(a: Answer, at: string, ctx: AnswerContext): string[] {
  const f = a.finding;
  if (f === undefined || !(TEST_GAP_OUTCOMES as readonly string[]).includes(f.outcome)) return [`${at}: B3's finding.outcome is one of ${TEST_GAP_OUTCOMES.join(", ")}`];
  const out: string[] = [];
  if (f.statement.trim().length < 20) out.push(`${at}: finding.statement says why the existing tests did not catch the bug: which test or kind of test should have, what it does not check, or that no test covers this code`);
  if (f.observed.trim() === "") out.push(`${at}: finding.observed says what the test this pull request adds checks (the cause, or only the symptom), or that the pull request adds none`);
  if (a.searches.length === 0 && !a.citations.some((c) => isTestFilePath(c.path, ctx.packs))) out.push(`${at}: B3 looks at the repository's tests near the changed code: list the searches run over them, or cite the nearest existing test`);
  if (ctx.files !== undefined) {
    // A test file the pull request adds or edits with added lines can carry the regression test; a deleted one or one with only removed lines cannot.
    // That a test file is changed does not say it tests this bug, so `not-closed` is never refused: the answerer judges, and the head citation below pins what it judged.
    const added = ctx.files.filter((x) => x.status !== "removed" && (x.additions ?? 1) > 0 && isTestFilePath(x.path, ctx.packs)).map((x) => x.path);
    if ((f.outcome === "gap-closed" || f.outcome === "symptom-only") && added.length === 0) out.push(`${at}: "${f.outcome}" is about a test the pull request adds, but it adds no line to a test file: the outcome is not-closed`);
    if ((f.outcome === "gap-closed" || f.outcome === "symptom-only") && added.length > 0 && !a.citations.some((c) => c.tree === "head" && added.includes(c.path))) out.push(`${at}: cite the test the pull request adds (a head citation in ${added.slice(0, 3).join(", ")}) that you judged`);
  }
  if (f.outcome === "unclear" && a.status === "answered") out.push(`${at}: an unclear finding is partially answered or needs the author`);
  return out;
}

const DESIGN_LABELS = ["Implements:", "Deviates:", "Leaves out:"] as const;

/**
 * D1 (design §5.1.2): the pull request compared with its linked design. `statement` has three lines, `Implements:`, `Deviates:` and
 * `Leaves out:` (each may say none); the answer cites the design document and, for a deviation, the code. `deviates` is the one outcome
 * that needs the author: a deviation or omission that is not shown reasonable, listed in `observed` with why.
 */
function designProblems(a: Answer, at: string, ctx: AnswerContext): string[] {
  const f = a.finding;
  if (f === undefined || !(DESIGN_OUTCOMES as readonly string[]).includes(f.outcome)) return [`${at}: D1's finding.outcome is one of ${DESIGN_OUTCOMES.join(", ")}`];
  const out: string[] = [];
  const docs = (ctx.design?.docs ?? []).map((d) => d.path);
  if (f.outcome === "matches" || f.outcome === "deviates") {
    for (const label of DESIGN_LABELS) if (!new RegExp(`^\\s*${label}`, "m").test(f.statement)) out.push(`${at}: finding.statement has a line starting "${label}" (say none when there is nothing)`);
    if (docs.length > 0 && !a.citations.some((c) => docs.includes(c.path))) out.push(`${at}: cite the design document (${docs.join(", ")}) at the requirement you compare`);
  }
  if (f.outcome === "deviates") {
    if (f.observed.trim() === "") out.push(`${at}: finding.observed lists each deviation or omission that needs the author: the requirement, what the pull request does instead, and why that is not reasonable`);
    if (!a.citations.some((c) => c.tree === "head" && !docs.includes(c.path))) out.push(`${at}: a deviation cites the code of the pull request that deviates (a head citation outside the design documents)`);
  }
  if ((f.outcome === "design-not-found" || f.outcome === "unclear") && a.status === "answered") out.push(`${at}: "${f.outcome}" is partially answered or needs the author`);
  if (f.outcome === "design-not-found" && f.statement.trim() === "") out.push(`${at}: finding.statement says which linked design could not be found or read, and where it looked`);
  return out;
}

const MAX_JUSTIFICATION = 400;
const MAX_NAME_CHARS = 200;
/** The lines one reuse site may span: a call or an import, not a whole function. */
const MAX_SITE_LINES = 20;

/**
 * Whether a line of code names the equivalent: it holds the name as written, or the name's last identifier as a whole word
 * (`setup.PauseDataNodeWatch` is named by `PauseDataNodeWatch(addr)`). Deterministic: no model judges it.
 */
export function namesEquivalent(text: string, name: string): boolean {
  const n = name.trim();
  if (n === "") return false;
  // Both forms are matched at identifier boundaries, so `PauseDataNodeWatchLocal` never names `PauseDataNodeWatch`.
  const bounded = (s: string): boolean => new RegExp(`(^|[^\\w$])${s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}([^\\w$]|$)`).test(text);
  if (bounded(n)) return true;
  const last = n.match(/[A-Za-z_$][\w$]*/g)?.at(-1);
  return last !== undefined && bounded(last);
}

/**
 * Why a reuse site does not show the pull request using the equivalent, or undefined when it does: every line of its range
 * lies in a hunk of the file's patch at the head, and an added line among them names the equivalent (`namesEquivalent`). A file
 * the pull request does not change, or whose patch GitHub did not give, shows nothing.
 */
export function reuseSiteProblem(site: ReuseSite, name: string, files: AnswerContext["files"]): string | undefined {
  const where = `${site.path}:${site.start}-${site.end}`;
  if (!isRelative(site.path)) return `${where} is not a repository-relative path`;
  if (site.start < 1 || site.end < site.start) return `${where} is not a line range`;
  if (site.end - site.start + 1 > MAX_SITE_LINES) return `${where} spans more than ${MAX_SITE_LINES} lines: cite the lines that call or import it`;
  const file = (files ?? []).find((f) => f.path === site.path);
  if (file === undefined) return `${where} is not in a file this pull request changes`;
  if (file.patch === undefined || file.patch === null || file.patch === "") return `${where}: the pull request's patch of ${site.path} is not available, so the use cannot be shown in the diff`;
  const lines = (file.parsed ?? parsePatch(file.patch)).lines.filter((l) => l.kind !== "del");
  const at = new Map(lines.map((l) => [l.line, l] as const));
  for (let n = site.start; n <= site.end; n += 1) if (!at.has(n)) return `${where}: line ${n} is not in a hunk of the diff at the head`;
  const added = lines.filter((l) => l.kind === "add" && l.line >= site.start && l.line <= site.end);
  if (added.length === 0) return `${where} has no line the pull request adds`;
  if (!added.some((l) => namesEquivalent(l.text, name))) return `no line the pull request adds at ${where} names ${JSON.stringify(name)}`;
  return undefined;
}

/** What is wrong with an existing-feature answer's equivalents (design §5.4); empty when they hold. */
function equivalentProblems(a: Answer, ctx: Pick<AnswerContext, "files">): string[] {
  const at = a.question;
  const list = a.equivalents ?? [];
  const out: string[] = [];
  if ((a.none_found || a.reusable === false) && list.length > 0) out.push(`${at}: an answer that names nothing the change could use lists no equivalents: leave equivalents empty`);
  if (!a.none_found && a.reusable !== false && a.citations.length > 0 && list.length === 0) out.push(`${at}: list each equivalent the answer names in equivalents, with the numbers of the citations that show it and whether the pull request already uses it`);
  if (list.length > MAX_LIST) out.push(`${at}: more than ${MAX_LIST} equivalents (name the ones that settle it)`);
  list.forEach((e, i) => {
    const where = `${at} equivalent ${i + 1}${e.name.trim() !== "" ? ` (${e.name.trim().slice(0, 80)})` : ""}`;
    if (e.name.trim() === "") out.push(`${where}: its name is empty`);
    if (e.name.length > MAX_NAME_CHARS) out.push(`${where}: its name is longer than ${MAX_NAME_CHARS} characters (name one symbol or library)`);
    if (e.cites.length === 0) out.push(`${where}: it lists no citation: give the numbers (1-based) of the citations that show it`);
    for (const n of e.cites) if (!Number.isInteger(n) || n < 1 || n > a.citations.length) out.push(`${where}: citation number ${n} is not one of the answer's ${a.citations.length} citations (1-based)`);
    const why = (e.justification ?? "").trim();
    if (why.length > MAX_JUSTIFICATION) out.push(`${where}: its justification is longer than ${MAX_JUSTIFICATION} characters`);
    if (e.reusedByPullRequest && why !== "") out.push(`${where}: an equivalent the pull request uses has no justification: leave it empty`);
    if (!e.reusedByPullRequest) {
      if (e.uses.length > 0) out.push(`${where}: an equivalent the pull request does not use has no uses: leave uses empty, or set reusedByPullRequest true`);
      return;
    }
    if (e.uses.length === 0) out.push(`${where}: a claim that the pull request already uses it cites the added head lines of the diff that call or import it in uses`);
    if (e.uses.length > MAX_LIST) out.push(`${where}: more than ${MAX_LIST} uses (cite the ones that show it)`);
    for (const site of e.uses) {
      if (site.quote.length > 400) out.push(`${where}: the quote of a use is longer than 400 characters`);
      const problem = reuseSiteProblem(site, e.name, ctx.files);
      if (problem !== undefined) out.push(`${where}: the use ${problem}; cite added head lines of the diff that call or import it, or set reusedByPullRequest false`);
    }
  });
  return out;
}

/** Whether `path` is a test file by the effective language packs' own convention (`testFiles` globs), as answer validation judges a cited test. */
export function isTestPath(packs: readonly FullPack[], path: string): boolean {
  const pack = packOf(packs, path);
  return pack !== undefined && pack.testFiles.length > 0 && matchesGeneratedGlob(pack.testFiles, path);
}

/** A result recorded before 0.20.0 has no short answer and no `stated`: its shape is judged as if it had empty ones, and the answers keep neither. */
function withShort(output: unknown): unknown {
  const o = output as { answers?: unknown } | null;
  if (o === null || typeof o !== "object" || !Array.isArray(o.answers)) return output;
  return { ...o, answers: o.answers.map((a) => (a !== null && typeof a === "object" && !Array.isArray(a) && !("short" in a) && !("stated" in a) ? { ...a, short: "", stated: { source: "none", quote: "" } } : a)) };
}

/** The result as typed data, or what the contract refuses in it. */
export function parseAnswers(output: unknown, listed?: ReadonlySet<string>): ParsedAnswers | { problems: string[] } {
  const shape = validateResultShape(withShort(output), ANSWERS_SCHEMA as unknown as Record<string, unknown>);
  if (shape.length > 0) return { problems: shape.slice(0, 20) };
  const notes = new Map<string, string[]>();
  const answers = (output as AnswersOutput).answers.map((a) => {
    if (listed === undefined) return a;
    // The contract's enum should have made the id exact; an id that is not is read only when it begins with one listed id.
    const r = resolveId(a.question, listed);
    if (r.id === undefined || r.id === a.question) return a;
    notes.set(r.id, [...(notes.get(r.id) ?? []), `the answerer's ${r.note ?? `id ${JSON.stringify(a.question)} read as ${r.id}`}`]);
    return { ...a, question: r.id };
  });
  return { answers, notes };
}

/** The necessity result (`necessity-v1`) as the one answer N1, or what the contract refuses in it. */
export function parseNecessity(output: unknown): ParsedAnswers | { problems: string[] } {
  // A result recorded before 0.19.0 has no `findings`, and one before 0.20.0 no short answer: it is read as one with none.
  const given = typeof output === "object" && output !== null && !Array.isArray(output) ? { findings: [], short: "", ...output } : output;
  const shape = validateResultShape(given, NECESSITY_SCHEMA as unknown as Record<string, unknown>);
  if (shape.length > 0) return { problems: shape.slice(0, 20) };
  const capped = capSearches(given as Necessity);
  // No citation, no finding: a finding without its citations is dropped, and the answer says so (design §5.6.2).
  const repaired = dropUncitedFindings(capped.value);
  const notes = [...(capped.note !== undefined ? [`the plugin ${capped.note}`] : []), ...repaired.notes];
  return { answers: [necessityAnswer(repaired.value)], notes: new Map(notes.length > 0 ? [[NECESSITY_ID, notes]] : []) };
}

/** The answers a result holds, and what was normalized in reading their ids (by question id). */
export interface ParsedAnswers {
  answers: Answer[];
  notes: Map<string, string[]>;
}

/** Which answerer the flow follows: the answers to the questions, or the necessity answer that comes before them. */
export interface AnswerKind {
  schema: string;
  revision: string;
  parse: (output: unknown, listed: ReadonlySet<string>) => ParsedAnswers | { problems: string[] };
}
export const ANSWER_KIND: AnswerKind = { schema: ANSWERS_SCHEMA_NAME, revision: ANSWERS_REVISION_SCHEMA_NAME, parse: parseAnswers };
export const NECESSITY_KIND: AnswerKind = { schema: NECESSITY_SCHEMA_NAME, revision: NECESSITY_REVISION_SCHEMA_NAME, parse: parseNecessity };

// ---- the deterministic verification of citations and names (design §7.3, check 1) ----

export interface VerifyEntry {
  question: string;
  label: string;
}
export interface VerifyItem {
  command: EnvironmentCommand;
  kind: "cite" | "names" | "search";
  entries: VerifyEntry[];
  /** A `search` item: the search it re-runs, and what each answer reported of it. */
  search?: Search;
  reported?: Array<{ question: string; hits: number }>;
  /** A search the checker reported: its count is measured and shown, but it corrects nobody. */
  advisory?: true;
}

const CITE_SCRIPT = String.raw`set -u; base="$1"; shift
{ i=0
while [ "$#" -ge 4 ]; do
  tree="$1"; path="$2"; end="$4"; shift 4; i=$((i + 1))
  if [ "$tree" = base ]; then
    if ! git -c core.hooksPath=/dev/null cat-file -e "$base:$path" 2>/dev/null; then echo "$i missing"; continue; fi
    n=$(git -c core.hooksPath=/dev/null show "$base:$path" 2>/dev/null | awk 'END { print NR }')
  else
    if [ ! -f "$path" ]; then echo "$i missing"; continue; fi
    n=$(awk 'END { print NR }' "$path")
  fi
  if [ "$end" -gt "$n" ]; then echo "$i range $n"; else echo "$i ok"; fi
done; echo "checked $i"; } > "$GRAPHLOOM_REPORT_FILE"`;

const NAMES_SCRIPT = String.raw`set -u; base="$1"; dir="$2"; shift 2
{ i=0
for name in "$@"; do
  i=$((i + 1))
  hit=$(git -c core.hooksPath=/dev/null grep -n -I --no-color -E -e "(^|[^A-Za-z0-9_])(func|function|type|const|var|class|interface)[[:space:]]+([(][^)]*[)][[:space:]]*)?$name([^A-Za-z0-9_]|$)" -e "^[[:space:]]*$name[[:space:]]*(:=|=)" -e "^[[:space:]]+([a-z]+[[:space:]]+)*$name[[:space:]]*[(<]" "$base" -- "$dir" 2>/dev/null | head -n 1)
  if [ -n "$hit" ]; then echo "exists $name"; fi
done; echo "checked $i"; } > "$GRAPHLOOM_REPORT_FILE"`;

const dirsOf = (ctx: Pick<AnswerContext, "groundwork">): string[] => (ctx.groundwork.inventory !== undefined ? sourceDirs(ctx.groundwork.inventory) : []);

/**
 * The commands that re-run searches: one per distinct `base` or `head` search, at most MAX_RERUN_SEARCHES, in the
 * order given. A dependency search is not re-run (its source lies outside the repository), nor is an invalid one
 * (it is sent back); the ids are content-addressed, so the same search is run once however many answers report it.
 */
export function searchItems(list: ReadonlyArray<{ question: string; search: Search }>, base: string, idPrefix: string, dirs: readonly string[], advisory = false): VerifyItem[] {
  const byKey = new Map<string, { search: Search; reported: Array<{ question: string; hits: number }> }>();
  for (const { question, search } of list) {
    if (search.tree === "dependency" || searchProblems(search, "", dirs).length > 0) continue;
    const key = searchKey(search);
    const entry = byKey.get(key) ?? { search, reported: [] };
    entry.reported.push({ question, hits: search.hits });
    byKey.set(key, entry);
  }
  return [...byKey].slice(0, MAX_RERUN_SEARCHES).map(([key, e]) => {
    const id = `${idPrefix}-s-${createHash("sha1").update(key).digest("hex").slice(0, 10)}`;
    return { kind: "search" as const, search: e.search, reported: e.reported, ...(advisory ? { advisory: true as const } : {}), entries: e.reported.map((r) => ({ question: r.question, label: e.search.pattern })), command: searchCommand(id, base, e.search) };
  });
}

/** How many whole-base-tree searches a "none found" answer needs (design §7.3): three, for the one existence/reuse/common-logic question. */
export const absenceNeed = (_q: Pick<Question, "type">): number => 3;

/**
 * The "none found" answers whose required whole-tree searches did not all get re-run, because more distinct searches
 * were reported than the bound re-runs: an absence rests on measured zeros, so such an answer is sent back to list fewer.
 */
export function unmeasuredAbsences(answers: readonly Answer[], ctx: AnswerContext, plan: readonly VerifyItem[]): string[] {
  const planned = new Set(plan.filter((p) => p.kind === "search" && p.search !== undefined).map((p) => searchKey(p.search!)));
  const out: string[] = [];
  for (const a of answers) {
    const q = ctx.questions.find((x) => x.id === a.question);
    if (q === undefined || !a.none_found || q.type !== FEATURE_TYPE) continue;
    const need = absenceNeed(q);
    const measured = new Set(a.searches.filter((s) => s.tree === "base" && s.paths.length === 0 && planned.has(searchKey(s))).map(searchKey)).size;
    if (measured < need) out.push(`${a.question}: its "none found" answer rests on ${measured} of the ${need} whole-tree searches the plugin re-runs: at most ${MAX_RERUN_SEARCHES} distinct searches are re-run per result, those behind none-found answers first, and an absence rests on measured zeros; list fewer, and only the ones that settle it`);
  }
  return out;
}

/** The commands that check a set of answers: each citation against its tree, each split proposal's names against the package, and each search they report, re-run. */
export function verificationPlan(answers: readonly Answer[], ctx: AnswerContext, base: string, idPrefix: string = COMMAND.cite): VerifyItem[] {
  const out: VerifyItem[] = [];
  const cites: Array<{ question: string; c: Citation }> = [];
  for (const a of answers) for (const c of a.citations) cites.push({ question: a.question, c });
  for (let i = 0; i < cites.length; i += CITES_PER_COMMAND) {
    const chunk = cites.slice(i, i + CITES_PER_COMMAND);
    const id = `${idPrefix}-${out.length + 1}`;
    out.push({
      kind: "cite",
      entries: chunk.map(({ question, c }) => ({ question, label: `${c.tree}:${c.path}:${c.start}-${c.end}` })),
      command: { id, argv: ["sh", "-c", CITE_SCRIPT, id, base, ...chunk.flatMap(({ c }) => [c.tree, c.path, String(c.start), String(c.end)])] },
    });
  }
  let n = 0;
  for (const a of answers) {
    if (a.proposal.kind !== "split" || a.proposal.splits.length === 0) continue;
    const q = ctx.questions.find((x) => x.id === a.question);
    const fn = q !== undefined ? functionOf(q, ctx) : undefined;
    if (fn === undefined) continue;
    n += 1;
    const id = `${COMMAND.names}-${n}`;
    const names = a.proposal.splits.map((s) => s.name).filter((s) => /^[A-Za-z_$][\w$]*$/.test(s));
    out.push({ kind: "names", entries: names.map((name) => ({ question: a.question, label: name })), command: { id, argv: ["sh", "-c", NAMES_SCRIPT, id, base, fn.dir, ...names] } });
  }
  // The searches behind a "none found" answer come first, so they are inside the bound.
  const ordered = [...answers].sort((x, y) => Number(y.none_found) - Number(x.none_found));
  out.push(...searchItems(ordered.flatMap((a) => a.searches.map((search) => ({ question: a.question, search }))), base, idPrefix, dirsOf(ctx)));
  return out;
}

/** The run of a verification command with exactly this argv: its latest. */
function runWith(evidence: readonly EvidenceRecord[], command: EnvironmentCommand): ReturnType<typeof commandRuns>[number] | undefined {
  return commandRuns(evidence, command.id).filter((r) => r.command.argv.length === command.argv.length && r.command.argv.every((a, i) => a === command.argv[i])).at(-1);
}

export type VerifyOutcome = { state: "missing"; commands: EnvironmentCommand[] } | { state: "failed"; reason: string; refs: string[] } | { state: "checked"; problems: string[] };

/** What the evidence says of a plan: commands still to run, a command that failed, or the problems found (none when every citation resolves). */
export function verificationOutcome(evidence: readonly EvidenceRecord[], plan: readonly VerifyItem[], retryable: (r: ReturnType<typeof commandRuns>[number]) => boolean = () => false): VerifyOutcome {
  const missing: EnvironmentCommand[] = [];
  const problems: string[] = [];
  for (const item of plan) {
    const run = runWith(evidence, item.command);
    if (run === undefined || (!succeeded(run.command) && retryable(run))) {
      missing.push(item.command);
      continue;
    }
    if (!succeeded(run.command)) return { state: "failed", reason: `${item.command.id} did not run: exit ${run.command.exitCode ?? "signal"}: ${(run.command.stderrTail || run.command.stdoutTail).slice(-300)}`, refs: [run.record.ref] };
    const lines = reportText(run).text.split("\n");
    const checked = lines.map((l) => /^checked (\d+)$/.exec(l)).find((m) => m !== null);
    const expected = item.kind === "search" ? 1 : item.entries.length;
    if (checked === undefined || Number(checked[1]) !== expected) {
      problems.push(`${item.command.id} checked ${checked?.[1] ?? "none"} of ${expected} entries`);
      continue;
    }
    if (item.kind === "search") {
      if (item.advisory === true) continue;
      const read = readSearchReport(lines.join("\n"));
      const s = item.search!;
      const named = `the search ${JSON.stringify(s.pattern.length > 80 ? `${s.pattern.slice(0, 79)}…` : s.pattern)} (${searchWhere(s)})`;
      if (read === undefined) problems.push(`${item.entries[0]?.question ?? "?"}: ${named} was not measured`);
      else if ("error" in read) problems.push(`${item.entries[0]?.question ?? "?"}: ${named} could not run: ${read.error}`);
      else {
        for (const r of item.reported ?? []) {
          if (r.hits === 0 && read.measured > 0) problems.push(`${r.question}: ${named} is reported as finding nothing (hits 0), but re-running it measured ${read.measured} hit${read.measured === 1 ? "" : "s"} in ${read.files} file${read.files === 1 ? "" : "s"}: an answer cannot rest on it as an absence, and its count is the measured one`);
        }
      }
    } else if (item.kind === "cite") {
      const result = new Map<number, string>();
      for (const l of lines) {
        const m = /^(\d+) (ok|missing|range \d+)$/.exec(l);
        if (m !== null) result.set(Number(m[1]), m[2]!);
      }
      item.entries.forEach((e, i) => {
        const r = result.get(i + 1);
        if (r === undefined) problems.push(`${e.question}: citation ${e.label} was not checked`);
        else if (r === "missing") problems.push(`${e.question}: citation ${e.label} names no such file in that tree`);
        else if (r.startsWith("range")) problems.push(`${e.question}: citation ${e.label} lies past the end of the file (${r.slice(6)} lines)`);
      });
    } else {
      for (const l of lines) {
        const m = /^exists (\S+)$/.exec(l);
        if (m !== null) problems.push(`${item.entries[0]?.question ?? "?"}: the proposed name ${m[1]} already exists in the package`);
      }
    }
  }
  if (missing.length > 0) return { state: "missing", commands: missing };
  return { state: "checked", problems };
}

/** What the plugin measured for a search, or why it did not: the lookup the Q&A's final answers use. */
export type SearchMeasurer = (s: Search) => Pick<MeasuredSearch, "measured" | "files" | "note">;

export function searchMeasurer(evidence: readonly EvidenceRecord[], plan: readonly VerifyItem[], dirs: readonly string[]): SearchMeasurer {
  const byKey = new Map<string, NonNullable<ReturnType<typeof readSearchReport>>>();
  for (const item of plan) {
    if (item.kind !== "search" || item.search === undefined) continue;
    const run = runWith(evidence, item.command);
    const read = run !== undefined && succeeded(run.command) ? readSearchReport(reportText(run).text) : undefined;
    if (read !== undefined) byKey.set(searchKey(item.search), read);
  }
  return (s) => {
    if (s.tree === "dependency") return { note: "not re-run: the dependency's source lies outside the repository, so this count is the agent's own" };
    const invalid = searchProblems(s, "search", dirs)[0];
    if (invalid !== undefined) return { note: `not run: ${invalid}` };
    const read = byKey.get(searchKey(s));
    if (read === undefined) return { note: `not re-run: only the first ${MAX_RERUN_SEARCHES} distinct searches of one result are re-run (those behind none-found answers first), so this count is the agent's own` };
    if ("error" in read) return { note: `could not run: ${read.error}` };
    return { measured: read.measured, files: read.files };
  };
}

// ---- the answer checker ----

export interface AnswerReading {
  /** Questions the check did not judge, or judged without the searches of its own that the answer calls for. */
  unchecked: string[];
  supported: Set<string>;
  partial: Map<string, string>;
  unsupported: Map<string, string>;
  searches: Map<string, Search[]>;
  /** The checker's judgment of each principle verdict, on N1. */
  principles: Map<string, PrincipleCheck[]>;
  /** The checker's judgment of each finding, on N1 (design §5.6.2). */
  findings: Map<string, FindingCheck[]>;
  /** The checker's judgment of each reuse claim, on an existing-feature answer that makes one. */
  reuse: Map<string, ReuseCheck[]>;
  /** Whether the author's reply settles the question, for each question the checker said so or not of (design §7.1). */
  reply: Map<string, "settles" | "does-not-settle">;
  /** What was normalized in reading the verdicts' ids, by question id. */
  notes: Map<string, string[]>;
  /** Verdict ids that matched no question (unknown or ambiguous), which stay unjudged. */
  ignored: string[];
  /** No checker ran: nothing was judged, and every answer is `unchecked`. */
  skipped?: boolean;
}

/** The 1-based numbers of the equivalents an answer says the pull request already uses: the claims the checker judges. */
export const reuseClaims = (a: Pick<Answer, "equivalents">): number[] => (a.equivalents ?? []).flatMap((e, i) => (e.reusedByPullRequest ? [i + 1] : []));

/** A checker result whose verdicts lack `findings` (recorded before 0.19.0) or `reply` (before 0.21.0), with an empty one added to each. */
function withLaterFields(output: unknown): unknown {
  const o = output as { verdicts?: unknown } | null;
  if (o === null || typeof o !== "object" || !Array.isArray(o.verdicts)) return output;
  return { ...o, verdicts: o.verdicts.map((v) => (v !== null && typeof v === "object" && !Array.isArray(v) ? { findings: [], reply: "none", ...v } : v)) };
}

/** Reads a checker result against the answers it was asked about. */
export function readAnswerCheck(raw: unknown, questions: readonly Question[], answers: ReadonlyMap<string, Answer>): AnswerReading | { problems: string[] } {
  // An earlier version's result has no `findings` or `reply` on its verdicts: it is read as one that judged none.
  const output = withLaterFields(raw);
  const shape = validateResultShape(output, ANSWER_CHECK_SCHEMA as unknown as Record<string, unknown>);
  if (shape.length > 0) return { problems: shape.slice(0, 10) };
  const list = (output as { verdicts: CheckVerdict[] }).verdicts;
  const byQuestion = new Map<string, CheckVerdict>();
  const listed = new Set(questions.map((q) => q.id));
  const notes = new Map<string, string[]>();
  const ignored: string[] = [];
  const reply = new Map<string, "settles" | "does-not-settle">();
  for (const v of list) {
    // The contract's enum should have made the id exact; one that is not is read only when it begins with one listed id.
    const r = resolveId(v.question, listed);
    if (r.id === undefined) {
      ignored.push(`${JSON.stringify(v.question.length > 60 ? `${v.question.slice(0, 59)}…` : v.question)} (${r.why})`);
      continue;
    }
    if (r.note !== undefined) notes.set(r.id, [...(notes.get(r.id) ?? []), `the checker's ${r.note}`]);
    // A reply settles a question only when no verdict on that question says otherwise.
    if (v.reply === "does-not-settle" || (v.reply === "settles" && !reply.has(r.id))) reply.set(r.id, v.reply);
    const earlier = byQuestion.get(r.id);
    // Two verdicts for one question: the weaker stands.
    if (earlier === undefined || VERDICTS.indexOf(v.verdict) > VERDICTS.indexOf(earlier.verdict)) byQuestion.set(r.id, v);
  }
  const reading: AnswerReading = { unchecked: [], supported: new Set(), partial: new Map(), unsupported: new Map(), searches: new Map(), principles: new Map(), findings: new Map(), reuse: new Map(), reply, notes, ignored };
  for (const q of questions) {
    const a = answers.get(q.id);
    const v = byQuestion.get(q.id);
    if (a === undefined) continue;
    // A principle verdict the answerer gave is judged too (the weaker judgment of two stands); one left unjudged sends the check back.
    const judged = new Map<string, PrincipleCheck>();
    for (const c of v?.principles ?? []) {
      const earlier = judged.get(c.id);
      if (earlier === undefined || VERDICTS.indexOf(c.verdict) > VERDICTS.indexOf(earlier.verdict)) judged.set(c.id, c);
    }
    const mine = (a.necessity?.principles ?? []).map((p) => p.id);
    // Every finding the answerer gave is judged too, by its kind (the weaker judgment of two stands); one left unjudged sends the check back.
    const findingsJudged = new Map<string, FindingCheck>();
    for (const c of v?.findings ?? []) {
      const earlier = findingsJudged.get(c.kind);
      if (earlier === undefined || VERDICTS.indexOf(c.verdict) > VERDICTS.indexOf(earlier.verdict)) findingsJudged.set(c.kind, c);
    }
    const given = (a.necessity?.findings ?? []).map((f) => f.kind);
    // Every reuse claim is judged too (the weaker judgment of two stands); one left unjudged sends the check back.
    const reuseJudged = new Map<number, ReuseCheck>();
    for (const c of v?.reuse ?? []) {
      const earlier = reuseJudged.get(c.equivalent);
      if (earlier === undefined || VERDICTS.indexOf(c.verdict) > VERDICTS.indexOf(earlier.verdict)) reuseJudged.set(c.equivalent, c);
    }
    const claims = reuseClaims(a);
    if (v === undefined || (needsOwnSearch(q, a) && v.searches.length === 0) || mine.some((id) => !judged.has(id)) || given.some((k) => !findingsJudged.has(k)) || claims.some((n) => !reuseJudged.has(n))) {
      reading.unchecked.push(q.id);
      continue;
    }
    if (mine.length > 0) reading.principles.set(q.id, mine.map((id) => ({ id, verdict: judged.get(id)!.verdict, note: judged.get(id)!.note.trim() })));
    if (given.length > 0) reading.findings.set(q.id, given.map((kind) => ({ kind: kind, verdict: findingsJudged.get(kind)!.verdict, note: findingsJudged.get(kind)!.note.trim() })));
    if (claims.length > 0) reading.reuse.set(q.id, claims.map((n) => ({ equivalent: n, verdict: reuseJudged.get(n)!.verdict, note: reuseJudged.get(n)!.note.trim() })));
    reading.searches.set(q.id, v.searches);
    if (v.verdict === "supported") reading.supported.add(q.id);
    else if (v.verdict === "partial") reading.partial.set(q.id, v.note.trim());
    else reading.unsupported.set(q.id, v.note.trim());
  }
  return reading;
}

/** One answer as the Q&A holds it: the answerer's, with the checker's verdict, and both statements when it was downgraded. */
export interface FinalAnswer extends Answer {
  /** The searches as the plugin re-ran them: its own count beside the agent's, or why it has none. */
  searches: MeasuredSearch[];
  check: {
    verdict: AnswerVerdict | "downgraded" | "unchecked";
    note: string;
    searches: MeasuredSearch[];
    /** N1: the checker's judgment of each principle verdict. */
    principles?: PrincipleCheck[];
    /** N1: the checker's judgment of each finding it gave (design §5.6.2). */
    findings?: FindingCheck[];
    /** An existing-feature answer: the checker's judgment of each equivalent it says the pull request already uses (the gate reads it, design §8). */
    reuse?: ReuseCheck[];
    /** A question an earlier review left open and the author replied to: whether the reply settles it, which closes its item (design §7.1). Never N1's. */
    reply?: "settles" | "does-not-settle";
  };
  /** What was normalized in reading this answer's id and its verdict's, recorded and never silent. */
  notes: string[];
  /** The statements the answerer made, oldest first, when the answer was corrected. */
  history: Array<{ answer: string; status: AnswerStatus }>;
}

export type AnswersFlow =
  | { state: "answerer"; kind: "first" | "correction" | "revision"; feedback: string[]; schema: string; only?: string[] }
  | { state: "verify"; commands: EnvironmentCommand[]; answers: Map<string, Answer> }
  | { state: "checker"; answers: Map<string, Answer>; retry: boolean }
  | { state: "supervise"; reason: string; refs: string[] }
  | { state: "done"; final: FinalAnswer[]; refs: string[] };

interface Event {
  at: number;
  kind: "answerer" | "checker";
  run: AgentRun;
}

function events(evidence: readonly EvidenceRecord[], kind: AnswerKind): Event[] {
  const index = new Map(evidence.map((e, i) => [e.ref, i]));
  const answerers = [kind.schema, kind.revision].flatMap((schema) => agentRuns(evidence, schema).map((run) => ({ at: index.get(run.record.ref) ?? 0, kind: "answerer" as const, run })));
  const checkers = agentRuns(evidence, ANSWER_CHECK_SCHEMA_NAME).map((run) => ({ at: index.get(run.record.ref) ?? 0, kind: "checker" as const, run }));
  return [...answerers, ...checkers].sort((a, b) => a.at - b.at);
}

/**
 * Where the answers stand, from the evidence alone: the answerer answers;
 * deterministic checks and the citations' verification correct it (at most
 * MAX_ANSWER_CORRECTIONS times, then the supervisor); a checker on another
 * harness judges every answer; an unsupported answer goes back once; what is
 * still unsupported after that is `needs author`, with both statements.
 */
export function answersFlow(evidence: readonly EvidenceRecord[], ctx: AnswerContext, base: string, retryable?: (r: ReturnType<typeof commandRuns>[number]) => boolean, kind: AnswerKind = ANSWER_KIND, idPrefix: string = COMMAND.cite): AnswersFlow {
  let current: Map<string, Answer> | undefined;
  let original: Map<string, Answer> | undefined;
  let revised = false;
  let flagged: string[] = [];
  let reading: AnswerReading | undefined;
  let pending: { problems: string[]; revision: boolean } | undefined;
  let failures = 0;
  let wordings = 0;
  let checkTries = 0;
  let ignored: string[] = [];
  let idNotes = new Map<string, string[]>();
  const refs: string[] = [];
  const all = new Set(ctx.questions.map((q) => q.id));
  for (const ev of events(evidence, kind)) {
    refs.push(ev.run.record.ref);
    if (ev.kind === "answerer") {
      const revision = ev.run.record.resultSchema === kind.revision;
      if (ev.run.status !== "completed") continue;
      // A result the controller classed invalid (an id outside the job's enum, or the shape) is read anyway: when the
      // contract's own shape holds, the only thing off is an id, which the tolerant read normalizes (noted) or refuses.
      let parsed = kind.parse(ev.run.output, all);
      if ("problems" in parsed && ev.run.contract?.status === "invalid") parsed = { problems: ev.run.contract.problems.slice(0, 20) };
      if ("problems" in parsed) {
        failures += 1;
        pending = { problems: parsed.problems, revision };
        continue;
      }
      // A revision answers the questions the checker found unsupported, which the latest review evidence no longer shows
      // (a validator sees only the newest): the questions it answers are the scope, each one checked like any answer.
      const scope = revision ? new Set(parsed.answers.map((a) => a.question)) : all;
      let problems = answerProblems(parsed.answers, ctx, scope);
      if (revision && parsed.answers.length === 0) problems = ["a revision answers the questions the checker did not support; it answered none"];
      const collected = new Map(revision ? current : []);
      for (const a of parsed.answers) collected.set(a.question, a);
      // In question order whatever order the answerer used: the verification commands, which are looked up by their exact
      // arguments, and the final answers (`assemble` emits question order) then rebuild the same plan.
      const merged = new Map(ctx.questions.filter((q) => collected.has(q.id)).map((q) => [q.id, collected.get(q.id)!] as const));
      if (problems.length === 0) {
        const plan = verificationPlan([...merged.values()], ctx, base, idPrefix);
        problems = unmeasuredAbsences([...merged.values()], ctx, plan);
        const v = problems.length === 0 ? verificationOutcome(evidence, plan) : undefined;
        if (v?.state === "checked") problems = v.problems;
      }
      // The words of a first answer are asked about a bounded number of times; what is left then, and a revision's, is settled (assemble).
      const words = ctx.askWording === true && !revision && wordings < MAX_WORDING_CORRECTIONS ? answerWordProblems(parsed.answers, wordsOf(ctx)) : [];
      if (problems.length > 0 || words.length > 0) {
        if (problems.length > 0) failures += 1;
        if (words.length > 0) wordings += 1;
        pending = { problems: [...problems, ...words], revision };
        continue;
      }
      current = merged;
      idNotes = new Map(revision ? idNotes : []);
      for (const [id, n] of parsed.notes) idNotes.set(id, [...(idNotes.get(id) ?? []), ...n]);
      if (!revision) original = new Map(merged);
      // A first answer (an attempt's own, after a reentry) starts over: a revision an earlier attempt made, which a validator
      // still sees and the graph does not, is not this answer's revision.
      revised = revision;
      pending = undefined;
      reading = undefined;
      checkTries = 0;
      continue;
    }
    if (current === undefined || pending !== undefined || ev.run.status !== "completed") continue;
    const read = ev.run.contract?.status === "invalid" ? { problems: ev.run.contract.problems } : readAnswerCheck(ev.run.output, ctx.questions, current);
    if ("problems" in read || read.unchecked.length > 0) {
      checkTries += 1;
      ignored = "problems" in read ? [] : read.ignored;
      continue;
    }
    reading = read;
    flagged = [...read.unsupported.keys()];
  }
  const tail = refs.slice(-10);
  if (pending !== undefined) {
    if (failures > MAX_ANSWER_CORRECTIONS) return { state: "supervise", reason: `the answers still fail deterministic validation after ${MAX_ANSWER_CORRECTIONS} corrections: ${pending.problems.slice(0, 3).join("; ")}`, refs: tail };
    const only = pending.revision ? flagged : undefined;
    return { state: "answerer", kind: "correction", feedback: pending.problems, schema: pending.revision ? kind.revision : kind.schema, ...(only !== undefined ? { only } : {}) };
  }
  if (current === undefined) return { state: "answerer", kind: "first", feedback: [], schema: kind.schema };
  const outcome = verificationOutcome(evidence, verificationPlan([...current.values()], ctx, base, idPrefix), retryable);
  if (outcome.state === "missing") return { state: "verify", commands: outcome.commands, answers: current };
  if (outcome.state === "failed") return { state: "supervise", reason: outcome.reason, refs: outcome.refs };
  // Without an answer checker the answers stand as the answerer gave them (their citations were still resolved against the trees above), marked unchecked.
  if (reading === undefined && ctx.unchecked === true) reading = { unchecked: [], supported: new Set(), partial: new Map(), unsupported: new Map(), searches: new Map(), principles: new Map(), findings: new Map(), reuse: new Map(), reply: new Map(), notes: new Map(), ignored: [], skipped: true };
  if (reading === undefined) {
    if (checkTries > MAX_ANSWER_CHECK_RETRIES) return { state: "supervise", reason: `the answer checker did not judge every answer after ${checkTries} tries${ignored.length > 0 ? `; verdict ids that matched no question: ${ignored.slice(0, 4).join(", ")}` : ""}`, refs: tail };
    return { state: "checker", answers: current, retry: checkTries > 0 };
  }
  if (reading.unsupported.size > 0 && !revised) {
    const feedback = [...reading.unsupported].map(([id, note]) => `${id}: the answer checker found it unsupported: ${note === "" ? "(no note)" : note}`);
    return { state: "answerer", kind: "revision", feedback, schema: kind.revision, only: [...reading.unsupported.keys()] };
  }
  // The searches the checker reported are re-run too, so the Q&A shows measured counts beside its own.
  const dirs = dirsOf(ctx);
  const checkerPlan = searchItems([...reading.searches].flatMap(([question, list]) => list.map((search) => ({ question, search }))), base, idPrefix, dirs, true);
  const measured = verificationOutcome(evidence, checkerPlan, retryable);
  if (measured.state === "missing") return { state: "verify", commands: measured.commands, answers: current };
  if (measured.state === "failed") return { state: "supervise", reason: measured.reason, refs: measured.refs };
  const measure = searchMeasurer(evidence, [...verificationPlan([...current.values()], ctx, base, idPrefix), ...checkerPlan], dirs);
  return { state: "done", final: assemble(ctx.questions, current, original ?? current, reading, revised, measure, withInventoryNotes(idNotes, ctx, current), wordsOf(ctx), ctx.replied), refs: tail };
}

/**
 * A "none found" answer to an existing-feature question, read while a declared dependency has no source here (or the
 * inventory was cut short), carries that as a note, not as a lower status: the limit is the inventory's, and the answer
 * stays as settled as its own searches make it (design §7.3).
 */
export function inventoryLimitNote(ctx: Pick<AnswerContext, "groundwork">): string | undefined {
  const inv = ctx.groundwork.inventory;
  const missing = inv.dependencies.filter((d) => d.source === undefined).length;
  const parts = [
    ...(missing > 0 ? [`${missing} of ${inv.dependencies.length} declared dependencies have no source available here, so the library check read only the others`] : []),
    ...(inv.truncated.length > 0 ? [`the dependency inventory is incomplete (${inv.truncated.join("; ")})`] : []),
  ];
  return parts.length > 0 ? parts.join("; ") : undefined;
}

function withInventoryNotes(idNotes: ReadonlyMap<string, string[]>, ctx: AnswerContext, answers: ReadonlyMap<string, Answer>): Map<string, string[]> {
  const out = new Map(idNotes);
  const note = inventoryLimitNote(ctx);
  if (note === undefined) return out;
  for (const q of ctx.questions) {
    const a = answers.get(q.id);
    if (q.type === FEATURE_TYPE && a !== undefined && a.none_found) out.set(q.id, [...(out.get(q.id) ?? []), note]);
  }
  return out;
}

/** What the report says of a question the author's reply settled: the fact, never the reply's words. */
export const REPLY_SETTLES = "an earlier review left this question open; the author has replied since, and an independent check found that the reply settles it";

/** The answers as the Q&A holds them: what the checker did not support, after the one correction, is `needs author` with both statements. */
export function assemble(questions: readonly Question[], current: ReadonlyMap<string, Answer>, original: ReadonlyMap<string, Answer>, reading: AnswerReading, revised: boolean, measure: SearchMeasurer = () => ({}), idNotes: ReadonlyMap<string, string[]> = new Map(), words: AnswerWords = {}, replied: ReadonlySet<string> = new Set()): FinalAnswer[] {
  const out: FinalAnswer[] = [];
  const measured = (list: readonly Search[]): MeasuredSearch[] => list.map((s) => ({ ...s, ...measure(s) }));
  for (const q of questions) {
    const a = current.get(q.id);
    if (a === undefined) continue;
    const first = original.get(q.id);
    const history = revised && first !== undefined && first !== a ? [{ answer: first.answer, status: first.status }, { answer: a.answer, status: a.status }] : [];
    const searches = measured(reading.searches.get(q.id) ?? []);
    // The author's reply is judged for a question an earlier review left open; the necessity question closes by its conclusion alone (design §7.1).
    const reply = replied.has(q.id) && q.type !== "necessity" && !reading.unsupported.has(q.id) ? reading.reply.get(q.id) : undefined;
    const notes = [...(idNotes.get(q.id) ?? []), ...(reading.notes.get(q.id) ?? []), ...(reply === "settles" ? [REPLY_SETTLES] : [])];
    const mine = { ...a, searches: measured(a.searches), notes };
    const principles = reading.principles.get(q.id);
    const findings = reading.findings.get(q.id);
    const reuse = reading.reuse.get(q.id);
    const checked = (verdict: AnswerVerdict, note: string): FinalAnswer["check"] => ({ verdict, note, searches, ...(principles !== undefined ? { principles } : {}), ...(findings !== undefined ? { findings } : {}), ...(reuse !== undefined ? { reuse } : {}), ...(reply !== undefined ? { reply } : {}) });
    // A design principle the checker supports as broken makes N1 questionable, so its status says so (design §7.5.1).
    const settle = (f: FinalAnswer): FinalAnswer => (f.necessity !== undefined && effectiveConclusion(f) !== f.necessity.conclusion && f.check.verdict !== "downgraded" ? { ...f, status: statusOf(effectiveConclusion(f)) } : f);
    if (reading.unsupported.has(q.id)) {
      out.push({ ...mine, status: "needs author", check: { ...checked("unsupported", reading.unsupported.get(q.id) ?? ""), verdict: "downgraded" }, history: history.length > 0 ? history : [{ answer: a.answer, status: a.status }] });
    } else if (reading.partial.has(q.id)) out.push(settle({ ...mine, check: checked("partial", reading.partial.get(q.id) ?? ""), history }));
    else if (reading.skipped === true) out.push(settle({ ...mine, check: { verdict: "unchecked", note: "no answer checker ran", searches: [], ...(reuseClaims(a).length > 0 ? { reuse: reuseClaims(a).map((n) => ({ equivalent: n, verdict: "supported" as const, note: "the use sites are added head lines of the diff naming it; no checker judged the claim" })) } : {}) }, history }));
    else out.push(settle({ ...mine, check: checked("supported", ""), history }));
  }
  return out.map((f) => settleAnswer(f, words));
}

