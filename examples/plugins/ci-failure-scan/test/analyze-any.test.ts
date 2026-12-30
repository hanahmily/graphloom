// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { CODING_AGENT, COVERED_READS, GET_JOB_LOG, LIST_JOBS, LIST_PULLS, LIST_PULL_FILES, LIST_WORKFLOW_RUNS, PUBLISH_REPORT, ROOT_CAUSE_CONTRACT } from "../src/constants.js";
import { candidatesOf, judge, parseRootCause, ROOT_CAUSE_SCHEMA, type Analysis, type RootCause } from "../src/analyze.js";
import { parseProfile, simulate, validatorById } from "../src/index.js";
import { renderAnalyses, planPage } from "../src/page.js";
import type { Cluster } from "../src/cluster.js";
import { readLedger } from "../src/ledger.js";
import { commandEvidence, CONSISTENT_WORLD, ONE_CLUSTER_WORLD, PR_SINGLE_WORLD, SINGLE_BOTH_WORLD, WINDOW, sampleConfig, type World } from "../src/samples.js";

const FP = "fdf026ad633b";
const any = (over: Record<string, unknown> = {}, rest: Record<string, unknown> = {}) => sampleConfig({ analyze: { enabled: true, scope: "any", minFailures: 1, minRuns: 1, ...over }, ...rest });
const served = (ids: string[] = []) => [LIST_WORKFLOW_RUNS, LIST_JOBS, GET_JOB_LOG, CODING_AGENT, ...COVERED_READS, PUBLISH_REPORT].filter((e) => !ids.includes(e.id)).map((e) => ({ id: e.id, version: e.version, effectGranted: true })) as never;
const stopOf = (r: ReturnType<typeof simulate>) => (r.last.action as { stop: { blocker: string; outcome: string } }).stop;
const pullAnswer = { verdict: "yes", statement: "the pull request rewrote Merge, the function the test calls", citations: [{ source: "pull", fingerprint: "", path: "series/merge.go", line: 0, quote: "" }, { source: "repo", fingerprint: "", path: "series/merge.go", line: 3, quote: "len(a) + len(b) + 1" }, { source: "excerpt", fingerprint: FP, path: "", line: 0, quote: "expected 3 series, got 4" }] };
const answer = (over: Record<string, unknown> = {}) => ({
  fingerprint: FP,
  merges: [],
  rootCause: "Merge counts one series too many",
  claims: [{ statement: "the test sees 4 where 3 are expected", citations: [{ source: "excerpt", fingerprint: FP, path: "", line: 0, quote: "expected 3 series, got 4" }] }],
  introducedByPull: pullAnswer,
  proposedChange: "drop the + 1 in Merge",
  confidence: "established",
  ...over,
});
const REPO = { "series/merge.go": ["package series", "func Merge(a, b []int) int {", "\treturn len(a) + len(b) + 1", "}"] };
const run = (world: World, over: Record<string, unknown> = {}) => simulate({ config: any(), world, executors: served(), repo: REPO, agent: () => ({ output: answer() }), ...over } as never);
const cluster = (over: Partial<Cluster> = {}): Cluster => ({ fingerprint: FP, kind: "go-test", unit: "TestX", signature: "s", class: "unknown", owner: "repo", ownerReason: "", failures: 1, runs: 1, byKind: { pull_request: 0, base: 1, scheduled: 0, flaky: 0 }, firstSeen: "2026-12-28T10:00:00Z", lastSeen: "2026-12-28T10:00:00Z", jobs: [], excerpt: [], ...over }) as Cluster;
const none = { history: new Map(), claims: new Map<string, string>() };

