// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The questions of the intake review (design §5.1): one table for both modes, all the plugin's own wording. N1 comes first; then,
 * for every high-level change (a capability of the briefing's `whatsNew`, or, when the claim check kept none, one of the report's
 * coarsest change items standing in for it), `purpose` and `existing-feature`. Nothing is asked per symbol, per function or from a
 * measurement or a test map: those detail questions are `pr-review`'s leads. No model asks the questions (0.6.0: the questioner
 * and the `other` question type are gone). Questions carry no severity or verdict.
 */
import type { Groundwork } from "./kit/groundwork.js";
import type { PrKind } from "./kit/prkind.js";
import type { ReportView, ViewItem } from "./kit/reportview.js";
import type { SymbolDef } from "./kit/symbols.js";
import type { PinnedText } from "./kit/pinned.js";

export { pinnedTexts, quoteInPinned, type PinnedText } from "./kit/pinned.js";

export const MAX_QUESTION_CHARS = 500;

export const QUESTION_TYPES = ["necessity", "purpose", "existing-feature", "bug-real", "design-decision"] as const;
export type QuestionType = (typeof QUESTION_TYPES)[number];
/**
 * The feature-level question every high-level change is asked (design-pr-review-split §3.2): does the codebase already have this
 * feature or mechanism, or does a declared library do it? One question, one answer; it never asks per symbol, and it no longer
 * asks whether there is common logic to share.
 */
export const FEATURE_TYPE = "existing-feature";

/** The bug questions of a fix (design §5.1.1): B1 is the bug real, shown by a reproduction that fails on the base; B2 is the behavior a design decision or a compromise. */
export const BUG_TYPE = "bug-real";
export const DECISION_TYPE = "design-decision";
export const BUG_ID = "B1";
export const DECISION_ID = "B2";
export const BUG_TEXT = "Is the reported bug real? Write a reproducing test case or command, run it on the base commit and record the case and the output you observed; the case must fail there. If you cannot reproduce it, or cannot run it, say so and why.";
export const DECISION_TEXT = "Is the behavior this change fixes a design decision or a compromise (documented, intentional, or a trade-off)? Look in the design and architecture documents, code comments, commit history and issues for a statement that this is how it is meant to work. If so the bug may not need fixing: quote the statement.";
/** Whether a question is one of a fix's two bug questions: PR-level, with fixed ids. */
export const isBugQuestion = (type: string): boolean => type === BUG_TYPE || type === DECISION_TYPE;

export interface PurposeRecord {
  item: string;
  status: "stated" | "asked";
  quote?: string;
  source?: PinnedText["source"];
}

export interface RequiredQuestion {
  key: string;
  type: QuestionType;
  item: string;
  /** Never set by the intake review's rules; kept so the Q&A records keep their shape. */
  symbol?: string;
  fn?: string;
  fnPath?: string;
  text: string;
}

export interface Question {
  id: string;
  type: QuestionType;
  item: string;
  symbol?: string;
  fn?: string;
  fnPath?: string;
  text: string;
  /** Always `required` now; `added` is what a ledger of an earlier version may hold. */
  origin: "required" | "added";
  key: string;
  /** The stable key the ledger keeps (design §9.4): the question's type and subject, set once the run's questions are known. */
  stable?: string;
  /** Set when a later head carried the earlier answer instead of asking it again: only N1 is ever carried (design-pr-review-split §3.5). */
  carried?: string;
}

export interface QuestionInputs {
  view: ReportView;
  groundwork: Groundwork;
  /** Which question set: a feature's, a fix's, or both when mixed or unsure (prkind.ts). */
  kind: PrKind;
}

const short = (s: string, n = 90): string => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);

/** The report item whose citation covers the symbol: by lines first, then by file; preferring a change item. */
export function itemOfSymbol(sym: Pick<SymbolDef, "path" | "startLine" | "endLine">, items: readonly ViewItem[]): string | undefined {
  const citing = items.filter((i) => i.cites.some((c) => c.path === sym.path));
  const overlap = (i: ViewItem): boolean => i.cites.some((c) => c.path === sym.path && c.side === "head" && c.start > 0 && c.start <= sym.endLine && c.end >= sym.startLine);
  const change = (i: ViewItem): boolean => !["other", "claims", "measurements"].includes(i.section);
  return (citing.find((i) => overlap(i) && change(i)) ?? citing.find(overlap) ?? citing.find(change) ?? citing[0])?.id;
}

/**
 * The high-level changes of a report (design-pr-review-split §3.2), the unit every question but N1 is about, in both modes: the
 * capabilities of the briefing's `whatsNew` (`W1`…`W5`), or, when the claim check kept none, the report's coarsest change items
 * standing in for them (`reportView` computes both).
 */
export const highLevelChanges = (view: ReportView): ViewItem[] => view.changes ?? [];

/** What names a high-level change in a question: its id, its text and the places its bullet cites. */
function describeChange(change: ViewItem): string {
  const where = change.cites.slice(0, 4).map((c) => (c.start > 0 ? `${c.path}:${c.start}${c.end > c.start ? `-${c.end}` : ""}` : c.path)).join(", ");
  return `${change.id} "${short(change.text, 140)}" (${where})`;
}

/** The required questions (design-pr-review-split §3.2), in the order the Q&A shows them: by high-level change, then type. */
export function requiredQuestions(inp: QuestionInputs): RequiredQuestion[] {
  const out: RequiredQuestion[] = [];
  // A fix asks whether the bug is real and whether it is by design (PR-level, no per-change questions); a mixed or unsure one asks both sets.
  if (inp.kind !== "feature") {
    out.push({ key: BUG_TYPE, type: BUG_TYPE, item: "", text: BUG_TEXT });
    out.push({ key: DECISION_TYPE, type: DECISION_TYPE, item: "", text: DECISION_TEXT });
  }
  for (const change of inp.kind === "fix" ? [] : highLevelChanges(inp.view)) {
    const what = describeChange(change);
    out.push({ key: `purpose:${change.id}`, type: "purpose", item: change.id, text: `What is the purpose of this change, ${what}? Answer from the pull request's text, commit messages and linked issue when they state it (quote them), else say that none states it.` });
    out.push({
      key: `${FEATURE_TYPE}:${change.id}`,
      type: FEATURE_TYPE,
      item: change.id,
      text: `Does the codebase already have the feature or mechanism this change adds, ${what}, or does an already-declared third-party library do it? Answer in one statement.`,
    });
  }
  return out;
}

/** The questions the Q&A asks: the required ones, each with its `Q<n>` id. */
export function finalQuestions(required: readonly RequiredQuestion[]): Question[] {
  let n = 0;
  return required.map((r) => ({ id: r.type === BUG_TYPE ? BUG_ID : r.type === DECISION_TYPE ? DECISION_ID : `Q${(n += 1)}`, type: r.type, item: r.item, text: r.text, origin: "required" as const, key: r.key }));
}
