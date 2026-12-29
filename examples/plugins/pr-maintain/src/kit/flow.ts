// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Where the report stands (design §6.4), read from the evidence alone: the
 * reporter writes, deterministic validation corrects (at most
 * MAX_REPORT_CORRECTIONS times, then the supervisor), a checker on another
 * harness judges every item, the reporter revises once what was not
 * supported, and what is still not supported leaves the report.
 */
import type { EnvironmentCommand, EvidenceRecord } from "@graphloom/sdk";
import { readTreeQuotes, treeQuotePlan, type TreeQuotePlan } from "./treequotes.js";
import { CHECK_LISTS, emptyCheck, STAGE_KINDS, type Bullet, type Check, type Feature, type StageKind } from "./briefing.js";
import { CLAIM_CHECK_SCHEMA_NAME, claimTargets, readClaimCheck, type ClaimReading, type ClaimTarget } from "./claims.js";
import { COMMAND, MAX_CHECK_RETRIES, MAX_REPORT_CORRECTIONS, MAX_WORDING_CORRECTIONS } from "./constants.js";
import { agentRuns, commandRuns, reportText, succeeded, type AgentRun, type CommandRun } from "./evidence.js";
import type { PullFile } from "./snapshot.js";
import type { LargeInfo } from "./large.js";
import type { Cite } from "./cites.js";
import { emptyCite, EXAMPLE_KINDS, type Example } from "./concise.js";
import { repairReporterOutput } from "./repair.js";
import { settleWording, wordingProblems } from "./wording.js";
import { assembleReport, asReporterOutput, numbered, parseReporterOutput, reportProblems, type BehaviorRow, type FinalReport, type ReportContext, type ReportItem, type ReporterOutput, type StateEntry } from "./report.js";

export const REPORTER_SCHEMA_NAME = "change-report-v1";
/**
 * The same shape, asked again after the claim check (design §6.4 step 4). A second name, so the evidence
 * itself says which result is the revision: the controller keeps only the latest review evidence for a
 * validator, so an earlier claim check cannot be what tells a revision from a correction.
 */
export const REVISION_SCHEMA_NAME = "change-report-revision-v1";

export type ReportFlow =
  | { state: "reporter"; kind: "first" | "correction" | "revision"; feedback: string[]; schema: string }
  | { state: "verify"; commands: EnvironmentCommand[] }
  | { state: "checker"; report: ReporterOutput; retry: boolean }
  | { state: "supervise"; reason: string; refs: string[] }
  | { state: "done"; report: ReporterOutput; final: FinalReport; reading: ClaimReading; refs: string[]; /** Large mode: the areas and the files without a patch (design §6.9). */ info?: LargeInfo };

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * What can be read of a result the contract refused (an extra property, a
 * missing one), so one correction can name every problem at once: the
 * contract's own and the deterministic ones in what is readable.
 */