describe("analyze.scope", () => {
  it("is recurring by default, accepts any, and refuses another value", () => {
    expect(parseProfile(sampleConfig({ analyze: { enabled: true } })).analyze.scope).toBe("recurring");
    expect(parseProfile(any()).analyze).toMatchObject({ scope: "any", minFailures: 1, minRuns: 1 });
    expect(() => parseProfile(any({ scope: "all" }))).toThrow(/analyze.scope/);
    // A profile that only sets the scope analyses a failure seen once; the thresholds are the profile's when it sets them.
    expect(parseProfile(sampleConfig({ analyze: { enabled: true, scope: "any" } })).analyze).toMatchObject({ minFailures: 1, minRuns: 1 });
    expect(parseProfile(sampleConfig({ analyze: { enabled: true, scope: "any", minFailures: 2 } })).analyze).toMatchObject({ minFailures: 2, minRuns: 1 });
  });
});

describe("eligibility under both scopes", () => {
  const recurring = parseProfile(sampleConfig({ analyze: { enabled: true, minFailures: 1, minRuns: 1 } }));
  const wide = parseProfile(any());
  it("recurring: a single failure (unknown) and a pull request's cluster are never candidates, as before", () => {
    expect(candidatesOf(recurring, [cluster()], none)).toHaveLength(0);
    expect(candidatesOf(recurring, [cluster({ class: "consistent", owner: "author" })], none)).toHaveLength(0);
    expect(candidatesOf(recurring, [cluster({ class: "consistent" })], none)).toHaveLength(1);
  });
  it("any: unknown and author-owned clusters qualify with the thresholds the profile sets; infra and claimed ones never", () => {
    expect(candidatesOf(wide, [cluster()], none)).toHaveLength(1);
    expect(candidatesOf(wide, [cluster({ owner: "author" })], none)).toHaveLength(1);
    expect(candidatesOf(wide, [cluster({ class: "infra" })], none)).toHaveLength(0);
    expect(candidatesOf(wide, [cluster()], { history: new Map(), claims: new Map([[FP, "2026-12-27"]]) })).toHaveLength(0);
    expect(candidatesOf(parseProfile(any({ flaky: false })), [cluster({ class: "flaky" })], none)).toHaveLength(0);
    const strict = parseProfile(any({ minFailures: 2, minRuns: 2 }));
    expect(candidatesOf(strict, [cluster()], none)).toHaveLength(0);
    expect(candidatesOf(strict, [cluster({ failures: 2, runs: 2 })], none)).toHaveLength(1);
  });
  it("any: a pull request's cluster is claimed per pull request, so a second pull request failing the same test is analysed too", () => {
    const pull = (number: number) => [{ number, actor: "a", headSha: null, headBranch: null, headRepository: null, runId: 1 }];
    const claimed = { history: new Map(), claims: new Map([[`${FP}-p10`, "2026-12-28"]]) };
    expect(candidatesOf(wide, [cluster({ owner: "author" })], claimed, () => pull(10))).toHaveLength(0);
    expect(candidatesOf(wide, [cluster({ owner: "author" })], claimed, () => pull(12))).toMatchObject([{ claimKey: `${FP}-p12` }]);
    // The repository's cluster stays keyed on its fingerprint.
    expect(candidatesOf(wide, [cluster()], { history: new Map(), claims: new Map([[FP, "2026-12-28"]]) }, () => pull(10))).toHaveLength(0);
  });
  it("any: the repository's first, then the most recent, then the most failures, so the caps fall on the newest repository failure", () => {
    const list = candidatesOf(wide, [
      cluster({ fingerprint: "a".repeat(12), owner: "author", lastSeen: "2026-12-28T14:00:00Z" }),
      cluster({ fingerprint: "b".repeat(12), lastSeen: "2026-12-28T09:00:00Z", failures: 9 }),
      cluster({ fingerprint: "c".repeat(12), lastSeen: "2026-12-28T12:00:00Z" }),
    ], none);
    expect(list.map((c) => c.cluster.fingerprint[0])).toEqual(["c", "b", "a"]);
  });
});

describe("claims of a pull request's cluster", () => {
  it("reads a claim keyed on the fingerprint and the pull request back from the ledger", () => {
    const out = `ledger ${"b".repeat(40)}\nclaim 2026-12-28 ${FP}-p731\nclaim 2026-12-28 ${FP}\nend\n`;
    const l = readLedger([commandEvidence("e1", "ledger-read", { exitCode: 0, stdout: out })]);
    expect(l.ok && [...l.value.claims.keys()].sort()).toEqual([FP, `${FP}-p731`].sort());
  });
});

