// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { EvidenceRecord } from "@graphloom/sdk";
import { describe, expect, it } from "vitest";
import { parseMaintainProfile, rerunMarker, triaging, type Triaging } from "../src/index.js";
import type { PullSnapshot } from "../src/evidence.js";
import { profileSet } from "./fixture.js";

const HEAD = "a".repeat(40);
const HEAD12 = HEAD.slice(0, 12);
const BASE_RUN = 900;
const profileWith = (triage: Record<string, unknown> | undefined) =>
  parseMaintainProfile(profileSet({ holds: "label", loop: { author: "maintainer" }, routing: { feature: ["enhancement"], fix: ["bug"] }, route: { enabled: true }, ...(triage !== undefined ? { ci: { triage } } : {}) }));
const live = profileWith({ enabled: true });
const dry = profileWith({ enabled: true, dryRun: true });

function pull(fields: Partial<PullSnapshot> = {}): PullSnapshot {
  return { number: 7, title: "fix: x", body: "", state: "open", merged: false, draft: false, url: "", headRef: "fix", headSha: HEAD, headRepository: "fork/widget", baseRef: "main", baseRepository: "acme/widget", author: "contributor", labels: ["bug"], milestone: null, maintainerCanModify: true, mergeable: true, mergeableState: "blocked", closes: [], ...fields };
}

const TS = "2026-12-29T01:02:03.1234567Z";
const NPM_LOG = ["##[group]Run npm install -g markdown-link-check", "npm ERR! code ETIMEDOUT", "npm ERR! network request to https://registry.npmjs.org/get-uri/-/get-uri-8.0.4.tgz failed, reason: connect ETIMEDOUT 104.16.0.1:443", "##[error]Process completed with exit code 1."].map((l) => `${TS} ${l}`).join("\n");
const ASSERT_LOG = ["--- FAIL: TestQueuePush (0.01s)", "    queue_test.go:42: expected 3, got 2", "FAIL\tgithub.com/acme/app/pkg/queue\t0.123s"].map((l) => `${TS} ${l}`).join("\n");

/** A scripted GitHub: what each read answers. A job the machine asks for is answered from here, and recorded in the evidence. */
interface World {
  labels?: string[];
  suites?: Array<{ status: string; conclusion: string | null }>;
  runs?: Array<Record<string, unknown>>;
  comments?: Array<{ body: string; createdAt: string }>;
  jobs?: Record<number, Array<Record<string, unknown>>>;
  logs?: Record<number, string | undefined>;
  files?: Array<Record<string, unknown>>;
  baseRuns?: Array<Record<string, unknown>>;
  /** What each successive read of the reviews answers (the last one again after that); a string is a read that failed. */
  reviews?: Array<Array<Record<string, unknown>> | string | { partial: Array<Record<string, unknown>> }>;
  rerun?: (input: Record<string, unknown>) => { github: Record<string, unknown>; failure?: string };
  head?: string;
}

const failedRun = (id: number, fields: Record<string, unknown> = {}) => ({ id, name: "CheckDeadLinks", path: ".github/workflows/dead-links.yml", status: "completed", conclusion: "failure", headSha: HEAD, runAttempt: 1, createdAt: "2026-12-29T01:00:00Z", updatedAt: "2026-12-29T01:05:00Z", ...fields });
const failedJob = (id: number, name = "check-links", step = "Install link checker") => ({ id, name, conclusion: "failure", steps: [{ name: "Set up job", conclusion: "success" }, { name: step, conclusion: "failure" }] });

const WORLD: World = { runs: [failedRun(501)], jobs: { 501: [failedJob(7001)] }, logs: { 7001: NPM_LOG }, files: [{ path: "docs/a.md", status: "modified", patch: "@@\n+hello", patchOmitted: false }], comments: [] };

