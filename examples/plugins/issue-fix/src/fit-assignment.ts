// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Fitting issue-fix's agent assignments to the coding-agent executor's bound (kit/fit.ts;
 * docs/design-issue-fix-graph.md, "Every assignment fits the executor's bound"). An assignment
 * that fits is sent as it always was. One that does not is fitted, in the kit's order: bulk
 * input becomes a file under `.graphloom/review/` (Git ignores `.graphloom/`), written before
 * the job and named in the assignment with what it holds; a compact index stays inline; what
 * still does not fit is cut with a note that says where the rest is.
 *
 * The implementer's and the planner's passes after a review are fitted part by part: what the
 * pass must act on stays inline (the open findings and failing checks, each clipped), findings
 * already fixed and waiting for the reviewer are an index, test files to add byte for byte are
 * files of their own, and the decision record and the design rulings are files past their inline
 * budgets. Every other agent job is fitted whole (`fitWhole`): the complete assignment is a file
 * and its start stays inline.
 */
import { ASSIGNMENT_BUDGET_CHARS, MAX_ASSIGNMENT_CHARS, clipText, fitLines, reviewFile, shrinkToFit, spillOf, type FileSpill, type Fitted } from "./kit/fit.js";
import type { DecisionRecord } from "./decision-record.js";
import { handoffLines, type Handoff } from "./handoff.js";
import { contextPart, type RunContext } from "./run-context.js";

/** One item of the feedback a Fix pass gets after a review, a failed check or a resume. */
export interface FeedbackItem {
  text: string;
  /**
   * A finding the implementer marked fixed that the reviewer has yet to verify: nothing to do for it in this pass unless
   * the reviewer reopens it. When the assignment must be fitted these are an index, complete in the feedback file.
   */
  awaiting?: boolean;
  /** A file the item asks to add to the change byte for byte (a test-first regression test). */
  attachment?: { label: string; path: string; content: string };
}

/** The characters of feedback to act on inlined at scale 1, and of each item. */
export const FEEDBACK_CHARS = 24_000;
export const FEEDBACK_ITEM_CHARS = 4_000;
/** The characters of the index of findings awaiting the reviewer, and of each of its lines. */
export const AWAITING_CHARS = 4_000;
const AWAITING_ITEM_CHARS = 300;
/** The characters of the decision record inlined at scale 1. */
export const RECORD_CHARS = 14_000;
/** The characters of the design rulings inlined at scale 1, and of each. */
export const RULINGS_CHARS = 6_000;
const RULING_CHARS = 800;

const fence = (content: string): string => `\`\`\`\n${content.replace(/\n$/, "")}\n\`\`\``;

/** An item as it reads with its attachment inline: exactly the text the graph always sent. */
export const feedbackText = (item: FeedbackItem): string => (item.attachment !== undefined ? `${item.text} The file:\n${fence(item.attachment.content)}` : item.text);

/** `text` cut to `n` characters, line breaks kept, with a note of where the rest is. */
function clipBlock(text: string, n: number, where: string): string {
  if (text.length <= n) return text;
  const head = text.slice(0, Math.max(0, n)).trimEnd();
  return `${head}… (cut at ${head.length} of ${text.length} characters; the whole item is in ${where})`;
}

/** The file of an attachment, named by its content and keeping the test file's extension. */
function attachmentSpill(a: NonNullable<FeedbackItem["attachment"]>): FileSpill {
  const ext = /\.([A-Za-z0-9]{1,8})$/.exec(a.path)?.[1] ?? "txt";
  const stem = `test-${/^[A-Za-z0-9]+/.exec(a.label)?.[0] ?? "file"}`;
  return spillOf(stem, a.content, ext);
}

/** A file the fitted assignment names, as a line of its "Files for this pass" block. */
const fileLine = (spill: FileSpill, holds: string): string => `${reviewFile(undefined, spill.name)}: ${holds}`;

/** The fitted parts of a feedback list: the lines to inline, the files they name, and the lines that describe the files. */
interface FittedFeedback {
  lines: string[];
  spills: FileSpill[];
  files: string[];
}

/**
 * Feedback fitted at `scale`: test files are files of their own; the complete feedback is one file; the items to act on are
 * inlined, each clipped, while they fit; the items awaiting the reviewer are an index.
 */