describe("the pull request's verdict", () => {
  const given = { texts: new Map([[FP, "expected 3 series, got 4"]]), fingerprints: new Set([FP]), author: true, pullFiles: new Set(["series/merge.go"]) };
  const cites = new Map([["series/merge.go:3", { state: "ok" as const, text: "\treturn len(a) + len(b) + 1" }]]);
  const judged = (over: Record<string, unknown>, g: Partial<typeof given> = {}) => judge(parseRootCause(answer(over)) as RootCause, { ...given, ...g }, FP, cites);
  it("is part of the contract: the schema requires it and the parser reads it", () => {
    expect(JSON.parse(ROOT_CAUSE_SCHEMA).required).toContain("introducedByPull");
    expect((parseRootCause(answer()) as RootCause).introducedByPull.verdict).toBe("yes");
    expect(parseRootCause(answer({ introducedByPull: { verdict: "maybe", statement: "", citations: [] } }))).toMatchObject({ problem: expect.stringContaining("introducedByPull") });
    expect(parseRootCause(answer({ introducedByPull: { verdict: "no", statement: "x", citations: [{ source: "web" }] } }))).toMatchObject({ problem: expect.stringContaining("malformed") });
    // A result from before 0.7.0 has none: it reads as not applicable.
    const { introducedByPull: _gone, ...old } = answer();
    expect((parseRootCause(old) as RootCause).introducedByPull.verdict).toBe("not-applicable");
  });
  it("holds yes when a changed file and a quote that holds are cited", () => {
    expect(judged({})).toMatchObject({ introducedByPull: "yes", pullProblems: [] });
  });
  it("holds a yes without a changed file, or naming one the pull request did not change, as unverified", () => {
    expect(judged({ introducedByPull: { ...pullAnswer, citations: [pullAnswer.citations[2]] } })).toMatchObject({ introducedByPull: "unverified", pullProblems: expect.arrayContaining([expect.stringContaining("cites no file the pull request changed")]) });
    expect(judged({ introducedByPull: { ...pullAnswer, citations: [{ ...pullAnswer.citations[0]!, path: "other.go" }] } })).toMatchObject({ introducedByPull: "unverified", pullProblems: expect.arrayContaining([expect.stringContaining("not a file the pull request changed")]) });
    expect(judged({}, { pullFiles: new Set() })).toMatchObject({ introducedByPull: "unverified" });
  });
  it("does not take a mention of a changed file's base name as a tie", () => {
    const j = judged({ introducedByPull: { ...pullAnswer, citations: [pullAnswer.citations[0], pullAnswer.citations[2]] } }, { pullFiles: new Set(["go.mod", "series/merge.go"]), texts: new Map([[FP, "expected 3 series, got 4 (see go.mod and merge.go)"]]) });
    expect(j).toMatchObject({ introducedByPull: "unverified" });
  });
  it("ties by a path:line at a path boundary, root-level files included, and not by a longer path that ends the same", () => {
    const only = { ...pullAnswer, citations: [pullAnswer.citations[0], pullAnswer.citations[2]] };
    const tie = (text: string, files: string[]) => judged({ introducedByPull: { ...only, citations: [{ ...pullAnswer.citations[0]!, path: files[0]! }, pullAnswer.citations[2]] } }, { pullFiles: new Set(files), texts: new Map([[FP, `expected 3 series, got 4 ${text}`]]) }).introducedByPull;
    expect(tie("at main.go:12", ["main.go"])).toBe("yes");
    expect(tie("at vendor/x/api/server.go:12", ["api/server.go"])).toBe("unverified");
    expect(tie("(see go.mod)", ["go.mod"])).toBe("unverified");
  });
  it("takes a pull citation only in the verdict: a claim of the cause cites excerpts or repository lines", () => {
    const j = judged({ claims: [{ statement: "the change broke Merge", citations: [pullAnswer.citations[0]] }] });
    expect(j).toMatchObject({ verdict: "unverified", problems: [expect.stringContaining("claims cite excerpts or repository lines")] });
  });
  it("holds a yes that cites a changed file but ties it to the failure by nothing, and a no that cites only a file", () => {
    expect(judged({ introducedByPull: { ...pullAnswer, citations: [pullAnswer.citations[0], pullAnswer.citations[2]] } })).toMatchObject({ introducedByPull: "unverified", pullProblems: expect.arrayContaining([expect.stringContaining("ties no changed file")]) });
    // An excerpt that names a changed file ties it too.
    expect(judged({ introducedByPull: { ...pullAnswer, citations: [pullAnswer.citations[0], pullAnswer.citations[2]] } }, { texts: new Map([[FP, "expected 3 series, got 4 at series/merge.go:3"]]) })).toMatchObject({ introducedByPull: "yes" });
    expect(judged({ introducedByPull: { ...pullAnswer, citations: [pullAnswer.citations[0]] } })).toMatchObject({ introducedByPull: "unverified" });
    expect(judged({ introducedByPull: { verdict: "no", statement: "x", citations: [pullAnswer.citations[0]] } })).toMatchObject({ introducedByPull: "unverified" });
  });
  it("holds no when the evidence holds, and not when its quote is not in the excerpt or it cites nothing", () => {
    const no = { verdict: "no", statement: "the same assertion failed on the base branch", citations: [{ source: "excerpt", fingerprint: FP, path: "", line: 0, quote: "expected 3 series, got 4" }] };
    expect(judged({ introducedByPull: no })).toMatchObject({ introducedByPull: "no" });
    expect(judged({ introducedByPull: { ...no, citations: [{ ...no.citations[0]!, quote: "words nobody wrote" }] } })).toMatchObject({ introducedByPull: "unverified", pullProblems: expect.arrayContaining([expect.stringContaining("not in the excerpt")]) });
    expect(judged({ introducedByPull: { ...no, citations: [] } })).toMatchObject({ introducedByPull: "unverified", pullProblems: expect.arrayContaining([expect.stringContaining("no citation")]) });
    expect(judged({ introducedByPull: { ...no, statement: "" } })).toMatchObject({ introducedByPull: "unverified" });
  });
  it("accepts unknown with no evidence, refuses not-applicable for a pull request's cluster, and ignores the field for the repository's", () => {
    expect(judged({ introducedByPull: { verdict: "unknown", statement: "", citations: [] } })).toMatchObject({ introducedByPull: "unknown", pullProblems: [] });
    expect(judged({ introducedByPull: { verdict: "not-applicable", statement: "", citations: [] } })).toMatchObject({ introducedByPull: "unverified" });
    expect(judged({ introducedByPull: { verdict: "yes", statement: "", citations: [] } }, { author: false })).toMatchObject({ introducedByPull: "not-applicable", pullProblems: [] });
  });
  it("does not change how the cause itself is judged", () => {
    const j = judged({ introducedByPull: { ...pullAnswer, citations: [] } });
    expect(j).toMatchObject({ verdict: "established", problems: [], introducedByPull: "unverified" });
  });
});

