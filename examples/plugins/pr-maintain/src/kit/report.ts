// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The change report (design-pr-review-graph.md §6): the reporter's result
 * contract `change-report-v1`, its deterministic validation (§6.5), and the
 * assembled report once the claim check has removed what it could not
 * support (§6.4). The report opens with a summary (the purpose and an
 * overview); its items are conceptual changes, each with the lifecycle of the
 * state it introduces and a before/after table where behavior changes. The
 * contract has no severity, finding or verdict field and refuses unknown
 * properties; judgement words are allowed (§6.5).
 */
import { validateResultShape } from "@graphloom/sdk";
import { assembleBriefing, BRIEFING_PROPERTIES, BRIEFING_REQUIRED, briefingProblems, emptyBriefing, type AreaLabel, type Briefing, type FinalBriefing } from "./briefing.js";
import { CITE_SCHEMA, citeProblem, findFile, type Cite } from "./cites.js";
import { CONCISE_PROPERTIES, CONCISE_REQUIRED, emptyExample, exampleProblems, readFirstProblems, type Example, type ReadFirst, type Term } from "./concise.js";
import type { Fact } from "./detectors.js";
import type { Side } from "./patch.js";
import { ADDRESSED_NOTE, withoutCopies, type CopyCheck } from "./overlap.js";
import { nameCovers, type StateCandidate } from "./statecandidates.js";
import { fileNames, type PullFile } from "./snapshot.js";
import type { Section } from "./template.js";

export const REPORT_SCHEMA = "pr-change-report-v1";
export const MAX_ITEMS_PER_SECTION = 40;
/**
 * A large-mode reporter's items per section: two fewer than the final bound, since the high-level report need not
 * account for every detector fact or cite every file, and assembly adds at most one grouped item of each to a section.
 */
export const MAX_LARGE_REPORTER_ITEMS = MAX_ITEMS_PER_SECTION - 2;
export const MAX_ITEM_CHARS = 600;
export const MAX_REPORT_BYTES = 256 * 1024;
export const MAX_PURPOSE_CHARS = 280;
export const MAX_OVERVIEW_CHARS = 640;
export const MAX_STATE_PER_ITEM = 6;
export const MAX_STEPS_PER_ENTRY = 8;
export const MAX_BEHAVIOR_PER_ITEM = 8;
/** The longest `initial`, `when`, `effect`, `where`, `decision`, `case`, `before` or `after` text of a lifecycle or behavior entry. */
export const MAX_PART_CHARS = 240;
const MAX_NOTES = 10;
export const MAX_NOTE_CHARS = 400;

export type { Cite };

/** Why the change is made: the problem, in the report's own words, from the code, its tests and the linked issue. */
export interface Purpose {
  text: string;
}

export interface Transition {
  when: string;
  effect: string;
  cite: Cite;
}

export interface StateRead {
  where: string;
  decision: string;
  cite: Cite;
}

/** The lifecycle of one new or changed piece of state: a field, counter, flag, cached value or accumulator. */
export interface StateEntry {
  name: string;
  /** "per call", "per request/batch", "per instance", "global", or other text. */
  scope: string;
  initial: string;
  transitions: Transition[];
  reads: StateRead[];
}

/** One case whose behavior the change alters, or deliberately leaves as it was. */
export interface BehaviorRow {
  case: string;
  before: string;
  after: string;
}

export interface ReportItem {
  text: string;
  cites: Cite[];
  /** Detector fact ids this item accounts for. */
  facts: string[];
  /** The lifecycle of every new or changed piece of state this change introduces; empty when none. */
  state: StateEntry[];
  /** Before and after, per case, where the change alters behavior; empty when it does not. */
  behavior: BehaviorRow[];
}

export interface ReporterSection {
  id: string;
  none: boolean;
  items: ReportItem[];
}

export interface ReporterOutput {
  purpose: Purpose;
  /** Two to four sentences on the mechanism of the whole change. */
  overview: string;
  sections: ReporterSection[];
  notes: string[];
  /** One bullet for each new capability (design §6.1). */
  whatsNew: Briefing["whatsNew"];
  /** The data path of each new feature, at most three (design §6.10). */
  features: Briefing["features"];
  /** What the maintainer has to check, in five lists (design §6.1). */
  check: Briefing["check"];
  /** A short label for each area id of a large report. */
  areas: AreaLabel[];
  /** One concrete before/after taken from the pull request, its quotes checked against the diff (design §6.12). */
  example: Example;
  /** The files a reader opens first, at most three, each with a line. */
  readFirst: ReadFirst[];
  /** The project-specific words the first page uses, each explained in one plain sentence for a newcomer. */
  terms: Term[];
}

const text = { type: "string" };
const strict = (required: string[], properties: Record<string, unknown>): Record<string, unknown> => ({ type: "object", additionalProperties: false, required, properties });

