// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { EvidenceRecord } from "@graphloom/sdk";
import { describe, expect, it } from "vitest";
import { definitionFor, merging, parseMaintainProfile, queueMarker, removalToJudge, removalTriaging, type RemovalTriage } from "../src/index.js";
import type { PullSnapshot } from "../src/evidence.js";
import { profileSet } from "./fixture.js";

const HEAD = "a".repeat(40);
const HEAD12 = HEAD.slice(0, 12);
const GROUP = "e".repeat(40);
const profile = (merge: Record<string, unknown> = {}) => parseMaintainProfile(profileSet({ holds: "label", loop: { author: "maintainer" }, routing: { feature: ["enhancement"], fix: ["bug"] }, merge: { enabled: true, via: "queue", blockLabels: ["do-not-merge"], ...merge } }));
const live = profile();
const dry = profile({ dryRun: true });
const pull: PullSnapshot = { number: 7, title: "fix: x", body: "", state: "open", merged: false, draft: false, url: "", headRef: "fix", headSha: HEAD, headRepository: "fork/widget", baseRef: "main", baseRepository: "acme/widget", author: "contributor", labels: ["bug"], milestone: null, maintainerCanModify: true, mergeable: true, mergeableState: "clean", closes: [] };

const NPM_LOG = ["npm ERR! code ETIMEDOUT", "npm ERR! network request to https://registry.npmjs.org/x failed, reason: connect ETIMEDOUT 104.16.0.1:443"].join("\n");
const ASSERT_LOG = ["--- FAIL: TestQueuePush (0.01s)", "    queue_test.go:42: expected 3, got 2", "FAIL\tgithub.com/acme/app/pkg/queue\t0.123s"].join("\n");

type Event = { id: string; event: string; createdAt: string; actor: string; reason?: string; beforeCommit?: string | null };
const added = (id: string, minute: number): Event => ({ id, event: "added", createdAt: `2026-12-06T00:${String(minute).padStart(2, "0")}:00Z`, actor: "maintainer" });
const removed = (id: string, minute: number, reason = "failed_checks", beforeCommit: string | null = GROUP): Event => ({ id, event: "removed", createdAt: `2026-12-06T00:${String(minute).padStart(2, "0")}:00Z`, actor: "github-merge-queue", reason, beforeCommit });
const ONCE = [added("A1", 1), removed("R1", 2)];
const TWICE = [...ONCE, added("A2", 3), removed("R2", 4)];

const run = (id: number, fields: Record<string, unknown> = {}) => ({ id, name: "CI", path: ".github/workflows/ci.yml", event: "merge_group", status: "completed", conclusion: "failure", headSha: GROUP, runAttempt: 1, createdAt: "2026-12-06T00:01:00Z", updatedAt: "2026-12-06T00:02:00Z", url: `https://github.com/acme/widget/actions/runs/${id}`, ...fields });
const failedJob = (id: number, name = "build", step = "Install dependencies") => ({ id, name, conclusion: "failure", steps: [{ name: "Set up job", conclusion: "success" }, { name: step, conclusion: "failure" }] });

/** A small GitHub whose writes change it; `fail` answers a call with a failure instead (once per entry). */
class World {
  labels = ["bug", "gl:review-passed"];
  head = HEAD;
  pull: Record<string, unknown> = {};
  events: Event[] = ONCE;
  history: Record<string, unknown> = {};
  comments: string[] = [];
  runs: Record<string, unknown>[] | string = [run(501)];
  baseRuns: Record<string, unknown>[] = [];
  jobs: Record<number, Record<string, unknown>[] | string> = { 501: [failedJob(7001)] };
  logs: Record<number, string> = { 7001: NPM_LOG };
  files: Record<string, unknown>[] = [{ path: "docs/a.md", status: "modified", patch: "@@\n+hello", patchOmitted: false }];
  fail: Record<string, string> = {};
  onCall: (name: string, nth: number) => void = () => {};
  calls: { name: string; input: Record<string, unknown> }[] = [];
  constructor(fields: Partial<World> = {}) { Object.assign(this, fields); }
  get writes(): string[] { return this.calls.map((c) => c.name).filter((n) => n === "create-issue-comment" || n === "transition-stage-label"); }

