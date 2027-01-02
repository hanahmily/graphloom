// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Reproducing a flaky failure, and who may be fixed (docs/design-ci-failure-graph.md §3.7, 0.8.0). A failure that is not an established,
 * consistent cause is fixed only on evidence the graph makes itself: it runs the failing test in the run's worktree at the base head,
 * repeatedly, and records how often it fails (the graph's measurement, never the agent's claim); after the change it runs the same
 * command more times and none may fail.
 *
 * Pure: where a reproduction stands is computed from the evidence alone, so the graph routes on it and the validators judge the same way.
 */
import type { EvidenceRecord } from "@graphloom/sdk";
import type { Analysis } from "./analyze.js";
import type { Cluster } from "./cluster.js";
import { fixCheckCommandId, locateCommandId, reproClaimCommandId, reproCommandId, verifyCommandId } from "./constants.js";
import { isProblem, ran, type CommandRun } from "./evidence.js";
import { normalizeSignature } from "./fingerprint.js";
import type { Profile, ReproKind } from "./profile.js";

export type FixMode = "established" | "reproduced" | "likely";

/** What the graph measured by repeating a command: the runs it did of the runs it planned, and how each ended. */
export interface Measurement {
  /** Whether the first failing run's output holds the CI failure's signature (lines normalised alike): the local failure is then the same one. */
  sameFailure?: boolean;
  planned: number;
  runs: number;
  passed: number;
  failed: number;
  /** Runs that did not run the test (a build error, no test matched): never counted as a failure or a pass. */
  errored: number;
  /** The tail of the first failing run (empty when none failed). */
  tail: string;
  /** The tail of the first run that errored, when one did. */
  errorTail: string;
}

/** Whether a line of the local failure's output says what the CI failure's signature says (lines normalised alike). */
export function sameFailureAs(tail: string, signature: string): boolean {
  const want = signature.toLowerCase();
  if (want === "") return false;
  return tail.split("\n").some((l) => {
    const n = normalizeSignature(l).toLowerCase();
    return n !== "" && (n.includes(want) || (n.length >= 30 && want.includes(n)));
  });
}

export const rateOf = (m: Measurement): string => `${m.failed}/${m.runs}`;

// ---------------------------------------------------------------------------
// Scripts (commands run in the run's worktree)

/**
 * Runs one command `runs` times and counts the outcomes: `sh -c SCRIPT id runs timeoutSec deadlineSec stop argv...` (the id is `$0`; `stop` 1 ends the runs at the first failure: a proof needs no more). A run that exits 0 passed (unless
 * Go says no test ran), one that cannot build or finds no test errored, any other (including a run the timeout killed) failed. No run
 * starts after the deadline. Always exits 0: the result is the `repro` line. The report file adds the first failing (or errored) run's tail.
 */
export const REPRO_SCRIPT = String.raw`set -u
id="$0"; runs="$1"; tmo="$2"; deadline="$3"; stop="$4"; shift 4
out=$(mktemp); ftail=$(mktemp); etail=$(mktemp)
start=$(date +%s); passed=0; failed=0; errored=0; i=0
# GNU timeout runs the command in its own process group and signals all of it: a hung test binary does not outlive its run.
t=""; if command -v timeout >/dev/null 2>&1; then t="timeout -k 10 $tmo"; fi
while [ "$i" -lt "$runs" ]; do
if [ $(( $(date +%s) - start )) -ge "$deadline" ]; then break; fi
if [ "$stop" = 1 ] && [ "$failed" -gt 0 ]; then break; fi
i=$((i + 1))
$t "$@" >"$out" 2>&1; code=$?
if [ "$code" -eq 0 ]; then
if grep -qE 'no tests to run|no test files' "$out"; then errored=$((errored + 1)); if [ ! -s "$etail" ]; then tail -n 12 "$out" | cut -c1-300 > "$etail"; fi; else passed=$((passed + 1)); fi
elif [ "$code" -eq 126 ] || [ "$code" -eq 127 ] || grep -qE '^FAIL\s.*\[(build|setup) failed\]|^package [^ ]+ is not in |^package .*build constraints exclude all Go files|^go: (command not found|.*(no required module|cannot find|dial tcp|i/o timeout|TLS handshake|no such host|lookup .* on ))' "$out"; then errored=$((errored + 1)); if [ ! -s "$etail" ]; then tail -n 12 "$out" | cut -c1-300 > "$etail"; fi
else failed=$((failed + 1)); if [ ! -s "$ftail" ]; then tail -n 25 "$out" | cut -c1-300 > "$ftail"; fi; fi
done
h=$(printf 'repro %s runs=%s planned=%s passed=%s failed=%s errored=%s' "$id" "$i" "$runs" "$passed" "$failed" "$errored")
{ printf '%s\n' "$h"; if [ -s "$ftail" ]; then printf -- '--- first failure\n'; cat "$ftail"; elif [ -s "$etail" ]; then printf -- '--- first error\n'; cat "$etail"; fi; } | head -c 6000 > "${"$"}{GRAPHLOOM_REPORT_FILE:-/dev/null}"
rm -f "$out" "$ftail" "$etail"
printf '%s\n' "$h"`;

