// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/** What Approve's unit tests share: a world of runs, workflow versions and reviews, and a driver that answers Approve's jobs from it until it decides. */
import type { EvidenceRecord } from "@graphloom/sdk";
import { approving, parseMaintainProfile, type NextJob } from "../src/index.js";
import type { PullSnapshot } from "../src/evidence.js";
import { fixProfile, profileSet } from "./fixture.js";

export const HEAD = "a".repeat(40);
export const OTHER = "b".repeat(40);
/** The base's head now, and a commit every version of the base holds, where the pull request starts. */
export const BASE = "0".repeat(39) + "1";
export const FORK_POINT = "0".repeat(39) + "2";
export const CI = ".github/workflows/ci.yml";
export const LINT = ".github/workflows/lint.yml";

export type Section = Record<string, unknown>;
export const maintain = (ci: Section | null, more: Section = {}): Section => ({ holds: "label", loop: { author: "maintainer" }, ...(ci !== null ? { ci } : {}), ...more });
export const profileWith = (ci: Section | null = { autoApprove: true, trustedWorkflows: [CI, LINT] }, protectedPaths: string[] = ["api/proto", "go.mod"], more: Section = {}) =>
  parseMaintainProfile(profileSet(maintain(ci, more), fixProfile({ protectedPaths })));

export function pull(fields: Partial<PullSnapshot> = {}): PullSnapshot {
  return {
    number: 7, title: "Fix the widget", body: "", state: "open", merged: false, draft: false, url: "", headRef: "fix", headSha: HEAD,
    headRepository: "fork/widget", baseRef: "main", baseRepository: "acme/widget", author: "contributor", labels: [], milestone: null,
    maintainerCanModify: true, mergeable: true, mergeableState: "blocked", closes: [], ...fields,
  };
}

export const HOSTED = `name: CI
on:
  pull_request:
    branches: [main]
jobs:
  build:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v4
      - uses: ./tools/setup
      - run: |
          ./scripts/test.sh
          make test
  call:
    uses: ./.github/workflows/reusable.yml
`;
export const REUSABLE = `on: workflow_call
jobs:
  inner:
    runs-on: [macos-15]
    steps:
      - run: go test ./...
`;

export type Workflows = Record<string, string | null | undefined>;
export const WORKFLOWS: Workflows = { [CI]: HOSTED, ".github/workflows/reusable.yml": REUSABLE, [LINT]: "on: pull_request\njobs:\n  lint:\n    runs-on: windows-latest\n" };

export interface Run { id: number; event?: string; conclusion?: string | null; status?: string; path?: string; headSha?: string; name?: string; createdAt?: string | null; /** Check runs its suite has, of an earlier attempt. */ said?: number; /** The commit its reusable workflows were taken from. */ merge?: string | string[]; ref?: string }
/** A version of the base besides its current one. */
export interface Version { commit: string; landedAt: string | null; workflows?: Workflows; type?: string; /** Its `.github`; its own when absent. */ github?: string | null }
export interface Commit { parents: string[]; workflows?: Workflows; found?: boolean; complete?: boolean }
export interface ReviewOf { id: number; user: string; state: string; commitId: string }
type Answer = { outcome: string; failure?: string; error?: string; newHead?: string; sent?: boolean };

export interface World {
  runs: Run[];
  runsComplete?: boolean;
  /** The base's workflow files now; null: a file that cannot be read. */
  workflows: Workflows;
  /** When the base's current version landed; long ago when absent. */
  landedAt?: string;
  /** The versions before it, newest first. */
  history?: Version[];
  historyComplete?: boolean;
  /** Commits `get-commit` reads besides the base's versions. */
  commits?: Record<string, Commit>;
  /** Where the head starts from; `FORK_POINT`, which every version holds, when absent. */
  mergeBase?: string;
  /** Commits `compare-commits` says the later side does not hold. */
  foreign?: string[];
  /** The diff each compared head has; the same for all when absent. */
  diffs?: Record<string, Section[]>;
  files: string[];
  filesComplete?: boolean;
  head?: string;
  /** What `get-pull` says besides the head, per read (the last one repeats). */
  pulls?: Section[];
  /** The approve executor's answer per run id (`approved` by default). */
  approve?: Record<number, Answer[]>;
  /** The reviews before the branch update of a fresh run, and after it; and the dismissals. */
  reviews?: ReviewOf[];
  reviewsAfter?: ReviewOf[];
  dismissals?: Section[];
  /** The runs of a fresh run's new head. */
  runsAfter?: Run[];
  /** How the first waits for them end: with no run yet, or failed. */
  waits?: Array<"none" | "failed">;
  update?: Answer[];
  approvePull?: Answer[];
  /** The pull request's entry in the merge queue. */
  queueEntry?: Section | null;
  /** Somebody else's result of an executor, there before Approve's own first one. */
  intruder?: { executorId: string; github: Section };
  /** A read that fails, by executor id. */
  failRead?: string;
  /** The run list's total count, when it differs from the runs listed. */
  totalCount?: number;
}

