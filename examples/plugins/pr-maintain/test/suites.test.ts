// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/** An installed app that never reports leaves an empty check suite queued for ever: it holds nothing back (docs/design-pr-maintain.md §14.1), in the loop's listing, in Merge and in `ciState` alike. */
import type { EvidenceRecord, LoopCandidatesInput } from "@graphloom/sdk";
import { describe, expect, it } from "vitest";
import { ciState, loopCandidates, merging, parseMaintainProfile } from "../src/index.js";
import type { PullSnapshot } from "../src/evidence.js";
import { profileSet } from "./fixture.js";

type Section = Record<string, unknown>;
const HEAD = "1".repeat(40);
const key = `github:acme/widget#1@${HEAD.slice(0, 12)}`;
const suite = (app: string | null | undefined, status: string, conclusion: string | null, checkRuns: number | null | undefined): Section => ({ status, conclusion, ...(app !== undefined ? { app } : {}), ...(checkRuns !== undefined ? { checkRuns } : {}) });
const actions = suite("github-actions", "completed", "success", 6);
const empty = suite("quality-gate", "queued", null, 0);

/** What the head's suites are, whether they let it merge, how many are left out, and what `ciState` calls them. */
const CASES: Array<[string, Section[], { ready: boolean; ignored?: number; ci: "green" | "pending" | "red"; reason?: string }]> = [
  ["every suite passed", [actions], { ready: true, ci: "green" }],
  ["two empty suites of other apps among passed ones", [empty, suite("build-server", "queued", null, 0), actions, actions], { ready: true, ignored: 2, ci: "green" }],
  ["an empty one of another app that is not queued but in progress", [suite("quality-gate", "in_progress", null, 0), actions], { ready: true, ignored: 1, ci: "green" }],
  ["one of another app with a run going", [suite("quality-gate", "in_progress", null, 1), actions], { ready: false, ci: "pending", reason: "1 check suite(s) of 111111111111 have not completed" }],
  ["one of another app that failed", [suite("quality-gate", "completed", "failure", 1), actions], { ready: false, ci: "red", reason: "did not pass (failure)" }],
  ["one of another app that failed with no run", [suite("quality-gate", "completed", "failure", 0), actions], { ready: false, ci: "red", reason: "did not pass (failure)" }],
  ["an empty one of another app beside a failed one", [empty, suite("github-actions", "completed", "failure", 3)], { ready: false, ignored: 1, ci: "red", reason: "did not pass (failure)" }],
  ["an empty one of GitHub Actions, whose jobs may still appear", [suite("github-actions", "queued", null, 0), actions], { ready: false, ci: "pending", reason: "have not completed" }],
  ["one of GitHub Actions that awaits approval", [suite("github-actions", "completed", "action_required", 0), actions], { ready: false, ci: "pending", reason: "did not pass (action_required)" }],
  ["nothing but empty ones of other apps", [empty, empty], { ready: false, ignored: 2, ci: "pending", reason: "has no check suite that counts yet" }],
  ["no suite", [], { ready: false, ci: "pending", reason: "has no check suite yet" }],
  // An older executor, or an answer GitHub cut short: as before.
  ["an empty one without its app", [suite(undefined, "queued", null, 0), actions], { ready: false, ci: "pending", reason: "have not completed" }],
  ["an empty one whose app GitHub does not name", [suite(null, "queued", null, 0), actions], { ready: false, ci: "pending", reason: "have not completed" }],
  ["one of another app without its count", [suite("quality-gate", "queued", null, undefined), actions], { ready: false, ci: "pending", reason: "have not completed" }],
  ["one of another app whose count GitHub does not say", [suite("quality-gate", "queued", null, null), actions], { ready: false, ci: "pending", reason: "have not completed" }],
  ["passed ones with neither field", [{ status: "completed", conclusion: "success" }], { ready: true, ci: "green" }],
];
const IGNORED = (n: number) => `${n} check suite(s) of apps other than github-actions ignored: not completed and without a check run`;

const profile = (merge: Section = {}) => profileSet({ holds: "label", loop: { author: "maintainer" }, routing: { feature: ["enhancement"], fix: ["bug"] }, merge: { enabled: true, dryRun: true, ...merge } });

