// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { COMMAND, READ_EXECUTORS, createGraph, simulate, validatorById } from "../src/index.js";
import { LOGS, FLAKY_WORLD, MIXED_WORLD, ONE_CLUSTER_WORLD, PR_CAUSED_WORLD, QUIET_WORLD, REPO_WIDE_WORLD, WINDOW, WORKFLOWS, sampleConfig, type World } from "../src/samples.js";

const config = sampleConfig();
const stopOf = (r: ReturnType<typeof simulate>) => (r.last.action as { type: string; stop?: Record<string, unknown> });
const summaryOf = (r: ReturnType<typeof simulate>) => r.summary as { clusters: Array<Record<string, unknown>>; counts: Record<string, unknown>; headline: string; complete: boolean };

describe("a quiet window", () => {
  it("ends at Scan with outcome quiet, with only reads and the two ledger commands: no model, no summary, no log read", () => {
    const r = simulate({ config, world: QUIET_WORLD });
    expect(stopOf(r).stop).toMatchObject({ reason: "complete", outcome: "quiet", nothingToDeliver: true });
    expect(r.jobs.every((j) => j.kind === "command" && j.readOnly === true)).toBe(true);
    expect(r.jobs.some((j) => j.kind === "agent" || (j.kind as string) === "work")).toBe(false);
    expect(r.calls).not.toContain(COMMAND.summaryRecord);
    expect(r.calls).not.toContain("graphloom.github/get-job-log");
    expect(r.calls.filter((c) => c === COMMAND.ledgerWrite)).toHaveLength(1);
    expect(r.calls.at(-1)).toBe(COMMAND.ledgerWrite);
    expect(r.receipts.map((x) => x.stageId)).toEqual(["scan"]);
  });

  it("is recorded in the ledger as a scanned window with no entries, so the gap check does not read it as missed", () => {
    const r = simulate({ config, world: QUIET_WORLD });
    const write = r.jobs.find((j) => (j.input as { commands?: Array<{ id: string }> }).commands?.[0]?.id === COMMAND.ledgerWrite)!;
    const argv = (write.input as { commands: Array<{ argv: string[] }> }).commands[0]!.argv;
    // sh -c <script> <id> <ref> <message> <window> <cutoff> <headline> then the entries: none.
    expect(argv[6]).toBe(WINDOW.name);
    expect(argv.slice(9)).toEqual(["0", "0"]);
  });

  it("hands a ledger write that did not advance to the supervisor and retries nothing silently", () => {
    const r = simulate({ config, world: QUIET_WORLD, override: (job) => ((job.input as { commands?: Array<{ id: string }> }).commands?.[0]?.id === COMMAND.ledgerWrite ? { exitCode: 75, stdout: "" } : undefined) });
    expect(r.last.action.type).toBe("supervise");
  });

  it("names the gap in its result when the ledger shows windows it holds no scan of", () => {
    const ledger = `ledger ${"b".repeat(40)}\nwindow 2026-12-28T05Z\nend\n`;
    const r = simulate({ config, world: { ...QUIET_WORLD, ledger } });
    const blocker = String((r.last.action as { stop: { blocker: string } }).stop.blocker);
    expect(stopOf(r).stop).toMatchObject({ outcome: "quiet" });
    expect(blocker).toContain("earlier window(s) have no scan in the ledger");
  });

  it("names the gap after a downtime longer than the horizon: a ledger that holds no recent window is not a first run", () => {
    const ledger = `ledger ${"b".repeat(40)}\nend\n`;
    const r = simulate({ config, world: { ...QUIET_WORLD, ledger } });
    expect(String((r.last.action as { stop: { blocker: string } }).stop.blocker)).toContain("earlier window(s) have no scan in the ledger");
    // No ledger at all is a first run: nothing is missed.
    expect(String((simulate({ config, world: QUIET_WORLD }).last.action as { stop: { blocker: string } }).stop.blocker)).not.toContain("no scan in the ledger");
  });

  it("is not complete when a run has attempts older than the ones read", () => {
    const world: World = {
      runs: [{ id: 950, workflow: WORKFLOWS.base, conclusion: "failure", event: "push", attempt: 6, actor: "a", createdAt: "2026-12-28T13:40:00Z", updatedAt: "2026-12-28T14:20:00Z", headBranch: "main", headRepository: "acme/app" }],
      jobs: [],
      logs: {},
    };
    const r = simulate({ config, world });
    expect(stopOf(r).stop!["blocker"]).toContain("incomplete");
  });

  it("lists every workflow's failing conclusions, and reads the jobs only of runs still active in the window", () => {
    const r = simulate({ config, world: QUIET_WORLD });
    // 4 workflows, 3 conclusions each, and the base workflow once more for its merge queue: 15 listings. The run last updated before the window is not read for jobs.
    expect(r.reads["graphloom.github/list-workflow-runs"]).toHaveLength(15);
    expect(r.reads["graphloom.github/list-jobs"] ?? []).toHaveLength(0);
  });
});

