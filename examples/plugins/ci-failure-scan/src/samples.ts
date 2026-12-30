// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Sample worlds for the rehearsal, the qualification cases and the tests: a repository's CI as the three read executors would
 * report it (runs, jobs, logs), and `answer`, which answers a read of the graph from a world in the executors' own result shape.
 * The logs are anonymised: the shapes of a Go test failure, a Ginkgo spec failure, a lint failure, a build failure, a timeout,
 * a lost runner, a registry rate limit and an expired log.
 */
import type { EvidenceRecord } from "@graphloom/sdk";
import { CREATE_PULL, PUBLISH_BRANCH, GET_JOB_LOG, LIST_JOBS, LIST_PULLS, LIST_PULL_FILES, LIST_WORKFLOW_RUNS, PUBLISH_REPORT } from "./constants.js";
import { parseProfile, type Profile } from "./profile.js";
import { windowAt } from "./window.js";

export const WINDOW = windowAt(Date.parse("2026-12-28T14:00:00Z"));
export const REQUEST = `Scan CI failures for ${WINDOW.key}.`;

export const WORKFLOWS = { pull: ".github/workflows/ci.yml", base: ".github/workflows/test.yml", daily: ".github/workflows/daily.yml", flaky: ".github/workflows/flaky.yml" } as const;

/** A profile set as the shipped example: four workflows, one of each kind. */
export function sampleConfig(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    project: "acme/app",
    graphs: {
      "ci-failure-scan": {
        loop: {},
        ci: { scan: { workflows: [
          { path: WORKFLOWS.pull, kind: "pull_request" },
          { path: WORKFLOWS.base, kind: "base", branches: ["main"] },
          { path: WORKFLOWS.daily, kind: "scheduled" },
          { path: WORKFLOWS.flaky, kind: "flaky" },
        ] } },
        ...over,
      },
    },
  };
}
export const sampleProfile = (over: Record<string, unknown> = {}): Profile => parseProfile(sampleConfig(over));

export interface FakeRun {
  id: number;
  workflow: string;
  conclusion: string;
  event?: string;
  attempt?: number;
  createdAt: string;
  updatedAt: string;
  headSha?: string;
  headBranch?: string;
  headRepository?: string;
  actor?: string;
  pullNumbers?: number[];
}

export interface FakeJob {
  id: number;
  runId: number;
  attempt?: number;
  name: string;
  conclusion: string;
  startedAt?: string;
  completedAt: string;
  failedStep?: string;
}

export interface World {
  runs: FakeRun[];
  jobs: FakeJob[];
  /** Job logs by job id; `expired` answers as a deleted log. */
  logs: Record<number, string | "expired">;
  /** What the ledger read prints (default: no ledger). */
  ledger?: string;
  /** The repository's pull requests, for Already covered?; `complete: false` is a list the page cap cut. */
  pulls?: FakePull[];
  pullsComplete?: boolean;
}

export interface FakePull {
  number: number;
  title: string;
  state: "open" | "closed";
  merged?: boolean;
  headRef?: string;
  updatedAt?: string;
  closedAt?: string;
  baseRef?: string;
  files?: string[];
  /** The file list was cut by the page cap. */
  filesCut?: boolean;
}

const stamp = (n: number): string => `2026-12-28T14:${String(Math.floor(n / 60)).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}.1234567Z`;
const log = (lines: string[]): string => lines.map((l, i) => `${stamp(i)} ${l}`).join("\n");

