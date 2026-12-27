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
    const loop = { assignee: "hanahmily", state: "open", labels: { any: [], none: ["wontfix", "needs-design"] }, since: "2026-11-01", skipBlocked: true, skipUmbrellas: false, milestones: "in-order" };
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
      [{ ...LOOP, skipBlocked: "yes" }, /loop\.skipBlocked must be true or false/],
      [{ ...LOOP, skipUmbrellas: 1 }, /loop\.skipUmbrellas must be true or false/],
      [{ ...LOOP, milestones: "by-due-date" }, /loop\.milestones must be "in-order"/],
      [{ ...LOOP, milestones: true }, /loop\.milestones must be "in-order"/],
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
  it("lists list-issues and the selection rules' two reads at protocol 1, in package.json and the generated manifest", () => {
    const manifest = JSON.parse(readFileSync(path.join(here, "..", "graphloom.manifest.json"), "utf8")) as { loop: unknown };
    const pkg = JSON.parse(readFileSync(path.join(here, "..", "package.json"), "utf8")) as { graphloom: { loop: unknown } };
    expect(validateLoopManifest(manifest.loop)).toEqual({ protocol: 1, reads: ["graphloom.github/list-issues", "graphloom.github/list-issue-relations", "graphloom.github/list-milestone-open-issues", "graphloom.github/list-pulls"] });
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

/** A synthetic repository: issues (listed when open and assigned to the loop's assignee) and milestones, served as the three reads answer. */
interface RepoIssue {
  number: number;
  createdAt: string;
  state?: "open" | "closed";
  assignee?: string;
  labels?: string[];
  milestone?: number;
  blockedBy?: Array<number | { number: number; repository: string; state: "open" | "closed" }>;
  /** The blocker count GitHub reports, when more than it lists. */
  blockersTotal?: number;
  subIssues?: number;
}
interface RepoMilestone { number: number; title: string; dueOn?: string | null; state?: "open" | "closed" }
interface Repo { issues: RepoIssue[]; milestones?: RepoMilestone[] }

const day = (d: number) => `2026-10-${String(d).padStart(2, "0")}T00:00:00Z`;

/** Plays the evaluator against a synthetic repository; `fail` makes the named read ids fail, `alter` rewrites a read's output. */
function play(profile: unknown, model: Repo, opts: { fail?: string[]; alter?: (id: string, output: Record<string, unknown>) => void } = {}) {
  const reads: LoopRead[][] = [];
  let results: LoopReadResult[] = [];
  const state = (n: number) => model.issues.find((i) => i.number === n)?.state ?? "open";
  for (let round = 0; round < 5; round++) {
    const reply = loopCandidates({ protocol: 1, profile, now: NOW, round, results: structuredClone(results) });
    validateLoopReply(reply, { maxReadsPerRound: 8, maxCandidates: 500 });
    if (!("reads" in reply)) return { reply, reads, rounds: round + 1 };
    reads.push(reply.reads);
    results = reply.reads.map((r): LoopReadResult => {
      if (opts.fail?.includes(r.id)) return { id: r.id, ok: false, error: `${r.id} boom` };
      let github: Record<string, unknown>;
      if (r.executor === "graphloom.github/list-issues") {
        const listed = model.issues.filter((i) => (i.state ?? "open") === "open" && (i.assignee ?? "hanahmily") === r.input.assignee);
        const perPage = r.input.perPage as number;
        const first = r.input.cursor === undefined ? 1 : Number(r.input.cursor);
        const maxPages = r.input.maxPages as number;
        const items = listed.slice((first - 1) * perPage, (first - 1 + maxPages) * perPage).map((i) => ({ number: i.number, labels: i.labels ?? [], createdAt: i.createdAt }));
        github = { items, page: { complete: (first - 1 + maxPages) * perPage >= listed.length } };
      } else if (r.executor === "graphloom.github/list-issue-relations") {
        github = {
          items: (r.input.numbers as number[]).map((n) => {
            const i = model.issues.find((x) => x.number === n)!;
            const m = model.milestones?.find((x) => x.number === i.milestone);
            const blockers = (i.blockedBy ?? []).map((b) => (typeof b === "number" ? { number: b, repository: `${owner}/${repo}`, state: state(b) } : b));
            return { number: n, state: i.state ?? "open", createdAt: i.createdAt, milestone: m === undefined ? null : { number: m.number, title: m.title, dueOn: m.dueOn ?? null }, blockedBy: { total: i.blockersTotal ?? blockers.length, items: blockers }, subIssues: { total: i.subIssues ?? 0 } };
          }),
        };
      } else if (r.executor === "graphloom.github/list-milestone-open-issues") {
        github = {
          items: (model.milestones ?? []).map((m) => {
            const open = model.issues.filter((i) => i.milestone === m.number && (i.state ?? "open") === "open").sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.number - b.number));
            return { number: m.number, title: m.title, state: m.state ?? "open", dueOn: m.dueOn ?? null, openIssues: { total: open.length, sample: open.slice(0, r.input.sample as number).map((i) => i.number) } };
          }),
          page: { complete: true },
        };
      } else throw new Error(`unexpected read ${r.executor}`);
      opts.alter?.(r.id, github);
      return { id: r.id, ok: true, output: { github } };
    });
  }
  throw new Error("the hook never answered");
}
const keyOf = (n: number) => `github:${owner}/${repo}#${n}`;
const picked = (r: LoopCandidatesReply) => candidates(r).map((c) => Number(c.key.split("#")[1]));
const skips = (r: LoopCandidatesReply) => ("candidates" in r ? (r.skipped ?? []).map((s) => [Number(s.key.split("#")[1]), s.reason]) : []);