export const world = (over: Partial<World> = {}): World => ({ runs: [{ id: 11, name: "CI" }], workflows: WORKFLOWS, files: ["server/widget.go", "server/widget_test.go"], ...over });

let seq = 0;
export function record(executorId: string, github: Section | undefined, failure?: string): EvidenceRecord[] {
  const operationId = `op-${++seq}`;
  const producer = { operationId, stageId: "approve", purpose: "diagnostic", readOnly: false, kind: "command", executorId };
  const out: EvidenceRecord[] = [];
  if (github !== undefined) out.push({ ref: `ev-${seq}-a`, kind: "other", payload: { github, producer } } as EvidenceRecord);
  if (failure !== undefined) out.push({ ref: `ev-${seq}-f`, kind: "other", payload: { producer, executorFailure: { operationId, stageId: "approve", attempt: 1, status: "failed", summary: failure } } } as EvidenceRecord);
  return out;
}

const runItem = (r: Run): Section => ({
  id: r.id, name: r.name ?? "CI", event: r.event ?? "pull_request", status: r.status ?? "completed", conclusion: r.conclusion === undefined ? "action_required" : r.conclusion, path: r.path ?? CI, headSha: r.headSha ?? HEAD,
  checkSuiteId: 7000 + r.id,
  createdAt: r.createdAt === undefined ? "2026-12-01T00:00:00Z" : r.createdAt,
  ...(r.merge !== undefined ? { referencedCommits: [r.merge].flat().map((sha) => ({ repository: "acme/widget", sha, ref: r.ref ?? "refs/pull/7/merge" })) } : {}),
});
const commitItem = (sha: string, c: Commit): Section =>
  c.found === false
    ? { found: false }
    : { found: true, sha, parents: c.parents, parentCount: c.parents.length, directory: { path: ".github/workflows", complete: c.complete ?? true, files: Object.entries(c.workflows ?? {}).flatMap(([path, text]) => (text === undefined ? [] : [{ path, text, ...(text === null ? { reason: "too-large" } : {}) }])) } };
const PATCH = [{ path: "server/widget.go", status: "modified", previousPath: null, mode: "100644", previousMode: "100644", exactPatchId: "p1" }];

export interface Driven { state: ReturnType<typeof approving>; jobs: NextJob[]; evidence: EvidenceRecord[] }

