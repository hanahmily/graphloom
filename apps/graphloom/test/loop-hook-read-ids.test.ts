// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { evaluate, type EvaluateOutcome, type ReadOutcome } from "@graphloom/loop";
import type { LoopCandidatesInput, LoopCandidatesReply, LoopRead } from "@graphloom/sdk";
import { startFakeGitHub } from "@graphloom/executor-github/testing";
import { describe, expect, it } from "vitest";
import { createLoopReadHost } from "../src/loop-read-host.js";

/**
 * Every shipped loop hook, driven through the real evaluator (the path the hub uses) over several rounds: the evaluator
 * blocks a tick that repeats a read id, which no direct call of the hook shows.
 */
const plugins = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../examples/plugins");
const NOW = "2026-12-06T10:00:00.000Z";
const sha = (c: string): string => c.repeat(40);

type Hook = (input: LoopCandidatesInput) => LoopCandidatesReply;
// A variable specifier: the plugins are outside this workspace's rootDir, and are loaded as the hub loads a bundle, by path.
async function hook(plugin: string): Promise<Hook> {
  const specifier = path.join(plugins, plugin, "src/loop.ts");
  return ((await import(/* @vite-ignore */ specifier)) as { loopCandidates: Hook }).loopCandidates;
}
const allowed = (plugin: string): string[] => (JSON.parse(readFileSync(path.join(plugins, plugin, "graphloom.manifest.json"), "utf8")) as { loop: { reads: string[] } }).loop.reads;

const page = (items: unknown[], complete = true): ReadOutcome => ({ status: "ok", summary: "", evidence: [{ payload: { github: { items, page: { complete, nextCursor: complete ? null : "2" } } } }] });

async function run(plugin: string, profile: unknown, answer: (read: LoopRead) => ReadOutcome): Promise<EvaluateOutcome & { ids: string[] }> {
  const candidates = await hook(plugin);
  const ids: string[] = [];
  const outcome = await evaluate(
    { hook: async (input) => candidates(input), read: async (read) => { ids.push(read.id); return answer(read); } },
    { protocol: 1, profile, now: NOW, allowedReads: allowed(plugin) },
  );
  return { ...outcome, ids };
}

const pull = (n: number): Record<string, unknown> => ({
  number: n, author: "contributor", draft: false, labels: ["bug"], headRef: `fix/${n}`, headSha: sha(String(n)), headRepository: "acme/widget", crossRepository: false, baseRef: "main",
  baseSha: sha("b"), mergeable: "mergeable", mergeState: "blocked", ciState: "success", milestone: { number: 1, title: "0.9.0" },
  reviews: [{ user: "maintainer", state: "commented", commit: sha("e") }],
});
const noRepeats = (ids: string[]): void => expect(new Set(ids).size).toBe(ids.length);

