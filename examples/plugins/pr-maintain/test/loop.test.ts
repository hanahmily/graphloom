// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { validateLoopReply, type LoopCandidatesInput } from "@graphloom/sdk";
import { describe, expect, it } from "vitest";
import { loopCandidates } from "../src/index.js";
import { profileSet } from "./fixture.js";

const NOW = "2026-12-06T10:00:00.000Z";
const sha = (c: string): string => c.repeat(40);

function pull(number: number, fields: Record<string, unknown> = {}): Record<string, unknown> {
  return { number, title: `PR ${number}`, author: "dev", draft: false, createdAt: "2026-12-01T00:00:00Z", updatedAt: null, labels: [], headRef: `fix/${number}`, headSha: sha(String(number % 10)), headRepository: "acme/widget", crossRepository: false, baseRef: "main", mergeable: "mergeable", mergeState: "clean", maintainerCanModify: true, ...fields };
}

function round1(profile: unknown, items: unknown[], complete = true): LoopCandidatesInput {
  return { protocol: 1, profile, now: NOW, round: 1, results: [{ id: "pulls", ok: true, output: { github: { items, page: { complete } } } }] };
}

describe("the loop's selection", () => {
  const profile = profileSet({ loop: { author: "dev", base: "main", labels: { none: ["hold"] }, headPrefix: "fix/" } });

  it("reads the open pull requests of the issue-fix profile's project with their merge state, in one read", () => {
    expect(loopCandidates({ protocol: 1, profile, now: NOW, round: 0, results: [] })).toEqual({
      reads: [{ id: "pulls", executor: "graphloom.github/list-pull-states", input: { owner: "acme", repo: "widget", perPage: 100, maxPages: 3, base: "main" } }],
    });
  });

  it("starts the author's behind, blocked and conflicting pull requests, one subject per head; skips the rest with a reason", () => {
    const reply = loopCandidates(round1(profile, [
      pull(1, { mergeState: "behind" }),
      pull(2, { mergeable: "conflicting", mergeState: "dirty" }),
      pull(3, { mergeState: "blocked", baseSha: sha("b") }),
      pull(4, { mergeState: "clean" }),
      pull(5, { mergeable: "unknown", mergeState: "unknown" }),
      pull(6, { crossRepository: true, headRepository: "fork/widget", mergeState: "behind" }),
      pull(7, { draft: true, mergeState: "behind" }),
      pull(8, { author: "someone-else", mergeState: "behind" }),
      pull(9, { labels: ["hold"], mergeState: "behind" }),
      pull(10, { headRef: "feature/10", mergeState: "behind" }),
    ]));
    expect(validateLoopReply(reply, { maxReadsPerRound: 8, maxCandidates: 500 })).toBeTruthy();
    expect(reply).toEqual({
      candidates: [
        { key: `github:acme/widget#1@${sha("1").slice(0, 12)}`, taskArgs: [`acme/widget#1 at ${sha("1")}`] },
        { key: `github:acme/widget#2@${sha("2").slice(0, 12)}`, taskArgs: [`acme/widget#2 at ${sha("2")}`] },
        { key: `github:acme/widget#3@${sha("3").slice(0, 12)}-${sha("b").slice(0, 12)}`, taskArgs: [`acme/widget#3 at ${sha("3")}`] },
      ],
      skipped: [
        { key: `github:acme/widget#4@${sha("4").slice(0, 12)}`, reason: "up to date (GitHub: clean)" },
        { key: `github:acme/widget#5@${sha("5").slice(0, 12)}`, reason: "GitHub is still computing whether it merges: read again next tick" },
        { key: `github:acme/widget#6@${sha("6").slice(0, 12)}`, reason: "its head is in fork/widget, which the loop does not fetch: write the task with graphloom task new pr-maintain acme/widget#6" },
        { key: `github:acme/widget#7@${sha("7").slice(0, 12)}`, reason: "draft: the loop keeps drafts only with graphs[\"pr-maintain\"].loop.drafts" },
      ],
    });
  });

  it("with when: conflicting (a merge queue), starts only the conflicting ones", () => {
    const queue = profileSet({ when: "conflicting", loop: { author: "dev" } });
    const reply = loopCandidates(round1(queue, [pull(1, { mergeState: "behind" }), pull(2, { mergeable: "conflicting", mergeState: "dirty" })]));
    expect(reply).toMatchObject({ candidates: [{ key: `github:acme/widget#2@${sha("2").slice(0, 12)}` }], skipped: [{ reason: expect.stringContaining("when: conflicting") }] });
  });

  it("refuses a profile with no loop section and a listing it could not read whole; a failed read blocks the tick", () => {
    expect(loopCandidates({ protocol: 1, profile: profileSet(), now: NOW, round: 0, results: [] })).toMatchObject({ refused: expect.stringContaining("no graphs[\"pr-maintain\"].loop") });
    expect(loopCandidates(round1(profile, [], false))).toMatchObject({ refused: expect.stringContaining("more than 300 open pull requests") });
    expect(() => loopCandidates({ protocol: 1, profile, now: NOW, round: 1, results: [{ id: "pulls", ok: false, error: "boom" }] })).toThrow(/listing pull requests failed: boom/);
  });
});

