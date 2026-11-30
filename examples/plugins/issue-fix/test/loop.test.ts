// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { validateLoopManifest, validateLoopReply, type LoopCandidatesReply, type LoopRead, type LoopReadResult } from "@graphloom/sdk";
import { createGraph, loopCandidates, parseProfile, ProfileError, shippedProfile } from "../src/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const NOW = "2026-11-30T10:00:00.000Z";
const base = shippedProfile("banyandb") as Record<string, unknown>;
const profileWith = (loop: unknown): Record<string, unknown> => ({ ...base, loop });
const LOOP = { assignee: "hanahmily" };
const { owner, repo } = base.issues as { owner: string; repo: string };

interface Issue { number: number; labels?: string[]; createdAt?: string | null }

/** Plays the evaluator against a listing: each read is answered from `all` as GitHub's pages of `perPage`. */
function drive(profile: unknown, all: Issue[], opts: { fail?: boolean } = {}) {
  const reads: LoopRead[][] = [];
  let results: LoopReadResult[] = [];
  for (let round = 0; round < 5; round++) {
    const reply = loopCandidates({ protocol: 1, profile, now: NOW, round, results: structuredClone(results) });
    validateLoopReply(reply, { maxReadsPerRound: 8, maxCandidates: 500 });
    if (!("reads" in reply)) return { reply, reads, rounds: round + 1 };
    reads.push(reply.reads);
    results = reply.reads.map((r): LoopReadResult => {
      if (opts.fail) return { id: r.id, ok: false, error: "boom" };
      const perPage = r.input.perPage as number;
      const first = r.input.cursor === undefined ? 1 : Number(r.input.cursor);
      const maxPages = r.input.maxPages as number;
      const items = all.slice((first - 1) * perPage, (first - 1 + maxPages) * perPage).map((i) => ({ number: i.number, labels: i.labels ?? [], createdAt: i.createdAt === undefined ? `2026-10-${String((i.number % 28) + 1).padStart(2, "0")}T00:00:00Z` : i.createdAt }));
      const complete = (first - 1 + maxPages) * perPage >= all.length;
      return { id: r.id, ok: true, output: { github: { items, page: { complete, nextCursor: complete ? null : String(first + maxPages) } } } };
    });
  }
  throw new Error("the hook never answered");
}
const candidates = (r: LoopCandidatesReply) => {
  if (!("candidates" in r)) throw new Error(`not candidates: ${JSON.stringify(r)}`);
  return r.candidates;
};