/** Anonymised logs, one per kind of failure. */
export const LOGS = {
  goTest: (test = "TestMergeSeries", got = "4", at = "series_test.go:142"): string =>
    log([
      "##[group]Run make test",
      "go test -race ./banyand/...",
      "##[endgroup]",
      "ok  \tgithub.com/acme/app/banyand/measure\t12.401s",
      `=== RUN   ${test}`,
      `    ${at}: Error Trace: /home/runner/work/app/app/banyand/measure/${at}`,
      `--- FAIL: ${test} (0.31s)`,
      `    ${at}: expected 3 series, got ${got}`,
      "FAIL",
      "FAIL\tgithub.com/acme/app/banyand/measure\t14.512s",
      "make: *** [Makefile:88: test] Error 1",
      "##[error]Process completed with exit code 2.",
    ]),
  /** `go test -v`: a test's diagnostics come between its `=== RUN` line and its `--- FAIL:` line. */
  goTestVerbose: (test = "TestMergeSeries", message = "expected 3 series, got 4"): string =>
    log([
      "##[group]Run make test",
      "go test -v ./banyand/...",
      "##[endgroup]",
      "=== RUN   TestOther",
      "--- PASS: TestOther (0.01s)",
      `=== RUN   ${test}`,
      `    series_test.go:142: ${message}`,
      `--- FAIL: ${test} (0.31s)`,
      "FAIL",
      "FAIL\tgithub.com/acme/app/banyand/measure\t14.512s",
      "make: *** [Makefile:88: test] Error 1",
      "##[error]Process completed with exit code 2.",
    ]),
  ginkgo: (spec = "Measure write when the group is closed rejects points", cell = "1.4s"): string =>
    log([
      "##[group]Run make test-ci",
      "Running Suite: Measure Suite - /home/runner/work/app/app/test/integration",
      `• [FAILED] [${cell}] [It] ${spec}`,
      "  Expected <int>: 0 to equal <int>: 1",
      `[FAIL] ${spec} [It] rejects points`,
      "Ran 41 of 41 Specs in 63.221 seconds",
      "FAIL! -- 40 Passed | 1 Failed | 0 Pending | 0 Skipped",
      "##[error]Process completed with exit code 1.",
    ]),
  lint: (): string =>
    log([
      "##[group]Run make lint",
      "golangci-lint run --timeout 10m",
      "banyand/measure/query.go:88:2: ineffectual assignment to err (ineffassign)",
      "1 issues:",
      "* ineffassign: 1",
      "make: *** [Makefile:61: lint] Error 1",
      "##[error]Process completed with exit code 2.",
    ]),
  build: (): string =>
    log([
      "##[group]Run make build",
      "go build ./...",
      "banyand/stream/write.go:57:14: undefined: tsdb.NewSegment",
      "make: *** [Makefile:40: build] Error 1",
      "##[error]Process completed with exit code 2.",
    ]),
  timeout: (): string =>
    log([
      "##[group]Run make test-e2e",
      "panic: test timed out after 30m0s",
      "goroutine 51 [running]:",
      "##[error]The operation was canceled.",
    ]),
  lostRunner: (): string => log(["##[group]Run make test", "##[error]The runner has received a shutdown signal. This can happen when the runner service is stopped, or a manually started runner is canceled."]),
  rateLimit: (): string => log(["##[group]Run docker pull registry.example/base:1", "Error response from daemon: toomanyrequests: You have reached your pull rate limit.", "##[error]Process completed with exit code 1."]),
};

const at = (hh: string, mm: string): string => `2026-12-28T${hh}:${mm}:00Z`;

const run = (id: number, workflow: string, over: Partial<FakeRun> = {}): FakeRun => ({ id, workflow, conclusion: "failure", createdAt: at("13", "40"), updatedAt: at("14", "20"), headSha: "a".repeat(40), headBranch: "main", headRepository: "acme/app", actor: "alice", ...over });
const job = (id: number, runId: number, name: string, over: Partial<FakeJob> = {}): FakeJob => ({ id, runId, name, conclusion: "failure", completedAt: at("14", "20"), failedStep: "Run tests", ...over });

/** A window with nothing in it: one failing run that finished before the window, and a cancelled one that is not a failure. */
export const QUIET_WORLD: World = {
  runs: [run(1, WORKFLOWS.base, { createdAt: at("12", "10"), updatedAt: at("13", "30") })],
  jobs: [job(11, 1, "unit (ubuntu-latest)", { completedAt: at("13", "30") })],
  logs: {},
};

/** One failing job on the base branch: one cluster, the repository's. */
export const ONE_CLUSTER_WORLD: World = {
  runs: [run(100, WORKFLOWS.base, { event: "push" })],
  jobs: [job(1001, 100, "unit (ubuntu-latest)")],
  logs: { 1001: LOGS.goTest() },
};

/** A job that failed in attempt 1 and passed in attempt 2 of a run that failed elsewhere: flaky. */
export const FLAKY_WORLD: World = {
  runs: [run(200, WORKFLOWS.flaky, { event: "schedule", attempt: 2 })],
  jobs: [
    job(2001, 200, "e2e (ubuntu-latest)", { attempt: 1, completedAt: at("14", "05") }),
    job(2002, 200, "e2e (ubuntu-latest)", { attempt: 2, conclusion: "success", completedAt: at("14", "20") }),
    job(2003, 200, "lint", { attempt: 2, completedAt: at("14", "21"), failedStep: "Run lint" }),
  ],
  logs: { 2001: LOGS.ginkgo(), 2003: LOGS.lint() },
};