/** Run the machine to a non-job step, answering each job from the world. */
function drive(profile: ReturnType<typeof profileWith>, world: World, evidence: EvidenceRecord[] = [], p = pull(), stale?: (record: EvidenceRecord) => boolean): { step: Triaging; jobs: Array<{ executorId: string; input: Record<string, unknown> }>; evidence: EvidenceRecord[] } {
  const jobs: Array<{ executorId: string; input: Record<string, unknown> }> = [];
  let seq = evidence.length;
  for (let i = 0; i < 40; i += 1) {
    const step = triaging(evidence, p, profile, stale);
    if (step.kind !== "job") return { step, jobs, evidence };
    const { executorId, input } = step.job;
    jobs.push({ executorId, input });
    const reply = answer(executorId, input, world, jobs.filter((j) => j.executorId === executorId).length);
    seq += 1;
    const operationId = `op-${seq}`;
    const producer = { operationId, stageId: "triage", purpose: "diagnostic", readOnly: step.job.effect === "read", kind: "command", executorId };
    if (reply.github !== undefined) evidence.push({ ref: `ev-${seq}-a`, kind: "other", payload: { github: reply.github, producer } });
    if (reply.failure !== undefined) evidence.push({ ref: `ev-${seq}-f`, kind: "other", payload: { producer, executorFailure: { operationId, stageId: "triage", attempt: 1, status: "failed", summary: reply.failure } } });
  }
  throw new Error("the machine did not settle");
}

function answer(executorId: string, input: Record<string, unknown>, w: World, nth = 1): { github?: Record<string, unknown>; failure?: string } {
  const page = { complete: true };
  switch (executorId) {
    case "graphloom.github/get-pull": return { github: { item: { state: "open", draft: false, merged: false, head: { sha: w.head ?? HEAD }, labels: w.labels ?? ["bug"] } } };
    case "graphloom.github/list-pull-reviews": {
      const r = (w.reviews ?? [[]])[Math.min(nth, (w.reviews ?? [[]]).length) - 1]!;
      return typeof r === "string" ? { failure: r } : Array.isArray(r) ? { github: { items: r, page } } : { github: { items: r.partial, page: { complete: false } } };
    }
    case "graphloom.github/list-check-suites": return { github: { items: w.suites ?? [{ status: "completed", conclusion: "failure" }], page } };
    case "graphloom.github/list-commit-statuses": return { github: { state: "success", totalCount: 0, items: [], complete: true } };
    case "graphloom.github/list-workflow-runs": return { github: { items: input.branch === undefined ? (w.runs ?? []) : (w.baseRuns ?? []), page } };
    case "graphloom.github/list-issue-comments": return { github: { items: w.comments ?? [], page } };
    case "graphloom.github/list-jobs": return { github: { items: (w.jobs ?? {})[input.runId as number] ?? [], page } };
    case "graphloom.github/get-job-log": {
      const log = (w.logs ?? {})[input.jobId as number];
      return log === undefined ? { github: { jobId: input.jobId, expired: true } } : { github: { jobId: input.jobId, expired: false, whole: true, text: log } };
    }
    case "graphloom.github/list-pull-files": return { github: { items: w.files ?? [], page } };
    case "graphloom.github/rerun-failed-jobs": return (w.rerun ?? (() => ({ github: { outcome: "rerun" } })))(input);
    case "graphloom.github/create-issue-comment": return { github: { id: 1 } };
    default: throw new Error(`unexpected ${executorId}`);
  }
}

