// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { validateLoopReply, type LoopCandidatesInput } from "@graphloom/sdk";
import { describe, expect, it } from "vitest";
import { createGraph, loopCandidates } from "../src/index.js";
import { BANYANDB } from "./support.js";

const NOW = "2026-12-22T10:00:00.000Z";
const sha = (c: string): string => c.repeat(40);
const { loop: _loop, stageLabels: _labels, ...PLAIN } = BANYANDB;
const PROFILE = { ...PLAIN, loop: { author: "maint", documents: ["docs/design/**"] } };

const pull = (number: number, fields: Record<string, unknown> = {}): Record<string, unknown> => ({ number, title: `PR ${number}`, author: "dev", draft: false, labels: ["gl:code-review"], headSha: sha(String(number % 10)), files: ["a.go"], fileTotal: 1, fileRenames: 0, ...fields });
const round1 = (items: unknown[], profile: unknown = PROFILE, activity: LoopCandidatesInput["results"] = []): LoopCandidatesInput => ({ protocol: 1, profile, now: NOW, round: 2, results: [{ id: "pulls-again", ok: true, output: { github: { items, page: { complete: true } } } }, ...activity] });

describe("the PR review loop's selection: only the maintainer's gl:code-review label starts a review", () => {
  it("is registered on the plugin the host loads and reads the open pull requests in one read", () => {
    expect(createGraph().loopCandidates).toBe(loopCandidates);
    expect(loopCandidates({ protocol: 1, profile: PROFILE, now: NOW, round: 0, results: [] })).toMatchObject({ reads: [{ id: "pulls", executor: "graphloom.github/list-pull-states" }] });
  });

  it("starts the labelled ones, one subject per head, with a `review:` key; the intake trigger and unlabelled pull requests are not its", () => {
    const reply = loopCandidates(round1([
      pull(1),
      pull(2, { labels: ["gl:intake-review"] }),
      pull(3, { labels: ["bug"] }),
      pull(4, { labels: ["gl:code-review", "gl:needs-maintainer"] }),
      pull(5, { draft: true }),
      pull(6, { files: ["docs/design/x.md"], fileTotal: 1 }),
      pull(7, { author: "Maint" }),
      pull(1, { headSha: sha("f") }),
    ]));
    expect(reply).toEqual({
      candidates: [{ key: `review:apache/skywalking-banyandb#1@${sha("1")}`, taskArgs: [`apache/skywalking-banyandb#1 at ${sha("1")}`], group: "pr:apache/skywalking-banyandb#1" }],
      skipped: [
        { key: `review:apache/skywalking-banyandb#4@${sha("4")}`, reason: "ambiguous stage labels: gl:code-review, gl:needs-maintainer" },
        { key: `review:apache/skywalking-banyandb#5@${sha("5")}`, reason: "draft" },
        { key: `review:apache/skywalking-banyandb#6@${sha("6")}`, reason: "documents-only (loop.documents): no review graph reads it; the maintainer decides" },
        { key: `review:apache/skywalking-banyandb#7@${sha("7")}`, reason: "opened by the maintainer (maint); loop.includeAuthor reviews those too" },
      ],
    });
    expect(validateLoopReply(reply, { maxReadsPerRound: 8, maxCandidates: 500 })).toBeTruthy();
  });

  it("names each candidate's group, the pull request, with no graph or head in it: a loop limit per group makes one review live per pull request (issue 537)", () => {
    const reply = loopCandidates(round1([pull(1), pull(2, { headSha: sha("9") })])) as { candidates: Array<{ key: string; group?: string }> };
    expect(reply.candidates.map((c) => c.group)).toEqual(["pr:apache/skywalking-banyandb#1", "pr:apache/skywalking-banyandb#2"]);
    // A newer head of the same pull request is another subject (key) of the same group.
    const newer = loopCandidates(round1([pull(1, { headSha: sha("e") })])) as { candidates: Array<{ key: string; group?: string }> };
    expect(newer.candidates[0]!.key).not.toBe(reply.candidates[0]!.key);
    expect(newer.candidates[0]!.group).toBe(reply.candidates[0]!.group);
  });

  it("refuses a profile with no loop section, naming what to add", () => {
    expect(loopCandidates(round1([pull(1)], PLAIN))).toMatchObject({ refused: expect.stringContaining("has no loop") });
  });
});

describe("the code-review label set again on a reviewed head", () => {
  it("is a new subject that names the review it follows; the intake review of the same head does not count", () => {
    const at = (graph: string): LoopCandidatesInput["results"] => [{ id: "activity-1", ok: true, output: { github: { items: [{ number: 1, headSha: sha("1"), author: "dev", labeledAt: "2026-12-20T05:00:00Z", headReviews: [{ id: 9, user: "maint", association: "MEMBER", submittedAt: "2026-12-19T10:00:00Z", opening: `Review passed\n<!-- graphloom-${graph}: ${sha("1")} n -->` }] }], page: { complete: true } } } }];
    const key = (graph: string): string => (loopCandidates(round1([pull(1)], PROFILE, at(graph))) as { candidates: Array<{ key: string }> }).candidates[0]!.key;
    expect(key("review")).toBe(`review:apache/skywalking-banyandb#1@${sha("1")}-r9`);
    expect(key("intake-review")).toBe(`review:apache/skywalking-banyandb#1@${sha("1")}`);
  });
});