/** Finds the package that defines the Go test `TestName`: `located ./dir`, `located none` or `located many <n>`. Read-only (tracked files). */
export const LOCATE_SCRIPT = String.raw`set -u
test="$1"
list=$(git -c core.quotePath=false grep -l -E "^func $test\\(" -- '*_test.go' 2>/dev/null | while IFS= read -r f; do d=$(dirname "$f"); if [ "$d" = . ]; then echo .; else echo "./$d"; fi; done | sort -u)
n=$(printf '%s\n' "$list" | grep -c . || true)
if [ "$n" -eq 1 ]; then echo "located $list"; elif [ "$n" -eq 0 ]; then echo "located none"; else echo "located many $n"; fi`;

// ---------------------------------------------------------------------------
// The command of a cluster

/** The top-level Go test of a failing unit (`TestPub/sub` is run as `TestPub`), or undefined when the unit is not a test name. */
export const testNameOf = (unit: string): string | undefined => {
  const top = unit.split("/")[0] ?? "";
  return /^[A-Za-z_][A-Za-z0-9_]{0,120}$/.test(top) ? top : undefined;
};

const PACKAGE = /^(\.|\.\/[A-Za-z0-9_][A-Za-z0-9_.\/-]*)$/;
export const validPackage = (p: string): boolean => PACKAGE.test(p) && !p.split("/").includes("..");

export const templateOf = (profile: Profile, cluster: Cluster): string[] | undefined => (profile.fix.repro.commands as Partial<Record<string, string[]>>)[cluster.kind];
const usesPackage = (template: readonly string[]): boolean => template.some((a) => a.includes("{package}"));
const usesTest = (template: readonly string[]): boolean => template.some((a) => a.includes("{test}"));
export const expand = (template: readonly string[], test: string | undefined, pkg: string | undefined): string[] => template.map((a) => a.replaceAll("{test}", test ?? "").replaceAll("{package}", pkg ?? ""));

export interface ReproCommand {
  id: string;
  argv: string[];
  timeoutMs: number;
}

/** The repeated run of `argv` (the expanded template) `runs` times as one command job, with a wall clock that holds all of them. */
export function reproCommand(profile: Profile, id: string, argv: readonly string[], runs: number, stopAtFailure = false): ReproCommand {
  const per = profile.fix.repro.runTimeoutMs;
  const timeoutMs = Math.min(7_200_000, runs * per + 120_000);
  const deadline = Math.max(30, Math.floor((timeoutMs - per - 30_000) / 1000));
  return { id, argv: ["sh", "-c", REPRO_SCRIPT, id, String(runs), String(Math.ceil(per / 1000)), String(deadline), stopAtFailure ? "1" : "0", ...argv], timeoutMs };
}
export const verifyRuns = (profile: Profile): number => profile.fix.flakyReproRuns * profile.fix.repro.verifyFactor;

export function parseMeasurement(run: CommandRun, id: string): Measurement | { problem: string } {
  const m = new RegExp(`^repro ${id.replace(/[^A-Za-z0-9_-]/g, "\\$&")} runs=(\\d+) planned=(\\d+) passed=(\\d+) failed=(\\d+) errored=(\\d+)$`, "m").exec(run.text);
  if (m === null) return { problem: `${id} printed no measurement: ${run.text.trim().slice(0, 160)}` };
  const [runs, planned, passed, failed, errored] = m.slice(1).map(Number) as [number, number, number, number, number];
  if (passed + failed + errored !== runs || runs > planned) return { problem: `${id}'s counts do not add up (${runs} runs: ${passed} passed, ${failed} failed, ${errored} errored, ${planned} planned)` };
  const at = run.text.indexOf("\n--- first ");
  const section = at < 0 ? "" : run.text.slice(run.text.indexOf("\n", at + 1) + 1).trim().slice(0, 2500);
  const isFailure = at >= 0 && run.text.startsWith("--- first failure", at + 1);
  return { planned, runs, passed, failed, errored, tail: isFailure ? section : "", errorTail: isFailure ? "" : section };
}

// ---------------------------------------------------------------------------
// Who may be fixed

/** Signs that a failure is the platform's (a cluster, a registry, a runner, a download), not the repository's code: never fixed here. */
const INFRA_SIGNS = /kubeadm|kind create cluster|\bkubelet\b|ImagePullBackOff|ErrImagePull|docker (?:pull|daemon)|toomanyrequests|rate limit exceeded|API rate limit|No space left on device|TLS handshake timeout|Temporary failure in name resolution|Could not resolve host|The runner has received|lost communication with the server|502 Bad Gateway|503 Service Unavailable|\bregistry\b.*\b(?:unauthorized|denied|timeout)/i;

