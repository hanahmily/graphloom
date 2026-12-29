// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The janitor's rehearsal scenarios (docs/design-graph-rehearsal.md §4.4/§4.5/§4.6). The graph has no agent, so
 * a scenario is the executors' recorded reads: the stand-in replays `reads["graphloom.hub-maintenance/<op>"]` in
 * call order and never touches the host. The reads are built from the sample worlds in the executors' own result
 * shapes; the `record` reads are the plan (in parts when it is long), the apply outcome and the report the plugin computes from them,
 * because the stand-in replays a recording rather than echoing its input (so a bug in the plan fails the
 * validators here exactly as it would in a real run).
 *
 * The scenarios depend on the task's profile: with `apply: true` the run dispatches write jobs, so the scenarios
 * carry write results as well, and one more scenario, `apply`, mixes outcomes (acted, already, refused, timed out).
 */
import type { GraphRehearsal, RehearsalScenario } from "@graphloom/sdk";
import { EXECUTOR_PREFIX, HOUSEKEEPING_STAGE } from "./constants.js";
import { parseObservations } from "./observations.js";
import { planRecords } from "./plan.js";
import { ProfileError, parseProfile, type Profile } from "./profile.js";
import { ARCHIVE_BACKLOG_WORLD, BACKLOG_WORLD, DEGRADED_WORLD, HAPPY_WORLD, HUB_DOWN_WORLD, PURGE_BACKLOG_WORLD, runOf, type ItemOutcome, type Run, type World } from "./samples.js";
import { applyRecord, buildReport } from "./report.js";
import { asRecorded } from "./run-data.js";

export function scenarioOf(run: Run): RehearsalScenario {
  const reads: Record<string, unknown[]> = {};
  const executorCalls: Record<string, number> = {};
  const push = (operation: string, payload: unknown): void => {
    const id = `${EXECUTOR_PREFIX}${operation}`;
    (reads[id] ??= []).push(payload);
    executorCalls[id] = (executorCalls[id] ?? 0) + 1;
  };
  for (const payload of run.payloads) push(String(payload["operation"]), payload);
  for (const part of planRecords(run.plan)) push("record", { operation: "record", label: "plan", data: asRecorded(part) });
  for (const payload of run.writes) push(String(payload["operation"]), payload);
  push("record", { operation: "record", label: "apply", data: asRecorded(applyRecord(run.plan, run.profile, run.batches, run.results)) });
  push("record", { operation: "record", label: "report", data: asRecorded(buildReport(parseObservations(run.payloads, run.profile), run.plan, run.profile, run.results)) });
  return { results: {}, reads, expect: { status: "succeeded", receipts: [HOUSEKEEPING_STAGE], executorCalls } };
}

/** Writes that mix what a real batch comes to: items acted on, one already done, one refused, one whose purge may still happen. */
function mixedOutcomes(run: Run): Record<number, ItemOutcome[]> {
  const out: Record<number, ItemOutcome[]> = {};
  for (const [i, batch] of run.batches.entries()) {
    out[i] = batch.ids.map((id, j) => {
      const acted = { "hub-archive": "archived", "hub-purge": "purged", "docker-remove": "removed" }[batch.operation];
      if (batch.operation === "hub-archive") {
        if (j === 1) return { id, outcome: "already" };
        if (j === 2) return { id, outcome: "refused", reason: "updatedAt changed since the plan" };
      }
      if (batch.operation === "hub-purge" && j === 1) return { id, outcome: "timedOut", reason: "the hub did not answer in time; the purge may still have happened" };
      return { id, outcome: acted };
    });
  }
  return out;
}

export function rehearsalFor(profile: Profile): GraphRehearsal {
  const scenarios: Record<string, RehearsalScenario> = {
    happy: scenarioOf(runOf(HAPPY_WORLD, profile)),
    degraded: scenarioOf(runOf(DEGRADED_WORLD, profile)),
    "hub-down": scenarioOf(runOf(HUB_DOWN_WORLD, profile)),
    // Purge candidates the hub refuses sit in front of clean ones: the janitor pages past them (and never forces).
    "blocked-backlog": scenarioOf(runOf(BACKLOG_WORLD, profile)),
    // A hub over the high-water mark with more runs to archive than one inventory page, one record or one write batch holds.
    "archive-backlog": scenarioOf(runOf(ARCHIVE_BACKLOG_WORLD, profile)),
    // Archived runs to purge that take several inventory pages, previews and (with a cap over one batch) purge batches.
    "purge-backlog": scenarioOf(runOf(PURGE_BACKLOG_WORLD, profile)),
  };
  if (profile.apply) {
    const happy: World = HAPPY_WORLD;
    scenarios["apply"] = scenarioOf(runOf(happy, profile, mixedOutcomes(runOf(happy, profile))));
  }
  return { scenarios };
}

export const rehearsal = (config: unknown): GraphRehearsal | undefined => {
  try {
    return rehearsalFor(parseProfile(config));
  } catch (err) {
    if (err instanceof ProfileError) return undefined;
    throw err;
  }
};
