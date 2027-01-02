// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The scan's rehearsal scenarios (docs/design-graph-rehearsal.md §4.4). The graph has no agent, so a scenario is the executors'
 * recorded reads (the stand-in replays `reads[<executor id>]` in call order) and the stubbed commands. Each scenario is recorded by
 * driving the graph against a sample world (`simulate`), so what the stand-in replays is what the executors would have said, in the
 * order the graph asks, and a bug in the graph's own computation fails the validators here exactly as it would in a real run.
 *
 * `fix-flaky` (0.8.0: a likely cause of a failure the graph reproduces itself, fixed and proved by repeated runs).
 *
 * `pr-introduced` (the `analyze.scope: "any"` profile: a pull request's single failure analysed, with the answer to whether the pull request introduced it).
 *
 * `quiet` (nothing failed in the window), `happy` (one failing job on base), `flaky` (a job that passed in a later attempt),
 * `pr-caused` (pull request failures, one author each), `repo-wide` (one test failing across three authors' pull requests),
 * `mixed` (infra, timeouts, an expired log, a run that never started), `no-run-twice` (the ledger already holds the window's
 * failed jobs: the scan reads none again, and ends quiet).
 */
import { isDeepStrictEqual } from "node:util";
import type { GraphRehearsal, RehearsalScenario } from "@graphloom/sdk";
import { ANALYZE_STAGE, CLUSTER_STAGE, CODING_AGENT, COMMAND, COVERED_READS, COVERED_STAGE, DELIVER_STAGE, EXTRACT_STAGE, FIX_CONTRACT, FIX_STAGE, GET_JOB_LOG, LIST_JOBS, LIST_WORKFLOW_RUNS, REVIEW_CONTRACT, REVIEW_STAGE, ROOT_CAUSE_CONTRACT, SCAN_STAGE, SUMMARIZE_STAGE } from "./constants.js";
import { ProfileError, parseProfile } from "./profile.js";
import { CONSISTENT_WORLD, FLAKY_WORLD, MIXED_WORLD, ONE_CLUSTER_WORLD, PR_CAUSED_WORLD, PR_SINGLE_WORLD, QUIET_WORLD, REPO_WIDE_WORLD, REQUEST, WINDOW, sampleConfig, type World } from "./samples.js";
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

// ---------------------------------------------------------------------------
// The fix path (Analyze, Covered, Fix, Review and Deliver in branch mode)

/** The fix profile the fix scenarios replay: the sample profile with the analysis and the fix on, and one check the repository carries. */
export const FIX_REHEARSAL_CHECKS = [{ id: "unit", argv: ["sh", "scripts/check.sh"] }];
export const fixRehearsalConfig = (): Record<string, unknown> => sampleConfig({ analyze: { enabled: true }, fix: { enabled: true, checks: FIX_REHEARSAL_CHECKS } });

/** The files the fix scenarios need in the task's repository (the base head): the faulty source the analysis cites, and the check. */
export const FIX_REHEARSAL_HEAD_FILES: Record<string, string> = {
  "series/merge.go": "package series\n\nfunc Merge(a, b []int) int {\n\treturn len(a) + len(b) + 1\n}\n",
  "scripts/check.sh": "# the regression check: the merge must not count one series too many, and its test must exist\nif grep -q 'len(b) + 1' series/merge.go; then echo '  FAIL TestMergeSeries'; exit 1; fi\ntest -f series/merge_test.go\n",
};

export const FIX_FINGERPRINT = "fdf026ad633b";
const FIXED_SOURCE = "package series\n\nfunc Merge(a, b []int) int {\n\treturn len(a) + len(b)\n}\n";
const GRANTED = [LIST_WORKFLOW_RUNS, LIST_JOBS, GET_JOB_LOG, CODING_AGENT, ...COVERED_READS].map((e) => ({ id: e.id, version: e.version, effectGranted: true }));

/**
 * `fix-branch`: an established cause of a consistent failure on the base branch, through Analyze, Covered, Fix, Review and Deliver in
 * branch mode. The graph's commands run for real (--commands run: the claim, the citation check, the status, the base and worktree
 * checks, the diff and the local commit); the three agents are the stand-in's replies, and the implementer's files are its effects.
 */
export function fixScenarioOf(config: unknown): RehearsalScenario {
  const rootCause = {
    fingerprint: FIX_FINGERPRINT,
    merges: [],
    rootCause: "Merge counts one series too many",
    claims: [{ statement: "Merge adds one", citations: [{ source: "repo", fingerprint: "", path: "series/merge.go", line: 4, quote: "len(a) + len(b) + 1" }] }],
    introducedByPull: { verdict: "not-applicable", statement: "", citations: [] },
    proposedChange: "drop the + 1",
    confidence: "established",
  };
  const fixed = { fingerprint: FIX_FINGERPRINT, summary: "Merge no longer counts one series too many", cause: "an off-by-one in Merge", reproduced: true, regressionTests: ["series/merge_test.go"] };
  const approved = { fingerprint: FIX_FINGERPRINT, verdict: "approve", addressesCause: true, findings: [] };
  const ran = simulate({
    config,
    world: CONSISTENT_WORLD,
    executors: GRANTED as never,
    repo: { "series/merge.go": FIX_REHEARSAL_HEAD_FILES["series/merge.go"]!.split("\n") },
    agent: ((job: { resultSchema?: string }) => {
      const output = job.resultSchema === ROOT_CAUSE_CONTRACT ? rootCause : job.resultSchema === FIX_CONTRACT ? fixed : job.resultSchema === REVIEW_CONTRACT ? approved : undefined;
      if (output === undefined) throw new Error(`the fix scenario has no reply for the agent job with contract ${String(job.resultSchema)}`);
      return { output };
    }) as never,
  });
  if (ran.last.action.type !== "stop") throw new Error(`the fix sample world did not reach a stop: ${ran.last.action.type}`);
  const executorCalls: Record<string, number> = {};
  for (const [id, list] of Object.entries(ran.reads)) executorCalls[id] = list.length;
  return {
    results: {
      [ROOT_CAUSE_CONTRACT]: [{ output: rootCause }],
      [FIX_CONTRACT]: [{ output: fixed, effects: [{ path: "series/merge_test.go", bytes: "package series\n\nimport \"testing\"\n\nfunc TestMergeSeries(t *testing.T) {\n\tif Merge([]int{1}, []int{2}) != 2 {\n\t\tt.Fatal(\"counted one too many\")\n\t}\n}\n" }, { path: "series/merge.go", bytes: FIXED_SOURCE }] }],
      [REVIEW_CONTRACT]: [{ output: approved }],
    },
    reads: ran.reads,
    commands: {},
    expect: { status: "succeeded", receipts: [SCAN_STAGE, EXTRACT_STAGE, CLUSTER_STAGE, SUMMARIZE_STAGE, ANALYZE_STAGE, COVERED_STAGE, FIX_STAGE, REVIEW_STAGE, DELIVER_STAGE], executorCalls },
  };
}

// ---------------------------------------------------------------------------
// A flaky failure the graph reproduces itself (`fix.scope: "reproduced"`)

/**
 * The profile `fix-flaky` replays: a single failure of the base branch (class unknown) whose cause the analysis only calls likely, with
 * the reproduction command a stand-in for `go test -run ^TestX$ -count=1 <package>`: a shell script, so the rehearsal needs no Go.
 */
export const flakyRehearsalConfig = (): Record<string, unknown> =>
  sampleConfig({
    analyze: { enabled: true, scope: "any", minFailures: 1, minRuns: 1 },
    fix: { enabled: true, scope: "reproduced", flakyReproRuns: 20, repro: { commands: { test: ["sh", "scripts/flaky-test.sh", "{package}", "{test}"] }, runTimeoutMs: 60_000 }, checks: FIX_REHEARSAL_CHECKS },
  });

/** The files `fix-flaky` needs at the base head: the faulty source, the test that exists already, the check, and the flaky stand-in (it fails every third run while the bug is there). */
export const FLAKY_REHEARSAL_HEAD_FILES: Record<string, string> = {
  ...FIX_REHEARSAL_HEAD_FILES,
  "series/merge_test.go": 'package series\n\nimport "testing"\n\nfunc TestMergeSeries(t *testing.T) {\n\tif Merge([]int{1}, []int{2}) != 2 {\n\t\tt.Fatal("counted one too many")\n\t}\n}\n',
  "scripts/flaky-test.sh": [
    "# a stand-in for `go test -run ^$2$ -count=1 $1`: while Merge still counts one series too many it fails every third run",
    "# the counter lives in the Git directory: a read-only job may not change the worktree",
    'c="$(git rev-parse --git-dir)/rehearsal-flaky-counter"',
    'n=$(cat "$c" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$c"',
    "if grep -q 'len(b) + 1' \"$1/merge.go\" && [ $((n % 3)) -eq 0 ]; then",
    '  echo "--- FAIL: $2 (0.00s)"; echo "    merge_test.go:9: expected 3 series, got 4"; exit 1',
    "fi",
    'echo "ok  $1"',
    "",
  ].join("\n"),
};

/**
 * `fix-flaky`: a failure the analysis calls only likely, through Analyze, Covered, and then Fix's own reproduction: the claim, the search
 * for the test's package, twenty runs of the command at the unfixed base (six fail), the implementer, the checks, sixty runs with the
 * change (none fails), the diff guards, the reviewer (told the statistics) and the local commit. Commands run for real (--commands run).
 */
export function flakyScenarioOf(config: unknown): RehearsalScenario {
  const rootCause = {
    fingerprint: FIX_FINGERPRINT,
    merges: [],
    rootCause: "Merge counts one series too many, which the test sees only when two series are merged at once",
    claims: [{ statement: "Merge adds one", citations: [{ source: "repo", fingerprint: "", path: "series/merge.go", line: 4, quote: "len(a) + len(b) + 1" }] }],
    introducedByPull: { verdict: "not-applicable", statement: "", citations: [] },
    proposedChange: "drop the + 1",
    confidence: "likely",
  };
  const fixed = { fingerprint: FIX_FINGERPRINT, summary: "Merge no longer counts one series too many", cause: "an off-by-one in Merge that the test sees only sometimes", reproduced: false, regressionTests: [] };
  const approved = { fingerprint: FIX_FINGERPRINT, verdict: "approve", addressesCause: true, masksSymptom: false, findings: [] };
  const ran = simulate({
    config,
    world: ONE_CLUSTER_WORLD,
    executors: GRANTED as never,
    repo: { "series/merge.go": FIX_REHEARSAL_HEAD_FILES["series/merge.go"]!.split("\n") },
    fixStatus: "M\tseries/merge.go\n",
    agent: ((job: { resultSchema?: string }) => {
      const output = job.resultSchema === ROOT_CAUSE_CONTRACT ? rootCause : job.resultSchema === FIX_CONTRACT ? fixed : job.resultSchema === REVIEW_CONTRACT ? approved : undefined;
      if (output === undefined) throw new Error(`the flaky scenario has no reply for the agent job with contract ${String(job.resultSchema)}`);
      return { output };
    }) as never,
  });
  if (ran.last.action.type !== "stop") throw new Error(`the flaky sample world did not reach a stop: ${ran.last.action.type}`);
  const executorCalls: Record<string, number> = {};
  for (const [id, list] of Object.entries(ran.reads)) executorCalls[id] = list.length;
  return {
    results: {
      [ROOT_CAUSE_CONTRACT]: [{ output: rootCause }],
      [FIX_CONTRACT]: [{ output: fixed, effects: [{ path: "series/merge.go", bytes: FIXED_SOURCE }] }],
      [REVIEW_CONTRACT]: [{ output: approved }],
    },
    reads: ran.reads,
    commands: {},
    expect: { status: "succeeded", receipts: [SCAN_STAGE, EXTRACT_STAGE, CLUSTER_STAGE, SUMMARIZE_STAGE, ANALYZE_STAGE, COVERED_STAGE, FIX_STAGE, REVIEW_STAGE, DELIVER_STAGE], executorCalls },
  };
}

// ---------------------------------------------------------------------------
// A pull request's single failure (`analyze.scope: "any"`)

/** The profile the pull request scenario replays: the sample profile with every failure analysed, whatever its class or owner. */
export const anyRehearsalConfig = (): Record<string, unknown> => sampleConfig({ analyze: { enabled: true, scope: "any", minFailures: 1, minRuns: 1 } });

/**
 * `pr-introduced`: one failed job on one pull request, analysed on its own (a single failure of class unknown, owned by the pull
 * request's author): the graph reads the pull request's changed files, the agent answers whether the change introduced the failure,
 * and the run ends analyzed with no covered check, no fix and no GitHub write. The answer cites a changed file, the excerpt and a line
 * of `series/merge.go`, which the citation check reads in the task's repository (`FIX_REHEARSAL_HEAD_FILES`).
 */
export function pullScenarioOf(config: unknown): RehearsalScenario {
  const rootCause = {
    fingerprint: FIX_FINGERPRINT,
    merges: [],
    rootCause: "Merge counts one series too many",
    claims: [{ statement: "the test sees 4 where 3 are expected", citations: [{ source: "excerpt", fingerprint: FIX_FINGERPRINT, path: "", line: 0, quote: "expected 3 series, got 4" }] }],
    introducedByPull: {
      verdict: "yes",
      statement: "the pull request rewrote Merge, the function the failing test calls",
      citations: [
        { source: "pull", fingerprint: "", path: "series/merge.go", line: 0, quote: "" },
        { source: "repo", fingerprint: "", path: "series/merge.go", line: 4, quote: "len(a) + len(b) + 1" },
        { source: "excerpt", fingerprint: FIX_FINGERPRINT, path: "", line: 0, quote: "expected 3 series, got 4" },
      ],
    },
    proposedChange: "the author drops the extra count in Merge",
    confidence: "established",
  };
  const ran = simulate({ config, world: PR_SINGLE_WORLD, executors: GRANTED as never, repo: { "series/merge.go": FIX_REHEARSAL_HEAD_FILES["series/merge.go"]!.split("\n") }, agent: (() => ({ output: rootCause })) as never });
  if (ran.last.action.type !== "stop") throw new Error(`the pull request sample world did not reach a stop: ${ran.last.action.type}`);
  const executorCalls: Record<string, number> = {};
  for (const [id, list] of Object.entries(ran.reads)) executorCalls[id] = list.length;
  return {
    results: { [ROOT_CAUSE_CONTRACT]: [{ output: rootCause }] },
    reads: ran.reads,
    commands: {},
    expect: { status: "succeeded", receipts: [SCAN_STAGE, EXTRACT_STAGE, CLUSTER_STAGE, SUMMARIZE_STAGE, ANALYZE_STAGE], executorCalls },
  };
}

const parseProfileOfFixSample = () => {
  try {
    return parseProfile(fixRehearsalConfig());
  } catch (err) {
    if (err instanceof ProfileError) throw new Error(`the fix rehearsal sample profile is refused: ${err.message}`);
    throw err;
  }
};

export const rehearsal = (config: unknown): GraphRehearsal | undefined => {
  try {
    // The sample worlds answer the sample profile's workflows and bounds: a rehearsal of another profile would replay recordings whose
    // queries it does not ask, so the plugin offers none (the shipped example profile rehearses).
    const parsed = parseProfile(config);
    if (isDeepStrictEqual(parsed, parseProfile(sampleConfig()))) return rehearsalFor(sampleConfig());
    // Parsed on its own: a fix sample the parser refuses is a defect of the plugin, not "no rehearsal for this profile".
    if (isDeepStrictEqual(parsed, parseProfileOfFixSample())) return { scenarios: { "fix-branch": fixScenarioOf(fixRehearsalConfig()) } };
    if (isDeepStrictEqual(parsed, parseProfile(flakyRehearsalConfig()))) return { scenarios: { "fix-flaky": flakyScenarioOf(flakyRehearsalConfig()) } };
    return isDeepStrictEqual(parsed, parseProfile(anyRehearsalConfig())) ? { scenarios: { "pr-introduced": pullScenarioOf(anyRehearsalConfig()) } } : undefined;
  } catch (err) {
    if (err instanceof ProfileError) return undefined;
    throw err;
  }
};