describe("the profile's loop section", () => {
  it("is optional: the shipped profiles carry none and stay valid", () => {
    for (const name of ["banyandb", "banyandb-ql", "graphloom", "canopy"] as const) {
      const p = shippedProfile(name) as Record<string, unknown>;
      expect(p.loop).toBeUndefined();
      expect(parseProfile(p).loop).toBeUndefined();
    }
  });

  it("accepts the documented section, with every field", () => {
    const loop = { assignee: "hanahmily", state: "open", labels: { any: [], none: ["wontfix", "needs-design"] }, since: "2026-11-01" };
    expect(parseProfile(profileWith(loop)).loop).toEqual(loop);
    expect(parseProfile(profileWith(LOOP)).loop).toEqual(LOOP);
    expect(parseProfile(profileWith({ ...LOOP, since: "2026-11-01T08:30:00Z", state: "all", labels: { any: ["bug"] } })).loop?.state).toBe("all");
  });

  it("refuses a bad one, naming the setting", () => {
    const bad: Array<[unknown, RegExp]> = [
      [{}, /loop\.assignee is required/],
      [{ assignee: "" }, /loop\.assignee is required/],
      [{ assignee: "none" }, /loop\.assignee is required/],
      [{ assignee: "*" }, /loop\.assignee is required/],
      [{ assignee: "a b" }, /loop\.assignee is required/],
      [{ assignee: 7 }, /loop\.assignee is required/],
      [{ ...LOOP, state: "merged" }, /loop\.state/],
      [{ ...LOOP, labels: ["bug"] }, /loop\.labels/],
      [{ ...LOOP, labels: { all: ["bug"] } }, /loop\.labels\.all is not a label rule/],
      [{ ...LOOP, labels: { none: [1] } }, /loop\.labels\.none/],
      [{ ...LOOP, labels: { none: Array.from({ length: 21 }, (_, i) => `l${i}`) } }, /loop\.labels\.none/],
      [{ ...LOOP, since: "yesterday" }, /loop\.since/],
      [{ ...LOOP, since: "2026-02-30" }, /loop\.since/],
      [{ ...LOOP, since: "2026-11-01T00:00:00+02:00" }, /loop\.since/],
      [{ ...LOOP, every: "1h" }, /loop\.every is not a loop setting/],
      ["hanahmily", /loop must be an object/],
      [null, /loop must be an object/],
    ];
    for (const [loop, message] of bad) expect(() => parseProfile(profileWith(loop)), JSON.stringify(loop)).toThrow(message);
    expect(() => parseProfile(profileWith({}))).toThrow(ProfileError);
    for (const bad of [{ owner: "a/b" }, { repo: "x y" }, { repo: "a&b=c" }, { owner: "o".repeat(101) }]) {
      expect(() => parseProfile({ ...profileWith(LOOP), issues: { ...(base.issues as object), ...bad } }), JSON.stringify(bad)).toThrow(/issues\.(owner|repo) must match/);
      expect(() => parseProfile({ ...base, issues: { ...(base.issues as object), ...bad } })).not.toThrow(/issues\.(owner|repo) must match/);
    }
    // graphloom check describes the graph for the task's config, so it refuses a bad section too, and still takes a profile without one.
    expect(() => createGraph().describe(profileWith({ since: "soon" }))).toThrow(ProfileError);
    expect(() => createGraph().describe(base)).not.toThrow();
    expect(createGraph().describe(profileWith(LOOP)).graphId).toBe("issue-fix");
  });
});

describe("the manifest declares the hook's reads", () => {
  it("lists exactly graphloom.github/list-issues at protocol 1, in package.json and the generated manifest", () => {
    const manifest = JSON.parse(readFileSync(path.join(here, "..", "graphloom.manifest.json"), "utf8")) as { loop: unknown };
    const pkg = JSON.parse(readFileSync(path.join(here, "..", "package.json"), "utf8")) as { graphloom: { loop: unknown } };
    expect(validateLoopManifest(manifest.loop)).toEqual({ protocol: 1, reads: ["graphloom.github/list-issues"] });
    expect(manifest.loop).toEqual(pkg.graphloom.loop);
  });
});