describe("a pull request's single failure through Analyze", () => {
  it("is claimed, given the pull request's changed files and the maintainer's question, answered, and ends analyzed: no covered check, no fix", () => {
    const r = run(PR_SINGLE_WORLD, { config: any({}, { fix: { enabled: true, checks: [{ id: "unit", argv: ["true"] }] } }) });
    expect(r.calls.slice(-4)).toEqual([`claim-${FP}`, LIST_PULL_FILES.id, CODING_AGENT.id, `cite-${FP}`]);
    const claim = r.jobs.find((j) => (j.input as { commands?: Array<{ id: string; argv: string[] }> }).commands?.[0]?.id === `claim-${FP}`)!;
    expect((claim.input as { commands: Array<{ argv: string[] }> }).commands[0]!.argv).toContain(`${FP}-p731`);
    expect(r.reads[LIST_PULL_FILES.id]).toHaveLength(1);
    expect(r.reads[LIST_PULLS.id]).toBeUndefined();
    const job = r.jobs.find((j) => j.kind === "agent")!;
    const text = (job.input as { assignment: string }).assignment;
    expect(text).toContain("PULL REQUEST's");
    expect(text).toContain("#731 by gina: head gina/app:gina/merge-rewrite at cccccccccccc");
    expect(text).toContain("series/merge.go");
    expect(text).toContain("introducedByPull");
    expect(text).toContain("It holds no record of passing runs");
    expect(job).toMatchObject({ readOnly: true, resultSchema: ROOT_CAUSE_CONTRACT });
    expect(stopOf(r).outcome).toBe("analyzed");
    expect(stopOf(r).blocker).toContain("[pull request #731: introduced by its change: yes (the pull request rewrote Merge");
    expect(r.receipts.map((x) => x.stageId)).toEqual(expect.arrayContaining(["analyze"]));
    expect(r.receipts.map((x) => x.stageId)).not.toContain("covered");
    expect(r.receipts.map((x) => x.stageId)).not.toContain("fix");
    // Not one job of the covered check, the fix, the review or a delivery.
    expect(r.calls.filter((c) => c.startsWith("fixclaim-") || c.startsWith("check-") || c.startsWith("base-") || c === "deliver-branch")).toEqual([]);
  });

  it("writes nothing to GitHub: no executor but the reads runs", () => {
    const r = run(PR_SINGLE_WORLD);
    const github = r.calls.filter((c) => c.startsWith("graphloom.github/"));
    expect(github.every((c) => /\/(list-|get-)/.test(c))).toBe(true);
  });

  it("is judged by root-cause-evidenced: passed with an answer that holds, and with a yes whose evidence does not (it is unverified, not a failure of the node)", () => {
    const r = run(PR_SINGLE_WORLD, { agent: () => ({ output: answer({ introducedByPull: { ...pullAnswer, citations: [] } }) }) });
    const validator = validatorById("root-cause-evidenced");
    const input = { config: any(), request: `Scan CI failures for ${WINDOW.key}.`, evidence: r.evidence } as never;
    expect(validator!.evaluate(input)).toMatchObject({ status: "passed" });
  });

  it("gives an unsure agent the way out: unknown is a good answer and is reported as such", () => {
    const r = run(PR_SINGLE_WORLD, { agent: () => ({ output: answer({ introducedByPull: { verdict: "unknown", statement: "no base run to compare", citations: [] } }) }) });
    expect(stopOf(r).blocker).toContain("introduced by its change: unknown");
  });

  it("reports a yes with no evidence that holds as unverified", () => {
    const r = run(PR_SINGLE_WORLD, { agent: () => ({ output: answer({ introducedByPull: { ...pullAnswer, citations: [] } }) }) });
    expect(stopOf(r).blocker).toContain("introduced by its change: unverified");
  });

  it("goes on without the files when their read fails, and says they were not available", () => {
    const r = run(PR_SINGLE_WORLD, { override: (job: { executor?: { id: string } }) => (job.executor?.id === LIST_PULL_FILES.id ? { fail: "GitHub answered 502" } : undefined) });
    expect(r.calls.filter((c) => c === LIST_PULL_FILES.id)).toHaveLength(1);
    const text = (r.jobs.find((j) => j.kind === "agent")!.input as { assignment: string }).assignment;
    expect(text).toContain("NOT available (the read of them failed)");
    expect(stopOf(r).blocker).toContain("introduced by its change: unverified");
  });

  it("says Analyze was skipped when the runner does not serve list-pull-files", () => {
    const r = run(PR_SINGLE_WORLD, { executors: served([LIST_PULL_FILES.id]) });
    expect(stopOf(r).outcome).toBe("scanned");
    expect(stopOf(r).blocker).toContain(`does not serve ${LIST_PULL_FILES.id}`);
    expect(r.calls).not.toContain(CODING_AGENT.id);
    // Nothing was claimed: the cluster is analysed once the runner serves the read.
    expect(r.calls.filter((c) => c.startsWith("claim-"))).toEqual([]);
  });

  it("analyses the repository's cluster first and skips only the pull request's when the runner does not serve list-pull-files", () => {
    const r = run(SINGLE_BOTH_WORLD, { config: any({ maxPerRun: 2 }), executors: served([LIST_PULL_FILES.id]) });
    expect(r.calls.filter((c) => c === CODING_AGENT.id)).toHaveLength(1);
    expect(stopOf(r).outcome).toBe("analyzed");
    expect(stopOf(r).blocker).toContain(`not analysed (the runner does not serve ${LIST_PULL_FILES.id}`);
    expect(r.calls.filter((c) => c.startsWith("claim-"))).toHaveLength(1);
  });

  it("is not made under the default scope: the single failure ends scanned with no analysis job", () => {
    const r = run(PR_SINGLE_WORLD, { config: sampleConfig({ analyze: { enabled: true, minFailures: 1, minRuns: 1 } }) });
    expect(stopOf(r).outcome).toBe("scanned");
    expect(r.calls).not.toContain(CODING_AGENT.id);
  });
});

