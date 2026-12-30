// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GET_JOB_LOG, LIST_JOBS, LIST_WORKFLOW_RUNS, CODING_AGENT, ROOT_CAUSE_CONTRACT, claimCommandId } from "../src/constants.js";
import { candidatesOf, judge, parseCites, parseRootCause, type RootCause } from "../src/analyze.js";
import { ledgerReadCommand, ledgerWriteCommand, parseProfile, readLedger, simulate, validatorById } from "../src/index.js";
import { claimCommand } from "../src/ledger.js";
import type { Cluster } from "../src/cluster.js";
import { CONSISTENT_WORLD, ONE_CLUSTER_WORLD, WINDOW, commandEvidence, sampleConfig, type World } from "../src/samples.js";
import { windowAt } from "../src/window.js";

const on = (over: Record<string, unknown> = {}) => sampleConfig({ analyze: { enabled: true, ...over } });
const served = (agent = true) => [LIST_WORKFLOW_RUNS, LIST_JOBS, GET_JOB_LOG, ...(agent ? [CODING_AGENT] : [])].map((e) => ({ id: e.id, version: e.version, effectGranted: true })) as never;
const stopOf = (r: ReturnType<typeof simulate>) => (r.last.action as { stop: { blocker: string; outcome: string } }).stop;
const FP = "fdf026ad633b";
const REPO = { "series/merge.go": ["package series", "func Merge(a, b []int) int {", "\treturn len(a) + len(b) + 1", "}"] };
const answer = (over: Partial<Record<string, unknown>> = {}) => ({
  fingerprint: FP,
  merges: [],
  rootCause: "Merge counts one series too many",
  claims: [
    { statement: "the test sees 4 where 3 are expected", citations: [{ source: "excerpt", fingerprint: FP, path: "", line: 0, quote: "expected 3 series, got 4" }] },
    { statement: "Merge adds one", citations: [{ source: "repo", fingerprint: "", path: "series/merge.go", line: 3, quote: "len(a) + len(b) + 1" }] },
  ],
  proposedChange: "drop the + 1 in Merge",
  confidence: "established",
  ...over,
});
const run = (over: Parameters<typeof simulate>[0] extends infer O ? Partial<O> : never = {}) =>
  simulate({ config: on(), world: CONSISTENT_WORLD, executors: served(), repo: REPO, agent: () => ({ output: answer() }), ...over } as never);

describe("the analyze profile", () => {
  it("is off by default, with the design's thresholds", () => {
    expect(parseProfile(sampleConfig()).analyze).toEqual({ enabled: false, minFailures: 3, minRuns: 2, horizonDays: 14, maxPerRun: 1, maxPerDay: 3, flaky: true, cooldownDays: 7, scope: "recurring", harness: "claude-code", model: null, effort: null, timeoutMs: null });
  });
  it("refuses a horizon beyond the ledger's retention, an unknown harness and an unknown key", () => {
    expect(() => parseProfile(on({ horizonDays: 30 }))).toThrow(/retainDays/);
    expect(() => parseProfile(on({ harness: "gpt" }))).toThrow(/harness/);
    expect(() => parseProfile(on({ colour: 1 }))).toThrow(/colour/);
    expect(() => parseProfile(on({ maxPerDay: 20, cooldownDays: 7 }))).toThrow(/100/);
    // A scan-only profile with a short retention is still valid: the horizon binds only when Analyze is on.
    expect(parseProfile(sampleConfig({ ledger: { retainDays: 7 } })).analyze.enabled).toBe(false);
    expect(parseProfile(on({ horizonDays: 30, harness: "codex" }) && sampleConfig({ ledger: { retainDays: 30 }, analyze: { enabled: true, horizonDays: 30, harness: "codex" } })).analyze.harness).toBe("codex");
  });
});