  answer(name: string, input: Record<string, unknown>): { github?: Record<string, unknown>; failure?: string } {
    this.calls.push({ name, input });
    this.onCall(name, this.calls.filter((c) => c.name === name).length);
    const failure = this.fail[name];
    if (failure !== undefined) { delete this.fail[name]; return { failure }; }
    const page = { complete: true };
    switch (name) {
      case "get-pull": return { github: { item: { state: "open", draft: false, merged: false, head: { sha: this.head }, labels: this.labels, ...this.pull } } };
      case "list-queue-history": return { github: { items: [{ number: 7, headSha: this.head, baseRef: "main", mergeQueueEnabled: true, queueEntry: null, headSince: "2026-12-06T00:00:00Z", events: this.events, complete: true, ...this.history }], page } };
      case "list-issue-comments": return { github: { items: this.comments.map((body, id) => ({ id, body, createdAt: "2026-12-06T00:00:00Z" })), page } };
      case "list-workflow-runs": {
        if (input.branch !== undefined) return { github: { items: this.baseRuns, page } };
        expect(input).toMatchObject({ headSha: GROUP, event: "merge_group" });
        return typeof this.runs === "string" ? { failure: this.runs } : { github: { items: this.runs, page } };
      }
      case "list-jobs": { const j = this.jobs[input.runId as number] ?? []; return typeof j === "string" ? { failure: j } : { github: { items: j, page } }; }
      case "get-job-log": { const text = this.logs[input.jobId as number]; return text === undefined ? { failure: "GitHub returned 404" } : { github: { jobId: input.jobId as number, text } }; }
      case "list-pull-files": return { github: { items: this.files, page } };
      case "create-issue-comment": this.comments.push(String(input.body)); return { github: { outcome: "created" } };
      case "transition-stage-label": this.labels = [...this.labels.filter((l) => !l.startsWith("gl:")), String(input.to)]; return { github: { outcome: "updated" } };
      default: throw new Error(name);
    }
  }
}

let seq = 0;
function drive(world: World, options: { profile?: typeof live; evidence?: EvidenceRecord[]; granted?: boolean; stale?: (r: EvidenceRecord) => boolean } = {}): { step: Exclude<RemovalTriage, { kind: "job" }>; evidence: EvidenceRecord[] } {
  const evidence = options.evidence ?? [];
  for (let i = 0; i < 60; i += 1) {
    const step = removalTriaging(evidence, pull, options.profile ?? live, options.stale, options.granted ?? true);
    if (step.kind !== "job") return { step, evidence };
    expect(step.job.stageId).toBe("triage");
    const name = step.job.executorId.replace("graphloom.github/", "");
    const reply = world.answer(name, step.job.input as Record<string, unknown>);
    const operationId = `op-${++seq}`;
    const producer = { operationId, stageId: "triage", purpose: "diagnostic", readOnly: step.job.effect === "read", kind: "command", executorId: step.job.executorId };
    if (reply.github !== undefined) evidence.push({ ref: `ev-${seq}-a`, kind: "other", payload: { github: reply.github, producer } });
    if (reply.failure !== undefined) evidence.push({ ref: `ev-${seq}-f`, kind: "other", payload: { producer, executorFailure: { operationId, stageId: "triage", attempt: 1, status: "failed", summary: reply.failure } } });
  }
  throw new Error("the machine did not settle");
}
const returnedOnce = (w: World): void => {
  expect(w.writes).toEqual(["create-issue-comment", "transition-stage-label"]);
  expect(w.comments).toHaveLength(1);
  expect(w.labels).toContain("gl:awaiting-author");
  expect(w.labels).not.toContain("gl:review-passed");
};
const RELATED: Partial<World> = { logs: { 7001: ASSERT_LOG }, files: [{ path: "pkg/queue/queue.go", status: "modified", patch: "@@\n+x", patchOmitted: false }] };

