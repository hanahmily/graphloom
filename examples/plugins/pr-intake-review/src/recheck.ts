// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * A second review of a commit this graph already reviewed, started because the author replied (design-pr-intake-review.md §7.2): only the
 * questions that review left open are asked again. Nothing else changed, so its report and every other answer are carried from the ledger,
 * which holds the whole report.json, qa.json and necessity.json of its latest head, and no new item is raised: a question answered twice
 * from the same code may come out differently, and that is no news for the author.
 *
 * Every other case is a full review, as it always was: a new head, a commit whose review left nothing open, or a label set again with no
 * reply. So is a profile with a report checker: the controller accepts the Report stage of that graph only on a fresh independent check.
 * All of it is decided from the evidence, so the graph and the validators agree.
 */
import type { EnvironmentCommand, EvidenceRecord } from "@graphloom/sdk";
import type { FinalAnswer } from "./answers.js";
import { htmlInputFrom } from "./html.js";
import { incrementalReads, openIssueIds, priorFile, type IncrementalPrior } from "./incremental.js";
import { reportFlowOf, type Analysis } from "./kit/analysis.js";
import { COMMAND } from "./kit/constants.js";
import { noDiagrams, type DiagramsDoc } from "./kit/diagrams.js";
import { commandRuns, isObject, reportText, succeeded, type CommandRun } from "./kit/evidence.js";
import type { ReportFlow } from "./kit/flow.js";
import type { LargeInfo } from "./kit/large.js";
import { parseLedger, pinnedBase } from "./kit/commands.js";
import { priorState } from "./kit/ledger.js";
import type { Profile } from "./kit/profile.js";
import type { FinalReport } from "./kit/report.js";
import { authorReplies, repliedItems } from "./kit/replies.js";
import type { PullRequest } from "./kit/request.js";
import { NECESSITY_ID, NECESSITY_KEY } from "./necessity.js";
import { registryOf } from "./prior.js";
import { FIXED_ID_TYPES, type Question, type QuestionType } from "./questions.js";

/** The earlier review's report, as its report.json holds it. */
export interface CarriedReport {
  final: FinalReport;
  diagrams: DiagramsDoc;
  large?: LargeInfo;
}

export interface Recheck {
  /** The ids of the questions that review left open, and of those each stood for. */
  open: ReadonlySet<string>;
  prior: IncrementalPrior;
  report: CarriedReport;
}

export type RecheckState = { state: "none" } | { state: "run"; commands: EnvironmentCommand[]; why: string } | { state: "ready"; recheck: Recheck };

const NONE: RecheckState = { state: "none" };

/** The report of `report.json`, when it is this head's over this base in this mode; undefined otherwise, and then the review is a full one. */
export function carriedReport(json: string, at: { head: string; base: string; mode: string }): CarriedReport | undefined {
  if (htmlInputFrom(json) === undefined) return undefined;
  const v = JSON.parse(json) as Record<string, unknown>;
  const pull = isObject(v.pull) ? v.pull : {};
  if (pull.head !== at.head || pull.base !== at.base || v.mode !== at.mode) return undefined;
  const lists = ["sections", "notes", "removed", "removedParts", "readFirst"] as const;
  if (!isObject(v.summary) || !isObject(v.briefing) || lists.some((k) => !Array.isArray(v[k]))) return undefined;
  const { summary, sections, notes, removed, removedParts, briefing, readFirst } = v as unknown as FinalReport;
  const drawn = isObject(v.diagrams) && isObject(v.diagrams.features) && isObject(v.diagrams.states) ? (v.diagrams as unknown as DiagramsDoc) : noDiagrams();
  const large = Array.isArray(v.areas) && Array.isArray(v.omitted) ? { areas: v.areas as LargeInfo["areas"], omitted: v.omitted as string[] } : undefined;
  return { final: { summary, sections, notes, removed, removedParts, briefing, readFirst }, diagrams: drawn, ...(large !== undefined ? { large } : {}) };
}

/**
 * Whether this review only looks at the open questions again, what it still has to read for that, and what it carries. It is decided on
 * the ledger value Fetch read: a later read (after a lost compare-and-swap) never changes what kind of review the run is.
 */