/** The reporter's result (`change-report-v1`): every property required, none extra, and no field for a severity, finding or verdict. */
export const CHANGE_REPORT_SCHEMA = strict(["purpose", "overview", ...BRIEFING_REQUIRED, ...CONCISE_REQUIRED, "sections", "notes"], {
  ...BRIEFING_PROPERTIES,
  ...CONCISE_PROPERTIES,
  purpose: strict(["text"], { text }),
  overview: text,
  sections: {
    type: "array",
    items: strict(["id", "none", "items"], {
      id: text,
      none: { type: "boolean" },
      items: {
        type: "array",
        items: strict(["text", "cites", "facts", "state", "behavior"], {
          text,
          cites: { type: "array", items: CITE_SCHEMA },
          facts: { type: "array", items: text },
          state: {
            type: "array",
            items: strict(["name", "scope", "initial", "transitions", "reads"], {
              name: text,
              scope: text,
              initial: text,
              transitions: { type: "array", items: strict(["when", "effect", "cite"], { when: text, effect: text, cite: CITE_SCHEMA }) },
              reads: { type: "array", items: strict(["where", "decision", "cite"], { where: text, decision: text, cite: CITE_SCHEMA }) },
            }),
          },
          behavior: { type: "array", items: strict(["case", "before", "after"], { case: text, before: text, after: text }) },
        }),
      },
    }),
  },
  notes: { type: "array", items: text },
});

export interface ReportContext {
  /** The sections the reporter writes (the template without Measurements). */
  sections: readonly Section[];
  files: readonly PullFile[];
  facts: readonly Fact[];
  /** The check against the pull request's description, which no text of the report repeats (design §6.14); absent when it is empty. */
  copies?: CopyCheck;
  /** The description gives orders to automated reviewers: the report says so in a note, without its words. */
  addressed?: boolean;
  /** State the patches introduce: each must have a lifecycle entry in an item that cites its file. */
  candidates?: readonly StateCandidate[];
  /**
   * Large mode (design §6.9): the report is high level. The reporter need not cite every changed file or list every
   * detector fact (the plugin accounts for what it leaves out, in "other" and as plugin-written fact items), and no state
   * candidate needs a lifecycle entry; every other rule is the standard one.
   */
  large?: boolean;
  /** Large mode: files no agent read as patches (generated, or no patch from GitHub), by path, with what the report says of each. */
  unread?: ReadonlyMap<string, string>;
  /** The pinned base commit, which the claims' quotes are verified against in a large report (design §6.9). */
  base?: string;
  /** Large mode: the ids of the areas, which the reporter labels (design §6.9). */
  areaIds?: readonly string[];
  /** No report checker runs (the intake review without `harnesses.report-checker`): every item stands as the reporter wrote it, unchecked. */
  unchecked?: boolean;
  /** The pull request is stacked on another open one (design §6.12): a change may be marked inherited. */
  stacked?: boolean;
  /** The profile's `report.glossary` (term to meaning): the project's own words, which the first page explains where it uses them. */
  glossary?: Readonly<Record<string, string>>;
}

/** What the deterministic rules judge: a reporter's output, or a final report in its shape (no summary check). */
export type ReportLike = Pick<ReporterOutput, "sections" | "notes"> & Partial<Pick<ReporterOutput, "purpose" | "overview" | "example" | "readFirst" | "terms" | keyof Briefing>>;

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** The section 0.19 and earlier had for what the description says against what the diff does; a report has none now (design §6.14). */
const CLAIMS_SECTION = "claims";

/** A result recorded before the report stopped using the description: its purpose had a source and a quote, and it had the claims section. */
function modern(output: unknown): unknown {
  if (!isObject(output)) return output;
  const purpose = isObject(output.purpose) && typeof output.purpose.text === "string" && "source" in output.purpose ? { text: output.purpose.text } : output.purpose;
  const sections = Array.isArray(output.sections) ? output.sections.filter((s) => !(isObject(s) && s.id === CLAIMS_SECTION)) : output.sections;
  return { ...output, purpose, sections };
}

/** The reporter's output as typed data, or what the contract refuses in it. */
export function parseReporterOutput(raw: unknown): { output: ReporterOutput } | { problems: string[] } {
  const output = modern(raw);
  const shape = validateResultShape(output, CHANGE_REPORT_SCHEMA as unknown as Record<string, unknown>);
  if (shape.length > 0) return { problems: shape.slice(0, 20) };
  return { output: output as ReporterOutput };
}

