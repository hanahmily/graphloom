// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * pr-maintain's contributor loop end to end: a changelog-only conflict (docs/design-pr-maintain.md §13.5) and re-approval (§14.6).
 */
import { describe, expect, it } from "vitest";
import { createController, loadRunState } from "@graphloom/controller";
import type { FakeGitHub, FakeReview } from "@graphloom/executor-github/testing";
import { HEAD, CI_WORKFLOW, run, REVIEWS_PATH, losesApproval, LOST_TEXT, APPROVERS, lostCases, lostProfile, lostReviews, writes, comments, branchRun, WIDGET, withEntry } from "./pr-maintain-contributor.js";

describe("pr-maintain's contributor loop: a changelog-only conflict (docs/design-pr-maintain.md §13.5)", () => {
  it("merges a same-repository pull request's changelog-only conflict deterministically and pushes it with the lease: no agent, no local check", async () => {
    const { report, github, remote, head } = await branchRun("prc-changelog", { "greet.go": "package widget\n", "CHANGES.md": withEntry("- Greet the widget.") }, { "CHANGES.md": withEntry("- Bye parts.") });
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(report.outcome?.label).toBe("pushed");
    const pushed = remote("rev-parse", "fix");
    expect(pushed).not.toBe(head);
    expect(remote("rev-parse", `${pushed}^`)).toBe(remote("rev-parse", "main"));
    expect(remote("show", `${pushed}:CHANGES.md`)).toBe(withEntry("- Bye parts.\n- Greet the widget.").trimEnd());
    expect(remote("show", `${pushed}:greet.go`)).toBe("package widget");
    const state = await loadRunState(report.stateDir);
    expect(state.receipts.filter((r) => r.valid).map((r) => r.stageId)).toEqual(["inspect", "describe", "integrate", "push"]);
    // Only git work and the changelog's write ran locally: no check in a checkout, no agent.
    const commands = state.evidence.filter((e) => e.kind === "command" && (e.payload as { environment?: unknown }).environment === undefined).map((e) => (e.payload as { command: { id: string } }).command.id);
    expect(commands).toEqual(["pr-apply", "changelog-write", "pr-compose"]);
    // The failing check and preparation, the stale pin and the unnameable toolchain of the profile never came into it.
    expect(state.definition.environment).toBeUndefined();
    expect(state.toolchains).toBeUndefined();
    expect(state.evidence.some((e) => (e.payload as { environment?: unknown } | undefined)?.environment !== undefined)).toBe(false);
    expect(comments(github)).toEqual([]);
  }, 180_000);

  it("merges a fork's changelog-only conflict from the ref GitHub serves its head under and pushes it to the fork's branch with the lease", async () => {
    const { report, github, remote, base, head } = await branchRun("prc-fork-merge", { "greet.go": "package widget\n", "CHANGES.md": withEntry("- Greet the widget.") }, { "CHANGES.md": withEntry("- Bye parts.") }, { fork: true });
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(report.outcome?.label).toBe("pushed");
    const pushed = remote("rev-parse", "fix");
    expect(pushed).not.toBe(head);
    // The merge sits on the base's current head, in the fork's repository; the base repository's own branch did not move.
    expect(remote("rev-parse", `${pushed}^`)).toBe(base("rev-parse", "main"));
    expect(remote("show", `${pushed}:CHANGES.md`)).toBe(withEntry("- Bye parts.\n- Greet the widget.").trimEnd());
    expect(remote("show", `${pushed}:greet.go`)).toBe("package widget");
    expect(base("rev-parse", "refs/pull/7/head")).toBe(head);
    const state = await loadRunState(report.stateDir);
    expect(state.receipts.filter((r) => r.valid).map((r) => r.stageId)).toEqual(["inspect", "describe", "integrate", "push"]);
    // The head was fetched by ref, not by the fork's branch name; no agent and no check ran.
    const refreshed = state.evidence.map((e) => e.payload as { schema?: string; ref?: string; branch?: string; rebase?: boolean }).filter((p) => p.schema === "run-base-refresh-v1");
    expect(refreshed.some((p) => p.ref === "refs/pull/7/head" && p.rebase === false && p.branch === undefined)).toBe(true);
    const commands = state.evidence.filter((e) => e.kind === "command" && (e.payload as { environment?: unknown }).environment === undefined).map((e) => (e.payload as { command: { id: string } }).command.id);
    expect(commands).toEqual(["pr-apply", "changelog-write", "pr-compose"]);
    expect(comments(github)).toEqual([]);
  }, 180_000);

  it("with merge.via: queue the push reads the queue right before it: one queued meanwhile is not pushed, and an unreadable queue stops the run until a resume reads it (§19.6)", async () => {
    // Describe lists the repository's labels right after its own read of the queue: there the test acts.
    const conflict = [{ "greet.go": "package widget\n", "CHANGES.md": withEntry("- Greet the widget.") }, { "CHANGES.md": withEntry("- Bye parts.") }] as const;
    const merge = { via: "queue" };
    let reads = 0;
    const held = await branchRun("prc-push-queued", ...conflict, { merge, setup: (g) => { g.mergeQueues.set("main", []); g.onRequest = (req) => { if (req.path.includes("/widget/labels") && reads++ === 0) g.queueAdd(7, "maintainer"); }; } });
    expect(held.report, `${held.report.stopReason}: ${held.report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(held.report.outcome).toMatchObject({ label: "queued" });
    expect(held.remote("rev-parse", "fix")).toBe(held.head);
    expect((await loadRunState(held.report.stateDir)).receipts.filter((r) => r.valid).map((r) => r.stageId)).toEqual(["inspect", "describe", "integrate", "push"]);

    reads = 0;
    const unread = await branchRun("prc-push-unread", ...conflict, { merge, setup: (g) => { g.mergeQueues.set("main", []); g.onRequest = (req) => { if (req.path.includes("/widget/labels") && reads++ === 0) g.refuseNext("POST", "/graphql", 403, "Resource not accessible"); }; } });
    expect(unread.report).toMatchObject({ status: "stopped", stopReason: "merge queue cannot be read" });
    expect(unread.remote("rev-parse", "fix")).toBe(unread.head);
    const resumed = await createController().resume({ runRef: unread.report.stateDir, runner: unread.runner });
    expect(resumed, `${resumed.stopReason}: ${resumed.blocker}`).toMatchObject({ status: "succeeded" });
    expect(resumed.outcome).toMatchObject({ label: "pushed" });
    expect(unread.remote("rev-parse", "fix")).not.toBe(unread.head);
  }, 300_000);

  it("holds a same-repository pull request whose conflict is not only the changelog, writing nothing to its branch", async () => {
    const { report, github, remote, head } = await branchRun(
      "prc-changelog-code",
      { "widget.go": WIDGET.replace("\"hello\"", "\"hello, fix\""), "CHANGES.md": withEntry("- Greet the widget.") },
      { "widget.go": WIDGET.replace("\"hello\"", "\"hello, main\""), "CHANGES.md": withEntry("- Bye parts.") },
    );
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(report.outcome?.label).toBe("held");
    expect(comments(github)[0]!.body).toContain("in widget.go");
    expect(remote("rev-parse", "fix")).toBe(head);
    const state = await loadRunState(report.stateDir);
    expect(state.receipts.filter((r) => r.valid).map((r) => r.stageId)).toEqual(["inspect", "describe", "integrate", "hold"]);
  }, 180_000);

  it("holds after merging when pushing is not enabled", async () => {
    const { report, github, remote, head } = await branchRun("prc-changelog-no-push", { "CHANGES.md": withEntry("- Greet the widget.") }, { "CHANGES.md": withEntry("- Bye parts.") }, { push: false });
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(report.outcome?.label).toBe("held");
    expect(comments(github)[0]!.body).toContain("pushing is not enabled");
    expect(remote("rev-parse", "fix")).toBe(head);
  }, 180_000);
  describe("keeping a changelog-conflicting pull request current, then approving its CI (docs/design-pr-maintain.md §13.4, §13.5)", () => {
    const entries = [{ "greet.go": "package widget\n", "CHANGES.md": withEntry("- Greet the widget.") }, { "CHANGES.md": withEntry("- Bye parts.") }] as const;
    const trusted = {
      ci: { autoApprove: true, trustedWorkflows: [CI_WORKFLOW] },
      baseFiles: [{ path: CI_WORKFLOW, ref: "main", content: "on: pull_request\njobs:\n  test:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: go test ./...\n" }],
      githubTimeoutMs: 1_000,
    };
    const approved: FakeReview[] = [{ id: 1, user: "maintainer", body: "", state: "APPROVED", commitId: "d".repeat(40), comments: [] }];
    const stages = async (report: { stateDir: string }) => (await loadRunState(report.stateDir)).receipts.filter((r) => r.valid).map((r) => r.stageId);

    it("approved by the maintainer: merges the changelog, pushes it, and goes on to Approve for the pushed head in the same run", async () => {
      const { report, remote, head } = await branchRun("prc-cl-approved", ...entries, { ...trusted, reviews: approved, maintain: { update: { scope: "all" } } });
      expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
      // No run of the pushed commit appears in the fake GitHub (it does not see the git push): the run ends as the push did, after Approve waited.
      expect(report.outcome?.label).toBe("pushed");
      expect(remote("rev-parse", "fix")).not.toBe(head);
      expect(await stages(report)).toEqual(["inspect", "describe", "integrate", "push", "approve"]);
    }, 180_000);

    it("not approved by the maintainer: pushes the merge and approves no CI", async () => {
      const { report, remote, head } = await branchRun("prc-cl-unapproved", ...entries, { ...trusted, maintain: { update: { scope: "all" } } });
      expect(report.outcome?.label).toBe("pushed");
      expect(report.blocker).toContain("CI not approved: no maintainer approval");
      expect(remote("rev-parse", "fix")).not.toBe(head);
      expect(await stages(report)).toEqual(["inspect", "describe", "integrate", "push"]);
    }, 180_000);

    it.each(lostCases)("%s, reapproveAfterUpdate %s: the push loses the approval (%s), and the run ends pushed with CI not approved (#578)", async (who, reapproveAfterUpdate, lost) => {
      const { report, github, remote, head } = await branchRun(`prc-lost-push-${lostCases.findIndex((c) => c[0] === who && c[1] === reapproveAfterUpdate && c[2] === lost)}`, ...entries, {
        ...trusted, reviews: lostReviews(who, "d".repeat(40)), maintain: lostProfile(who, reapproveAfterUpdate), approve: true, pull: { author: APPROVERS[who].author },
        setup: (g, { remote }) => {
          const before = remote("rev-parse", "fix");
          // The fake GitHub does not see the git push: once the branch moves, the pull request it serves is at the pushed head.
          g.onRequest = (req) => { if (req.method === "GET" && req.path === "/repos/acme/widget/pulls/7") g.pulls[0]!.headSha = remote("rev-parse", "fix"); };
          losesApproval(g, lost, () => remote("rev-parse", "fix") !== before);
        },
      });
      expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
      expect(report.outcome).toMatchObject({ label: "pushed", nothingToDeliver: true });
      expect(report.blocker).toContain("CI not approved: no maintainer approval (");
      expect(report.blocker).toContain(LOST_TEXT[lost]);
      if (lost === "dismissed") expect(report.blocker).toContain(`${APPROVERS[who].by.user}'s latest decision is dismissed after the branch write`);
      expect(remote("rev-parse", "fix")).not.toBe(head);
      expect(writes(github).filter((r) => r.path.endsWith("/approve") || r.path === REVIEWS_PATH)).toEqual([]);
      expect(await stages(report)).toEqual(["inspect", "describe", "integrate", "push", ...(reapproveAfterUpdate ? ["reapprove"] : []), "approve"]);
    }, 180_000);

    it("a behind pull request GitHub's update reports conflicting only on the 422 goes to the changelog merge in the same run when the conflict is the changelog's", async () => {
      const behind = { mergeable: "MERGEABLE" as const, mergeState: "BEHIND", behindBy: 1, updateBranch: "conflict" as const };
      const { report, github, remote, head } = await branchRun("prc-cl-update-422", ...entries, { ...trusted, reviews: approved, maintain: { update: { scope: "all" } }, pull: behind });
      expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
      expect(report.outcome?.label).toBe("pushed");
      expect(github.requests.filter((r) => r.method === "PUT" && r.path.endsWith("/update-branch"))).toHaveLength(1);
      expect(remote("rev-parse", "fix")).not.toBe(head);
      expect(remote("show", `${remote("rev-parse", "fix")}:CHANGES.md`)).toBe(withEntry("- Bye parts.\n- Greet the widget.").trimEnd());
      expect(await stages(report)).toEqual(["inspect", "describe", "update", "integrate", "push", "approve"]);
    }, 180_000);

    it("a conflicting pull request is never sent to GitHub's branch update", async () => {
      const { report, github } = await branchRun("prc-cl-no-update", ...entries, { ...trusted, maintain: { update: { scope: "all" } } });
      expect(report.outcome?.label).toBe("pushed");
      expect(github.requests.some((r) => r.method === "PUT" && r.path.endsWith("/update-branch"))).toBe(false);
      expect(await stages(report)).not.toContain("update");
    }, 180_000);

    it("a 422 conflict that is not only the changelog holds, writing nothing to the branch", async () => {
      const behind = { mergeable: "MERGEABLE" as const, mergeState: "BEHIND", behindBy: 1, updateBranch: "conflict" as const };
      const { report, github, remote, head } = await branchRun(
        "prc-cl-update-422-code",
        { "widget.go": WIDGET.replace("\"hello\"", "\"hello, fix\""), "CHANGES.md": withEntry("- Greet the widget.") },
        { "widget.go": WIDGET.replace("\"hello\"", "\"hello, main\""), "CHANGES.md": withEntry("- Bye parts.") },
        { ...trusted, reviews: approved, maintain: { update: { scope: "all" } }, pull: behind },
      );
      expect(report.outcome?.label).toBe("held");
      expect(comments(github)[0]!.body).toContain("in widget.go");
      expect(remote("rev-parse", "fix")).toBe(head);
      expect(await stages(report)).toEqual(["inspect", "describe", "update", "integrate", "hold"]);
    }, 180_000);
  });
});

