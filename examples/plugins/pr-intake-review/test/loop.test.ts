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
const round1 = (profile: unknown, items: unknown[], complete = true, activity: LoopCandidatesInput["results"] = []): LoopCandidatesInput => ({ protocol: 1, profile, now: NOW, round: 2, results: [{ id: "pulls-again", ok: true, output: { github: { items, page: { complete } } } }, ...activity] });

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

describe("the trigger label set again on a reviewed head", () => {
  const HEAD = sha("1");
  const marker = (graph: string, head = HEAD): string => `Changes requested: 1 open\n<!-- graphloom-${graph}: ${head} nonce1 -->\ntext`;
  const review = (id: number, at: string, over: Record<string, unknown> = {}) => ({ id, user: "maint", association: "MEMBER", submittedAt: at, opening: marker("intake-review"), ...over });
  const activity = (labeledAt: string | null, headReviews: unknown[], over: Record<string, unknown> = {}): LoopCandidatesInput["results"] => [{ id: "activity-1", ok: true, output: { github: { items: [{ number: 1, headSha: HEAD, author: "dev", labeledAt, headReviews, ...over }], page: { complete: true } } } }];
  const keys = (results: LoopCandidatesInput["results"]): { keys: string[]; skipped: string[] } => {
    const reply = loopCandidates(round1(PROFILE, [pull(1)], true, results)) as { candidates: Array<{ key: string }>; skipped?: Array<{ key: string; reason: string }> };
    return { keys: reply.candidates.map((c) => c.key.slice("design:apache/skywalking-banyandb#1@".length)), skipped: (reply.skipped ?? []).map((s) => s.reason) };
  };
  const REVIEWED = "2026-12-19T10:00:00Z";
  const AFTER = "2026-12-20T05:00:00Z";
  const BEFORE = "2026-12-19T09:00:00Z";

  it("reads what happened on the pull requests it would start, beside the listing again, and nothing more when there is none", () => {
    const first = (items: unknown[]) => loopCandidates({ protocol: 1, profile: PROFILE, now: NOW, round: 1, results: [{ id: "pulls", ok: true, output: { github: { items, page: { complete: true } } } }] });
    expect(first([pull(1), pull(4, { draft: true }), pull(7)])).toEqual({
      reads: [
        { id: "pulls-again", executor: "graphloom.github/list-pull-states", input: { owner: "apache", repo: "skywalking-banyandb", perPage: 100, maxPages: 3 } },
        { id: "activity-1", executor: "graphloom.github/list-pull-activity", input: { owner: "apache", repo: "skywalking-banyandb", numbers: [1, 7], label: "gl:intake-review" } },
      ],
    });
    expect(first([pull(2, { labels: ["bug"] })])).toEqual({ candidates: [] });
    const many = first(Array.from({ length: 130 }, (_, i) => pull(i + 1))) as { reads: Array<{ id: string; input: { numbers?: number[] } }> };
    expect(many.reads.map((r) => r.id)).toEqual(["pulls-again", "activity-1", "activity-2", "activity-3", "activity-4", "activity-5"]);
    expect(many.reads.slice(1).every((r) => r.input.numbers!.length === 20)).toBe(true);
    // Of more than it reads in one tick, other ticks read others: none is left out for good.
    const seen = new Set<number>();
    for (let t = 0; t < 40; t += 1) {
      const r = loopCandidates({ protocol: 1, profile: PROFILE, now: new Date(Date.parse(NOW) + t * 1_800_000).toISOString(), round: 1, results: [{ id: "pulls", ok: true, output: { github: { items: Array.from({ length: 130 }, (_, i) => pull(i + 1)), page: { complete: true } } } }] }) as typeof many;
      for (const n of r.reads.slice(1).flatMap((x) => x.input.numbers!)) seen.add(n);
    }
    expect(seen.size).toBe(130);
  });

  it("a head this graph has not reviewed keeps the subject it always had, a labelled pull request at the upgrade included", () => {
    expect(keys(activity(AFTER, [])).keys).toEqual([HEAD]);
    expect(keys(activity(AFTER, [review(9, REVIEWED, { opening: marker("review") })])).keys).toEqual([HEAD]);
    expect(keys(activity(AFTER, [review(9, REVIEWED, { opening: marker("intake-review", sha("2")) })])).keys).toEqual([HEAD]);
  });

  it("a label set after the review is one new subject; set again before the next review is posted it is the same one, and after it another", () => {
    expect(keys(activity(AFTER, [review(9, REVIEWED)])).keys).toEqual([`${HEAD}-r9`]);
    expect(keys(activity("2026-12-20T09:00:00Z", [review(9, REVIEWED)])).keys).toEqual([`${HEAD}-r9`]);
    expect(keys(activity("2026-12-20T09:00:00Z", [review(9, REVIEWED), review(12, "2026-12-20T08:00:00Z")])).keys).toEqual([`${HEAD}-r12`]);
  });

  it("a label that stayed because its removal failed starts nothing, and says what to do", () => {
    for (const at of [BEFORE, REVIEWED]) expect(keys(activity(at, [review(9, REVIEWED)]))).toEqual({ keys: [], skipped: [expect.stringMatching(/already reviewed \(review 9\).*remove the label and set it again/)] });
  });

  it("a run that is going or stopped before it posted keeps its subject: another label event does not change it", () => {
    for (const at of [BEFORE, AFTER]) expect(keys(activity(at, [])).keys).toEqual([HEAD]);
  });

  it("falls back to the head's own subject when the event or the whole read is missing, or is of another head", () => {
    expect(keys(activity(null, [review(9, REVIEWED)])).keys).toEqual([HEAD]);
    expect(keys([{ id: "activity-1", ok: false, error: "GraphQL 502" }]).keys).toEqual([HEAD]);
    expect(keys([{ id: "activity-1", ok: true, output: { github: { items: "?" } } }]).keys).toEqual([HEAD]);
    expect(keys(activity(AFTER, [review(9, REVIEWED)], { headSha: sha("3") })).keys).toEqual([HEAD]);
  });

  it("a marker the author or a stranger posts is not a review; one of another trusted account is", () => {
    expect(keys(activity(AFTER, [review(9, REVIEWED, { user: "dev", association: "MEMBER" })])).keys).toEqual([HEAD]);
    expect(keys(activity(AFTER, [review(9, REVIEWED, { user: "stranger", association: "CONTRIBUTOR" })])).keys).toEqual([HEAD]);
    expect(keys(activity(AFTER, [review(9, REVIEWED, { user: "helper", association: "COLLABORATOR" })])).keys).toEqual([`${HEAD}-r9`]);
  });
});