/** Pull request failures: one author's own lint failure, and a build break that is on base too (so the repository's). */
export const PR_CAUSED_WORLD: World = {
  runs: [
    run(300, WORKFLOWS.pull, { event: "pull_request", pullNumbers: [501], actor: "bob", headBranch: "bob/feature" }),
    run(301, WORKFLOWS.pull, { event: "pull_request", pullNumbers: [502], actor: "carol", headBranch: "carol/fix" }),
    run(302, WORKFLOWS.base, { event: "push" }),
  ],
  jobs: [job(3001, 300, "lint", { failedStep: "Run lint" }), job(3002, 301, "build", { failedStep: "Run build" }), job(3003, 302, "build", { failedStep: "Run build" })],
  logs: { 3001: LOGS.lint(), 3002: LOGS.build(), 3003: LOGS.build() },
};

/** The same test failing on three pull requests by three authors: the repository's, not theirs. */
export const REPO_WIDE_WORLD: World = {
  runs: [
    run(400, WORKFLOWS.pull, { event: "pull_request", pullNumbers: [601], actor: "dave" }),
    run(401, WORKFLOWS.pull, { event: "pull_request", pullNumbers: [602], actor: "erin" }),
    run(402, WORKFLOWS.pull, { event: "pull_request", pullNumbers: [603], actor: "frank" }),
  ],
  jobs: [job(4001, 400, "unit (ubuntu-latest)"), job(4002, 401, "unit (macos-latest)"), job(4003, 402, "unit (ubuntu-latest)")],
  logs: { 4001: LOGS.goTest("TestMergeSeries", "4"), 4002: LOGS.goTest("TestMergeSeries", "4", "series_test.go:143"), 4003: LOGS.goTest("TestMergeSeries", "4") },
};

/** The same test failing in every attempt of three base runs: consistent, the repository's, and with three failures in three runs it recurs. */
export const CONSISTENT_WORLD: World = {
  runs: [run(700, WORKFLOWS.base, { event: "push", attempt: 2 }), run(701, WORKFLOWS.base, { event: "push", attempt: 2 }), run(702, WORKFLOWS.base, { event: "push", attempt: 2 })],
  jobs: [
    job(7001, 700, "unit (ubuntu-latest)", { attempt: 1, completedAt: at("14", "02") }),
    job(7002, 700, "unit (ubuntu-latest)", { attempt: 2, completedAt: at("14", "10") }),
    job(7011, 701, "unit (ubuntu-latest)", { attempt: 1, completedAt: at("14", "03") }),
    job(7012, 701, "unit (ubuntu-latest)", { attempt: 2, completedAt: at("14", "11") }),
    job(7021, 702, "unit (ubuntu-latest)", { attempt: 1, completedAt: at("14", "04") }),
    job(7022, 702, "unit (ubuntu-latest)", { attempt: 2, completedAt: at("14", "12") }),
  ],
  logs: { 7001: LOGS.goTest(), 7002: LOGS.goTest(), 7011: LOGS.goTest(), 7012: LOGS.goTest(), 7021: LOGS.goTest(), 7022: LOGS.goTest() },
};

/**
 * One failing job on one pull request by one author, in a file the pull request itself changed: an author-owned cluster of class
 * unknown (a single failure), the case `analyze.scope: "any"` takes. The pull request's changed files are listed with it.
 */
export const PR_SINGLE_WORLD: World = {
  runs: [run(800, WORKFLOWS.pull, { event: "pull_request", pullNumbers: [731], actor: "gina", headBranch: "gina/merge-rewrite", headSha: "c".repeat(40), headRepository: "gina/app" })],
  jobs: [job(8001, 800, "unit (ubuntu-latest)")],
  logs: { 8001: LOGS.goTest() },
  pulls: [{ number: 731, title: "Rewrite Merge", state: "open", files: ["series/merge.go", "series/merge_test.go"] }],
};

/** A repository failure seen once (class unknown) beside a pull request's: the repository's is analysed first when only one fits. */
export const SINGLE_BOTH_WORLD: World = {
  runs: [run(810, WORKFLOWS.base, { event: "push", updatedAt: at("14", "30") }), ...PR_SINGLE_WORLD.runs],
  jobs: [job(8101, 810, "lint", { completedAt: at("14", "30"), failedStep: "Run lint" }), ...PR_SINGLE_WORLD.jobs],
  logs: { 8101: LOGS.lint(), ...PR_SINGLE_WORLD.logs },
  pulls: PR_SINGLE_WORLD.pulls!,
};

