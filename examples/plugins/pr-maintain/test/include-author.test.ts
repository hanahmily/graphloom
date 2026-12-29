// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/** `route.includeAuthor: false` (docs/design-pr-maintain.md §15.8): the maintainer's own pull requests stay out of the review pipeline. */
import type { LoopCandidatesInput, LoopCandidatesReply } from "@graphloom/sdk";
import { describe, expect, it } from "vitest";
import { createGraph, loopCandidates, parseMaintainProfile, routing } from "../src/index.js";
import type { PullSnapshot } from "../src/evidence.js";
import { rereviewing } from "../src/rereview.js";
import { triaging } from "../src/triage.js";
import { profileSet } from "./fixture.js";

const NOW = "2026-12-06T10:00:00.000Z";
const sha = (c: string): string => c.repeat(40);

const set = (route: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
  profileSet({
    holds: "label",
    loop: { author: "maintainer", includeAuthor: true },
    routing: { feature: ["enhancement"], fix: ["bug"] },
    documents: ["docs/**"],
    merge: { enabled: true },
    ci: { triage: { enabled: true } },
    route: { enabled: true, advance: { enabled: true }, reReview: { enabled: true }, ...route },
    ...extra,
  });
const off = set({ includeAuthor: false });

function pull(number: number, fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number, author: "maintainer", draft: false, labels: ["bug"], headRef: `fix/${number}`, headSha: sha(String(number)), headRepository: "acme/widget", crossRepository: false, baseRef: "main", baseSha: sha("b"),
    mergeable: "mergeable", mergeState: "blocked", milestone: { number: 1, title: "0.9.0" }, ciState: "success", files: ["server/a.go"], fileTotal: 1, fileRenames: 0, reviews: [],
    checkSuites: [{ status: "completed", conclusion: "success", updatedAt: "2026-12-06T08:00:00Z" }], ...fields,
  };
}
const green = pull(1);
const red = pull(2, { ciState: "failure" });
const documents = pull(3, { files: ["docs/x.md"] });
const behind = pull(4, { mergeState: "behind", labels: ["bug", "gl:review-passed"] });
const mergeReady = pull(5, { mergeState: "clean", reviews: [{ user: "maintainer", state: "approved", commit: sha("5"), association: "OWNER" }] });
const reviewed = pull(6, { reviews: [{ user: "maintainer", state: "commented", commit: sha("e") }] });

const select = (profile: unknown, items: unknown[]): LoopCandidatesReply & { candidates: { key: string }[]; skipped?: { key: string; reason: string }[] } => {
  const listing = { ok: true, output: { github: { items, page: { complete: true } } } };
  return loopCandidates({ protocol: 1, profile, now: NOW, round: 1, results: [{ id: "pulls", ...listing }] } as LoopCandidatesInput) as never;
};
const key = (n: number): string => `github:acme/widget#${n}@${sha(String(n)).slice(0, 12)}`;

describe("the profile's route.includeAuthor", () => {
  it("is a boolean, and only false is kept", () => {
    expect(() => parseMaintainProfile(set({ includeAuthor: "no" }))).toThrow(/route\.includeAuthor must be true or false/);
    expect(() => createGraph().describe(set({ includeAuthor: 0 }))).toThrow(/route\.includeAuthor/);
    expect(parseMaintainProfile(off).maintain.route?.includeAuthor).toBe(false);
    expect(parseMaintainProfile(set({ includeAuthor: true })).maintain).toEqual(parseMaintainProfile(set()).maintain);
  });
});

describe("the loop's selection with route.includeAuthor false", () => {
  it("lists no routing, red-CI, documents-only or re-review subject for the maintainer's own, and says why", () => {
    for (const p of [green, red, documents, reviewed]) {
      const reply = select(off, [p]);
      expect(reply.candidates ?? [], JSON.stringify(reply)).toEqual([]);
      expect(reply.skipped).toEqual([{ key: key(p.number as number), reason: expect.stringContaining("route.includeAuthor is false") }]);
    }
    // The same pull requests are listed when the setting is unset (the reviewed one asks for its re-review reads).
    expect(select(set(), [green, red, documents]).candidates.map((c) => c.key)).toEqual([`${key(1)}-route-ok-live`, expect.stringContaining(`${key(2)}-route-red-triage-`), `${key(3)}-route-docs-live`]);
    expect((select(set(), [reviewed]) as unknown as { reads: { id: string }[] }).reads.map((r) => r.id)).toContain("rr-reviews-6");
    // A dry run lists none either.
    expect(select(set({ includeAuthor: false, dryRun: true }, { ci: { triage: { enabled: true, dryRun: true } } }), [green, red]).candidates).toEqual([]);
  });

  it("keeps its other work under the keys it has without routing: behind, merge-ready, a missing kind label, runs awaiting approval", () => {
    expect(select(off, [behind]).candidates.map((c) => c.key)).toEqual([`${key(4)}-${sha("b").slice(0, 12)}`]);
    expect(select(off, [mergeReady]).candidates.map((c) => c.key)).toEqual([`${key(5)}-merge-live`]);
    expect(select(off, [pull(1, { labels: [] })]).candidates.map((c) => c.key)).toEqual([key(1)]);
    expect(select(off, [pull(2, { ciState: "failure", milestone: null })]).candidates.map((c) => c.key)).toEqual([key(2)]);
    expect(select(off, [pull(1, { checkSuites: [{ status: "completed", conclusion: "action_required" }] })]).candidates.map((c) => c.key)).toEqual([key(1)]);
  });

  it("compares the login without case; a contributor's and an unknown author's are listed as when unset", () => {
    expect(select(off, [pull(1, { author: "MainTainer" })]).candidates).toEqual([]);
    for (const author of ["contributor", null]) {
      for (const p of [green, red, documents, behind, mergeReady, reviewed]) {
        const other = { ...p, author };
        expect(select(off, [other])).toEqual(select(set(), [other]));
      }
    }
  });
});

describe("the nodes with route.includeAuthor false", () => {
  const snapshot = (author: string | null): PullSnapshot => ({
    number: 7, title: "fix: x", body: "", state: "open", merged: false, draft: false, url: "", headRef: "fix", headSha: sha("a"), headRepository: "fork/widget", baseRef: "main", baseRepository: "acme/widget",
    author, labels: ["bug"], milestone: null, maintainerCanModify: true, mergeable: true, mergeableState: "blocked", closes: [],
  });
  const profile = parseMaintainProfile(off);

  it("Route, Re-review and CI triage write and read nothing for the maintainer's own", () => {
    const own = snapshot("Maintainer");
    expect(routing([], own, profile, false)).toMatchObject({ kind: "done", outcome: "route-waiting", reason: expect.stringContaining("route.includeAuthor") });
    expect(routing([], own, profile, true)).toMatchObject({ kind: "done", outcome: "route-waiting" });
    expect(rereviewing([], own, profile)).toMatchObject({ kind: "done", outcome: "re-review-waiting", reason: expect.stringContaining("route.includeAuthor") });
    expect(triaging([], own, profile)).toMatchObject({ kind: "route", reason: expect.stringContaining("route.includeAuthor") });
  });

  it("a contributor's and an unknown author's go on as before", () => {
    for (const p of [snapshot("contributor"), snapshot(null)]) {
      for (const node of [routing([], p, profile, false), rereviewing([], p, profile), triaging([], p, profile)]) expect(node).toMatchObject({ kind: "job" });
    }
  });
});
