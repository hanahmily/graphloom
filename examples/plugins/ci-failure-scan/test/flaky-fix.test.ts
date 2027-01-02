// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CODING_AGENT, COVERED_READS, FIX_CONTRACT, GET_JOB_LOG, LIST_JOBS, LIST_WORKFLOW_RUNS, REVIEW_CONTRACT, ROOT_CAUSE_CONTRACT } from "../src/constants.js";
import { claimCommand, ledgerWriteCommand } from "../src/ledger.js";
import { windowAt } from "../src/window.js";
import { guardProblems, guardSignals } from "../src/guards.js";
import { parseProfile, simulate, validatorById } from "../src/index.js";
import { LOCATE_SCRIPT, REPRO_SCRIPT, eligibility, expand, infraReason, parseMeasurement, testNameOf } from "../src/repro.js";
import { CONSISTENT_WORLD, ONE_CLUSTER_WORLD, WINDOW, sampleConfig, type FakePull, type World } from "../src/samples.js";

const TEMPLATE = ["go", "test", "-run", "^{test}$", "-count=1", "-race", "{package}"];
const cfg = (fix: Record<string, unknown> = {}, analyze: Record<string, unknown> = {}) =>
  sampleConfig({ analyze: { enabled: true, scope: "any", minFailures: 1, minRuns: 1, ...analyze }, fix: { enabled: true, checks: [{ id: "unit", argv: ["go", "test", "./..."] }], scope: "reproduced", repro: { commands: { test: TEMPLATE } }, ...fix } });
const executors = [LIST_WORKFLOW_RUNS, LIST_JOBS, GET_JOB_LOG, CODING_AGENT, ...COVERED_READS].map((e) => ({ id: e.id, version: e.version, effectGranted: true })) as never;
const causeOf = (confidence: string, rootCause = "Merge counts one series too many") => ({
  fingerprint: "",
  merges: [],
  rootCause,
  claims: [{ statement: "Merge adds one", citations: [{ source: "repo", fingerprint: "", path: "series/merge.go", line: 3, quote: "len(a) + len(b) + 1" }] }],
  introducedByPull: { verdict: "not-applicable", statement: "", citations: [] },
  proposedChange: "wait for the condition",
  confidence,
});
const fixed = { summary: "Merge waits for both series to be ready", cause: "a missing wait", reproduced: false, regressionTests: [] as string[] };
const approved = { verdict: "approve", addressesCause: true, masksSymptom: false, findings: [] };
type Over = { job: { input?: unknown; executor?: { id: string } } };
const idOf = (job: Over["job"]): string => String((job.input as { commands?: Array<{ id: string }> })?.commands?.[0]?.id);
const run = (over: Record<string, unknown> = {}, agents: { cause?: string; fix?: object; review?: object } = {}, world: World = ONE_CLUSTER_WORLD, fpOf = "fdf026ad633b") =>
  simulate({
    config: cfg(),
    world,
    executors,
    repo: { "series/merge.go": ["package series", "func Merge(a, b []int) int {", "\treturn len(a) + len(b) + 1", "}"] },
    fixStatus: "M\tseries/merge.go\n",
    agent: ((job: { resultSchema?: string }) => {
      if (job.resultSchema === ROOT_CAUSE_CONTRACT) return { output: { ...causeOf(agents.cause ?? "likely"), fingerprint: fpOf } };
      if (job.resultSchema === FIX_CONTRACT) return { output: { fingerprint: fpOf, ...(agents.fix ?? fixed) } };
      return { output: { fingerprint: fpOf, ...(agents.review ?? approved) } };
    }) as never,
    ...over,
  } as never);
const stopOf = (r: ReturnType<typeof simulate>) => (r.last.action as { stop: { blocker: string; outcome: string } }).stop;
const FP = "fdf026ad633b";

describe("the fix.scope profile", () => {
  it("defaults to established and needs a reproduction command for anything wider", () => {
    expect(parseProfile(sampleConfig()).fix).toMatchObject({ scope: "established", repro: { commands: {}, runTimeoutMs: 300_000, verifyFactor: 3, maxPerDay: 3 } });
    expect(parseProfile(cfg()).fix).toMatchObject({ scope: "reproduced", flakyReproRuns: 20, repro: { commands: { test: TEMPLATE } } });
    expect(() => parseProfile(cfg({ scope: "everything" }))).toThrow(/fix\.scope must be/);
    expect(() => parseProfile(cfg({ repro: {} }))).toThrow(/needs fix\.repro\.commands/);
    expect(() => parseProfile(cfg({ repro: { commands: { infra: ["kind", "create", "cluster"] } } }))).toThrow(/never reproduced or fixed/);
    expect(() => parseProfile(cfg({ repro: { commands: { test: ["go", "test", "{what}"] } } }))).toThrow(/placeholders/);
    expect(() => parseProfile(cfg({ repro: { commands: { build: ["make", "{test}"] } } }))).toThrow(/belong to a test/);
    expect(() => parseProfile(cfg({ repro: { commands: { test: ["go", "test", "-count=20", "{package}"] } } }))).toThrow(/-count=1/);
    expect(() => parseProfile(cfg({ repro: { commands: { test: ["go", "test", "-count", "20", "{package}"] } } }))).toThrow(/-count=1/);
    expect(() => parseProfile(cfg({ repro: { commands: { test: ["go", "test", "-test.count=5", "{package}"] } } }))).toThrow(/-count=1/);
    expect(parseProfile(cfg({ repro: { commands: { test: ["go", "test", "-count", "1", "{package}"] } } })).fix.scope).toBe("reproduced");
    // Without -count=1 Go serves the repeats from its test cache: the measurement would be one run.
    expect(() => parseProfile(cfg({ repro: { commands: { test: ["go", "test", "-race", "-run", "^{test}$", "{package}"] } } }))).toThrow(/must hold -count=1/);
    expect(parseProfile(cfg({ repro: { commands: { test: ["sh", "scripts/t.sh", "{package}"] } } })).fix.scope).toBe("reproduced");
    expect(() => parseProfile(cfg({ flakyReproRuns: 200, repro: { commands: { test: TEMPLATE }, verifyFactor: 10 } }))).toThrow(/more than 1000 runs/);
    expect(() => parseProfile(sampleConfig({ analyze: { enabled: true }, fix: { scope: "reproduced", repro: { commands: { test: TEMPLATE } } } }))).toThrow(/fix\.scope reproduced needs fix\.enabled/);
    expect(() => parseProfile(cfg({ repro: { commands: { test: TEMPLATE }, colour: 1 } }))).toThrow(/colour/);
  });
});