/** Answer each job Approve asks for from the world, until it decides; the jobs it sent and the decision. */
export function drive(w: World, profile = profileWith(), granted = true, p = pull(), afterUpdate = false, grants = { update: true, approve: true }): Driven {
  let evidence: EvidenceRecord[] = [];
  const jobs: NextJob[] = [];
  const asked = new Map<string, number>();
  const nth = (key: string): number => { const n = asked.get(key) ?? 0; asked.set(key, n + 1); return n; };
  const versions = [{ commit: BASE, landedAt: w.landedAt ?? "2026-01-01T00:00:00Z", workflows: w.workflows, github: "g-now", type: "push" }, ...(w.history ?? []).map((v) => ({ type: "push", workflows: {}, ...v, github: v.github === undefined ? `g-${v.commit.slice(0, 4)}${v.commit.slice(-4)}` : v.github }))];
  let updated = false;
  const ok = (items: unknown[], complete = true): Section => ({ items, page: { complete } });
  for (let i = 0; i < 80; i += 1) {
    const state = approving(evidence, p, profile, undefined, granted, afterUpdate, grants);
    if (state.kind !== "job") return { state, jobs, evidence };
    const { job } = state;
    jobs.push(job);
    const id = job.executorId.replace("graphloom.github/", "");
    const input = job.input as Record<string, any>;
    const answer = (github: Section | undefined, failure?: string): void => { evidence = [...evidence, ...record(job.executorId, github !== undefined ? { query: input, ...github } : undefined, failure)]; };
    if (w.intruder !== undefined && w.intruder.executorId === job.executorId) { const { executorId, github } = w.intruder; w = { ...w }; delete w.intruder; evidence = [...evidence, ...record(executorId, github)]; }
    if (w.failRead === id) { answer(undefined, `${id} failed: 502`); continue; }
    switch (id) {
      case "list-workflow-runs": {
        const wait = updated ? w.waits?.[nth("waits")] : undefined;
        if (wait === "failed") { answer(undefined, "list-workflow-runs failed: 502"); break; }
        const runs = wait === "none" ? [] : updated ? (w.runsAfter ?? []).map((r) => ({ headSha: input.headSha as string, createdAt: "2027-01-01T06:00:00Z", ...r })) : w.runs;
        answer({ ...ok(runs.map(runItem), w.runsComplete ?? true), totalCount: w.totalCount ?? runs.length });
        break;
      }
      case "list-check-suites":
        answer(ok(w.runs.map((r) => ({ id: 7000 + r.id, status: "completed", conclusion: r.conclusion === undefined ? "action_required" : r.conclusion, app: "github-actions", checkRuns: r.said ?? 0 }))));
        break;
      case "get-commit": {
        const sha = (input.commit as string | undefined) ?? BASE;
        const version = versions.find((v) => v.commit === sha);
        answer({ item: w.commits?.[sha] !== undefined ? commitItem(sha, w.commits[sha]!) : version !== undefined ? commitItem(sha, { parents: [OTHER], workflows: version.workflows }) : { found: false } });
        break;
      }
      case "list-branch-versions": {
        const last = versions.findIndex((v) => v.landedAt === null || Date.parse(v.landedAt) <= Date.parse(input.since as string));
        answer({ head: BASE, items: versions.slice(0, last < 0 ? undefined : last + 1).map((v) => ({ commit: v.commit, landedAt: v.landedAt, type: v.type, pathSha: v.github })), page: w.historyComplete === false ? { complete: false, problems: ["there are more updates than were read"] } : { complete: true } });
        break;
      }
      case "compare-commits": {
        const own = (w.foreign ?? []).includes(input.base as string);
        answer({ status: own ? "diverged" : "ahead", mergeBase: updated ? BASE : (w.mergeBase ?? FORK_POINT), ...ok(w.diffs?.[input.head as string] ?? PATCH) });
        break;
      }
      case "list-pull-files":
        answer(ok(w.files.map((path) => ({ path, previousPath: null })), w.filesComplete ?? true));
        break;
      case "get-pull": {
        const n = nth(id);
        answer({ item: { number: 7, state: "open", head: { sha: updated ? p.headSha === HEAD ? NEW : p.headSha : (w.head ?? HEAD) }, mergeable: true, mergeCommitSha: TEST_MERGE, ...(w.pulls?.[Math.min(n, w.pulls.length - 1)] ?? {}) } });
        break;
      }
      case "list-pull-reviews":
        answer(ok((updated ? w.reviewsAfter : undefined) ?? w.reviews ?? []));
        break;
      case "list-review-dismissals":
        answer(ok(w.dismissals ?? []));
        break;
      case "list-queue-history":
        answer(ok([{ number: 7, state: "open", draft: false, headSha: HEAD, baseRef: "main", mergeQueueEnabled: true, queueEntry: w.queueEntry ?? null, events: [], complete: true }]));
        break;
      case "update-pull-branch": {
        const a = w.update?.[nth(id)] ?? { outcome: "updated" };
        updated ||= a.outcome === "updated";
        answer({ operation: id, outcome: a.outcome, ...(a.outcome === "updated" ? { newHead: a.newHead ?? NEW, sent: a.sent ?? true } : {}), ...(a.error !== undefined ? { error: a.error } : {}) }, a.failure);
        break;
      }
      case "approve-pull": {
        const a = w.approvePull?.[nth(id)] ?? { outcome: "approved" };
        answer({ operation: id, outcome: a.outcome, ...(a.error !== undefined ? { error: a.error } : {}) }, a.failure);
        break;
      }
      case "approve-workflow-run": {
        const runId = Number(input.runId);
        const a = w.approve?.[runId]?.[nth(`run-${runId}`)] ?? { outcome: "approved" };
        answer({ operation: id, outcome: a.outcome, target: { runId, expectedHead: input.expectedHead }, ...(a.error !== undefined ? { error: a.error } : {}) }, a.failure);
        break;
      }
      default:
        throw new Error(`unexpected job ${id}`);
    }
  }
  throw new Error("Approve did not decide");
}

/** The head a fresh run's branch update makes, and GitHub's test merge of the pull request before it. */
export const NEW = "d".repeat(40);
export const TEST_MERGE = "e".repeat(40);
export const ids = (jobs: readonly NextJob[]): string[] => jobs.map((j) => j.executorId.replace("graphloom.github/", ""));
export const approvals = (jobs: readonly NextJob[]): NextJob[] => jobs.filter((j) => j.executorId === "graphloom.github/approve-workflow-run");
