// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/** Reading the run's evidence: the pull request read, the base refreshes, the git jobs' reports, checkouts and pushes. */
import { BASE_REFRESH_SCHEMA, evidenceOriginOf, executorFailureOf, type BaseRefreshRecord, type EvidenceRecord } from "@graphloom/sdk";
import { commandRuns, isObject, producer, succeeded, type CommandOutcome } from "./kit/evidence.js";
import { describeCut, textCut, type TextCut } from "./kit/textcut.js";
import { COMMAND, GET_PULL, INSPECT_STAGE, PUSH_BRANCH } from "./constants.js";
import { parseApply, parseCompose, parseStatus, type ApplyReport, type ComposeReport, type StatusReport } from "./scripts.js";

export interface PullSnapshot {
  number: number;
  title: string;
  body: string;
  /** Where the GitHub read cut the body (kit/textcut.ts); absent when it is whole. */
  bodyCut?: TextCut;
  state: string;
  merged: boolean;
  draft: boolean;
  url: string;
  headRef: string;
  headSha: string;
  /** `owner/name` of the head's repository; null for a deleted fork. */
  headRepository: string | null;
  baseRef: string;
  baseRepository: string | null;
  /** The pull request's author's login. */
  author: string | null;
  labels: string[];
  milestone: { number: number; title: string } | null;
  /** Whether the author lets maintainers edit the head branch (a fork's). */
  maintainerCanModify: boolean;
  /** GitHub's merge state: `mergeable` false on a conflict, null while GitHub computes it; `mergeableState` lower-cased. */
  mergeable: boolean | null;
  mergeableState: string;
  /** The issues the pull request's text closes, lower-case `owner/repo#N`. */
  closes: string[];
}

/**
 * Inspect's read of pull request `number` (`graphloom.github/get-pull`), the run's own: the reads again that Approve, Merge
 * and Route make (their binding checks, docs/design-pr-maintain.md §13.7, §14, §15) only compare, they never move the
 * snapshot every decision is made from. Route's read taking Inspect's place once made Describe's route change after Route
 * (a merge state GitHub had computed meanwhile: `behind`), and the graph asked for Update from a tail Route.
 */
export function pullSnapshot(evidence: readonly EvidenceRecord[], number: number): { record: EvidenceRecord; pull: PullSnapshot } | undefined {
  for (const record of [...evidence].reverse()) {
    const by = producer(record);
    if (by?.executorId !== GET_PULL.id || by.stageId !== INSPECT_STAGE) continue;
    const item = isObject(record.payload) && isObject(record.payload.github) && isObject(record.payload.github.item) ? record.payload.github.item : undefined;
    if (item === undefined || item.number !== number) continue;
    const head = isObject(item.head) ? item.head : {};
    const base = isObject(item.base) ? item.base : {};
    const str = (v: unknown): string => (typeof v === "string" ? v : "");
    return {
      record,
      pull: {
        number,
        title: str(item.title),
        body: str(item.body),
        ...(textCut(item) !== undefined ? { bodyCut: textCut(item)! } : {}),
        state: str(item.state),
        merged: item.merged === true,
        draft: item.draft === true,
        url: str(item.url),
        headRef: str(head.ref),
        headSha: str(head.sha),
        headRepository: typeof head.repository === "string" ? head.repository : null,
        baseRef: str(base.ref),
        baseRepository: typeof base.repository === "string" ? base.repository : null,
        author: typeof item.author === "string" ? item.author : null,
        labels: Array.isArray(item.labels) ? item.labels.filter((l): l is string => typeof l === "string") : [],
        milestone: isObject(item.milestone) && typeof item.milestone.number === "number" ? { number: item.milestone.number, title: str(item.milestone.title) } : null,
        maintainerCanModify: item.maintainerCanModify === true,
        mergeable: typeof item.mergeable === "boolean" ? item.mergeable : null,
        mergeableState: typeof item.mergeableState === "string" ? item.mergeableState : "unknown",
        closes: Array.isArray(item.closes) ? item.closes.filter((c): c is string => typeof c === "string") : [],
      },
    };
  }
  return undefined;
}

export interface Refresh {
  record: EvidenceRecord;
  payload: BaseRefreshRecord;
  index: number;
}

/** The `refresh_base` records of a node, oldest first. */
export function refreshes(evidence: readonly EvidenceRecord[], stageId: string): Refresh[] {
  const out: Refresh[] = [];
  evidence.forEach((record, index) => {
    const payload = isObject(record.payload) ? record.payload : undefined;
    if (payload?.schema === BASE_REFRESH_SCHEMA && payload.stageId === stageId) out.push({ record, payload: payload as unknown as BaseRefreshRecord, index });
  });
  return out;
}