/** Every deterministic problem with `report` (§6.5), each naming where. Empty when it passes. `final` skips what only the reporter's own result owes: the summary, cite ranges and the state candidates. */
export function reportProblems(report: ReportLike, ctx: ReportContext, opts: { final?: boolean; summary?: boolean } = {}): string[] {
  const problems: string[] = [];
  const final = opts.final === true;
  const maxItems = ctx.large === true && !final ? MAX_LARGE_REPORTER_ITEMS : MAX_ITEMS_PER_SECTION;
  const maxBytes = MAX_REPORT_BYTES;
  // `summary: false` skips the summary rules (the final report has none of its own to check).
  if (!final && opts.summary !== false) {
    summaryProblems(report, problems);
    // The concise report (design §6.12): the example's quotes against the diff, and the files to read first.
    if (report.example !== undefined) exampleProblems(report.example, ctx.files, problems);
    if (report.readFirst !== undefined) readFirstProblems(report.readFirst, ctx.files, problems);
    // How the first page is told (its words, its lengths, the problem first) is wording.ts's: a reason to ask once, never to stop.
  }
  // The briefing fields (design §6.1): bounds, stage and flow ids, citations.
  if (report.whatsNew !== undefined && report.features !== undefined && report.check !== undefined && report.areas !== undefined) {
    problems.push(...briefingProblems({ whatsNew: report.whatsNew, features: report.features, check: report.check, areas: report.areas }, { files: ctx.files, large: ctx.large, areaIds: ctx.areaIds, stacked: ctx.stacked }, final));
  }
  const known = new Map(ctx.sections.map((s) => [s.id, s]));
  const seen = new Set<string>();
  for (const s of report.sections) {
    if (!known.has(s.id)) problems.push(`section ${JSON.stringify(s.id)} is not in the template (the sections are ${ctx.sections.map((x) => x.id).join(", ")})`);
    else if (seen.has(s.id)) problems.push(`section ${s.id} appears twice`);
    seen.add(s.id);
  }
  for (const s of ctx.sections) if (!seen.has(s.id)) problems.push(`section ${s.id} is missing: give it items, or "none": true`);
  const factById = new Map(ctx.facts.map((f) => [f.id, f]));
  const cited = new Set<string>();
  const accounted = new Set<string>();
  const stateNames: Array<{ path: string; name: string }> = [];
  let bytes = 0;
  for (const s of report.sections) {
    bytes += Buffer.byteLength(JSON.stringify(s), "utf8");
    if (s.none && s.items.length > 0) problems.push(`section ${s.id} says none but lists ${s.items.length} item(s)`);
    if (!s.none && s.items.length === 0) problems.push(`section ${s.id} has no items and does not say "none": true`);
    if (s.items.length > maxItems) problems.push(`section ${s.id} has ${s.items.length} items, more than ${maxItems}`);
    if (s.none && (ctx.large !== true || final)) {
      const routed = ctx.facts.filter((f) => f.section === s.id);
      if (routed.length > 0) problems.push(`section ${s.id} says none, but detector fact(s) ${routed.slice(0, 5).map((f) => f.id).join(", ")} route to it`);
    }
    s.items.forEach((item, i) => {
      const at = `${s.id} item ${i + 1}`;
      if (item.text.trim() === "") problems.push(`${at}: the text is empty`);
      if (item.cites.length === 0) problems.push(`${at}: it cites nothing; every item cites the diff`);
      for (const c of item.cites) citeProblem(c, ctx.files, at, problems, !final);
      for (const c of item.cites) {
        const f = findFile(ctx.files, c.path);
        if (f !== undefined) cited.add(c.path);
      }
      for (const id of item.facts) {
        const fact = factById.get(id);
        if (fact === undefined) problems.push(`${at}: fact ${JSON.stringify(id)} does not exist`);
        else if (fact.section !== s.id) problems.push(`${at}: fact ${id} belongs to section ${fact.section}, not ${s.id}`);
        else if (known.has(s.id)) accounted.add(id);
      }
      partProblems(item, ctx.files, at, problems);
      for (const e of item.state) for (const c of item.cites) stateNames.push({ path: c.path, name: e.name });
    });
  }
  if (bytes > maxBytes) problems.push(`the report is ${bytes} bytes, more than ${maxBytes}`);
  const uncited = ctx.files.flatMap((f) => fileNames(f)).filter((n) => !cited.has(n));
  if (uncited.length > 0 && (ctx.large !== true || final)) problems.push(`changed file(s) no item cites: ${uncited.slice(0, 10).join(", ")}${uncited.length > 10 ? `, and ${uncited.length - 10} more` : ""}; put each in a section, or in "other"`);
  const unaccounted = ctx.facts.filter((f) => known.has(f.section) && !accounted.has(f.id));
  if (unaccounted.length > 0 && (ctx.large !== true || final)) {
    problems.push(`detector fact(s) no item of their section lists: ${unaccounted.slice(0, 8).map((f) => `${f.id} (${f.section}: ${f.text})`).join("; ")}${unaccounted.length > 8 ? `; and ${unaccounted.length - 8} more` : ""}`);
  }
  if (!final) {
    const missing = (ctx.candidates ?? []).filter((c) => !stateNames.some((s) => (s.path === c.path || findFile(ctx.files, s.path) === findFile(ctx.files, c.path)) && nameCovers(s.name, c.name)));
    if (missing.length > 0) {
      problems.push(
        `state the patch introduces has no lifecycle entry: ${missing.slice(0, 6).map((c) => `${c.name} (${c.path}:${c.line}, ${c.kind === "field" ? "a new field" : `declared, then changed at line ${c.mutatedAt}`})`).join("; ")}${missing.length > 6 ? `; and ${missing.length - 6} more` : ""}; add a "state" entry named for each to the item that cites its file (a name that is not real state still needs its entry, saying so in "initial")`,
      );
    }
  }
  if (report.notes.length > MAX_NOTES + (final && ctx.addressed === true ? 1 : 0)) problems.push(`notes has ${report.notes.length} entries, more than ${MAX_NOTES}`);
  return problems;
}

