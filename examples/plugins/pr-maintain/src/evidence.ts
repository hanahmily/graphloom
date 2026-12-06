// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/** Reading the run's evidence: the pull request read, the base refreshes, the git jobs' reports, checkouts and pushes. */
import { BASE_REFRESH_SCHEMA, type BaseRefreshRecord, type EvidenceRecord } from "@graphloom/sdk";
import { commandRuns, isObject, producer, succeeded, type CommandOutcome } from "./kit/evidence.js";
import { COMMAND, GET_PULL, PUSH_BRANCH } from "./constants.js";
import { parseApply, parseCompose, parseStatus, type ApplyReport, type ComposeReport, type StatusReport } from "./scripts.js";

export interface PullSnapshot {
  number: number;
  title: string;
  body: string;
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
}

/** The latest read of pull request `number` (`graphloom.github/get-pull`). */
export function pullSnapshot(evidence: readonly EvidenceRecord[], number: number): { record: EvidenceRecord; pull: PullSnapshot } | undefined {
  for (const record of [...evidence].reverse()) {
    if (producer(record)?.executorId !== GET_PULL.id) continue;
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
        state: str(item.state),
        merged: item.merged === true,
        draft: item.draft === true,
        url: str(item.url),
        headRef: str(head.ref),
        headSha: str(head.sha),
        headRepository: typeof head.repository === "string" ? head.repository : null,
        baseRef: str(base.ref),
        baseRepository: typeof base.repository === "string" ? base.repository : null,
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

export const short = (commit: string): string => commit.slice(0, 12);
export const clip = (text: string, max: number): string => (text.trim().length <= max ? text.trim() : `${text.trim().slice(0, max)}…`);