describe("the loop's selection rules", () => {
  const M = { M1: { number: 1, title: "M1", dueOn: "2026-12-08T00:00:00Z" }, M2: { number: 2, title: "M2", dueOn: "2026-12-10T00:00:00Z" }, M3: { number: 3, title: "M3", dueOn: "2026-12-11T00:00:00Z" } };
  const rich: Repo = {
    milestones: [M.M3, M.M1, M.M2],
    issues: [
      { number: 10, createdAt: day(1), blockedBy: [20] },
      { number: 11, createdAt: day(2), subIssues: 15 },
      { number: 12, createdAt: day(3), milestone: 2 },
      { number: 13, createdAt: day(4) },
      { number: 20, createdAt: day(5), assignee: "other", milestone: 1 },
    ],
  };

  it("are off by default: a profile without them selects as before, with no further read and no skipped list", () => {
    const { reply, reads, rounds } = play(profileWith(LOOP), rich);
    expect(rounds).toBe(2);
    expect(reads.flat().map((r) => r.executor)).toEqual(["graphloom.github/list-issues"]);
    expect(reply).toEqual({ candidates: [10, 11, 12, 13].map((n) => ({ key: keyOf(n), taskArgs: [`${owner}/${repo}#${n}`] })) });
    // Turned off explicitly, the same.
    expect(play(profileWith({ ...LOOP, skipBlocked: false, skipUmbrellas: false }), rich).reply).toEqual(reply);
  });

  it("skipBlocked: an issue an open issue blocks is skipped, naming it; once its blockers close it is picked", () => {
    const repoWith = (blockerState: "open" | "closed"): Repo => ({
      issues: [
        { number: 10, createdAt: day(1), blockedBy: [20, 21] },
        { number: 11, createdAt: day(2), blockedBy: [21] },
        { number: 12, createdAt: day(3) },
        { number: 20, createdAt: day(4), assignee: "other", state: blockerState },
        { number: 21, createdAt: day(5), assignee: "other", state: "closed" },
      ],
    });
    const loop = profileWith({ ...LOOP, skipBlocked: true });
    const blocked = play(loop, repoWith("open"));
    expect(blocked.rounds).toBe(3);
    expect(blocked.reads[1]).toEqual([{ id: "rel1", executor: "graphloom.github/list-issue-relations", input: { owner, repo, numbers: [10, 11, 12] } }]);
    expect(picked(blocked.reply)).toEqual([11, 12]);
    expect(skips(blocked.reply)).toEqual([[10, "blocked by #20 (open)"]]);
    const freed = play(loop, repoWith("closed"));
    expect(picked(freed.reply)).toEqual([10, 11, 12]);
    expect("skipped" in freed.reply).toBe(false);
  });

  it("skipBlocked names a blocker in another repository by its reference, and skips when GitHub reports more blockers than it listed", () => {
    const out = play(profileWith({ ...LOOP, skipBlocked: true }), { issues: [
      { number: 10, createdAt: day(1), blockedBy: [{ number: 7, repository: "acme/other", state: "open" }, 20] },
      { number: 11, createdAt: day(2), blockedBy: [{ number: 8, repository: "acme/other", state: "closed" }], blockersTotal: 25 },
      { number: 20, createdAt: day(3), assignee: "other" },
    ] });
    expect(picked(out.reply)).toEqual([]);
    expect(skips(out.reply)).toEqual([[10, "blocked by acme/other#7 (open), #20 (open)"], [11, "blocked by: 25 blockers, only 1 read (none of them open)"]]);
  });

  it("skipUmbrellas: an issue with sub-issues is skipped; its sub-issues are candidates in their own right", () => {
    const out = play(profileWith({ ...LOOP, skipUmbrellas: true }), { issues: [
      { number: 30, createdAt: day(1), subIssues: 15 },
      { number: 31, createdAt: day(2) },
      { number: 32, createdAt: day(3), subIssues: 1 },
    ] });
    expect(picked(out.reply)).toEqual([31]);
    expect(skips(out.reply)).toEqual([[30, "umbrella: 15 sub-issues"], [32, "umbrella: 1 sub-issue"]]);
  });

  describe("milestones: in-order (strict)", () => {
    const loop = profileWith({ ...LOOP, milestones: "in-order" });
    const repoWith = (m1Open: boolean): Repo => ({
      milestones: [M.M3, M.M2, M.M1],
      issues: [
        // M1's one open issue is not the loop's (another assignee): it still holds M2 and M3 back.
        { number: 40, createdAt: day(1), milestone: 1, assignee: "other", state: m1Open ? "open" : "closed" },
        { number: 41, createdAt: day(5), milestone: 2 },
        { number: 44, createdAt: day(3), milestone: 2 },
        { number: 42, createdAt: day(2), milestone: 3 },
        { number: 43, createdAt: day(4) },
      ],
    });

    it("while the earliest milestone has an open issue, even one the loop would not take, later milestones and unmilestoned issues wait", () => {
      const out = play(loop, repoWith(true));
      expect(out.reads[1]!.map((r) => [r.id, r.executor])).toEqual([["rel1", "graphloom.github/list-issue-relations"], ["milestones", "graphloom.github/list-milestone-open-issues"]]);
      expect(out.reads[1]![1]!.input).toEqual({ owner, repo, state: "all", sample: 5, perPage: 100, maxPages: 3 });
      expect(picked(out.reply)).toEqual([]);
      expect(skips(out.reply)).toEqual([
        [42, "milestone M3 waits for M1 (open: #40)"],
        [44, "milestone M2 waits for M1 (open: #40)"],
        [43, "no milestone: waits for M1 (open: #40)"],
        [41, "milestone M2 waits for M1 (open: #40)"],
      ]);
    });

    it("once every issue of the earliest milestone is closed, the next one's issues are picked, oldest first", () => {
      const out = play(loop, repoWith(false));
      expect(picked(out.reply)).toEqual([44, 41]);
      expect(skips(out.reply)).toEqual([
        [42, "milestone M3 waits for M2 (open: #44, #41)"],
        [43, "no milestone: waits for M2 (open: #44, #41)"],
      ]);
    });

    it("orders by due date, then number, an undated milestone last, and names a few open issues of a long one", () => {
      const out = play(loop, {
        milestones: [{ number: 1, title: "Someday" }, { number: 5, title: "Later", dueOn: "2026-12-20T00:00:00Z" }, { number: 7, title: "Soon B", dueOn: "2026-12-09T00:00:00Z" }, { number: 6, title: "Soon A", dueOn: "2026-12-09T00:00:00Z" }],
        issues: [
          { number: 50, createdAt: day(1), milestone: 1 },
          { number: 51, createdAt: day(2), milestone: 5 },
          { number: 52, createdAt: day(3), milestone: 7 },
          ...Array.from({ length: 7 }, (_, i) => ({ number: 60 + i, createdAt: day(10 + i), milestone: 6, assignee: "other" })),
        ],
      });
      expect(picked(out.reply)).toEqual([]);
      expect(skips(out.reply)).toEqual([
        [50, "milestone Someday waits for Soon A (open: #60, #61, #62, #63, #64 and 2 more)"],
        [51, "milestone Later waits for Soon A (open: #60, #61, #62, #63, #64 and 2 more)"],
        [52, "milestone Soon B waits for Soon A (open: #60, #61, #62, #63, #64 and 2 more)"],
      ]);
      // With every dated milestone done, the undated one is next.
      const undated = play(loop, { milestones: [{ number: 1, title: "Someday" }, { number: 5, title: "Later", dueOn: "2026-12-20T00:00:00Z" }], issues: [{ number: 50, createdAt: day(1), milestone: 1 }, { number: 51, createdAt: day(2), milestone: 5, state: "closed" }] });
      expect(picked(undated.reply)).toEqual([50]);
    });

    it("issues with no milestone are picked only when no milestone has an open issue (closed milestones count too)", () => {
      const done = play(loop, { milestones: [M.M1, { ...M.M2, state: "closed" }], issues: [{ number: 40, createdAt: day(1), milestone: 1, state: "closed" }, { number: 43, createdAt: day(4) }, { number: 45, createdAt: day(2) }] });
      expect(picked(done.reply)).toEqual([45, 43]);
      const lingering = play(loop, { milestones: [M.M1, { ...M.M2, state: "closed" }], issues: [{ number: 41, createdAt: day(1), milestone: 2, assignee: "other" }, { number: 43, createdAt: day(4) }] });
      expect(skips(lingering.reply)).toEqual([[43, "no milestone: waits for M2 (open: #41)"]]);
      const none = play(loop, { issues: [{ number: 43, createdAt: day(4) }] });
      expect(picked(none.reply)).toEqual([43]);
    });
  });

  it("compose: a candidate passes every enabled rule, and a skip names each rule it fails", () => {
    const out = play(profileWith({ ...LOOP, skipBlocked: true, skipUmbrellas: true, milestones: "in-order" }), {
      milestones: [M.M1, M.M2],
      issues: [
        { number: 1, createdAt: day(1), milestone: 1, blockedBy: [2] },
        { number: 2, createdAt: day(2), milestone: 1, assignee: "other" },
        { number: 3, createdAt: day(3), milestone: 1, subIssues: 2 },
        { number: 4, createdAt: day(4), milestone: 1 },
        { number: 5, createdAt: day(5), milestone: 2, subIssues: 3, blockedBy: [2] },
      ],
    });
    expect(picked(out.reply)).toEqual([4]);
    expect(skips(out.reply)).toEqual([
      [1, "blocked by #2 (open)"],
      [3, "umbrella: 2 sub-issues"],
      [5, "blocked by #2 (open); umbrella: 3 sub-issues; milestone M2 waits for M1 (open: #1, #2, #3, #4)"],
    ]);
  });

  it("apply after the listing's own filters, and read relations in chunks of 100 after a wide listing, within the protocol's limits", () => {
    const issues: RepoIssue[] = Array.from({ length: 250 }, (_, i) => ({ number: i + 1, createdAt: new Date(Date.UTC(2026, 9, 1) + i * 60_000).toISOString(), labels: i === 0 ? ["wontfix"] : [], ...(i === 1 ? { subIssues: 2 } : {}) }));
    const out = play(profileWith({ ...LOOP, labels: { none: ["wontfix"] }, skipUmbrellas: true }), { issues });
    expect(out.rounds).toBe(4);
    expect(out.reads.map((r) => r.map((x) => x.id))).toEqual([["first"], ["wide1", "wide2", "wide3", "wide4"], ["rel1", "rel2", "rel3"]]);
    expect(out.reads[2]!.map((r) => (r.input.numbers as number[]).length)).toEqual([100, 100, 49]);
    expect(picked(out.reply)).toHaveLength(248);
    expect(picked(out.reply)[0]).toBe(3);
    // The wontfix issue is filtered as before, not reported as skipped; only a rule's skip is.
    expect(skips(out.reply)).toEqual([[2, "umbrella: 2 sub-issues"]]);
  });

  it("refuses, rather than cuts, more than 700 issues passing the filters: one past the cut could be what the rest wait for", () => {
    const issues: RepoIssue[] = Array.from({ length: 701 }, (_, i) => ({ number: i + 1, createdAt: new Date(Date.UTC(2026, 9, 1) + i * 60_000).toISOString(), ...(i < 700 ? { blockedBy: [701] } : {}) }));
    const out = play(profileWith({ ...LOOP, skipBlocked: true }), { issues });
    expect(out.reply).toEqual({ refused: expect.stringMatching(/: 701 issues pass the loop's filters, more than the 700 the selection rules .* read in one tick; narrow loop\.labels or loop\.since$/) });
    expect(out.reads.flat().map((r) => r.executor)).not.toContain("graphloom.github/list-issue-relations");
    // Filtered down to 700, the rules read them all.
    const narrowed = play(profileWith({ ...LOOP, skipBlocked: true, labels: { none: ["later"] } }), { issues: issues.map((i) => (i.number === 1 ? { ...i, labels: ["later"] } : i)) });
    expect(narrowed.reads[2]).toHaveLength(7);
    expect(picked(narrowed.reply)).toEqual([701]);
    expect(skips(narrowed.reply)).toHaveLength(500);
  });

  it("leaves out an issue closed between the listing and the relations read", () => {
    const out = play(profileWith({ ...LOOP, skipBlocked: true }), { issues: [{ number: 1, createdAt: day(1) }, { number: 2, createdAt: day(2) }] }, {
      alter: (id, output) => { if (id === "rel1") (output.items as Array<{ state: string }>)[0]!.state = "closed"; },
    });
    expect(picked(out.reply)).toEqual([2]);
  });

  it("fails closed: a failed, incomplete or malformed rules read blocks the tick instead of picking", () => {
    const loop = profileWith({ ...LOOP, skipBlocked: true, milestones: "in-order" });
    expect(() => play(loop, rich, { fail: ["rel1"] })).toThrow(/reading issue relations failed \(rel1\): rel1 boom/);
    expect(() => play(loop, rich, { fail: ["milestones"] })).toThrow(/reading milestones failed \(milestones\): milestones boom/);
    expect(() => play(loop, rich, { alter: (id, o) => { if (id === "milestones") o.page = { complete: false }; } })).toThrow(/more than 300 milestones/);
    expect(() => play(loop, rich, { alter: (id, o) => { if (id === "rel1") delete (o.items as Array<Record<string, unknown>>)[0]!.blockedBy; } })).toThrow(/malformed item/);
    expect(() => play(loop, rich, { alter: (id, o) => { if (id === "milestones") delete o.items; } })).toThrow(/reading milestones returned no items/);
    // Relations without the milestone read the profile's rule needs are no answer either.
    expect(() => loopCandidates({ protocol: 1, profile: loop, now: NOW, round: 2, results: [{ id: "rel1", ok: true, output: { github: { items: [] } } }] })).toThrow(/milestone read is missing/);
  });

  it("skips, never picks, an issue whose milestone the milestone read does not list", () => {
    const out = play(profileWith({ ...LOOP, milestones: "in-order" }), { milestones: [M.M1], issues: [{ number: 1, createdAt: day(1), milestone: 1 }] }, {
      alter: (id, o) => { if (id === "rel1") (o.items as Array<Record<string, unknown>>)[0]!.milestone = { number: 9, title: "M9", dueOn: null }; },
    });
    expect(picked(out.reply)).toEqual([]);
    expect(skips(out.reply)).toEqual([[1, "milestone M9 is not in the milestone listing"]]);
  });

  it("is deterministic: the same reads give the same reply", () => {
    const loop = profileWith({ ...LOOP, skipBlocked: true, skipUmbrellas: true, milestones: "in-order" });
    expect(JSON.stringify(play(loop, rich).reply)).toBe(JSON.stringify(play(loop, rich).reply));
  });
});

describe("loop.maxAwaitingReview: the review backlog holds the loop", () => {
  interface Pull { number: number; author?: string; state?: string; merged?: boolean; draft?: boolean; closes?: string[] | null }
  const tracker = `${owner}/${repo}`.toLowerCase();
  const delivered = (number: number, extra: Partial<Pull> = {}): Pull => ({ number, author: "hanahmily", state: "open", closes: [`${tracker}#${number + 100}`], ...extra });
  const LIMITED = (limit: number) => profileWith({ ...LOOP, maxAwaitingReview: limit });
  const ISSUES: Issue[] = [{ number: 1, createdAt: "2026-10-01T00:00:00Z" }, { number: 2, createdAt: "2026-10-02T00:00:00Z" }];

  /** Plays the evaluator: issues come as `drive` serves them, the pulls read from `pulls` (or fails / is cut short). */
  function play(profile: unknown, pulls: Pull[], opts: { failPulls?: boolean; incomplete?: boolean; issues?: Issue[] } = {}) {
    const all = opts.issues ?? ISSUES;
    const asked: string[] = [];
    let results: LoopReadResult[] = [];
    for (let round = 0; round < 5; round++) {
      const reply = loopCandidates({ protocol: 1, profile, now: NOW, round, results: structuredClone(results) });
      validateLoopReply(reply, { maxReadsPerRound: 8, maxCandidates: 500 });
      if (!("reads" in reply)) return { reply, asked };
      results = reply.reads.map((r): LoopReadResult => {
        asked.push(`${round}:${r.executor}`);
        if (r.executor === "graphloom.github/list-pulls") {
          expect(r.input).toMatchObject({ owner: "apache", repo: "skywalking-banyandb", state: "open" });
          if (opts.failPulls) return { id: r.id, ok: false, error: "boom" };
          const items = pulls.map((p) => ({ number: p.number, state: p.state === undefined ? "open" : p.state, merged: p.merged ?? false, draft: p.draft ?? false, author: p.author, ...(p.closes === null ? {} : { closes: p.closes ?? [] }) }));
          return { id: r.id, ok: true, output: { github: { items, page: { complete: opts.incomplete !== true } } } };
        }
        const perPage = r.input.perPage as number;
        const first = r.input.cursor === undefined ? 1 : Number(r.input.cursor);
        const maxPages = r.input.maxPages as number;
        const items = all.slice((first - 1) * perPage, (first - 1 + maxPages) * perPage).map((i) => ({ number: i.number, labels: i.labels ?? [], createdAt: i.createdAt }));
        return { id: r.id, ok: true, output: { github: { items, page: { complete: (first - 1 + maxPages) * perPage >= all.length } } } };
      });
    }
    throw new Error("the hook never answered");
  }
  const skippedOf = (r: LoopCandidatesReply) => ("skipped" in r && r.skipped !== undefined ? r.skipped.map((s) => [s.key, s.reason]) : []);

  it("is parsed: a whole number of at least 0, or absent", () => {
    expect(parseProfile(LIMITED(2)).loop?.maxAwaitingReview).toBe(2);
    expect(parseProfile(LIMITED(0)).loop?.maxAwaitingReview).toBe(0);
    for (const bad of [-1, 1.5, "2", null, true]) expect(() => parseProfile(profileWith({ ...LOOP, maxAwaitingReview: bad }))).toThrow(/loop\.maxAwaitingReview must be a whole number/);
  });

  it("unset: no pulls read and the same candidates as before", () => {
    const out = play(profileWith(LOOP), [delivered(1), delivered(2), delivered(3)]);
    expect(out.asked.every((a) => !a.endsWith("list-pulls"))).toBe(true);
    expect(candidates(out.reply).map((c) => c.key)).toHaveLength(2);
  });

  it("under the limit: starts as before", () => {
    const out = play(LIMITED(2), [delivered(1577)]);
    expect(out.asked.filter((a) => a.endsWith("list-pulls"))).toHaveLength(1);
    expect(candidates(out.reply)).toHaveLength(2);
    expect("skipped" in out.reply).toBe(false);
  });

  it("at the limit: starts nothing, and every candidate's reason names the pull requests", () => {
    const out = play(LIMITED(2), [delivered(1592), delivered(1577)]);
    expect(candidates(out.reply)).toEqual([]);
    const reason = "review backlog: 2 delivered pull requests await review (#1577, #1592), limit 2";
    expect(skippedOf(out.reply)).toEqual([[`github:${tracker}#1`, reason], [`github:${tracker}#2`, reason]]);
  });

  it("over the limit, one pull request, and many: singular wording, and five named then a count", () => {
    expect(skippedOf(play(LIMITED(1), [delivered(5)]).reply)[0]![1]).toBe("review backlog: 1 delivered pull request awaits review (#5), limit 1");
    const many = [1, 2, 3, 4, 5, 6, 7].map((n) => delivered(n));
    expect(skippedOf(play(LIMITED(3), many).reply)[0]![1]).toBe("review backlog: 7 delivered pull requests await review (#1, #2, #3, #4, #5 and 2 more), limit 3");
  });

  it("counts only open, non-draft pull requests by the assignee that close a tracker issue", () => {
    const pulls = [
      delivered(1, { author: "someone-else" }),
      delivered(2, { merged: true }),
      delivered(3, { state: "closed" }),
      delivered(4, { draft: true }),
      delivered(5, { closes: [] }),
      delivered(6, { closes: ["other/repo#7"] }),
      delivered(7, { author: "HanAhmily", closes: [`${tracker.toUpperCase()}#9`, "x/y#1"] }),
    ];
    const out = play(LIMITED(2), pulls);
    expect(candidates(out.reply)).toHaveLength(2);
    expect(skippedOf(play(LIMITED(1), pulls).reply)[0]![1]).toBe("review backlog: 1 delivered pull request awaits review (#7), limit 1");
  });

  it("limit 0 holds the loop without a read", () => {
    const out = play(LIMITED(0), []);
    expect(out.asked.every((a) => !a.endsWith("list-pulls"))).toBe(true);
    expect(candidates(out.reply)).toEqual([]);
    expect(skippedOf(out.reply)[0]![1]).toMatch(/^review backlog: loop\.maxAwaitingReview is 0/);
  });

  it("holds before the selection rules read anything more, and still works past one page of issues", () => {
    const rules = profileWith({ ...LOOP, maxAwaitingReview: 1, skipBlocked: true });
    const held = play(rules, [delivered(8)]);
    expect(held.asked.some((a) => a.endsWith("list-issue-relations"))).toBe(false);
    expect(candidates(held.reply)).toEqual([]);
    const many = Array.from({ length: 150 }, (_, i): Issue => ({ number: i + 1, createdAt: "2026-10-01T00:00:00Z" }));
    const wide = play(LIMITED(1), [delivered(8)], { issues: many });
    expect(skippedOf(wide.reply)).toHaveLength(150);
    expect(candidates(play(LIMITED(2), [delivered(8)], { issues: many }).reply)).toHaveLength(150);
  });

  it("with a selection rule under the limit, the rule still applies", () => {
    const out = play(profileWith({ ...LOOP, maxAwaitingReview: 2, skipUmbrellas: true }), [delivered(8)]);
    expect(out.asked.some((a) => a.endsWith("list-issue-relations"))).toBe(true);
  });

  it("fails closed: a failed, malformed or cut-short read blocks the tick instead of ignoring the limit", () => {
    expect(() => play(LIMITED(2), [], { failPulls: true })).toThrow(/reading delivered pull requests failed \(pulls\): boom/);
    expect(() => play(LIMITED(2), [delivered(1, { closes: null })])).toThrow(/no closing references.*0\.14\.0/);
    expect(() => play(LIMITED(2), [delivered(1)], { incomplete: true })).toThrow(/cannot be ruled out/);
    // A listing cut short that already reaches the limit is still a backlog.
    expect(skippedOf(play(LIMITED(1), [delivered(1)], { incomplete: true }).reply)[0]![1]).toMatch(/limit 1; more open pull requests were not read$/);
    expect(() => play(LIMITED(2), [{ number: 1, author: "hanahmily", state: null as unknown as string, closes: [] }])).toThrow(/malformed item/);
    const cap = Array.from({ length: 50 }, (_, i) => `other/repo#${i + 1}`);
    expect(() => play(LIMITED(2), [delivered(1, { closes: cap })])).toThrow(/50 closing references were read.*cannot be ruled out/);
    expect(skippedOf(play(LIMITED(1), [delivered(1, { closes: [...cap.slice(1), `${tracker}#9`] })]).reply)).toHaveLength(2);
    // A deleted account (no author) is nobody's and not malformed.
    expect(candidates(play(LIMITED(1), [{ number: 1, author: null as unknown as string, closes: [`${tracker}#9`] }]).reply)).toHaveLength(2);
    // Another author's pull request without closes is not held against the loop.
    expect(candidates(play(LIMITED(2), [delivered(1, { author: "bob", closes: null })]).reply)).toHaveLength(2);
  });
});
