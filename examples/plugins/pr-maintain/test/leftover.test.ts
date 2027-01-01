// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/** A waiting run whose workflow the base no longer runs for pull requests holds nothing back (docs/design-pr-maintain.md §22.3), in the loop's listing, Describe and Merge; Approve's side is in versions.test.ts. */
import type { EvidenceRecord, LoopCandidatesInput } from "@graphloom/sdk";
import { describe, expect, it } from "vitest";
import { describing, leftover, loopCandidates, merging, parseMaintainProfile, pullRequestTrigger } from "../src/index.js";
import type { PullSnapshot } from "../src/evidence.js";
import { profileSet } from "./fixture.js";

type Obj = Record<string, unknown>;
const HEAD = "1".repeat(40);
const GITHUB = "c".repeat(40);
const key = `github:acme/widget#1@${HEAD.slice(0, 12)}`;
const PUBLISH = ".github/workflows/publish.yml";
const passed = { id: 7000, status: "completed", conclusion: "success", app: "github-actions", checkRuns: 6 };
const waiting = { id: 7001, status: "completed", conclusion: "action_required", app: "github-actions", checkRuns: 0 };

const PUSH_ONLY = "on:\n  push:\n    branches: [main]\n  workflow_dispatch:\njobs: {}\n";
/** What the base has of the waiting run's workflow, and whether the run is then a leftover. */
const FILES: Array<[string, { found: boolean; text: string | null; reason?: string } | undefined, boolean]> = [
  ["only other triggers", { found: true, text: PUSH_ONLY }, true],
  ["one trigger as a string", { found: true, text: "on: push\n" }, true],
  ["a list without it", { found: true, text: "on: [push, workflow_dispatch]\n" }, true],
  ["no file any more", { found: false, text: null }, true],
  ["pull_request in the map", { found: true, text: "on:\n  push:\n  pull_request:\n" }, false],
  ["pull_request in the list", { found: true, text: "on: [push, pull_request]\n" }, false],
  ["pull_request as the string", { found: true, text: "on: pull_request\n" }, false],
  ["pull_request_target", { found: true, text: "on:\n  pull_request_target:\n    types: [opened]\n" }, false],
  ["a file that cannot be read", { found: true, text: null, reason: "too-large" }, false],
  ["a file that cannot be parsed", { found: true, text: "on: &a push\n" }, false],
  ["a file without triggers", { found: true, text: "jobs: {}\n" }, false],
  ["a file the read left out", undefined, false],
];

describe("pullRequestTrigger", () => {
  it.each(FILES.filter(([, f]) => typeof f?.text === "string"))("%s", (_name, file, left) => {
    const want = left ? "no" : /cannot|without/.test(_name) ? "unknown" : "yes";
    expect(pullRequestTrigger(file!.text!)).toBe(want);
  });
  it("reads a quoted key and refuses an event that is not a plain name", () => {
    expect(pullRequestTrigger('"on": [push]\n')).toBe("no");
    for (const on of ["on:\n", "on: []\n", "on: ${{ x }}\n", "on: [push, [pull_request]]\n"]) expect(pullRequestTrigger(on)).toBe("unknown");
  });
});

it("only a pull request's run of a workflow file can be left over", () => {
  const gone = () => ({ found: false, text: null });
  expect(leftover({ event: "pull_request", path: PUBLISH }, gone)).toBe(true);
  for (const run of [null, undefined, {}, { event: "pull_request" }, { path: PUBLISH }, { event: "push", path: PUBLISH }, { event: "pull_request", path: "dynamic/pages" }]) expect(leftover(run, gone)).toBe(false);
});

const section = (fields: Obj = {}): Obj => ({ holds: "label", loop: { author: "maintainer" }, routing: { feature: ["enhancement"], fix: ["bug"] }, ci: { autoApprove: true, trustedWorkflows: [PUBLISH], approveWhen: "approved" }, merge: { enabled: true, dryRun: true }, ...fields });