describe("the loop's listing", () => {
  const listed = (checkSuites: unknown, fields: Section = {}): Section => ({ number: 1, title: "PR 1", author: "contributor", draft: false, labels: ["bug"], milestone: { number: 1, title: "0.9.0" }, headRef: "fix/1", headSha: HEAD, headRepository: "acme/widget", crossRepository: false, baseRef: "main", baseSha: "b".repeat(40), mergeable: "mergeable", mergeState: "clean", files: ["a.go"], fileTotal: 1, fileRenames: 0, ciState: "success", checkSuites, mergeQueueEnabled: true, queueEntry: null, reviews: [{ user: "maintainer", state: "approved", commit: HEAD, association: "MEMBER" }], ...fields });
  const page = (items: unknown[]) => ({ ok: true, output: { github: { items, page: { complete: true } } } });
  const HISTORY = { number: 1, state: "open", draft: false, headSha: HEAD, baseRef: "main", mergeQueueEnabled: true, queueEntry: null, headSince: "2026-12-06T00:00:00Z", headSetAt: "2026-12-06T00:00:00Z", events: [], complete: true };
  const call = (p: unknown, round: number, results: unknown[]) => loopCandidates({ protocol: 1, profile: p, now: "2026-12-31T10:00:00.000Z", round, results } as LoopCandidatesInput) as { candidates?: { key: string }[]; skipped?: { reason: string }[] };
  const keys = (r: ReturnType<typeof call>) => (r.candidates ?? []).map((c) => c.key);

  it.each(CASES)("%s", (_name, suites, { ready }) => {
    const pull = listed(suites.map((s) => ({ ...s, updatedAt: "2026-12-30T01:00:00Z" })));
    const direct = call(profile(), 1, [{ id: "pulls", ...page([pull]) }]);
    const queue = call(profile({ via: "queue" }), 2, [{ id: "pulls-again", ...page([pull]) }, { id: "queue-history", ...page([HISTORY]) }]);
    expect(keys(direct)).toEqual(ready ? [`${key}-merge`] : suites.some((s) => s.conclusion === "action_required") ? [key] : []);
    expect(keys(queue)).toEqual(ready ? [`${key}-queue`] : suites.some((s) => s.conclusion === "action_required") ? [key] : []);
  });

  it("keeps every other condition: GitHub's clean state and the approval of the head", () => {
    const suites = [empty, actions];
    for (const fields of [{ mergeState: "blocked" }, { mergeState: "unstable" }, { reviews: [] }]) expect(keys(call(profile(), 1, [{ id: "pulls", ...page([listed(suites, fields)]) }]))).toEqual([]);
  });

  it("a listing it cannot read is not passed", () => {
    for (const suites of [undefined, null, [null, actions]]) expect(keys(call(profile(), 1, [{ id: "pulls", ...page([listed(suites)]) }]))).toEqual([]);
  });
});

describe("Merge", () => {
  const pull: PullSnapshot = { number: 1, title: "fix: x", body: "", state: "open", merged: false, draft: false, url: "", headRef: "fix", headSha: HEAD, headRepository: "acme/widget", baseRef: "main", baseRepository: "acme/widget", author: "contributor", labels: ["bug"], milestone: null, maintainerCanModify: true, mergeable: true, mergeableState: "clean", closes: [] };
  let seq = 0;
  const job = (executor: string, stageId: string, github: Section): EvidenceRecord => ({ ref: `ev-${++seq}`, kind: "other", payload: { github, producer: { operationId: `op-${seq}`, stageId, purpose: "diagnostic", readOnly: true, kind: "command", executorId: `graphloom.github/${executor}` } } });
  const whole = { page: { complete: true } };
  const history = { number: 1, state: "open", draft: false, headSha: HEAD, baseRef: "main", mergeQueueEnabled: true, queueEntry: null, headSince: "2026-12-06T00:00:00Z", headSetAt: "2026-12-06T00:00:00Z", events: [], complete: true };
  const evidence = (suites: Section[], queue: boolean): EvidenceRecord[] => {
    const reviews = () => job("list-pull-reviews", "merge", { items: [{ user: "maintainer", state: "APPROVED", commitId: HEAD }], ...whole });
    return [
      job("list-labels", "describe", { items: [{ name: "bug" }], ...whole }),
      job("get-pull", "merge", { item: { state: "open", draft: false, merged: false, head: { sha: HEAD }, mergeableState: "clean", labels: ["bug"] } }),
      reviews(),
      job("list-check-suites", "merge", { items: suites, ...whole }),
      // Of a run that waits for an approval Merge reads its workflow (leftover.test.ts); this one still runs for pull requests.
      ...(suites.some((s) => s.conclusion === "action_required") ? [job("list-workflow-runs", "merge", { items: [], ...whole }), job("get-commit", "merge", { item: { found: false } })] : []),
      ...(queue ? [job("list-queue-history", "merge", { items: [history], queue: { base: "main", enabled: true, entries: [], total: 0, complete: true }, ...whole }), reviews()] : [job("list-pull-commits", "merge", { items: [{ message: "fix: x", author: "contributor", authorName: "C" }], ...whole })]),
    ];
  };
  const both = [["directly", {}, "merge-dry-run", "would squash-merge"], ["through the queue", { via: "queue" }, "queue-dry-run", "would queue"]] as const;

  it.each(both.flatMap(([how, merge, outcome, text]) => CASES.map(([name, suites, want]) => [how, name, merge, outcome, text, suites, want] as const)))("%s: %s", (_how, _name, merge, outcome, text, suites, want) => {
    const step = merging(evidence(suites, "via" in merge), pull, parseMaintainProfile(profile(merge)));
    expect(step).toMatchObject(want.ready ? { kind: "done", outcome, reason: expect.stringContaining(text) } : { kind: "done", outcome: "merge-waiting", reason: expect.stringContaining(want.reason!) });
    const { reason } = step as { reason: string };
    if (want.ignored !== undefined) expect(reason).toContain(IGNORED(want.ignored));
    else expect(reason).not.toContain("ignored");
  });
});

describe("ciState", () => {
  const none = { state: "pending", totalCount: 0 };
  it.each(CASES)("%s", (_name, suites, { ci }) => {
    expect(ciState(suites, none).state).toBe(ci);
  });

  it("keeps the commit statuses' say, and with nothing but empty suites still waits", () => {
    expect(ciState([empty, actions], { state: "failure", totalCount: 1 }).state).toBe("red");
    expect(ciState([empty, actions], { state: "pending", totalCount: 1 }).state).toBe("pending");
    expect(ciState([empty, actions], { state: "success", totalCount: 1 }).state).toBe("green");
    expect(ciState([empty], { state: "failure", totalCount: 1 }).state).toBe("red");
    expect(ciState([empty], { state: "success", totalCount: 1 })).toEqual({ state: "pending", why: `no check suite that counts yet; ${IGNORED(1)}` });
    expect(ciState([], { state: "success", totalCount: 1 }).state).toBe("green");
  });
});