describe("loopCandidates", () => {
  it("round 0 reads the first page for the profile's issue repository and the loop's selection", () => {
    const reply = loopCandidates({ protocol: 1, profile: profileWith({ ...LOOP, state: "all", labels: { any: ["bug"], none: ["wontfix"] } }), now: NOW, round: 0, results: [] });
    expect(reply).toEqual({
      reads: [{ id: "first", executor: "graphloom.github/list-issues", input: { owner, repo, state: "all", assignee: "hanahmily", labels: ["bug"], perPage: 100, maxPages: 1 } }],
    });
    const plain = loopCandidates({ protocol: 1, profile: profileWith(LOOP), now: NOW, round: 0, results: [] });
    expect((plain as { reads: LoopRead[] }).reads[0]!.input).toEqual({ owner, repo, state: "open", assignee: "hanahmily", perPage: 100, maxPages: 1 });
  });

  it("answers in round 1 when the first page is complete: oldest first, keyed and with the issue reference as its argument", () => {
    const { reply, rounds } = drive(profileWith(LOOP), [
      { number: 5, createdAt: "2026-10-20T00:00:00Z" },
      { number: 3, createdAt: "2026-10-01T00:00:00Z" },
      { number: 4, createdAt: "2026-10-01T00:00:00Z" },
    ]);
    expect(rounds).toBe(2);
    expect(candidates(reply)).toEqual([3, 4, 5].map((n) => ({ key: `github:${owner}/${repo}#${n}`, taskArgs: [`${owner}/${repo}#${n}`] })));
  });

  it("applies labels.any and labels.none case-insensitively, and since", () => {
    const issues: Issue[] = [
      { number: 1, labels: ["Bug"], createdAt: "2026-10-01T00:00:00Z" },
      { number: 2, labels: ["bug", "WontFix"], createdAt: "2026-10-02T00:00:00Z" },
      { number: 3, labels: ["docs"], createdAt: "2026-10-03T00:00:00Z" },
      { number: 4, labels: ["bug"], createdAt: "2026-10-04T00:00:00Z" },
      { number: 5, labels: ["bug"], createdAt: "2026-09-30T23:59:59Z" },
      { number: 6, labels: ["bug"], createdAt: null },
      { number: 7, labels: ["bug"], createdAt: "2026-10-05T00:00:00Z" },
    ];
    const loop = { ...LOOP, labels: { any: ["bug", "feature"], none: ["wontfix"] }, since: "2026-10-01" };
    const out = candidates(drive(profileWith(loop), issues).reply).map((c) => c.key);
    expect(out).toEqual([1, 4, 7].map((n) => `github:${owner}/${repo}#${n}`));
    expect(candidates(drive(profileWith({ ...LOOP, since: "2026-10-04" }), issues).reply).map((c) => c.key)).toEqual([4, 7].map((n) => `github:${owner}/${repo}#${n}`));
  });

  it("drops an item the read marks as a pull request", () => {
    const reply = loopCandidates({
      protocol: 1,
      profile: profileWith(LOOP),
      now: NOW,
      round: 1,
      results: [{ id: "first", ok: true, output: { github: { items: [{ number: 1, labels: [], createdAt: "2026-10-01T00:00:00Z", pullRequest: true }, { number: 2, labels: [], createdAt: "2026-10-01T00:00:00Z" }], page: { complete: true } } } }],
    });
    expect(candidates(reply).map((c) => c.taskArgs[0])).toEqual([`${owner}/${repo}#2`]);
  });

  it("pages: a full first page makes round 1 read pages 1 to 8 again, and round 2 answers with every issue, once", () => {
    const all: Issue[] = Array.from({ length: 250 }, (_, i) => ({ number: i + 1, createdAt: new Date(Date.UTC(2026, 9, 1) + (250 - i) * 3_600_000).toISOString() }));
    const { reply, reads, rounds } = drive(profileWith(LOOP), all);
    expect(rounds).toBe(3);
    expect(reads[0]).toHaveLength(1);
    expect(reads[1]!.map((r) => [r.id, r.input.cursor, r.input.maxPages])).toEqual([["wide1", undefined, 2], ["wide2", "3", 2], ["wide3", "5", 2], ["wide4", "7", 2]]);
    const keys = candidates(reply).map((c) => c.key);
    expect(keys).toHaveLength(250);
    expect(new Set(keys).size).toBe(250);
    // GitHub lists newest first; the answer is oldest first: the highest number was created earliest here.
    expect(keys[0]).toBe(`github:${owner}/${repo}#250`);
    expect(keys.at(-1)).toBe(`github:${owner}/${repo}#1`);
  });

  it("keeps an issue that a page shift listed twice only once", () => {
    const item = { number: 9, labels: [], createdAt: "2026-10-01T00:00:00Z" };
    const wide = (id: string) => ({ id, ok: true, output: { github: { items: [item], page: { complete: id === "wide4" } } } });
    const reply = loopCandidates({ protocol: 1, profile: profileWith(LOOP), now: NOW, round: 2, results: ["wide1", "wide2", "wide3", "wide4"].map(wide) });
    expect(candidates(reply)).toHaveLength(1);
  });

  it("refuses rather than truncates a listing of more than 800 issues, within the evaluator's five rounds", () => {
    const all: Issue[] = Array.from({ length: 801 }, (_, i) => ({ number: i + 1 }));
    const { reply, rounds } = drive(profileWith(LOOP), all);
    expect(rounds).toBeLessThanOrEqual(5);
    expect(reply).toEqual({ refused: expect.stringMatching(/more than 800 issues and pull requests match.*pull requests count.*single loop\.labels\.any label/) });
  });

  it("returns the oldest 500 candidates when 501 to 800 match, so the protocol's limit holds", () => {
    // Higher numbers are older here (one minute apart), as in the 250-issue test.
    const all: Issue[] = Array.from({ length: 800 }, (_, i) => ({ number: i + 1, createdAt: new Date(Date.UTC(2026, 9, 1) + (800 - i) * 60_000).toISOString() }));
    const keys = candidates(drive(profileWith(LOOP), all).reply).map((c) => c.key);
    expect(keys).toHaveLength(500);
    expect(keys[0]).toBe(`github:${owner}/${repo}#800`);
    expect(keys.at(-1)).toBe(`github:${owner}/${repo}#301`);
    expect(candidates(drive(profileWith({ ...LOOP, labels: { any: ["bug"] } }), all.map((i) => ({ ...i, labels: i.number <= 300 ? ["bug"] : [] }))).reply)).toHaveLength(300);
  });

  it("throws on a failed or malformed read, which blocks one tick only", () => {
    expect(() => drive(profileWith(LOOP), [], { fail: true })).toThrow(/listing issues failed \(first\): boom/);
    expect(() => loopCandidates({ protocol: 1, profile: profileWith(LOOP), now: NOW, round: 1, results: [{ id: "first", ok: true, output: { nothing: 1 } }] })).toThrow(/returned no items and page/);
    expect(() => loopCandidates({ protocol: 1, profile: profileWith(LOOP), now: NOW, round: 1, results: [] })).toThrow(/expected 1 read result/);
  });

  it("refuses a profile with no loop section or no loop.assignee, and shows a bad section's message", () => {
    const expected = { refused: `profile ${String(base.name)} has no loop.assignee` };
    expect(loopCandidates({ protocol: 1, profile: base, now: NOW, round: 0, results: [] })).toEqual(expected);
    expect(loopCandidates({ protocol: 1, profile: profileWith({}), now: NOW, round: 0, results: [] })).toEqual(expected);
    expect(loopCandidates({ protocol: 1, profile: profileWith({ assignee: "" }), now: NOW, round: 0, results: [] })).toEqual(expected);
    expect(loopCandidates({ protocol: 1, profile: profileWith({ assignee: "x", since: "soon" }), now: NOW, round: 0, results: [] })).toEqual({ refused: expect.stringContaining("loop.since") });
    expect(loopCandidates({ protocol: 1, profile: null, now: NOW, round: 0, results: [] })).toEqual({ refused: "the profile is not an object" });
  });

  it("is deterministic: the same input gives the same reply, and the input is not modified", () => {
    const issues: Issue[] = [{ number: 2, createdAt: "2026-10-02T00:00:00Z" }, { number: 1, createdAt: "2026-10-02T00:00:00Z" }];
    const profile = profileWith({ ...LOOP, labels: { none: ["x"] } });
    const before = JSON.stringify(profile);
    const a = JSON.stringify(drive(profile, issues).reply);
    expect(JSON.stringify(drive(profile, [...issues].reverse()).reply)).toBe(a);
    expect(JSON.stringify(drive(profile, issues).reply)).toBe(a);
    expect(JSON.stringify(profile)).toBe(before);
  });
});