describe("the loop", () => {
  const pull = (checkSuites: unknown, fields: Obj = {}): Obj => ({ number: 1, title: "PR 1", author: "contributor", draft: false, labels: ["bug"], milestone: { number: 1, title: "0.9.0" }, headRef: "fix/1", headSha: HEAD, headRepository: "acme/widget", crossRepository: false, baseRef: "main", baseSha: "b".repeat(40), mergeable: "mergeable", mergeState: "clean", files: ["a.go"], fileTotal: 1, fileRenames: 0, ciState: "success", checkSuites, mergeQueueEnabled: false, queueEntry: null, reviews: [{ user: "maintainer", state: "approved", commit: HEAD, association: "MEMBER" }], maintainerCanModify: true, ...fields });
  const call = (profile: unknown, pulls: Obj[], bases: Obj[], round = 1) => loopCandidates({ protocol: 1, profile, now: "2027-01-01T10:00:00.000Z", round, results: round === 0 ? [] : [{ id: "pulls", ok: true, output: { github: { items: pulls, bases, page: { complete: true } } } }] } as LoopCandidatesInput) as { reads?: { input: Obj }[]; candidates?: { key: string }[]; skipped?: { reason: string }[] };
  const suites = [passed, { ...waiting, workflow: { event: "pull_request", path: PUBLISH } }];
  const base = (file: Obj | undefined): Obj => ({ ref: "main", sha: "b".repeat(40), github: GITHUB, workflows: file === undefined ? [] : [{ path: PUBLISH, ...file }] });
  const keys = (r: ReturnType<typeof call>) => (r.candidates ?? []).map((c) => c.key);

  it("asks the listing for the waiting runs' workflows, in the contributor loop only", () => {
    expect(call(profileSet(section()), [], [], 0).reads![0]!.input.waitingWorkflows).toBe(true);
    expect(call(profileSet({ loop: { author: "maintainer" } }), [], [], 0).reads![0]!.input).not.toHaveProperty("waitingWorkflows");
  });

  it.each(FILES)("an approved, green pull request with a waiting run: %s", (_name, file, left) => {
    const got = keys(call(profileSet(section()), [pull(suites)], [base(file)]));
    expect(got).toHaveLength(1);
    if (left) expect(got[0]).toBe(`${key}-merge`);
    else expect(got[0]).toContain("-ci-approval-");
  });

  it("still waits for a suite it cannot tell the workflow of, one that ran something, and a base it did not read", () => {
    const gone = base({ found: false, text: null });
    for (const suite of [{ ...waiting }, { ...waiting, workflow: null }, { ...waiting, checkRuns: 2, workflow: { event: "pull_request", path: PUBLISH } }]) expect(keys(call(profileSet(section()), [pull([passed, suite])], [gone]))[0]).toContain("-ci-approval");
    for (const bases of [[], [{ ...gone, problem: "no branch main" }], [{ ...gone, ref: "release" }]]) expect(keys(call(profileSet(section()), [pull(suites)], bases))).toEqual([`${key}-ci-approval`]);
  });

  describe("a head GitHub calls unstable", () => {
    const gone = [base({ found: false, text: null })];
    const LIVE = { merge: { enabled: true } };
    const unstable = (fields: Obj = {}, checkSuites: unknown = suites) => pull(checkSuites, { mergeState: "unstable", ...fields });

    it("is merge-ready when a leftover run explains it, under a subject no earlier run of the head had", () => {
      expect(keys(call(profileSet(section()), [unstable()], gone))).toEqual([`${key}-leftover-merge`]);
      expect(keys(call(profileSet(section(LIVE)), [unstable()], gone))).toEqual([`${key}-leftover-merge-live`]);
      // A clean one keeps its subject.
      expect(keys(call(profileSet(section(LIVE)), [pull(suites)], gone))).toEqual([`${key}-merge-live`]);
    });

    it.each<[string, Obj, unknown?]>([
      ["no leftover run", {}, [passed]],
      ["a waiting run that still has its trigger", {}, [...suites, { ...waiting, workflow: { event: "pull_request", path: ".github/workflows/ci.yml" } }]],
      ["nothing but the leftover run", {}, [suites[1]]],
      ["a failing suite", {}, [...suites, { ...passed, conclusion: "failure" }]],
      ["a running suite", {}, [...suites, { ...passed, status: "in_progress", conclusion: null }]],
      ["a pending rollup", { ciState: "pending" }],
      ["a failing rollup", { ciState: "failure" }],
      ["no rollup", { ciState: null }],
      ["an approval of another commit", { reviews: [{ user: "maintainer", state: "approved", commit: "9".repeat(40), association: "MEMBER" }] }],
      ["a conflict", { mergeable: "conflicting" }],
      ["blocked", { mergeState: "blocked" }],
      ["behind", { mergeState: "behind" }],
      ["dirty", { mergeState: "dirty" }],
      ["unknown", { mergeState: "unknown" }],
    ])("is not with: %s", (_name, fields, checkSuites) => {
      const got = keys(call(profileSet(section()), [unstable(fields, checkSuites)], gone));
      expect(got.filter((k) => /-(merge|queue)/.test(k))).toEqual([]);
    });
  });

  it("does not start a run to approve nothing but a leftover one", () => {
    const r = call(profileSet(section()), [pull(suites, { mergeState: "blocked" })], [base({ found: true, text: PUSH_ONLY })]);
    expect(keys(r)).toEqual([]);
  });
});