/** Every text of a report beyond the summary, the example and the files to read, joined: where the terms of the appendix are used. */
export function restOf(r: ReportLike): string {
  const check = r.check === undefined ? [] : Object.values(r.check).flatMap((l) => l.map((b) => b.text));
  const items = (r.sections ?? []).flatMap((s) => (s.items ?? []).flatMap((i) => [i.text, ...(i.behavior ?? []).flatMap((b) => [b.case, b.before, b.after]), ...(i.state ?? []).flatMap((e) => [e.name, e.initial, ...(e.transitions ?? []).flatMap((t) => [t.when, t.effect]), ...(e.reads ?? []).flatMap((x) => [x.where, x.decision])])]));
  return [...(r.whatsNew ?? []).flatMap((w) => [w.title, w.overview, w.text]), ...(r.features ?? []).flatMap((f) => [f.name, f.summary, ...f.stages.map((x) => x.label), ...f.flows.map((x) => x.label)]), ...check, ...items].join("\n");
}

/** The summary's rules: a purpose and an overview, neither empty; their lengths and words are `wording.ts`'s. */
export function summaryProblems(report: Partial<Pick<ReporterOutput, "purpose" | "overview">>, problems: string[]): void {
  if (report.purpose === undefined) problems.push("the purpose is missing");
  else if (report.purpose.text.trim() === "") problems.push("the purpose text is empty");
  const o = report.overview;
  if (o === undefined || o.trim() === "") problems.push("the overview is missing or empty");
}

const needed = (value: string, at: string, what: string, problems: string[]): void => {
  if (value.trim() === "") problems.push(`${at}: ${what} is empty`);
};

/** Lifecycle and before/after rules for one item: counts, no empty text, and every lifecycle citation inside the diff. */
export function partProblems(item: ReportItem, files: readonly PullFile[], at: string, problems: string[]): void {
  if (item.state.length > MAX_STATE_PER_ITEM) problems.push(`${at}: ${item.state.length} state entries, more than ${MAX_STATE_PER_ITEM}`);
  const names = new Set<string>();
  item.state.forEach((e, si) => {
    const here = `${at} state ${si + 1}`;
    needed(e.name, here, "the name", problems);
    if (e.name.length > 120) problems.push(`${here}: the name is ${e.name.length} characters, more than 120`);
    needed(e.scope, here, "the scope", problems);
    needed(e.initial, here, "the initial value", problems);
    if (names.has(e.name)) problems.push(`${here}: ${JSON.stringify(e.name)} appears twice in this item`);
    names.add(e.name);
    if (e.transitions.length + e.reads.length === 0) problems.push(`${here}: no transitions and no reads; say when it changes and where it is read`);
    if (e.transitions.length > MAX_STEPS_PER_ENTRY) problems.push(`${here}: ${e.transitions.length} transitions, more than ${MAX_STEPS_PER_ENTRY}`);
    if (e.reads.length > MAX_STEPS_PER_ENTRY) problems.push(`${here}: ${e.reads.length} reads, more than ${MAX_STEPS_PER_ENTRY}`);
    e.transitions.forEach((t, i) => {
      const where = `${here} transition ${i + 1}`;
      needed(t.when, where, "when", problems);
      needed(t.effect, where, "effect", problems);
      citeProblem(t.cite, files, where, problems, true);
    });
    e.reads.forEach((r, i) => {
      const where = `${here} read ${i + 1}`;
      needed(r.where, where, "where", problems);
      needed(r.decision, where, "decision", problems);
      citeProblem(r.cite, files, where, problems, true);
    });
  });
  if (item.behavior.length > MAX_BEHAVIOR_PER_ITEM) problems.push(`${at}: ${item.behavior.length} behavior rows, more than ${MAX_BEHAVIOR_PER_ITEM}`);
  item.behavior.forEach((b, i) => {
    const where = `${at} behavior ${i + 1}`;
    needed(b.case, where, "the case", problems);
    needed(b.before, where, "before", problems);
    needed(b.after, where, "after", problems);
  });
}

export interface FinalItem extends ReportItem {
  id: string;
  /** Plugin-written, not the reporter's: exempt from the claim check. */
  auto?: "coverage" | "fact";
}