function fitFeedback(items: readonly FeedbackItem[], scale: number): FittedFeedback {
  if (items.length === 0) return { lines: [], spills: [], files: [] };
  const spills: FileSpill[] = [];
  const files: string[] = [];
  const rendered = items.map((item) => {
    if (item.attachment === undefined) return item.text;
    const spill = attachmentSpill(item.attachment);
    spills.push(spill);
    files.push(fileLine(spill, `${item.attachment.label}, the exact bytes to add to your change as ${item.attachment.path}`));
    return `${item.text} The file is ${reviewFile(undefined, spill.name)} (${item.attachment.content.length} characters): copy it to ${item.attachment.path} exactly as it is.`;
  });
  const all = spillOf("fix-feedback", `${rendered.map((r) => `- ${r}`).join("\n\n")}\n`);
  const where = reviewFile(undefined, all.name);
  spills.push(all);
  const act = rendered.filter((_, i) => items[i]!.awaiting !== true);
  const awaiting = rendered.filter((_, i) => items[i]!.awaiting === true);
  files.push(fileLine(all, `every item below in full (${items.length}${awaiting.length > 0 ? `, ${awaiting.length} of them awaiting the reviewer` : ""}), with nothing cut`));
  const shown = fitLines(
    act.map((r) => clipBlock(r, Math.floor(FEEDBACK_ITEM_CHARS * scale), where)),
    Math.floor(FEEDBACK_CHARS * scale),
    (left) => `… and ${left} more item(s) to act on in this pass, in full in ${where}: read them there and act on every one.`,
  );
  const index =
    awaiting.length === 0
      ? []
      : [
          `${awaiting.length} finding(s) you marked fixed are waiting for the reviewer to verify them; nothing to do for them in this pass unless your change breaks them again (their full text is in ${where}):`,
          ...fitLines(
            awaiting.map((r) => clipText(r, AWAITING_ITEM_CHARS)),
            Math.floor(AWAITING_CHARS * scale),
            (left) => `… and ${left} more awaiting the reviewer, in ${where}`,
          ),
        ];
  return { lines: [...shown, ...index], spills, files };
}

/** The decision record inlined whole while it fits, else a file with an index of its key fields. */
function fitRecord(plan: DecisionRecord, scale: number): { text: string; spill?: FileSpill; file?: string } {
  const budget = Math.floor(RECORD_CHARS * scale);
  const full = JSON.stringify(plan, null, 2);
  if (full.length <= budget) return { text: full };
  const compact = JSON.stringify(plan);
  if (compact.length <= budget) return { text: compact };
  const spill = spillOf("decision-record", `${full}\n`, "json");
  const where = reviewFile(undefined, spill.name);
  const decisions = plan.decisions ?? [];
  const acceptance = plan.acceptance ?? [];
  const index = [
    ...(plan.title !== undefined ? [`- title: ${clipText(plan.title, 300)}`] : []),
    ...(plan.test !== undefined ? [`- test: ${clipText(JSON.stringify(plan.test), 1_000)}`] : []),
    ...(plan.productionCaller !== undefined ? [`- productionCaller: ${clipText(plan.productionCaller, 500)}`] : []),
    ...acceptance.map((a) => `- acceptance ${a.id}: ${clipText(a.text, 200)}`),
    ...decisions.map((d) => `- decision: ${clipText(d.point, 160)} → ${clipText(d.chosen ?? "(open)", 160)}`),
  ];
  const head = `(The record is ${full.length} characters, too long to inline: it is the file ${where}, complete. Read it before you start; return it updated. Its key fields:)`;
  const shown = fitLines(index, Math.max(0, budget - head.length), (left) => `- … and ${left} more field(s), in ${where}`);
  return { text: [head, ...shown].join("\n"), spill, file: fileLine(spill, `the decision record to follow, complete (${decisions.length} decision(s), ${acceptance.length} acceptance item(s))`) };
}

/** The design rulings inlined whole while they fit, else each clipped, the complete list in a file. */
function fitRulings(rulings: ReadonlyArray<{ text: string; decision: string }>, scale: number): { rulings: Array<{ text: string; decision: string }>; more?: string; spill?: FileSpill; file?: string } {
  const total = rulings.reduce((n, r) => n + r.text.length + 80, 0);
  if (total <= RULINGS_CHARS * scale) return { rulings: [...rulings] };
  const spill = spillOf("design-rulings", `${rulings.map((r) => `- ${r.text} (${r.decision})`).join("\n\n")}\n`);
  const where = reviewFile(undefined, spill.name);
  const budget = Math.floor(RULINGS_CHARS * scale);
  const kept: Array<{ text: string; decision: string }> = [];
  let used = 0;
  for (const r of rulings) {
    const text = clipText(r.text, RULING_CHARS);
    if (used + text.length + 80 > budget) break;
    kept.push({ text, decision: r.decision });
    used += text.length + 80;
  }
  const left = rulings.length - kept.length;
  return {
    rulings: kept,
    more: `  - Each ruling in full${left > 0 ? `, and ${left} more ruling(s) not listed here,` : ""} in ${where}; they hold all the same.`,
    spill,
    file: fileLine(spill, `every design ruling of the run in full (${rulings.length})`),
  };
}

