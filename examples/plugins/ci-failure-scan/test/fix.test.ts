// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CODING_AGENT, COVERED_READS, FIX_CONTRACT, GET_JOB_LOG, LIST_JOBS, LIST_WORKFLOW_RUNS, REVIEW_CONTRACT, ROOT_CAUSE_CONTRACT } from "../src/constants.js";
import { BASE_SCRIPT, CHECK_SCRIPT, DELIVER_SCRIPT, DIFF_SCRIPT, STATUS_SCRIPT, changedFiles, fixTargets, isProtectedPath, isTestPath } from "../src/fix.js";
import { parseProfile, simulate, validatorById } from "../src/index.js";
import { CONSISTENT_WORLD, WINDOW, sampleConfig, type FakePull, type World } from "../src/samples.js";

const FP = "fdf026ad633b";
const config = (fix: Record<string, unknown> = {}) => sampleConfig({ analyze: { enabled: true }, fix: { enabled: true, checks: [{ id: "unit", argv: ["go", "test", "./..."] }], ...fix } });
const executors = [LIST_WORKFLOW_RUNS, LIST_JOBS, GET_JOB_LOG, CODING_AGENT, ...COVERED_READS].map((e) => ({ id: e.id, version: e.version, effectGranted: true })) as never;
const rootCause = {
  fingerprint: FP,
  merges: [],
  rootCause: "Merge counts one series too many",
  claims: [{ statement: "Merge adds one", citations: [{ source: "repo", fingerprint: "", path: "series/merge.go", line: 3, quote: "len(a) + len(b) + 1" }] }],
  proposedChange: "drop the + 1",
  confidence: "established",
};
const fixed = { fingerprint: FP, summary: "Merge no longer counts one series too many", cause: "an off-by-one in Merge", reproduced: true, regressionTests: ["series/merge_test.go"] };
const approved = { fingerprint: FP, verdict: "approve", addressesCause: true, findings: [] };
type Agent = (contract: string | undefined) => { output: unknown } | { fail: string };
const run = (over: Record<string, unknown> = {}, agents: { fix?: unknown; review?: unknown | { fail: string } } = {}, pulls?: FakePull[]) =>
  simulate({
    config: config(),
    world: { ...CONSISTENT_WORLD, ...(pulls !== undefined ? { pulls } : {}) } as World,
    executors,
    repo: { "series/merge.go": ["package series", "func Merge(a, b []int) int {", "\treturn len(a) + len(b) + 1", "}"] },
    agent: ((job: { resultSchema?: string }) => {
      if (job.resultSchema === ROOT_CAUSE_CONTRACT) return { output: rootCause };
      if (job.resultSchema === FIX_CONTRACT) return { output: agents.fix ?? fixed };
      const r = agents.review ?? approved;
      return typeof r === "object" && r !== null && "fail" in r ? (r as { fail: string }) : { output: r };
    }) as never,
    ...over,
  } as never);
const stopOf = (r: ReturnType<typeof simulate>) => r.last.action as { stop: { blocker: string; outcome: string; delivery?: { branch: string; commit: string } } };

describe("the fix profile", () => {
  it("is off by default and needs the analysis, a check, and well-formed settings", () => {
    expect(parseProfile(sampleConfig()).fix).toMatchObject({ enabled: false, maxPerDay: 1, maxInFlight: 1, maxOpenPulls: 2, cooldownDays: 7, flakyReproRuns: 20, checks: [], harness: "claude-code" });
    expect(() => parseProfile(sampleConfig({ fix: { enabled: true, checks: [{ id: "u", argv: ["go"] }] } }))).toThrow(/analyze\.enabled/);
    expect(() => parseProfile(sampleConfig({ analyze: { enabled: true }, fix: { enabled: true } }))).toThrow(/fix\.checks/);
    expect(() => parseProfile(config({ checks: [{ id: "BAD", argv: ["go"] }] }))).toThrow(/id/);
    expect(() => parseProfile(config({ checks: [{ id: "u", argv: ["-rf"] }] }))).toThrow(/argv/);
    expect(() => parseProfile(config({ colour: 1 }))).toThrow(/colour/);
    expect(() => parseProfile(sampleConfig({ deliver: { mode: "draft-pr" } }))).toThrow(/not available/);
  });
});