export interface FinalSection {
  id: string;
  title: string;
  none: boolean;
  items: FinalItem[];
}

export interface RemovedItem {
  id: string;
  section: string;
  text: string;
  cites: Cite[];
  reason: string;
}

/** A part of the report the claim check could not support, dropped while its item stays. */
export interface RemovedPart {
  /** The claim-check id: `purpose`, `overview`, `R3.s1` (a state entry, whole), `R3.b2` (a behavior row), `W2` (a what's-new bullet), `F1`, `F1.s2`, `F1.f3` (a feature, a stage, a flow), `C.risks.1` (a check entry). */
  id: string;
  kind: "purpose" | "overview" | "state" | "behavior" | "whatsNew" | "feature" | "stage" | "flow" | "check";
  /** The item it belonged to; empty for the summary. */
  item: string;
  /** What was dropped, in a few words: the entry's name or the row's case. */
  label: string;
  reason: string;
}

export interface FinalSummary {
  /** Null when the claim check removed it. */
  purpose: Purpose | null;
  overview: string | null;
  /** The example, as the reporter wrote it and the diff confirmed; `kind: "none"` when there is none (a report written before the concise report has none). */
  example: Example;
  /** The terms the first page explains (a report written before the newcomer rules has none). */
  terms: Term[];
}

export interface FinalReport {
  summary: FinalSummary;
  sections: FinalSection[];
  notes: string[];
  removed: RemovedItem[];
  removedParts: RemovedPart[];
  /** The briefing fields the claim check left standing (design §6.1). */
  briefing: FinalBriefing;
  /** The files to read first (design §6.12). */
  readFirst: ReadFirst[];
}

/** The ids the report's items carry: `R1…` over the sections in template order. */
export function numbered(report: Pick<ReporterOutput, "sections">, ctx: Pick<ReportContext, "sections">): Array<{ id: string; section: string; item: ReportItem }> {
  const out: Array<{ id: string; section: string; item: ReportItem }> = [];
  let n = 0;
  for (const def of ctx.sections) {
    const s = report.sections.find((x) => x.id === def.id);
    for (const item of s?.items ?? []) {
      n += 1;
      out.push({ id: `R${n}`, section: def.id, item });
    }
  }
  return out;
}

/** The claim-check ids of an item's state entries and their transitions and reads: `R3.s1`, `R3.s1.t2`, `R3.s1.r1`. */
export const stateId = (item: string, entry: number): string => `${item}.s${entry + 1}`;
export const transitionId = (item: string, entry: number, n: number): string => `${stateId(item, entry)}.t${n + 1}`;
export const readId = (item: string, entry: number, n: number): string => `${stateId(item, entry)}.r${n + 1}`;
export const behaviorId = (item: string, row: number): string => `${item}.b${row + 1}`;

/** Why a summary text is missing when the claim check did not remove it. */
export const REPEATED = "it only repeated the pull request's description";

/** The fields of an assembled report that hold code, a place or an id. */
const PLACES: ReadonlySet<string> = new Set(["path", "side", "symbol", "id", "kind", "item", "section", "facts", "auto", "cites", "cite"]);

/**
 * The report as it stands once `removed` (claim-check id to reason) is dropped:
 * an item the check could not support leaves; a state entry (with any weak
 * transition or read, since half a lifecycle would mislead) or a behavior row
 * leaves while its item stays, recorded in `removedParts`; a purpose or an
 * overview it could not support is null. Every file that became uncited is
 * listed in `other` as "changed (+a −d lines); not summarised", and a
 * detector fact left without an item gets a plugin-written one, so coverage
 * holds without trusting a model (§6.4).
 */