describe("a window with failures", () => {
  it("runs Scan, Extract, Cluster and Summarize and stops scanned with the headline", () => {
    const r = simulate({ config, world: ONE_CLUSTER_WORLD });
    expect(stopOf(r).stop).toMatchObject({ reason: "complete", outcome: "scanned", nothingToDeliver: true });
    expect(r.receipts.map((x) => x.stageId)).toEqual(["scan", "extract", "cluster", "summarize"]);
    expect(r.calls.filter((c) => c === COMMAND.summaryRecord)).toHaveLength(1);
    expect(r.calls.at(-1)).toBe(COMMAND.ledgerWrite);
    expect(summaryOf(r).counts).toMatchObject({ failedJobs: 1, clusters: 1 });
  });

  it("only reads GitHub: no job of the run is a write, and every executor is one of the three reads", () => {
    for (const world of [ONE_CLUSTER_WORLD, FLAKY_WORLD, PR_CAUSED_WORLD, REPO_WIDE_WORLD, MIXED_WORLD]) {
      const r = simulate({ config, world });
      const allowed = new Set(READ_EXECUTORS.map((e) => e.id));
      for (const job of r.jobs) {
        if (job.executor !== undefined) expect(allowed.has(job.executor.id)).toBe(true);
        expect(job.effect === undefined || job.effect === "read").toBe(true);
        expect(job.purpose).toBe("diagnostic");
      }
    }
  });

  it("separates a pull request's own failure from the repository's", () => {
    const clusters = summaryOf(simulate({ config, world: PR_CAUSED_WORLD })).clusters;
    const byUnit = Object.fromEntries(clusters.map((c) => [String(c["kind"]), c["owner"]]));
    // The lint failure is on one pull request only; the build failure is also on a base run.
    expect(byUnit["lint"]).toBe("author");
    expect(byUnit["build"]).toBe("repo");
  });

  it("classifies a run by the event it ran on when a pull request workflow also runs on push", () => {
    const world: World = {
      runs: [
        { id: 900, workflow: WORKFLOWS.pull, conclusion: "failure", event: "pull_request", pullNumbers: [7], actor: "bob", createdAt: "2026-12-28T13:40:00Z", updatedAt: "2026-12-28T14:20:00Z", headBranch: "bob/x", headRepository: "acme/app" },
        { id: 901, workflow: WORKFLOWS.pull, conclusion: "failure", event: "push", actor: "carol", createdAt: "2026-12-28T13:40:00Z", updatedAt: "2026-12-28T14:21:00Z", headBranch: "main", headRepository: "acme/app" },
      ],
      jobs: [
        { id: 9001, runId: 900, name: "lint", conclusion: "failure", completedAt: "2026-12-28T14:20:00Z", failedStep: "Run lint" },
        { id: 9002, runId: 901, name: "lint", conclusion: "failure", completedAt: "2026-12-28T14:21:00Z", failedStep: "Run lint" },
      ],
      logs: { 9001: LOGS.lint(), 9002: LOGS.lint() },
    };
    const clusters = summaryOf(simulate({ config, world })).clusters;
    // One fingerprint, seen on a pull request and on a push to base: the repository's.
    expect(clusters).toHaveLength(1);
    expect(clusters[0]).toMatchObject({ owner: "repo", byKind: { pull_request: 1, base: 1 } });
  });

  it("lists a base workflow's merge queue runs, whose head branch is not the base branch's name", () => {
    const world: World = {
      runs: [{ id: 960, workflow: WORKFLOWS.base, conclusion: "failure", event: "merge_group", actor: "a", createdAt: "2026-12-28T14:10:00Z", updatedAt: "2026-12-28T14:20:00Z", headBranch: "gh-readonly-queue/main/pr-7-abc", headRepository: "acme/app" }],
      jobs: [{ id: 9601, runId: 960, name: "unit", conclusion: "failure", completedAt: "2026-12-28T14:20:00Z", failedStep: "Run build" }],
      logs: { 9601: LOGS.build() },
    };
    const clusters = summaryOf(simulate({ config, world })).clusters;
    expect(clusters).toHaveLength(1);
    expect(clusters[0]).toMatchObject({ owner: "repo", byKind: { base: 1 } });
  });

  it("takes a push to the base branch named on a pull request workflow for the repository's: one workflow, both triggers", () => {
    const mixed = sampleConfig();
    const section = (mixed["graphs"] as Record<string, Record<string, unknown>>)["ci-failure-scan"]!;
    ((section["ci"] as Record<string, Record<string, unknown>>)["scan"]!["workflows"] as Array<Record<string, unknown>>)[0]!["branches"] = ["trunk"];
    const run = (id: number, branch: string) => ({ id, workflow: WORKFLOWS.pull, conclusion: "failure", event: "push", actor: "x", createdAt: "2026-12-28T13:40:00Z", updatedAt: "2026-12-28T14:20:00Z", headBranch: branch, headRepository: "acme/app" });
    const world: World = {
      runs: [run(970, "trunk"), run(971, "feature/y")],
      jobs: [
        { id: 9701, runId: 970, name: "lint", conclusion: "failure", completedAt: "2026-12-28T14:20:00Z", failedStep: "Run lint" },
        { id: 9702, runId: 971, name: "build", conclusion: "failure", completedAt: "2026-12-28T14:20:00Z", failedStep: "Run build" },
      ],
      logs: { 9701: LOGS.lint(), 9702: LOGS.build() },
    };
    const byKind = Object.fromEntries(summaryOf(simulate({ config: mixed, world })).clusters.map((c) => [String(c["kind"]), c["owner"]]));
    expect(byKind).toEqual({ lint: "repo", build: "author" });
  });

  it("takes a push to a branch that is not a base branch for its author's, and a push to the base branch for the repository's", () => {
    const run = (id: number, branch: string, actor: string) => ({ id, workflow: WORKFLOWS.pull, conclusion: "failure", event: "push", actor, createdAt: "2026-12-28T13:40:00Z", updatedAt: "2026-12-28T14:20:00Z", headBranch: branch, headRepository: "acme/app" });
    const world: World = {
      runs: [run(910, "feature/x", "dana"), run(911, "main", "erin")],
      jobs: [
        { id: 9101, runId: 910, name: "lint", conclusion: "failure", completedAt: "2026-12-28T14:20:00Z", failedStep: "Run lint" },
        { id: 9102, runId: 911, name: "build", conclusion: "failure", completedAt: "2026-12-28T14:20:00Z", failedStep: "Run build" },
      ],
      logs: { 9101: LOGS.lint(), 9102: LOGS.build() },
    };
    const byKind = Object.fromEntries(summaryOf(simulate({ config, world })).clusters.map((c) => [String(c["kind"]), c["owner"]]));
    expect(byKind).toEqual({ lint: "author", build: "repo" });
  });

  it("takes a job that failed while its run went on from the window the run ended in, once", () => {
    // Lint failed at 14:50 in the 14:00 window; the run (another job still going) ended at 15:20, in the 15:00 window: only then is it listed.
    const world: World = {
      runs: [{ id: 930, workflow: WORKFLOWS.base, conclusion: "failure", event: "push", actor: "a", createdAt: "2026-12-28T14:30:00Z", updatedAt: "2026-12-28T15:20:00Z", headBranch: "main", headRepository: "acme/app" }],
      jobs: [
        { id: 9301, runId: 930, name: "lint", conclusion: "failure", completedAt: "2026-12-28T14:50:00Z", failedStep: "Run lint" },
        { id: 9302, runId: 930, name: "e2e", conclusion: "success", completedAt: "2026-12-28T15:20:00Z" },
      ],
      logs: { 9301: LOGS.lint() },
    };
    const window15 = "Scan CI failures for window:2026-12-28T15Z.";
    const taken = simulate({ config, world, request: window15 });
    expect(summaryOf(taken).counts).toMatchObject({ failedJobs: 1 });
    // The 14:00 window, scanned before the run ended, did not list it; scanned after, it takes it, and the 15:00 scan then finds it held.
    const seen = `ledger ${"b".repeat(40)}\nseen 930-1-9301\nwindow 2026-12-28T14Z\nend\n`;
    const held = simulate({ config, world: { ...world, ledger: seen }, request: window15 });
    expect(stopOf(held).stop).toMatchObject({ outcome: "quiet" });
    // Not a later window's: the job completed more than the margin before it.
    const far = simulate({ config, world, request: "Scan CI failures for window:2026-12-28T16Z." });
    expect(stopOf(far).stop).toMatchObject({ outcome: "quiet" });
  });

  it("takes the deferred failure of an earlier attempt too, when a rerun ended in the window", () => {
    const world: World = {
      runs: [{ id: 940, workflow: WORKFLOWS.base, conclusion: "failure", event: "push", attempt: 2, actor: "a", createdAt: "2026-12-28T13:00:00Z", updatedAt: "2026-12-28T14:20:00Z", headBranch: "main", headRepository: "acme/app" }],
      jobs: [
        { id: 9401, runId: 940, attempt: 1, name: "lint", conclusion: "failure", completedAt: "2026-12-28T13:30:00Z", failedStep: "Run lint" },
        { id: 9402, runId: 940, attempt: 2, name: "lint", conclusion: "success", completedAt: "2026-12-28T14:20:00Z" },
        { id: 9403, runId: 940, attempt: 2, name: "e2e", conclusion: "failure", completedAt: "2026-12-28T14:19:00Z", failedStep: "Run e2e" },
      ],
      logs: { 9401: LOGS.lint(), 9403: LOGS.goTest() },
    };
    expect(summaryOf(simulate({ config, world })).counts).toMatchObject({ failedJobs: 2 });
  });

  it("calls a failure consistent only when every other attempt of the job failed too: an attempt that passed it is not consistency", () => {
    const failed = (id: number, attempt: number, conclusion: string) => ({ id, runId: 920, attempt, name: "unit", conclusion, completedAt: attempt === 3 ? "2026-12-28T14:20:00Z" : "2026-12-28T13:30:00Z", failedStep: "Run tests" });
    const world = (conclusions: string[]): World => ({
      runs: [{ id: 920, workflow: WORKFLOWS.base, conclusion: "failure", event: "push", attempt: 3, actor: "a", createdAt: "2026-12-28T13:00:00Z", updatedAt: "2026-12-28T14:20:00Z", headBranch: "main", headRepository: "acme/app" }],
      jobs: conclusions.map((c, i) => failed(9200 + i, i + 1, c)),
      logs: { 9202: LOGS.goTest() },
    });
    const cls = (w: World) => summaryOf(simulate({ config, world: w })).clusters[0]!["class"];
    expect(cls(world(["failure", "failure", "failure"]))).toBe("consistent");
    expect(cls(world(["success", "failure", "failure"]))).not.toBe("consistent");
  });

  it("packs the ledger entries inside the command executor's limits: 64 arguments of 4,096 characters", () => {
    const r = simulate({ config, world: PR_CAUSED_WORLD });
    const write = r.jobs.find((j) => (j.input as { commands?: Array<{ id: string }> }).commands?.[0]?.id === COMMAND.ledgerWrite)!;
    const argv = (write.input as { commands: Array<{ argv: string[] }> }).commands[0]!.argv;
    expect(argv.length).toBeLessThanOrEqual(64);
    expect(Math.max(...argv.map((a) => a.length))).toBeLessThanOrEqual(4096);
  });

  it("calls one test failing on three authors' pull requests the repository's, one cluster across matrix cells", () => {
    const clusters = summaryOf(simulate({ config, world: REPO_WIDE_WORLD })).clusters;
    expect(clusters).toHaveLength(1);
    expect(clusters[0]).toMatchObject({ owner: "repo", failures: 3, runs: 3, kind: "test" });
  });

  it("marks a job that passed in a later attempt flaky, and the platform's failures infra", () => {
    const flaky = summaryOf(simulate({ config, world: FLAKY_WORLD })).clusters;
    expect(flaky.find((c) => c["kind"] === "test")).toMatchObject({ class: "flaky" });
    const mixed = summaryOf(simulate({ config, world: MIXED_WORLD }));
    expect(mixed.clusters.filter((c) => c["class"] === "infra").length).toBe(3);
    // An expired log is a result, not a stop.
    expect(mixed.counts["failedJobs"]).toBe(5);
  });

  it("reads each log once, within the batch limit, and never more than the profile's maxJobs", () => {
    const r = simulate({ config, world: MIXED_WORLD });
    expect(r.reads["graphloom.github/get-job-log"]).toHaveLength(4);
  });
});

