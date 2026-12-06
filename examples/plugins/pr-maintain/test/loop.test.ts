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