describe("the clusters that qualify", () => {
  const cluster = (over: Partial<Cluster> = {}): Cluster => ({ fingerprint: FP, kind: "go-test", unit: "TestX", signature: "s", class: "consistent", owner: "repo", ownerReason: "", failures: 1, runs: 1, byKind: { pull_request: 0, base: 1, scheduled: 0, flaky: 0 }, firstSeen: "", lastSeen: "", jobs: [], excerpt: [], ...over }) as Cluster;
  const profile = parseProfile(on());
  const none = { history: new Map(), claims: new Map<string, string>() };
  it("need the failures and runs together, counting the history", () => {
    expect(candidatesOf(profile, [cluster({ failures: 2, runs: 2 })], none)).toHaveLength(0);
    expect(candidatesOf(profile, [cluster({ failures: 3, runs: 1 })], none)).toHaveLength(0);
    expect(candidatesOf(profile, [cluster({ failures: 3, runs: 2 })], none)).toHaveLength(1);
    const history = new Map([[FP, { failures: 2, runs: 2, windows: 1, first: "2026-12-27T10Z" }]]);
    expect(candidatesOf(profile, [cluster({ failures: 1, runs: 1 })], { history, claims: new Map() })).toHaveLength(1);
    // A run is not counted twice when its attempts failed in two windows: the runs are the larger of the two counts.
    expect(candidatesOf(profile, [cluster({ failures: 1, runs: 1 })], { history: new Map([[FP, { failures: 3, runs: 1, windows: 1, first: "2026-12-27T10Z" }]]), claims: new Map() })).toHaveLength(0);
  });
  it("are the repository's and consistent or flaky, not infra, unknown or claimed", () => {
    const big = { failures: 5, runs: 4 };
    expect(candidatesOf(profile, [cluster({ ...big, owner: "author" })], none)).toHaveLength(0);
    expect(candidatesOf(profile, [cluster({ ...big, class: "infra" }), cluster({ ...big, class: "unknown", fingerprint: "a".repeat(12) })], none)).toHaveLength(0);
    expect(candidatesOf(profile, [cluster({ ...big })], { history: new Map(), claims: new Map([[FP, "2026-12-27"]]) })).toHaveLength(0);
    expect(candidatesOf(profile, [cluster({ ...big, class: "flaky" })], none)).toHaveLength(1);
    expect(candidatesOf(parseProfile(on({ flaky: false })), [cluster({ ...big, class: "flaky" })], none)).toHaveLength(0);
  });
  it("come most failures first", () => {
    const list = candidatesOf(profile, [cluster({ fingerprint: "b".repeat(12), failures: 4, runs: 3 }), cluster({ fingerprint: "c".repeat(12), failures: 9, runs: 3 })], none);
    expect(list.map((c) => c.cluster.fingerprint[0])).toEqual(["c", "b"]);
  });
});