describe("a window is never scanned twice", () => {
  const seen = (jobs: string[]): string => `ledger ${"b".repeat(40)}\n${jobs.map((j) => `seen ${j}`).join("\n")}\nwindow ${WINDOW.name}\nend\n`;

  it("drops the failed jobs the ledger holds before Extract: the second scan reads no log and ends quiet", () => {
    const first = simulate({ config, world: ONE_CLUSTER_WORLD });
    expect(first.calls).toContain("graphloom.github/get-job-log");
    const world: World = { ...ONE_CLUSTER_WORLD, ledger: seen(["100-1-1001"]) };
    const second = simulate({ config, world });
    expect(second.calls).not.toContain("graphloom.github/get-job-log");
    expect(stopOf(second).stop).toMatchObject({ outcome: "quiet" });
  });

  it("reads only the jobs the ledger does not hold", () => {
    const world: World = { ...PR_CAUSED_WORLD, ledger: seen(["300-1-3001"]) };
    const r = simulate({ config, world });
    expect(r.reads["graphloom.github/get-job-log"]).toHaveLength(2);
    expect(summaryOf(r).counts).toMatchObject({ failedJobs: 2 });
  });

  it("holds each failed job it read in the ledger write, one entry per run, attempt and job", () => {
    const r = simulate({ config, world: PR_CAUSED_WORLD });
    const write = r.jobs.find((j) => (j.input as { commands?: Array<{ id: string; argv: string[] }> }).commands?.[0]?.id === COMMAND.ledgerWrite)!;
    const argv = (write.input as { commands: Array<{ argv: string[] }> }).commands[0]!.argv;
    // sh -c <script> <id> <ref> <message> <window> <cutoff> <headline> <chunks> <chunk>...: the entries are one chunk, a line each.
    expect(argv.slice(9, 11)).toEqual(["1", "300-1-3001\n301-1-3002\n302-1-3003"]);
    // then the history chunks: one line per failed job, `<fingerprint>-<run>-<attempt>-<job>`.
    expect(argv[11]).toBe("1");
    expect(argv[12]!.split("\n").every((l) => /^[0-9a-f]{12}-\d+-\d+-\d+$/.test(l))).toBe(true);
  });
});