export function assembleReport(report: Pick<ReporterOutput, "sections" | "notes"> & Partial<Pick<ReporterOutput, "purpose" | "overview" | "example" | "readFirst" | "terms" | keyof Briefing>>, removed: ReadonlyMap<string, string>, ctx: ReportContext): FinalReport {
  const items = numbered(report, ctx);
  const gone: RemovedItem[] = [];
  const parts: RemovedPart[] = [];
  const bySection = new Map<string, FinalItem[]>(ctx.sections.map((s) => [s.id, []]));
  for (const { id, section, item } of items) {
    const reason = removed.get(id);
    if (reason !== undefined) {
      gone.push({ id, section, text: item.text, cites: item.cites, reason });
      continue;
    }
    const state: StateEntry[] = [];
    item.state.forEach((e, si) => {
      const ids = [stateId(id, si), ...e.transitions.map((_, n) => transitionId(id, si, n)), ...e.reads.map((_, n) => readId(id, si, n))];
      const weak = ids.find((x) => removed.has(x));
      if (weak === undefined) state.push(e);
      else parts.push({ id: weak, kind: "state", item: id, label: e.name, reason: removed.get(weak)! });
    });
    const behavior: BehaviorRow[] = [];
    item.behavior.forEach((b, bi) => {
      const reason = removed.get(behaviorId(id, bi));
      if (reason === undefined) behavior.push(b);
      else parts.push({ id: behaviorId(id, bi), kind: "behavior", item: id, label: b.case, reason });
    });
    bySection.get(section)!.push({ id, ...item, state, behavior });
  }
  // A summary text that is empty here was dropped whole: every sentence of it repeated the description (wording.ts).
  const dropped = (id: string, text: string | undefined): string | undefined => removed.get(id) ?? (text !== undefined && text.trim() === "" ? REPEATED : undefined);
  const purposeReason = dropped("purpose", report.purpose?.text);
  const overviewReason = dropped("overview", report.overview);
  if (purposeReason !== undefined) parts.push({ id: "purpose", kind: "purpose", item: "", label: report.purpose?.text ?? "", reason: purposeReason });
  if (overviewReason !== undefined) parts.push({ id: "overview", kind: "overview", item: "", label: report.overview ?? "", reason: overviewReason });
  const brief = assembleBriefing({ ...emptyBriefing(), ...(report.whatsNew !== undefined ? { whatsNew: report.whatsNew } : {}), ...(report.features !== undefined ? { features: report.features } : {}), ...(report.check !== undefined ? { check: report.check } : {}), ...(report.areas !== undefined ? { areas: report.areas } : {}) }, removed);
  parts.push(...brief.parts);
  let next = items.length;
  const cited = new Set(ctx.sections.flatMap((s) => bySection.get(s.id)!.flatMap((i) => i.cites.map((c) => c.path))));
  const accounted = new Set(ctx.sections.flatMap((s) => bySection.get(s.id)!.flatMap((i) => i.facts)));
  /**
   * Appends plugin-written items to a section. Past the section's bound they are grouped, several to an item,
   * so assembly never produces a report the deterministic rules would refuse.
   */
  const place = (section: string, autos: Array<Omit<FinalItem, "id">>, label: string, reserve = 0): void => {
    const target = bySection.get(section)!;
    const limit = MAX_ITEMS_PER_SECTION;
    const maxChars = MAX_ITEM_CHARS;
    const room = limit - target.length - reserve;
    if (autos.length <= room) {
      for (const a of autos) {
        next += 1;
        target.push({ id: `R${next}`, ...a });
      }
      return;
    }
    const size = Math.ceil(autos.length / Math.max(1, room));
    for (let i = 0; i < autos.length; i += size) {
      const chunk = autos.slice(i, i + size);
      // Whole entries, as many as the bound holds; the rest are counted (each is still cited by this item).
      const join = (n: number): string => `${label === "" ? "" : `${label}: `}${chunk.slice(0, n).map((a) => a.text).join("; ")}${n < chunk.length ? `; and ${chunk.length - n} more, cited here` : ""}`;
      let shown = chunk.length;
      while (shown > 1 && join(shown).length > maxChars) shown -= 1;
      next += 1;
      target.push({
        id: `R${next}`,
        text: join(shown),
        cites: chunk.flatMap((a) => a.cites),
        facts: chunk.flatMap((a) => a.facts),
        state: [],
        behavior: [],
        auto: chunk[0]!.auto!,
      });
    }
  };
  const factItems = new Map<string, Array<Omit<FinalItem, "id">>>();
  for (const fact of ctx.facts) {
    if (accounted.has(fact.id) || !bySection.has(fact.section)) continue;
    const whole = fact.line < 1;
    const list = factItems.get(fact.section) ?? [];
    list.push({
      text: ctx.unread?.has(fact.path) === true ? `Detected: ${fact.text}. ${ctx.unread.get(fact.path)}.` : `Detected: ${fact.text}. ${ctx.large === true ? "No item of the high-level report lists it (or its item was removed by the claim check)." : "The reported item for it was removed by the claim check."}`,
      cites: [{ path: fact.path, side: fact.side, start: whole ? 0 : fact.line, end: whole ? 0 : fact.line, symbol: "" }],
      facts: [fact.id],
      state: [],
      behavior: [],
      auto: "fact",
    });
    factItems.set(fact.section, list);
    // A file no agent read keeps its own entry in "other" (design §6.9), whatever a detector fact made of it.
    if (ctx.unread?.has(fact.path) !== true) cited.add(fact.path);
  }
  // The facts placed in "other" leave one slot for the files' item that follows them there, so a full section (a
  // large report may fill one to MAX_LARGE_REPORTER_ITEMS) still ends within the bound.
  for (const [section, list] of factItems) place(section, list, "", section === "other" && bySection.has("other") ? 1 : 0);
  if (bySection.has("other")) {
    const uncovered: Array<Omit<FinalItem, "id">> = [];
    for (const file of ctx.files) {
      const names = fileNames(file);
      if (names.every((n) => cited.has(n))) continue;
      uncovered.push({
        text: `${file.path} changed (+${file.additions} −${file.deletions} lines); ${ctx.unread?.get(file.path) ?? "not summarised"}`,
        cites: names.map((n) => ({ path: n, side: (n === file.path && file.status !== "removed" ? "head" : "base") as Side, start: 0, end: 0, symbol: "" })),
        facts: [],
        state: [],
        behavior: [],
        auto: "coverage",
      });
      for (const n of names) cited.add(n);
    }
    place("other", uncovered, "Changed, not summarised");
  }
  return {
    summary: { purpose: purposeReason === undefined ? (report.purpose ?? null) : null, overview: overviewReason === undefined ? (report.overview ?? null) : null, example: report.example ?? emptyExample(), terms: report.terms ?? [] },
    sections: ctx.sections.map((s) => ({ id: s.id, title: s.title, none: bySection.get(s.id)!.length === 0, items: bySection.get(s.id)! })),
    notes: [...report.notes, ...(ctx.addressed === true && !report.notes.includes(ADDRESSED_NOTE) ? [ADDRESSED_NOTE] : [])],
    // The claim check's own words are held to the same rule as the reporter's.
    removed: ctx.copies === undefined ? gone : withoutCopies(gone, ctx.copies, PLACES, REPEATED),
    removedParts: ctx.copies === undefined ? parts : withoutCopies(parts, ctx.copies, PLACES, REPEATED),
    briefing: brief.briefing,
    readFirst: report.readFirst ?? [],
  };
}