/** Infra and timeouts: a lost runner, a registry rate limit, a timeout, a run that never started, and an expired log. */
export const MIXED_WORLD: World = {
  runs: [
    run(500, WORKFLOWS.base, { event: "push" }),
    run(501, WORKFLOWS.base, { event: "push", createdAt: at("13", "50") }),
    run(502, WORKFLOWS.daily, { event: "schedule", conclusion: "timed_out" }),
    run(503, WORKFLOWS.daily, { event: "schedule", conclusion: "startup_failure", updatedAt: at("14", "02") }),
    run(504, WORKFLOWS.base, { event: "push", createdAt: at("13", "55") }),
  ],
  jobs: [job(5001, 500, "unit", { failedStep: "Set up job" }), job(5002, 501, "images", { failedStep: "Pull base image" }), job(5003, 502, "e2e", { conclusion: "timed_out", failedStep: "Run e2e" }), job(5004, 504, "unit")],
  logs: { 5001: LOGS.lostRunner(), 5002: LOGS.rateLimit(), 5003: LOGS.timeout(), 5004: "expired" },
};

// ---------------------------------------------------------------------------
// The executors, answered from a world

const itemOf = (r: FakeRun) => ({
  id: r.id,
  name: "CI",
  event: r.event ?? "pull_request",
  status: "completed",
  conclusion: r.conclusion,
  path: r.workflow,
  headSha: r.headSha ?? null,
  headBranch: r.headBranch ?? null,
  runAttempt: r.attempt ?? 1,
  headRepository: r.headRepository ?? null,
  createdAt: r.createdAt,
  updatedAt: r.updatedAt,
  actor: r.actor ?? null,
  pullNumbers: r.pullNumbers ?? [],
  url: `https://github.com/acme/app/actions/runs/${r.id}`,
});

const jobItem = (j: FakeJob) => ({
  id: j.id,
  runId: j.runId,
  runAttempt: j.attempt ?? 1,
  name: j.name,
  status: "completed",
  conclusion: j.conclusion,
  startedAt: j.startedAt ?? at("14", "00"),
  completedAt: j.completedAt,
  url: `https://github.com/acme/app/actions/runs/${j.runId}/job/${j.id}`,
  steps: [{ number: 1, name: "Set up job", conclusion: "success" }, { number: 2, name: j.failedStep ?? "Run tests", conclusion: j.conclusion === "success" ? "success" : "failure" }],
  stepsTruncated: false,
});