/** Where a checkout job ran (the controller's checkout record). */
export interface CheckoutRecord {
  from: "candidate" | "base";
  base: string;
  commit: string;
  paths: string[];
  prepared: boolean;
  mutations: string[];
  phase: "prepare" | "run";
}

export interface Run {
  record: EvidenceRecord;
  command: CommandOutcome;
  index: number;
  checkout?: CheckoutRecord;
}

/** Command results with `id`, oldest first, with where they ran. */
export function runs(evidence: readonly EvidenceRecord[], id: string): Run[] {
  return commandRuns(evidence, id).map((r) => {
    const checkout = isObject(r.record.payload) && isObject(r.record.payload.checkout) ? (r.record.payload.checkout as unknown as CheckoutRecord) : undefined;
    return { record: r.record, command: r.command, index: evidence.indexOf(r.record), ...(checkout !== undefined ? { checkout } : {}) };
  });
}

/** The text a command reported: its report file, else its output tail. */
export const reportOf = (command: CommandOutcome): string => command.report?.text ?? command.stdoutTail;

/** A git job's arguments after the script and its name (`sh -c <script> <name> <args...>`). */
export const argsOf = (command: CommandOutcome): string[] => command.argv.slice(4);

export interface StatusRun { run: Run; base: string; head: string; report: StatusReport | undefined }

export function statusRuns(evidence: readonly EvidenceRecord[]): StatusRun[] {
  return runs(evidence, COMMAND.status).map((run) => ({ run, base: argsOf(run.command)[0] ?? "", head: argsOf(run.command)[1] ?? "", report: succeeded(run.command) ? parseStatus(reportOf(run.command)) : undefined }));
}

export interface ApplyRun { run: Run; base: string; head: string; report: ApplyReport | { kind: "head-missing" | "unrelated" } | undefined }

export function applyRuns(evidence: readonly EvidenceRecord[]): ApplyRun[] {
  return runs(evidence, COMMAND.apply).map((run) => ({ run, base: argsOf(run.command)[0] ?? "", head: argsOf(run.command)[1] ?? "", report: succeeded(run.command) ? parseApply(reportOf(run.command)) : undefined }));
}

export interface ComposeRun { run: Run; base: string; head: string; report: ComposeReport | undefined }

export function composeRuns(evidence: readonly EvidenceRecord[]): ComposeRun[] {
  return runs(evidence, COMMAND.compose).map((run) => ({ run, base: argsOf(run.command)[0] ?? "", head: argsOf(run.command)[1] ?? "", report: succeeded(run.command) ? parseCompose(reportOf(run.command)) : undefined }));
}

export interface PushResult {
  record: EvidenceRecord;
  index: number;
  /** The executor's outcome: pushed, reconciled, lease-lost, refused, rejected, ambiguous; `failed` for a failure with no evidence of its own. */
  outcome: string;
  commit?: string;
  expectedHead?: string;
  remoteHead?: string;
  summary: string;
}

/** `graphloom.github/push-branch` results, oldest first: its own evidence, or a failure the controller recorded for it. */
export function pushResults(evidence: readonly EvidenceRecord[]): PushResult[] {
  const out: PushResult[] = [];
  // A failed job keeps its own evidence and gains the controller's failure record: one result per operation.
  const reported = new Set<string>();
  evidence.forEach((record, index) => {
    const by = producer(record);
    if (by?.executorId !== PUSH_BRANCH.id) return;
    const payload = isObject(record.payload) ? record.payload : {};
    const github = isObject(payload.github) ? payload.github : undefined;
    const failure = isObject(payload.executorFailure) ? payload.executorFailure : undefined;
    const summary = typeof payload.summary === "string" ? payload.summary : typeof failure?.summary === "string" ? failure.summary : "";
    if (github !== undefined && github.operation === "push-branch") {
      reported.add(by.operationId);
      out.push({
        record,
        index,
        outcome: String(github.outcome ?? "failed"),
        ...(typeof github.commit === "string" ? { commit: github.commit } : {}),
        ...(typeof github.expectedHead === "string" ? { expectedHead: github.expectedHead } : {}),
        ...(typeof github.remoteHead === "string" ? { remoteHead: github.remoteHead } : {}),
        summary: summary || String(github.gitError ?? ""),
      });
    } else if (failure !== undefined && !reported.has(by.operationId)) {
      out.push({ record, index, outcome: "failed", summary });
    }
  });
  return out;
}