export function recheckOf(evidence: readonly EvidenceRecord[], profile: Profile, pr: PullRequest, analysis: Analysis): RecheckState {
  // The operator may ask for every question, and the profile may turn carrying off.
  if (!profile.questions.incremental || profile.checkers.report || pr.askAll === true) return NONE;
  const first = commandRuns(evidence, COMMAND.ledger).find((r) => succeeded(r.command));
  const ledger = first === undefined ? undefined : parseLedger(reportText(first).text);
  const base = pinnedBase(evidence);
  if (ledger === undefined || !ledger.present || base === undefined) return NONE;
  const read = priorState(evidence, ledger.sha);
  if (read.state !== "read" || read.layout !== "v2") return NONE;
  const registry = { ...registryOf(read.value), designDir: "design/" };
  const design = isObject(read.value.design) ? read.value.design : {};
  const head = Array.isArray(design.heads) ? design.heads.filter(isObject).at(-1) : undefined;
  // The latest review the ledger records is of this very commit, was posted, and left items open.
  if (head?.sha !== pr.head || head.round1 !== "items") return NONE;
  const items = registry.items.filter((i) => i.origin === "round1" && i.status === "open");
  if (repliedItems(authorReplies(items, analysis.snapshot)).size === 0) return NONE;
  const reads = incrementalReads(evidence, { ledger: ledger.sha, registry, enabled: true, head: pr.head, files: analysis.snapshot.files.map((f) => f.path), base, node: process.execPath });
  if (reads.state === "run") return reads;
  if (reads.state !== "usable") return NONE;
  const prior = reads.prior;
  const open = openIssueIds(items);
  // A review that asked N1 alone holds no answer to carry, and one over another base is not about the same change.
  if (!prior.baseSame || prior.necessity.decision.action !== "ask-all") return NONE;
  if (!prior.qa.questions.some((q) => open.has(q.id)) || prior.qa.questions.some((q) => q.id !== NECESSITY_ID && q.answer === undefined)) return NONE;
  const file = priorFile(evidence, "report", ledger.sha, process.execPath, registry.designDir);
  if (file.state === "missing") return { state: "run", commands: file.next, why: "the author replied to an open item of this commit's review: read that review's report.json, which this review carries" };
  const report = file.state === "read" ? carriedReport(file.text, { head: pr.head, base, mode: analysis.snapshot.mode.mode }) : undefined;
  return report === undefined ? NONE : { state: "ready", recheck: { open, prior, report } };
}

/** The questions of the earlier review in their order, each but the open ones with the head its carried answer was given on. */
export function recheckQuestions(r: Recheck): Question[] {
  return r.prior.qa.questions.map((q) => ({
    id: q.id,
    type: q.type as QuestionType,
    item: q.item,
    text: q.text,
    origin: q.origin,
    key: q.id === NECESSITY_ID ? NECESSITY_KEY : FIXED_ID_TYPES.includes(q.type) ? q.type : `${q.type}:${q.item}`,
    stable: q.stable,
    ...(r.open.has(q.id) ? {} : { carried: q.carried ?? r.prior.from }),
  }));
}

/** The earlier answers this review carries, N1's aside (it is in necessity.json). */
export const recheckAnswers = (r: Recheck): FinalAnswer[] => r.prior.qa.questions.flatMap((q) => (q.id === NECESSITY_ID || r.open.has(q.id) || q.answer === undefined ? [] : [q.answer]));

/** A report that is done, with its drawings when it is the earlier review's. */
export type DoneReport = Extract<ReportFlow, { state: "done" }> & { carried?: DiagramsDoc };
export type PlannedReport = Exclude<ReportFlow, { state: "done" }> | DoneReport;

/** Where the report stands: the earlier review's when this one only looks at its open questions again, else the reporter's. */
export function plannedReport(evidence: readonly EvidenceRecord[], profile: Profile, pr: PullRequest, analysis: Analysis, retryable?: (r: CommandRun) => boolean, askWording = false): PlannedReport {
  const r = recheckOf(evidence, profile, pr, analysis);
  if (r.state !== "ready") return reportFlowOf(evidence, analysis, retryable, askWording);
  const { final, diagrams, large } = r.recheck.report;
  return {
    state: "done",
    report: { sections: [] } as unknown as DoneReport["report"],
    final,
    reading: { unchecked: [], supported: new Set(final.sections.flatMap((s) => s.items.map((i) => i.id))), weak: new Map(), notes: [], ignored: [], treeQuotes: [] },
    refs: [],
    ...(large !== undefined ? { info: large } : {}),
    carried: diagrams,
  };
}