function salvage(output: unknown): ReporterOutput | undefined {
  if (!isObject(output) || !Array.isArray(output.sections)) return undefined;
  const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  const string = (v: unknown): string => (typeof v === "string" ? v : "");
  const int = (v: unknown): number => (typeof v === "number" && Number.isInteger(v) ? v : 0);
  const cite = (c: unknown): Cite[] => (isObject(c) && typeof c.path === "string" ? [{ path: c.path, side: c.side === "base" ? "base" : "head", start: int(c.start), end: int(c.end), symbol: string(c.symbol) }] : []);
  const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
  const entry = (e: unknown): StateEntry[] =>
    isObject(e) && typeof e.name === "string"
      ? [
          {
            name: e.name,
            scope: string(e.scope),
            initial: string(e.initial),
            transitions: list(e.transitions).flatMap((t) => (isObject(t) ? cite(t.cite).map((c) => ({ when: string(t.when), effect: string(t.effect), cite: c })) : [])),
            reads: list(e.reads).flatMap((r) => (isObject(r) ? cite(r.cite).map((c) => ({ where: string(r.where), decision: string(r.decision), cite: c })) : [])),
          },
        ]
      : [];
  const row = (b: unknown): BehaviorRow[] => (isObject(b) ? [{ case: string(b.case), before: string(b.before), after: string(b.after) }] : []);
  const item = (i: unknown): ReportItem[] =>
    isObject(i) && typeof i.text === "string" && Array.isArray(i.cites) ? [{ text: i.text, cites: i.cites.flatMap(cite), facts: strings(i.facts), state: list(i.state).flatMap(entry), behavior: list(i.behavior).flatMap(row) }] : [];
  const p = isObject(output.purpose) ? output.purpose : {};
  const bullets = (v: unknown): Bullet[] => list(v).flatMap((b) => (isObject(b) && typeof b.text === "string" && Array.isArray(b.cites) ? [{ text: b.text, cites: b.cites.flatMap(cite) }] : []));
  const kind = (v: unknown): StageKind => ((STAGE_KINDS as readonly string[]).includes(v as string) ? (v as StageKind) : "process");
  const features: Feature[] = list(output.features).flatMap((f) =>
    isObject(f) && typeof f.name === "string"
      ? [
          {
            name: f.name,
            summary: string(f.summary),
            stages: list(f.stages).flatMap((s) => (isObject(s) && typeof s.id === "string" ? cite(s.cite).map((c) => ({ id: s.id as string, label: string(s.label), kind: kind(s.kind), cite: c })) : [])),
            flows: list(f.flows).flatMap((fl) => (isObject(fl) && typeof fl.from === "string" && typeof fl.to === "string" ? cite(fl.cite).map((c) => ({ from: fl.from as string, to: fl.to as string, label: string(fl.label), cite: c })) : [])),
          },
        ]
      : [],
  );
  const check: Check = emptyCheck();
  const rawCheck = isObject(output.check) ? output.check : {};
  for (const l of CHECK_LISTS) check[l] = bullets(rawCheck[l]);
  const exampleKind = (v: unknown): Example["kind"] => ((EXAMPLE_KINDS as readonly string[]).includes(v as string) ? (v as Example["kind"]) : "none");
  const example = (v: unknown): Example => {
    const e = isObject(v) ? v : {};
    return { kind: exampleKind(e.kind), label: string(e.label), request: string(e.request), beforeResult: string(e.beforeResult), result: string(e.result), input: string(e.input), before: string(e.before), after: string(e.after), cite: cite(e.cite)[0] ?? emptyCite(), beforeCite: cite(e.beforeCite)[0] ?? emptyCite() };
  };
  const areas = list(output.areas).flatMap((a) => (isObject(a) && typeof a.id === "string" ? [{ id: a.id, label: string(a.label) }] : []));
  return {
    whatsNew: list(output.whatsNew).flatMap((b) =>
      isObject(b) && typeof b.text === "string" && Array.isArray(b.cites) ? [{ text: b.text, cites: b.cites.flatMap(cite), title: string(b.title), overview: string(b.overview), inherited: b.inherited === true, coreFiles: strings(b.coreFiles), feature: string(b.feature) }] : [],
    ),
    features,
    check,
    areas,
    purpose: { text: string(p.text) },
    overview: string(output.overview),
    example: example(output.example),
    readFirst: list(output.readFirst).flatMap((r) => (isObject(r) && typeof r.path === "string" ? [{ path: r.path, why: string(r.why) }] : [])),
    terms: list(output.terms).flatMap((t) => (isObject(t) && typeof t.term === "string" ? [{ term: t.term, meaning: string(t.meaning) }] : [])),
    sections: output.sections.flatMap((s) => (isObject(s) && typeof s.id === "string" && Array.isArray(s.items) ? [{ id: s.id, none: s.none === true, items: s.items.flatMap(item) }] : [])),
    notes: strings(output.notes),
  };
}

/** What a reporter run gives: a valid result (its wording settled, with what was wrong with it), the problems with it, or nothing (its job did not complete). */
export function reporterResult(run: AgentRun, ctx: ReportContext, check: (output: ReporterOutput) => string[] = (o) => reportProblems(o, ctx)): { output: ReporterOutput; wording: string[] } | { problems: string[] } | undefined {
  if (run.status !== "completed") return undefined;
  if (run.contract?.status === "invalid") {
    const readable = salvage(run.output);
    return { problems: [...run.contract.problems, ...(readable !== undefined ? check(readable) : [])].slice(0, 30) };
  }
  const parsed = parseReporterOutput(run.output);
  if ("problems" in parsed) return parsed;
  // What code can repair whole is repaired before the result is judged, so it is not sent back for a model call.
  const output = repairReporterOutput(parsed.output, ctx).output;
  const problems = check(output);
  if (problems.length > 0) return { problems: [...problems, ...wordingProblems(output, ctx)] };
  return { output: settleWording(output, ctx), wording: wordingProblems(output, ctx) };
}