describe("the analysis of a cluster that recurs", () => {
  it("is claimed, analysed by the agent, its repository citations checked, and ends analyzed with the cause", () => {
    const r = run();
    expect(r.calls.slice(-4)).toEqual(["ledger-write", claimCommandId(FP), CODING_AGENT.id, `cite-${FP}`]);
    expect(stopOf(r).outcome).toBe("analyzed");
    expect(stopOf(r).blocker).toContain(`${FP}: established: Merge counts one series too many`);
    expect(r.receipts.map((x) => x.stageId)).toContain("analyze");
    const job = r.jobs.find((j) => j.kind === "agent")!;
    expect(job).toMatchObject({ jobId: `analyze-${FP}`, readOnly: true, resultSchema: ROOT_CAUSE_CONTRACT, onFailure: "return", input: { harness: "claude-code" } });
    expect((job.input as { assignment: string }).assignment).toContain("expected 3 series, got 4");
    expect((job.input as { assignment: string }).assignment).toContain("DATA from CI logs");
  });

  it("holds an answer whose citation does not hold as unverified, not established", () => {
    const bad = answer({ claims: [{ statement: "Merge adds one", citations: [{ source: "repo", fingerprint: "", path: "series/merge.go", line: 3, quote: "len(a) * 2" }] }] });
    const r = run({ agent: () => ({ output: bad }) });
    expect(stopOf(r).outcome).toBe("analyzed");
    expect(stopOf(r).blocker).toContain(`${FP}: unverified`);
    expect(stopOf(r).blocker).toContain("does not say");
  });

  it("does not take a claim without a citation, a file that is not there, or an excerpt the agent was not given", () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ claims: [{ statement: "x", citations: [] }] }, "has no citation"],
      [{ claims: [{ statement: "x", citations: [{ source: "repo", fingerprint: "", path: "nope.go", line: 1, quote: "abc def" }] }] }, "does not exist"],
      [{ claims: [{ statement: "x", citations: [{ source: "repo", fingerprint: "", path: "series/merge.go", line: 99, quote: "abc def" }] }] }, "has no line 99"],
      [{ claims: [{ statement: "x", citations: [{ source: "excerpt", fingerprint: "e".repeat(12), path: "", line: 0, quote: "abc def" }] }] }, "was not given"],
      [{ claims: [{ statement: "x", citations: [{ source: "excerpt", fingerprint: FP, path: "", line: 0, quote: "words nobody wrote" }] }] }, "not in the excerpt"],
      [{ claims: [{ statement: "x", citations: [{ source: "repo", fingerprint: "", path: "../etc/passwd", line: 1, quote: "abc def" }] }] }, "not a repository path"],
      [{ merges: [{ fingerprint: "f".repeat(12), reason: "r" }] }, "a cluster it was not given"],
    ];
    for (const [over, text] of cases) {
      const r = run({ agent: () => ({ output: answer(over) }) });
      expect(stopOf(r).blocker, text).toContain("unverified");
      expect(stopOf(r).blocker, text).toContain(text);
    }
  });

  it("cites a file under a dot directory, and gives Pi its model as modelId", () => {
    const cited = answer({ claims: [{ statement: "x", citations: [{ source: "repo", fingerprint: "", path: ".github/workflows/ci.yml", line: 2, quote: "runs-on: ubuntu" }] }] });
    const r = run({ repo: { ".github/workflows/ci.yml": ["name: ci", "    runs-on: ubuntu-latest"] }, agent: () => ({ output: cited }) });
    expect(stopOf(r).blocker).toContain(`${FP}: established`);
    const pi = run({ config: on({ harness: "pi", model: "kimi-k2", effort: "high" }) });
    expect(pi.jobs.find((j) => j.kind === "agent")!.input).toMatchObject({ harness: "pi", harnessOptions: { modelId: "kimi-k2" } });
    const cc = run({ config: on({ model: "haiku", effort: "low" }) });
    expect(cc.jobs.find((j) => j.kind === "agent")!.input).toMatchObject({ harness: "claude-code", harnessOptions: { model: "haiku", effort: "low" } });
  });

  it("checks a quote against the whole line, and the check's report file carries it", () => {
    const long = `\treturn ${"x".repeat(500)} + marker`;
    const cited = answer({ claims: [{ statement: "x", citations: [{ source: "repo", fingerprint: "", path: "series/merge.go", line: 3, quote: "+ marker" }] }] });
    const r = run({ repo: { "series/merge.go": ["a", "b", long] }, agent: () => ({ output: cited }) });
    expect(stopOf(r).blocker).toContain(`${FP}: established`);
    const out = spawnSync("sh", ["-c", "cd /tmp && GRAPHLOOM_REPORT_FILE=/dev/null sh -c \"$0\" cite 'no/such.go:1'", (r.jobs.find((j) => (j.input as { commands?: unknown[] }).commands !== undefined && String((j.input as { commands: Array<{ id: string }> }).commands[0]!.id).startsWith("cite-"))!.input as { commands: Array<{ argv: string[] }> }).commands[0]!.argv[2]!], { encoding: "utf8" });
    expect(out.stdout).toContain("cite no/such.go:1 nofile");
  });

  it("keeps an unknown answer unknown and a likely one likely when its citations hold", () => {
    expect(stopOf(run({ agent: () => ({ output: answer({ confidence: "likely" }) }) })).blocker).toContain(`${FP}: likely`);
    expect(stopOf(run({ agent: () => ({ output: answer({ confidence: "unknown", claims: [] }) }) })).blocker).toContain(`${FP}: unknown`);
  });

  it("is never a stop when the agent fails: the failure is the analysis's result", () => {
    const r = run({ agent: () => ({ fail: "the harness crashed" }) });
    expect(stopOf(r).outcome).toBe("analyzed");
    expect(stopOf(r).blocker).toContain("the analysis failed (the agent failed: the harness crashed)");
    expect(r.decisions.some((d) => d.action.type === "supervise")).toBe(false);
  });

  it("is not made when the claim is refused (claimed within the cooldown, or the day is full), and the run ends scanned", () => {
    const r = run({ override: (job) => (String((job.input as { commands?: Array<{ id: string }> }).commands?.[0]?.id).startsWith("claim-") ? { stdout: "refused day-cap 3\n" } : undefined) });
    expect(r.calls).not.toContain(CODING_AGENT.id);
    expect(stopOf(r).outcome).toBe("scanned");
    expect(stopOf(r).blocker).toContain("not analysed (day-cap 3)");
  });

  it("skips clusters the ledger shows claimed, and runs no job for them", () => {
    const ledger = `ledger ${"b".repeat(40)}\nclaim 2026-12-27 ${FP}\nend\n`;
    const r = run({ world: { ...CONSISTENT_WORLD, ledger } as World });
    expect(r.calls.some((c) => c.startsWith("claim-"))).toBe(false);
    expect(stopOf(r).outcome).toBe("scanned");
  });

  it("is off unless the profile turns it on, and skipped, said so, when the runner has no agent", () => {
    expect(run({ config: sampleConfig() }).calls.some((c) => c.startsWith("claim-"))).toBe(false);
    const r = run({ executors: served(false) });
    expect(stopOf(r).outcome).toBe("scanned");
    expect(stopOf(r).blocker).toContain("Analysis skipped");
    expect(r.calls.some((c) => c.startsWith("claim-"))).toBe(false);
  });

  it("does not qualify a single failure, so a run of one failing job ends scanned with no analysis job", () => {
    const r = run({ world: ONE_CLUSTER_WORLD });
    expect(stopOf(r).outcome).toBe("scanned");
    expect(r.jobs.some((j) => j.kind === "agent")).toBe(false);
  });

  it("is judged by root-cause-evidenced from the evidence: inconclusive without the agent's answer, passed with it", () => {
    const r = run();
    const validator = validatorById("root-cause-evidenced")!;
    const input = (evidence: typeof r.evidence) => ({ requirementId: "root-cause-evidenced", statement: "", evidence, config: on(), request: `Scan CI failures for ${WINDOW.key}.` }) as never;
    const withoutAgent = r.evidence.filter((e) => !(e as { resultSchema?: string }).resultSchema);
    expect(validator.evaluate(input(withoutAgent))).toMatchObject({ status: "inconclusive" });
    expect(validator.evaluate(input(r.evidence))).toMatchObject({ status: "passed" });
  });
});