describe("the contributor loop's selection (holds: label)", () => {
  const profile = profileSet({ holds: "label", loop: { author: "maintainer" }, routing: { feature: ["enhancement"], fix: ["bug", "documentation"] }, documents: ["docs/design/**"] });
  const ok = { labels: ["bug"], milestone: { number: 1, title: "0.9.0" }, author: "contributor", baseSha: sha("b") };
  const key = (n: number, base?: string): string => `github:acme/widget#${n}@${sha(String(n % 10)).slice(0, 12)}${base !== undefined ? `-${sha(base).slice(0, 12)}` : ""}`;

  it("lists other authors' pull requests, forks included, that conflict, are behind and about to merge, await approval or lack a kind label or milestone; branch work is keyed by head and base", () => {
    const reply = loopCandidates(round1(profile, [
      pull(1, { ...ok, mergeable: "conflicting", mergeState: "dirty", crossRepository: true, headRepository: "fork/widget" }),
      pull(2, { ...ok, mergeState: "behind", labels: ["bug", "gl:review-passed"] }),
      pull(3, { ...ok, mergeState: "behind" }),
      pull(4, { ...ok, checkSuites: [{ status: "completed", conclusion: "action_required" }] }),
      pull(5, { ...ok, labels: [] }),
      pull(6, { ...ok, milestone: null }),
      pull(7, { ...ok, author: "maintainer", mergeable: "conflicting", mergeState: "dirty" }),
      pull(8, { ...ok, draft: true, labels: [] }),
      pull(9, { ...ok, labels: ["gl:needs-maintainer"], mergeable: "conflicting", mergeState: "dirty" }),
      pull(10, { ...ok, labels: [], mergeable: "conflicting", mergeState: "dirty", files: ["docs/design/x.md"], fileTotal: 1, fileRenames: 0 }),
      // A rename into the documents: its old path is unknown here, so it is not documents-only and its conflict is branch work.
      pull(12, { ...ok, mergeable: "conflicting", mergeState: "dirty", files: ["docs/design/y.md"], fileTotal: 1, fileRenames: 1 }),
      pull(11, { ...ok, mergeState: "behind", labels: ["gl:review-passed", "enhancement"] }),
    ]));
    expect(validateLoopReply(reply, { maxReadsPerRound: 8, maxCandidates: 500 })).toBeTruthy();
    expect(reply).toEqual({
      candidates: [
        { key: key(1, "b"), taskArgs: [`acme/widget#1 at ${sha("1")}`] },
        { key: key(2, "b"), taskArgs: [`acme/widget#2 at ${sha("2")}`] },
        { key: key(4), taskArgs: [`acme/widget#4 at ${sha("4")}`] },
        { key: key(5), taskArgs: [`acme/widget#5 at ${sha("5")}`] },
        { key: key(6), taskArgs: [`acme/widget#6 at ${sha("6")}`] },
        { key: key(9, "b"), taskArgs: [`acme/widget#9 at ${sha("9")}`] },
        // Documents-only: listed for Describe (no kind label), never for branch work.
        { key: key(10), taskArgs: [`acme/widget#10 at ${sha("0")}`] },
        { key: key(12, "b"), taskArgs: [`acme/widget#12 at ${sha("2")}`] },
        { key: key(11, "b"), taskArgs: [`acme/widget#11 at ${sha("1")}`] },
      ],
      skipped: [
        { key: key(3), reason: "nothing to prepare: labelled, with a milestone, no branch work due and no run awaiting approval" },
      ],
    });
  });

  it("a behind pull request is due once the maintainer's approval is on its head; a stale one, someone else's, or a request for changes is not", () => {
    const behind = { ...ok, mergeState: "behind", labels: ["bug"] };
    const review = (user: string, state: string, commit: string) => ({ reviews: [{ user, state, commit }] });
    const reply = loopCandidates(round1(profile, [
      pull(1, { ...behind, ...review("maintainer", "approved", sha("1")) }),
      pull(2, { ...behind, ...review("maintainer", "approved", sha("9")) }),
      pull(3, { ...behind, ...review("someone", "approved", sha("3")) }),
      pull(4, { ...behind, ...review("maintainer", "changes_requested", sha("4")) }),
      pull(5, { ...behind, files: ["docs/design/x.md"], fileTotal: 1, fileRenames: 0, ...review("maintainer", "approved", sha("5")) }),
      pull(6, { ...behind, files: ["docs/design/x.md"], fileTotal: 1, fileRenames: 0 }),
      // Blocked (checks pending or awaiting approval) is not behind: an update would find nothing to do.
      pull(7, { ...behind, mergeState: "blocked", ...review("maintainer", "approved", sha("7")) }),
    ]));
    expect(reply).toMatchObject({ candidates: [{ key: key(1, "b") }, { key: key(5, "b") }] });
    expect((reply as { skipped: { key: string }[] }).skipped.map((s) => s.key)).toEqual([key(2), key(3), key(4), key(6), key(7)]);
  });

  describe("update.scope (docs/design-pr-maintain.md §13.4)", () => {
    const behind = { ...ok, mergeState: "behind", labels: ["bug"] };
    const review = (user: string, state: string, commit: string) => ({ reviews: [{ user, state, commit }] });
    const scoped = (scope?: string) => profileSet({ holds: "label", loop: { author: "maintainer" }, routing: { feature: ["enhancement"], fix: ["bug"] }, ...(scope !== undefined ? { update: { scope } } : {}) });

    it("lists an unapproved behind pull request under \"all\", never under \"approved\" (the default); the key is head and base, so each base move lists it once more", () => {
      const items = [pull(1, behind)];
      for (const profile of [scoped(), scoped("approved")]) expect(loopCandidates(round1(profile, items))).toMatchObject({ candidates: [], skipped: [{ key: key(1) }] });
      expect(loopCandidates(round1(scoped("all"), items))).toMatchObject({ candidates: [{ key: key(1, "b") }] });
      // The base moved: the same head is a new subject.
      expect(loopCandidates(round1(scoped("all"), [pull(1, { ...behind, baseSha: sha("c") })]))).toMatchObject({ candidates: [{ key: key(1, "c") }] });
    });

    it("no longer keeps a pull request out for a gl:needs-maintainer label (a hold applies none now), and still not a clean one, a draft or the maintainer's own", () => {
      const reply = loopCandidates(round1(scoped("all"), [
        pull(1, { ...behind, labels: ["bug", "gl:needs-maintainer"] }),
        pull(2, { ...ok, mergeState: "clean" }),
        pull(3, { ...behind, draft: true }),
        pull(4, { ...behind, author: "maintainer" }),
        pull(5, behind),
      ]));
      expect(reply).toMatchObject({ candidates: [{ key: key(1, "b") }, { key: key(5, "b") }] });
      expect((reply as { skipped: { key: string }[] }).skipped.map((x) => x.key)).toEqual([key(2)]);
    });

    it("lists a conflicting one as before, and says whether CI is approved for a behind one", () => {
      const reply = loopCandidates(round1(scoped("all"), [
        pull(1, { ...behind, ...review("maintainer", "approved", sha("9")) }),
        pull(2, behind),
      ])) as { candidates: unknown[] };
      expect(reply.candidates).toHaveLength(2);
    });

    it("runs awaiting approval list a pull request under \"all\" only where the maintainer's approval is in force", () => {
      const waiting = { ...ok, mergeState: "clean", checkSuites: [{ status: "completed", conclusion: "action_required" }] };
      const sets = [
        pull(1, waiting),
        pull(2, { ...waiting, ...review("maintainer", "approved", sha("9")) }),
        pull(3, { ...waiting, ...review("maintainer", "changes_requested", sha("3")) }),
      ];
      expect(loopCandidates(round1(scoped(), sets))).toMatchObject({ candidates: [{ key: key(1) }, { key: key(2) }, { key: key(3) }] });
      const all = loopCandidates(round1(scoped("all"), sets)) as { candidates: { key: string }[] };
      expect(all.candidates.map((c) => c.key)).toEqual([key(2)]);
    });
  });

  describe("a pending review pauses the branch update only when the profile names the labels (docs/design-pr-maintain.md §13.4.1)", () => {
    const set = (extra: Record<string, unknown> = {}) => profileSet({ holds: "label", loop: { author: "maintainer" }, routing: { feature: ["enhancement"], fix: ["bug"] }, update: { scope: "all", skipWhileLabels: ["gl:intake-review", "gl:code-review"], ...extra } });
    const unlocked = () => profileSet({ holds: "label", loop: { author: "maintainer" }, routing: { feature: ["enhancement"], fix: ["bug"] }, update: { scope: "all" } });
    const behind = { ...ok, mergeState: "behind", labels: ["bug"] };
    const reason = (label: string) => `not updated: a review is pending (${label}); updated after it posts`;

    it.each(["gl:code-review", "gl:intake-review"])("skips a behind pull request carrying %s with the reason; without the label it is listed as before", (label) => {
      const reply = loopCandidates(round1(set(), [pull(1, { ...behind, labels: ["bug", label] }), pull(2, behind)])) as { candidates: { key: string }[]; skipped: { key: string; reason: string }[] };
      expect(reply.candidates.map((c) => c.key)).toEqual([key(2, "b")]);
      expect(reply.skipped).toEqual([{ key: key(1), reason: reason(label) }]);
    });

    it.each(["gl:code-review", "gl:intake-review"])("by default (0.16.0) lists a behind pull request carrying %s: the review pins its commit, and the update does not wait for it", (label) => {
      const reply = loopCandidates(round1(unlocked(), [pull(1, { ...behind, labels: ["bug", label] })])) as { candidates: { key: string }[]; skipped: unknown[] };
      expect(reply.candidates.map((c) => c.key)).toEqual([key(1, "b")]);
      expect(reply.skipped ?? []).toEqual([]);
    });

    it("also holds back an approved one under the default scope, lists a conflicting one still, and honours update.skipWhileLabels", () => {
      const approvedBehind = { ...behind, labels: ["bug", "gl:code-review"], reviews: [{ user: "maintainer", state: "approved", commit: sha("1") }] };
      const approvedOnly = profileSet({ holds: "label", loop: { author: "maintainer" }, routing: { feature: ["enhancement"], fix: ["bug"] }, update: { skipWhileLabels: ["gl:intake-review", "gl:code-review"] } });
      expect(loopCandidates(round1(approvedOnly, [pull(1, approvedBehind)]))).toMatchObject({ candidates: [], skipped: [{ key: key(1), reason: reason("gl:code-review") }] });
      // A conflict is listed: Describe holds it for its author (or pauses a changelog-only one).
      expect(loopCandidates(round1(set(), [pull(1, { ...ok, labels: ["bug", "gl:code-review"], mergeable: "conflicting", mergeState: "dirty" })]))).toMatchObject({ candidates: [{ key: `${key(1, "b")}-review-pending` }] });
      expect(loopCandidates(round1(set({ skipWhileLabels: [] }), [pull(1, { ...behind, labels: ["bug", "gl:code-review"] })]))).toMatchObject({ candidates: [{ key: key(1, "b") }] });
      expect(loopCandidates(round1(set({ skipWhileLabels: ["gl:waiting"] }), [pull(1, { ...behind, labels: ["bug", "gl:waiting"] })]))).toMatchObject({ skipped: [{ reason: reason("gl:waiting") }] });
    });

    it("leaves a merge-ready pull request with the label listed for Merge", () => {
      const merging = profileSet({ holds: "label", loop: { author: "maintainer" }, routing: { feature: ["enhancement"], fix: ["bug"] }, merge: { enabled: true, dryRun: true } });
      const ready = { ...ok, mergeState: "clean", labels: ["bug", "gl:code-review"], reviews: [{ user: "maintainer", state: "approved", commit: sha("1") }], checkSuites: [{ status: "completed", conclusion: "success" }] };
      expect(loopCandidates(round1(merging, [pull(1, ready)]))).toMatchObject({ candidates: [{ key: `${key(1)}-merge` }] });
    });
  });

  it("a clean, approved pull request whose checks passed is merge-ready: its own subject, `-merge` for a dry run and `-merge-live` once merging is real; one with a failing check says why it waits", () => {
    const set = (merge: Record<string, unknown>) => profileSet({ holds: "label", loop: { author: "maintainer", includeAuthor: true }, routing: { feature: ["enhancement"], fix: ["bug"] }, merge });
    const ready = { ...ok, mergeState: "clean", labels: ["bug"], reviews: [{ user: "maintainer", state: "approved", commit: sha("1") }], checkSuites: [{ status: "completed", conclusion: "success" }] };
    const items = [pull(1, { ...ready, author: "maintainer" }), pull(2, { ...ready, author: "maintainer", reviews: [{ user: "maintainer", state: "approved", commit: sha("2") }], checkSuites: [{ status: "completed", conclusion: "failure" }] })];
    const dry = loopCandidates(round1(set({ enabled: true, dryRun: true }), items));
    expect(dry).toMatchObject({ candidates: [{ key: `${key(1)}-merge` }] });
    expect((dry as { skipped: { key: string; reason: string }[] }).skipped).toEqual([{ key: key(2), reason: "approved by maintainer, not merge-ready: GitHub says clean, and a check suite has not passed" }]);
    expect(loopCandidates(round1(set({ enabled: true }), items))).toMatchObject({ candidates: [{ key: `${key(1)}-merge-live` }] });
    expect(loopCandidates(round1(set({ enabled: false }), items))).toMatchObject({ candidates: [{ key: `${key(1)}-merge` }] });
  });

  it("lists every real merge in one exclusivity group, lowest pull request number first, so the loop starts one per tick; other work is in no group", () => {
    const set = profileSet({ holds: "label", loop: { author: "maintainer", includeAuthor: true }, routing: { feature: ["enhancement"], fix: ["bug"] }, merge: { enabled: true } });
    const fields = (n: number) => ({ ...ok, author: "maintainer", mergeState: "clean", labels: ["bug"], reviews: [{ user: "maintainer", state: "approved", commit: sha(String(n)) }], checkSuites: [{ status: "completed", conclusion: "success" }] });
    const ready = (n: number) => pull(n, fields(n));
    const behindApproved = pull(4, { ...ok, author: "maintainer", mergeState: "behind", labels: ["bug"], reviews: [{ user: "maintainer", state: "approved", commit: sha("4") }] });
    const first = loopCandidates(round1(set, [ready(3), ready(2), behindApproved])) as { candidates: { key: string; exclusive?: string }[] };
    expect(first.candidates.filter((c) => c.exclusive !== undefined).map((c) => [c.key, c.exclusive])).toEqual([[`${key(2)}-merge-live`, "merge-live"], [`${key(3)}-merge-live`, "merge-live"]]);
    // The update of #4 is listed and is in no group.
    expect(first.candidates.find((c) => c.key === key(4, "b"))).toEqual({ key: key(4, "b"), taskArgs: expect.any(Array) });
    // A dry run writes nothing and is not grouped.
    const dry = loopCandidates(round1(profileSet({ holds: "label", loop: { author: "maintainer", includeAuthor: true }, routing: { feature: ["enhancement"], fix: ["bug"] }, merge: { enabled: true, dryRun: true } }), [ready(3), ready(2)])) as { candidates: { exclusive?: string }[] };
    expect(dry.candidates.every((c) => c.exclusive === undefined)).toBe(true);
    // Next tick: #2 merged (gone), the base moved, so #3 is behind: an update, judged normally.
    expect(loopCandidates(round1(set, [pull(3, { ...fields(3), mergeState: "behind" })]))).toMatchObject({ candidates: [{ key: key(3, "b") }] });
    // Or the base did not move: #3 is still clean and is the one merge.
    expect(loopCandidates(round1(set, [ready(3)]))).toMatchObject({ candidates: [{ key: `${key(3)}-merge-live`, exclusive: "merge-live" }] });
  });

  it("merge.reapproveAfterUpdate (§14.6): a pull request whose maintainer decision is a dismissal is listed for a re-approval check, once per head; off, or with a decision still in force, it is not", () => {
    const set = (merge: Record<string, unknown>) => profileSet({ holds: "label", loop: { author: "maintainer" }, routing: { feature: ["enhancement"], fix: ["bug"] }, merge });
    const dismissed = (n: number, extra: Record<string, unknown> = {}) => pull(n, { ...ok, mergeState: "clean", reviews: [{ user: "maintainer", state: "dismissed", commit: sha("f"), association: "MEMBER" }], ...extra });
    const on = loopCandidates(round1(set({ enabled: true, reapproveAfterUpdate: true }), [dismissed(1), dismissed(2, { reviews: [{ user: "maintainer", state: "approved", commit: sha("2"), association: "MEMBER" }] }), dismissed(3, { reviews: [{ user: "someone", state: "dismissed", commit: sha("f") }] })])) as { candidates: { key: string; taskArgs: string[] }[] };
    expect(on.candidates).toEqual([{ key: `${key(1)}-reapprove`, taskArgs: [`acme/widget#1 at ${sha("1")} (re-approval check)`], exclusive: `reapprove:acme/widget#1`, group: "pr:acme/widget#1" }]);
    // Off (the default): the dismissal is nobody's work, as before.
    const off = loopCandidates(round1(set({ enabled: true }), [dismissed(1)])) as { candidates: { key: string }[] };
    expect(off.candidates.map((c) => c.key)).not.toContain(`${key(1)}-reapprove`);
    // A conflicting pull request is the changelog merge's (and its push goes on to re-approve in that run).
    const conflicting = loopCandidates(round1(set({ enabled: true, reapproveAfterUpdate: true }), [dismissed(4, { mergeable: "conflicting", mergeState: "dirty" })])) as { candidates: { key: string }[] };
    expect(conflicting.candidates.map((c) => c.key)).toEqual([expect.stringContaining(key(4, "b"))]);
  });

  it("merge.reapproveAfterUpdate (§14.6): the check never shadows the head's other work, which waits only while the check can still start", () => {
    const set = (merge: Record<string, unknown>) => profileSet({ holds: "label", loop: { author: "maintainer" }, routing: { feature: ["enhancement"], fix: ["bug"] }, update: { scope: "all" }, merge });
    const dismissed = (n: number, extra: Record<string, unknown> = {}) => pull(n, { ...ok, mergeState: "clean", reviews: [{ user: "maintainer", state: "dismissed", commit: sha("f"), association: "MEMBER" }], ...extra });
    const profile = set({ enabled: true, reapproveAfterUpdate: true });
    type C = { key: string; exclusive?: string };
    const list = (p: ReturnType<typeof pull>) => (loopCandidates(round1(profile, [p])) as { candidates: C[] }).candidates;
    // A head also due for Describe work (no kind label): the check first, both in one exclusivity group. Once the hub knows the
    // check's key (any outcome) it does not use the slot and the head's own subject starts: the check is never selected again.
    const both = list(dismissed(1, { labels: [] }));
    expect(both.map((c) => c.key)).toEqual([`${key(1)}-reapprove`, key(1)]);
    expect(new Set(both.map((c) => c.exclusive)).size).toBe(1);
    expect(both[0]!.exclusive).toBe("reapprove:acme/widget#1");
    expect(both.map((c) => (c as { group?: string }).group)).toEqual(["pr:acme/widget#1", "pr:acme/widget#1"]);
    expect(list(dismissed(1, { labels: [] })).map((c) => c.key)).toEqual(both.map((c) => c.key));
    // Not reapproved at this head, then the base moves (behind): the update is listed under the base's subject, with no check.
    const behind = list(dismissed(2, { mergeState: "behind", baseSha: sha("b") }));
    expect(behind.map((c) => c.key)).toEqual([expect.stringContaining(key(2, "b"))]);
    expect(behind.map((c) => c.key).join()).not.toContain("-reapprove");
    expect(behind[0]!.exclusive).toBeUndefined();
    // Not reapproved, then the changelog conflict: the changelog merge is listed, with no check.
    const conflict = list(dismissed(3, { mergeable: "conflicting", mergeState: "dirty" }));
    expect(conflict.map((c) => c.key)).toEqual([expect.stringContaining(key(3, "b"))]);
    expect(conflict.map((c) => c.key).join()).not.toContain("-reapprove");
  });

  it("merge.selfApproval: a committer's approval of the maintainer's own pull request makes it merge-ready, and keeps it current when behind", () => {
    const set = (merge: Record<string, unknown>) => profileSet({ holds: "label", loop: { author: "maintainer", includeAuthor: true }, routing: { feature: ["enhancement"], fix: ["bug"] }, merge });
    const byMember = (n: number) => ({ reviews: [{ user: "wankai", state: "approved", commit: sha(String(n)), association: "MEMBER" }] });
    const clean = (n: number) => pull(n, { ...ok, author: "maintainer", mergeState: "clean", labels: ["bug"], ...byMember(n), checkSuites: [{ status: "completed", conclusion: "success" }] });
    const behind = (n: number) => pull(n, { ...ok, author: "maintainer", mergeState: "behind", labels: ["bug"], ...byMember(n), checkSuites: [{ status: "completed", conclusion: "success" }] });
    const items = [clean(1), behind(2)];
    // Off (the default): nobody can approve for the maintainer, so neither is prepared.
    expect(loopCandidates(round1(set({ enabled: true, dryRun: true }), items))).toMatchObject({ candidates: [] });
    const on = loopCandidates(round1(set({ enabled: true, dryRun: true, selfApproval: "committer" }), items)) as { candidates: { key: string }[] };
    expect(on.candidates.map((c) => c.key)).toEqual([`${key(1)}-merge`, expect.stringContaining(key(2))]);
    // A contributor-association approval, or a request for changes by anyone, does not count.
    const weak = pull(3, { ...ok, author: "maintainer", mergeState: "clean", labels: ["bug"], reviews: [{ user: "x", state: "approved", commit: sha("3"), association: "CONTRIBUTOR" }], checkSuites: [{ status: "completed", conclusion: "success" }] });
    expect(loopCandidates(round1(set({ enabled: true, dryRun: true, selfApproval: "committer" }), [weak]))).toMatchObject({ candidates: [] });
  });

  it("a documents-only pull request: routed even when behind; once the maintainer approved its head its CI is approved and it is updated; a leftover gl:needs-maintainer label holds nothing", () => {
    const set = profileSet({ holds: "label", loop: { author: "maintainer" }, routing: { feature: ["enhancement"], fix: ["bug", "documentation"] }, documents: ["docs/design/**"], route: { enabled: true } });
    const docs = { ...ok, labels: ["documentation"], files: ["docs/design/x.md"], fileTotal: 1, fileRenames: 0, mergeState: "behind" };
    const approval = (n: number) => ({ reviews: [{ user: "maintainer", state: "approved", commit: sha(String(n % 10)) }] });
    const reply = loopCandidates(round1(set, [
      pull(1, docs),
      pull(2, { ...docs, mergeState: "blocked", checkSuites: [{ status: "completed", conclusion: "action_required" }], ...approval(2) }),
      pull(3, { ...docs, mergeState: "blocked", checkSuites: [{ status: "completed", conclusion: "action_required" }] }),
      pull(4, { ...docs, labels: ["documentation", "gl:needs-maintainer"], ...approval(4) }),
      pull(5, { ...docs, labels: ["documentation", "gl:needs-maintainer"] }),
    ]));
    const keys = (reply as { candidates: { key: string }[] }).candidates.map((c) => c.key);
    expect(keys.some((k) => k.includes("#1@") && k.includes("-route-docs"))).toBe(true);
    expect(keys.some((k) => k.includes("#2@"))).toBe(true);
    expect(keys.some((k) => k.includes("#3@") && k.includes("-route-docs"))).toBe(true);
    expect(keys.some((k) => k.includes("#4@"))).toBe(true);
    // Already carrying a stage label and unapproved: nothing to prepare (not a hold; the approved #4 above is listed).
    expect(keys.some((k) => k.includes("#5@"))).toBe(false);
  });

  it("a behind documents-only pull request under update.scope \"all\" is listed for its update under the head-and-base key, not routed (found on apache/skywalking-banyandb #1524); one not behind is still routed", () => {
    const set = profileSet({ holds: "label", loop: { author: "maintainer" }, routing: { feature: ["enhancement"], fix: ["bug", "documentation"] }, documents: ["docs/design/**"], route: { enabled: true }, update: { scope: "all" } });
    const docs = { ...ok, labels: ["documentation"], files: ["docs/design/x.md"], fileTotal: 1, fileRenames: 0 };
    const reply = loopCandidates(round1(set, [
      pull(1, { ...docs, mergeState: "behind" }),
      pull(2, { ...docs, mergeState: "blocked" }),
    ])) as { candidates: { key: string }[] };
    expect(reply.candidates.map((c) => c.key)).toEqual([key(1, "b"), `${key(2)}-route-docs-live`]);
    // A moved base lists the behind one again.
    const moved = loopCandidates(round1(set, [pull(1, { ...docs, mergeState: "behind", baseSha: sha("c") })])) as { candidates: { key: string }[] };
    expect(moved.candidates.map((c) => c.key)).toEqual([key(1, "c")]);
  });

  it("route.unknownKind lists an unlabelled pull request for routing under the CI-dependent subject; wait keeps the head's own", () => {
    const set = (route: Record<string, unknown>) => profileSet({ holds: "label", loop: { author: "maintainer" }, routing: { feature: ["enhancement"], fix: ["bug"] }, route });
    const ready = { ...ok, mergeState: "blocked", labels: [] as string[] };
    const keysOf = (route: Record<string, unknown>, ci: string) => (loopCandidates(round1(set(route), [pull(7, { ...ready, ciState: ci })])) as { candidates: { key: string }[] }).candidates.map((c) => c.key);
    expect(keysOf({ enabled: true }, "success")).toEqual([key(7)]);
    expect(keysOf({ enabled: true, unknownKind: "lean" }, "success")).toEqual([`${key(7)}-route-ok-live`]);
    expect(keysOf({ enabled: true, unknownKind: "feature" }, "failure")).toEqual([`${key(7)}-route-red-live`]);
    // CI pending: only Describe's work under the head's own subject; the routing subject appears when CI settles.
    expect(keysOf({ enabled: true, unknownKind: "lean" }, "pending")).toEqual([key(7)]);
  });

  it("lists a prepared pull request for routing once its CI has settled, under a subject that names the CI state and the mode; one with CI pending waits with the reason", () => {
    const set = (route: Record<string, unknown>) => profileSet({ holds: "label", loop: { author: "maintainer" }, routing: { feature: ["enhancement"], fix: ["bug"] }, documents: ["docs/design/**"], route });
    const ready = { ...ok, mergeState: "blocked" };
    const items = [
      pull(1, { ...ready, ciState: "success" }),
      pull(2, { ...ready, ciState: "failure" }),
      pull(3, { ...ready, ciState: "pending" }),
      pull(4, { ...ready, ciState: null }),
      pull(5, { ...ready, ciState: "success", labels: ["bug", "gl:code-review"] }),
      pull(6, { ...ready, ciState: "success", labels: ["bug", "gl:awaiting-author"] }),
      pull(7, { ...ready, ciState: "success", labels: [] }),
      pull(8, { ...ready, ciState: "success", mergeState: "behind" }),
      pull(9, { ...ready, ciState: "success", checkSuites: [{ status: "completed", conclusion: "action_required" }] }),
      pull(0, { ...ready, files: ["docs/design/x.md"], fileTotal: 1, fileRenames: 0, ciState: "pending" }),
      pull(11, { ...ready, ciState: "success", reviews: [{ user: "maintainer", state: "approved", commit: sha("1") }] }),
    ];
    const reply = loopCandidates(round1(set({ enabled: true, dryRun: true }), items)) as { candidates: { key: string }[]; skipped: { key: string; reason: string }[] };
    // #7 lacks a kind label and #9 has runs awaiting approval: Describe's and Approve's work, under the head's own subject, as before.
    expect(reply.candidates.map((c) => c.key)).toEqual([`${key(1)}-route-ok`, `${key(2)}-route-red`, `${key(6)}-route-ok`, key(7), `${key(8)}-route-ok`, key(9), `${key(0)}-route-docs`]);
    expect(reply.skipped.find((s) => s.key === key(3))!.reason).toBe("ready to route, waiting for CI (GitHub's rollup: pending)");
    expect(reply.skipped.find((s) => s.key === key(4))!.reason).toBe("ready to route, waiting for CI (GitHub's rollup: no checks yet)");
    expect(reply.skipped.find((s) => s.key === key(5))!.reason).toMatch(/nothing to prepare/);
    const live = loopCandidates(round1(set({ enabled: true }), [items[0]!, items[1]!])) as { candidates: { key: string }[] };
    expect(live.candidates.map((c) => c.key)).toEqual([`${key(1)}-route-ok-live`, `${key(2)}-route-red-live`]);
    const off = loopCandidates(round1(set({ enabled: false }), [items[0]!])) as { skipped?: { reason: string }[] };
    expect(off.skipped?.[0]?.reason).toMatch(/nothing to prepare/);
  });

  describe("a pull request behind its base (#579)", () => {
    const set = (update: Record<string, unknown> | undefined, route: Record<string, unknown> = {}, more: Record<string, unknown> = {}) =>
      profileSet({ holds: "label", loop: { author: "maintainer" }, routing: { feature: ["enhancement"], fix: ["bug"] }, ...(update !== undefined ? { update } : {}), route: { enabled: true, ...route }, ...more });
    const behind = { ...ok, mergeState: "behind", ciState: "success" };
    const select = (profile: unknown, ...items: unknown[]) => {
      const r = loopCandidates(round1(profile, items)) as { candidates: { key: string }[]; skipped?: { key: string; reason: string }[] };
      return { keys: r.candidates.map((c) => c.key), skipped: r.skipped ?? [] };
    };
    const reviewed = (state: string, commit: string) => ({ reviews: [{ user: "maintainer", state, commit }] });

    it.each([["scope approved", { scope: "approved" }], ["the default scope", undefined]] as const)("%s: a green one with no update due is routed, live or dry; an approval of an older head makes no update due", (_, update) => {
      expect(select(set(update), pull(1, behind)).keys).toEqual([`${key(1)}-route-ok-live`]);
      expect(select(set(update, { dryRun: true }), pull(1, behind)).keys).toEqual([`${key(1)}-route-ok`]);
      expect(select(set(update), pull(1, { ...behind, ...reviewed("approved", sha("9")) })).keys).toEqual([`${key(1)}-route-ok-live`]);
      expect(select(set(update), pull(1, { ...behind, labels: ["bug", "gl:awaiting-author"] })).keys).toEqual([`${key(1)}-route-ok-live`]);
    });

    it("a red one stays unrouted, with why; a pending one waits for CI", () => {
      for (const ciState of ["failure", "error"]) {
        for (const more of [{}, { ci: { triage: { enabled: true } } }]) {
          const { keys, skipped } = select(set({ scope: "approved" }, {}, more), pull(1, { ...behind, ciState }));
          expect(keys).toEqual([]);
          expect(skipped[0]!.reason).toMatch(/CI is red on a head behind its base/);
        }
        // Its other work keeps the head's own subject.
        expect(select(set({ scope: "approved" }), pull(1, { ...behind, ciState, milestone: null })).keys).toEqual([key(1)]);
      }
      expect(select(set({ scope: "approved" }), pull(1, { ...behind, ciState: "pending" })).skipped[0]!.reason).toMatch(/ready to route, waiting for CI/);
    });

    it("an update that is due comes first, under its own subject: gl:review-passed, or approved on its head; one paused by a pending review is not routed either", () => {
      const approvedScope = set({ scope: "approved" });
      expect(select(approvedScope, pull(1, { ...behind, labels: ["bug", "gl:review-passed"] })).keys).toEqual([key(1, "b")]);
      expect(select(approvedScope, pull(1, { ...behind, ...reviewed("approved", sha("1")) })).keys).toEqual([key(1, "b")]);
      const paused = select(set({ scope: "all", skipWhileLabels: ["waiting"] }), pull(1, { ...behind, labels: ["bug", "waiting"] }));
      expect(paused.keys).toEqual([]);
      expect(paused.skipped[0]!.reason).toMatch(/not updated: a review is pending/);
    });

    it("scope all: selection and keys are unchanged, green or red: the update, never the route", () => {
      for (const ciState of ["success", "failure", "pending"]) expect(select(set({ scope: "all" }), pull(1, { ...behind, ciState })).keys).toEqual([key(1, "b")]);
    });

    it("a conflicting one, one with runs awaiting approval, one with another stage label, one without a kind label and a draft are not routed", () => {
      const p = set({ scope: "approved" });
      expect(select(p, pull(1, { ...behind, mergeable: "conflicting" })).keys).toEqual([key(1, "b")]);
      expect(select(p, pull(1, { ...behind, checkSuites: [{ status: "completed", conclusion: "action_required" }] })).keys).toEqual([key(1)]);
      expect(select(p, pull(1, { ...behind, labels: ["bug", "gl:code-review"] })).keys).toEqual([]);
      expect(select(p, pull(1, { ...behind, labels: [] })).keys).toEqual([key(1)]);
      expect(select(p, pull(1, { ...behind, draft: true })).keys).toEqual([]);
    });

    it("route.includeAuthor false keeps the maintainer's own out; without it theirs is routed like any other", () => {
      const loop = { loop: { author: "maintainer", includeAuthor: true } };
      expect(select(set({ scope: "approved" }, { includeAuthor: false }, loop), pull(1, { ...behind, author: "maintainer" })).keys).toEqual([]);
      expect(select(set({ scope: "approved" }, {}, loop), pull(1, { ...behind, author: "maintainer" })).keys).toEqual([`${key(1)}-route-ok-live`]);
    });
  });

  it('ci.triage.scope "approved" (§18.7): an approved red head is listed for triage alone, with and without gl:review-passed; Merge takes it once green', () => {
    const set = (triage: Record<string, unknown>, more: Record<string, unknown> = {}) =>
      profileSet({ holds: "label", loop: { author: "maintainer", includeAuthor: true }, routing: { feature: ["enhancement"], fix: ["bug"] }, update: { scope: "all" }, documents: ["docs/**"], merge: { enabled: true, selfApproval: "committer" }, route: { enabled: true, includeAuthor: false }, ci: { triage: { enabled: true, ...triage } }, ...more });
    const select = (profile: unknown, ...pulls: unknown[]) => { const r = loopCandidates(round1(profile, pulls)) as { candidates?: { key: string }[]; skipped?: { reason: string }[] }; return { keys: (r.candidates ?? []).map((c) => c.key), skipped: (r.skipped ?? []).map((s) => s.reason) }; };
    const AT = "2026-12-29T01:05:00Z";
    const stamp = Math.floor(Date.parse(AT) / 1000).toString(36);
    const by = (user: string) => [{ user, association: "MEMBER", state: "approved", commit: sha("1") }];
    const red = { ...ok, mergeState: "blocked", ciState: "failure", checkSuites: [{ status: "completed", conclusion: "failure", updatedAt: AT }] };
    const approvedRed = { ...red, reviews: by("maintainer") };
    const scoped = set({ scope: "approved" });
    const triageKey = `${key(1)}-triage-approved-${stamp}`;
    for (const labels of [["bug"], ["bug", "gl:review-passed"]]) expect(select(scoped, pull(1, { ...approvedRed, labels })).keys, labels.join()).toEqual([`${triageKey}-live`]);
    expect(select(scoped, pull(1, { ...approvedRed, ciState: "error" })).keys).toEqual([`${triageKey}-live`]);
    expect(select(scoped, pull(1, { ...approvedRed, files: ["docs/x.md"] })).keys).toEqual([`${triageKey}-live`]);
    expect(select(scoped, pull(1, { ...approvedRed, checkSuites: [] })).keys).toEqual([`${key(1)}-triage-approved-live`]);
    // The maintainer's own, approved by another committer, whatever route.includeAuthor says; not approved, nothing to triage for it.
    for (const includeAuthor of [false, true]) expect(select(set({ scope: "approved" }, { route: { enabled: true, includeAuthor } }), pull(1, { ...red, author: "maintainer", reviews: by("carol") })).keys).toEqual([`${triageKey}-live`]);
    expect(select(scoped, pull(1, { ...red, author: "maintainer" }))).toEqual({ keys: [], skipped: [expect.stringContaining("route.includeAuthor is false")] });
    // Liveness is ci.triage.dryRun's alone.
    expect(select(set({ scope: "approved", dryRun: true }), pull(1, approvedRed)).keys).toEqual([`${triageKey}-dry`]);
    expect(select(set({ scope: "approved" }, { route: { enabled: true, dryRun: true } }), pull(1, approvedRed)).keys).toEqual([`${triageKey}-live`]);
    // An update comes first; CI still going and runs awaiting approval are not triage's.
    expect(select(scoped, pull(1, { ...approvedRed, mergeState: "behind" })).keys).toEqual([key(1, "b")]);
    expect(select(scoped, pull(1, { ...approvedRed, ciState: "pending" })).keys).toEqual([]);
    expect(select(scoped, pull(1, { ...approvedRed, checkSuites: [{ status: "completed", conclusion: "action_required" }] })).keys).toEqual([key(1)]);
    // Green after the rerun: Merge's subject.
    expect(select(scoped, pull(1, { ...ok, ciState: "success", checkSuites: [{ status: "completed", conclusion: "success", updatedAt: AT }], reviews: by("maintainer") })).keys).toEqual([`${key(1)}-merge-live`]);
    // One that is not approved keeps its key; unset and "all" are the same, and list no approved one.
    for (const profile of [scoped, set({}), set({ scope: "all" })]) expect(select(profile, pull(1, red)).keys).toEqual([`${key(1)}-route-red-triage-${stamp}-live`]);
    for (const profile of [set({}), set({ scope: "all" }), set({ scope: "approved", enabled: false })]) {
      expect(select(profile, pull(1, approvedRed))).toEqual({ keys: [], skipped: [expect.stringContaining("not merge-ready")] });
    }
  });

  it("ci.triage (§18): a red CI's subject names when the head's check suites last changed, so a rerun that fails again lists the head once more; off, the subject is unchanged", () => {
    const set = (route: Record<string, unknown>, triage?: Record<string, unknown>) => profileSet({ holds: "label", loop: { author: "maintainer" }, routing: { feature: ["enhancement"], fix: ["bug"] }, route, ...(triage !== undefined ? { ci: { triage } } : {}) });
    const red = (updatedAt: string | null) => pull(2, { ...ok, mergeState: "blocked", ciState: "failure", checkSuites: [{ status: "completed", conclusion: "success", updatedAt: "2026-12-29T01:00:00Z" }, { status: "completed", conclusion: "failure", updatedAt }] });
    const stamp = (iso: string): string => Math.floor(Date.parse(iso) / 1000).toString(36);
    const first = loopCandidates(round1(set({ enabled: true }, { enabled: true }), [red("2026-12-29T01:05:00Z")])) as { candidates: { key: string }[] };
    expect(first.candidates.map((c) => c.key)).toEqual([`${key(2)}-route-red-triage-${stamp("2026-12-29T01:05:00Z")}-live`]);
    // The rerun settles red again: the suite changed, so the head is a new subject; the same state is the same subject.
    const again = loopCandidates(round1(set({ enabled: true }, { enabled: true }), [red("2026-12-29T01:20:00Z")])) as { candidates: { key: string }[] };
    expect(again.candidates[0]!.key).not.toBe(first.candidates[0]!.key);
    expect((loopCandidates(round1(set({ enabled: true }, { enabled: true }), [red("2026-12-29T01:05:00Z")])) as { candidates: { key: string }[] }).candidates[0]!.key).toBe(first.candidates[0]!.key);
    // A workflow that was still going and finishes green also changes a suite: the head is listed again, so a run that waited is not stuck.
    const finished = pull(2, { ...ok, mergeState: "blocked", ciState: "failure", checkSuites: [{ status: "completed", conclusion: "success", updatedAt: "2026-12-29T01:30:00Z" }, { status: "completed", conclusion: "failure", updatedAt: "2026-12-29T01:05:00Z" }] });
    expect((loopCandidates(round1(set({ enabled: true }, { enabled: true }), [finished])) as { candidates: { key: string }[] }).candidates[0]!.key).toBe(`${key(2)}-route-red-triage-${stamp("2026-12-29T01:30:00Z")}-live`);
    // A dry run is its own subject, as route.dryRun is.
    expect((loopCandidates(round1(set({ enabled: true }, { enabled: true, dryRun: true }), [red("2026-12-29T01:05:00Z")])) as { candidates: { key: string }[] }).candidates[0]!.key).toBe(`${key(2)}-route-red-triage-${stamp("2026-12-29T01:05:00Z")}-dry-live`);
    // Off (or enabled false), or a listing that gave no time: the subject is the one it always was.
    expect((loopCandidates(round1(set({ enabled: true }), [red("2026-12-29T01:05:00Z")])) as { candidates: { key: string }[] }).candidates[0]!.key).toBe(`${key(2)}-route-red-live`);
    expect((loopCandidates(round1(set({ enabled: true }, { enabled: false }), [red("2026-12-29T01:05:00Z")])) as { candidates: { key: string }[] }).candidates[0]!.key).toBe(`${key(2)}-route-red-live`);
    const untimed = pull(2, { ...ok, mergeState: "blocked", ciState: "failure", checkSuites: [{ status: "completed", conclusion: "failure" }] });
    expect((loopCandidates(round1(set({ enabled: true }, { enabled: true }), [untimed])) as { candidates: { key: string }[] }).candidates[0]!.key).toBe(`${key(2)}-route-red-live`);
    // Green CI is never a triage subject.
    const green = loopCandidates(round1(set({ enabled: true }, { enabled: true }), [pull(1, { ...ok, mergeState: "blocked", ciState: "success", checkSuites: [{ status: "completed", conclusion: "success", updatedAt: "2026-12-29T01:00:00Z" }] })])) as { candidates: { key: string }[] };
    expect(green.candidates.map((c) => c.key)).toEqual([`${key(1)}-route-ok-live`]);
  });

  it("lists the maintainer's pull requests like everybody else's with loop.includeAuthor", () => {
    const all = profileSet({ holds: "label", loop: { author: "maintainer", includeAuthor: true }, routing: { feature: ["enhancement"], fix: ["bug"] } });
    const reply = loopCandidates(round1(all, [
      pull(7, { ...ok, author: "maintainer", mergeable: "conflicting", mergeState: "dirty" }),
      pull(8, { ...ok, author: "maintainer", draft: true, milestone: null }),
    ]));
    expect(reply).toEqual({ candidates: [{ key: key(7, "b"), taskArgs: [`acme/widget#7 at ${sha("7")}`] }] });
  });

  describe("route.reReview (docs/design-pr-maintain.md §16)", () => {
    const set = (reReview: Record<string, unknown> = {}, route: Record<string, unknown> = {}) =>
      profileSet({ holds: "label", loop: { author: "maintainer" }, routing: { feature: ["enhancement"], fix: ["bug"] }, route: { ...route, reReview: { enabled: true, ...reReview } } });
    const REVIEWED = sha("e");
    const AT = "2026-12-05T08:00:00Z";
    // GraphLoom commented at an older head; CI is green on the new one.
    const commented = { ...ok, mergeState: "blocked", ciState: "success", reviews: [{ user: "maintainer", state: "commented", commit: REVIEWED }] };
    const body = (first: string, rest = "") => `${first}\n<!-- graphloom-review: ${REVIEWED} 1 -->\n\nRound 2.${rest}\n\n<!-- graphloom-finding: F1 -->`;
    const review = (first = "Changes requested: 1 open", rest = "", id = 1, head = REVIEWED) => ({ id, user: "maintainer", state: "COMMENTED", body: body(first, rest).replace(REVIEWED, head), commitId: head, submittedAt: AT });
    const commit = (s: string, fields: Record<string, unknown> = {}) => ({ sha: s, parents: [sha("0")], message: "m", author: "contributor", authoredDate: "2026-12-06T08:00:00Z", committedDate: "2026-12-06T08:00:00Z", ...fields });
    const ok2 = (items: unknown[]) => ({ ok: true, output: { github: { items, page: { complete: true } } } });
    const round2 = (profile: unknown, items: unknown[], reads: Record<number, { reviews?: unknown[]; commits?: unknown[] }>, now = NOW): LoopCandidatesInput => ({
      protocol: 1, profile, now, round: 2,
      results: [
        { id: "pulls-again", ok: true, output: { github: { items, page: { complete: true } } } },
        ...Object.entries(reads).flatMap(([n, r]) => [
          ...(r.reviews !== undefined ? [{ id: `rr-reviews-${n}`, ...ok2(r.reviews) }] : []),
          ...(r.commits !== undefined ? [{ id: `rr-commits-${n}`, ...ok2(r.commits) }] : []),
        ]),
      ],
    } as LoopCandidatesInput);
    const head = (n: number) => sha(String(n % 10));
    const REVIEWED_ADV = sha("d");
    const responded = (n: number) => [commit(REVIEWED, { authoredDate: "2026-12-04T00:00:00Z" }), commit(head(n))];
    const rrKey = (n: number, live: boolean) => `${key(n)}-rereview-${REVIEWED.slice(0, 12)}${live ? "-live" : ""}`;

    it("round 1 reads the listing again beside the plausible pull requests' reviews and commits, at most three; the rest are deferred", () => {
      const reply = loopCandidates(round1(set(), [
        pull(1, commented),
        pull(2, { ...commented, reviews: [{ user: "maintainer", state: "commented", commit: head(2) }] }), // reviewed at its head: nothing new
        pull(3, { ...commented, reviews: [{ user: "someone", state: "commented", commit: REVIEWED }] }),
        pull(4, { ...commented, labels: ["bug", "gl:code-review"] }), // a review is pending
        pull(5, { ...commented, labels: ["bug", "gl:awaiting-author"] }),
      ]));
      expect(validateLoopReply(reply, { maxReadsPerRound: 8, maxCandidates: 500 })).toBeTruthy();
      expect(reply).toEqual({
        reads: [
          { id: "pulls-again", executor: "graphloom.github/list-pull-states", input: { owner: "acme", repo: "widget", perPage: 100, maxPages: 3, waitingWorkflows: true } },
          { id: "rr-reviews-1", executor: "graphloom.github/list-pull-reviews", input: { owner: "acme", repo: "widget", number: 1, perPage: 100, maxPages: 3 } },
          { id: "rr-commits-1", executor: "graphloom.github/list-pull-commits", input: { owner: "acme", repo: "widget", number: 1, perPage: 100, maxPages: 3 } },
          { id: "rr-reviews-5", executor: "graphloom.github/list-pull-reviews", input: { owner: "acme", repo: "widget", number: 5, perPage: 100, maxPages: 3 } },
          { id: "rr-commits-5", executor: "graphloom.github/list-pull-commits", input: { owner: "acme", repo: "widget", number: 5, perPage: 100, maxPages: 3 } },
        ],
      });
      const many = loopCandidates(round1(set(), [1, 2, 3, 4, 5].map((n) => pull(n, commented)))) as { reads: { id: string }[] };
      expect(validateLoopReply(many, { maxReadsPerRound: 8, maxCandidates: 500 })).toBeTruthy();
      expect(many.reads).toHaveLength(7);
      const deferred = loopCandidates(round2(set(), [1, 2, 3, 4, 5].map((n) => pull(n, commented)), { 1: { reviews: [review()], commits: responded(1) } }, "2026-12-06T12:00:00Z")) as { skipped: { key: string; reason: string }[] };
      expect(deferred.skipped.find((s) => s.key === key(2))!.reason).toMatch(/re-review check deferred/);
    });

    it("round 2 lists the re-review check under a key naming the head, the reviewed head and live or dry run, once the quiet period passed", () => {
      const at = (now: string, profile = set()) => loopCandidates(round2(profile, [pull(1, commented)], { 1: { reviews: [review()], commits: responded(1) } }, now));
      expect(at("2026-12-06T09:00:00Z")).toEqual({ candidates: [{ key: rrKey(1, true), taskArgs: [`acme/widget#1 at ${head(1)} (re-review check)`] }] });
      expect(at("2026-12-06T09:00:00Z", set({ dryRun: true }))).toMatchObject({ candidates: [{ key: rrKey(1, false) }] });
      // Within the hour after the author's last commit: waits.
      expect(at("2026-12-06T08:30:00Z")).toEqual({ candidates: [], skipped: [{ key: key(1), reason: "re-review waits for the author's pushes to settle: last commit at 2026-12-06T08:00:00Z, listed from 2026-12-06T09:00:00.000Z (route.reReview.quietMinutes 60)" }] });
      expect(at("2026-12-06T08:30:00Z", set({ quietMinutes: 15 }))).toMatchObject({ candidates: [{ key: rrKey(1, true) }] });
    });

    it("a behind head is re-reviewed the same way under update.scope approved, and not routed meanwhile (#579)", () => {
      const scoped = profileSet({ holds: "label", loop: { author: "maintainer" }, routing: { feature: ["enhancement"], fix: ["bug"] }, update: { scope: "approved" }, route: { enabled: true, reReview: { enabled: true } } });
      const behind = { ...commented, mergeState: "behind" };
      expect((loopCandidates(round1(scoped, [pull(1, behind)])) as { reads: { id: string }[] }).reads.map((r) => r.id)).toEqual(["pulls-again", "rr-reviews-1", "rr-commits-1"]);
      const keys = (commits: unknown[]) => (loopCandidates(round2(scoped, [pull(1, behind)], { 1: { reviews: [review()], commits } }, "2026-12-07T00:00:00Z")) as { candidates: { key: string }[] }).candidates.map((c) => c.key);
      expect(keys(responded(1))).toEqual([rrKey(1, true)]);
      // No commit by the author since: still reviewed, so Route leaves it alone.
      expect(keys([commit(REVIEWED), commit(head(1), { parents: [REVIEWED, sha("b")] })])).toEqual([]);
    });

    it("a new author commit is a new subject", () => {
      const a = loopCandidates(round2(set(), [pull(1, commented)], { 1: { reviews: [review()], commits: responded(1) } }, "2026-12-07T00:00:00Z")) as { candidates: { key: string }[] };
      const next = sha("7");
      const b = loopCandidates(round2(set(), [pull(1, { ...commented, headSha: next })], { 1: { reviews: [review()], commits: [...responded(1), commit(next)] } }, "2026-12-07T00:00:00Z")) as { candidates: { key: string }[] };
      expect(a.candidates[0]!.key).not.toBe(b.candidates[0]!.key);
      expect(b.candidates[0]!.key).toBe(`github:acme/widget#1@${next.slice(0, 12)}-rereview-${REVIEWED.slice(0, 12)}-live`);
    });

    it("holds: base merges only, a clean review, the cap, N1, a head that moved, no GraphLoom review", () => {
      const later = "2026-12-07T00:00:00Z";
      const reason = (reads: { reviews?: unknown[]; commits?: unknown[] }, profile = set()) =>
        (loopCandidates(round2(profile, [pull(1, commented)], { 1: reads }, later)) as { skipped: { reason: string }[] }).skipped[0]!.reason;
      const merge = commit(head(1), { parents: [REVIEWED, sha("b")], message: "Merge branch 'main'" });
      expect(reason({ reviews: [review()], commits: [commit(REVIEWED), merge] })).toMatch(/no commit by the author since \(merges of the base and rebases do not count\)/);
      expect(reason({ reviews: [review("Review passed")], commits: responded(1) })).toMatch(/left no open item/);
      expect(reason({ reviews: [review(undefined, "\n\n<!-- graphloom-finding: N1 -->")], commits: responded(1) })).toMatch(/necessity question N1 open: held for the maintainer/);
      expect(reason({ reviews: [review()], commits: [commit(REVIEWED), commit(sha("9"))] })).toMatch(/the head moved while it was read/);
      expect(reason({ reviews: [], commits: responded(1) })).toMatch(/no review by GraphLoom \(posted as maintainer\)/);
      // At the cap the pull request is still listed: its run posts the one hold comment (§17.4).
      const capped = loopCandidates(round2(set(), [pull(1, commented)], { 1: { reviews: [review(undefined, "", 1), review(undefined, "", 2), review(undefined, "", 3)], commits: responded(1) } }, later)) as { candidates: { key: string }[] };
      expect(capped.candidates.map((c) => c.key)).toEqual([`${key(1)}-rereview-${REVIEWED.slice(0, 12)}-cap-live`]);
      expect(reason({ commits: responded(1) })).toMatch(/the reviews could not be read whole \(not read\)/);
    });

    it("waits for green CI, and a reviewed pull request is not Route's while its re-review waits", () => {
      const red = loopCandidates(round1(set(), [pull(1, { ...commented, ciState: "pending" })])) as { skipped: { reason: string }[] };
      expect(red.skipped[0]!.reason).toBe("re-review check waits for green CI (GitHub's rollup: pending)");
      // With Route on, a pull request with no stage label and green CI would be routed; one GraphLoom reviewed waits for its author instead.
      const both = set({}, { enabled: true });
      const routed = loopCandidates(round2(both, [pull(1, commented)], { 1: { reviews: [review()], commits: [commit(REVIEWED), commit(head(1), { parents: [REVIEWED, sha("b")] })] } }, "2026-12-07T00:00:00Z")) as { skipped: { reason: string }[] };
      expect(routed).toEqual({ candidates: [], skipped: [{ key: key(1), reason: expect.stringContaining("no commit by the author since") }] });
      // One GraphLoom never reviewed is Route's as before.
      const fresh = loopCandidates(round2(both, [pull(1, commented)], { 1: { reviews: [], commits: responded(1) } }, "2026-12-07T00:00:00Z")) as { candidates: { key: string }[] };
      expect(fresh.candidates.map((c) => c.key)).toEqual([`${key(1)}-route-ok-live`]);
    });

    it("with Route on, a reviewed pull request is never Route's while its re-review is not due: deferred, unread, or with Describe's work left", () => {
      const both = set({}, { enabled: true });
      const later = "2026-12-07T00:00:00Z";
      // Four plausible pull requests, three read: the fourth is deferred, not routed.
      const four = [1, 2, 3, 4].map((n) => pull(n, commented));
      const r = loopCandidates(round2(both, four, Object.fromEntries([1, 2, 3].map((n) => [n, { reviews: [review()], commits: [commit(REVIEWED), commit(head(n), { parents: [REVIEWED, sha("b")] })] }])), later)) as { candidates?: { key: string }[]; skipped: { key: string; reason: string }[] };
      expect(r.candidates ?? []).toEqual([]);
      expect(r.skipped.find((s) => s.key === key(4))!.reason).toMatch(/re-review check deferred/);
      // A failed read of the reviews: not routed either.
      const failed = loopCandidates({ ...round2(both, [pull(1, commented)], {}, later), results: [{ id: "pulls", ok: true, output: { github: { items: [pull(1, commented)], page: { complete: true } } } }, { id: "rr-reviews-1", ok: false, error: "502" }, { id: "rr-commits-1", ok: true, output: { github: { items: responded(1), page: { complete: true } } } }] } as LoopCandidatesInput) as { candidates: unknown[]; skipped: { reason: string }[] };
      expect(failed.candidates).toEqual([]);
      expect(failed.skipped[0]!.reason).toMatch(/the reviews could not be read whole \(502\)/);
      // Describe's work (no milestone) on a reviewed pull request at the cap: no plain run, which would end in Route.
      const capped = { reviews: [review(undefined, "", 1), review(undefined, "", 2), review(undefined, "", 3)], commits: responded(1) };
      const noMilestone = loopCandidates(round2(both, [pull(1, { ...commented, milestone: null })], { 1: capped }, later)) as { candidates: unknown[]; skipped: { reason: string }[] };
      expect(noMilestone.candidates).toMatchObject([{ key: expect.stringContaining("-cap-live") }]);
      // With Route off the cap run does Describe's work too (it is a re-review check run, §16.1).
      const routeOff = loopCandidates(round2(set(), [pull(1, { ...commented, milestone: null })], { 1: capped }, later)) as { candidates: { key: string }[] };
      expect(routeOff.candidates.map((c) => c.key)).toEqual([`${key(1)}-rereview-${REVIEWED.slice(0, 12)}-cap-live`]);
    });

    describe("Advance (§17.2)", () => {
      const adv = (advance: Record<string, unknown> = {}, route: Record<string, unknown> = {}) =>
        profileSet({ holds: "label", loop: { author: "maintainer" }, routing: { feature: ["enhancement"], fix: ["bug"] }, route: { ...route, advance: { enabled: true, ...advance } } });
      const atHead = (n: number, extra: Record<string, unknown> = {}) => pull(n, { ...ok, mergeState: "blocked", ciState: "success", reviews: [{ user: "maintainer", state: "commented", commit: head(n) }], ...extra });
      const clean = (n: number, graph: "intake" | "code" = "intake") => ({ id: 1, user: "maintainer", state: "COMMENTED", body: `${graph === "intake" ? "Intake review: no open items" : "Review passed"}\n<!-- graphloom-${graph === "intake" ? "intake-" : ""}review: ${head(n)} 1 -->\n`, submittedAt: AT });
      const later = "2026-12-07T00:00:00Z";

      it("reads a review of the head with no stage label, and lists a clean one under its own subject", () => {
        const first = loopCandidates(round1(adv(), [atHead(1), atHead(2, { labels: ["bug", "gl:awaiting-author"] }), atHead(3, { labels: ["bug", "gl:code-review"] })]));
        expect((first as { reads: { id: string }[] }).reads.map((r) => r.id)).toEqual(["pulls-again", "rr-reviews-1", "rr-commits-1"]);
        const reply = loopCandidates(round2(adv(), [atHead(1)], { 1: { reviews: [clean(1)], commits: [commit(head(1))] } }, later)) as { candidates: { key: string; taskArgs: string[] }[] };
        expect(reply.candidates).toEqual([{ key: `${key(1)}-advance-intake-${head(1).slice(0, 12)}-live`, taskArgs: [`acme/widget#1 at ${head(1)} (re-review check)`] }]);
        expect((loopCandidates(round2(adv({ dryRun: true }), [atHead(1)], { 1: { reviews: [clean(1, "code")], commits: [commit(head(1))] } }, later)) as { candidates: { key: string }[] }).candidates[0]!.key).toBe(`${key(1)}-advance-code-${head(1).slice(0, 12)}`);
      });

      it("a behind head advances the same way under update.scope approved, and is not routed again (#579)", () => {
        const scoped = profileSet({ holds: "label", loop: { author: "maintainer" }, routing: { feature: ["enhancement"], fix: ["bug"] }, update: { scope: "approved" }, route: { enabled: true, intakeFirst: true, advance: { enabled: true } } });
        for (const graph of ["intake", "code"] as const) {
          const reply = loopCandidates(round2(scoped, [atHead(1, { mergeState: "behind" })], { 1: { reviews: [clean(1, graph)], commits: [commit(head(1))] } }, later)) as { candidates: { key: string }[] };
          expect(reply.candidates.map((c) => c.key)).toEqual([`${key(1)}-advance-${graph}-${head(1).slice(0, 12)}-live`]);
        }
      });

      it("a clean review of an older head advances only when merges of the base moved it; an author commit routes it from the start", () => {
        const older = (n: number) => pull(n, { ...ok, mergeState: "blocked", ciState: "success", reviews: [{ user: "maintainer", state: "commented", commit: REVIEWED_ADV }] });
        const merge = commit(head(1), { parents: [REVIEWED_ADV, sha("b")], message: "Merge branch 'main'" });
        const cl = { ...clean(1), body: `Intake review: no open items\n<!-- graphloom-intake-review: ${REVIEWED_ADV} 1 -->\n` };
        const same = loopCandidates(round2(adv(), [older(1)], { 1: { reviews: [cl], commits: [commit(REVIEWED_ADV, { authoredDate: "2026-12-04T00:00:00Z" }), merge] } }, later)) as { candidates: { key: string }[] };
        expect(same.candidates.map((c) => c.key)).toEqual([`${key(1)}-advance-intake-${REVIEWED_ADV.slice(0, 12)}-live`]);
        const changed = loopCandidates(round2(adv({}, { enabled: true }), [older(1)], { 1: { reviews: [cl], commits: [commit(REVIEWED_ADV, { authoredDate: "2026-12-04T00:00:00Z" }), commit(head(1))] } }, later)) as { candidates: { key: string }[] };
        // Not reviewed any more for Route's purpose: it is routed again as a new subject.
        expect(changed.candidates.map((c) => c.key)).toEqual([`${key(1)}-route-ok-live`]);
      });

      it("is off unless enabled: a clean review of the head is read by nobody", () => {
        expect(loopCandidates(round1(adv({ enabled: false }), [atHead(1)]))).not.toHaveProperty("reads");
      });
    });

    it("off, the listing is read once and nothing changes", () => {
      expect(loopCandidates(round1(set({ enabled: false }), [pull(1, commented)]))).toMatchObject({ skipped: [{ reason: expect.stringMatching(/nothing to prepare/) }] });
    });
  });

  it("the author loop's listing is unchanged by the contributor fields", () => {
    const author = profileSet({ loop: { author: "dev" } });
    const reply = loopCandidates(round1(author, [pull(1, { mergeState: "behind", milestone: null, checkSuites: [{ status: "completed", conclusion: "action_required" }] }), pull(2, { author: "other", mergeable: "conflicting" })]));
    expect(reply).toEqual({ candidates: [{ key: `github:acme/widget#1@${sha("1").slice(0, 12)}`, taskArgs: [`acme/widget#1 at ${sha("1")}`] }] });
  });
});
