// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * pr-maintain's contributor loop with `merge.via: "queue"` end to end (docs/design-pr-maintain.md §19), against the fake GitHub's merge queue.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { evaluate } from "@graphloom/loop";
import type { LoopCandidatesInput, LoopCandidatesReply } from "@graphloom/sdk";
import { createController, loadRunState } from "@graphloom/controller";
import type { FakeGitHub, FakePull } from "@graphloom/executor-github/testing";
import { createLoopReadHost } from "../src/loop-read-host.js";
import { HEAD, CI_WORKFLOW, type Case, profile, run, REVIEWS_PATH, writes, pr, comments, approvedHead, clean, forwardRefusalsOf } from "./pr-maintain-contributor.js";

describe("merge.via: queue puts the pull request in GitHub's merge queue (docs/design-pr-maintain.md §19)", () => {
  const VIA = { enabled: true, via: "queue" };
  const passed = ["bug", "enhancement", "documentation", "area/server", "gl:review-passed"];
  const withQueue = (more?: (g: FakeGitHub) => void) => (g: FakeGitHub): void => { g.mergeQueues.set("main", []); more?.(g); };
  const base = (more: Case = {}): Case => ({ merge: VIA, mergeToken: true, reviews: approvedHead, pull: clean, labels: passed, setup: withQueue(), ...more });
  const wrote = (g: FakeGitHub) => writes(g).map((r) => `${r.method} ${r.path}`);
  /** Once `when` holds at a request, `act` once. */
  const once = (when: (g: FakeGitHub) => boolean, act: (g: FakeGitHub) => void) => (g: FakeGitHub): void => {
    let done = false;
    const before = g.onRequest;
    g.onRequest = (req) => {
      before?.(req);
      if (!done && when(g)) { done = true; act(g); }
    };
  };
  const reviewReads = (g: FakeGitHub): number => g.requests.filter((r) => r.method === "GET" && r.path.startsWith(REVIEWS_PATH)).length;

  it("an approved, clean, green one is queued at the judged head, labelled gl:review-passed first, and the run ends without waiting; the next run finds it there", async () => {
    const { report, github, agentJobs } = await run("prc-queue", base());
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(report.outcome).toMatchObject({ label: "queued", nothingToDeliver: true });
    expect(github.enqueues).toEqual([{ number: 7, head: HEAD, enqueuer: "graphloom-bot" }]);
    expect(github.merges).toEqual([]);
    // GitHub writes the queue's commit from the repository's settings: no message is composed.
    expect(agentJobs).toEqual([]);
    expect(pr(github)).toMatchObject({ state: "open", labels: expect.arrayContaining(["gl:review-passed"]) });
    const state = await loadRunState(report.stateDir);
    expect(state.receipts.filter((r) => r.valid).map((r) => r.stageId)).toEqual(["inspect", "describe", "merge"]);
    const before = writes(github).length;
    const again = await run("prc-queue-2", base(), github);
    expect(again.report.outcome).toMatchObject({ label: "queued" });
    expect(github.enqueues).toHaveLength(1);
    expect(writes(github)).toHaveLength(before);
  }, 240_000);

  it("an app that never reports to its check suite holds nothing back: from the loop's listing to the queue's dry run", async () => {
    // The suites of a real pull request, approved and clean: two apps' queued and empty since the push, GitHub Actions' all passed.
    const never = (app: string) => ({ status: "queued", conclusion: null, app, checkRuns: 0 });
    const passes = (checkRuns: number) => ({ status: "completed", conclusion: "success", app: "github-actions", checkRuns });
    const checkSuites = [never("quality-gate"), never("build-server"), passes(2), passes(1), passes(6), passes(2), passes(49)];
    const suitesOf = (suites: typeof checkSuites) => base({ merge: { ...VIA, dryRun: true }, pull: { ...clean, author: "contributor", milestone: 1, checkSuites: suites, latestReviews: [{ user: "maintainer", state: "approved", commit: HEAD, association: "MEMBER" }] } });
    const { report, github } = await run("prc-queue-empty-suites", suitesOf(checkSuites));
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(report.outcome).toMatchObject({ label: "queue-dry-run" });
    expect(report.blocker ?? "").toContain("2 check suite(s) of apps other than github-actions ignored");
    expect([...github.enqueues, ...github.merges]).toEqual([]);

    // The tick that starts it: the shipped hook, the real evaluator and the real listing of the same GitHub.
    const plugin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../examples/plugins/pr-maintain");
    const { loopCandidates } = (await import(/* @vite-ignore */ path.join(plugin, "dist/index.js"))) as { loopCandidates: (input: LoopCandidatesInput) => LoopCandidatesReply };
    const allowedReads = (JSON.parse(readFileSync(path.join(plugin, "graphloom.manifest.json"), "utf8")) as { loop: { reads: string[] } }).loop.reads;
    const tick = async () => {
      const host = await createLoopReadHost({ config: { github: { tokenEnv: "READ_TOKEN", baseUrl: github.baseUrl } }, env: { READ_TOKEN: "read-token" }, loopName: "maintain", tickId: "t1" });
      try {
        return await evaluate({ hook: async (input) => loopCandidates(input), read: (read) => host.read(read, new AbortController().signal) }, { protocol: 1, profile: profile(undefined, undefined, { ...VIA, dryRun: true }), now: "2026-12-31T10:00:00.000Z", allowedReads });
      } finally {
        await host.close();
      }
    };
    expect(await tick()).toMatchObject({ candidates: [{ key: `github:acme/widget#7@${HEAD.slice(0, 12)}-queue`, taskArgs: [`acme/widget#7 at ${HEAD}`] }] });
    // GitHub Actions' own suite, still empty, is waited for.
    pr(github).checkSuites = [...checkSuites, never("github-actions")];
    expect(await tick()).toMatchObject({ candidates: [], skipped: [{ reason: expect.stringContaining("a check suite has not passed") }] });
  }, 120_000);

  it("a head GitHub calls unstable only for a leftover waiting run is listed and queued (§22.3); any other unstable one is neither", async () => {
    const publish = ".github/workflows/publish.yml";
    const leftover = { status: "completed", conclusion: "action_required", checkRuns: 0, workflow: { path: publish } };
    const scene = (pull: Partial<FakePull> = {}, on = "push"): Case => base({
      merge: VIA,
      workflowRuns: [{ id: 72, name: "Publish", headSha: HEAD, path: publish, checkSuiteId: 7000 + clean.checkSuites!.length }],
      baseFiles: [{ path: publish, content: `name: Publish\non: ${on}\njobs: {}\n` }],
      pull: { ...clean, author: "contributor", milestone: 1, checkSuites: [...clean.checkSuites!, leftover], latestReviews: [{ user: "maintainer", state: "approved", commit: HEAD, association: "MEMBER" }], ...pull },
    });
    const plugin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../examples/plugins/pr-maintain");
    const { loopCandidates } = (await import(/* @vite-ignore */ path.join(plugin, "dist/index.js"))) as { loopCandidates: (input: LoopCandidatesInput) => LoopCandidatesReply };
    const allowedReads = (JSON.parse(readFileSync(path.join(plugin, "graphloom.manifest.json"), "utf8")) as { loop: { reads: string[] } }).loop.reads;
    const keys = async (github: FakeGitHub) => {
      const host = await createLoopReadHost({ config: { github: { tokenEnv: "READ_TOKEN", baseUrl: github.baseUrl } }, env: { READ_TOKEN: "read-token" }, loopName: "maintain", tickId: "t1" });
      try {
        const out = await evaluate({ hook: async (input) => loopCandidates(input), read: (read) => host.read(read, new AbortController().signal) }, { protocol: 1, profile: profile(undefined, undefined, VIA), now: "2027-01-01T10:00:00.000Z", allowedReads });
        return (out as { candidates: Array<{ key: string }> }).candidates.map((c) => c.key);
      } finally {
        await host.close();
      }
    };

    const dry = await run("prc-queue-leftover-dry", { ...scene(), merge: { ...VIA, dryRun: true } });
    expect(dry.report.outcome, dry.report.blocker).toMatchObject({ label: "queue-dry-run" });
    expect(dry.report.blocker).toContain("unstable only for a leftover run");
    // The real tick lists it, and the run it starts queues it.
    expect(await keys(dry.github)).toEqual([expect.stringMatching(new RegExp(`^github:acme/widget#7@${HEAD.slice(0, 12)}-leftover-queue(-[0-9a-f]{12})?-live$`))]);
    const { report, github } = await run("prc-queue-leftover", scene(), dry.github);
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(report.outcome, report.blocker).toMatchObject({ label: "queued" });
    expect(github.enqueues).toEqual([{ number: 7, head: HEAD, enqueuer: "graphloom-bot" }]);

    for (const [id, other] of Object.entries({
      pending: scene({ commitStatuses: [{ context: "scan", state: "pending" }] }),
      failing: scene({ commitStatuses: [{ context: "scan", state: "failure" }] }),
      suite: scene({ checkSuites: [...clean.checkSuites!, leftover, { status: "completed", conclusion: "failure" }] }),
      trigger: scene({}, "[push, pull_request]"),
      plain: scene({ mergeState: "UNSTABLE", checkSuites: clean.checkSuites! }),
    })) {
      const out = await run(`prc-queue-unstable-${id}`, other);
      expect(out.report, `${id}: ${out.report.stopReason}: ${out.report.blocker}`).toMatchObject({ status: "succeeded" });
      expect([...out.github.enqueues, ...out.github.merges], id).toEqual([]);
      expect((await keys(out.github)).filter((k) => /-(queue|merge)/.test(k)), id).toEqual([]);
    }
  }, 600_000);

  it("never queues one the queue took out at this head, one past maxQueued, or one whose base has no queue, and merges none directly", async () => {
    const removed = await run("prc-queue-removed", base({ setup: withQueue((g) => { g.queueAdd(7, "maintainer"); g.queueRemove(7, "manual", { by: "someone" }); }) }));
    const full = await run("prc-queue-full", base({ merge: { ...VIA, queue: { maxQueued: 1 } }, setup: withQueue((g) => { g.pulls.push({ number: 8, title: "Other", state: "open", head: "maintainer:other", base: "main", body: "", author: "maintainer", headSha: "e".repeat(40) } as FakePull); g.queueAdd(8, "maintainer"); }) }));
    const none = await run("prc-queue-none", base({ setup: () => {} }));
    for (const [out, text] of [[removed, "removed from the merge queue at this head (manual, by someone"], [full, "queue full: 1 of 1 (#8)"], [none, "main has no merge queue"]] as const) {
      expect(out.report, `${out.report.stopReason}: ${out.report.blocker}`).toMatchObject({ status: "succeeded" });
      expect(out.report.outcome).toMatchObject({ label: "merge-waiting" });
      expect(out.report.blocker).toContain(text);
      expect([...out.github.enqueues, ...out.github.merges]).toEqual([]);
    }
  }, 300_000);

  it("a dry run and a missing merge token queue nothing and write no label", async () => {
    const dry = await run("prc-queue-dry", base({ merge: { ...VIA, dryRun: true } }));
    expect(dry.report.outcome).toMatchObject({ label: "queue-dry-run" });
    const ungranted = await run("prc-queue-ungranted", base({ mergeToken: false }));
    expect(ungranted.report.outcome).toMatchObject({ label: "merge-ready" });
    for (const out of [dry, ungranted]) {
      expect(out.github.enqueues).toEqual([]);
      expect(pr(out.github).labels).not.toContain("gl:review-passed");
    }
  }, 240_000);

  it("a head pushed, or an approval dismissed, while the run judges queues nothing", async () => {
    // Merge writes the label before its last reads.
    const inMerge = (g: FakeGitHub) => (pr(g).labels ?? []).includes("gl:review-passed");
    const moved = await run("prc-queue-moved", base({ setup: withQueue(once(inMerge, (g) => g.pushHead(7, "e".repeat(40)))) }));
    expect(moved.report, `${moved.report.stopReason}: ${moved.report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(moved.report.outcome).toMatchObject({ label: "superseded" });
    const dismissed = await run("prc-queue-dismissed", base({ setup: withQueue(once(inMerge, (g) => g.reviews.set(7, [{ ...approvedHead[0]!, state: "DISMISSED" }]))) }));
    expect(dismissed.report.outcome, dismissed.report.blocker).toMatchObject({ label: "merge-waiting" });
    expect(reviewReads(dismissed.github)).toBeGreaterThanOrEqual(2);
    for (const out of [moved, dismissed]) expect(out.github.enqueues).toEqual([]);
  }, 240_000);

  it("an enqueue GitHub refuses ends the run with the reason, not as a merge", async () => {
    const { report, github } = await run("prc-queue-forbidden", base({ pull: { ...clean, enqueueResult: "forbidden" } }));
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(report.outcome).toMatchObject({ label: "merge-waiting" });
    expect(report.blocker).toContain("may lack the permission");
    expect([...github.enqueues, ...github.merges]).toEqual([]);
  }, 120_000);

  it("a queued one is left alone: behind, conflicting, with runs awaiting approval or without its labels, nothing is written", async () => {
    const route = { enabled: true, reReview: { enabled: true } };
    const queued = withQueue((g) => g.queueAdd(7, "maintainer"));
    const maintain = { update: { scope: "all" } };
    for (const [id, pull] of Object.entries({
      behind: { ...clean, mergeState: "BEHIND" },
      conflict: { ...clean, mergeable: "CONFLICTING", mergeState: "DIRTY" },
      ci: { ...clean, labels: [], checkSuites: [{ status: "completed", conclusion: "action_required" }] },
    } as Record<string, Partial<FakePull>>)) {
      const { report, github } = await run(`prc-queued-${id}`, base({ pull, route, maintain, setup: queued }));
      expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
      expect(report.outcome).toMatchObject({ label: "queued" });
      expect(wrote(github)).toEqual([]);
      expect(pr(github).headSha).toBe(HEAD);
    }
    const older = await run("prc-queued-older", base({ setup: withQueue((g) => { g.queueAdd(7, "maintainer"); g.pushHead(7, HEAD); }) }));
    expect(older.report.outcome).toMatchObject({ label: "merge-waiting" });
    expect(older.report.blocker).toContain("older head");
    expect(wrote(older.github)).toEqual([]);
  }, 480_000);

  it("one queued by hand after Describe is not updated: Update reads the queue right before its write", async () => {
    const setup = withQueue(once((g) => (pr(g).labels ?? []).includes("area/server"), (g) => { g.queueAdd(7, "maintainer"); }));
    const { report, github } = await run("prc-queued-late", base({ pull: { ...clean, mergeState: "BEHIND" }, maintain: { update: { scope: "all" } }, setup }));
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(report.outcome).toMatchObject({ label: "queued" });
    expect(wrote(github).filter((w) => w.startsWith("PUT"))).toEqual([]);
    expect(pr(github).headSha).toBe(HEAD);
    const state = await loadRunState(report.stateDir);
    expect(state.receipts.filter((r) => r.valid).map((r) => r.stageId)).toEqual(["inspect", "describe", "update"]);
  }, 120_000);

  describe("a pull request whose checks failed in the queue (§19.5)", () => {
    const NPM_LOG = ["npm ERR! code ETIMEDOUT", "npm ERR! network request to https://registry.npmjs.org/x failed, reason: connect ETIMEDOUT 104.16.0.1:443"].join("\n");
    const TEST_LOG = ["--- FAIL: TestGreet (0.01s)", "    widget_test.go:42: expected 3, got 2", "FAIL\tgithub.com/acme/widget/server\t0.123s"].join("\n");
    /** GitHub's queue takes #7 out: the `merge_group` run at its commit failed in one job, with this log. */
    const failsInQueue = (g: FakeGitHub, log: string, id = 900): void => {
      const { groupSha } = g.mergeQueues.get("main")!.find((e) => e.number === 7)!;
      g.workflowRuns.push({ id, name: "CI", path: CI_WORKFLOW, event: "merge_group", headSha: groupSha, branch: `gh-readonly-queue/main/pr-7-${id}`, conclusion: "failure", createdAt: "2026-12-06T00:00:00Z", updatedAt: "2026-12-06T00:05:00Z" });
      g.jobs.push({ id: id * 10, runId: id, name: "unit", conclusion: "failure", steps: [{ number: 1, name: "Install dependencies", conclusion: "failure" }] });
      g.jobLogs.set(id * 10, log);
      g.queueRemove(7, "failed_checks");
    };
    const removed = (log: string) => withQueue((g) => { pr(g).labels = ["bug", "area/server", "gl:review-passed"]; pr(g).milestone = 1; g.queueAdd(7, "graphloom-bot"); failsInQueue(g, log); });
    const stage = (g: FakeGitHub) => (pr(g).labels ?? []).filter((l) => l.startsWith("gl:"));
    const nodes = async (report: { stateDir: string }) => (await loadRunState(report.stateDir)).receipts.filter((r) => r.valid).map((r) => r.stageId);
    const ok = (out: Awaited<ReturnType<typeof run>>, label: string): void => {
      expect(out.report, `${out.report.stopReason}: ${out.report.blocker}`).toMatchObject({ status: "succeeded" });
      expect(out.report.outcome, out.report.blocker).toMatchObject({ label });
    };

    it("an unrelated failure is queued once more, on the new edge from Triage to Merge; the second one returns it to its author, and then nothing more is written", async () => {
      const first = await run("prc-queue-again", base({ setup: removed(NPM_LOG) }));
      const { github } = first;
      ok(first, "queued");
      expect(await nodes(first.report)).toEqual(["inspect", "describe", "triage", "merge"]);
      expect(forwardRefusalsOf(await loadRunState(first.report.stateDir))).toEqual([]);
      expect(github.enqueues).toEqual([{ number: 7, head: HEAD, enqueuer: "graphloom-bot" }]);
      expect(wrote(github)).toEqual([]);

      failsInQueue(github, NPM_LOG, 901);
      const second = await run("prc-queue-again-2", base(), github);
      ok(second, "queue-returned");
      expect(await nodes(second.report)).toEqual(["inspect", "describe", "triage"]);
      expect(comments(github)).toHaveLength(1);
      expect(comments(github)[0]!.body).toMatch(new RegExp(`^<!-- graphloom-merge-queue: ${HEAD.slice(0, 12)} [0-9a-f]{12} -->`));
      expect(comments(github)[0]!.body).toContain("`CI / unit`");
      expect(stage(github)).toEqual(["gl:awaiting-author"]);

      const before = writes(github).length;
      const third = await run("prc-queue-again-3", base(), github);
      ok(third, "merge-waiting");
      expect(third.report.blocker).toContain("returned to its author already");
      expect(writes(github)).toHaveLength(before);
      expect(github.enqueues).toHaveLength(1);
      expect(github.merges).toEqual([]);
    }, 360_000);

    it("a failure in what it changes returns it at once, naming the test; a label a person removes is not put back", async () => {
      const first = await run("prc-queue-related", base({ setup: removed(TEST_LOG) }));
      const { github } = first;
      ok(first, "queue-returned");
      expect(comments(github)[0]!.body).toContain("`CI / unit`, test `TestGreet`");
      expect(stage(github)).toEqual(["gl:awaiting-author"]);
      pr(github).labels = ["bug"];
      const again = await run("prc-queue-related-2", base(), github);
      ok(again, "merge-waiting");
      expect(comments(github)).toHaveLength(1);
      expect(stage(github)).toEqual([]);
      expect(github.enqueues).toEqual([]);
    }, 240_000);

    it("a return that stops between comment and label is finished by a resume, or by another run, without a second comment", async () => {
      // An unknown outcome (502) stops the run at the write; a refusal (403) comes back to Triage, which stops it.
      for (const [how, status, stopReason] of [["resume", 502, "stage label outcome unknown"], ["resume", 403, "return to the author unfinished"], ["another run", 502, "stage label outcome unknown"]] as const) {
        const refuse: Case["refuse"] = [["PUT", "/repos/acme/widget/issues/7/labels", status]];
        const id = `prc-queue-cut-${how === "resume" ? 1 : 2}-${status}`;
        const { report, github, runner } = await run(id, base({ labels: [...passed, "gl:awaiting-author"], setup: removed(TEST_LOG), refuse }));
        expect(report, report.blocker).toMatchObject({ status: "stopped", stopReason: expect.stringContaining(stopReason) });
        expect(comments(github)).toHaveLength(1);
        expect(stage(github)).toEqual(["gl:review-passed"]);
        const end = how === "resume" ? await createController().resume({ runRef: report.stateDir, runner }) : (await run(`${id}-next`, base(), github)).report;
        expect(end, `${end.stopReason}: ${end.blocker}`).toMatchObject({ status: "succeeded", outcome: { label: "queue-returned" } });
        expect(comments(github)).toHaveLength(1);
        expect(stage(github)).toEqual(["gl:awaiting-author"]);
      }
    }, 360_000);

    it("a dry run writes nothing and says what it would do; an approval withdrawn while the failure is judged queues nothing", async () => {
      for (const [log, text] of [[NPM_LOG, "would queue pull request #7 again"], [TEST_LOG, "would return pull request #7 to its author"]] as const) {
        const out = await run(`prc-queue-dry-${log === NPM_LOG ? 1 : 2}`, base({ merge: { ...VIA, dryRun: true }, setup: removed(log) }));
        ok(out, "queue-dry-run");
        expect(out.report.blocker).toContain(text);
        expect([...writes(out.github), ...out.github.enqueues]).toEqual([]);
      }
      const judging = (g: FakeGitHub) => g.requests.some((r) => r.path.includes("/actions/jobs/"));
      const lost = await run("prc-queue-lost", base({ setup: (g) => { removed(NPM_LOG)(g); once(judging, (x) => x.reviews.set(7, [{ ...approvedHead[0]!, state: "DISMISSED" }]))(g); } }));
      ok(lost, "merge-waiting");
      expect(await nodes(lost.report)).toEqual(["inspect", "describe", "triage", "merge"]);
      expect(lost.github.enqueues).toEqual([]);
    }, 360_000);
  });

  it("without merge.via nothing reads the queue, on a repository that has one too", async () => {
    const { report, github } = await run("prc-queue-off", base({ merge: { enabled: true, dryRun: true } }));
    expect(report.outcome).toMatchObject({ label: "merge-dry-run" });
    expect(github.requests.filter((r) => /queue/i.test(JSON.stringify(r)))).toEqual([]);
    expect(github.enqueues).toEqual([]);
  }, 120_000);
});