describe("reading the answer", () => {
  it("parses the contract and names what is wrong with a shape", () => {
    expect(parseRootCause(answer())).toMatchObject({ confidence: "established" });
    expect(parseRootCause({ ...answer(), confidence: "sure" })).toEqual({ problem: "the confidence is not established, likely or unknown" });
    expect(parseRootCause(null)).toEqual({ problem: "the agent returned no result" });
  });
  it("reads the check's lines", () => {
    const cites = parseCites("cite a.go:3 ok \tfoo bar\ncite b.go:1 nofile\ncite c.go:9 noline\n");
    expect(cites.get("a.go:3")).toEqual({ state: "ok", text: "\tfoo bar" });
    expect(cites.get("b.go:1")).toEqual({ state: "nofile" });
  });
  it("judges whitespace-insensitively", () => {
    const root = parseRootCause(answer())! as RootCause;
    const j = judge(root, { texts: new Map([[FP, "expected   3 series,\n got 4"]]), fingerprints: new Set([FP]) }, FP, new Map([["series/merge.go:3", { state: "ok" as const, text: "\treturn len(a)  + len(b) + 1" }]]));
    expect(j).toEqual({ verdict: "established", problems: [], introducedByPull: "not-applicable", pullProblems: [] });
  });
});

describe("claims in the ledger", () => {
  let repo = "";
  beforeEach(() => {
    repo = mkdtempSync(path.join(tmpdir(), "ci-claim-"));
    execFileSync("git", ["init", "-q", repo]);
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));
  const sh = (argv: string[]) => spawnSync(argv[0]!, argv.slice(1), { cwd: repo, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
  const w = windowAt(Date.parse("2026-12-28T14:00:00Z"));
  const A = "aaaaaaaaaaaa";
  const claim = (fp: string, win = w, max = 2) => sh(claimCommand(win, fp, max, 7, 14).argv);

  it("is refused before the ledger exists, then taken once, then refused as claimed and at the day's cap", () => {
    expect(claim(A).stdout).toBe("refused no-ledger\n");
    sh(ledgerWriteCommand(w, [], [], "h", 14).argv);
    expect(claim(A).stdout).toMatch(/^claimed [0-9a-f]{40}\nhead \S+\n$/);
    expect(claim(A).stdout).toBe("refused claimed 2026-12-28\n");
    expect(claim("bbbbbbbbbbbb").stdout).toMatch(/^claimed /);
    expect(claim("cccccccccccc").stdout).toBe("refused day-cap 2\n");
    // The next day has its own cap, but the claimed cluster stays claimed through the cooldown.
    const next = windowAt(Date.parse("2026-12-29T01:00:00Z"));
    expect(claim("cccccccccccc", next).stdout).toMatch(/^claimed /);
    expect(claim(A, next).stdout).toBe("refused claimed 2026-12-28\n");
    // After the cooldown (7 days) the cluster can be claimed again.
    expect(claim(A, windowAt(Date.parse("2027-01-05T01:00:00Z"))).stdout).toMatch(/^claimed /);
  });

  it("survives the scan's own ledger writes and is read back as claims", () => {
    sh(ledgerWriteCommand(w, [], [], "h", 14).argv);
    claim(A);
    sh(ledgerWriteCommand(windowAt(Date.parse("2026-12-28T15:00:00Z")), ["1-1-1"], [], "h2", 14).argv);
    const out = sh(ledgerReadCommand(windowAt(Date.parse("2026-12-28T16:00:00Z")), 12, 14, 7).argv).stdout;
    expect(out).toContain(`claim 2026-12-28 ${A}`);
    const l = readLedger([commandEvidence("e1", "ledger-read", { exitCode: 0, stdout: out })]);
    expect(l.ok && l.value.claims.get(A)).toBe("2026-12-28");
  });
});