/** A final report in the reporter's shape (without its summary), so the same deterministic rules judge it. */
export function asReporterOutput(final: FinalReport): Pick<ReporterOutput, "sections" | "notes" | keyof Briefing> {
  return {
    whatsNew: final.briefing.whatsNew,
    features: final.briefing.features.map(({ name, summary, stages, flows }) => ({ name, summary, stages, flows })),
    check: final.briefing.check,
    areas: final.briefing.areas,
    sections: final.sections.map((s) => ({ id: s.id, none: s.none, items: s.items.map(({ text, cites, facts, state, behavior }) => ({ text, cites, facts, state, behavior })) })),
    notes: final.notes,
  };
}

/** The lines a cite names, resolved from the file's patch when it gives none: a symbol to the lines that mention it, a whole file to its changed lines. */
export function citedLines(c: Cite, files: readonly PullFile[]): { start: number; end: number; side: Side } | undefined {
  if (c.start >= 1 && c.end >= c.start) return { start: c.start, end: c.end, side: c.side };
  const file = findFile(files, c.path);
  if (file === undefined || file.parsed.lines.length === 0) return undefined;
  const number = (l: PullFile["parsed"]["lines"][number], side: Side): number | undefined => (side === "head" ? (l.kind === "del" ? undefined : l.line) : l.kind === "del" ? l.line : l.baseLine);
  /** The range on `side`, with that side named: a resolved range keeps the tree its numbers belong to. */
  const range = (pool: PullFile["parsed"]["lines"], side: Side): { start: number; end: number; side: Side } | undefined => {
    const ns = pool.map((l) => number(l, side)).filter((n): n is number => n !== undefined);
    return ns.length === 0 ? undefined : { start: Math.min(...ns), end: Math.max(...ns), side };
  };
  const lines = file.parsed.lines;
  if (c.symbol !== "") {
    const named = range(lines.filter((l) => l.text.includes(c.symbol)), c.side);
    if (named !== undefined) return named;
  }
  const other: Side = c.side === "head" ? "base" : "head";
  const changed = lines.filter((l) => l.kind !== "ctx");
  return range(changed, c.side) ?? range(changed, other) ?? range(lines, c.side);
}

/**
 * `path:3-9`, `path:7` (and `(base)` for the base side). With `files`, a cite that names no lines is resolved
 * from the patch, so every citation of a file with patch text reads as `path:line`; a file with none reads as `path`.
 * Without them, a symbol shows as `#symbol`.
 */
export function citeLabel(c: Cite, files?: readonly PullFile[]): string {
  const at = files !== undefined ? citedLines(c, files) : c.start >= 1 && c.end >= c.start ? { start: c.start, end: c.end, side: c.side } : undefined;
  const lines = at === undefined ? "" : at.start === at.end ? `:${at.start}` : `:${at.start}-${at.end}`;
  const symbol = files === undefined && at === undefined && c.symbol !== "" ? ` #${c.symbol}` : "";
  return `${c.path}${lines}${(at?.side ?? c.side) === "base" ? " (base)" : ""}${symbol}`;
}

export interface ReportHeader {
  owner: string;
  repo: string;
  number: number;
  head: string;
  base?: string;
  title: string;
  files: readonly PullFile[];
  commits: number;
  checks: ReadonlyArray<{ status: string | null; conclusion: string | null }>;
}