/** Why a cluster is infrastructure, or undefined: its class or kind, or what its signature, excerpt or analysed cause say. */
export function infraReason(cluster: Cluster, analysis: Analysis | undefined): string | undefined {
  if (cluster.class === "infra" || cluster.kind === "infra") return "infrastructure (the platform failed, not the repository)";
  const text = [cluster.signature, ...cluster.excerpt, analysis?.rootCause ?? ""].join("\n");
  const hit = INFRA_SIGNS.exec(text);
  return hit === null ? undefined : `infrastructure (the log names ${hit[0]!.slice(0, 40)}): not the repository's code`;
}

export type Eligibility = { route: "established" } | { route: "repro" } | { route: "none"; reason: string };

/**
 * Whether Fix may act on the cluster and by which route. `established`: a consistent failure with an established cause (today's rule, no
 * reproduction). `repro`: the profile's scope admits a reproduction for it. `none`: why it is not fixed, one line.
 */
export function eligibility(profile: Profile, cluster: Cluster, analysis: Analysis): Eligibility {
  if (cluster.owner === "author") return { route: "none", reason: "owned by the pull request's author, who fixes their own change" };
  if (analysis.status !== "analyzed") return { route: "none", reason: `not analysed (${analysis.reason ?? analysis.status})` };
  // Today's rule first and unchanged: an established, consistent cause is not filtered by the keywords that keep a reproduction off infrastructure.
  if (analysis.verdict === "established" && cluster.class === "consistent") return { route: "established" };
  const infra = infraReason(cluster, analysis);
  if (infra !== undefined) return { route: "none", reason: infra };
  const verdict = analysis.verdict ?? "unknown";
  if (profile.fix.scope === "established") {
    if (verdict !== "established") return { route: "none", reason: `cause ${verdict}, not established (fix.scope "established")` };
    return { route: "none", reason: cluster.class === "unknown" ? "one failure does not show it is consistent (fix.scope \"established\")" : `${cluster.class} failure: fix.scope "established" fixes consistent ones only` };
  }
  const template = templateOf(profile, cluster);
  if (template === undefined) return { route: "none", reason: `no reproduction command for a ${cluster.kind} failure (fix.repro.commands)` };
  if (usesTest(template) && testNameOf(cluster.unit) === undefined) return { route: "none", reason: `the failing unit is not a test name ("${cluster.unit.slice(0, 50)}"), so there is no test to run repeatedly` };
  return { route: "repro" };
}

/** A `likely` or established cause that did not reproduce may still be fixed in scope `likely`, with a regression test that fails at the base. */
export const mayFixUnreproduced = (profile: Profile, analysis: Analysis): boolean => profile.fix.scope === "likely" && (analysis.verdict === "likely" || analysis.verdict === "established");

// ---------------------------------------------------------------------------
// Where a reproduction stands

export type ReproStep =
  | { kind: "fix-check" }
  | { kind: "repro-claim" }
  | { kind: "locate"; test: string }
  | { kind: "repro"; command: ReproCommand };

export type ReproState =
  | { kind: "next"; step: ReproStep }
  | { kind: "problem"; problem: string }
  /** Ended without a fix attempt: the one-line reason. */
  | { kind: "skip"; reason: string; capped?: "fix" | "repro" }
  | { kind: "done"; mode: "reproduced" | "likely"; measurement: Measurement; argv: string[]; test: string | undefined; package: string | undefined; at: number };

const oneLine = (s: string): string => s.replace(/[\r\n\0]+/g, " ").trim();