describe("CI triage: when it steps aside (Route goes on)", () => {
  it("off, or not configured: Route as before, with no read", () => {
    expect(triaging([], pull(), profileWith(undefined))).toMatchObject({ kind: "route" });
    expect(triaging([], pull(), profileWith({ enabled: false }))).toMatchObject({ kind: "route", reason: "ci.triage is not enabled" });
  });

  it("CI that is not red, a stage label, a draft: nothing is judged", () => {
    expect(drive(live, { ...WORLD, suites: [{ status: "completed", conclusion: "success" }] }).step).toMatchObject({ kind: "route", reason: expect.stringContaining("is green") });
    expect(drive(live, { ...WORLD, labels: ["bug", "gl:code-review"] }).step).toMatchObject({ kind: "route", reason: expect.stringContaining("stage label") });
    expect(drive(live, { ...WORLD, labels: ["bug", "gl:awaiting-author"] }).step).toMatchObject({ kind: "route" });
  });

  it("a head that moved is superseded, nothing rerun", () => {
    expect(drive(live, { ...WORLD, head: "b".repeat(40) }).step).toMatchObject({ kind: "done", outcome: "superseded" });
  });

  it("red with nothing to rerun (no failed workflow run), or workflow runs still going: it does not judge early", () => {
    expect(drive(live, { ...WORLD, runs: [failedRun(501, { conclusion: "success" })] }).step).toMatchObject({ kind: "route", reason: expect.stringContaining("nothing to rerun") });
    expect(drive(live, { ...WORLD, runs: [failedRun(501), failedRun(502, { status: "in_progress", conclusion: null })] }).step).toMatchObject({ kind: "done", outcome: "triage-waiting" });
    expect(drive(live, { ...WORLD, runs: [failedRun(501, { conclusion: "startup_failure" })] }).step).toMatchObject({ kind: "route" });
  });

  it("a failure that is related goes to the red path, with the evidence, and nothing is written", () => {
    const world: World = { ...WORLD, jobs: { 501: [failedJob(7001, "unit", "Run tests")] }, logs: { 7001: ASSERT_LOG }, files: [{ path: "pkg/queue/queue.go", status: "modified", patch: "@@\n+x", patchOmitted: false }], runs: [failedRun(501, { name: "CI", path: ".github/workflows/ci.yml" })] };
    const out = drive(live, world);
    expect(out.step).toMatchObject({ kind: "route", reason: expect.stringContaining("looks related") });
    expect(out.jobs.some((j) => j.executorId === "graphloom.github/rerun-failed-jobs")).toBe(false);
  });

  it("an unreadable log or job list is related: the author sees it", () => {
    expect(drive(live, { ...WORLD, logs: { 7001: undefined } }).step).toMatchObject({ kind: "route", reason: expect.stringContaining("could not be read") });
    const noJobs = { ...WORLD, jobs: { 501: [] } };
    expect(drive(live, noJobs).step).toMatchObject({ kind: "route", reason: expect.stringContaining("no failed job") });
  });
});