describe("a repository's single failure", () => {
  it("is analysed with not-applicable, looked up for coverage, and named as not fixed rather than fixed", () => {
    const config = any({}, { fix: { enabled: true, checks: [{ id: "unit", argv: ["true"] }] } });
    const r = run(ONE_CLUSTER_WORLD, { config, agent: () => ({ output: answer({ claims: [{ statement: "Merge adds one", citations: [{ source: "repo", fingerprint: "", path: "series/merge.go", line: 3, quote: "len(a) + len(b) + 1" }] }], introducedByPull: { verdict: "not-applicable", statement: "", citations: [] } }) }) });
    const text = (r.jobs.find((j) => j.kind === "agent")!.input as { assignment: string }).assignment;
    expect(text).not.toContain("PULL REQUEST's");
    expect(text).toContain('"verdict":"not-applicable"');
    expect(r.calls).not.toContain(LIST_PULL_FILES.id);
    expect(r.receipts.map((x) => x.stageId)).toContain("covered");
    expect(r.calls.filter((c) => c.startsWith("fixclaim-"))).toEqual([]);
    expect(stopOf(r).blocker).toContain("Not fixed (one failure does not show it is consistent)");
    expect(stopOf(r).blocker).not.toContain("Flaky, not fixed");
  });

  it("goes to Fix when it is consistent: Already covered? and Fix are unchanged for the repository's established causes", () => {
    const config = any({ minFailures: 3, minRuns: 2 }, { fix: { enabled: true, checks: [{ id: "unit", argv: ["true"] }] } });
    const r = run(CONSISTENT_WORLD, { config, agent: (job: { resultSchema?: string }) => ({ output: job.resultSchema === ROOT_CAUSE_CONTRACT ? answer({ claims: [{ statement: "Merge adds one", citations: [{ source: "repo", fingerprint: "", path: "series/merge.go", line: 3, quote: "len(a) + len(b) + 1" }] }], introducedByPull: { verdict: "not-applicable", statement: "", citations: [] } }) : {} }), maxSteps: 60 });
    expect(r.calls.some((c) => c.startsWith("fixclaim-"))).toBe(true);
  });

  it("is analysed before a pull request's when the cap allows one", () => {
    const r = run(SINGLE_BOTH_WORLD, { agent: () => ({ output: answer() }) });
    const claims = r.calls.filter((c) => c.startsWith("claim-"));
    expect(claims).toHaveLength(1);
    const job = r.jobs.find((j) => j.kind === "agent")!;
    expect((job.input as { assignment: string }).assignment).not.toContain("PULL REQUEST's");
  });
});

