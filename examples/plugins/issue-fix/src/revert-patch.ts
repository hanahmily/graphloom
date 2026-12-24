// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { EnvironmentCommand, EvidenceRecord, JobSpec } from "@graphloom/sdk";
import { FIX_STAGE } from "./constants.js";
import { parseDecisionRecord } from "./decision-record.js";
import { agentRuns } from "./evidence.js";
import { ISSUES_DIR, issueCommand } from "./issues.js";

/**
 * The revert patch as a file (since 0.37.19). A decision record's
 * `revertPatch` is a diff the implementer types out in its structured result;
 * a diff copied by hand can differ from the one it checked (hub run
 * `hub-11943f77`: one word of a trailing context line was retyped, so the
 * patch the implementer had checked with `git apply -R --check` was not the
 * patch RED applied, and a whole correction went on writing it again). So the
 * implementer may instead write the diff to this file, which Git ignores, and
 * name the file as its `revertPatch`: the graph reads the file's bytes back
 * after the implementer's run and RED applies exactly those.
 */
export const REVERT_PATCH_FILE = `${ISSUES_DIR}/revert.patch`;
export const REVERT_PATCH_READ = "revert-patch-read";

/** Failed reads of the file after one implementer run before the graph asks for the patch again. */
export const MAX_FAILED_REVERT_READS = 2;

/** Whether a record's `revertPatch` names the file rather than holding a diff. */
export const namesRevertPatchFile = (patch: string | undefined): boolean => patch?.trim() === REVERT_PATCH_FILE;

const READ = `set -eu; if [ -d ${ISSUES_DIR} ]; then printf '*\\n' > ${ISSUES_DIR}/.gitignore; fi; if [ -s ${REVERT_PATCH_FILE} ]; then cat ${REVERT_PATCH_FILE} > "$GRAPHLOOM_REPORT_FILE"; echo present; else echo missing; fi`;

/** A read-only command job in the worktree that reads the revert patch file back as its report. */
export function revertPatchReadJob(): JobSpec {
  const command: EnvironmentCommand = { id: REVERT_PATCH_READ, argv: ["sh", "-c", READ, REVERT_PATCH_READ] };
  return { stageId: FIX_STAGE, kind: "command", purpose: "diagnostic", readOnly: true, instruction: "Read back the implementer's revert patch file", input: { commands: [command] } };
}

/**
 * The revert patch the implementer's latest decision record gives:
 * - `none`: the record has no `revertPatch`;
 * - `patch`: its diff, inline or as the graph read the file after that run, with
 *   `since`, the run that first gave these bytes (the earliest of the latest
 *   runs that all gave them): a reverted RED counts only when it ran after it,
 *   since a record may replace its patch without changing the candidate;
 * - `unread`: it names the file and the graph has not read it since that run
 *   (`failedReads` reads failed);
 * - `missing`: it names the file, and the file was absent or empty, or its read
 *   came back cut short.
 */
export type RevertPatchState =
  | { kind: "none" }
  | { kind: "patch"; patch: string; since: EvidenceRecord }
  | { kind: "unread"; failedReads: number }
  | { kind: "missing"; reason: string };

type RunPatch = { patch: string } | { unread: number } | { missing: string } | undefined;

/** What the run at `runs[i]` gave as its patch, reading the file from the evidence between it and the next run that gave a record. */
function runPatch(evidence: EvidenceRecord[], runs: EvidenceRecord[], i: number, given: string | undefined): RunPatch {
  if (given === undefined) return undefined;
  if (!namesRevertPatchFile(given)) return { patch: given };
  const from = evidence.indexOf(runs[i]!);
  const to = i + 1 < runs.length ? evidence.indexOf(runs[i + 1]!) : evidence.length;
  let failed = 0;
  for (let at = to - 1; at > from; at -= 1) {
    const read = issueCommand(evidence[at]!, REVERT_PATCH_READ);
    if (read === undefined) continue;
    if (!read.ok) {
      failed += 1;
      continue;
    }
    if (read.stdout.trim() !== "present" || read.report === undefined || read.report.text.trim() === "") {
      return { missing: `your decision record names ${REVERT_PATCH_FILE} as its revertPatch, but that file is missing or empty in the worktree` };
    }
    if (read.report.truncated) return { missing: `${REVERT_PATCH_FILE} is larger than the graph can read back` };
    return { patch: read.report.text };
  }
  return { unread: failed };
}

export function revertPatchState(evidence: EvidenceRecord[]): RevertPatchState {
  // Only runs that gave a decision record bound a read: a later run without one (a supervisor's free-form work) does not.
  const runs = agentRuns(evidence, FIX_STAGE, "work").flatMap((run) => {
    const parsed = parseDecisionRecord(run.output);
    return "record" in parsed ? [{ run, given: parsed.record.revertPatch }] : [];
  });
  const records = runs.map((r) => r.run.record);
  let patch: string | undefined;
  let since: EvidenceRecord | undefined;
  for (let i = runs.length - 1; i >= 0; i -= 1) {
    const given = runPatch(evidence, records, i, runs[i]!.given);
    if (since === undefined) {
      if (given === undefined) return { kind: "none" };
      if ("unread" in given) return { kind: "unread", failedReads: given.unread };
      if ("missing" in given) return { kind: "missing", reason: given.missing };
      patch = given.patch;
    } else if (given === undefined || !("patch" in given) || given.patch !== patch) break;
    since = records[i]!;
  }
  return patch !== undefined && since !== undefined ? { kind: "patch", patch, since } : { kind: "none" };
}