describe("CI triage: the rerun", () => {
  it("reads the bounded log tail, then reruns the failed run bound to the head and attempt, then leaves one marker comment", () => {
    const out = drive(live, WORLD);
    expect(out.step).toMatchObject({ kind: "done", outcome: "ci-rerun" });
    const ids = out.jobs.map((j) => j.executorId.replace("graphloom.github/", ""));
    expect(ids).toEqual(["get-pull", "list-check-suites", "list-commit-statuses", "list-workflow-runs", "list-issue-comments", "list-jobs", "get-job-log", "list-pull-files", "rerun-failed-jobs", "create-issue-comment"]);
    expect(out.jobs.find((j) => j.executorId.endsWith("get-job-log"))!.input).toMatchObject({ jobId: 7001, maxBytes: 16_384 });
    const rerun = out.jobs.find((j) => j.executorId.endsWith("rerun-failed-jobs"))!.input;
    expect(rerun).toMatchObject({ runId: 501, expectedHead: HEAD, expectedAttempt: 1 });
    const comment = out.jobs.find((j) => j.executorId.endsWith("create-issue-comment"))!.input;
    const fingerprint = /graphloom-ci-rerun: [0-9a-f]{12} ([0-9a-f]{12})/.exec(String(comment.body))![1]!;
    expect(String(comment.body)).toContain(rerunMarker(HEAD12, fingerprint));
    expect(String(rerun.idempotencyKey)).toContain(fingerprint);
  });

  it("reruns every failed run of the head, each with its own attempt", () => {
    const world: World = { ...WORLD, runs: [failedRun(501), failedRun(502, { name: "Lint", path: ".github/workflows/lint.yml", runAttempt: 2 })], jobs: { 501: [failedJob(7001)], 502: [failedJob(7002, "lint", "Install tools")] }, logs: { 7001: NPM_LOG, 7002: NPM_LOG } };
    const out = drive(live, world);
    expect(out.step).toMatchObject({ kind: "done", outcome: "ci-rerun" });
    expect(out.jobs.filter((j) => j.executorId.endsWith("rerun-failed-jobs")).map((j) => [j.input.runId, j.input.expectedAttempt])).toEqual([[501, 1], [502, 2]]);
    expect(out.jobs.filter((j) => j.executorId.endsWith("create-issue-comment"))).toHaveLength(1);
  });

  it("ci.triage.dryRun classifies and writes nothing: ci-triage-dry-run with the verdict and evidence", () => {
    const out = drive(dry, WORLD);
    expect(out.step).toMatchObject({ kind: "done", outcome: "ci-triage-dry-run", reason: expect.stringContaining("ETIMEDOUT") });
    expect(out.jobs.some((j) => ["rerun-failed-jobs", "create-issue-comment"].some((w) => j.executorId.endsWith(w)))).toBe(false);
  });

  it("a dry run still hands a related failure to the red path", () => {
    expect(drive(dry, { ...WORLD, logs: { 7001: "something unknown\nexit 1" } }).step).toMatchObject({ kind: "route" });
  });

  it("a runner that grants no write stops the live rerun for the operator; a dry run never needs the grant", () => {
    expect(triaging(drive(live, WORLD, [], pull()).evidence.filter((r) => !JSON.stringify(r).includes("rerun-failed-jobs") && !JSON.stringify(r).includes("create-issue-comment")), pull(), live, undefined, false)).toMatchObject({ kind: "not-enabled", reason: expect.stringContaining("github.writeTokenEnv") });
  });

  it("outcomes: superseded stops the rerun; a refusal is the operator's; an ambiguous one fails; reconciled goes on", () => {
    expect(drive(live, { ...WORLD, rerun: () => ({ github: { outcome: "superseded" } }) }).step).toMatchObject({ kind: "done", outcome: "superseded" });
    expect(drive(live, { ...WORLD, rerun: () => ({ github: { outcome: "refused", error: "403 Resource not accessible by integration" }, failure: "refused" }) }).step).toMatchObject({ kind: "refused", reason: expect.stringContaining("Actions: write") });
    expect(drive(live, { ...WORLD, rerun: () => ({ github: { outcome: "ambiguous" }, failure: "dropped" }) }).step).toMatchObject({ kind: "failed" });
    expect(drive(live, { ...WORLD, rerun: () => ({ github: { outcome: "reconciled" } }) }).step).toMatchObject({ kind: "done", outcome: "ci-rerun" });
  });
});

