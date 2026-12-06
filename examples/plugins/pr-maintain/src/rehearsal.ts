// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * pr-maintain's rehearsal scenarios (docs/design-graph-rehearsal.md §4.4–§4.6; docs/design-pr-maintain.md §10). A
 * rehearsal stubs the command jobs and replays the pull request's read, so a scenario is the read, the canned reports of
 * the three git jobs and the profile's checks, and the resolver's replies. A rehearsal run fetches nothing: Inspect and
 * Integrate refresh the run's base from where it came from (the clone, offline) instead of the base branch. It never
 * pushes either (`--offline` withholds every write), so a scenario that gets that far ends `pushing not enabled`, with
 * the rebased, checked branch left for the operator. The scenarios are the resolver's paths: a rehearsal judges a
 * declared contract only where an agent answers one (B5).
 */
import type { GraphRehearsal, RehearsalCommandResult, RehearsalScenario } from "@graphloom/sdk";
import { CHECK_STAGE, COMMAND, DESCRIBE_STAGE, GET_PULL, INSPECT_STAGE, INTEGRATE_STAGE } from "./constants.js";
import { RESOLUTION_CONTRACT } from "./kit/integration.js";
import { commandTier } from "./kit/fixprofile.js";
import { parseMaintainProfile, ProfileError, type Profile } from "./profile.js";

/** The pull request every scenario reads: #7 of the profile's project. */
export const REHEARSAL_PULL = 7;
export const rehearsalRequest = (profile: Pick<Profile, "owner" | "repo">): string => `Keep ${profile.owner}/${profile.repo}#${REHEARSAL_PULL} current.`;

const HEAD = "a".repeat(40);
const MERGE_BASE = "b".repeat(40);
const TREE = "c".repeat(40);
const INCOMING = "d".repeat(40);
const COMPOSED = "e".repeat(40);
const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");

function read(profile: Profile): Record<string, unknown> {
  return {
    item: {
      number: REHEARSAL_PULL,
      title: "Greet the widget",
      state: "open",
      body: "Adds Greet.",
      url: `https://github.com/${profile.owner}/${profile.repo}/pull/${REHEARSAL_PULL}`,
      labels: [],
      draft: false,
      merged: false,
      head: { ref: `fix/${REHEARSAL_PULL}`, sha: HEAD, label: `${profile.owner}:fix/${REHEARSAL_PULL}`, repository: `${profile.owner}/${profile.repo}` },
      base: { ref: "main", sha: INCOMING, label: `${profile.owner}:main`, repository: `${profile.owner}/${profile.repo}` },
    },
  };
}

const ok = (stdout = ""): RehearsalCommandResult => ({ exitCode: 0, stdout });

const status = (behind: boolean, conflicts: string[] = []): RehearsalCommandResult =>
  ok([...conflicts.map((p) => `conflict ${b64(p)}`), `merge-base ${MERGE_BASE}`, `incoming ${behind ? 1 : 0}`, `behind ${behind}`, `conflicts ${conflicts.length}`, ""].join("\n"));

const apply = (conflicts: string[] = []): RehearsalCommandResult =>
  ok([
    ...conflicts.map((p) => `conflict ${b64(p)} ${b64(`--- a/${p}\n+++ b/${p}\n-hello\n+hello, fix\n`)} ${b64(`--- a/${p}\n+++ b/${p}\n-hello\n+hello, main\n`)}`),
    `incoming-commit ${INCOMING} upstream: merged meanwhile`,
    `pr-commit ${HEAD} fix: greet`,
    `merge-base ${MERGE_BASE}`, `tree ${TREE}`, "incoming 1", "pr-commits 1", "changed 1", `conflicts ${conflicts.length}`, "",
  ].join("\n"));

const compose = ok([`commit-line ${COMPOSED} fix: greet`, `commit ${COMPOSED}`, "mode replayed", `tree ${TREE}`, `branch pr-maintain/${REHEARSAL_PULL}-${COMPOSED.slice(0, 12)}`, "pr-commits 1", ""].join("\n"));

/** The profile's checks, every one passing, or `failing` exiting 1 with a build error. */
function checks(profile: Profile, failing?: string): Record<string, RehearsalCommandResult> {
  return Object.fromEntries(profile.fix.commands.map((c) => [c.id, c.id === failing ? { exitCode: 1, stderr: "./greet.go:4:6: Greet redeclared in this block\n" } : ok()]));
}

function scenario(profile: Profile, commands: Record<string, RehearsalCommandResult>, rest: Partial<RehearsalScenario> & Pick<RehearsalScenario, "expect">): RehearsalScenario {
  return { results: {}, reads: { [GET_PULL.id]: [read(profile)] }, commands, ...rest };
}

const notEnabled = { status: "stopped" as const, stopReason: "pushing not enabled", receipts: [INSPECT_STAGE, DESCRIBE_STAGE, INTEGRATE_STAGE, CHECK_STAGE] };

export function rehearsalFor(profile: Profile): GraphRehearsal {
  const conflicted = "widget.go";
  const resolved = { output: { status: "resolved", summary: "kept both greetings", files: [{ path: conflicted, resolution: "both sides" }] }, effects: [{ path: conflicted, bytes: "package widget\n\nfunc Hello() string { return \"hello, fix and main\" }\n" }] };
  const firstFailing = profile.fix.commands.find((c) => commandTier(c) !== "final")?.id;
  // Every scenario has the resolver answer (B5 judges a declared contract only where an agent result names one): the
  // paths without one (up to date, a clean rebase) and the operator's question are the end-to-end tests' (pr-maintain-e2e).
  const conflict = { [COMMAND.status]: status(true, [conflicted]), [COMMAND.apply]: apply([conflicted]) };
  const scenarios: Record<string, RehearsalScenario> = {
    happy: scenario(profile, { ...conflict, [COMMAND.compose]: compose, ...checks(profile) }, {
      results: { [RESOLUTION_CONTRACT]: [resolved] },
      expect: notEnabled,
    }),
  };
  if (firstFailing !== undefined) {
    // Resolved as text, but the checks fail on the result: a clash only the checks find.
    scenarios["clash-after-resolution"] = scenario(profile, { ...conflict, ...checks(profile, firstFailing) }, {
      results: { [RESOLUTION_CONTRACT]: [resolved] },
      expect: { status: "stopped", stopReason: "checks fail on the rebased pull request", receipts: [INSPECT_STAGE, DESCRIBE_STAGE, INTEGRATE_STAGE] },
    });
  }
  return { scenarios };
}

export const rehearsal = (config: unknown): GraphRehearsal | undefined => {
  try {
    return rehearsalFor(parseMaintainProfile(config));
  } catch (err) {
    if (err instanceof ProfileError) return undefined;
    throw err;
  }
};