describe("the subject of a run that approves CI (§22.4)", () => {
  const CI = ".github/workflows/ci.yml";
  const pull = (fields: Obj = {}): Obj => ({ number: 1, title: "PR 1", author: "contributor", draft: false, labels: ["bug"], milestone: { number: 1, title: "0.9.0" }, headRef: "fix/1", headSha: HEAD, headRepository: "fork/widget", crossRepository: true, baseRef: "main", baseSha: "b".repeat(40), mergeable: "mergeable", mergeState: "blocked", files: ["a.go"], fileTotal: 1, fileRenames: 0, ciState: null, checkSuites: [{ ...waiting, workflow: { event: "pull_request", path: CI } }], reviews: [{ user: "maintainer", state: "approved", commit: HEAD }], maintainerCanModify: true, ...fields });
  const subject = (fields: Obj = {}, { github = GITHUB as string | null, ci = {}, merge }: { github?: string | null; ci?: Obj; merge?: Obj } = {}): string => {
    const profile = profileSet(section({ ci: { autoApprove: true, trustedWorkflows: [CI], approveWhen: "approved", ...ci }, ...(merge !== undefined ? { merge } : {}) }));
    const r = loopCandidates({ protocol: 1, profile, now: "2027-01-01T10:00:00.000Z", round: 1, results: [{ id: "pulls", ok: true, output: { github: { items: [pull(fields)], bases: [{ ref: "main", sha: "b".repeat(40), github, workflows: [{ path: CI, found: true, text: "on: pull_request\n" }] }], page: { complete: true } } } }] } as LoopCandidatesInput) as { candidates: { key: string }[] };
    expect(r.candidates).toHaveLength(1);
    return r.candidates[0]!.key;
  };

  it("is a new one for a pull request held under the old rule, and the same on every tick until what was checked changes", () => {
    const now = subject();
    expect(now).toMatch(new RegExp(`^${key}-ci-approval-c{12}-[0-9a-f]{8}$`));
    expect(now).not.toBe(`${key}-ci-approval`);
    // Nothing the answer depends on changed: the base moved outside .github, a label, a comment.
    expect(subject({ baseSha: "d".repeat(40), labels: ["bug", "area/x"], reviews: [{ user: "maintainer", state: "approved", commit: HEAD }, { user: "someone", state: "commented", commit: HEAD }] })).toBe(now);
  });

  it("changes with the base's .github and with the profile's policy", () => {
    const all = [subject(), subject({}, { github: "d".repeat(40) }), subject({}, { ci: { trustedWorkflows: [CI, PUBLISH] } }), subject({}, { ci: { protectedPaths: ["secrets/"] } }), subject({}, { ci: { freshRun: true } }), subject({}, { ci: { freshRun: true }, merge: { enabled: true, reapproveBaseMerge: true } })];
    expect(new Set(all).size).toBe(all.length);
  });

  it("with ci.freshRun also changes with what a fresh run needs of the pull request, and only then", () => {
    const fresh = { ci: { freshRun: true } };
    const older = { reviews: [{ user: "maintainer", state: "approved", commit: "e".repeat(40) }] };
    expect(subject(older)).toBe(subject());
    expect(new Set([subject({}, fresh), subject(older, fresh), subject({ maintainerCanModify: false }, fresh)]).size).toBe(3);
  });

  it("keeps the old subject when the listing does not say the version", () => {
    expect(subject({}, { github: null })).toBe(`${key}-ci-approval`);
  });
});