describe("CI triage: a resumed run is judged by its validator, which sees no resume, as the graph judged it (#585)", () => {
  /** The operator resumes: every failure up to now is stale to the graph, which goes on in `world`. */
  const resume = (evidence: EvidenceRecord[], world: World, profile = live) => {
    const before = new Set(evidence);
    return drive(profile, world, [...evidence], pull(), (r) => before.has(r));
  };
  const agrees = (out: ReturnType<typeof drive>, profile = live): void => expect(triaging(out.evidence, pull(), profile)).toEqual(out.step);
  const ambiguous = () => ({ github: { outcome: "ambiguous" }, failure: "dropped" });

  it("a rerun of unknown outcome, tried again after the resume: rerun or reconciled, the receipt is accepted", () => {
    const first = drive(live, { ...WORLD, rerun: ambiguous });
    expect(first.step).toMatchObject({ kind: "failed" });
    for (const outcome of ["rerun", "reconciled"]) {
      const again = resume(first.evidence, { ...WORLD, rerun: () => ({ github: { outcome } }) });
      expect(again.step).toMatchObject({ kind: "done", outcome: "ci-rerun" });
      agrees(again);
    }
    // One that left no outcome at all (a crash) too.
    const crashed = drive(live, { ...WORLD, rerun: () => ({ failure: "the runner died" }) as never });
    agrees(resume(crashed.evidence, WORLD));
  });

  it("the latest attempt failed: still refused, by both", () => {
    const again = resume(drive(live, { ...WORLD, rerun: ambiguous }).evidence, { ...WORLD, rerun: ambiguous });
    expect(again.step).toMatchObject({ kind: "failed" });
    agrees(again);
  });

  it("two failed runs, the second's rerun unknown: the first is not taken for the second", () => {
    const two: World = { ...WORLD, runs: [failedRun(501), failedRun(502)], jobs: { 501: [failedJob(7001)], 502: [failedJob(7002)] }, logs: { 7001: NPM_LOG, 7002: NPM_LOG } };
    const first = drive(live, { ...two, rerun: (input) => (input.runId === 502 ? ambiguous() : { github: { outcome: "rerun" } }) });
    expect(first.step).toMatchObject({ kind: "failed" });
    const again = resume(first.evidence, two);
    expect(again.jobs.filter((j) => j.executorId.endsWith("rerun-failed-jobs")).map((j) => j.input.runId)).toEqual([502]);
    expect(again.step).toMatchObject({ kind: "done", outcome: "ci-rerun" });
    agrees(again);
  });

  it("a log that could not be read before the resume is read again, and each job keeps its own log", () => {
    // Job 7001's log read failed without a word of which job it was; 7002's was read. Then the files read crashed and the run stopped.
    const files: World["files"] = [{ path: "pkg/queue/queue.go", status: "modified", patch: "@@\n+x", patchOmitted: false }];
    const world: World = { ...WORLD, files, jobs: { 501: [failedJob(7001), failedJob(7002, "unit", "Run tests")] }, logs: { 7001: NPM_LOG, 7002: ASSERT_LOG } };
    const whole = drive(live, world);
    const isLog = (r: EvidenceRecord, id: number): boolean => (r.payload as { github?: { jobId?: number } }).github?.jobId === id;
    const at = whole.evidence.findIndex((r) => isLog(r, 7001));
    const producer = (whole.evidence[at]!.payload as { producer: Record<string, unknown> }).producer;
    const failedLog: EvidenceRecord = { ref: "ev-log-f", kind: "other", payload: { producer: { ...producer, operationId: "op-log-f" }, executorFailure: { operationId: "op-log-f", stageId: "triage", attempt: 1, status: "failed", summary: "502" } } };
    const stopped = [...whole.evidence.slice(0, at), failedLog, whole.evidence[at + 1]!];
    const again = resume(stopped, world);
    expect(again.jobs.filter((j) => j.executorId.endsWith("get-job-log")).map((j) => j.input.jobId)).toEqual([7001]);
    expect(again.step).toEqual(expect.objectContaining({ kind: "route", reason: (whole.step as { reason: string }).reason }));
    agrees(again);
  });

  it("a pull request job's log and the base job's log both unreadable: each failure is cited once, as its own", () => {
    const world: World = {
      ...WORLD, files: [{ path: "pkg/queue/queue.go", status: "modified", patch: "@@\n+x", patchOmitted: false }],
      runs: [failedRun(501, { name: "CI", path: ".github/workflows/ci.yml" })], jobs: { 501: [failedJob(7001, "build", "Build"), failedJob(7002, "unit", "Run tests")], [BASE_RUN]: [failedJob(9002, "unit", "Run tests")] },
      logs: { 7001: "unreadable", 7002: ASSERT_LOG.replaceAll("pkg/queue", "pkg/other"), 9002: "unreadable" }, baseRuns: [failedRun(BASE_RUN, { headSha: "c".repeat(40) })],
    };
    const out = drive(live, world);
    expect(out.jobs.filter((j) => j.executorId.endsWith("get-job-log")).map((j) => j.input.jobId)).toEqual([7001, 7002, 9002]);
    // The same evidence with the two reads failed, naming no job, as the executor reports a failure.
    const failedLogs = out.evidence.map((r): EvidenceRecord => {
      const p = r.payload as { github?: { jobId?: number }; producer: { operationId: string } };
      if (p.github?.jobId !== 7001 && p.github?.jobId !== 9002) return r;
      return { ref: r.ref, kind: "other", payload: { producer: p.producer, executorFailure: { operationId: p.producer.operationId, stageId: "triage", attempt: 1, status: "failed", summary: "502" } } };
    });
    const step = triaging(failedLogs, pull(), live);
    const logRefs = out.evidence.filter((r) => typeof (r.payload as { github?: { jobId?: number } }).github?.jobId === "number").map((r) => r.ref);
    expect(step).toMatchObject({ kind: "route" });
    expect((step as { refs: string[] }).refs.filter((r) => logRefs.includes(r))).toEqual(logRefs);
  });
});