describe("eligibility", () => {
  const cluster = (over: Record<string, unknown> = {}) => ({ fingerprint: FP, kind: "test", unit: "TestPub", signature: "s", class: "flaky", owner: "repo", excerpt: [], ...over }) as never;
  const analysis = (over: Record<string, unknown> = {}) => ({ fingerprint: FP, status: "analyzed", verdict: "likely", rootCause: "a race", ...over }) as never;
  const profile = (scope: string, commands: Record<string, string[]> = { test: TEMPLATE }) => parseProfile(cfg({ scope, repro: { commands } }));

  it("keeps today's rule for an established, consistent cause, in every scope", () => {
    for (const scope of ["established", "reproduced", "likely"]) expect(eligibility(profile(scope), cluster({ class: "consistent" }), analysis({ verdict: "established" }))).toEqual({ route: "established" });
  });
  it("names why a cluster is not fixed in the default scope", () => {
    expect(eligibility(profile("established"), cluster(), analysis())).toMatchObject({ route: "none", reason: expect.stringContaining("not established") });
    expect(eligibility(profile("established"), cluster({ class: "unknown" }), analysis({ verdict: "established" }))).toMatchObject({ reason: expect.stringContaining("one failure does not show it is consistent") });
    expect(eligibility(profile("established"), cluster(), analysis({ verdict: "established" }))).toMatchObject({ reason: expect.stringContaining("flaky failure") });
  });
  it("lets a reproduction decide a flaky, unknown-class or only-likely cluster, and never an author's or an infrastructure one", () => {
    for (const a of ["likely", "unknown", "unverified", "established"]) expect(eligibility(profile("reproduced"), cluster(), analysis({ verdict: a }))).toEqual({ route: "repro" });
    expect(eligibility(profile("reproduced"), cluster({ class: "unknown" }), analysis())).toEqual({ route: "repro" });
    expect(eligibility(profile("reproduced"), cluster({ owner: "author" }), analysis())).toMatchObject({ reason: expect.stringContaining("author") });
    expect(eligibility(profile("reproduced"), cluster({ class: "infra", kind: "infra" }), analysis())).toMatchObject({ reason: expect.stringContaining("infrastructure") });
    expect(eligibility(profile("reproduced"), cluster({ signature: "kind create cluster failed: kubeadm init exit status 1" }), analysis({ verdict: "unknown", rootCause: "unknown" }))).toMatchObject({ reason: expect.stringContaining("infrastructure") });
    expect(eligibility(profile("reproduced"), cluster({ kind: "build" }), analysis())).toMatchObject({ reason: expect.stringContaining("no reproduction command for a build failure") });
    expect(eligibility(profile("reproduced"), cluster({ unit: "Run e2e tests" }), analysis())).toMatchObject({ reason: expect.stringContaining("not a test name") });
    expect(eligibility(profile("reproduced"), cluster(), { fingerprint: FP, status: "refused", reason: "day-cap 3" } as never)).toMatchObject({ reason: expect.stringContaining("not analysed") });
  });
  it("does not filter today's rule by the infrastructure words: an established, consistent cause is fixed as before", () => {
    expect(eligibility(profile("established"), cluster({ class: "consistent" }), analysis({ verdict: "established", rootCause: "the rate limit exceeded path in our own limiter drops a token" }))).toEqual({ route: "established" });
  });
  it("finds infrastructure by the log and by the analysed cause, not by the words connection or timeout", () => {
    expect(infraReason(cluster({ signature: "Temporary failure in name resolution" }), undefined)).toBeDefined();
    expect(infraReason(cluster({ signature: "rpc error: connection refused" }), analysis({ rootCause: "the spec broadcasts before both nodes are active" }))).toBeUndefined();
    expect(infraReason(cluster(), analysis({ rootCause: "docker pull rate limit exceeded" }))).toBeDefined();
  });
  it("reads the test name and expands the template", () => {
    expect(testNameOf("TestPub")).toBe("TestPub");
    expect(testNameOf("TestPub/sub case")).toBe("TestPub");
    expect(testNameOf("Run e2e tests")).toBeUndefined();
    expect(expand(TEMPLATE, "TestPub", "./banyand/queue/pub")).toEqual(["go", "test", "-run", "^TestPub$", "-count=1", "-race", "./banyand/queue/pub"]);
  });
});

