// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { validateLoopReply, type LoopCandidatesInput } from "@graphloom/sdk";
import { describe, expect, it } from "vitest";
import { createGraph, loopCandidates } from "../src/index.js";
import { requestedPull } from "../src/kit/request.js";
import { parseProfile } from "../src/kit/profile.js";
import { BANYANDB } from "./support.js";

const NOW = "2026-12-20T10:00:00.000Z";
const sha = (c: string): string => c.repeat(40);
const { loop: _loop, stageLabels: _labels, ...PLAIN } = BANYANDB;
const PROFILE = { ...PLAIN, loop: { author: "maint", documents: ["docs/design/**"] } };

function pull(number: number, fields: Record<string, unknown> = {}): Record<string, unknown> {
  return { number, title: `PR ${number}`, author: "dev", draft: false, labels: ["gl:intake-review"], headSha: sha(String(number % 10)), files: ["a.go"], fileTotal: 1, fileRenames: 0, ...fields };
}
const round1 = (profile: unknown, items: unknown[], complete = true): LoopCandidatesInput => ({ protocol: 1, profile, now: NOW, round: 1, results: [{ id: "pulls", ok: true, output: { github: { items, page: { complete } } } }] });

describe("the intake review loop's selection", () => {
  it("is registered on the plugin the host loads, which is how a hub loop finds it", () => {
    expect(createGraph().loopCandidates).toBe(loopCandidates);
  });


  it("reads the open pull requests of the profile's project in one read", () => {
    expect(loopCandidates({ protocol: 1, profile: PROFILE, now: NOW, round: 0, results: [] })).toEqual({ reads: [{ id: "pulls", executor: "graphloom.github/list-pull-states", input: { owner: "apache", repo: "skywalking-banyandb", perPage: 100, maxPages: 3 } }] });
  });

  it("starts the labelled, non-draft, not-the-maintainer's, not-documents-only pull requests, one subject per head; skips the rest with a reason", () => {
    const reply = loopCandidates(round1(PROFILE, [
      pull(1),
      pull(2, { labels: ["bug"] }),
      pull(3, { labels: ["gl:intake-review", "gl:awaiting-author"] }),
      pull(4, { draft: true }),
      pull(5, { author: "Maint" }),
      pull(6, { files: ["docs/design/x.md", "docs/design/y/README.md"], fileTotal: 2 }),
      pull(7, { files: ["docs/design/x.md", "banyand/a.go"], fileTotal: 2 }),
      pull(8, { files: ["docs/design/x.md"], fileTotal: 2 }),
      pull(9, { files: ["docs/design/x.md"], fileTotal: 1, fileRenames: 1 }),
      pull(1, { headSha: sha("f") }),
      pull(10, { labels: ["GL:Intake-Review"] }),
    ]));
    expect(reply).toEqual({
      candidates: [
        { key: `design:apache/skywalking-banyandb#1@${sha("1")}`, taskArgs: [`apache/skywalking-banyandb#1 at ${sha("1")}`], group: "pr:apache/skywalking-banyandb#1" },
        { key: `design:apache/skywalking-banyandb#7@${sha("7")}`, taskArgs: [`apache/skywalking-banyandb#7 at ${sha("7")}`], group: "pr:apache/skywalking-banyandb#7" },
        { key: `design:apache/skywalking-banyandb#8@${sha("8")}`, taskArgs: [`apache/skywalking-banyandb#8 at ${sha("8")}`], group: "pr:apache/skywalking-banyandb#8" },
        { key: `design:apache/skywalking-banyandb#9@${sha("9")}`, taskArgs: [`apache/skywalking-banyandb#9 at ${sha("9")}`], group: "pr:apache/skywalking-banyandb#9" },
        { key: `design:apache/skywalking-banyandb#10@${sha("0")}`, taskArgs: [`apache/skywalking-banyandb#10 at ${sha("0")}`], group: "pr:apache/skywalking-banyandb#10" },
      ],
      skipped: [
        { key: `design:apache/skywalking-banyandb#3@${sha("3")}`, reason: "ambiguous stage labels: gl:intake-review, gl:awaiting-author" },
        { key: `design:apache/skywalking-banyandb#4@${sha("4")}`, reason: "draft" },
        { key: `design:apache/skywalking-banyandb#5@${sha("5")}`, reason: "opened by the maintainer (maint); loop.includeAuthor reviews those too" },
        { key: `design:apache/skywalking-banyandb#6@${sha("6")}`, reason: "documents-only (loop.documents): no review graph reads it; the maintainer decides" },
      ],
    });
    expect(validateLoopReply(reply, { maxReadsPerRound: 8, maxCandidates: 500 })).toBeTruthy();
  });

  it("reviews the maintainer's own pull requests with loop.includeAuthor", () => {
    const reply = loopCandidates(round1({ ...PLAIN, loop: { author: "maint", includeAuthor: true } }, [pull(5, { author: "maint" })]));
    expect(reply).toEqual({ candidates: [{ key: `design:apache/skywalking-banyandb#5@${sha("5")}`, taskArgs: [`apache/skywalking-banyandb#5 at ${sha("5")}`], group: "pr:apache/skywalking-banyandb#5" }] });
  });

  it("a candidate's request parses as the intake review's request, at the head the hook saw", () => {
    const profile = parseProfile(PROFILE, "pr-intake-review");
    const request = `Intake review on ${(loopCandidates(round1(PROFILE, [pull(1)])) as { candidates: Array<{ taskArgs: string[] }> }).candidates[0]!.taskArgs[0]}.`;
    expect(requestedPull(request, profile, "pr-intake-review")).toMatchObject({ owner: "apache", repo: "skywalking-banyandb", number: 1, head: sha("1") });
  });

  it("refuses a profile without a loop, an incomplete listing, and a failed read", () => {
    expect(loopCandidates({ protocol: 1, profile: PLAIN, now: NOW, round: 0, results: [] })).toMatchObject({ refused: expect.stringContaining("has no loop") });
    expect(loopCandidates(round1(PROFILE, [pull(1)], false))).toMatchObject({ refused: expect.stringContaining("more than 300 open pull requests") });
    expect(() => loopCandidates({ protocol: 1, profile: PROFILE, now: NOW, round: 1, results: [{ id: "pulls", ok: false, error: "rate limited" }] })).toThrow(/rate limited/);
  });
});