/** The latest observation of `path` on candidate `digest`. */
export function observedFile(evidence: readonly EvidenceRecord[], path: string, digest: string | undefined): { record: EvidenceRecord; bytes: string } | undefined {
  for (const record of [...evidence].reverse()) {
    if (record.kind !== "file" || !isObject(record.payload) || record.payload.path !== path || record.candidateDigest !== digest) continue;
    return { record, bytes: String(record.payload.bytes ?? "") };
  }
  return undefined;
}

/** One job's result: what its executor reported (`github`), and the controller's failure record when the job failed. */
export interface JobResult {
  record: EvidenceRecord;
  index: number;
  operationId: string;
  github?: Record<string, unknown>;
  /** The failure's summary, when the job failed (with or without evidence of its own). */
  failure?: string;
}

/**
 * The results of `executorId`'s jobs in node `stageId`, one per job, oldest first. With `graphOnly`, the jobs a graph decision
 * dispatched: a supervisor's work job in the same node returns the same contract as the graph's agent job (a judge's, a
 * classifier's), and a reader that matched by executor and node took it for the graph's own. A GitHub read is a fact whoever
 * made it, so the reads keep every origin. A record without an origin (a state from before origins) is kept.
 */
export function jobResults(evidence: readonly EvidenceRecord[], executorId: string, stageId: string, graphOnly = false): JobResult[] {
  const byOp = new Map<string, JobResult>();
  evidence.forEach((record, index) => {
    const by = producer(record);
    if (by === undefined || by.executorId !== executorId || by.stageId !== stageId) return;
    if (graphOnly && ["supervisor", "operator"].includes(evidenceOriginOf(record))) return;
    const payload = isObject(record.payload) ? record.payload : {};
    const failure = executorFailureOf(record);
    const result = byOp.get(by.operationId) ?? { record, index, operationId: by.operationId };
    if (isObject(payload.github)) {
      result.github = payload.github;
      result.record = record;
    }
    if (failure !== undefined) result.failure = failure.summary || "the job failed";
    byOp.set(by.operationId, result);
  });
  return [...byOp.values()].sort((a, b) => a.index - b.index);
}

/**
 * An executor's results without the failures that were tried again (#585): those the operator's latest resume predates (`stale`),
 * and any a later result follows. For an executor whose failure ends its node, or stops the run, only a resume lets a later result
 * follow, so a validator, which sees no resume, and the graph once the node is accepted, read what the graph read when it went on.
 * Not for an executor whose failure the node goes on from.
 */
export function withoutRetried(results: readonly JobResult[], stale: (record: EvidenceRecord) => boolean = () => false): JobResult[] {
  return results.filter((r, i) => r.failure === undefined || (i === results.length - 1 && !stale(r.record)));
}

/** How a read was paged or waited for, which says nothing of what it asked; whether it was read whole is in its `page`. */
const PAGING = new Set(["perPage", "maxPages", "waitMs", "pollMs"]);

/**
 * Whether a read asked exactly what `input` asks (the `query` a GitHub read records): the same repository, the same object, no other filter.
 * A supervisor's or an operator's read in the same node may be of something else. One that recorded no query (a failure) answers anything: it
 * is no evidence but of the failure.
 */
export function answers(result: JobResult, input: Record<string, unknown>): boolean {
  const query = result.github?.query;
  return !isObject(query) || [...new Set([...Object.keys(query), ...Object.keys(input)])].every((key) => PAGING.has(key) || (query[key] ?? null) === (input[key] ?? null));
}

export const short = (commit: string): string => commit.slice(0, 12);
export const clip = (text: string, max: number): string => (text.trim().length <= max ? text.trim() : `${text.trim().slice(0, max)}…`);

/**
 * A pull request's description for an agent's prompt, at most `max` characters of it: a cut, this one or the one the
 * GitHub read made (`readCut`), is said on a line of its own, so a prefix never passes for the whole description.
 */
export function describedBody(body: string, max: number, readCut?: TextCut): string {
  const text = body.trim();
  const shown = text.length <= max ? text : `${text.slice(0, max)}\n… (the description is cut here for this prompt: ${text.length - max} more characters of ${text.length})`;
  return readCut !== undefined ? `${shown}\n(The GitHub read returned only part of the description: it was ${describeCut(readCut)}.)` : shown;
}
