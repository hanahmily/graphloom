// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { evidenceOriginOf, executorFailureOf, type EvidenceRecord } from "@graphloom/sdk";

export const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** What the graph reads of the run: only its own jobs speak (a read the supervisor or an operator ran is not one of its observations). */
const own = (record: EvidenceRecord): boolean => !["supervisor", "operator"].includes(evidenceOriginOf(record));

export interface GithubRead {
  record: EvidenceRecord;
  github: Record<string, unknown>;
  query: Record<string, unknown>;
}

/** The GitHub reads of one executor in one stage, oldest first. */
export function githubReads(evidence: readonly EvidenceRecord[], executorId: string, stageId: string): GithubRead[] {
  const out: GithubRead[] = [];
  for (const record of evidence) {
    if (!own(record) || !isObject(record.payload)) continue;
    const producer = record.payload["producer"];
    if (!isObject(producer) || producer["executorId"] !== executorId || producer["stageId"] !== stageId) continue;
    const github = record.payload["github"];
    if (!isObject(github)) continue;
    out.push({ record, github, query: isObject(github["query"]) ? github["query"] : {} });
  }
  return out;
}

export interface CommandRun {
  record: EvidenceRecord;
  id: string;
  exitCode: number | null;
  /** What it printed: its report file when it wrote one (a command report holds 64 KiB), else its output tail. */
  text: string;
  ok: boolean;
}

/** The results of the stage's command `id`, oldest first. */
export function commandRuns(evidence: readonly EvidenceRecord[], id: string): CommandRun[] {
  const out: CommandRun[] = [];
  for (const record of evidence) {
    if (!own(record) || record.kind !== "command" || !isObject(record.payload)) continue;
    const command = record.payload["command"];
    if (!isObject(command) || command["id"] !== id || isObject(record.payload["environment"])) continue;
    const report = command["report"];
    const text = isObject(report) && typeof report["text"] === "string" ? report["text"] : typeof command["stdoutTail"] === "string" ? command["stdoutTail"] : "";
    const exitCode = typeof command["exitCode"] === "number" ? command["exitCode"] : null;
    out.push({ record, id, exitCode, text, ok: exitCode === 0 && command["timedOut"] !== true && command["aborted"] !== true && command["spawnError"] === undefined });
  }
  return out;
}

/** The command's newest run; undefined when it has not run (or failed and the operator has resumed since), a problem string when it ran and failed to run. */
export function ran(evidence: readonly EvidenceRecord[], id: string, stale: (r: EvidenceRecord) => boolean): CommandRun | undefined | { problem: string } {
  const run = commandRuns(evidence, id).at(-1);
  if (run === undefined || (!run.ok && stale(run.record))) return undefined;
  if (!run.ok) return { problem: `${id} failed (exit ${run.exitCode ?? "none"}): ${run.text.trim().slice(-200)}` };
  return run;
}
export const isProblem = (v: CommandRun | undefined | { problem: string }): v is { problem: string } => v !== undefined && "problem" in v;

export { executorFailureOf };