/** The items of a report with their `R<n>` ids, for the checker. */
export function itemsOf(report: ReporterOutput, ctx: Pick<ReportContext, "sections">): Array<{ id: string; section: string; item: ReporterOutput["sections"][number]["items"][number] }> {
  return numbered(report, ctx);
}

/** One step of a flow's history: a reporter's run, a checker's, or a run of the tree check of the claims' quotes (design §6.9). */
export type StageEvent = { kind: "reporter" | "checker"; run: AgentRun } | { kind: "verify"; run: CommandRun };

/**
 * The reporter and checker runs of the given result schemas that came after evidence position `from`, oldest
 * first.
 */
export function stageEvents(evidence: readonly EvidenceRecord[], reporterSchemas: readonly string[], from = -1): StageEvent[] {
  const index = new Map(evidence.map((e, i) => [e.ref, i]));
  const at = (run: { record: EvidenceRecord }): number => index.get(run.record.ref) ?? 0;
  const reporters = reporterSchemas.flatMap((schema) => agentRuns(evidence, schema).map((run) => ({ kind: "reporter" as const, run })));
  const checkers = agentRuns(evidence, CLAIM_CHECK_SCHEMA_NAME).map((run) => ({ kind: "checker" as const, run }));
  const verifies = commandRuns(evidence)
    .filter((r) => r.command.id.startsWith(`${COMMAND.treeQuote}-`))
    .map((run) => ({ kind: "verify" as const, run }));
  const events: StageEvent[] = [...reporters, ...checkers, ...verifies];
  return events.filter((e) => at(e.run) > from).sort((a, b) => at(a.run) - at(b.run));
}

/** What a stage (the report) is judged by: how to read a reporter run, what claims its output makes, and which files its quotes may come from. */
export interface StageSpec<T> {
  result(run: AgentRun): { output: T; wording?: string[] } | { problems: string[] } | undefined;
  targets(output: T): ClaimTarget[];
  files: readonly PullFile[];
  /** The check of the supported claims' quotes against the trees their cites name (design §6.9). */
  quotes?(treeQuotes: ClaimReading["treeQuotes"]): TreeQuotePlan;
  /** No checker runs: the valid reporter output stands, with no claim judged (`finished` carries an empty reading). */
  unchecked?: boolean;
  /**
   * Whether a valid result is sent back for its words. Only the stage that writes the report asks: everyone else, the validators first
   * (which see only the latest result, not how often one was sent back), reads the result it accepted, whose wording `result` settled.
   */
  askWording?: boolean;
}

const sameArgv = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

type Outputs = { state: "missing"; commands: EnvironmentCommand[] } | { state: "failed"; reason: string; refs: string[] } | { state: "ready"; texts: string[] };

/** What the recorded runs of a plan's commands printed: commands still to run, a command that failed, or every output. A run counts for the command whose argv it has exactly. */
function outputsOfRuns(plan: { unavailable?: string | undefined; commands: readonly EnvironmentCommand[] }, runs: readonly CommandRun[], retryable: (r: CommandRun) => boolean): Outputs {
  if (plan.unavailable !== undefined) return { state: "failed", reason: plan.unavailable, refs: [] };
  const missing: EnvironmentCommand[] = [];
  const texts: string[] = [];
  for (const c of plan.commands) {
    const run = runs.filter((r) => r.command.id === c.id && sameArgv(r.command.argv, c.argv)).at(-1);
    if (run === undefined || (!succeeded(run.command) && retryable(run))) {
      missing.push(c);
      continue;
    }
    if (!succeeded(run.command)) return { state: "failed", reason: `${c.id} did not run: exit ${run.command.exitCode ?? "signal"}: ${(run.command.stderrTail || run.command.stdoutTail).slice(-300)}`, refs: [run.record.ref] };
    texts.push(reportText(run).text);
  }
  return missing.length > 0 ? { state: "missing", commands: missing } : { state: "ready", texts };
}

/** What the recorded runs say of the claims' quotes: commands still to run, a command that failed, or the claims whose quotes the tree does not show. */
export function quoteVerification(plan: TreeQuotePlan, runs: readonly CommandRun[], retryable: (r: CommandRun) => boolean = () => false): { state: "missing"; commands: EnvironmentCommand[] } | { state: "failed"; reason: string; refs: string[] } | { state: "checked"; weak: Map<string, string> } {
  const o = outputsOfRuns(plan, runs, retryable);
  return o.state === "ready" ? { state: "checked", weak: readTreeQuotes(plan, o.texts) } : o;
}