/** The payload (`github`) the executor `id` would return for `input` in `world`. */
export function answer(world: World, id: string, input: Record<string, unknown>): Record<string, unknown> {
  if (id === LIST_WORKFLOW_RUNS.id) {
    const from = Date.parse(String(input["createdFrom"]));
    const before = Date.parse(String(input["createdBefore"]));
    const items = world.runs
      .filter((r) => r.workflow === input["workflow"] && r.conclusion === input["conclusion"] && Date.parse(r.createdAt) >= from && Date.parse(r.createdAt) < before && (input["branch"] === undefined || (r.headBranch ?? "main") === input["branch"]) && (input["event"] === undefined || (r.event ?? "pull_request") === input["event"]))
      .map(itemOf);
    return { operation: "list-workflow-runs", query: { owner: input["owner"], repo: input["repo"], perPage: input["perPage"], workflow: input["workflow"], conclusion: input["conclusion"], createdFrom: input["createdFrom"], createdBefore: input["createdBefore"], ...(input["branch"] !== undefined ? { branch: input["branch"] } : {}), ...(input["event"] !== undefined ? { event: input["event"] } : {}) }, items, totalCount: items.length, page: { complete: true, nextCursor: null, startCursor: "1", pagesFetched: 1, perPage: 100 } };
  }
  if (id === LIST_JOBS.id) {
    const items = world.jobs.filter((j) => j.runId === input["runId"] && (j.attempt ?? 1) === input["attempt"]).map(jobItem);
    return { operation: "list-jobs", query: { owner: input["owner"], repo: input["repo"], runId: input["runId"], perPage: input["perPage"], attempt: input["attempt"] }, items, totalCount: items.length, page: { complete: true, nextCursor: null, startCursor: "1", pagesFetched: 1, perPage: 100 } };
  }
  if (id === LIST_PULLS.id) {
    const state = String(input["state"] ?? "open");
    const items = (world.pulls ?? []).filter((p) => p.state === state).map((p) => ({ number: p.number, title: p.title, state: p.state, url: `https://github.com/acme/app/pull/${p.number}`, author: "someone", labels: [], milestone: null, comments: 0, createdAt: "2026-12-20T10:00:00Z", updatedAt: p.updatedAt ?? "2026-12-28T12:00:00Z", closedAt: p.closedAt ?? null, draft: false, merged: p.merged === true, head: { ref: p.headRef ?? `feature/${p.number}`, sha: "a".repeat(40), label: null, repository: "acme/app" }, base: { ref: p.baseRef ?? "main", sha: "b".repeat(40), label: null, repository: "acme/app" }, closes: [] }));
    return { operation: "list-pulls", query: { owner: input["owner"], repo: input["repo"], state, perPage: input["perPage"] }, items, page: { complete: world.pullsComplete !== false, nextCursor: null, startCursor: "1", pagesFetched: 1, perPage: 100 } };
  }
  if (id === LIST_PULL_FILES.id) {
    const pull = (world.pulls ?? []).find((p) => p.number === input["number"]);
    const items = (pull?.files ?? []).map((path) => ({ path, status: "modified", previousPath: null, additions: 1, deletions: 1, sha: null, patch: null, patchOmitted: false }));
    return { operation: "list-pull-files", query: { owner: input["owner"], repo: input["repo"], number: input["number"], perPage: input["perPage"] }, items, page: { complete: pull?.filesCut !== true, nextCursor: null, startCursor: "1", pagesFetched: 1, perPage: 100 } };
  }
  if (id === PUBLISH_BRANCH.id) {
    return { operation: "publish-branch", outcome: "created", repository: `${String(input["owner"])}/${String(input["repo"])}`, branch: input["branch"], commit: input["commit"], idempotencyKey: input["idempotencyKey"] };
  }
  if (id === CREATE_PULL.id) {
    return { operation: "create-pull", outcome: "created", pull: { number: 901, url: "https://github.com/acme/app/pull/901", draft: input["draft"], state: "open", headRef: String(input["head"]).split(":")[1], baseRef: input["base"] } };
  }
  if (id === PUBLISH_REPORT.id) {
    const base = `https://pages.example/${String(input["repo"])}/${String(input["path"])}`;
    return { operation: "publish-report", outcome: "published", owner: input["owner"], repo: input["repo"], files: ["index.html"], urls: { "index.html": `${base}/index.html` } };
  }
  if (id === GET_JOB_LOG.id) {
    const text = world.logs[input["jobId"] as number];
    const query = { owner: input["owner"], repo: input["repo"], jobId: input["jobId"], maxBytes: input["maxBytes"], errorWindows: input["errorWindows"], beforeLines: input["beforeLines"], afterLines: input["afterLines"] };
    if (text === undefined || text === "expired") return { operation: "get-job-log", query, jobId: input["jobId"], expired: true, truncated: false, scanTruncated: false };
    return { operation: "get-job-log", query, jobId: input["jobId"], expired: false, truncated: false, scanTruncated: false, totalBytes: Buffer.byteLength(text), totalLines: text.split("\n").length, linesCut: 0, whole: true, text, head: null, tail: null, windows: [], markers: 0, markersWithoutWindow: 0 };
  }
  throw new Error(`no answer for ${id}`);
}

/** A GitHub read's evidence record, as the controller stores one. */
export function readEvidence(ref: string, stageId: string, executorId: string, github: Record<string, unknown>): EvidenceRecord {
  return { ref, kind: "other", generation: 1, payload: { github, producer: { stageId, purpose: "diagnostic", executorId } } } as EvidenceRecord;
}

/** A command's evidence record: its outcome, with the report file's text when it wrote one. */
export function commandEvidence(ref: string, id: string, outcome: { exitCode: number; stdout?: string; report?: string; argv?: string[] }): EvidenceRecord {
  return { ref, kind: "command", generation: 1, payload: { command: { id, argv: outcome.argv ?? [], exitCode: outcome.exitCode, signal: null, timedOut: false, aborted: false, durationMs: 1, stdoutTail: outcome.stdout ?? "", stderrTail: "", ...(outcome.report !== undefined ? { report: { text: outcome.report, truncated: false } } : {}) } } } as EvidenceRecord;
}