describe("the diff guards", () => {
  const diff = (file: string, lines: string[]) => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1,3 +1,3 @@\n${lines.join("\n")}\n`;
  it("passes a change that waits on a real condition", () => {
    const d = diff("pub_test.go", ["-\tgomega.Expect(pub.Broadcast(msg)).To(gomega.Succeed())", "+\tgomega.Eventually(pub.ActiveNodes, flags.EventuallyTimeout).Should(gomega.HaveLen(2))", "+\tgomega.Expect(pub.Broadcast(msg)).To(gomega.Succeed())"]);
    expect(guardProblems(d)).toEqual([]);
  });
  it("ends a change that skips, removes an assertion, a spec or a test", () => {
    expect(guardProblems(diff("pub_test.go", ['+\tt.Skip("flaky")']))).toEqual([expect.stringContaining("adds a skip")]);
    expect(guardProblems(diff("pub_test.go", ['+\tginkgo.Skip("flaky")']))).toEqual([expect.stringContaining("adds a skip")]);
    expect(guardProblems(diff("pub_test.go", ['+\tXIt("broadcasts", func() {})']))).toEqual([expect.stringContaining("adds a skip")]);
    expect(guardProblems(diff("pub_test.go", ["-\trequire.Equal(t, 2, n)"]))).toEqual([expect.stringContaining("removes 1 assertion")]);
    expect(guardProblems(diff("pub_test.go", ['-\tIt("broadcasts to both", func() {', "-\t})"]))).toEqual([expect.stringContaining("spec")]);
    expect(guardProblems(diff("pub_test.go", ["-func TestPub(t *testing.T) {"]))).toEqual([expect.stringContaining("removes the test TestPub")]);
    expect(guardProblems(diff("pub_test.go", ["-func TestPub(t *testing.T) {", "+func TestPub(t *testing.T) {"]))).toEqual([]);
    // A line moved or re-indented is not a skip added; a helper that skips its caller's test is; a method called Skip is not.
    expect(guardProblems(diff("pub_test.go", ['-\tt.Skip("needs docker")', '+\t\tt.Skip("needs docker")']))).toEqual([]);
    expect(guardProblems(diff("internal/testutil/cluster.go", ['+\tt.Skip("no cluster")']))).toEqual([expect.stringContaining("adds a skip of the test that calls it")]);
    expect(guardProblems(diff("internal/testutil/reader.go", ["+\treader.Skip(4)", "+\tb.Skip(n)", "+\tt.Skip(n)"]))).toEqual([]);
    // A test deleted while another is added is a deletion (a rename is the reviewer's to judge, not the graph's to allow); its assertions moved into a helper in another file are not lost.
    expect(guardProblems(diff("pub_test.go", ["-func TestPub(t *testing.T) {", "+func TestPubBroadcast(t *testing.T) {"]))).toEqual([expect.stringContaining("removes the test TestPub")]);
    expect(guardProblems(`${diff("pub_test.go", ["-\tExpect(a).To(Equal(1))", "-\tExpect(b).To(Equal(2))", "+\twaitActive(pub)"])}${diff("internal/testutil/helpers.go", ["+\tExpect(a).To(Equal(1))", "+\tExpect(b).To(Equal(2))"])}`)).toEqual([]);
    // An assertion added in production code is not a moved one; one removed from a helper directory is lost.
    expect(guardProblems(`${diff("pub_test.go", ["-\tExpect(a).To(Equal(1))", "-\tExpect(b).To(Equal(2))"])}${diff("helpers.go", ["+\tExpect(a).To(Equal(1))", "+\tExpect(b).To(Equal(2))"])}`)).toEqual([expect.stringContaining("removes 2 assertion")]);
    expect(guardProblems(diff("internal/testutil/cluster.go", ["-\tExpect(a).To(Equal(1))"]))).toEqual([expect.stringContaining("removes 1 assertion")]);
    expect(guardProblems(`${diff("pub_test.go", ["-\tExpect(a).To(Equal(1))", "-\tExpect(b).To(Equal(2))", "+\twaitActive(pub)"])}${diff("testutil/helpers.go", ["+\tExpect(a).To(Equal(1))"])}`)).toEqual([expect.stringContaining("removes 1 assertion")]);
    // Inside a hunk a removed line that starts with `-- ` is a line, not a header.
    expect(guardProblems(`diff --git a/x_test.go b/x_test.go\n--- a/x_test.go\n+++ b/x_test.go\n@@ -1 +1 @@\n--- FAIL: assert.Equal(t, 1, n)\n`)).toEqual([expect.stringContaining("removes 1 assertion")]);
    expect(guardProblems(diff("pub_test.go", ["+\t// t.Skip(...) was here"]))).toEqual([]);
    // Production files are not judged by these.
    expect(guardProblems(diff("pub.go", ["-\tExpect(x)", '+\tSkip("x")']))).toEqual([]);
  });
  it("hands the reviewer what may hide a flake", () => {
    expect(guardSignals(diff("pub_test.go", ["+\ttime.Sleep(2 * time.Second)"]))).toEqual([expect.stringContaining("adds 1 sleep")]);
    expect(guardSignals(diff("pub_test.go", ["-\tEventually(f, 5*time.Second)", "+\tEventually(f, 30*time.Second)"]))).toEqual([expect.stringContaining("timeout or duration")]);
    expect(guardSignals(diff("pub.go", ["+\tfor attempt := 0; attempt < 3; attempt++ { retry() }"]))).toEqual([expect.stringContaining("retry")]);
    expect(guardSignals(diff("pub.go", ["+\treturn nil"]))).toEqual([]);
  });
});

describe("the scripts, in a real shell", () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "ci-repro-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const sh = (script: string, args: string[], env: Record<string, string> = {}) => spawnSync("sh", ["-c", script, ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, GRAPHLOOM_REPORT_FILE: path.join(dir, "report.txt"), ...env } });
  const every3 = ["sh", "-c", 'n=$(cat c 2>/dev/null || echo 0); n=$((n+1)); echo $n > c; if [ $((n % 3)) -eq 0 ]; then echo "--- FAIL: TestX"; exit 1; fi; echo ok'];

  it("counts the runs that pass and fail, and keeps the first failure's tail", () => {
    const r = sh(REPRO_SCRIPT, ["repro-x", "10", "30", "600", "0", ...every3]);
    expect(r.stdout.trim()).toBe("repro repro-x runs=10 planned=10 passed=7 failed=3 errored=0");
    const report = readFileSync(path.join(dir, "report.txt"), "utf8");
    expect(report).toContain("--- first failure");
    expect(report).toContain("--- FAIL: TestX");
    const m = parseMeasurement({ text: report, ok: true, exitCode: 0, id: "repro-x", record: {} as never }, "repro-x");
    expect(m).toMatchObject({ planned: 10, runs: 10, passed: 7, failed: 3, errored: 0, tail: expect.stringContaining("--- FAIL: TestX") });
  });
  it("does not count a run that could not build or found no test as a pass or a failure", () => {
    expect(sh(REPRO_SCRIPT, ["r", "3", "30", "600", "0", "sh", "-c", 'echo "FAIL x [build failed]"; exit 1']).stdout.trim()).toBe("repro r runs=3 planned=3 passed=0 failed=0 errored=3");
    expect(sh(REPRO_SCRIPT, ["r", "2", "30", "600", "0", "sh", "-c", 'echo "testing: warning: no tests to run"; echo ok']).stdout.trim()).toBe("repro r runs=2 planned=2 passed=0 failed=0 errored=2");
  });
  it("stops at the first failure when asked, since a proof needs no more", () => {
    expect(sh(REPRO_SCRIPT, ["r", "10", "30", "600", "1", ...every3]).stdout.trim()).toBe("repro r runs=3 planned=10 passed=2 failed=1 errored=0");
  });
  it("does not count a missing toolchain or a module download failure as a failing test", () => {
    expect(sh(REPRO_SCRIPT, ["r", "2", "30", "600", "0", "sh", "-c", "exit 127"]).stdout.trim()).toBe("repro r runs=2 planned=2 passed=0 failed=0 errored=2");
    expect(sh(REPRO_SCRIPT, ["r", "2", "30", "600", "0", "sh", "-c", 'echo "go: downloading x: dial tcp: i/o timeout"; exit 1']).stdout.trim()).toBe("repro r runs=2 planned=2 passed=0 failed=0 errored=2");
    // A test that fails and prints what a build error would print is still a failing test.
    expect(sh(REPRO_SCRIPT, ["r", "1", "30", "600", "0", "sh", "-c", 'echo "--- FAIL: TestMods"; echo "    x_test.go:9: no required module provides package foo; cannot find package"; exit 1']).stdout.trim()).toBe("repro r runs=1 planned=1 passed=0 failed=1 errored=0");
    expect(sh(REPRO_SCRIPT, ["r", "1", "30", "600", "0", "sh", "-c", 'echo "FAIL	github.com/acme/app/x [build failed]"; exit 1']).stdout.trim()).toBe("repro r runs=1 planned=1 passed=0 failed=0 errored=1");
    expect(sh(REPRO_SCRIPT, ["r", "1", "30", "600", "0", "sh", "-c", 'echo "rpc error: dial tcp 127.0.0.1:1: connection refused"; exit 1']).stdout.trim()).toBe("repro r runs=1 planned=1 passed=0 failed=1 errored=0");
  });
  it("counts a run the timeout killed as a failure, and starts no run after the deadline", () => {
    const hang = sh(REPRO_SCRIPT, ["r", "1", "1", "600", "0", "sleep", "20"]);
    if (spawnSync("sh", ["-c", "command -v timeout"]).status === 0) expect(hang.stdout.trim()).toBe("repro r runs=1 planned=1 passed=0 failed=1 errored=0");
    expect(sh(REPRO_SCRIPT, ["r", "5", "30", "0", "0", "true"]).stdout.trim()).toBe("repro r runs=0 planned=5 passed=0 failed=0 errored=0");
  });
  it("refuses a measurement whose counts do not add up", () => {
    const bad = { text: "repro r runs=5 planned=5 passed=1 failed=1 errored=1", ok: true, exitCode: 0, id: "r", record: {} as never };
    expect(parseMeasurement(bad, "r")).toMatchObject({ problem: expect.stringContaining("do not add up") });
    expect(parseMeasurement({ ...bad, text: "nothing" }, "r")).toMatchObject({ problem: expect.stringContaining("no measurement") });
  });
  it("finds the package that defines a test, or says there is none or several", () => {
    const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: dir, stdio: "pipe" });
    git("init", "-q", "-b", "main");
    mkdirSync(path.join(dir, "a", "pub"), { recursive: true });
    mkdirSync(path.join(dir, "b"), { recursive: true });
    writeFileSync(path.join(dir, "a", "pub", "pub_suite_test.go"), "package pub\n\nfunc TestPub(t *testing.T) {}\n");
    writeFileSync(path.join(dir, "a", "pub", "other_test.go"), "package pub\n\nfunc TestPubber(t *testing.T) {}\n");
    writeFileSync(path.join(dir, "b", "x_test.go"), "package b\n\nfunc TestDup(t *testing.T) {}\n");
    writeFileSync(path.join(dir, "a", "y_test.go"), "package a\n\nfunc TestDup(t *testing.T) {}\n");
    writeFileSync(path.join(dir, "root_test.go"), "package r\n\nfunc TestRoot(t *testing.T) {}\n");
    git("add", "-A");
    git("commit", "-q", "-m", "x");
    expect(sh(LOCATE_SCRIPT, ["id", "TestPub"]).stdout.trim()).toBe("located ./a/pub");
    expect(sh(LOCATE_SCRIPT, ["id", "TestNope"]).stdout.trim()).toBe("located none");
    expect(sh(LOCATE_SCRIPT, ["id", "TestDup"]).stdout.trim()).toBe("located many 2");
    expect(sh(LOCATE_SCRIPT, ["id", "TestRoot"]).stdout.trim()).toBe("located .");
  });
});

describe("Fix of a flaky failure the graph reproduced", () => {
  it("claims and runs the reproduction first, then fixes, proves with the change and delivers: no base check, no test required", () => {
    const r = run();
    const tail = r.calls.slice(r.calls.indexOf(`fixcheck-${FP}`));
    expect(tail).toEqual([`fixcheck-${FP}`, `reproclaim-${FP}`, `locate-${FP}`, `repro-${FP}`, `fixclaim-${FP}`, CODING_AGENT.id, "fix-status", "check-unit", `verify-${FP}`, "fix-diff", CODING_AGENT.id, "deliver-branch"]);
    expect(stopOf(r).outcome).toBe("proposed");
    expect(stopOf(r).blocker).toContain("fixed: reproduced at the base: 6/20 runs failed; with the change 60/60 runs pass");
    const repro = r.jobs.find((j) => idOf(j as never) === `repro-${FP}`)!;
    const argv = (repro.input as { commands: Array<{ argv: string[] }> }).commands[0]!.argv;
    expect(argv.slice(3, 5)).toEqual([`repro-${FP}`, "20"]);
    expect(argv.slice(8)).toEqual(["go", "test", "-run", "^TestMergeSeries$", "-count=1", "-race", "./series"]);
    const verify = r.jobs.find((j) => idOf(j as never) === `verify-${FP}`)!;
    expect((verify.input as { commands: Array<{ argv: string[] }> }).commands[0]!.argv.slice(4, 8)).toEqual(["60", "300", expect.any(String), "1"]);
    // The implementer is told what the graph measured; the reviewer is shown the statistics; the pull request text carries both.
    const [implementer, reviewer] = r.jobs.filter((j) => j.kind === "agent" && j.resultSchema !== ROOT_CAUSE_CONTRACT);
    const assignment = (implementer!.input as { assignment: string }).assignment;
    expect(assignment).toContain("failed 6 times");
    expect(assignment).toContain("no blind sleep");
    expect(assignment).toContain("60 times");
    const review = (reviewer!.input as { assignment: string }).assignment;
    expect(review).toContain("failed 6/20 runs");
    expect(review).toContain("60/60 runs passed");
    expect(review).toContain("masksSymptom");
    const deliver = r.jobs.find((j) => idOf(j as never) === "deliver-branch")!;
    const body = (deliver.input as { commands: Array<{ argv: string[] }> }).commands[0]!.argv[6]!;
    expect(body).toContain("Evidence: reproduced at the base: 6/20 runs failed; with the change 60/60 runs pass");
    expect(body).toContain("none (the repeated run is the proof)");
    expect(body).toContain("not established");
  });

  it("counts a reproduction whose runs mostly failed and a few errored, and refuses one where a quarter errored", () => {
    expect(stopOf(run({ reproFailed: 6, reproErrored: 2 })).outcome).toBe("proposed");
    expect(stopOf(run({ reproFailed: 6, reproErrored: 6 })).blocker).toContain("could not run the test");
  });

  it("asks whether a fix could be claimed before it reproduces anything, so a reproduction is never spent on a fix that cannot follow", () => {
    const full = run({ override: (job: Over["job"]) => (idOf(job).startsWith("fixcheck-") ? { stdout: "refused day-cap 1\n" } : undefined) });
    expect(full.calls.some((c) => /^(reproclaim|locate|repro)-/.test(c))).toBe(false);
    expect(stopOf(full).blocker).toContain("no fix could follow (day-cap 1; fix.maxPerDay 1");
    const cooling = run({ override: (job: Over["job"]) => (idOf(job).startsWith("fixcheck-") ? { stdout: "refused claimed 2026-12-27\n" } : undefined) });
    expect(cooling.calls).not.toContain(`reproclaim-${FP}`);
    expect(stopOf(cooling).blocker).toContain("claimed 2026-12-27");
  });

  it("does not claim a fix, start the implementer or spend a day's slot when the failure does not reproduce", () => {
    const r = run({ reproFailed: 0 });
    expect(r.calls).toContain(`repro-${FP}`);
    expect(r.calls.some((c) => c.startsWith("fixclaim-") || c === "fix-status")).toBe(false);
    expect(r.calls.filter((c) => c === CODING_AGENT.id)).toHaveLength(1);
    expect(stopOf(r).blocker).toContain(`${FP}: not fixed: did not reproduce in 20 runs`);
    expect(stopOf(r).outcome).toBe("analyzed");
  });

  it("says why for a cluster with no test to run, an infrastructure cause, or a test that is nowhere", () => {
    expect(stopOf(run({}, { cause: "likely" }, ONE_CLUSTER_WORLD)).blocker).toContain("fixed:");
    const infra = run({}, {}, ONE_CLUSTER_WORLD);
    expect(infra.calls).toContain(`reproclaim-${FP}`);
    const missing = run({ located: "none" });
    expect(stopOf(missing).blocker).toContain("not fixed: the test TestMergeSeries was not found in the repository");
    const many = run({ located: "many 2" });
    expect(many.calls).not.toContain(`repro-${FP}`);
    expect(stopOf(many).blocker).toContain("defined in 2 packages");
    const broken = run({ reproErrored: 20, reproFailed: 0 });
    expect(stopOf(broken).blocker).toContain("could not run the test");
    const refused = run({ override: (job: Over["job"]) => (idOf(job).startsWith("reproclaim-") ? { stdout: "refused day-cap 3\n" } : undefined) });
    expect(stopOf(refused).blocker).toContain("the reproduction was not started (day-cap 3");
    expect(refused.calls).not.toContain(`locate-${FP}`);
    const noCommand = run({ config: cfg({ repro: { commands: { build: ["make", "check"] } } }) });
    expect(stopOf(noCommand).blocker).toContain("no reproduction command for a test failure");
    expect(noCommand.calls.some((c) => c.startsWith("reproclaim-"))).toBe(false);
  });

  it("is not fixed when the change still fails a verification run, or the verification could not finish", () => {
    const still = run({ verifyFailed: 2 });
    expect(stopOf(still).blocker).toContain("the change still fails 2 of 60 verification runs (60 planned");
    expect(still.calls.filter((c) => c === CODING_AGENT.id)).toHaveLength(2);
    expect(stopOf(still).outcome).toBe("unfixed");
    expect(stopOf(still).blocker).toContain("(reproduced 6/20 at the base)");
    const short = run({ override: (job: Over["job"]) => (idOf(job).startsWith("verify-") ? { stdout: `repro verify-${FP} runs=40 planned=60 passed=40 failed=0 errored=0\n` } : undefined) });
    expect(stopOf(short).blocker).toContain("finished 40 of 60 runs");
    const errored = run({ override: (job: Over["job"]) => (idOf(job).startsWith("verify-") ? { stdout: `repro verify-${FP} runs=60 planned=60 passed=0 failed=0 errored=60\n` } : undefined) });
    expect(stopOf(errored).blocker).toContain("could not run the test with the change");
  });

  it("ends a change that weakens the tests before any reviewer is asked", () => {
    const skip = run({ override: (job: Over["job"]) => (idOf(job) === "fix-diff" ? { stdout: 'diff whole 90 t0\ndiff --git a/series/merge_test.go b/series/merge_test.go\n+\tt.Skip("flaky")\n' } : undefined) });
    expect(stopOf(skip).blocker).toContain("the change weakens the tests: series/merge_test.go adds a skip");
    expect(skip.jobs.filter((j) => j.kind === "agent" && j.purpose === "review")).toHaveLength(0);
    expect(skip.calls).not.toContain("deliver-branch");
    expect(stopOf(skip).outcome).toBe("unfixed");
    const deleted = run({ fixStatus: "D\tseries/merge_test.go\nM\tseries/merge.go\n" });
    expect(stopOf(deleted).blocker).toContain("deletes a test");
  });

  it("settles the review stage for an attempt the guards ended, with no reviewer's answer in the evidence", () => {
    const skip = run({ override: (job: Over["job"]) => (idOf(job) === "fix-diff" ? { stdout: 'diff whole 90 t0\ndiff --git a/series/merge_test.go b/series/merge_test.go\n+\tt.Skip("flaky")\n' } : undefined) });
    const input = (id: string) => ({ requirementId: id, statement: "", evidence: skip.evidence, config: cfg(), request: `Scan CI failures for ${WINDOW.key}.` }) as never;
    expect(validatorById("fix-settled")!.evaluate(input("fix-verified"))).toMatchObject({ status: "passed" });
    expect(validatorById("review-converged")!.evaluate(input("review-converged"))).toMatchObject({ status: "passed", reason: expect.stringContaining("weakens the tests") });
    expect(validatorById("delivery-whole")!.evaluate(input("delivery-whole"))).toMatchObject({ status: "failed" });
  });

  it("tells the implementer and the reviewer whether the local failure is the one CI reported", () => {
    const said = (r: ReturnType<typeof simulate>, at: number) => (r.jobs.filter((j) => j.kind === "agent" && j.resultSchema !== ROOT_CAUSE_CONTRACT)[at]!.input as { assignment: string }).assignment;
    const other = run();
    expect(said(other, 0)).toContain("does NOT contain the CI failure's signature");
    expect(said(other, 1)).toContain("does NOT contain the CI failure's signature: unless the diff and the account show");
    const signature = /Signature: (.+)\n/.exec(said(other, 0))![1]!;
    const same = run({ reproTail: `--- FAIL: TestMergeSeries\n    ${signature}\n` });
    expect(said(same, 0)).toContain("prints the failure CI reported");
    expect(said(same, 1)).not.toContain("does NOT contain");
    const deliver = (r: ReturnType<typeof simulate>) => (r.jobs.find((j) => idOf(j as never) === "deliver-branch")!.input as { commands: Array<{ argv: string[] }> }).commands[0]!.argv[6]!;
    expect(deliver(same)).toContain("The failing local run prints the CI failure's signature");
    expect(deliver(other)).toContain("does not print the CI failure's signature");
  });

  it("ends a flaky fix whose diff was cut before the reviewer is asked, and says which cap stopped the candidates", () => {
    const cut = run({ override: (job: Over["job"]) => (idOf(job) === "fix-diff" ? { stdout: "diff cut 40000 of 90000 t0\n+x\n" } : undefined) });
    expect(stopOf(cut).blocker).toContain("cannot read it whole");
    expect(cut.jobs.filter((j) => j.kind === "agent" && j.purpose === "review")).toHaveLength(0);
  });

  it("needs the reviewer to say the change does not hide the failure", () => {
    expect(stopOf(run({}, { review: { verdict: "approve", addressesCause: true, findings: [] } })).blocker).toContain("did not say whether the change hides the failure");
    expect(stopOf(run({}, { review: { verdict: "approve", addressesCause: true, masksSymptom: true, findings: [] } })).blocker).toContain("hides the failure instead of fixing its cause");
    expect(stopOf(run({}, { review: { verdict: "changes", addressesCause: false, masksSymptom: false, findings: [{ severity: "high", text: "adds a sleep" }] } })).blocker).toContain("the reviewer asked for changes");
  });

  it("is still stopped by the caps, the covered-by check and the author's ownership", () => {
    const refused = run({ override: (job: Over["job"]) => (idOf(job).startsWith("fixclaim-") ? { stdout: "refused day-cap 1\n" } : undefined) });
    expect(stopOf(refused).blocker).toContain("refused (day-cap 1)");
    expect(refused.calls).not.toContain("fix-status");
    const open = [1, 2].map((n) => ({ number: n, title: "ci fix", state: "open" as const, headRef: `graphloom/ci-fix/${String(n).repeat(12)}` }));
    const capped = run({}, {}, { ...ONE_CLUSTER_WORLD, pulls: open } as World);
    expect(stopOf(capped).blocker).toContain("fix.maxOpenPulls 2");
    expect(capped.calls).not.toContain(`reproclaim-${FP}`);
    const covered: FakePull[] = [{ number: 9, title: "Fix the flaky TestMergeSeries", state: "open", headRef: "someone/fix", files: ["series/merge.go"] }];
    const taken = run({}, {}, { ...ONE_CLUSTER_WORLD, pulls: covered } as World);
    expect(stopOf(taken).blocker).toMatch(/not fixed: (covered-by|possibly-covered-by) #9/);
    expect(taken.calls).not.toContain(`reproclaim-${FP}`);
  });

  it("does nothing new in the default scope", () => {
    const r = run({ config: cfg({ scope: "established", repro: undefined }) });
    expect(r.calls.some((c) => /^(reproclaim|locate|repro|verify)-/.test(c))).toBe(false);
    expect(stopOf(r).blocker).toContain("not fixed:");
  });
});

describe("scope likely", () => {
  it("fixes a likely cause that did not reproduce only with a regression test that fails at the base", () => {
    const likely = cfg({ scope: "likely" });
    const none = run({ config: likely, reproFailed: 0, fixStatus: "A\tseries/merge_test.go\nM\tseries/merge.go\n" }, { fix: { ...fixed, reproduced: true, regressionTests: ["series/merge_test.go"] } });
    expect(none.calls.slice(none.calls.indexOf(`repro-${FP}`))).toEqual([`repro-${FP}`, `fixclaim-${FP}`, CODING_AGENT.id, "fix-status", "base-unit", "check-unit", `verify-${FP}`, "fix-diff", CODING_AGENT.id, "deliver-branch"]);
    expect(stopOf(none).blocker).toContain("not reproduced by 20 repeated runs at the base (the cause is only likely); the new regression test fails at the base; with the change 60/60 runs pass");
    const noTest = run({ config: likely, reproFailed: 0, fixStatus: "M\tseries/merge.go\n" }, { fix: { ...fixed, reproduced: true, regressionTests: ["series/merge.go"] } });
    expect(stopOf(noTest).blocker).toContain("adds or changes no test file");
    const passesAtBase = run({ config: likely, reproFailed: 0, baseExit: 0, fixStatus: "A\tseries/merge_test.go\nM\tseries/merge.go\n" }, { fix: { ...fixed, reproduced: true, regressionTests: ["series/merge_test.go"] } });
    expect(stopOf(passesAtBase).blocker).toContain("no check fails at the base");
    const unknownCause = run({ config: likely, reproFailed: 0 }, { cause: "unknown" });
    expect(stopOf(unknownCause).blocker).toContain("did not reproduce in 20 runs");
  });
  it("does not call an unreproduced failure reproduced when the verification fails", () => {
    const r = run({ config: cfg({ scope: "likely" }), reproFailed: 0, verifyFailed: 2, fixStatus: "A\tseries/merge_test.go\nM\tseries/merge.go\n" }, { fix: { ...fixed, reproduced: true, regressionTests: ["series/merge_test.go"] } });
    expect(stopOf(r).blocker).toContain("(not reproduced in 20 runs at the base)");
    expect(stopOf(r).blocker).not.toContain("reproduced 0/20");
  });
  it("treats a run or two that errored, with no failure, as not reproduced and goes on in scope likely", () => {
    const r = run({ config: cfg({ scope: "likely" }), reproFailed: 0, reproErrored: 2, fixStatus: "A\tseries/merge_test.go\nM\tseries/merge.go\n" }, { fix: { ...fixed, reproduced: true, regressionTests: ["series/merge_test.go"] } });
    expect(r.calls).toContain(`fixclaim-${FP}`);
    expect(stopOf(run({ reproFailed: 0, reproErrored: 2 })).blocker).toContain("did not reproduce in 20 runs");
  });
  it("reproduced scope does not fix what did not reproduce", () => {
    expect(stopOf(run({ reproFailed: 0 }, { cause: "established" })).blocker).toContain("did not reproduce");
  });
});

describe("validators of the evidence", () => {
  const input = (r: ReturnType<typeof simulate>, id: string, evidence = r.evidence) => ({ requirementId: id, statement: "", evidence, config: cfg(), request: `Scan CI failures for ${WINDOW.key}.` }) as never;
  it("judges a verified flaky fix, and not one whose measurement is missing, inconsistent or after the implementer", () => {
    const r = run();
    const settled = validatorById("fix-settled")!;
    expect(settled.evaluate(input(r, "fix-verified"))).toMatchObject({ status: "passed", reason: expect.stringContaining("failed 6/20 at the base") });
    const isRepro = (e: (typeof r.evidence)[number]) => (e.payload as { command?: { id?: string } }).command?.id === `repro-${FP}`;
    expect(settled.evaluate(input(r, "fix-verified", r.evidence.filter((e) => !isRepro(e))))).toMatchObject({ status: "inconclusive" });
    const swapped = r.evidence.map((e) => (isRepro(e) ? { ...e, payload: { command: { ...(e.payload as { command: object }).command, stdoutTail: "", report: { text: `repro repro-${FP} runs=20 planned=20 passed=1 failed=1 errored=1`, truncated: false } } } } : e));
    expect(settled.evaluate(input(r, "fix-verified", swapped as never))).toMatchObject({ status: "failed", reason: expect.stringContaining("do not add up") });
    const reordered = [...r.evidence.filter((e) => !isRepro(e)), ...r.evidence.filter(isRepro)];
    expect(settled.evaluate(input(r, "fix-verified", reordered))).toMatchObject({ status: "failed", reason: expect.stringContaining("after the implementer's result") });
    const moved = { ...(input(r, "fix-verified", []) as object), history: r.evidence } as never;
    expect(settled.evaluate(moved)).not.toMatchObject({ status: "passed" });
    // After the implementer's edits the reproduction at the base is history; the proof runs are bound to the candidate.
    const at = r.evidence.findIndex((e) => JSON.stringify(e.payload).includes("fix-status"));
    const split = { ...(input(r, "fix-verified", r.evidence.slice(at)) as object), history: r.evidence.slice(0, at) } as never;
    expect(settled.evaluate(split)).toMatchObject({ status: "passed" });
    expect(validatorById("review-converged")!.evaluate(input(r, "review-converged"))).toMatchObject({ status: "passed", reason: "approved" });
    expect(validatorById("delivery-whole")!.evaluate(input(r, "delivery-whole"))).toMatchObject({ status: "passed" });
  });
  it("judges the coverage of the clusters a reproduction may fix, not only the established ones", () => {
    const r = run();
    expect(validatorById("coverage-recorded")!.evaluate(input(r, "coverage-recorded"))).toMatchObject({ status: "passed" });
    const fewer = run({ config: cfg({ scope: "established", repro: undefined }) });
    expect(validatorById("coverage-recorded")!.evaluate({ ...(input(r, "coverage-recorded") as object), config: cfg({ scope: "established", repro: undefined }) } as never)).toMatchObject({ status: "failed" });
    expect(fewer.receipts.map((x) => x.stageId)).not.toContain("fix");
  });
  it("judges a consistent cluster's established fix as before, with no reproduction", () => {
    const r = simulate({ config: cfg({ scope: "established", repro: undefined }, { scope: "recurring", minFailures: 3, minRuns: 2 }), world: CONSISTENT_WORLD, executors, repo: { "series/merge.go": ["package series", "func Merge(a, b []int) int {", "\treturn len(a) + len(b) + 1", "}"] }, agent: ((job: { resultSchema?: string }) => ({ output: job.resultSchema === ROOT_CAUSE_CONTRACT ? { ...causeOf("established"), fingerprint: FP } : job.resultSchema === FIX_CONTRACT ? { fingerprint: FP, summary: "s", cause: "c", reproduced: true, regressionTests: ["series/merge_test.go"] } : { fingerprint: FP, verdict: "approve", addressesCause: true, findings: [] } })) as never });
    expect((r.last.action as { stop: { outcome: string } }).stop.outcome).toBe("proposed");
    expect(r.calls.some((c) => /^(reproclaim|locate|repro|verify)-/.test(c))).toBe(false);
    expect(REVIEW_CONTRACT).toBe("ci-fix-review-v1");
  });
});

describe("several candidates", () => {
  const two: World = { ...ONE_CLUSTER_WORLD, jobs: [...ONE_CLUSTER_WORLD.jobs, { ...ONE_CLUSTER_WORLD.jobs[0]!, id: 1002 }], logs: { ...ONE_CLUSTER_WORLD.logs, 1002: ONE_CLUSTER_WORLD.logs[1001]!.replaceAll("TestMergeSeries", "TestOther") } } as World;
  const go = (over: Record<string, unknown> = {}) =>
    simulate({
      config: cfg({}, { maxPerRun: 2 }),
      world: two,
      executors,
      repo: { "series/merge.go": ["package series", "func Merge(a, b []int) int {", "\treturn len(a) + len(b) + 1", "}"] },
      fixStatus: "M\tseries/merge.go\n",
      agent: ((job: { resultSchema?: string; jobId?: string }) => {
        const fp = String(job.jobId).replace(/^(analyze|fix|review)-/, "");
        if (job.resultSchema === ROOT_CAUSE_CONTRACT) return { output: { ...causeOf("likely"), fingerprint: fp } };
        if (job.resultSchema === FIX_CONTRACT) return { output: { fingerprint: fp, ...fixed } };
        return { output: { fingerprint: fp, ...approved } };
      }) as never,
      ...over,
    } as never);

  it("moves on to the next cluster when one does not reproduce, and fixes the first that does", () => {
    let n = 0;
    const r = go({ override: (job: Over["job"]) => (idOf(job).startsWith("repro-") ? (n++ === 0 ? { stdout: "repro x runs=20 planned=20 passed=20 failed=0 errored=0\n".replace(" x ", ` ${idOf(job)} `) } : undefined) : undefined) });
    expect(r.calls.filter((c) => c.startsWith("reproclaim-"))).toHaveLength(2);
    expect(stopOf(r).outcome).toBe("proposed");
    expect(stopOf(r).blocker).toContain("not fixed: did not reproduce in 20 runs");
    expect(stopOf(r).blocker).toContain("fixed: reproduced at the base");
  });

  it("names the cluster it did not attempt once one is fixed: one attempt a run", () => {
    const r = go();
    expect(stopOf(r).outcome).toBe("proposed");
    expect(stopOf(r).blocker).toMatch(/not fixed: not attempted, one fix attempt a run \([0-9a-f]{12} was tried\)/);
    expect(stopOf(r).blocker.length).toBeLessThanOrEqual(1900);
  });

  it("starts no reproduction once the day's are used", () => {
    const r = go({ override: (job: Over["job"]) => (idOf(job).startsWith("reproclaim-") ? { stdout: "refused day-cap 3\n" } : undefined) });
    expect(r.calls.filter((c) => c.startsWith("reproclaim-"))).toHaveLength(1);
    expect(r.calls.filter((c) => c.startsWith("fixcheck-"))).toHaveLength(1);
    expect(stopOf(r).blocker).toContain("the day's reproductions are used");
    const fixes = go({ override: (job: Over["job"]) => (idOf(job).startsWith("fixcheck-") ? { stdout: "refused day-cap 1\n" } : undefined) });
    expect(stopOf(fixes).blocker).toContain("the day's fixes are claimed (fix.maxPerDay)");
    expect(fixes.calls.filter((c) => c.startsWith("fixcheck-"))).toHaveLength(1);
    expect(fixes.calls.some((c) => c.startsWith("reproclaim-"))).toBe(false);
  });
});

describe("the claims of a reproduction", () => {
  let repo = "";
  beforeEach(() => {
    repo = mkdtempSync(path.join(tmpdir(), "ci-repro-claim-"));
    execFileSync("git", ["init", "-q", repo]);
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));
  const sh = (argv: string[]) => spawnSync(argv[0]!, argv.slice(1), { cwd: repo, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
  const w = windowAt(Date.parse("2026-12-28T14:00:00Z"));
  const A = "aaaaaaaaaaaa";

  it("keeps its own tree and cap, and a dry check of the fix's claim writes nothing", () => {
    sh(ledgerWriteCommand(w, [], [], "h", 14).argv);
    const ref = () => execFileSync("git", ["rev-parse", "refs/graphloom/ci-failures"], { cwd: repo, encoding: "utf8" }).trim();
    const before = ref();
    expect(sh(claimCommand(w, A, 1, 7, 14, "fixes", A, true).argv).stdout).toMatch(/^free\nhead \S+\n$/);
    expect(ref()).toBe(before);
    expect(sh(claimCommand(w, A, 1, 7, 14, "repros").argv).stdout).toMatch(/^claimed [0-9a-f]{40}\n/);
    expect(sh(claimCommand(w, A, 1, 7, 14, "repros").argv).stdout).toBe("refused claimed 2026-12-28\n");
    expect(sh(claimCommand(w, "bbbbbbbbbbbb", 1, 7, 14, "repros").argv).stdout).toBe("refused day-cap 1\n");
    // A reproduction's claim is not a fix's, and a fix's claim then refuses the dry check.
    expect(sh(claimCommand(w, A, 1, 7, 14, "fixes", A, true).argv).stdout).toMatch(/^free\n/);
    expect(sh(claimCommand(w, A, 1, 7, 14, "fixes").argv).stdout).toMatch(/^claimed /);
    expect(sh(claimCommand(w, A, 1, 7, 14, "fixes", A, true).argv).stdout).toBe("refused claimed 2026-12-28\n");
    expect(sh(claimCommand(w, "cccccccccccc", 1, 7, 14, "fixes", "cccccccccccc", true).argv).stdout).toBe("refused day-cap 1\n");
    expect(sh(claimCommand(w, A, 1, 7, 14, "repros").argv).stdout).toBe("refused claimed 2026-12-28\n");
  });
});