describe("Merge", () => {
  const pull: PullSnapshot = { number: 1, title: "fix: x", body: "", state: "open", merged: false, draft: false, url: "", headRef: "fix", headSha: HEAD, headRepository: "acme/widget", baseRef: "main", baseRepository: "acme/widget", author: "contributor", labels: ["bug"], milestone: null, maintainerCanModify: true, mergeable: true, mergeableState: "clean", closes: [] };
  let seq = 0;
  const job = (executor: string, github: Obj, stageId = "merge"): EvidenceRecord => ({ ref: `ev-${++seq}`, kind: "other", payload: { github, producer: { operationId: `op-${seq}`, stageId, purpose: "diagnostic", readOnly: true, kind: "command", executorId: `graphloom.github/${executor}` } } }) as EvidenceRecord;
  const whole = { page: { complete: true } };
  const upTo = (suites: Obj[], mergeableState = "clean"): EvidenceRecord[] => [job("get-pull", { item: { state: "open", draft: false, merged: false, head: { sha: HEAD }, mergeableState, labels: ["bug"] } }), job("list-pull-reviews", { items: [{ user: "maintainer", state: "APPROVED", commitId: HEAD }], ...whole }), job("list-check-suites", { items: suites, ...whole, query: { owner: "acme", repo: "widget", sha: HEAD, perPage: 100 } })];
  const runs = (items: Obj[], page: Obj = whole): EvidenceRecord => job("list-workflow-runs", { items, ...page });
  const files = (file: Obj | undefined, complete = true): EvidenceRecord => job("get-commit", { item: { found: true, sha: "b".repeat(40), parents: [], parentCount: 1, directory: { path: ".github/workflows", complete, files: file === undefined || file.found === false ? [] : [{ path: PUBLISH, ...file }] } } });
  const profile = parseMaintainProfile(profileSet(section()));
  const run = { id: 1, checkSuiteId: 7001, event: "pull_request", path: PUBLISH };

  it("reads the waiting suites' runs and the base's workflow files only when nothing else is in the way", () => {
    expect(merging(upTo([passed, waiting]), pull, profile)).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/list-workflow-runs", input: { headSha: HEAD } } });
    expect(merging([...upTo([passed, waiting]), runs([run])], pull, profile)).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/get-commit", input: { branch: "main", directory: ".github/workflows" } } });
    expect(merging(upTo([passed, waiting, { ...passed, conclusion: "failure" }]), pull, profile)).toMatchObject({ kind: "done", outcome: "merge-waiting", reason: expect.stringContaining("did not pass (action_required, failure)") });
    expect(merging(upTo([passed, { ...waiting, checkRuns: 3 }]), pull, profile)).toMatchObject({ kind: "done", outcome: "merge-waiting" });
  });

  it.each(FILES.filter(([, f]) => f !== undefined))("%s", (_name, file, left) => {
    const step = merging([...upTo([passed, waiting]), runs([run]), files(file as Obj)], pull, profile);
    if (left) {
      // On to the message: the commits are the next read.
      expect(step).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/list-pull-commits" } });
      const done = merging([...upTo([passed, waiting]), runs([run]), files(file as Obj), job("list-pull-commits", { items: [{ message: "fix: x", author: "contributor", authorName: "C" }], ...whole })], pull, profile);
      expect(done).toMatchObject({ kind: "done", outcome: "merge-dry-run", reason: expect.stringContaining("1 waiting run(s) ignored, whose workflow main no longer runs for pull requests") });
    } else expect(step).toMatchObject({ kind: "done", outcome: "merge-waiting", reason: expect.stringContaining("did not pass (action_required)") });
  });

  it("waits when a suite maps to no run, the lists are cut, or a second waiting run still has its trigger", () => {
    const gone = { found: false };
    const waits = (evidence: EvidenceRecord[]) => expect(merging(evidence, pull, profile)).toMatchObject({ kind: "done", outcome: "merge-waiting", reason: expect.stringContaining("did not pass (action_required)") });
    waits([...upTo([passed, waiting]), runs([{ ...run, checkSuiteId: 9 }]), files(gone)]);
    waits([...upTo([passed, waiting]), runs([run], { page: { complete: false } }), files(gone)]);
    waits([...upTo([passed, waiting]), runs([run]), files(gone, false)]);
    waits([...upTo([passed, waiting, { ...waiting, id: 7002 }]), runs([run, { ...run, id: 2, checkSuiteId: 7002, path: ".github/workflows/ci.yml" }]), job("get-commit", { item: { found: true, sha: "b".repeat(40), parents: [], parentCount: 1, directory: { path: ".github/workflows", complete: true, files: [{ path: ".github/workflows/ci.yml", text: "on: pull_request\n" }] } } })]);
  });

  describe("of a head GitHub calls unstable", () => {
    const unstable = (suites: Obj[] = [passed, waiting]) => upTo(suites, "unstable");
    const proof = () => [runs([run]), files({ found: false })];
    const statuses = (items: Obj[], more: Obj = {}) => job("list-commit-statuses", { state: items.length === 0 ? "pending" : "success", totalCount: items.length, items, complete: true, query: { owner: "acme", repo: "widget", sha: HEAD }, ...more });
    const commits = () => job("list-pull-commits", { items: [{ message: "fix: x", author: "contributor", authorName: "C" }], ...whole });
    const ok = { context: "build", state: "success" };

    it("reads the commit statuses once a leftover run explains it, and goes on when none is pending or failing", () => {
      expect(merging([...unstable(), ...proof()], pull, profile)).toMatchObject({ kind: "job", job: { stageId: "merge", effect: "read", executorId: "graphloom.github/list-commit-statuses", input: { owner: "acme", repo: "widget", sha: HEAD } } });
      for (const read of [statuses([]), statuses([ok])]) {
        expect(merging([...unstable(), ...proof(), read], pull, profile)).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/list-pull-commits" } });
        expect(merging([...unstable(), ...proof(), read, commits()], pull, profile)).toMatchObject({ kind: "done", outcome: "merge-dry-run", reason: expect.stringContaining("unstable only for a leftover run") });
      }
    });

    it("never reads the commit statuses of a clean one", () => {
      expect(merging(upTo([passed]), pull, profile)).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/list-pull-commits" } });
    });

    it.each<[string, () => EvidenceRecord, string]>([
      ["a pending status", () => statuses([ok, { context: "scan", state: "pending" }], { state: "pending" }), "a commit status is pending"],
      ["a failing status", () => statuses([ok, { context: "scan", state: "failure" }], { state: "failure" }), "a commit status is failure"],
      ["a failing status past those listed", () => statuses([ok], { state: "failure" }), "a commit status is failure"],
      ["a list that is cut", () => statuses([ok], { complete: false, totalCount: 200 }), "could not be read whole"],
      ["no list", () => job("list-commit-statuses", {}), "could not be read whole"],
      ["the statuses of another commit", () => statuses([ok], { query: { owner: "acme", repo: "widget", sha: "9".repeat(40) } }), "could not be read whole"],
    ])("waits with %s", (_name, read, text) => {
      expect(merging([...unstable(), ...proof(), read()], pull, profile)).toMatchObject({ kind: "done", outcome: "merge-waiting", reason: expect.stringContaining(text) });
    });

    it("waits when no leftover run explains it, or another suite did not pass", () => {
      const waits = (evidence: EvidenceRecord[], text: string) => expect(merging(evidence, pull, profile)).toMatchObject({ kind: "done", outcome: "merge-waiting", reason: expect.stringContaining(text) });
      waits(unstable([passed]), "unstable, not clean, and no leftover waiting run explains it");
      waits([...unstable(), runs([run]), files({ found: true, text: "on: pull_request\n" })], "did not pass (action_required)");
      waits(unstable([passed, waiting, { ...passed, conclusion: "failure" }]), "did not pass (action_required, failure)");
      waits([...unstable([waiting]), ...proof()], "no check suite that counts");
    });

    it.each(["blocked", "behind", "dirty", "unknown"])("refuses one that is %s at once", (state) => {
      expect(merging(upTo([passed, waiting], state).slice(0, 1), pull, profile)).toMatchObject({ kind: "done", outcome: "merge-waiting", reason: expect.stringContaining(`GitHub's merge state is ${state}, not clean`) });
    });

    it("Describe sends it to Merge on the same proof, and anywhere else as before", () => {
      const at = (fields: Partial<PullSnapshot> = {}): PullSnapshot => ({ ...pull, milestone: 1 as never, mergeableState: "unstable", ...fields });
      const inDescribe = (e: EvidenceRecord[]) => e.map((r) => { const p = r.payload as { producer: Obj }; p.producer.stageId = "describe"; return r; });
      const start = () => inDescribe([job("list-labels", { items: [{ name: "bug" }], ...whole }), job("list-pull-files", { items: [{ filename: "a.go" }], ...whole })]);
      const suitesRead = (suites: Obj[]) => inDescribe(upTo(suites).slice(2));
      const reviews = () => inDescribe(upTo([]).slice(1, 2));
      const step = (e: EvidenceRecord[], fields?: Partial<PullSnapshot>) => describing([...start(), ...e], at(fields), profile);
      const asks = (e: EvidenceRecord[], executor: string) => expect(step(e)).toMatchObject({ kind: "job", job: { stageId: "describe", effect: "read", executorId: `graphloom.github/${executor}` } });
      const both = () => suitesRead([passed, waiting]);
      asks([], "list-check-suites");
      asks(both(), "list-workflow-runs");
      asks([...both(), ...inDescribe(proof().slice(0, 1))], "get-commit");
      asks([...both(), ...inDescribe(proof())], "list-commit-statuses");
      expect(step([...both(), ...inDescribe([...proof(), statuses([ok])]), ...reviews()])).toMatchObject({ kind: "done", route: "merge", reason: expect.stringContaining("mergeable and approved by maintainer: on to Merge") });
      const pending = statuses([{ context: "scan", state: "pending" }], { state: "pending" });
      for (const e of [suitesRead([passed]), suitesRead([passed, waiting, { ...passed, conclusion: "failure" }]), [...both(), ...inDescribe([runs([run]), files({ found: true, text: "on: pull_request\n" })])], [...both(), ...inDescribe([...proof(), pending])]]) {
        expect(step([...e, ...reviews()])).toMatchObject({ kind: "done", route: "approve" });
      }
      // A clean one reads what it always did.
      expect(step(reviews(), { mergeableState: "clean" })).toMatchObject({ kind: "done", route: "merge" });
    });
  });
});