describe("CI triage: the same failure again, the cap", () => {
  const fingerprint = (): string => {
    const out = drive(live, WORLD);
    return /graphloom-ci-rerun: [0-9a-f]{12} ([0-9a-f]{12})/.exec(String(out.jobs.find((j) => j.executorId.endsWith("create-issue-comment"))!.input.body))![1]!;
  };

  it("a failure this head's marker names again is real: Route's red path, no second rerun", () => {
    const fp = fingerprint();
    const world = { ...WORLD, runs: [failedRun(501, { runAttempt: 2 })], comments: [{ body: rerunMarker(HEAD12, fp), createdAt: "2026-12-29T01:03:00Z" }] };
    const out = drive(live, world);
    expect(out.step).toMatchObject({ kind: "route", reason: expect.stringContaining("failed the same way") });
    expect(out.jobs.some((j) => j.executorId.endsWith("rerun-failed-jobs"))).toBe(false);
  });

  it("a different fingerprint at the same head is a new failure, judged again and rerun (once per head and fingerprint)", () => {
    const world = { ...WORLD, runs: [failedRun(501, { runAttempt: 2 })], comments: [{ body: rerunMarker(HEAD12, "0".repeat(12)), createdAt: "2026-12-29T01:03:00Z" }] };
    expect(drive(live, world).step).toMatchObject({ kind: "done", outcome: "ci-rerun" });
  });

  it("another head's marker is not this head's", () => {
    const fp = fingerprint();
    const world = { ...WORLD, comments: [{ body: rerunMarker("b".repeat(12), fp), createdAt: "2026-12-29T01:03:00Z" }] };
    expect(drive(live, world).step).toMatchObject({ kind: "done", outcome: "ci-rerun" });
  });

  it("the daily cap counts this pull request's reruns in the 24 hours before the failure; past it the red path applies", () => {
    const capped = profileWith({ enabled: true, maxRerunsPerDay: 2 });
    const recent = (n: number) => Array.from({ length: n }, (_, i) => ({ body: rerunMarker("c".repeat(12), `${i}`.repeat(12)), createdAt: "2026-12-28T23:00:00Z" }));
    expect(drive(capped, { ...WORLD, comments: recent(1) }).step).toMatchObject({ kind: "done", outcome: "ci-rerun" });
    expect(drive(capped, { ...WORLD, comments: recent(2) }).step).toMatchObject({ kind: "route", reason: expect.stringContaining("daily cap is reached") });
    const old = Array.from({ length: 5 }, (_, i) => ({ body: rerunMarker("c".repeat(12), `${i}`.repeat(12)), createdAt: "2026-12-20T23:00:00Z" }));
    expect(drive(capped, { ...WORLD, comments: old }).step).toMatchObject({ kind: "done", outcome: "ci-rerun" });
  });
});

describe("CI triage: the base branch's failure (a flaky test)", () => {
  const world = (baseFailing: boolean): World => ({
    runs: [failedRun(501, { name: "CI", path: ".github/workflows/ci.yml" })],
    jobs: { 501: [failedJob(7001, "unit", "Run tests")], [BASE_RUN]: baseFailing ? [failedJob(8001, "unit", "Run tests")] : [] },
    logs: { 7001: ASSERT_LOG, 8001: ASSERT_LOG },
    files: [{ path: "docs/readme.md", status: "modified", patch: "@@\n+x", patchOmitted: false }, { path: "go.mod", status: "modified", patch: "@@\n+x", patchOmitted: false }],
    baseRuns: [{ id: BASE_RUN, name: "CI", path: ".github/workflows/ci.yml", status: "completed", conclusion: "failure", runAttempt: 1, createdAt: "2026-12-28T12:00:00Z", updatedAt: "2026-12-28T12:05:00Z" }],
  });

  it("the same test failed on the base's recent run of the workflow: unrelated, rerun once", () => {
    const out = drive(live, world(true));
    expect(out.step).toMatchObject({ kind: "done", outcome: "ci-rerun", reason: expect.stringContaining("also failed on the base") });
    const baseRead = out.jobs.filter((j) => j.executorId.endsWith("list-workflow-runs"))[1]!;
    expect(baseRead.input).toMatchObject({ branch: "main", workflow: "ci.yml", conclusion: "failure" });
  });

  it("the base has no such failure: the test is the pull request's (it also changes go.mod, so no untouched-package row)", () => {
    expect(drive(live, world(false)).step).toMatchObject({ kind: "route" });
  });
});