describe("a removal for failed checks", () => {
  it("the first at this head, every failed job unrelated: Merge queues it once more; nothing is written or rerun", () => {
    const w = new World();
    const { step, evidence } = drive(w);
    expect(step).toMatchObject({ kind: "requeue", removal: "R1", reason: expect.stringContaining("looks unrelated") });
    expect(w.calls.map((c) => c.name)).toEqual(["get-pull", "list-queue-history", "list-issue-comments", "list-workflow-runs", "list-jobs", "get-job-log", "list-pull-files"]);
    // The validator reads the same.
    expect(removalTriaging(evidence, pull, live)).toEqual(step);
  });

  it("one failed job of several that is related returns it: one comment naming job, test and run, then the label", () => {
    const w = new World({ ...RELATED, jobs: { 501: [failedJob(7001, "unit", "Test"), failedJob(7002)] }, logs: { 7001: ASSERT_LOG, 7002: NPM_LOG } });
    const { step, evidence } = drive(w);
    expect(step).toMatchObject({ kind: "done", outcome: "queue-returned", reason: expect.stringContaining("CI / unit (TestQueuePush)") });
    returnedOnce(w);
    const [body] = w.comments;
    expect(body).toContain(queueMarker(HEAD12, GROUP));
    expect(body!.startsWith(`<!-- graphloom-merge-queue: ${HEAD12} ${GROUP.slice(0, 12)} -->`)).toBe(true);
    expect(body).toContain("- `CI / unit`, test `TestQueuePush` ([merge queue run](https://github.com/acme/widget/actions/runs/501))");
    expect(body).toContain("- `CI / build` (");
    expect(w.calls.at(-1)!.input).toMatchObject({ from: "gl:review-passed", to: "gl:awaiting-author", expectedHead: HEAD });
    expect(removalTriaging(evidence, pull, live)).toEqual(step);
  });

  it("an ambiguous failure, a run that is not found or cannot be read, and one that did not start are returned", () => {
    const cases: [Partial<World>, string][] = [
      [{ logs: { 7001: "something odd" } }, "no signature matched the log"],
      [{ logs: {} }, "the job's log could not be read"],
      [{ runs: [] }, "no workflow run of the merge queue was found"],
      [{ runs: "GitHub returned 403" }, "could not be read (GitHub returned 403)"],
      [{ events: [added("A1", 1), removed("R1", 2, "failed_checks", null)] }, "GitHub does not name the commit"],
      [{ jobs: { 501: "GitHub returned 502" } }, "the jobs of CI could not be read whole"],
      [{ jobs: { 501: [{ id: 1, name: "build", conclusion: "cancelled", steps: [] }] } }, "no failed job was found"],
      [{ runs: [run(501), run(502, { name: "Broken", conclusion: "startup_failure" })] }, "workflow Broken failed to start"],
      [{ jobs: { 501: Array.from({ length: 7 }, (_, i) => failedJob(7001 + i)) }, logs: Object.fromEntries(Array.from({ length: 7 }, (_, i) => [7001 + i, NPM_LOG])) }, "7 jobs failed"],
      [{ runs: [1, 2, 3, 4, 5].map((n) => run(n)), jobs: { 1: [failedJob(7001)] } }, "5 workflow runs failed"],
    ];
    for (const [fields, text] of cases) {
      const w = new World(fields);
      expect(drive(w).step, text).toMatchObject({ kind: "done", outcome: "queue-returned", reason: expect.stringContaining(text) });
      returnedOnce(w);
    }
  });

  it("a failing test that also fails on the base is unrelated; one that does not is returned", () => {
    const test: Partial<World> = { jobs: { 501: [failedJob(7001, "unit", "Test")], 900: [failedJob(9001, "unit", "Test")] }, logs: { 7001: ASSERT_LOG, 9001: ASSERT_LOG }, files: RELATED.files! };
    expect(drive(new World({ ...test, baseRuns: [run(900, { event: "push" })] })).step).toMatchObject({ kind: "requeue" });
    const w = new World(test);
    expect(drive(w).step).toMatchObject({ kind: "done", outcome: "queue-returned" });
    returnedOnce(w);
  });

  it("the queue's run still going: its failed jobs count already, and with none known, or a log not there yet, nothing is decided", () => {
    const going = { runs: [run(501, { status: "in_progress", conclusion: null })] };
    expect(drive(new World(going)).step).toMatchObject({ kind: "requeue" });
    for (const fields of [{ jobs: { 501: [] } }, { logs: {} }]) {
      const w = new World({ ...going, ...fields });
      expect(drive(w).step).toMatchObject({ kind: "done", outcome: "merge-waiting", reason: expect.stringContaining("still going") });
      expect(w.writes).toEqual([]);
    }
  });

  it("a failed job of a run still going counts beside four failed runs; with more going than are read nothing is decided", () => {
    const four = [1, 2, 3, 4].map((n) => run(n));
    const jobs = { ...Object.fromEntries([1, 2, 3, 4].map((n) => [n, [failedJob(7000 + n)]])), 5: [failedJob(7005, "unit", "Test")] };
    const logs = { ...Object.fromEntries([1, 2, 3, 4].map((n) => [7000 + n, NPM_LOG])), 7005: ASSERT_LOG };
    const going = (id: number) => run(id, { status: "in_progress", conclusion: null });
    expect(drive(new World({ files: RELATED.files!, runs: [...four, going(5)], jobs, logs })).step).toMatchObject({ kind: "done", outcome: "queue-returned", reason: expect.stringContaining("TestQueuePush") });
    const w = new World({ runs: [run(1), ...Array.from({ length: 8 }, (_, i) => going(10 + i))], jobs: { 1: [failedJob(7001)] } });
    expect(drive(w).step).toMatchObject({ kind: "done", outcome: "merge-waiting", reason: expect.stringContaining("more than are read") });
    expect(w.writes).toEqual([]);
  });

  it("text from a log or a job's name cannot mention a person or add markup", () => {
    const w = new World({ jobs: { 501: [failedJob(7001, "a`b @everyone\n# x")] }, logs: { 7001: "error: @maintainer `rm`" } });
    drive(w);
    for (const line of w.comments[0]!.split("\n")) expect(line.replace(/`[^`]*`/g, "")).not.toContain("@");
  });
});

describe("what stops a head from going round, each alone", () => {
  it("the marker: one removal, an unrelated failure, and the comment of this head", () => {
    // Without the marker this very world is queued again.
    expect(drive(new World()).step).toMatchObject({ kind: "requeue" });
    const w = new World({ comments: [`${queueMarker(HEAD12, GROUP)}\ntext`], labels: ["bug"] });
    expect(drive(w).step).toMatchObject({ kind: "done", outcome: "merge-waiting", reason: expect.stringContaining("returned to its author already") });
    expect(w.writes).toEqual([]);
    // The marker of another head stops nothing.
    expect(drive(new World({ comments: [queueMarker("b".repeat(12), GROUP)] })).step).toMatchObject({ kind: "requeue" });
  });

  it("two removals: both unrelated, and no marker", () => {
    for (const reason of ["failed_checks", "manual"]) {
      const w = new World({ events: [added("A1", 1), removed("R1", 2, reason, null), added("A2", 3), removed("R2", 4)] });
      expect(drive(w).step).toMatchObject({ kind: "done", outcome: "queue-returned", reason: expect.stringContaining("removed it 2 times at this head") });
      returnedOnce(w);
      // Named from the queue's run, not judged: neither the files nor the base are read.
      expect(w.comments[0]).toContain("`CI / build`");
      expect(w.calls.some((c) => c.name === "list-pull-files")).toBe(false);
    }
  });

  it("one removal that is not judged unrelated, and no marker", () => {
    const w = new World(RELATED);
    expect(drive(w).step).toMatchObject({ kind: "done", outcome: "queue-returned" });
    returnedOnce(w);
  });

  it("after a return the same head only ever ends without a write, whoever moved the label", () => {
    const w = new World(RELATED);
    drive(w);
    for (const labels of [w.labels, ["bug"], ["bug", "gl:code-review"]]) {
      const next = new World({ comments: [...w.comments], labels });
      expect(drive(next).step).toMatchObject({ kind: "done", outcome: "merge-waiting" });
      expect(next.writes).toEqual([]);
    }
  });
});

describe("an interrupted return", () => {
  it("comment made, label not: another run writes the label only", () => {
    const w = new World({ ...RELATED, fail: { "transition-stage-label": "GitHub returned 502" } });
    expect(drive(w).step).toMatchObject({ kind: "failed" });
    expect(w.labels).toContain("gl:review-passed");
    const next = new World({ comments: w.comments, labels: w.labels });
    expect(drive(next).step).toMatchObject({ kind: "done", outcome: "queue-returned" });
    expect(next.writes).toEqual(["transition-stage-label"]);
    expect(next.comments).toHaveLength(1);
    expect(next.labels).toContain("gl:awaiting-author");
  });

  it("the same run resumed tries the failed write again, and its validator reads the same", () => {
    for (const name of ["create-issue-comment", "transition-stage-label"]) {
      const w = new World({ ...RELATED, fail: { [name]: "GitHub returned 502" } });
      const { step, evidence } = drive(w);
      expect(step).toMatchObject({ kind: "failed" });
      const before = [...evidence];
      const again = drive(w, { evidence, stale: (r) => before.includes(r) });
      expect(again.step).toMatchObject({ kind: "done", outcome: "queue-returned" });
      expect(w.comments).toHaveLength(1);
      expect(removalTriaging(evidence, pull, live)).toEqual(again.step);
    }
  });

  it("resumed after a failed write, everything is read again: a head that moved meanwhile gets no comment, one already commented no second", () => {
    for (const change of [(w: World) => { w.head = "b".repeat(40); }, (w: World) => { w.pull = { state: "closed" }; }, (w: World) => { w.history = { queueEntry: { state: "queued", position: 1, atHead: true } }; }]) {
      const w = new World({ ...RELATED, fail: { "create-issue-comment": "GitHub returned 502" } });
      const { evidence } = drive(w);
      const before = [...evidence];
      change(w);
      const again = drive(w, { evidence, stale: (r) => before.includes(r) });
      expect(again.step).toMatchObject({ kind: "done", outcome: expect.stringMatching(/superseded|queued/) });
      expect(w.comments).toEqual([]);
      expect(removalTriaging(evidence, pull, live)).toEqual(again.step);
    }
    // The comment went through although GitHub answered with an error: its marker is found.
    const w = new World({ ...RELATED, fail: { "create-issue-comment": "GitHub returned 502" } });
    w.onCall = (name, nth) => { if (name === "create-issue-comment" && nth === 1) w.comments.push(String(w.calls.at(-1)!.input.body)); };
    const { evidence } = drive(w);
    const before = [...evidence];
    expect(drive(w, { evidence, stale: (r) => before.includes(r) }).step).toMatchObject({ kind: "done", outcome: "queue-returned" });
    expect(w.comments).toHaveLength(1);
    expect(w.labels).toContain("gl:awaiting-author");
  });

  it("a head this run commented on is never queued again, though a read that failed before would now say unrelated", () => {
    // Resumed after the label failed, and after the controller died between the two writes (no failed write at all).
    for (const died of [false, true]) {
      const w = new World({ logs: {}, fail: { "transition-stage-label": "GitHub returned 502" } });
      const { step, evidence } = drive(w);
      expect(step).toMatchObject({ kind: "failed" });
      if (died) while (JSON.stringify(evidence.at(-1)).includes("transition-stage-label")) evidence.pop();
      w.logs = { 7001: NPM_LOG };
      const before = [...evidence];
      const again = drive(w, { evidence, stale: (r) => before.includes(r) });
      expect(again.step).toMatchObject({ kind: "done", outcome: "queue-returned" });
      expect(w.comments).toHaveLength(1);
      expect(removalTriaging(evidence, pull, live)).toEqual(again.step);
    }
  });

  it("another run that returned it meanwhile is seen right before the comment", () => {
    const w = new World(RELATED);
    w.onCall = (name, nth) => { if (name === "list-issue-comments" && nth === 2) { w.comments.push(`${queueMarker(HEAD12, GROUP)}\n<!-- graphloom-merge-queue-from: gl:review-passed -->`); w.labels = ["bug", "gl:awaiting-author"]; } };
    drive(w);
    expect(w.comments).toHaveLength(1);
  });
});

describe("what a return writes on", () => {
  it("a dry run reads and judges everything, writes nothing, and says what it would do", () => {
    const w = new World(RELATED);
    expect(drive(w, { profile: dry }).step).toMatchObject({ kind: "done", outcome: "queue-dry-run", reason: expect.stringMatching(/^would return pull request #7 to its author with one comment and move it to gl:awaiting-author: .*nothing was written$/) });
    expect(w.writes).toEqual([]);
    expect(drive(new World(), { profile: dry }).step).toMatchObject({ kind: "requeue" });
  });

  it("without the write grant it stops for the operator, and reads everything afresh once it is given", () => {
    const w = new World(RELATED);
    const { step, evidence } = drive(w, { granted: false });
    expect(step).toMatchObject({ kind: "not-enabled", reason: expect.stringContaining("github.writeTokenEnv") });
    expect(w.writes).toEqual([]);
    w.head = "b".repeat(40);
    expect(drive(w, { evidence }).step).toMatchObject({ kind: "done", outcome: "superseded" });
    expect(w.writes).toEqual([]);
    // Queuing again needs the merge token, not this one.
    expect(drive(new World(), { granted: false }).step).toMatchObject({ kind: "requeue" });
  });

  it("a head that moved, a draft, a block label, a new entry or another removal before the write leaves it alone", () => {
    const changes: [(w: World) => void, string][] = [
      [(w) => { w.head = "b".repeat(40); }, "superseded"],
      [(w) => { w.pull = { state: "closed", merged: true }; }, "superseded"],
      [(w) => { w.pull = { draft: true }; }, "merge-waiting"],
      [(w) => { w.labels = ["bug", "Do-Not-Merge"]; }, "merge-waiting"],
      [(w) => { w.history = { queueEntry: { state: "queued", position: 1, enqueuedAt: null, enqueuer: "someone", atHead: true } }; }, "queued"],
      [(w) => { w.events = [...TWICE.slice(0, 3), removed("R2", 4, "manual", null)]; }, "merge-waiting"],
      [(w) => { w.events = TWICE; }, "merge-waiting"],
      [(w) => { w.history = { complete: false }; }, "merge-waiting"],
      [(w) => { w.fail = { "get-pull": "502" }; }, "merge-waiting"],
    ];
    for (const [change, outcome] of changes) {
      const w = new World(RELATED);
      w.onCall = (name, nth) => { if (name === "get-pull" && nth === 2) change(w); };
      expect(drive(w).step, String(change)).toMatchObject({ kind: "done", outcome });
      expect(w.writes).toEqual([]);
    }
  });

  it("comments that cannot be read whole decide nothing", () => {
    const w = new World({ fail: { "list-issue-comments": "502" } });
    expect(drive(w).step).toMatchObject({ kind: "done", outcome: "merge-waiting" });
  });

  it("another stage's label is left as it is; one waiting on its author already gets the comment only", () => {
    for (const label of ["gl:code-review", "gl:needs-maintainer", "gl:awaiting-author"]) {
      const w = new World({ ...RELATED, labels: ["bug", label] });
      expect(drive(w).step).toMatchObject({ kind: "done", outcome: "queue-returned" });
      expect(w.writes).toEqual(["create-issue-comment"]);
      expect(w.labels).toEqual(["bug", label]);
    }
    const bare = new World({ ...RELATED, labels: ["bug"] });
    expect(drive(bare).step).toMatchObject({ outcome: "queue-returned" });
    expect(bare.calls.at(-1)!.input).toMatchObject({ from: "", to: "gl:awaiting-author" });
  });
});

describe("the way from Describe to Triage and on to Merge", () => {
  const record = (name: string, stageId: string, github: Record<string, unknown>): EvidenceRecord => { const operationId = `op-${++seq}`; return { ref: `ev-${seq}`, kind: "other", payload: { github, producer: { operationId, stageId, purpose: "diagnostic", readOnly: true, kind: "command", executorId: `graphloom.github/${name}` } } }; };
  const history = (stage: string, events: Event[], more: Record<string, unknown> = {}) => record("list-queue-history", stage, { items: [{ number: 7, headSha: HEAD, baseRef: "main", mergeQueueEnabled: true, queueEntry: null, headSince: "2026-12-06T00:00:00Z", events, complete: true, ...more }], queue: { entries: [], complete: true }, page: { complete: true } });

  it("only a settled failed_checks removal at this head is judged, and only while merging or its dry run is on", () => {
    const judged = (events: Event[], more: Record<string, unknown> = {}, p = live) => removalToJudge([history("describe", events, more)], pull, p);
    expect(judged(ONCE)).toBe(true);
    expect(judged(TWICE)).toBe(true);
    expect(judged(ONCE, {}, dry)).toBe(true);
    expect(judged(ONCE, {}, profile({ enabled: false }))).toBe(false);
    expect(judged(ONCE, {}, profile({ via: "direct" }))).toBe(false);
    for (const reason of ["merge_conflict", "manual", "ci_timeout", "merged"]) expect(judged([added("A1", 1), removed("R1", 2, reason)])).toBe(false);
    expect(judged([])).toBe(false);
    expect(judged(ONCE, { complete: false })).toBe(false);
    expect(judged([...ONCE, added("A2", 3)])).toBe(false);
    expect(judged(ONCE, { headSha: GROUP })).toBe(false);
    expect(removalToJudge([], pull, live)).toBe(false);
  });

  it("Merge takes the one removal judged, reading the approval and the head as for the first time; any other stops it", () => {
    const now = (fields: Record<string, unknown> = {}) => record("get-pull", "merge", { item: { state: "open", draft: false, merged: false, head: { sha: HEAD }, mergeableState: "clean", labels: ["gl:review-passed"], ...fields } });
    const reviews = (state = "APPROVED") => record("list-pull-reviews", "merge", { items: [{ user: "maintainer", state, commitId: HEAD }], page: { complete: true } });
    const suites = record("list-check-suites", "merge", { items: [{ status: "completed", conclusion: "success" }], page: { complete: true } });
    const step = (ev: EvidenceRecord[], again: { removal: string } | undefined = { removal: "R1" }, p = live) => merging(ev, pull, p, undefined, true, again);
    const start = [now(), reviews(), suites];
    expect(step([])).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/get-pull" } });
    expect(step([now({ head: { sha: GROUP } })])).toMatchObject({ kind: "done", outcome: "superseded" });
    expect(step([now(), reviews("DISMISSED")])).toMatchObject({ kind: "done", outcome: "merge-waiting" });
    expect(step([...start, history("merge", ONCE)])).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/list-pull-reviews" } });
    expect(step([...start, history("merge", ONCE), reviews("DISMISSED")])).toMatchObject({ kind: "done", outcome: "merge-waiting" });
    expect(step([...start, history("merge", ONCE), reviews()])).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/enqueue-pull-request", input: { expectedHead: HEAD, lastAddition: "A1" } } });
    expect(step([...start, history("merge", ONCE), reviews()], undefined, dry)).toMatchObject({ kind: "done", outcome: "queue-dry-run", reason: expect.stringContaining("would queue pull request #7 again") });
    const refused = (events: Event[], again?: { removal: string }, more: Record<string, unknown> = {}) => expect(merging([...start, history("merge", events, more), reviews()], pull, live, undefined, true, again)).toMatchObject({ kind: "done", outcome: "merge-waiting" });
    refused(ONCE);
    refused(ONCE, { removal: "R0" });
    refused(TWICE, { removal: "R1" });
    refused(TWICE, { removal: "R2" });
    refused(ONCE, { removal: "R1" }, { complete: false });
    refused([...ONCE, added("A2", 3)], { removal: "R1" });
  });

  it("the edge from Triage to Merge is in the definition of merge.via: queue only", () => {
    const edges = (p: typeof live) => definitionFor(p).edges!.filter((e) => e.from === "triage").map((e) => e.to);
    expect(edges(live)).toEqual(["route", "merge"]);
    expect(edges(profile({ via: "direct" }))).toEqual(["route"]);
    expect(edges(profile({ via: undefined }))).toEqual(["route"]);
  });
});