describe("a loop hook's read ids over a tick", () => {
  it("pr-maintain with route.reReview and route.advance, holds: label and a plausible pull request: the second round re-reads the listing under its own id", async () => {
    const { profileSet } = (await import(/* @vite-ignore */ path.join(plugins, "pr-maintain/test/fixture.ts"))) as { profileSet: (maintain: Record<string, unknown>) => unknown };
    for (const route of [{ reReview: { enabled: true } }, { advance: { enabled: true } }, { reReview: { enabled: true }, advance: { enabled: true } }]) {
      const profile = profileSet({ holds: "label", loop: { author: "maintainer" }, routing: { feature: ["enhancement"], fix: ["bug"] }, route });
      const outcome = await run("pr-maintain", profile, (read) => (read.id === "pulls" || read.id.startsWith("pulls-") ? page([pull(1), pull(2)]) : page([])));
      expect(outcome.kind, JSON.stringify(outcome)).not.toBe("blocked");
      expect(outcome.ids).toContain("pulls");
      expect(outcome.ids.some((id) => id.startsWith("rr-reviews-"))).toBe(true);
      noRepeats(outcome.ids);
    }
  });

  it("pr-maintain with route.includeAuthor false: the maintainer's own pull request is neither routed nor read for re-review, a contributor's is", async () => {
    const { profileSet } = (await import(/* @vite-ignore */ path.join(plugins, "pr-maintain/test/fixture.ts"))) as { profileSet: (maintain: Record<string, unknown>) => unknown };
    const profile = profileSet({ holds: "label", loop: { author: "maintainer", includeAuthor: true }, routing: { feature: ["enhancement"], fix: ["bug"] }, route: { enabled: true, includeAuthor: false, reReview: { enabled: true } } });
    const items = [{ ...pull(1), author: "Maintainer" }, pull(2)];
    const outcome = await run("pr-maintain", profile, (read) => (read.id === "pulls" || read.id.startsWith("pulls-") ? page(items) : page([])));
    expect(outcome.kind, JSON.stringify(outcome)).not.toBe("blocked");
    expect(outcome.ids.filter((id) => id.startsWith("rr-reviews-"))).toEqual(["rr-reviews-2"]);
    expect(JSON.stringify(outcome)).toContain("route.includeAuthor is false");
  });

  it("pr-maintain through the real list-pull-states: a comment review after the maintainer's approval does not hide it, a dismissal does", async () => {
    const { profileSet } = (await import(/* @vite-ignore */ path.join(plugins, "pr-maintain/test/fixture.ts"))) as { profileSet: (maintain: Record<string, unknown>) => unknown };
    const profile = profileSet({ holds: "label", loop: { author: "maintainer" }, routing: { feature: ["enhancement"], fix: ["bug"] }, ci: { autoApprove: true, approveWhen: "approved", trustedWorkflows: [".github/workflows/ci.yml"] } });
    const waiting = (n: number) => ({ number: n, title: `PR ${n}`, state: "open" as const, head: `contributor:fix-${n}`, base: "main", body: "", author: "contributor", headSha: sha(String(n)), labels: ["bug"], milestone: 1, checkSuites: [{ status: "completed", conclusion: "action_required" }] });
    const github = await startFakeGitHub({
      milestones: [{ number: 1, title: "0.9.0", state: "open" }],
      pulls: [
        { ...waiting(1), latestReviews: [{ user: "maintainer", state: "commented" }], latestOpinionatedReviews: [{ user: "maintainer", state: "approved" }] },
        { ...waiting(2), latestReviews: [{ user: "maintainer", state: "commented" }], latestOpinionatedReviews: [] },
        { ...waiting(3), latestReviews: [{ user: "maintainer", state: "dismissed" }] },
      ],
    });
    const host = await createLoopReadHost({ config: { github: { tokenEnv: "READ_TOKEN", baseUrl: github.baseUrl } }, env: { READ_TOKEN: "read-token" }, loopName: "maintain", tickId: "t1" });
    try {
      const candidates = await hook("pr-maintain");
      const outcome = await evaluate({ hook: async (input) => candidates(input), read: (read) => host.read(read, new AbortController().signal) }, { protocol: 1, profile, now: NOW, allowedReads: allowed("pr-maintain") });
      expect(outcome).toMatchObject({ candidates: [{ key: `github:acme/widget#1@${sha("1").slice(0, 12)}-ci-approval` }] });
    } finally {
      await host.close();
      await github.close();
    }
  });

  /** One tick of `plugin` through the real evaluator and the real executors, over a fake GitHub. */
  async function live(plugin: string, profile: unknown, state: Parameters<typeof startFakeGitHub>[0], fill: (g: Awaited<ReturnType<typeof startFakeGitHub>>) => void, now: string): Promise<EvaluateOutcome> {
    const github = await startFakeGitHub(state);
    fill(github);
    const host = await createLoopReadHost({ config: { github: { tokenEnv: "READ_TOKEN", baseUrl: github.baseUrl } }, env: { READ_TOKEN: "read-token" }, loopName: "maintain", tickId: "t1" });
    try {
      const candidates = await hook(plugin);
      return await evaluate({ hook: async (input) => candidates(input), read: (read) => host.read(read, new AbortController().signal) }, { protocol: 1, profile, now, allowedReads: allowed(plugin) });
    } finally {
      await host.close();
      await github.close();
    }
  }
  const HEAD = sha("1");
  const review = (graph: string) => ({ id: 900, user: "maintainer", association: "OWNER", state: "COMMENTED" as const, commitId: HEAD, submittedAt: "2026-12-05T00:00:00Z", comments: [], body: `Changes requested: 1 open\n<!-- graphloom-${graph}: ${HEAD} n1 -->\nIs it intended?\n\n<!-- graphloom-finding: B2 -->` });
  const open = { number: 1, title: "PR 1", state: "open" as const, head: "contributor:fix-1", base: "main", body: "", author: "contributor", headSha: HEAD, milestone: 1 };

  it("pr-maintain with route.reReview.onReply, through the real reads: an answer in the conversation, with no commit, is a re-review check named by it", async () => {
    const { profileSet } = (await import(/* @vite-ignore */ path.join(plugins, "pr-maintain/test/fixture.ts"))) as { profileSet: (maintain: Record<string, unknown>) => unknown };
    const profile = (onReply: boolean) => profileSet({ holds: "label", loop: { author: "maintainer" }, routing: { feature: ["enhancement"], fix: ["bug"] }, ci: { autoApprove: true, approveWhen: "approved", trustedWorkflows: [".github/workflows/ci.yml"] }, route: { enabled: true, ci: "ignore", reReview: { enabled: true, onReply } } });
    const state = { milestones: [{ number: 1, title: "0.9.0", state: "open" as const }], pulls: [{ ...open, labels: ["bug"], latestReviews: [{ user: "maintainer", state: "commented", commit: HEAD, association: "OWNER", submittedAt: "2026-12-05T00:00:00Z", body: review("intake-review").body }] }] };
    const fill = (answered: string) => (g: Awaited<ReturnType<typeof startFakeGitHub>>): void => {
      g.reviews.set(1, [review("intake-review")]);
      g.pullCommits.set(1, [{ sha: HEAD, message: "fix", author: "contributor", committedDate: "2026-12-01T00:00:00Z" }]);
      g.comments.set(1, [{ id: 77, author: answered, body: "Yes, it is intended.", createdAt: "2026-12-05T06:00:00Z" }]);
    };
    const keys = async (on: boolean, by: string) => JSON.stringify(await live("pr-maintain", profile(on), state, fill(by), NOW));
    const asked = await keys(true, "contributor");
    expect(asked).toContain(`github:acme/widget#1@${HEAD.slice(0, 12)}-rereview-${HEAD.slice(0, 12)}-reply-c77`);
    expect(asked).not.toContain("blocked");
    expect(await keys(true, "someone")).not.toContain("-rereview-");
    expect(await keys(false, "contributor")).not.toContain("-rereview-");
  });

  it("the review loops, through the real reads: a trigger label set again after the head's review is one more subject, one that stayed is none", async () => {
    for (const [plugin, name, trigger, prefix] of [["pr-intake-review", "intake-review", "gl:intake-review", "design"], ["pr-review", "review", "gl:code-review", "review"]] as const) {
      const { loop: _l, stageLabels: _s, ...shipped } = JSON.parse(readFileSync(path.join(plugins, plugin, "profiles/banyandb.json"), "utf8")) as Record<string, unknown>;
      const profile = { ...shipped, project: "acme/widget", loop: { author: "maintainer" } };
      const state = (at: string) => ({ pulls: [{ ...open, labels: [trigger], labeled: [{ label: trigger, at: "2026-12-04T00:00:00Z" }, { label: trigger, at }] }] });
      const posted = (g: Awaited<ReturnType<typeof startFakeGitHub>>): void => void g.reviews.set(1, [review(name)]);
      const again = await live(plugin, profile, state("2026-12-05T08:00:00Z"), posted, NOW);
      expect(again, JSON.stringify(again)).toMatchObject({ candidates: [{ key: `${prefix}:acme/widget#1@${HEAD}-r900` }] });
      const stayed = await live(plugin, profile, state("2026-12-04T12:00:00Z"), posted, NOW);
      expect(stayed).toMatchObject({ candidates: [] });
      expect(JSON.stringify(stayed)).toContain("already reviewed (review 900)");
      const first = await live(plugin, profile, state("2026-12-05T08:00:00Z"), () => undefined, NOW);
      expect(first).toMatchObject({ candidates: [{ key: `${prefix}:acme/widget#1@${HEAD}` }] });
    }
  });

  it("pr-maintain without the re-review rounds, the intake review loop: one listing read", async () => {
    const { profileSet } = (await import(/* @vite-ignore */ path.join(plugins, "pr-maintain/test/fixture.ts"))) as { profileSet: (maintain: Record<string, unknown>) => unknown };
    const outcome = await run("pr-maintain", profileSet({ loop: { author: "dev" } }), () => page([pull(1)]));
    expect(outcome.kind).not.toBe("blocked");
    noRepeats(outcome.ids);
  });

  it("issue-fix with a review backlog limit and a listing of several pages: the wide round re-reads the backlog under its own id", async () => {
    const { shippedProfile } = (await import(/* @vite-ignore */ path.join(plugins, "issue-fix/src/index.ts"))) as { shippedProfile: (name: string) => Record<string, unknown> };
    const profile = { ...shippedProfile("banyandb"), loop: { assignee: "hanahmily", maxAwaitingReview: 5 } };
    const outcome = await run("issue-fix", profile, (read) => {
      if (read.id === "first") return page([{ number: 1, labels: [], createdAt: "2026-10-01T00:00:00Z" }], false);
      return page([]);
    });
    expect(outcome.ids.filter((id) => id.startsWith("wide")).length).toBeGreaterThan(0);
    noRepeats(outcome.ids);
    expect(outcome.kind, JSON.stringify(outcome)).not.toBe("blocked");
  });
});