describe("path rules", () => {
  it("never lets a fix change a workflow, CI, agent or graph-state path, and knows a test file", () => {
    for (const p of [".github/workflows/ci.yml", ".graphloom/x", ".circleci/config.yml", "Jenkinsfile", "sub/.gitlab-ci.yml", "AGENTS.md", ".claude/settings.json"]) expect(isProtectedPath(p), p).toBe(true);
    for (const p of ["series/merge.go", "docs/github.md", "src/github/x.ts"]) expect(isProtectedPath(p), p).toBe(false);
    for (const p of ["a/b_test.go", "x.test.ts", "pkg/tests/y.py", "test_z.py", "FooTest.java"]) expect(isTestPath(p), p).toBe(true);
    for (const p of ["a/b.go", "contest.go"]) expect(isTestPath(p), p).toBe(false);
    expect(changedFiles("A\tx_test.go\nM\ty.go\nnoise\n")).toEqual([["A", "x_test.go"], ["M", "y.go"]]);
  });
  it("fixes only a consistent cluster, and names a flaky one", () => {
    const mk = (fingerprint: string, cls: string) => ({ fingerprint, class: cls }) as never;
    const a = { fingerprint: "b".repeat(12) } as never;
    expect(fixTargets([{ fingerprint: "a".repeat(12) }, { fingerprint: "b".repeat(12) }], [mk("a".repeat(12), "flaky"), mk("b".repeat(12), "consistent")], [{ fingerprint: "a".repeat(12) }, a] as never)).toMatchObject({ flaky: ["a".repeat(12)] });
    expect(fixTargets([{ fingerprint: "a".repeat(12) }], [mk("a".repeat(12), "flaky")], [{ fingerprint: "a".repeat(12) }] as never)).toEqual({ flaky: ["a".repeat(12)] });
  });
});