describe("failures", () => {
  it("stops before any job when the runner serves no GitHub read, naming the config key", () => {
    const r = simulate({ config, world: ONE_CLUSTER_WORLD, executors: READ_EXECUTORS.map((e) => ({ id: e.id, version: e.version, effectGranted: false })) as never });
    expect(stopOf(r).stop).toMatchObject({ needs: "authority", retryable: false });
    expect(String(stopOf(r).stop!["blocker"])).toContain("github.tokenEnv");
    expect(r.jobs).toHaveLength(0);
  });

  it("hands a failed read to the supervisor instead of looping", () => {
    const r = simulate({ config, world: ONE_CLUSTER_WORLD, override: (job) => (job.executor !== undefined ? { fail: "GitHub answered 502" } : undefined) });
    expect(r.last.action.type).toBe("supervise");
    expect(r.jobs.length).toBeLessThan(40);
  });

  it("retries a read that failed in a batch whose other reads succeeded, once, and goes on", () => {
    const r = simulate({ config, world: ONE_CLUSTER_WORLD, override: (job, i) => (job.executor !== undefined && i === 3 ? { fail: "GitHub answered 502" } : undefined) });
    expect(stopOf(r).stop).toMatchObject({ outcome: "scanned" });
    expect(r.calls.filter((c) => c === "graphloom.github/list-workflow-runs")).toHaveLength(16);
  });

  it("stops on a budget it cannot meet, never exceeding it", () => {
    const r = simulate({ config, world: ONE_CLUSTER_WORLD, jobs: 3 });
    expect(stopOf(r).type).toBe("stop");
    expect(r.jobs.length).toBeLessThanOrEqual(3);
  });

  it("refuses a task with no window in its request", () => {
    const r = simulate({ config, world: ONE_CLUSTER_WORLD, request: "Scan CI failures" });
    expect(stopOf(r).stop).toMatchObject({ reason: "incompatible task" });
  });

  it("hands a ledger that cannot be read to the supervisor", () => {
    const r = simulate({ config, world: ONE_CLUSTER_WORLD, override: (job) => ((job.input as { commands?: Array<{ id: string }> }).commands?.[0]?.id === COMMAND.ledgerRead ? { exitCode: 128, stdout: "fatal: not a git repository" } : undefined) });
    expect(r.last.action.type).toBe("supervise");
  });
});