describe('CI triage with ci.triage.scope "approved" (§18.7)', () => {
  const scoped = (triage: Record<string, unknown> = {}) =>
    parseMaintainProfile(profileSet({ holds: "label", loop: { author: "maintainer", includeAuthor: true }, routing: { feature: ["enhancement"], fix: ["bug"] }, merge: { enabled: true, selfApproval: "committer" }, route: { enabled: true, includeAuthor: false }, ci: { triage: { enabled: true, scope: "approved", ...triage } } }));
  const only = scoped();
  const review = (user: string, state = "approved", commitId = HEAD) => ({ user, association: "MEMBER", state, commitId });
  const APPROVED = [review("maintainer")];
  const ids = (out: ReturnType<typeof drive>) => out.jobs.map((j) => j.executorId.replace("graphloom.github/", ""));
  const wrote = (out: ReturnType<typeof drive>) => ids(out).filter((id) => ["rerun-failed-jobs", "create-issue-comment"].includes(id));
  const RELATED: World = { ...WORLD, jobs: { 501: [failedJob(7001, "unit", "Run tests")] }, logs: { 7001: ASSERT_LOG }, files: [{ path: "pkg/queue/queue.go", status: "modified", patch: "@@\n+x", patchOmitted: false }] };
  const fingerprint = (): string => /graphloom-ci-rerun: [0-9a-f]{12} ([0-9a-f]{12})/.exec(String(drive(live, WORLD).jobs.find((j) => j.executorId.endsWith("create-issue-comment"))!.input.body))![1]!;

  it("an approved head: the reviews are read first and again right before the rerun, whatever stage label it carries", () => {
    for (const labels of [["bug"], ["bug", "gl:review-passed"], ["bug", "gl:awaiting-author"]]) {
      const out = drive(only, { ...WORLD, labels, reviews: [APPROVED] });
      expect(out.step, labels.join()).toMatchObject({ kind: "done", outcome: "ci-rerun" });
      expect(ids(out)).toEqual(["get-pull", "list-pull-reviews", "list-check-suites", "list-commit-statuses", "list-workflow-runs", "list-issue-comments", "list-jobs", "get-job-log", "list-pull-files", "list-pull-reviews", "rerun-failed-jobs", "create-issue-comment"]);
      const body = String(out.jobs.at(-1)!.input.body);
      expect(body).toContain("treated as real and is not re-run again");
      expect(body).not.toContain("goes back to its author");
    }
  });

  it("approved is what Merge counts: the maintainer on this head, or another committer for the maintainer's own", () => {
    const cases: Array<[string, Array<Record<string, unknown>>, boolean]> = [
      ["contributor", [review("maintainer")], true],
      ["contributor", [review("carol")], false],
      ["contributor", [review("maintainer", "approved", "b".repeat(40))], false],
      ["contributor", [review("maintainer"), review("maintainer", "dismissed")], false],
      ["maintainer", [review("carol")], true],
      ["maintainer", [], false],
    ];
    for (const [author, reviews, yes] of cases) {
      const out = drive(only, { ...WORLD, reviews: [reviews] }, [], pull({ author }));
      expect(out.step, `${author} ${JSON.stringify(reviews)}`).toMatchObject({ kind: "done", outcome: yes ? "ci-rerun" : "triage-waiting" });
      expect(wrote(out)).toEqual(yes ? ["rerun-failed-jobs", "create-issue-comment"] : []);
    }
  });

  it("an approval gone, or that cannot be told, right before the rerun: nothing is rerun, and it is not routed", () => {
    for (const [second, why] of [[[review("maintainer", "dismissed")], "is gone"], ["403", "could not be read"], [{ partial: APPROVED }, "not all read"]] as const) {
      const out = drive(only, { ...WORLD, reviews: [APPROVED, second as never] });
      expect(out.step).toMatchObject({ kind: "done", outcome: "triage-waiting", reason: expect.stringContaining(why) });
      expect(wrote(out)).toEqual([]);
    }
  });

  it("reviews that cannot be told at the start: neither rerun nor routed, for the pull request may be approved", () => {
    for (const first of ["403", { partial: APPROVED }]) {
      const out = drive(only, { ...WORLD, reviews: [first] });
      expect(out.step).toMatchObject({ kind: "done", outcome: "triage-waiting", reason: expect.stringContaining("could not be told") });
      expect(ids(out)).toEqual(["get-pull", "list-pull-reviews"]);
    }
  });

  it("an approved pull request never goes on to Route: related, repeated, past the cap, green, unjudgeable", () => {
    const at = "2026-12-29T01:03:00Z";
    const cases: Array<[string, World, ReturnType<typeof scoped>?]> = [
      ["looks related", RELATED],
      ["failed the same way", { ...WORLD, runs: [failedRun(501, { runAttempt: 2 })], comments: [{ body: rerunMarker(HEAD12, fingerprint()), createdAt: at }] }],
      ["daily cap is reached", { ...WORLD, comments: [{ body: rerunMarker("c".repeat(12), "1".repeat(12)), createdAt: "2026-12-28T23:00:00Z" }] }, scoped({ maxRerunsPerDay: 1 })],
      ["is green", { ...WORLD, suites: [{ status: "completed", conclusion: "success" }] }],
      ["nothing to rerun", { ...WORLD, runs: [] }],
    ];
    for (const [why, world, profile] of cases) {
      const out = drive(profile ?? only, { ...world, reviews: [APPROVED] });
      expect(out.step, why).toMatchObject({ kind: "done", outcome: "triage-waiting", reason: expect.stringContaining(why) });
      expect(out.step, why).toMatchObject({ reason: expect.stringContaining("nothing was written") });
      expect(wrote(out), why).toEqual([]);
    }
  });

  it("one that is not approved: an unrelated failure ends the run, a related or repeated one and a stage label go on to Route as before", () => {
    for (const profile of [only, scoped({ dryRun: true })]) {
      const out = drive(profile, WORLD);
      expect(out.step).toMatchObject({ kind: "done", outcome: "triage-waiting", reason: expect.stringContaining("not approved") });
      expect(wrote(out)).toEqual([]);
    }
    expect(drive(only, RELATED).step).toMatchObject({ kind: "route", reason: expect.stringContaining("looks related") });
    expect(drive(only, { ...WORLD, comments: [{ body: rerunMarker(HEAD12, fingerprint()), createdAt: "2026-12-29T01:03:00Z" }] }).step).toMatchObject({ kind: "route", reason: expect.stringContaining("failed the same way") });
    expect(drive(only, { ...WORLD, labels: ["bug", "gl:code-review"] }).step).toMatchObject({ kind: "route", reason: expect.stringContaining("stage label") });
  });

  it("dry run writes nothing; without the write grant the run stops before the second read of the reviews", () => {
    const out = drive(scoped({ dryRun: true }), { ...WORLD, reviews: [APPROVED] });
    expect(out.step).toMatchObject({ kind: "done", outcome: "ci-triage-dry-run" });
    expect(wrote(out)).toEqual([]);
    const all = drive(only, { ...WORLD, reviews: [APPROVED] }).evidence;
    const second = Math.max(...all.map((r, i) => (JSON.stringify(r).includes("list-pull-reviews") ? i : -1)));
    expect(triaging(all.slice(0, second), pull(), only, undefined, false)).toMatchObject({ kind: "not-enabled" });
    expect(triaging(all.slice(0, second), pull(), only)).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/list-pull-reviews" } });
  });

  it('"all" is the default: no review is read', () => {
    for (const profile of [live, profileWith({ enabled: true, scope: "all" })]) expect(ids(drive(profile, WORLD))).not.toContain("list-pull-reviews");
  });
});