/** The steps, in order: claim the reproduction (its own day cap and cooldown), find the package, run at the base, judge. */
export function reproState(profile: Profile, cluster: Cluster, analysis: Analysis, evidence: readonly EvidenceRecord[], stale: (r: EvidenceRecord) => boolean): ReproState {
  const fp = cluster.fingerprint;
  const template = templateOf(profile, cluster);
  if (template === undefined) return { kind: "skip", reason: `no reproduction command for a ${cluster.kind} failure` };
  const test = usesTest(template) ? testNameOf(cluster.unit) : undefined;
  if (usesTest(template) && test === undefined) return { kind: "skip", reason: "the failing unit is not a test name" };

  // Before any run: would the fix's own claim be granted? A reproduction that cannot be followed by a fix would spend the reproduction's slot and its cooldown for nothing.
  const check = ran(evidence, fixCheckCommandId(fp), stale);
  if (check === undefined) return { kind: "next", step: { kind: "fix-check" } };
  if (isProblem(check)) return { kind: "problem", problem: check.problem };
  const fixRefused = /^refused (.*)$/m.exec(check.text);
  if (fixRefused !== null) return { kind: "skip", reason: `no fix could follow (${fixRefused[1]}; fix.maxPerDay ${profile.fix.maxPerDay}, fix.cooldownDays ${profile.fix.cooldownDays}): not reproduced`, ...(/^day-cap/.test(fixRefused[1]!) ? { capped: "fix" as const } : {}) };
  if (!/^free$/m.test(check.text)) return { kind: "problem", problem: `the fix claim check printed neither free nor refused: ${check.text.trim().slice(-200)}` };

  const claimRun = ran(evidence, reproClaimCommandId(fp), stale);
  if (claimRun === undefined) return { kind: "next", step: { kind: "repro-claim" } };
  if (isProblem(claimRun)) return { kind: "problem", problem: claimRun.problem };
  const refused = /^refused (.*)$/m.exec(claimRun.text);
  if (refused !== null) return { kind: "skip", reason: `the reproduction was not started (${refused[1]}; fix.repro.maxPerDay ${profile.fix.repro.maxPerDay}, fix.cooldownDays ${profile.fix.cooldownDays})`, ...(/^day-cap/.test(refused[1]!) ? { capped: "repro" as const } : {}) };
  if (!/^claimed [0-9a-f]{40,64}$/m.test(claimRun.text)) return { kind: "problem", problem: `the reproduction claim printed neither claimed nor refused: ${claimRun.text.trim().slice(-200)}` };

  let pkg: string | undefined;
  if (usesPackage(template)) {
    const located = ran(evidence, locateCommandId(fp), stale);
    if (located === undefined) return { kind: "next", step: { kind: "locate", test: test! } };
    if (isProblem(located)) return { kind: "problem", problem: located.problem };
    const m = /^located (\S.*)$/m.exec(located.text);
    if (m === null) return { kind: "problem", problem: `the locate command printed no result: ${located.text.trim().slice(-200)}` };
    if (m[1] === "none") return { kind: "skip", reason: `the test ${test} was not found in the repository` };
    if (/^many \d+$/.test(m[1]!)) return { kind: "skip", reason: `the test ${test} is defined in ${m[1]!.slice(5)} packages: which one failed is not known` };
    if (!validPackage(m[1]!)) return { kind: "problem", problem: `the locate command printed a package that is not a relative path: ${m[1]!.slice(0, 80)}` };
    pkg = m[1]!;
  }
  const argv = expand(template, test, pkg);
  const id = reproCommandId(fp);
  const run = ran(evidence, id, stale);
  if (run === undefined) return { kind: "next", step: { kind: "repro", command: reproCommand(profile, id, argv, profile.fix.flakyReproRuns) } };
  if (isProblem(run)) return { kind: "problem", problem: run.problem };
  const measurement = parseMeasurement(run, id);
  if ("problem" in measurement) return { kind: "problem", problem: measurement.problem };
  if (measurement.planned !== profile.fix.flakyReproRuns) return { kind: "problem", problem: `the reproduction planned ${measurement.planned} runs, not fix.flakyReproRuns ${profile.fix.flakyReproRuns}` };
  const at = evidence.indexOf(run.record);
  if (measurement.failed >= 1) measurement.sameFailure = sameFailureAs(measurement.tail, cluster.signature);
  // A few errored runs do not undo a failure the test showed; a quarter of them do (the command is then not measuring the test).
  if (measurement.failed >= 1 && measurement.errored * 4 <= measurement.runs) return { kind: "done", mode: "reproduced", measurement, argv, test, package: pkg, at };
  if (measurement.failed === 0 && measurement.errored * 4 <= measurement.runs && measurement.runs > 0) {
    if (mayFixUnreproduced(profile, analysis)) return { kind: "done", mode: "likely", measurement, argv, test, package: pkg, at };
    return { kind: "skip", reason: `did not reproduce in ${measurement.runs} run${measurement.runs === 1 ? "" : "s"}${measurement.runs < measurement.planned ? ` (the time allowed ended it at ${measurement.runs} of ${measurement.planned})` : ""}` };
  }
  if (measurement.runs === 0) return { kind: "skip", reason: "no run of the reproduction finished in the time allowed" };
  const why = oneLine(measurement.errorTail !== "" ? measurement.errorTail : measurement.tail).slice(0, 120);
  return { kind: "skip", reason: `the reproduction command could not run the test (${measurement.errored} of ${measurement.runs} runs errored${measurement.failed > 0 ? `, ${measurement.failed} failed` : ""}${why !== "" ? `: ${why}` : ""})` };
}

export const reproKinds = (profile: Profile): ReproKind[] => Object.keys(profile.fix.repro.commands) as ReproKind[];