describe("Fix, Review and Deliver", () => {
  it("claims, has the change made and proved, reviewed and committed on a local branch: proposed, nothing pushed", () => {
    const r = run();
    const tail = r.calls.slice(r.calls.indexOf(`fixclaim-${FP}`));
    expect(tail).toEqual([`fixclaim-${FP}`, CODING_AGENT.id, "fix-status", "base-unit", "check-unit", "fix-diff", CODING_AGENT.id, "deliver-branch"]);
    expect(stopOf(r).stop.outcome).toBe("proposed");
    expect(stopOf(r).stop.delivery).toEqual({ branch: `graphloom/ci-fix/${FP}`, commit: "f".repeat(40) });
    expect(r.receipts.map((x) => x.stageId)).toEqual(expect.arrayContaining(["fix", "review", "deliver"]));
    const deliver = r.jobs.find((j) => (j.input as { commands?: Array<{ id: string }> }).commands?.[0]?.id === "deliver-branch")!;
    const argv = (deliver.input as { commands: Array<{ argv: string[] }> }).commands[0]!.argv;
    expect(argv[5]).toMatch(/^fix\(ci\): Merge no longer counts/);
    expect(argv[6]).toContain(`<!-- graphloom:ci-failure-scan cluster=${FP} -->`);
    expect(r.jobs.some((j) => j.executor?.id.startsWith("graphloom.github/") && j.effect === "write")).toBe(false);
    const fixJob = r.jobs.find((j) => j.jobId === `fix-${FP}`)!;
    expect(fixJob.writeScope).toContain("!.github");
    expect(r.jobs.find((j) => j.jobId === `review-${FP}`)).toMatchObject({ readOnly: true, purpose: "review" });
  });

  it("ends unfixed, saying why, when the change cannot be proved", () => {
    const cases: Array<[string, Parameters<typeof run>[0], Parameters<typeof run>[1], string]> = [
      ["no reproduction", {}, { fix: { ...fixed, reproduced: false } }, "did not reproduce"],
      ["a workflow edit", { fixStatus: "A\tseries/merge_test.go\nM\t.github/workflows/ci.yml\n" }, undefined, "never lets a fix change"],
      ["no test file", { fixStatus: "M\tseries/merge.go\n" }, { fix: { ...fixed, regressionTests: ["series/merge.go"] } }, "no test file"],
      ["a quoted path", { fixStatus: 'A\tseries/merge_test.go\nA\t"a\\tb/AGENTS.md"\n' }, undefined, "cannot check"],
      ["nothing changed", { fixStatus: "" }, undefined, "changed nothing"],
      ["too many files", { fixStatus: Array.from({ length: 201 }, (_, i) => `A\tf${i}.go`).join("\n") + "\n" }, undefined, "more than 200"],
      ["a deleted test", { fixStatus: "A\tseries/merge_test.go\nD\tseries/old_test.go\n" }, undefined, "deletes a test"],
      ["a test the status does not show", {}, { fix: { ...fixed, regressionTests: ["series/other_test.go"] } }, "not among the changed files"],
      ["a test that passes at the base", { baseExit: 0 }, undefined, "does not reproduce the failure"],
      ["a check that fails", { checkExit: 2 }, undefined, "fails with the change (exit 2)"],
    ];
    for (const [name, over, agents, text] of cases) {
      const r = run(over, agents);
      expect(stopOf(r).stop.outcome, name).toBe("unfixed");
      expect(stopOf(r).stop.blocker, name).toContain(text);
      expect(r.calls, name).not.toContain("deliver-branch");
      expect(r.decisions.some((d) => d.action.type === "supervise"), name).toBe(false);
    }
  });

  it("ends unfixed when the reviewer asks for changes, fails, or approves a cut diff", () => {
    const changes = run({}, { review: { fingerprint: FP, verdict: "changes", addressesCause: true, findings: [{ severity: "high", text: "the test is vacuous" }] } });
    expect(stopOf(changes).stop.outcome).toBe("unfixed");
    expect(stopOf(changes).stop.blocker).toContain("the reviewer asked for changes: high: the test is vacuous");
    expect(changes.calls).not.toContain("deliver-branch");
    const failed = run({}, { review: { fail: "the harness crashed" } });
    expect(stopOf(failed).stop.blocker).toContain("the reviewer failed");
    const cut = run({ override: (job: { input?: unknown }) => ((job.input as { commands?: Array<{ id: string }> })?.commands?.[0]?.id === "fix-diff" ? { stdout: "diff cut 40000 of 90000 t0\n+x\n" } : undefined) });
    expect(stopOf(cut).stop.blocker).toContain("diff was cut");
    const moved = run({ override: (job: { input?: unknown }) => ((job.input as { commands?: Array<{ id: string }> })?.commands?.[0]?.id === "fix-diff" ? { stdout: "diff whole 5 t9\n+x\n" } : undefined) });
    expect(stopOf(moved).stop.blocker).toContain("changed the staged tree");
  });

  it("is refused by the claim, and by the open pull requests already carrying this graph's branches, and an implementer's failure is the attempt's result", () => {
    const claimRefused = run({ override: (job: { input?: unknown }) => (String((job.input as { commands?: Array<{ id: string }> })?.commands?.[0]?.id).startsWith("fixclaim-") ? { stdout: "refused day-cap 1\n" } : undefined) });
    expect(stopOf(claimRefused).stop.outcome).toBe("analyzed");
    expect(stopOf(claimRefused).stop.blocker).toContain("refused (day-cap 1)");
    expect(claimRefused.calls).not.toContain("fix-status");
    const two = run({}, {}, [1, 2].map((n) => ({ number: n, title: "ci fix", state: "open" as const, headRef: `graphloom/ci-fix/${String(n).repeat(12)}` })));
    expect(stopOf(two).stop.blocker).toContain("fix.maxOpenPulls 2");
    expect(two.calls).not.toContain(`fixclaim-${FP}`);
    const crashed = run({ agent: (job: { resultSchema?: string }) => (job.resultSchema === ROOT_CAUSE_CONTRACT ? { output: rootCause } : { fail: "the harness crashed" }) });
    expect(stopOf(crashed).stop.blocker).toContain("the implementer failed");
    expect(crashed.decisions.some((d) => d.action.type === "supervise")).toBe(false);
  });

  it("does nothing when Fix is off: an uncovered cause ends analyzed and says so", () => {
    const r = run({ config: sampleConfig({ analyze: { enabled: true } }) });
    expect(stopOf(r).stop.outcome).toBe("analyzed");
    expect(stopOf(r).stop.blocker).toContain("Fix is off");
    expect(r.calls.some((c) => c.startsWith("fixclaim-"))).toBe(false);
  });

  it("is judged by delivery-whole: it needs the marker and the branch", () => {
    const r = run();
    const validator = validatorById("delivery-whole")!;
    const input = (evidence: typeof r.evidence) => ({ requirementId: "delivery-whole", statement: "", evidence, config: config(), request: `Scan CI failures for ${WINDOW.key}.` }) as never;
    expect(validator.evaluate(input(r.evidence))).toMatchObject({ status: "passed" });
    expect(validator.evaluate(input(r.evidence.filter((e) => (e.payload as { command?: { id?: string } }).command?.id !== "deliver-branch")))).toMatchObject({ status: "inconclusive" });
    // After the implementer's edits the controller hands everything before them as history, not as evidence.
    const at = r.evidence.findIndex((e) => JSON.stringify(e.payload).includes("fix-status"));
    expect(at).toBeGreaterThan(0);
    const split = { ...(input(r.evidence.slice(at)) as object), history: r.evidence.slice(0, at) } as never;
    expect(validator.evaluate(split)).toMatchObject({ status: "passed" });
    expect(validator.evaluate({ ...(split as object), history: undefined } as never)).not.toMatchObject({ status: "passed" });
    // Verification moved to history does not settle a replaced candidate.
    expect(validator.evaluate({ ...(input([]) as object), history: r.evidence } as never)).not.toMatchObject({ status: "passed" });
    const stripped = r.evidence.map((e) => ((e.payload as { command?: { id?: string } }).command?.id === "deliver-branch" ? { ...e, payload: { command: { ...(e.payload as { command: object }).command, report: { text: `branch graphloom/ci-fix/${FP} ${"f".repeat(40)}\nno marker\n`, truncated: false } } } } : e));
    expect(validator.evaluate(input(stripped as never))).toMatchObject({ status: "failed" });
  });
});