describe("the analysis on the day's page", () => {
  const withPage = (): Record<string, unknown> => any({}, { report: { publish: true, repo: "acme/pages" } });
  it("is published again after Analyze, beside the first page, and never takes a failure's place", () => {
    const r = run(PR_SINGLE_WORLD, { config: withPage() });
    const publishes = r.jobs.filter((j) => j.executor?.id === PUBLISH_REPORT.id);
    expect(publishes.map((j) => j.stageId)).toEqual(["summarize", "analyze"]);
    const second = publishes[1]!.input as { idempotencyKey: string; files: Array<{ name: string; contentBase64: string }> };
    expect(second.idempotencyKey).toBe("ci-2026-12-28T14Z-analysis");
    expect(second.files.map((f) => f.name)).toEqual(["index.html", "analysis-2026-12-28t14z.html"]);
    const html = Buffer.from(second.files[0]!.contentBase64, "base64").toString("utf8");
    expect(html).toContain("<h2>Analysis</h2>");
    expect(html).toContain("Introduced by the pull request's own change?");
    expect(html).toContain("YES: the pull request's own change introduced it");
    expect(stopOf(r).outcome).toBe("analyzed");
  });
  it("is not published again under the default scope: a profile of 0.6 publishes the one page, as before", () => {
    const consistent = run(CONSISTENT_WORLD, { config: sampleConfig({ analyze: { enabled: true }, report: { publish: true, repo: "acme/pages" } }) });
    expect(consistent.jobs.filter((j) => j.executor?.id === PUBLISH_REPORT.id).map((j) => j.stageId)).toEqual(["summarize"]);
  });
  it("is not published again when nothing was analysed, when the profile does not publish, or when the first page was the only grant", () => {
    expect(run(PR_SINGLE_WORLD).jobs.filter((j) => j.executor?.id === PUBLISH_REPORT.id)).toHaveLength(0);
    const failing = run(PR_SINGLE_WORLD, { config: withPage(), override: (job: { executor?: { id: string }; stageId: string }) => (job.executor?.id === PUBLISH_REPORT.id && job.stageId === "analyze" ? { fail: "GitHub answered 502" } : undefined) });
    expect(failing.calls.filter((c) => c === PUBLISH_REPORT.id)).toHaveLength(3);
    expect(stopOf(failing).outcome).toBe("analyzed");
  });
  it("scrubs a secret-shaped string the agent copied from a log, in both files", () => {
    const r = run(PR_SINGLE_WORLD);
    const token = `ghp_${"a1B2".repeat(9)}`;
    const a: Analysis = { fingerprint: FP, status: "analyzed", verdict: "likely", rootCause: `it prints ${token}`, owner: "author", introducedByPull: "unknown", pullStatement: "", pullProblems: [], pulls: [731], changedFiles: 2 };
    const plan = planPage(parseProfile(withPage()), WINDOW, r.summary as never, new Map(), [a]);
    const files = (plan as unknown as { input: { files: Array<{ contentBase64: string }> } }).input.files.map((f) => Buffer.from(f.contentBase64, "base64").toString("utf8"));
    expect(files).toHaveLength(2);
    for (const html of files) {
      expect(html).not.toContain(token);
      expect(html).toContain("it prints");
    }
  });
  it("renders the answer for every status, escapes what the agent wrote, and gives the verdict words", () => {
    const r = run(PR_SINGLE_WORLD);
    const summary = r.summary as never;
    const a: Analysis = { fingerprint: FP, status: "analyzed", verdict: "likely", rootCause: "<script>x</script> broke it", proposedChange: "revert", owner: "author", introducedByPull: "no", pullStatement: "it fails on main too", pullProblems: [], pulls: [731], changedFiles: 0 };
    const html = renderAnalyses(summary, [a, { fingerprint: "b".repeat(12), status: "failed", reason: "the agent failed" }, { fingerprint: "c".repeat(12), status: "refused", reason: "claimed" }]);
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("NO: it comes from the base branch");
    expect(html).toContain("changed files were not available");
    expect(html).toContain("The analysis failed: the agent failed");
    expect(html).not.toContain("cccccccccccc");
    expect(renderAnalyses(summary, [])).toBe("");
    const plan = planPage(parseProfile(withPage()), WINDOW, summary, new Map(), []);
    expect(plan).toMatchObject({ state: "publish", input: { idempotencyKey: "ci-2026-12-28T14Z-analysis" } });
  });
});
