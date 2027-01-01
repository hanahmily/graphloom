// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Leftover waiting runs on the way to a merge (docs/design-pr-maintain.md §22.3): which of a head's check suites are theirs, and whether
 * they are all that makes GitHub call the head `unstable` instead of `clean`. Describe and Merge both ask, each from its own reads.
 */
import { GET_COMMIT, LIST_CHECK_SUITES, LIST_COMMIT_STATUSES, LIST_WORKFLOW_RUNS } from "./constants.js";
import { answers, short, type JobResult, type PullSnapshot } from "./evidence.js";
import { awaitsApproval, countedSuites, passes, type Suite } from "./suites.js";
import { baseWorkflow, commitOf, leftover, WORKFLOWS_DIRECTORY } from "./versions.js";

/** A read the node still needs; the caller makes its job. */
export interface Ask {
  executorId: string;
  input: Record<string, unknown>;
  summary: string;
}
/** The node's latest result of an executor. */
export type Get = (executorId: string) => JobResult | undefined;
type Repository = { owner: string; repo: string };

const whole = (r: JobResult): boolean => (r.github?.page as { complete?: unknown } | undefined)?.complete === true;
const clipped = (text: string): string => (text.length <= 200 ? text : `${text.slice(0, 199)}…`);

/**
 * `suites` (those that count, suites.ts) without the ones of leftover waiting runs. The head's runs and the base's workflow files are read only when
 * waiting suites are all that is in the way; a suite that is not provably a leftover's stays.
 */
export function withoutLeftovers(suites: readonly Suite[], p: PullSnapshot, { owner, repo }: Repository, get: Get): { ask: Ask } | { suites: Suite[]; leftovers: number; refs: string[] } {
  const waiting = suites.filter(awaitsApproval);
  if (waiting.length === 0 || !suites.every((s) => passes(s) || awaitsApproval(s))) return { suites: [...suites], leftovers: 0, refs: [] };
  const runsRead = get(LIST_WORKFLOW_RUNS.id);
  if (runsRead === undefined) return { ask: { executorId: LIST_WORKFLOW_RUNS.id, input: { headSha: p.headSha, perPage: 100, maxPages: 10 }, summary: `read the workflow runs of ${short(p.headSha)}: which workflows are the ${waiting.length} suite(s) that await approval of?` } };
  const baseRead = get(GET_COMMIT.id);
  if (baseRead === undefined) return { ask: { executorId: GET_COMMIT.id, input: { branch: p.baseRef, directory: WORKFLOWS_DIRECTORY }, summary: `read the workflow files of ${p.baseRef}: do those workflows still run for pull requests?` } };
  const runs = runsRead.failure === undefined && answers(runsRead, { owner, repo, headSha: p.headSha }) && Array.isArray(runsRead.github?.items) && whole(runsRead) ? (runsRead.github.items as Array<{ checkSuiteId?: unknown; event?: unknown; path?: unknown }>) : [];
  const files = baseRead.failure === undefined && answers(baseRead, { owner, repo, branch: p.baseRef, directory: WORKFLOWS_DIRECTORY }) ? commitOf(baseRead.github)?.files : undefined;
  const left = waiting.filter((s) => {
    const of = runs.filter((r) => typeof s.id === "number" && r.checkSuiteId === s.id);
    return of.length > 0 && of.every((r) => leftover(r, (path) => baseWorkflow(files, path)));
  });
  return { suites: suites.filter((s) => !left.includes(s)), leftovers: left.length, refs: [runsRead.record.ref, baseRead.record.ref] };
}

/**
 * Whether the head's commit statuses leave `unstable` to the leftover runs: read whole, none pending or failing (none at all is fine).
 * `problem` says what else may explain it.
 */
export function statusesPass(p: PullSnapshot, { owner, repo }: Repository, get: Get): { ask: Ask } | { problem?: string; refs: string[] } {
  const r = get(LIST_COMMIT_STATUSES.id);
  if (r === undefined) return { ask: { executorId: LIST_COMMIT_STATUSES.id, input: { sha: p.headSha }, summary: `read the commit statuses of ${short(p.headSha)}: is a leftover run all that makes GitHub call it unstable?` } };
  const refs = [r.record.ref];
  const g = r.github;
  const items = Array.isArray(g?.items) ? (g.items as Array<{ state?: unknown } | null>) : undefined;
  if (r.failure !== undefined || items === undefined || typeof g?.totalCount !== "number" || g.complete !== true || !answers(r, { owner, repo, sha: p.headSha })) return { problem: `the commit statuses could not be read whole (${clipped(r.failure ?? "not all of them")})`, refs };
  const bad = items.filter((s) => s?.state !== "success");
  if (bad.length > 0 || (g.totalCount > 0 && g.state !== "success")) return { problem: `a commit status is ${String(bad[0]?.state ?? g.state ?? "unknown")}`, refs };
  return { refs };
}

/**
 * Whether leftover waiting runs are all that makes GitHub call the head `unstable`: at least one, every other suite that counts passed and there is one, and
 * no commit status pending or failing. `leftovers` is then their number, else 0.
 */
export function unstableExplained(p: PullSnapshot, at: Repository, get: Get): { ask: Ask } | { leftovers: number; refs: string[] } {
  const read = get(LIST_CHECK_SUITES.id);
  if (read === undefined) return { ask: { executorId: LIST_CHECK_SUITES.id, input: { sha: p.headSha, perPage: 100 }, summary: `read the check suites of ${short(p.headSha)}: does a leftover waiting run make GitHub call it unstable?` } };
  const refs = [read.record.ref];
  if (read.failure !== undefined || !Array.isArray(read.github?.items) || !whole(read) || !answers(read, { owner: at.owner, repo: at.repo, sha: p.headSha })) return { leftovers: 0, refs };
  const rest = withoutLeftovers(countedSuites(read.github.items as Suite[]).counted, p, at, get);
  if ("ask" in rest) return rest;
  refs.push(...rest.refs);
  if (rest.leftovers === 0 || rest.suites.length === 0 || !rest.suites.every(passes)) return { leftovers: 0, refs };
  const statuses = statusesPass(p, at, get);
  if ("ask" in statuses) return statuses;
  return { leftovers: statuses.problem === undefined ? rest.leftovers : 0, refs: [...refs, ...statuses.refs] };
}