/** Where a stage stands after its events: the latest valid output, and what the checker said of it. */
export interface StageReplay<T> {
  output?: T;
  revised: boolean;
  reading?: ClaimReading;
  /** The checker's output that `reading` was read from, which a large report records. */
  checked?: unknown;
  pending?: { problems: string[]; revision: boolean };
  detProblems: number;
  /** Valid results sent back only for their words. */
  wordingProblems: number;
  /** Results of the revision (after the claim check) that failed deterministic validation: the revision has corrections of its own. */
  revisionProblems: number;
  /** The runs of the quote check seen so far; a run counts for the claims whose plan has exactly its argv. */
  verifyRuns: CommandRun[];
  checkTries: number;
  ignored: string[];
  refs: string[];
}

/** Replays a stage's events (design §6.4): the reporter writes, deterministic validation corrects, the checker judges, the reporter revises once. */
export function replayStage<T>(events: readonly StageEvent[], spec: StageSpec<T>): StageReplay<T> {
  const rep: StageReplay<T> = { revised: false, detProblems: 0, wordingProblems: 0, revisionProblems: 0, verifyRuns: [], checkTries: 0, ignored: [], refs: [] };
  for (const ev of events) {
    rep.refs.push(ev.run.record.ref);
    if (ev.kind === "verify") {
      rep.verifyRuns.push(ev.run);
      continue;
    }
    if (ev.kind === "reporter") {
      const revision = ev.run.record.resultSchema?.endsWith("revision-v1") === true;
      const result = spec.result(ev.run);
      if (result === undefined) continue;
      if ("problems" in result) {
        if (revision) rep.revisionProblems += 1;
        else rep.detProblems += 1;
        rep.pending = { problems: result.problems, revision };
        continue;
      }
      if (spec.askWording === true && (result.wording ?? []).length > 0 && rep.wordingProblems < MAX_WORDING_CORRECTIONS) {
        rep.wordingProblems += 1;
        rep.pending = { problems: result.wording!, revision };
        continue;
      }
      rep.output = result.output;
      rep.revised = revision;
      delete rep.pending;
      delete rep.reading;
      delete rep.checked;
      rep.checkTries = 0;
      continue;
    }
    if (rep.output === undefined || rep.pending !== undefined || ev.run.status !== "completed") continue;
    const read = ev.run.contract?.status === "invalid" ? { problems: ev.run.contract.problems } : readClaimCheck(ev.run.output, spec.targets(rep.output), spec.files);
    if ("problems" in read || read.unchecked.length > 0) {
      rep.checkTries += 1;
      rep.ignored = "problems" in read ? [] : read.ignored;
      continue;
    }
    rep.reading = read;
    rep.checked = ev.run.output;
  }
  return rep;
}

export type StageStep<T> =
  | { state: "reporter"; kind: "first" | "correction" | "revision"; feedback: string[]; schema: string }
  | { state: "verify"; commands: EnvironmentCommand[] }
  | { state: "checker"; output: T; retry: boolean }
  | { state: "supervise"; reason: string; refs: string[] }
  | { state: "finished"; output: T; reading: ClaimReading; revised: boolean; checked: unknown; refs: string[]; /** Claims whose quotes the tree did not show: already in `reading.weak`, kept for a large run's record. */ treeWeak: Record<string, string> };

export interface StageNames {
  first: string;
  revision: string;
  /** Prefix of the supervisor's reasons, for a stage that is not the whole report (`area A2: `). */
  scope?: string;
}