/** What `implementInstruction` and `planRevisionInstruction` take in place of the bulk they would inline. */
export interface FittedParts {
  feedback: string[];
  record?: string;
  rulings?: Array<{ text: string; decision: string }>;
  rulingsMore?: string;
  /** The issue and the request that govern the run (run-context.ts), as lines: the same for a fresh and a continued session. */
  governing?: string[];
  /** The hand-off of a fresh session (handoff.ts), as lines; absent for a continued one. */
  handoff?: string[];
  files: string[];
}

/**
 * An assignment built from fitted parts: `build` is called with the whole parts first, and only when that is over the
 * budget with the parts fitted at decreasing scales (`shrinkToFit`).
 */
export function fitParts(
  input: { feedback: readonly FeedbackItem[]; record?: DecisionRecord; rulings?: ReadonlyArray<{ text: string; decision: string }>; governing?: RunContext; handoff?: Handoff },
  build: (parts: FittedParts) => string,
): Fitted {
  const governing = input.governing !== undefined ? contextPart(input.governing) : undefined;
  const whole = build({
    feedback: input.feedback.map(feedbackText),
    ...(input.record !== undefined ? { record: JSON.stringify(input.record, null, 2) } : {}),
    ...(input.rulings !== undefined ? { rulings: [...input.rulings] } : {}),
    ...(governing !== undefined ? { governing: governing.lines } : {}),
    ...(input.handoff !== undefined ? { handoff: handoffLines(input.handoff) } : {}),
    files: [],
  });
  if (whole.length <= ASSIGNMENT_BUDGET_CHARS) return { text: whole, spills: governing?.spills ?? [] };
  return shrinkToFit((scale) => {
    const feedback = fitFeedback(input.feedback, scale);
    const record = input.record !== undefined ? fitRecord(input.record, scale) : undefined;
    const rulings = input.rulings !== undefined ? fitRulings(input.rulings, scale) : undefined;
    const governing = input.governing !== undefined ? contextPart(input.governing, scale) : undefined;
    const handoff = input.handoff !== undefined ? handoffLines(input.handoff, scale) : undefined;
    const spills = [...feedback.spills, ...(record?.spill !== undefined ? [record.spill] : []), ...(rulings?.spill !== undefined ? [rulings.spill] : []), ...(governing?.spills ?? [])];
    const files = [...feedback.files, ...(record?.file !== undefined ? [record.file] : []), ...(rulings?.file !== undefined ? [rulings.file] : [])];
    const text = build({
      feedback: feedback.lines,
      ...(record !== undefined ? { record: record.text } : {}),
      ...(rulings !== undefined ? { rulings: rulings.rulings, ...(rulings.more !== undefined ? { rulingsMore: rulings.more } : {}) } : {}),
      ...(governing !== undefined ? { governing: governing.lines } : {}),
      ...(handoff !== undefined ? { handoff } : {}),
      files,
    });
    return { text, spills };
  });
}

/** The block that names the files a fitted assignment points to; nothing when there are none. */
export function filesBlock(files: readonly string[]): string[] {
  if (files.length === 0) return [];
  return [
    "This pass's input is too long to inline whole, so part of it is in these files of the worktree (written for this pass, read-only; Git ignores them). Read each before you start:",
    ...files.map((f) => `- ${f}`),
    "",
  ];
}

/**
 * Any agent assignment over the budget, fitted whole: the complete assignment is a file, and the assignment sent says so
 * first and carries the start of it, cut with a note. Unchanged when it fits.
 */
export function fitWhole(assignment: string): Fitted {
  if (assignment.length <= ASSIGNMENT_BUDGET_CHARS) return { text: assignment, spills: [] };
  const spill = spillOf("assignment", assignment);
  const where = reviewFile(undefined, spill.name);
  const head = `Your assignment is ${assignment.length} characters, more than one assignment carries (${MAX_ASSIGNMENT_CHARS}). The complete assignment is the file ${where} in the worktree (read-only; Git ignores it): read all of it before you start and follow it as your assignment, its end (what to return) included. Its start follows, cut where it no longer fits.\n\n`;
  const tail = (cut: number) => `\n\n… (cut here, ${assignment.length - cut} characters before the end; read the rest in ${where})`;
  let room = ASSIGNMENT_BUDGET_CHARS - head.length - tail(0).length - 8;
  const code = assignment.charCodeAt(room - 1);
  if (code >= 0xd800 && code <= 0xdbff) room -= 1;
  return { text: `${head}${assignment.slice(0, room)}${tail(room)}`, spills: [spill] };
}