describe("the scripts, in a real repository", () => {
  let repo = "";
  let base = "";
  beforeEach(() => {
    repo = mkdtempSync(path.join(tmpdir(), "ci-fix-"));
    const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: repo, stdio: "pipe" });
    git("init", "-q", "-b", "main");
    writeFileSync(path.join(repo, "a.txt"), "bug\n");
    mkdirSync(path.join(repo, ".graphloom"));
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
    writeFileSync(path.join(repo, "a.txt"), "fixed\n");
    writeFileSync(path.join(repo, "t_test.go"), "test\n");
    writeFileSync(path.join(repo, ".graphloom", "state"), "x\n");
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));
  const sh = (script: string, ...args: string[]) => spawnSync("sh", ["-c", script, "id", ...args], { cwd: repo, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GRAPHLOOM_REPORT_FILE: path.join(repo, "..", "report.txt") } });

  it("lists the staged change without .graphloom, runs a check at the base with only the tests applied, and the same check with the change", () => {
    expect((sh(STATUS_SCRIPT, base).stdout, changedFiles(readFileSync(path.join(repo, "..", "report.txt"), "utf8")))).toEqual([["M", "a.txt"], ["A", "t_test.go"]]);
    const check = ["sh", "-c", "grep -q fixed a.txt || ! test -f t_test.go"];
    expect(sh(BASE_SCRIPT, "unit", "t_test.go", base, ...check).stdout).toMatch(/^base unit 1\n$/m);
    expect(sh(CHECK_SCRIPT, "unit", ...check).stdout).toContain("check unit 0");
    expect(execFileSync("git", ["worktree", "list"], { cwd: repo, encoding: "utf8" }).trim().split("\n")).toHaveLength(1);
  });

  it("cuts a long diff and says so, and commits on the branch once, leaving .graphloom out and printing the pull request text", () => {
    sh(STATUS_SCRIPT, base);
    expect(sh(DIFF_SCRIPT, "20", base).stdout.split("\n")[0]).toMatch(/^diff cut 20 of \d+ [0-9a-f]{40}$/);
    expect(sh(DIFF_SCRIPT, "20000", base).stdout.split("\n")[0]).toMatch(/^diff whole \d+ [0-9a-f]{40}$/);
    const tree = sh(DIFF_SCRIPT, "20000", base).stdout.trim().split(" ").at(-1)!;
    expect(sh(DELIVER_SCRIPT, "graphloom/ci-fix/abc", "m", "b", "0".repeat(40), base).status).toBe(4);
    const out = sh(DELIVER_SCRIPT, "graphloom/ci-fix/abc", "fix(ci): x\n\nbody", "BODY <!-- m -->", tree, base).stdout;
    expect(out).toMatch(/^branch graphloom\/ci-fix\/abc [0-9a-f]{40}\n$/);
    expect(readFileSync(path.join(repo, "..", "report.txt"), "utf8")).toContain("BODY <!-- m -->");
    const files = execFileSync("git", ["show", "--name-only", "--format=%s", "graphloom/ci-fix/abc"], { cwd: repo, encoding: "utf8" }).trim().split("\n");
    expect(files[0]).toBe("fix(ci): x");
    expect(files.slice(1).filter((f) => f !== "")).toEqual(["a.txt", "t_test.go"]);
    expect(sh(DELIVER_SCRIPT, "graphloom/ci-fix/abc", "m", "b", tree, base).stdout).toMatch(/^branch graphloom\/ci-fix\/abc [0-9a-f]{40}\n$/);
    writeFileSync(path.join(repo, "a.txt"), "other\n");
    expect(sh(DELIVER_SCRIPT, "graphloom/ci-fix/abc", "m", "b", tree, base).status).not.toBe(0);
    expect(execFileSync("git", ["rev-list", "--count", "HEAD"], { cwd: repo, encoding: "utf8" }).trim()).toBe("1");
    expect(execFileSync("git", ["rev-list", "--count", "graphloom/ci-fix/abc"], { cwd: repo, encoding: "utf8" }).trim()).toBe("2");
    expect(execFileSync("git", ["branch", "--show-current"], { cwd: repo, encoding: "utf8" }).trim()).toBe("main");
  });
});
