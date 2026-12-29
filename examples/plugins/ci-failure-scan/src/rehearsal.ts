// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The scan's rehearsal scenarios (docs/design-graph-rehearsal.md §4.4). The graph has no agent, so a scenario is the executors'
 * recorded reads (the stand-in replays `reads[<executor id>]` in call order) and the stubbed commands. Each scenario is recorded by
 * driving the graph against a sample world (`simulate`), so what the stand-in replays is what the executors would have said, in the
 * order the graph asks, and a bug in the graph's own computation fails the validators here exactly as it would in a real run.
 *
 * `quiet` (nothing failed in the window), `happy` (one failing job on base), `flaky` (a job that passed in a later attempt),
 * `pr-caused` (pull request failures, one author each), `repo-wide` (one test failing across three authors' pull requests),
 * `mixed` (infra, timeouts, an expired log, a run that never started), `no-run-twice` (the ledger already holds the window's
 * failed jobs: the scan reads none again, and ends quiet).
 */
import { isDeepStrictEqual } from "node:util";
import type { GraphRehearsal, RehearsalScenario } from "@graphloom/sdk";
import { COMMAND, SCAN_STAGE, SUMMARIZE_STAGE, EXTRACT_STAGE, CLUSTER_STAGE } from "./constants.js";
import { ProfileError, parseProfile } from "./profile.js";
import { FLAKY_WORLD, MIXED_WORLD, ONE_CLUSTER_WORLD, PR_CAUSED_WORLD, QUIET_WORLD, REPO_WIDE_WORLD, REQUEST, WINDOW, sampleConfig, type World } from "./samples.js";
import { simulate } from "./simulate.js";

/** The task's request: a rehearsal scans the window the sample worlds are written for. */
export const REHEARSAL_REQUEST = REQUEST;

export function scenarioOf(world: World, config: unknown, quiet = false): RehearsalScenario {
  const ran = simulate({ config, world });
  if (ran.last.action.type !== "stop") throw new Error(`the sample world did not reach a stop: ${ran.last.action.type}`);
  const commands: NonNullable<RehearsalScenario["commands"]> = {
    [COMMAND.ledgerRead]: { exitCode: 0, stdout: world.ledger ?? "ledger absent\nend\n" },
  };
  // A quiet window is recorded as scanned too (the ledger write), but no summary is.
  commands[COMMAND.ledgerWrite] = { exitCode: 0, stdout: `advanced ${"c".repeat(40)}\ncur absent\n` };
  if (!quiet) commands[COMMAND.summaryRecord] = { exitCode: 0, stdout: JSON.stringify(ran.summary) };
  const executorCalls: Record<string, number> = {};
  for (const [id, list] of Object.entries(ran.reads)) executorCalls[id] = list.length;
  return {
    results: {},
    reads: ran.reads,
    commands,
    expect: { status: "succeeded", receipts: quiet ? [SCAN_STAGE] : [SCAN_STAGE, EXTRACT_STAGE, CLUSTER_STAGE, SUMMARIZE_STAGE], executorCalls },
  };
}

/** The ledger as a scan of the happy window left it: the failed job is held already. */
const SEEN_LEDGER = `ledger ${"b".repeat(40)}\nseen 100-1-1001\nwindow ${WINDOW.name}\nend\n`;
const NO_RUN_TWICE_WORLD: World = { ...ONE_CLUSTER_WORLD, ledger: SEEN_LEDGER };

export function rehearsalFor(config: unknown): GraphRehearsal {
  return {
    scenarios: {
      quiet: scenarioOf(QUIET_WORLD, config, true),
      "happy": scenarioOf(ONE_CLUSTER_WORLD, config),
      flaky: scenarioOf(FLAKY_WORLD, config),
      "pr-caused": scenarioOf(PR_CAUSED_WORLD, config),
      "repo-wide": scenarioOf(REPO_WIDE_WORLD, config),
      mixed: scenarioOf(MIXED_WORLD, config),
      "no-run-twice": scenarioOf(NO_RUN_TWICE_WORLD, config, true),
    },
  };
}

export const rehearsal = (config: unknown): GraphRehearsal | undefined => {
  try {
    // The sample worlds answer the sample profile's workflows and bounds: a rehearsal of another profile would replay recordings whose
    // queries it does not ask, so the plugin offers none (the shipped example profile rehearses).
    if (!isDeepStrictEqual(parseProfile(config), parseProfile(sampleConfig()))) return undefined;
    return rehearsalFor(sampleConfig());
  } catch (err) {
    if (err instanceof ProfileError) return undefined;
    throw err;
  }
};