describe("pr-maintain's re-approval of a dismissed approval (docs/design-pr-maintain.md §14.6)", () => {
  const ANCHOR = "d".repeat(40);
  const MARKER = "<!-- graphloom:reapproval of ";
  const reapprove = { reapproveAfterUpdate: true };
  /** The person approved at ANCHOR (review 1); a push dismissed it. */
  const dismissed: FakeReview[] = [{ id: 1, user: "maintainer", body: "LGTM", state: "DISMISSED", commitId: ANCHOR, comments: [] }];
  const pushDismissal = { event: "review_dismissed", created_at: "2026-09-02T00:00:00Z", actor: { login: "github-actions" }, dismissed_review: { review_id: 1, state: "approved", dismissal_commit_id: HEAD } };
  const patch = (line: string): string => `@@ -1,3 +1,4 @@\n ctx\n-old\n+${line}`;
  const entry = { filename: "CHANGES.md", additions: 1, deletions: 0, patch: "@@ -10,3 +10,4 @@\n - x\n+- Greet the widget (#7)\n - y" };
  const compare = (code: string) => (g: FakeGitHub) => {
    g.viewer = "maintainer";
    g.timeline.set(7, [pushDismissal]);
    g.compareFiles.set(ANCHOR, [{ filename: "server/widget.go", additions: 1, deletions: 1, patch: patch("new one") }, entry]);
    g.compareFiles.set(HEAD, [{ filename: "server/widget.go", additions: 1, deletions: 1, patch: patch(code) }, { ...entry, patch: entry.patch.replace("@@ -10,3 +10,4 @@", "@@ -77,3 +77,4 @@") }]);
  };
  const base = { merge: reapprove, reApprovalCheck: true, approveToken: true, reviews: dismissed, setup: compare("new one") };
  const stageIds = async (report: { stateDir: string }) => (await loadRunState(report.stateDir)).receipts.filter((r) => r.valid).map((r) => r.stageId);
  const submitted = (g: FakeGitHub) => g.reviews.get(7)!.filter((r) => r.state === "APPROVED");

  it("a push-dismissed approval whose code and changelog entry are unchanged is approved again on the head, with the marker, on the approve token alone", async () => {
    const { report, github } = await run("prc-reapprove", base);
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(report.outcome).toMatchObject({ label: "reapproved", nothingToDeliver: true });
    expect(report.blocker).toContain(`approval of ${ANCHOR.slice(0, 12)} was dismissed by a push`);
    const [review] = submitted(github);
    expect(review).toMatchObject({ state: "APPROVED", commitId: HEAD });
    expect(review!.body).toContain(`${MARKER}${ANCHOR} -->`);
    expect(review!.body).toContain("patch-id equal");
    // One review written, with the approve token; no other write.
    const posts = writes(github).filter((r) => r.path.endsWith("/pulls/7/reviews"));
    expect(posts).toHaveLength(1);
    expect(posts[0]!.authorization).toBe("Bearer approve-token");
    expect(writes(github).filter((r) => !r.path.endsWith("/pulls/7/reviews") && r.authorization === "Bearer approve-token")).toEqual([]);
    expect(await stageIds(report)).toEqual(["inspect", "describe", "reapprove"]);
  }, 120_000);

  it("code that differs from the approved commit is not re-approved: the reason names it and nothing is written", async () => {
    const { report, github } = await run("prc-reapprove-code", { ...base, setup: compare("a different line") });
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(report.outcome).toMatchObject({ label: "not-reapproved" });
    expect(report.blocker).toContain(`not re-approved: code differs in server/widget.go, from the approved ${ANCHOR.slice(0, 12)}`);
    expect(submitted(github)).toEqual([]);
    expect(writes(github).filter((r) => r.path.endsWith("/reviews"))).toEqual([]);
  }, 120_000);

  it("a manual dismissal is never undone, and a changes-requested review in force stops it too", async () => {
    const manual = await run("prc-reapprove-manual", { ...base, setup: (g) => { compare("new one")(g); g.timeline.set(7, [{ event: "review_dismissed", actor: { login: "maintainer" }, dismissed_review: { review_id: 1, state: "approved", dismissal_message: "not yet" } }]); } });
    expect(manual.report.outcome).toMatchObject({ label: "not-reapproved" });
    expect(manual.report.blocker).toContain("dismissed by hand");
    expect(submitted(manual.github)).toEqual([]);
    const changes = await run("prc-reapprove-changes", { ...base, reviews: [...dismissed, { id: 2, user: "reviewer", body: "no", state: "CHANGES_REQUESTED", commitId: HEAD, comments: [] }] });
    expect(changes.report.outcome).toMatchObject({ label: "not-reapproved" });
    expect(changes.report.blocker).toContain("reviewer has a request for changes");
    expect(submitted(changes.github)).toEqual([]);
  }, 240_000);

  it("an anchored commit GitHub no longer serves is no approval: not re-approved, with why", async () => {
    const { report, github } = await run("prc-reapprove-gone", { ...base, refuse: [["GET", `/repos/acme/widget/compare/main...${ANCHOR}`, 404]] });
    expect(report.outcome).toMatchObject({ label: "not-reapproved" });
    expect(report.blocker).toContain(`approved commit ${ANCHOR.slice(0, 12)} cannot be read`);
    expect(submitted(github)).toEqual([]);
  }, 120_000);

  it("a second update compares against the person's approval, not the automatic one", async () => {
    const automatic: FakeReview = { id: 2, user: "maintainer", body: `Automatic re-approval.\n\n${MARKER}${ANCHOR} -->`, state: "DISMISSED", commitId: "e".repeat(40), comments: [] };
    const { report, github } = await run("prc-reapprove-chain", { ...base, reviews: [...dismissed, automatic], setup: (g) => { compare("new one")(g); g.timeline.set(7, [pushDismissal, { ...pushDismissal, dismissed_review: { ...pushDismissal.dismissed_review, review_id: 2 } }]); } });
    expect(report.outcome).toMatchObject({ label: "reapproved" });
    expect(submitted(github).at(-1)).toMatchObject({ commitId: HEAD });
    expect(submitted(github).at(-1)!.body).toContain(`${MARKER}${ANCHOR} -->`);
    // The comparison read the person's commit, never the automatic approval's.
    expect(github.requests.some((r) => r.path.includes(`compare/main...${"e".repeat(40)}`))).toBe(false);
  }, 120_000);

  it("the setting off is unchanged behaviour: the run is an ordinary one and nothing is approved", async () => {
    const { report, github } = await run("prc-reapprove-off", { ...base, merge: { enabled: true } });
    expect(report.outcome).toMatchObject({ label: "nothing-to-approve" });
    expect(submitted(github)).toEqual([]);
    expect(github.requests.some((r) => r.path.includes("/compare/"))).toBe(false);
    expect(await stageIds(report)).toEqual(["inspect", "describe", "approve"]);
  }, 120_000);

  it("without the approve grant a re-approval that is due stops for the operator's authority, naming github.approveTokenEnv", async () => {
    const { report, github } = await run("prc-reapprove-nogrant", { ...base, approveToken: false });
    expect(report.status).toBe("stopped");
    expect(report.stopReason).toBe("re-approval not enabled");
    expect(report.blocker).toContain("github.approveTokenEnv");
    expect(submitted(github)).toEqual([]);
  }, 120_000);

  it("GitHub's refusal (a protection rule that bars the pusher's own approval) stops with needs: authority, naming the rule; nothing is approved", async () => {
    const { report, github } = await run("prc-reapprove-refused", { ...base, refuse: [["POST", "/repos/acme/widget/pulls/7/reviews", 422]] });
    expect(report.status).toBe("stopped");
    expect(report.stopReason).toBe("re-approval refused");
    expect(report.blocker).toContain("most recent reviewable push");
    expect(submitted(github)).toEqual([]);
  }, 120_000);

  it("a 5xx on the approval is read back and tried once more, never approving twice; a second one stops the run for the operator", async () => {
    const once = await run("prc-reapprove-5xx", { ...base, refuse: [["POST", "/repos/acme/widget/pulls/7/reviews", 502]] });
    expect(once.report.outcome).toMatchObject({ label: "reapproved" });
    expect(submitted(once.github)).toHaveLength(1);
    const twice = await run("prc-reapprove-5xx-twice", { ...base, refuse: [["POST", "/repos/acme/widget/pulls/7/reviews", 502], ["POST", "/repos/acme/widget/pulls/7/reviews", 502]] });
    expect(twice.report.status).toBe("stopped");
    expect(twice.report.stopReason).toMatch(/^job failed: approval outcome unknown/);
    expect(submitted(twice.github)).toEqual([]);
  }, 240_000);

  describe("right after the changelog merge's push", () => {
    const entries = [{ "greet.go": "package widget\n", "CHANGES.md": withEntry("- Greet the widget.") }, { "CHANGES.md": withEntry("- Bye parts.") }] as const;
    const after = (g: FakeGitHub, { remote }: { remote: (...args: string[]) => string }) => {
      // The fake GitHub does not see the git push: once the branch moves, the pull request it serves is at the pushed head.
      g.onRequest = (req) => { if (req.method === "GET" && req.path === "/repos/acme/widget/pulls/7") g.pulls[0]!.headSha = remote("rev-parse", "fix"); };
      g.viewer = "maintainer";
      g.timeline.set(7, [pushDismissal]);
      const same = [{ filename: "greet.go", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+package widget" }, { filename: "CHANGES.md", additions: 1, deletions: 0, patch: "@@ -8,3 +8,4 @@\n - Existing fix.\n+- Greet the widget.\n" }];
      g.compareFiles.set(ANCHOR, same);
      g.compareFiles.set("*", same);
    };
    const options = { reviews: dismissed, maintain: { merge: reapprove }, setup: after, approve: true };

    it("reads the reviews again and approves the pushed head before CI is approved, in the same run", async () => {
      const { report, github, remote, head } = await branchRun("prc-cl-reapprove", ...entries, options);
      expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
      expect(report.outcome?.label).toBe("pushed");
      const pushed = remote("rev-parse", "fix");
      expect(pushed).not.toBe(head);
      const [review] = submitted(github);
      expect(review).toMatchObject({ state: "APPROVED", commitId: pushed });
      expect(review!.body).toContain(`${MARKER}${ANCHOR} -->`);
      expect(report.blocker).toContain("re-approved pull request #7");
      const state = await loadRunState(report.stateDir);
      expect(state.receipts.filter((r) => r.valid).map((r) => r.stageId)).toEqual(["inspect", "describe", "integrate", "push", "reapprove", "approve"]);
    }, 180_000);

    it("code that changed in the push is not re-approved, and the run ends pushed as before", async () => {
      const { report, github } = await branchRun("prc-cl-reapprove-code", ...entries, { ...options, setup: (g, h) => { after(g, h); g.compareFiles.set("*", [{ filename: "greet.go", additions: 2, deletions: 0, patch: "@@ -0,0 +1,2 @@\n+package widget\n+// changed" }]); } });
      expect(report.outcome?.label).toBe("pushed");
      expect(report.blocker).toContain("not re-approved: code differs");
      expect(submitted(github)).toEqual([]);
    }, 180_000);
  });
});