/** The checks' tally for the report's first line. */
export function describeChecks(checks: ReportHeader["checks"]): string {
  if (checks.length === 0) return "none reported";
  const passed = checks.filter((c) => c.status === "completed" && (c.conclusion === "success" || c.conclusion === "neutral" || c.conclusion === "skipped")).length;
  const failed = checks.filter((c) => c.status === "completed" && !["success", "neutral", "skipped"].includes(c.conclusion ?? "")).length;
  const pending = checks.length - passed - failed;
  return [`${passed} passed`, ...(failed > 0 ? [`${failed} failed`] : []), ...(pending > 0 ? [`${pending} pending`] : [])].join(", ");
}

const oneLine = (s: string): string => s.replace(/\s*\n\s*/g, " ").trim();
const cell = (s: string): string => oneLine(s).replace(/\|/g, "\\|");
const why = (id: string, removedParts: readonly RemovedPart[]): string => {
  const reason = oneLine(removedParts.find((x) => x.id === id)?.reason ?? "");
  return reason === REPEATED ? reason : `the claim check could not support it${reason === "" ? "" : ` (${reason})`}`;
};

/** The problem the change solves, as the briefing states it. */
export function purposeLine(summary: Pick<FinalSummary, "purpose">, removedParts: readonly RemovedPart[]): string {
  return summary.purpose === null ? `**The problem:** not given: ${why("purpose", removedParts)}.` : `**The problem:** ${oneLine(summary.purpose.text)}`;
}

/** What the change does, as the briefing states it. */
export function overviewLine(summary: Pick<FinalSummary, "overview">, removedParts: readonly RemovedPart[]): string {
  return summary.overview === null ? `**What the change does:** not given: ${why("overview", removedParts)}.` : `**What the change does:** ${oneLine(summary.overview)}`;
}

/** An item's lifecycle block, behavior table and removed-part notes, indented under its line. */
function itemDetail(i: FinalItem, files: readonly PullFile[], removedParts: readonly RemovedPart[]): string[] {
  const out: string[] = [];
  for (const e of i.state) {
    out.push(`  - State \`${e.name}\` (${oneLine(e.scope)}); starts: ${oneLine(e.initial)}`);
    for (const t of e.transitions) out.push(`    - when ${oneLine(t.when)} → ${oneLine(t.effect)} (${citeLabel(t.cite, files)})`);
    for (const r of e.reads) out.push(`    - read ${oneLine(r.where)}: ${oneLine(r.decision)} (${citeLabel(r.cite, files)})`);
  }
  if (i.behavior.length > 0) {
    out.push("  - Behavior:", "", "    | Case | Before | After |", "    |---|---|---|", ...i.behavior.map((b) => `    | ${cell(b.case)} | ${cell(b.before)} | ${cell(b.after)} |`), "");
  }
  for (const p of removedParts.filter((x) => x.item === i.id)) {
    out.push(`  - Removed by the claim check: ${p.kind === "state" ? `the lifecycle of \`${p.label}\`` : `the before/after row "${oneLine(p.label)}"`} (${oneLine(p.reason)}).`);
  }
  return out;
}

const REMOVED_NOUN: Record<RemovedPart["kind"], string> = { purpose: "Purpose", overview: "Overview", state: "Lifecycle", behavior: "Behavior row", whatsNew: "What's-new bullet", feature: "Feature", stage: "Feature stage", flow: "Feature flow", check: "Check entry" };

/** The Report part of the appendix of `review.md` (design §6.6): every change item, with its lifecycles and tables. */
export function renderReport(final: FinalReport, header: ReportHeader): string {
  const added = header.files.reduce((n, f) => n + f.additions, 0);
  const deleted = header.files.reduce((n, f) => n + f.deletions, 0);
  const lines = [
    "# Report",
    `${header.files.length} files, +${added} −${deleted}. Commits: ${header.commits}. GitHub checks at head: ${describeChecks(header.checks)}.`,
    "",
  ];
  for (const s of final.sections) {
    if (s.id === "measurements") continue;
    lines.push(`## ${s.title}`);
    if (s.items.length === 0) lines.push("- None");
    for (const i of s.items) {
      const where = i.cites.map((c) => citeLabel(c, header.files)).join(", ");
      lines.push(`- ${i.id}. ${oneLine(i.text)} — ${where}${i.facts.length > 0 ? ` [${i.facts.join(", ")}]` : ""}`);
      lines.push(...itemDetail(i, header.files, final.removedParts));
    }
    lines.push("");
  }
  const dropped = final.removedParts.filter((x) => x.kind !== "state" && x.kind !== "behavior" && x.kind !== "purpose" && x.kind !== "overview");
  if (dropped.length > 0) {
    lines.push("## Removed by the claim check", ...dropped.map((p) => `- ${REMOVED_NOUN[p.kind]} \`${p.id}\` ${oneLine(p.label)}: ${oneLine(p.reason)}`), "");
  }
  lines.push(`Notes: ${final.notes.length === 0 ? "none" : final.notes.map(oneLine).join(" | ")}`, "");
  return lines.join("\n");
}