/** The next step of a stage, from its replay. */
export function stageStep<T>(rep: StageReplay<T>, spec: StageSpec<T>, names: StageNames, retryable?: (r: CommandRun) => boolean): StageStep<T> {
  const tail = rep.refs.slice(-10);
  const scope = names.scope ?? "";
  if (rep.pending !== undefined) {
    // The revision answers the claim check with new text, which deterministic validation judges again: it gets
    // MAX_REPORT_CORRECTIONS corrections of its own rather than whatever the first result left.
    const used = rep.pending.revision ? rep.revisionProblems : rep.detProblems;
    if (used > MAX_REPORT_CORRECTIONS) {
      return { state: "supervise", reason: `${scope}the reporter's ${rep.pending.revision ? "revision" : "result"} still fails deterministic validation after ${MAX_REPORT_CORRECTIONS} corrections: ${rep.pending.problems.slice(0, 3).join("; ")}`, refs: tail };
    }
    return { state: "reporter", kind: "correction", feedback: rep.pending.problems, schema: rep.pending.revision ? names.revision : names.first };
  }
  if (rep.output === undefined) return { state: "reporter", kind: "first", feedback: [], schema: names.first };
  if (rep.reading === undefined && spec.unchecked === true) {
    const reading: ClaimReading = { unchecked: [], supported: new Set(), weak: new Map(), notes: [], ignored: [], treeQuotes: [] };
    return { state: "finished", output: rep.output, reading, revised: rep.revised, checked: undefined, refs: tail, treeWeak: {} };
  }
  if (rep.reading === undefined) {
    if (rep.checkTries > MAX_CHECK_RETRIES) {
      return { state: "supervise", reason: `${scope}the report checker did not judge every item after ${rep.checkTries} tries${rep.ignored.length > 0 ? `; verdict ids that matched no claim: ${rep.ignored.slice(0, 4).join(", ")}` : ""}`, refs: tail };
    }
    return { state: "checker", output: rep.output, retry: rep.checkTries > 0 };
  }
  // A large report's quotes are verified against their trees (design §6.9); a quote the tree does not show makes the claim unsupported.
  let reading = rep.reading;
  const treeWeak: Record<string, string> = {};
  if (reading.treeQuotes.length > 0 && spec.quotes !== undefined) {
    const q = quoteVerification(spec.quotes(reading.treeQuotes), rep.verifyRuns, retryable);
    if (q.state === "failed") return { state: "supervise", reason: `${scope}the claims' quotes could not be checked against the trees: ${q.reason}`, refs: [...q.refs, ...tail].slice(-10) };
    if (q.state === "missing") return { state: "verify", commands: q.commands };
    for (const [id, why] of q.weak) treeWeak[id] = why;
    reading = { ...reading, weak: new Map([...reading.weak, ...q.weak]), supported: new Set([...reading.supported].filter((id) => !q.weak.has(id))) };
  }
  if (reading.weak.size > 0 && !rep.revised) {
    const byId = new Map(spec.targets(rep.output).map((t) => [t.id, t] as const));
    const feedback = [...reading.weak].map(([id, why]) => `${id}: "${(byId.get(id)?.text ?? "").slice(0, 200)}" — the claim check: ${why}`);
    return { state: "reporter", kind: "revision", feedback, schema: names.revision };
  }
  return { state: "finished", output: rep.output, reading, revised: rep.revised, checked: rep.checked, refs: tail, treeWeak };
}

/** The standard report's stage: one reporter, one checker, over the whole pull request. */
export function reportSpec(ctx: ReportContext, askWording = false): StageSpec<ReporterOutput> {
  return {
    ...(askWording ? { askWording: true } : {}),
    result: (run) => reporterResult(run, ctx),
    targets: (output) => claimTargets(output, ctx, ctx.large === true ? { treeQuotes: true } : {}),
    files: ctx.files,
    quotes: (treeQuotes) => treeQuotePlan(treeQuotes, ctx.base),
    ...(ctx.unchecked === true ? { unchecked: true } : {}),
  };
}

export function reportFlow(evidence: readonly EvidenceRecord[], ctx: ReportContext, retryable?: (r: CommandRun) => boolean, askWording = false): ReportFlow {
  const spec = reportSpec(ctx, askWording);
  const rep = replayStage(stageEvents(evidence, [REPORTER_SCHEMA_NAME, REVISION_SCHEMA_NAME]), spec);
  const step = stageStep(rep, spec, { first: REPORTER_SCHEMA_NAME, revision: REVISION_SCHEMA_NAME }, retryable);
  switch (step.state) {
    case "supervise":
      return step;
    case "reporter":
      return step;
    case "verify":
      return step;
    case "checker":
      return { state: "checker", report: step.output, retry: step.retry };
    case "finished":
      break;
  }
  const { output: report, reading } = step;
  const removed = new Map([...reading.weak].map(([id, why]) => [id, why] as const));
  const final = assembleReport(report, removed, ctx);
  const problems = reportProblems(asReporterOutput(final), ctx, { final: true });
  if (problems.length > 0) {
    return { state: "supervise", reason: `the assembled report fails its own validation: ${problems.slice(0, 3).join("; ")}`, refs: step.refs };
  }
  return { state: "done", report, final, reading, refs: step.refs };
}