describe("validators", () => {
  it("are the nine the graph binds, by id", () => {
    const bound = createGraph().describe(config).defaultValidators.map((b) => b.validatorId);
    expect(bound).toEqual(["window-listed", "excerpts-recorded", "clusters-recorded", "summary-recorded", "root-cause-evidenced", "coverage-recorded", "fix-settled", "review-converged", "delivery-whole"]);
    for (const id of bound) expect(validatorById(id)).toBeDefined();
    expect(validatorById("other")).toBeUndefined();
  });

  it("window arithmetic: a failure belongs to the window its failing job completed in", () => {
    // Run 502 (timed out) has a job completing at 14:20; one that completed at exactly 15:00 is the next window's.
    const edge: World = {
      runs: [{ id: 700, workflow: WORKFLOWS.base, conclusion: "failure", createdAt: "2026-12-28T14:30:00Z", updatedAt: "2026-12-28T15:00:00Z", actor: "a", event: "push", headBranch: "main", headRepository: "acme/app" }],
      jobs: [{ id: 7001, runId: 700, name: "unit", conclusion: "failure", completedAt: "2026-12-28T15:00:00Z" }, { id: 7002, runId: 700, name: "lint", conclusion: "failure", completedAt: "2026-12-28T14:59:59Z" }],
      logs: { 7002: "x" },
    };
    const r = simulate({ config, world: edge });
    expect(summaryOf(r).counts).toMatchObject({ failedJobs: 1 });
    expect(r.reads["graphloom.github/get-job-log"]).toHaveLength(1);
  });

  it("a run created before the window but failing inside it is found: the listing reaches back", () => {
    const early: World = {
      runs: [{ id: 800, workflow: WORKFLOWS.base, conclusion: "failure", createdAt: "2026-12-28T09:00:00Z", updatedAt: "2026-12-28T14:30:00Z", actor: "a", event: "push", headBranch: "main", headRepository: "acme/app" }],
      jobs: [{ id: 8001, runId: 800, name: "e2e", conclusion: "failure", completedAt: "2026-12-28T14:30:00Z" }],
      logs: { 8001: "x" },
    };
    expect(summaryOf(simulate({ config, world: early })).counts).toMatchObject({ failedJobs: 1 });
  });
});
