// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { createFakeHistory, type FakeHistory, type FakeRefUpdate } from "./fake-history.js";

export { fakeBranchHead, type FakeGitCommit, type FakeHistory, type FakeRefUpdate } from "./fake-history.js";

export interface FakeIssue {
  number: number;
  title: string;
  state: "open" | "closed";
  labels: string[];
  pullRequest?: boolean;
  /** Login of the assignee; none when absent. */
  assignee?: string;
  body?: string;
  milestone?: number | null;
  updatedAt?: string;
  /** Creation time; "2026-09-01T00:00:00Z" when absent. */
  createdAt?: string;
  /** Issues of this repository that block this one (GraphQL `blockedBy`); their state is read from `issues`, open when unknown. */
  blockedBy?: number[];
  /** Issues of this repository that are its sub-issues (GraphQL `subIssues`). */
  subIssues?: number[];
}

export interface FakeComment {
  id: number;
  body: string;
  /** The token's account when absent. */
  author?: string;
  /** "2026-09-03T00:00:00Z" when absent. */
  createdAt?: string;
}

/** A timeline event as GitHub's REST API returns it (`event`, `created_at`, `source`, ...). */
export type FakeTimelineEvent = Record<string, unknown> & { event: string };

/** A pull request GitHub records as closing an issue, as GraphQL's `closedByPullRequestsReferences` returns it. */
export interface FakeClosingPull {
  number: number;
  state: "OPEN" | "CLOSED" | "MERGED";
  merged?: boolean;
  url?: string;
  headRefName?: string;
  repository?: { nameWithOwner: string };
}

export interface FakePull {
  number: number;
  title: string;
  state: "open" | "closed";
  head: string;
  base: string;
  body: string;
  author?: string;
  labels?: string[];
  milestone?: number | null;
  updatedAt?: string;
  /** Head commit; "abc123" when absent. */
  headSha?: string;
  baseSha?: string;
  draft?: boolean;
  /** Merged; `merged_at` is set. */
  merged?: boolean;
  /** `owner/name` of the head repository; the pull request's own repository when absent, null for a deleted fork. */
  headRepository?: string | null;
  /** GraphQL `mergeable`: MERGEABLE, CONFLICTING or UNKNOWN (the default). */
  mergeable?: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  /**
   * GraphQL `mergeStateStatus`, such as BEHIND, DIRTY or CLEAN; UNKNOWN when absent. CLEAN reads UNSTABLE while a check suite waits for an
   * approval or a commit status is pending or failing, as on GitHub.
   */
  mergeState?: string;
  /** Creation time; "2026-09-01T00:00:00Z" when absent. */
  createdAt?: string;
  /** When labels were set, oldest first (GraphQL `LABELED_EVENT`). */
  labeled?: { label: string; at: string }[];
  maintainerCanModify?: boolean;
  /** The head commit's check suites (`action_required`: workflow runs waiting for a maintainer's approval). */
  checkSuites?: { status: string; conclusion: string | null; updatedAt?: string; /** When the suite was created; the pull request's own creation time when absent. */ createdAt?: string; /** The branch it ran for; GitHub names none for a fork. */ branch?: string; /** Its app; `github-actions` when absent, null for one GitHub does not name. */ app?: string | null; /** How many check runs it has; 1 when absent, null when GitHub does not say. */ checkRuns?: number | null; /** The workflow run it is of (GraphQL `workflowRun`): its file and event; none when absent. */ workflow?: { path: string; event?: string } }[];
  /** The head commit's statuses (`GET .../commits/:sha/status`); the combined state is derived (failure/error > pending > success). */
  commitStatuses?: { context: string; state: "success" | "failure" | "error" | "pending" }[];
  /** Each reviewer's latest review, as list-pull-states returns them (GraphQL `latestReviews`). */
  latestReviews?: { user: string; state: string; commit?: string; association?: string; submittedAt?: string; body?: string }[];
  /** Each reviewer's standing decision (GraphQL `latestOpinionatedReviews`): the approvals and requests for changes of `latestReviews` when absent, null for a GitHub that gives none. */
  latestOpinionatedReviews?: { user: string; state: string; commit?: string; association?: string; submittedAt?: string; body?: string }[] | null;
  /** GitHub's test merge of the open pull request into its base (`merge_commit_sha`): made of the base's head and the head when absent and it merges, null for none. */
  testMerge?: string | null;
  /** The repository dismisses stale approvals: an accepted update dismisses every approval, and the timeline names the new head. */
  dismissStaleApprovals?: boolean;
  /** Commits of the base branch the head lacks (GitHub's compare `behind_by`); 0 when absent. */
  behindBy?: number;
  /**
   * How "Update branch" (REST `update-branch`, GraphQL `updatePullRequestBranch`) answers: `move` (the default) accepts
   * it (202) and moves the head to a new commit holding the old one and the base, after `updateDelayReads` reads of the
   * pull request; `conflict` is a 422 merge conflict; `forbidden` a 403; `stay` accepts it and never moves the head;
   * `mismatch` is the 422 of a head that moved just before the write (somebody pushed: the head moves too).
   */
  updateBranch?: "move" | "conflict" | "forbidden" | "stay" | "mismatch";
  /** Reads of the pull request that still show the old head after an accepted update; 0 when absent. */
  updateDelayReads?: number;
  /**
   * GitHub computes the merge state lazily: after `afterReads` reads of the pull request (REST), it shows `state` (such
   * as BEHIND) instead of `mergeState`, and keeps showing it.
   */
  mergeStateLater?: { afterReads: number; state: string } | undefined;
  /**
   * Workflow runs GitHub starts for the head an accepted update makes (their `headSha` is that head): each is listed by
   * `GET .../actions/runs?head_sha=` only after `updateRunsDelayReads` such listings (0 when absent) have found none.
   */
  updateRuns?: Omit<FakeWorkflowRun, "headSha">[];
  updateRunsDelayReads?: number;
  /** The author pushes again just as those runs start: the pull request's head moves on from the update's head. */
  updateRunsThenPush?: boolean;
  /**
   * How `PUT .../merge` answers: `merge` (the default) squash-merges (200, sets `merged`, records the request in
   * `FakeGitHub.merges`); `notmergeable` is a 405; `moved` a 409 (the head moved after the read); `forbidden` a 403.
   */
  mergeResult?: "merge" | "notmergeable" | "moved" | "forbidden";
  /**
   * How GraphQL's `enqueuePullRequest` answers on a base with a merge queue: `enqueue` (the default) adds the pull request, as the
   * token's account; `forbidden` is a FORBIDDEN error, `unprocessable` GitHub's refusal of one that does not meet the requirements,
   * `moved` that of a head pushed just before the write (the head moves too).
   */
  enqueueResult?: "enqueue" | "forbidden" | "unprocessable" | "moved";
}

/** A pull request in a base branch's merge queue; its position is its place in the list. */
export interface FakeQueueEntry {
  number: number;
  state: "QUEUED" | "AWAITING_CHECKS" | "MERGEABLE" | "UNMERGEABLE" | "LOCKED";
  enqueuedAt: string;
  enqueuer: string;
  /** The pull request's head when it was added, which is the one GitHub tests and merges whatever is pushed after. */
  head: string;
  /** The queue's own commit (the `head_sha` of its `merge_group` workflow runs). */
  groupSha: string;
}

/** A pull request's queue event, as its timeline has it. */
export interface FakeQueueEvent {
  id: string;
  event: "added" | "removed";
  createdAt: string;
  actor: string;
  /** Of a removal: GitHub's reason (`merged`, `failed_checks`, `merge_conflict`, `manual`, ...). */
  reason?: string;
  beforeCommit?: string | null;
}

/** A repository as `GET /repos/:owner/:repo` and its branches answer. */
export interface FakeRepository {
  /** `owner/name`. */
  fullName: string;
  /** "main" when absent. */
  defaultBranch?: string;
  /** Branch names `GET /repos/:o/:r/branches/:b` reports as protected. */
  protectedBranches?: string[];
}

export interface FakePullFile {
  filename: string;
  status?: "added" | "modified" | "removed" | "renamed";
  previousFilename?: string;
  additions: number;
  deletions: number;
  /** Absent, as GitHub omits it for a diff too large to render or a binary file. */
  patch?: string;
  /** Its mode at the head, as the trees of a compared commit show it; 0o100644 when absent. */
  mode?: number;
  /** Its mode at the merge base; 0o100644 when absent. */
  previousMode?: number;
}

export interface FakeCommit {
  sha: string;
  parents?: string[];
  message: string;
  author?: string;
  committedDate?: string;
  /** The author's date; the committed date when absent. */
  authoredDate?: string;
  /** The account that committed it; the author when absent. */
  committer?: string;
}

export interface FakeReviewComment {
  id: number;
  path: string;
  /** null when the commented line is gone from the head. */
  line?: number | null;
  originalLine?: number;
  side?: "LEFT" | "RIGHT";
  startLine?: number;
  commitId?: string;
  inReplyTo?: number;
  body: string;
  user?: string;
  /** "2026-09-05T00:00:00Z" when absent. */
  createdAt?: string;
  /** The review it was posted with; 1 when absent. */
  reviewId?: number;
}

export interface FakeThread {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string;
  line?: number | null;
  comments: { id: number; author: string; body: string; createdAt?: string; /** The review a reply was posted with; one of its own when absent. */ reviewId?: number }[];
  /** The review its first comment was posted with; 1 when absent. */
  reviewId?: number;
}

export interface FakeCheckRun {
  id?: number;
  name: string;
  status: "queued" | "in_progress" | "completed";
  conclusion?: "success" | "failure" | "neutral" | "cancelled" | "skipped" | "timed_out" | null;
  detailsUrl?: string;
}

export interface FakeReview {
  id: number;
  user?: string;
  /** The reviewer's `author_association` (default CONTRIBUTOR). */
  association?: string;
  body: string;
  state: "CHANGES_REQUESTED" | "COMMENTED" | "APPROVED" | "DISMISSED";
  commitId: string;
  /** "2026-09-04T00:00:00Z" when absent. */
  submittedAt?: string;
  comments: { path: string; line: number; side?: string; body: string }[];
}

export interface FakeMilestone {
  number: number;
  title: string;
  state: "open" | "closed";
  /** Due date (GraphQL `dueOn`, REST `due_on`); none when absent. */
  dueOn?: string | null;
}

export interface FakeFile {
  /** `owner/name`; any repository when absent. */
  repo?: string;
  path: string;
  /** The ref the file exists at; every ref when absent. A request without a ref reads "main". */
  ref?: string;
  content: string | Buffer;
  /** A symbolic link, as the version reads (GraphQL) show it. */
  symlink?: boolean;
  /** Report this size instead of the real one, as GitHub does for a file too large to return inline. */
  size?: number;
}

/** A commit of a branch, as `GET /repos/:o/:r/commits?sha=&path=&since=` lists it (newest first, as seeded). */
export interface FakeBranchCommit {
  sha: string;
  /** The branch it is on; "main" when absent. */
  ref?: string;
  /** Files it touches. */
  paths: string[];
  /** Committer date (ISO 8601). */
  date: string;
  message?: string;
}

/** A workflow run, as `GET /repos/:o/:r/actions/runs` and `/actions/runs/:id` answer it; `approve` moves one waiting for approval to `queued`. */
export interface FakeWorkflowRun {
  id: number;
  name: string;
  /** `pull_request` when absent. */
  event?: string;
  /** `completed` when absent. */
  status?: string;
  /** `action_required` (waiting for a maintainer's approval) when absent. */
  conclusion?: string | null;
  path: string;
  headSha: string;
  runAttempt?: number;
  /** Creation time; "2026-09-01T00:00:00Z" when absent. */
  createdAt?: string;
  updatedAt?: string;
  /** The run's head branch; `main` when absent. */
  branch?: string;
  /** Login of the account the run is for; `octocat` when absent. */
  actor?: string;
  /** Pull requests the run belongs to. */
  pullNumbers?: number[];
  /** Its check suite; the n-th suite of a pull request's head is 7000 + n. */
  checkSuiteId?: number;
  /** The reusable workflows it calls, each with the commit it was taken from (`referenced_workflows`). */
  referencedWorkflows?: { path: string; sha: string; ref?: string }[];
  /**
   * How `POST .../approve` answers: `approve` (the default) approves it; `forbidden` is a 403 with nothing applied;
   * `raced` is a 403 because somebody approved it just before (the run no longer waits).
   */
  approve?: "approve" | "forbidden" | "raced";
}

/** A job of a workflow run, as `GET .../actions/runs/:id/jobs` and `.../attempts/:n/jobs` answer it. */
export interface FakeJob {
  id: number;
  runId: number;
  /** 1 when absent. */
  attempt?: number;
  name: string;
  /** `completed` when absent. */
  status?: string;
  conclusion?: string | null;
  startedAt?: string;
  completedAt?: string;
  runnerName?: string;
  steps?: { number: number; name: string; conclusion?: string | null }[];
}

export interface FakeRequest {
  method: string;
  path: string;
  authorization: string | undefined;
}

/** A Git Data repository of the fake: blobs, trees (path to blob id) and commits, and the head of each branch. */
export interface FakeGitRepo {
  branches: Map<string, string>;
  commits: Map<string, { tree: string; parents: string[]; message: string }>;
  trees: Map<string, Map<string, string>>;
  blobs: Map<string, Buffer>;
  /** The head commit's files, path to text. */
  files(branch?: string): Record<string, string>;
}

export interface FakeGitHub {
  baseUrl: string;
  requests: FakeRequest[];
  issues: FakeIssue[];
  comments: Map<number, FakeComment[]>;
  /** Per issue number, served at `/issues/:n/timeline`. */
  timeline: Map<number, FakeTimelineEvent[]>;
  /** Per issue number, served through GraphQL's `closedByPullRequestsReferences`. */
  closingPulls: Map<number, FakeClosingPull[]>;
  pulls: FakePull[];
  reviews: Map<number, FakeReview[]>;
  /**
   * Git Data repositories (`/git/ref|commits|trees|blobs|refs`), by lower-case `owner/repo`; created with `reportRepo`.
   * The reports repository the `publish-report` executor writes to: one branch, its commits and trees in memory.
   */
  gitRepos: Map<string, FakeGitRepo>;
  /** Creates a Git Data repository with an initial commit holding `files` (path to text) on `main`. */
  reportRepo(fullName: string, files?: Record<string, string>): FakeGitRepo;
  /** The squash merges `PUT .../merge` accepted. */
  merges: { number: number; method: string; sha: string; title: string; message: string }[];
  /** The merge queue of each base branch that has one, its entries from the front. A base with one refuses `PUT .../merge` (405). */
  mergeQueues: Map<string, FakeQueueEntry[]>;
  /** Per pull request number: its additions to and removals from the queue, oldest first. */
  queueEvents: Map<number, FakeQueueEvent[]>;
  /** The additions `enqueuePullRequest` accepted. */
  enqueues: { number: number; head: string; enqueuer: string }[];
  /** Adds a pull request to its base's queue at its current head, as a person (`by`) or the token's account does. */
  queueAdd(number: number, by?: string): FakeQueueEntry;
  /**
   * Takes a pull request out of the queue with GitHub's `reason`; `merged` merges it at the head that was queued. `by` is who did it
   * (GitHub's queue account when absent); `beforeCommit` the queue's commit, the entry's when absent (GitHub has none for a conflict).
   */
  queueRemove(number: number, reason: string, options?: { by?: string; beforeCommit?: string | null }): FakeQueueEvent;
  /** A force push to a pull request's branch. As on GitHub, an entry in the merge queue stays, with the head it was added at. */
  pushHead(number: number, sha: string): void;
  /** Per pull request number. */
  pullFiles: Map<number, FakePullFile[]>;
  pullCommits: Map<number, FakeCommit[]>;
  /** Per head commit: the files `GET /compare/<base>...<sha>` lists (the change from the merge base to that commit); a commit not listed answers with the files of key "*", else none. */
  compareFiles: Map<string, FakePullFile[]>;
  /** Per head commit: the merge base `GET /compare/<base>...<sha>` names; the root of every history when absent. */
  mergeBases: Map<string, string>;
  /** The branches' updates and commits, served at `/activity` and through GraphQL's `object(expression:)`. */
  history: FakeHistory;
  reviewComments: Map<number, FakeReviewComment[]>;
  /** Served through GraphQL, which the fake answers at `/graphql`. */
  reviewThreads: Map<number, FakeThread[]>;
  /** Per commit sha. */
  checkRuns: Map<string, FakeCheckRun[]>;
  labels: string[];
  milestones: FakeMilestone[];
  files: FakeFile[];
  /** Repositories `GET /repos/:o/:r` describes; any other answers with default branch main and no protected branch. */
  repositories: FakeRepository[];
  /** Branch commits, served at `/commits` (filtered by `sha`, `path` and `since`). */
  branchCommits: FakeBranchCommit[];
  /** Workflow runs, served at `/actions/runs` (filtered by `head_sha`), `/actions/runs/:id` and `/actions/runs/:id/approve`. */
  workflowRuns: FakeWorkflowRun[];
  /** Jobs, served at `/actions/runs/:id/jobs` (the latest attempt's, or every attempt's with `filter=all`) and `/actions/runs/:id/attempts/:n/jobs`. */
  jobs: FakeJob[];
  /** Job logs by job id, served at `/actions/jobs/:id/logs` through a 302 to the fake's own storage path; `"expired"` answers 410, a job with none 404. */
  jobLogs: Map<number, string | "expired">;
  /** Called with each request before the fake answers it: a test moves the fake's state along with something the fake cannot see (a git push). */
  onRequest?: (request: FakeRequest) => void;
  /** The login of the token's account when it is not `FAKE_VIEWER`: `GET /user` names it and the reviews it submits are its own. A pull request it wrote still cannot be approved by it (`FAKE_VIEWER` is the author the fake refuses). */
  viewer?: string;
  /** Answer the next N requests with a primary rate-limit 403. */
  rateLimitNext(count: number, resetInSeconds: number): void;
  /** Answer the next N GraphQL requests with a GraphQL error (no data), as GitHub does when a query fails. */
  graphqlErrorNext(count: number): void;
  /**
   * Answer the next request with this method and path (`url.pathname`) with `status` and nothing applied: a refusal
   * (403, 422) or a server error (5xx). Each call refuses one request; `times` repeats it.
   */
  refuseNext(method: string, path: string, status: number, message?: string, times?: number): void;
  /** Apply the next request with this method and path, then answer it with a body that is not JSON. */
  garbleNext(method: string, path: string): void;
  /** Apply the next write, then drop the connection before responding. */
  dropAfterNextWrite(): void;
  /** Apply the next write and never respond (the caller dies mid-request). */
  hangAfterNextWrite(): void;
  close(): Promise<void>;
}

/** The commit every history starts from. */
const ROOT = "m".repeat(40);
/** Login the fake treats as the token's user; it cannot review its own pull requests. */
export const FAKE_VIEWER = "graphloom-bot";

/** Minimal GitHub REST stand-in for repeatable pagination, rate-limit, and crash tests. */
export async function startFakeGitHub(
  seed: {
    issues?: FakeIssue[];
    pulls?: FakePull[];
    labels?: string[];
    milestones?: FakeMilestone[];
    files?: FakeFile[];
    repositories?: FakeRepository[];
    workflowRuns?: FakeWorkflowRun[];
    branchCommits?: FakeBranchCommit[];
    /** When each version of a branch landed, oldest first; a branch with none has had one head since long ago. */
    refUpdates?: FakeRefUpdate[];
    jobs?: FakeJob[];
    jobLogs?: Record<number, string | "expired">;
    /** Base branches with a merge queue. */
    mergeQueues?: string[];
  } = {},
): Promise<FakeGitHub> {
  const branchCommits = [...(seed.branchCommits ?? [])];
  const workflowRuns = [...(seed.workflowRuns ?? [])];
  const jobs = [...(seed.jobs ?? [])];
  const jobLogs = new Map<number, string | "expired">(Object.entries(seed.jobLogs ?? {}).map(([k, v]) => [Number(k), v]));
  const pendingRuns: Array<{ head: string; runs: FakeWorkflowRun[]; reads: number; pull: FakePull }> = [];
  const repositories = [...(seed.repositories ?? [])];
  const issues = [...(seed.issues ?? [])];
  const pulls = [...(seed.pulls ?? [])];
  const labels = [...(seed.labels ?? [])];
  const milestones = [...(seed.milestones ?? [])];
  const files = [...(seed.files ?? [])];
  const history = createFakeHistory(files, () => pulls.map((p) => p.base), seed.refUpdates);
  const mergeBases = new Map<string, string>();
  const comments = new Map<number, FakeComment[]>();
  const timeline = new Map<number, FakeTimelineEvent[]>();
  const closingPulls = new Map<number, FakeClosingPull[]>();
  const reviews = new Map<number, FakeReview[]>();
  const merges: { number: number; method: string; sha: string; title: string; message: string }[] = [];
  const mergeQueues = new Map<string, FakeQueueEntry[]>((seed.mergeQueues ?? []).map((base) => [base, []]));
  const queueEvents = new Map<number, FakeQueueEvent[]>();
  const enqueues: { number: number; head: string; enqueuer: string }[] = [];
  /** Per pull request number: the force pushes to its branch, oldest first. */
  const headPushes = new Map<number, { sha: string; before: string; createdAt: string }[]>();
  let queueSeq = 0;
  const gitRepos = new Map<string, FakeGitRepo>();
  let gitSeq = 0;
  const gitId = (kind: string): string => `${kind}${String(++gitSeq).padStart(39 - kind.length, "0")}`;
  function blobId(content: Buffer): string {
    return createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
  }
  function makeGitRepo(files: Record<string, string> = {}): FakeGitRepo {
    const repoState: FakeGitRepo = {
      branches: new Map(),
      commits: new Map(),
      trees: new Map(),
      blobs: new Map(),
      files(branch = "main") {
        const head = repoState.branches.get(branch);
        const tree = head === undefined ? undefined : repoState.trees.get(repoState.commits.get(head)!.tree);
        return Object.fromEntries([...(tree ?? new Map<string, string>())].map(([path, id]) => [path, repoState.blobs.get(id)!.toString("utf8")]));
      },
    };
    const entries = new Map<string, string>();
    for (const [path, text] of Object.entries(files)) {
      const buf = Buffer.from(text, "utf8");
      const id = blobId(buf);
      repoState.blobs.set(id, buf);
      entries.set(path, id);
    }
    const treeId = gitId("t");
    repoState.trees.set(treeId, entries);
    const commitId = gitId("c");
    repoState.commits.set(commitId, { tree: treeId, parents: [], message: "initial" });
    repoState.branches.set("main", commitId);
    return repoState;
  }
  function gitData(res: ServerResponse, req: IncomingMessage, url: URL, owner: string, repo: string, rest: string[], method: string, body: unknown): void {
    const state = gitRepos.get(`${owner}/${repo}`.toLowerCase());
    if (state === undefined) return send(res, 404, { message: "Not Found" });
    const [kind, ...tail] = rest;
    const b = (body ?? {}) as Record<string, unknown>;
    if (kind === "ref" && method === "GET" && tail[0] === "heads") {
      const sha = state.branches.get(tail.slice(1).join("/"));
      return sha === undefined ? send(res, 404, { message: "Not Found" }) : send(res, 200, { ref: `refs/heads/${tail.slice(1).join("/")}`, object: { sha, type: "commit" } });
    }
    if (kind === "commits" && method === "GET" && tail[0] !== undefined) {
      const c = state.commits.get(tail[0]);
      return c === undefined ? send(res, 404, { message: "Not Found" }) : send(res, 200, { sha: tail[0], tree: { sha: c.tree }, parents: c.parents.map((sha) => ({ sha })) });
    }
    if (kind === "trees" && method === "GET" && tail[0] !== undefined) {
      const t = state.trees.get(tail[0]);
      return t === undefined ? send(res, 404, { message: "Not Found" }) : send(res, 200, { sha: tail[0], truncated: false, tree: [...t].map(([path, sha]) => ({ path, mode: "100644", type: "blob", sha })) });
    }
    if (kind === "blobs" && method === "GET" && tail[0] !== undefined) {
      const blob = state.blobs.get(tail[0]);
      return blob === undefined ? send(res, 404, { message: "Not Found" }) : send(res, 200, { sha: tail[0], encoding: "base64", content: blob.toString("base64"), size: blob.length });
    }
    if (kind === "blobs" && method === "POST") {
      const buf = Buffer.from(String(b.content ?? ""), b.encoding === "base64" ? "base64" : "utf8");
      const id = blobId(buf);
      state.blobs.set(id, buf);
      if (interruptWrite(req)) return;
      return send(res, 201, { sha: id });
    }
    if (kind === "trees" && method === "POST") {
      const base = state.trees.get(String(b.base_tree ?? ""));
      const next = new Map(base ?? []);
      for (const e of (b.tree as Array<{ path: string; sha: string | null }> | undefined) ?? []) {
        if (e.sha === null) next.delete(e.path);
        else if (!state.blobs.has(e.sha)) return send(res, 422, { message: "GitRPC::BadObjectState" });
        else next.set(e.path, e.sha);
      }
      const id = gitId("t");
      state.trees.set(id, next);
      if (interruptWrite(req)) return;
      return send(res, 201, { sha: id });
    }
    if (kind === "commits" && method === "POST") {
      if (!state.trees.has(String(b.tree ?? ""))) return send(res, 422, { message: "Tree SHA does not exist" });
      const id = gitId("c");
      state.commits.set(id, { tree: String(b.tree), parents: (b.parents as string[] | undefined) ?? [], message: String(b.message ?? "") });
      if (interruptWrite(req)) return;
      return send(res, 201, { sha: id });
    }
    if (kind === "refs" && method === "PATCH" && tail[0] === "heads") {
      const name = tail.slice(1).join("/");
      const current = state.branches.get(name);
      const next = String(b.sha ?? "");
      if (current === undefined) return send(res, 422, { message: "Reference does not exist" });
      const commit = state.commits.get(next);
      if (commit === undefined) return send(res, 422, { message: "Object does not exist" });
      if (b.force !== true && commit.parents[0] !== current) return send(res, 422, { message: "Update is not a fast forward" });
      state.branches.set(name, next);
      if (interruptWrite(req)) return;
      return send(res, 200, { ref: `refs/heads/${name}`, object: { sha: next, type: "commit" } });
    }
    void url;
    return send(res, 404, { message: "Not Found" });
  }
  const pullFiles = new Map<number, FakePullFile[]>();
  const pullCommits = new Map<number, FakeCommit[]>();
  const compareFiles = new Map<string, FakePullFile[]>();
  const reviewComments = new Map<number, FakeReviewComment[]>();
  const reviewThreads = new Map<number, FakeThread[]>();
  const checkRuns = new Map<string, FakeCheckRun[]>();
  /** Per commit, the commits its history holds that the fake made (an update's new head holds the old one). */
  const ancestors = new Map<string, Set<string>>();
  /** Per pull request number, an accepted update not yet visible: the new head and the reads left before it shows. */
  const pendingUpdates = new Map<number, { head: string; reads: number }>();
  /** An object of the history; the directories of a compared commit also hold the files its compare lists, and those of a merge base the files as they were. */
  const objectAt = (expression: string): Record<string, unknown> | null => {
    const object = history.object(expression);
    const [, sha = "", dir = ""] = /^([0-9a-z]{40}):(.*)$/.exec(expression) ?? [];
    const isBase = sha === ROOT || [...mergeBases.values()].includes(sha) || pulls.some((p) => history.contains(p.base, sha));
    const files = isBase
      ? [...compareFiles.values()].flat().flatMap((f) => (f.status === "added" ? [] : [{ path: f.previousFilename ?? f.filename, mode: f.previousMode }]))
      : (compareFiles.get(sha) ?? compareFiles.get("*") ?? []).flatMap((f) => (f.status === "removed" ? [] : [{ path: f.filename, mode: f.mode }]));
    const here = files.filter((f) => f.path.split("/").slice(0, -1).join("/") === dir);
    if (sha === "" || here.length === 0 || (object !== null && object.__typename !== "Tree")) return object;
    const names = new Map(((object?.entries as Array<{ name: string }> | undefined) ?? []).map((e) => [e.name, e]));
    for (const f of here) {
      const name = f.path.split("/").at(-1)!;
      names.set(name, { ...(names.get(name) ?? { type: "blob", oid: "0".repeat(40) }), name, ...(f.mode !== undefined || !names.has(name) ? { mode: f.mode ?? 0o100644 } : {}) } as { name: string });
    }
    return { __typename: "Tree", oid: "0".repeat(40), ...object, entries: [...names.values()] };
  };
  const requests: FakeRequest[] = [];
  let rateLimited = 0;
  let graphqlErrors = 0;
  const refusals: Array<{ method: string; path: string; status: number; message: string }> = [];
  const garbles: Array<{ method: string; path: string }> = [];
  let resetIn = 60;
  let dropNextWrite = false;
  let hangNextWrite = false;
  let nextId = 1000;
  let clock = Date.parse("2026-09-02T00:00:00Z");

  function touch(): string {
    clock += 1000;
    return new Date(clock).toISOString().replace(".000Z", "Z");
  }

  /** True when the write was applied but the response must not be sent. */
  function interruptWrite(req: IncomingMessage): boolean {
    if (hangNextWrite) {
      hangNextWrite = false;
      return true;
    }
    if (dropNextWrite) {
      dropNextWrite = false;
      req.socket.destroy();
      return true;
    }
    return false;
  }

  /** Issues and pull requests share numbers and the issues endpoints, as on GitHub. */
  function issueLike(n: number): FakeIssue | FakePull | undefined {
    return issues.find((i) => i.number === n) ?? pulls.find((p) => p.number === n);
  }

  /** GitHub's "Update branch": refused, or accepted with the new head shown after the pull request's `updateDelayReads` reads. */
  function updateBranch(pull: FakePull, expected: string): { status: number; message: string } {
    if (pull.state !== "open") return { status: 422, message: "Pull request is not open" };
    if ((pull.headSha ?? "abc123") !== expected) return { status: 422, message: "expected head sha didn't match current head ref." };
    if (pull.updateBranch === "conflict") return { status: 422, message: "merge conflict between base and head" };
    if (pull.updateBranch === "mismatch") {
      pull.headSha = createHash("sha1").update(`pushed ${expected}`).digest("hex");
      return { status: 422, message: "expected head sha didn't match current head ref." };
    }
    if (pull.updateBranch === "forbidden") return { status: 403, message: "Resource not accessible by integration" };
    if (pull.updateBranch === "stay") return { status: 202, message: "Updating pull request branch." };
    const old = pull.headSha ?? "abc123";
    const head = createHash("sha1").update(`update ${old} ${pull.base}`).digest("hex");
    ancestors.set(head, new Set([old, ...(ancestors.get(old) ?? [])]));
    history.commits.set(head, { parents: [old, history.headOf(pull.base)] });
    const delay = pull.updateDelayReads ?? 0;
    if (pull.updateRuns !== undefined) pendingRuns.push({ head, runs: pull.updateRuns.map((r) => ({ ...r, headSha: head })), reads: pull.updateRunsDelayReads ?? 0, pull });
    if (delay > 0) pendingUpdates.set(pull.number, { head, reads: delay });
    else { pull.headSha = head; pull.behindBy = 0; }
    pull.updatedAt = touch();
    suitesOfNewHead(pull, pull.updatedAt);
    if (pull.dismissStaleApprovals === true) {
      const stale = (reviews.get(pull.number) ?? []).filter((r) => r.state === "APPROVED");
      for (const r of stale) r.state = "DISMISSED";
      timeline.set(pull.number, [...(timeline.get(pull.number) ?? []), ...stale.map((r) => ({ event: "review_dismissed", created_at: pull.updatedAt, actor: { login: "github-actions" }, dismissed_review: { review_id: r.id, state: "approved", dismissal_commit_id: head } }))]);
    }
    return { status: 202, message: "Updating pull request branch." };
  }

  /** GitHub's test merge of an open pull request that merges: a commit whose parents are the base's head and the head. */
  function testMergeOf(pull: FakePull): string | null {
    if (pull.testMerge !== undefined) return pull.testMerge;
    if (pull.state !== "open" || pull.merged === true || pull.mergeable !== "MERGEABLE") return null;
    const parents = [history.headOf(pull.base), pull.headSha ?? "abc123"];
    const sha = createHash("sha1").update(`test merge ${parents.join(" ")}`).digest("hex");
    history.commits.set(sha, { parents });
    return sha;
  }

  /** GitHub starts the checks of a new head anew: the pull request's suites, whatever they say, are now that head's. */
  function suitesOfNewHead(pull: FakePull, createdAt: string): void {
    if (pull.checkSuites !== undefined) pull.checkSuites = pull.checkSuites.map((s) => ({ ...s, createdAt }));
  }

  function pullNumbered(number: number): FakePull {
    const pull = pulls.find((p) => p.number === number);
    if (pull === undefined) throw new Error(`the fake has no pull request #${number}`);
    return pull;
  }

  function queueEvent(number: number, event: Omit<FakeQueueEvent, "id">): FakeQueueEvent {
    const added: FakeQueueEvent = { id: `${event.event === "added" ? "ATMQE" : "RFMQE"}_${++queueSeq}`, ...event };
    queueEvents.set(number, [...(queueEvents.get(number) ?? []), added]);
    return added;
  }

  function queueAdd(number: number, by: string = fake.viewer ?? FAKE_VIEWER): FakeQueueEntry {
    const pull = pullNumbered(number);
    const queue = mergeQueues.get(pull.base);
    if (queue === undefined) throw new Error(`the fake's ${pull.base} has no merge queue`);
    if (queue.some((e) => e.number === number)) throw new Error(`#${number} is already in the merge queue`);
    const head = pull.headSha ?? "abc123";
    const enqueuedAt = touch();
    const entry: FakeQueueEntry = { number, state: "AWAITING_CHECKS", enqueuedAt, enqueuer: by, head, groupSha: createHash("sha1").update(`group ${number} ${head} ${enqueuedAt}`).digest("hex") };
    queue.push(entry);
    queueEvent(number, { event: "added", createdAt: enqueuedAt, actor: by });
    return entry;
  }

  function queueRemove(number: number, reason: string, options: { by?: string; beforeCommit?: string | null } = {}): FakeQueueEvent {
    const pull = pullNumbered(number);
    const queue = mergeQueues.get(pull.base) ?? [];
    const at = queue.findIndex((e) => e.number === number);
    if (at < 0) throw new Error(`#${number} is not in the merge queue`);
    const [entry] = queue.splice(at, 1);
    if (reason === "merged") {
      pull.merged = true;
      pull.state = "closed";
    }
    return queueEvent(number, { event: "removed", createdAt: touch(), actor: options.by ?? "github-merge-queue", reason, beforeCommit: options.beforeCommit !== undefined ? options.beforeCommit : reason === "merge_conflict" ? null : entry!.groupSha });
  }

  function pushHead(number: number, sha: string): void {
    const pull = pullNumbered(number);
    const createdAt = touch();
    const before = pull.headSha ?? "abc123";
    pull.headSha = sha;
    pull.updatedAt = createdAt;
    suitesOfNewHead(pull, createdAt);
    headPushes.set(number, [...(headPushes.get(number) ?? []), { sha, before, createdAt }]);
  }

  /** GraphQL's `enqueuePullRequest`: the entry, or the error GitHub answers with. */
  function enqueue(pull: FakePull | undefined, expected: string): FakeQueueEntry | { type: string; message: string } {
    if (pull === undefined) return { type: "NOT_FOUND", message: "Could not resolve to a node" };
    if (pull.enqueueResult === "forbidden") return { type: "FORBIDDEN", message: "Resource not accessible by personal access token" };
    if (pull.enqueueResult === "moved") pushHead(pull.number, createHash("sha1").update(`pushed ${expected}`).digest("hex"));
    const queue = mergeQueues.get(pull.base);
    const refusal =
      queue === undefined ? "Merge queue is not enabled for this branch"
        : pull.state !== "open" ? "Pull request is not open"
          : queue.some((e) => e.number === pull.number) ? "Pull request is already in the merge queue"
            : (pull.headSha ?? "abc123") !== expected ? "Head sha didn't match the expected head sha"
              : pull.enqueueResult === "unprocessable" || pull.draft === true ? "Pull request does not meet the requirements to be added to the merge queue"
                : undefined;
    if (refusal !== undefined) return { type: "UNPROCESSABLE", message: refusal };
    const entry = queueAdd(pull.number);
    enqueues.push({ number: pull.number, head: entry.head, enqueuer: entry.enqueuer });
    return entry;
  }

  const queueEntryOf = (p: FakePull): Record<string, unknown> | null => {
    const queue = mergeQueues.get(p.base) ?? [];
    const at = queue.findIndex((e) => e.number === p.number);
    return at < 0 ? null : rawQueueEntry(queue[at]!, at);
  };

  /** The queue fields of one pull request (list-queue-history, and enqueue-pull-request's reads), its newest 100 events before `before`. */
  const actorOf = (login: string): { login: string } => ({ login });
  /** The comments and reviews of a pull request as the listing's `authorActivity` reads them. */
  const said = (p: FakePull): Record<string, unknown> => {
    const { comments: conversation, reviews: own } = rawActivity(p) as { comments: unknown; reviews: unknown };
    return { comments: conversation, ownReviews: own };
  };
  /** A pull request as `list-pull-activity` reads it: a reply in a thread is a review of its own too, with an empty body, as GitHub has it. */
  function rawActivity(p: FakePull): Record<string, unknown> {
    const head = p.headSha ?? "abc123";
    const flat = reviewComments.get(p.number) ?? [];
    const threads: FakeThread[] = reviewThreads.get(p.number) ?? flat.filter((c) => c.inReplyTo === undefined).map((root) => ({
      id: `T${root.id}`, isResolved: false, isOutdated: false, path: root.path, reviewId: root.reviewId ?? 1,
      comments: [root, ...flat.filter((c) => c.inReplyTo === root.id)].map((c) => ({ id: c.id, author: c.user ?? FAKE_VIEWER, body: c.body, ...(c.createdAt !== undefined ? { createdAt: c.createdAt } : {}), ...(c.reviewId !== undefined ? { reviewId: c.reviewId } : {}) })),
    }));
    const replyReview = (c: FakeThread["comments"][number]): number => c.reviewId ?? 9_000_000 + c.id;
    const comment = (c: FakeThread["comments"][number], reviewId: number) => ({ databaseId: c.id, createdAt: c.createdAt ?? "2026-09-05T00:00:00Z", author: actorOf(c.author), body: c.body, pullRequestReview: { databaseId: reviewId } });
    const replies = threads.flatMap((t) => t.comments.slice(1)).map((c) => ({ databaseId: replyReview(c), state: "COMMENTED", submittedAt: c.createdAt ?? "2026-09-05T00:00:00Z", authorAssociation: "CONTRIBUTOR", author: actorOf(c.author), commit: { oid: head }, body: "" }));
    const posted = (reviews.get(p.number) ?? []).map((r) => ({ databaseId: r.id, state: r.state, submittedAt: r.submittedAt ?? "2026-09-04T00:00:00Z", authorAssociation: r.association ?? "CONTRIBUTOR", author: actorOf(r.user ?? FAKE_VIEWER), commit: { oid: r.commitId }, body: r.body }));
    return {
      number: p.number,
      headRefOid: head,
      // An app's REST login ends in `[bot]`, which GraphQL leaves out.
      author: { __typename: (p.author ?? "").endsWith("[bot]") ? "Bot" : "User", ...actorOf((p.author ?? "octo").replace(/\[bot\]$/, "")) },
      timelineItems: { nodes: (p.labeled ?? []).map((e) => ({ createdAt: e.at, label: { name: e.label } })) },
      reviews: { nodes: [...posted, ...replies].sort((a, b) => Date.parse(a.submittedAt) - Date.parse(b.submittedAt)) },
      comments: { nodes: (comments.get(p.number) ?? []).map((c) => ({ databaseId: c.id, createdAt: c.createdAt ?? "2026-09-03T00:00:00Z", author: actorOf(c.author ?? FAKE_VIEWER), body: c.body })) },
      reviewThreads: { nodes: threads.map((t) => ({ first: { nodes: t.comments.slice(0, 1).map((c) => ({ databaseId: c.id, pullRequestReview: { databaseId: t.reviewId ?? 1 } })) }, newest: { nodes: t.comments.map((c, i) => comment(c, i === 0 ? t.reviewId ?? 1 : replyReview(c))).slice(-20) } })) },
      commits: { nodes: (pullCommits.get(p.number) ?? []).slice(-15).map((c) => ({ commit: { oid: c.sha, authoredDate: c.authoredDate ?? c.committedDate ?? "2026-09-01T00:00:00Z", committedDate: c.committedDate ?? "2026-09-01T00:00:00Z", author: { user: actorOf(c.author ?? "octo") }, committer: { user: actorOf(c.committer ?? c.author ?? "octo") } } })) },
    };
  }

  function rawQueuePull(p: FakePull, before?: unknown): Record<string, unknown> {
    const at = p.createdAt ?? "2026-09-01T00:00:00Z";
    const events = [
      ...(queueEvents.get(p.number) ?? []).map((e) =>
        e.event === "added"
          ? { __typename: "AddedToMergeQueueEvent", id: e.id, createdAt: e.createdAt, actor: { login: e.actor } }
          : { __typename: "RemovedFromMergeQueueEvent", id: e.id, createdAt: e.createdAt, reason: e.reason ?? null, actor: { login: e.actor }, beforeCommit: e.beforeCommit === null || e.beforeCommit === undefined ? null : { oid: e.beforeCommit } },
      ),
      ...(headPushes.get(p.number) ?? []).map((h) => ({ __typename: "HeadRefForcePushedEvent", createdAt: h.createdAt, beforeCommit: { oid: h.before }, afterCommit: { oid: h.sha } })),
    ].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    const end = typeof before === "string" ? indexOf(before) : events.length;
    const start = Math.max(0, end - 100);
    return {
      id: `PR_${p.number}`,
      number: p.number,
      state: p.merged === true ? "MERGED" : p.state.toUpperCase(),
      isDraft: p.draft ?? false,
      headRefOid: p.headSha ?? "abc123",
      headRefName: p.head.split(":").at(-1),
      baseRefName: p.base,
      mergeCommit: p.merged === true ? { oid: `m${String(p.number).padStart(39, "0")}` } : null,
      isMergeQueueEnabled: mergeQueues.has(p.base),
      mergeQueueEntry: queueEntryOf(p),
      commits: { nodes: [{ commit: { oid: p.headSha ?? "abc123", checkSuites: { nodes: (p.checkSuites ?? []).map((c) => ({ createdAt: c.createdAt ?? at, branch: c.branch === undefined ? null : { name: c.branch } })) } } }] },
      timelineItems: { pageInfo: { hasPreviousPage: start > 0, startCursor: cursorOf(start) }, nodes: events.slice(start, end) },
    };
  }

  /** A read of the pull request: an accepted update shows once its reads are spent. */
  function readPull(pull: FakePull): void {
    const later = pull.mergeStateLater;
    if (later !== undefined) {
      if (later.afterReads > 0) later.afterReads -= 1;
      else { pull.mergeState = later.state; pull.mergeStateLater = undefined; }
    }
    const pending = pendingUpdates.get(pull.number);
    if (pending === undefined) return;
    if (pending.reads > 0) { pending.reads -= 1; return; }
    pendingUpdates.delete(pull.number);
    pull.headSha = pending.head;
    pull.behindBy = 0;
  }

  const server = createServer((req, res) => {
    void handle(req, res).catch((err: unknown) => {
      send(res, 500, { message: err instanceof Error ? err.message : String(err) });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", baseUrl);
    const method = req.method ?? "GET";
    requests.push({
      method,
      path: `${url.pathname}${url.search}`,
      authorization: req.headers.authorization,
    });
    const body = method === "POST" || method === "PATCH" || method === "PUT" ? await readJson(req) : undefined;
    fake.onRequest?.(requests[requests.length - 1]!);

    if (rateLimited > 0) {
      rateLimited -= 1;
      res.setHeader("x-ratelimit-limit", "60");
      res.setHeader("x-ratelimit-remaining", "0");
      res.setHeader("x-ratelimit-reset", String(Math.floor(Date.now() / 1000) + resetIn));
      send(res, 403, { message: "API rate limit exceeded" });
      return;
    }
    res.setHeader("x-ratelimit-limit", "5000");
    res.setHeader("x-ratelimit-remaining", "4999");
    res.setHeader("x-ratelimit-reset", String(Math.floor(Date.now() / 1000) + 3600));
    const refused = refusals.findIndex((r) => r.method === method && r.path === url.pathname);
    if (refused >= 0) {
      const [r] = refusals.splice(refused, 1);
      send(res, r!.status, { message: r!.message });
      return;
    }
    const garbled = garbles.findIndex((g) => g.method === method && g.path === url.pathname);
    if (garbled >= 0) {
      garbles.splice(garbled, 1);
      const end = res.end.bind(res);
      res.end = (() => end('{"truncated')) as unknown as typeof res.end;
    }

    if (url.pathname === "/graphql" && method === "POST") {
      if (graphqlErrors > 0) {
        graphqlErrors -= 1;
        send(res, 200, { data: null, errors: [{ message: "Something went wrong while executing your query." }] });
        return;
      }
      const gq = body as { query?: string; variables?: Record<string, unknown> };
      if ((gq.query ?? "").includes("updatePullRequestBranch")) {
        const pull = pulls.find((p) => `PR_${p.number}` === gq.variables?.id);
        if (pull === undefined) return send(res, 200, { data: null, errors: [{ type: "NOT_FOUND", message: "Could not resolve to a node" }] });
        const answer = updateBranch(pull, String(gq.variables?.oid ?? ""));
        if (answer.status !== 202) return send(res, 200, { data: null, errors: [{ type: answer.status === 403 ? "FORBIDDEN" : "UNPROCESSABLE", message: answer.message }] });
        if (interruptWrite(req)) return;
        return send(res, 200, { data: { updatePullRequestBranch: { pullRequest: { headRefOid: pull.headSha ?? "abc123" } } } });
      }
      if ((gq.query ?? "").includes("enqueuePullRequest(")) {
        const entry = enqueue(pulls.find((p) => `PR_${p.number}` === gq.variables?.id), String(gq.variables?.oid ?? ""));
        if ("message" in entry) return send(res, 200, { data: { enqueuePullRequest: null }, errors: [{ type: entry.type, path: ["enqueuePullRequest"], message: entry.message }] });
        if (interruptWrite(req)) return;
        const queue = mergeQueues.get(pullNumbered(entry.number).base)!;
        return send(res, 200, { data: { enqueuePullRequest: { mergeQueueEntry: rawQueueEntry(entry, queue.indexOf(entry)) } } });
      }
      if ((gq.query ?? "").includes("ADDED_TO_MERGE_QUEUE_EVENT")) {
        const vars = gq.variables ?? {};
        const find = (n: unknown): FakePull | undefined => pulls.find((p) => p.number === Number(n));
        if (vars.number !== undefined) {
          const pull = find(vars.number);
          return send(res, 200, { data: { repository: { pullRequest: pull === undefined ? null : { timelineItems: rawQueuePull(pull, vars.before).timelineItems } } } });
        }
        const repository: Record<string, unknown> = {};
        const missing: number[] = [];
        for (let k = 0; vars[`n${k}`] !== undefined; k++) {
          const pull = find(vars[`n${k}`]);
          repository[`p${k}`] = pull === undefined ? null : rawQueuePull(pull);
          if (pull === undefined) missing.push(Number(vars[`n${k}`]));
        }
        if (vars.base !== undefined) {
          const queue = mergeQueues.get(String(vars.base));
          repository.queue = queue === undefined ? null : { entries: { totalCount: queue.length, nodes: queue.slice(0, 100).map((e, i) => ({ ...rawQueueEntry(e, i), pullRequest: { number: e.number } })) } };
        }
        return send(res, 200, { data: { repository }, ...(missing.length > 0 ? { errors: missing.map((n) => ({ type: "NOT_FOUND", message: `Could not resolve to a PullRequest with the number of ${n}.` })) } : {}) });
      }
      if ((gq.query ?? "").includes("a0: pullRequest(")) {
        // list-pull-activity: one aliased pull request a<k> per variable n<k>.
        const repository: Record<string, unknown> = {};
        const missing: number[] = [];
        for (let k = 0; gq.variables?.[`n${k}`] !== undefined; k++) {
          const pull = pulls.find((p) => p.number === Number(gq.variables![`n${k}`]));
          repository[`a${k}`] = pull === undefined ? null : rawActivity(pull);
          if (pull === undefined) missing.push(Number(gq.variables[`n${k}`]));
        }
        return send(res, 200, { data: { repository }, ...(missing.length > 0 ? { errors: missing.map((n) => ({ type: "NOT_FOUND", message: `Could not resolve to a PullRequest with the number of ${n}.` })) } : {}) });
      }
      if ((gq.query ?? "").includes("object(expression: $")) {
        const repository = Object.fromEntries([...(gq.query ?? "").matchAll(/(\w+): object\(expression: \$(\w+)\)/g)].map(([, alias, name]) => [alias, objectAt(String(gq.variables?.[name!]))]));
        return send(res, 200, { data: { repository } });
      }
      if ((gq.query ?? "").includes("nodes(ids: $ids)")) {
        const suites = new Map(pulls.flatMap((p) => (p.checkSuites ?? []).map((c, i) => [suiteId(p, i), c] as const)));
        return send(res, 200, { data: { nodes: ((gq.variables?.ids ?? []) as string[]).map((id) => {
          const workflow = suites.get(id)?.workflow;
          return suites.has(id) ? { id, workflowRun: workflow === undefined ? null : { event: workflow.event ?? "pull_request", file: { path: workflow.path } } } : null;
        }) } });
      }
      graphql(res, gq, pulls, reviewThreads, issues, closingPulls, milestones, pullFiles, (p) => ({ isMergeQueueEnabled: mergeQueues.has(p.base), mergeQueueEntry: queueEntryOf(p) }), said);
      return;
    }

    if (url.pathname === "/user" && method === "GET") {
      send(res, 200, { login: fake.viewer ?? FAKE_VIEWER });
      return;
    }

    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    if (parts[0] === "_storage" && parts[1] === "logs" && method === "GET") {
      const log = jobLogs.get(Number(parts[2]));
      // The log's storage answers with the raw text, in pieces, as a blob store streams it.
      res.statusCode = log === undefined || log === "expired" ? 404 : 200;
      res.setHeader("content-type", "text/plain");
      const text = log === undefined || log === "expired" ? "" : log;
      for (let i = 0; i < text.length; i += 65_536) {
        if (i > 0) await new Promise((r) => setTimeout(r, 10));
        res.write(text.slice(i, i + 65_536));
      }
      res.end();
      return;
    }
    if (parts[0] === "repos" && parts.length === 3 && method === "GET") {
      const full = `${parts[1]}/${parts[2]}`;
      const known = repositories.find((r) => r.fullName.toLowerCase() === full.toLowerCase());
      send(res, 200, { full_name: full, default_branch: known?.defaultBranch ?? "main" });
      return;
    }
    // /repos/:owner/:repo/...
    if (parts[0] !== "repos" || parts.length < 4) {
      send(res, 404, { message: "Not Found" });
      return;
    }
    const [, owner, repo, resource, id, sub] = parts as [string, string, string, string, string?, string?];
    if (resource === "branches" && id !== undefined && method === "GET") {
      const branch = parts.slice(4).join("/");
      const known = repositories.find((r) => r.fullName.toLowerCase() === `${owner}/${repo}`.toLowerCase());
      send(res, 200, { name: branch, protected: (known?.protectedBranches ?? []).includes(branch) });
      return;
    }
    const milestoneOf = (n: number | null | undefined) => rawMilestone(milestones, n);
    if (resource === "git") {
      gitData(res, req, url, owner, repo, parts.slice(4), method, body);
      return;
    }

    if (resource === "labels") {
      if (id === undefined && method === "POST") {
        const name = String((body as { name?: unknown }).name ?? "");
        if (labels.includes(name)) {
          send(res, 422, { message: "Validation Failed", errors: [{ resource: "Label", code: "already_exists", field: "name" }] });
          return;
        }
        labels.push(name);
        send(res, 201, rawLabel(name));
        return;
      }
      if (id === undefined) {
        paginate(res, url, labels.map(rawLabel));
        return;
      }
      if (!labels.includes(id)) return send(res, 404, { message: "Not Found" });
      send(res, 200, rawLabel(id));
      return;
    }
    if (resource === "contents" && method === "GET") {
      const wanted = parts.slice(4).join("/");
      const ref = url.searchParams.get("ref") ?? "main";
      const here = files.filter((f) => (f.repo === undefined || f.repo === `${owner}/${repo}`) && (f.ref === undefined || f.ref === ref));
      const file = here.find((f) => f.path === wanted);
      if (file !== undefined) {
        const bytes = Buffer.from(file.content);
        const sha = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
        const size = file.size ?? bytes.length;
        send(res, 200, { type: "file", path: file.path, sha, size, encoding: size > 1_000_000 ? "none" : "base64", content: size > 1_000_000 ? "" : bytes.toString("base64") });
        return;
      }
      const inside = here.filter((f) => f.path.startsWith(`${wanted}/`));
      if (inside.length > 0) return send(res, 200, inside.map((f) => ({ type: "file", path: f.path })));
      return send(res, 404, { message: "Not Found" });
    }
    if (resource === "milestones" && id === undefined) {
      const state = url.searchParams.get("state") ?? "open";
      paginate(
        res,
        url,
        milestones.filter((m) => state === "all" || m.state === state).map((m) => rawMilestone(milestones, m.number)),
      );
      return;
    }
    if (resource === "issues" && id === undefined && method === "GET") {
      const state = url.searchParams.get("state") ?? "open";
      const wanted = url.searchParams.get("labels")?.split(",").filter(Boolean) ?? [];
      const assignee = url.searchParams.get("assignee");
      const matching = issues.filter(
        (i) =>
          (state === "all" || i.state === state) &&
          wanted.every((l) => i.labels.some((x) => x.toLowerCase() === l.toLowerCase())) &&
          (assignee === null || (assignee === "none" ? i.assignee === undefined : assignee === "*" ? i.assignee !== undefined : i.assignee === assignee)),
      );
      paginate(res, url, matching.map((i) => rawIssue(owner, repo, i, milestoneOf)));
      return;
    }
    if (resource === "issues" && id === "401") {
      // Misbehaving endpoint that echoes the caller's credential.
      send(res, 401, { message: `Bad credentials: ${req.headers.authorization ?? "none"}` });
      return;
    }
    if (resource === "issues" && id !== undefined && sub === undefined) {
      const item = issueLike(Number(id));
      if (!item) return send(res, 404, { message: "Not Found" });
      if (method === "PATCH") {
        const patch = body as { title?: string; body?: string; milestone?: number | null };
        if (patch.milestone !== undefined && patch.milestone !== null && !milestones.some((m) => m.number === patch.milestone)) {
          send(res, 422, { message: "Validation Failed", errors: [{ resource: "Issue", field: "milestone", code: "invalid" }] });
          return;
        }
        if (patch.title !== undefined) item.title = patch.title;
        if (patch.body !== undefined) item.body = patch.body;
        if (patch.milestone !== undefined) item.milestone = patch.milestone;
        item.updatedAt = touch();
        if (interruptWrite(req)) return;
      }
      send(res, 200, rawIssueLike(owner, repo, item, milestoneOf));
      return;
    }
    if (resource === "issues" && sub === "labels" && method === "POST") {
      const item = issueLike(Number(id));
      if (!item) return send(res, 404, { message: "Not Found" });
      const added = ((body as { labels?: string[] }).labels ?? []);
      const unknown = added.find((name) => !labels.includes(name));
      if (unknown !== undefined) {
        send(res, 422, { message: "Validation Failed", errors: [{ message: `Label ${unknown} does not exist` }] });
        return;
      }
      item.labels = [...new Set([...(item.labels ?? []), ...added])];
      item.updatedAt = touch();
      if (interruptWrite(req)) return;
      send(res, 200, item.labels.map(rawLabel));
      return;
    }
    if (resource === "issues" && sub === "labels" && method === "PUT") {
      const item = issueLike(Number(id));
      if (!item) return send(res, 404, { message: "Not Found" });
      const next = ((body as { labels?: string[] }).labels ?? []);
      const unknown = next.find((name) => !labels.includes(name));
      if (unknown !== undefined) {
        send(res, 422, { message: "Validation Failed", errors: [{ message: `Label ${unknown} does not exist` }] });
        return;
      }
      item.labels = [...new Set(next)];
      item.updatedAt = touch();
      if (interruptWrite(req)) return;
      send(res, 200, item.labels.map(rawLabel));
      return;
    }
    if (resource === "issues" && sub === "labels" && method === "DELETE") {
      const item = issueLike(Number(id));
      const name = parts[6];
      if (!item || name === undefined) return send(res, 404, { message: "Not Found" });
      const current = item.labels ?? [];
      if (!current.some((l) => l.toLowerCase() === name.toLowerCase())) {
        send(res, 404, { message: "Label does not exist" });
        return;
      }
      item.labels = current.filter((l) => l.toLowerCase() !== name.toLowerCase());
      item.updatedAt = touch();
      if (interruptWrite(req)) return;
      send(res, 200, item.labels.map(rawLabel));
      return;
    }
    if (resource === "issues" && sub === "timeline" && method === "GET") {
      if (!issueLike(Number(id))) return send(res, 404, { message: "Not Found" });
      paginate(res, url, timeline.get(Number(id)) ?? []);
      return;
    }
    if (resource === "issues" && sub === "comments") {
      const list = comments.get(Number(id)) ?? [];
      if (method === "GET") {
        paginate(res, url, list.map((c) => rawComment(owner, repo, Number(id), c)));
        return;
      }
      const comment = { id: nextId++, body: String((body as { body?: unknown }).body ?? "") };
      comments.set(Number(id), [...list, comment]);
      if (interruptWrite(req)) return;
      send(res, 201, rawComment(owner, repo, Number(id), comment));
      return;
    }
    if (resource === "pulls" && id === undefined) {
      if (method === "GET") {
        const state = url.searchParams.get("state") ?? "open";
        const head = url.searchParams.get("head");
        const base = url.searchParams.get("base");
        const matching = pulls.filter(
          (p) =>
            (state === "all" || p.state === state) &&
            (head === null || p.head === head) &&
            (base === null || p.base === base),
        );
        paginate(res, url, matching.map((p) => rawPull(owner, repo, p, milestoneOf)));
        return;
      }
      const input = body as { title: string; head: string; base: string; body?: string };
      if (input.head.endsWith(":empty")) {
        send(res, 422, {
          message: "Validation Failed",
          errors: [{ message: `No commits between ${input.base} and ${input.head.split(":").pop()}` }],
        });
        return;
      }
      if (pulls.some((p) => p.state === "open" && p.head === input.head && p.base === input.base)) {
        send(res, 422, { message: "A pull request already exists" });
        return;
      }
      const pull: FakePull = {
        number: nextId++,
        title: input.title,
        state: "open",
        head: input.head,
        base: input.base,
        body: input.body ?? "",
        author: FAKE_VIEWER,
      };
      pulls.push(pull);
      if (interruptWrite(req)) return;
      send(res, 201, rawPull(owner, repo, pull, milestoneOf));
      return;
    }
    if (resource === "pulls" && id !== undefined && sub === "reviews") {
      const pull = pulls.find((p) => p.number === Number(id));
      if (!pull) return send(res, 404, { message: "Not Found" });
      const list = reviews.get(pull.number) ?? [];
      if (method === "GET") {
        paginate(res, url, list.map((r) => rawReview(owner, repo, pull.number, r)));
        return;
      }
      const input = body as {
        body?: string;
        event?: string;
        commit_id?: string;
        comments?: FakeReview["comments"];
      };
      if ((pull.author ?? "octo") === FAKE_VIEWER && input.event !== "COMMENT") {
        const verb = input.event === "APPROVE" ? "approve" : "request changes on";
        send(res, 422, { message: "Unprocessable Entity", errors: [`Can not ${verb} your own pull request`] });
        return;
      }
      const state =
        input.event === "REQUEST_CHANGES" ? "CHANGES_REQUESTED" : input.event === "APPROVE" ? "APPROVED" : "COMMENTED";
      const review: FakeReview = {
        id: nextId++,
        body: input.body ?? "",
        state,
        ...(fake.viewer !== undefined ? { user: fake.viewer } : {}),
        commitId: input.commit_id ?? "abc123",
        comments: input.comments ?? [],
      };
      reviews.set(pull.number, [...list, review]);
      if (interruptWrite(req)) return;
      send(res, 200, rawReview(owner, repo, pull.number, review));
      return;
    }
    if (resource === "pulls" && id !== undefined && method === "GET" && ["files", "commits", "comments"].includes(sub ?? "")) {
      const pull = pulls.find((p) => p.number === Number(id));
      if (!pull) return send(res, 404, { message: "Not Found" });
      if (sub === "files") return paginate(res, url, (pullFiles.get(pull.number) ?? []).map(rawPullFile));
      if (sub === "commits") return paginate(res, url, (pullCommits.get(pull.number) ?? []).map((c) => rawCommit(owner, repo, c)));
      return paginate(res, url, (reviewComments.get(pull.number) ?? []).map((c) => rawReviewComment(owner, repo, pull.number, c)));
    }
    if (resource === "pulls" && id !== undefined && sub === "update-branch" && method === "PUT") {
      const pull = pulls.find((p) => p.number === Number(id));
      if (!pull) return send(res, 404, { message: "Not Found" });
      const answer = updateBranch(pull, String((body as { expected_head_sha?: unknown }).expected_head_sha ?? pull.headSha ?? "abc123"));
      if (answer.status !== 202) return send(res, answer.status, { message: answer.message });
      if (interruptWrite(req)) return;
      return send(res, 202, { message: answer.message, url: `https://api.github.com/repos/${owner}/${repo}/pulls/${pull.number}` });
    }
    if (resource === "pulls" && id !== undefined && sub === "merge" && method === "PUT") {
      const pull = pulls.find((p) => p.number === Number(id));
      if (!pull) return send(res, 404, { message: "Not Found" });
      const b = body as { merge_method?: string; sha?: string; commit_title?: string; commit_message?: string };
      const mode = pull.mergeResult ?? "merge";
      if (mode === "forbidden") return send(res, 403, { message: "Resource not accessible by personal access token" });
      if (mergeQueues.has(pull.base)) return send(res, 405, { message: "Changes must be made through the merge queue" });
      if (mode === "notmergeable") return send(res, 405, { message: "Pull Request is not mergeable" });
      if (mode === "moved" || (b.sha !== undefined && b.sha !== (pull.headSha ?? "abc123"))) return send(res, 409, { message: "Head branch was modified. Review and try the merge again." });
      if (interruptWrite(req)) return;
      merges.push({ number: pull.number, method: String(b.merge_method), sha: String(b.sha), title: String(b.commit_title), message: String(b.commit_message) });
      pull.merged = true;
      pull.state = "closed";
      return send(res, 200, { sha: `m${String(pull.number).padStart(39, "0")}`, merged: true, message: "Pull Request successfully merged" });
    }
    if (resource === "compare" && id !== undefined && method === "GET") {
      // `<base>...<head>`: a branch name or a commit on each side.
      const spec = parts.slice(4).join("/");
      const [base = "", head = ""] = spec.split("...");
      const pull = pulls.find((p) => (p.headSha ?? "abc123") === head);
      // The root of every history, where a head starts from unless `mergeBases` says otherwise.
      const inBranch = base === ROOT || (!/^[0-9a-f]{40}$/.test(head) && history.contains(head, base));
      const behind = base === head || inBranch || (ancestors.get(head)?.has(base) ?? false) ? 0 : pull !== undefined && pull.base === base ? (pull.behindBy ?? 0) : 1;
      return send(res, 200, { status: behind === 0 ? "ahead" : "diverged", behind_by: behind, ahead_by: 1, merge_base_commit: { sha: mergeBases.get(head) ?? ROOT }, files: (compareFiles.get(head) ?? compareFiles.get("*") ?? []).map(rawPullFile) });
    }
    if (resource === "activity" && method === "GET") {
      const updates = history.updatesOf((url.searchParams.get("ref") ?? "").replace(/^refs\/heads\//, ""));
      const start = Number(url.searchParams.get("after") ?? "0");
      const end = start + Number(url.searchParams.get("per_page") ?? "30");
      if (end < updates.length) {
        const next = new URL(url);
        next.searchParams.set("after", String(end));
        res.setHeader("link", `<${next.toString()}>; rel="next"`);
      }
      return send(res, 200, updates.slice(start, end).map((u) => ({ before: u.before, after: u.after, ref: `refs/heads/${u.ref}`, timestamp: u.timestamp, activity_type: u.type })));
    }
    if (resource === "commits" && id === undefined && method === "GET") {
      const ref = url.searchParams.get("sha") ?? "main";
      const path = url.searchParams.get("path");
      const since = url.searchParams.get("since");
      const matching = branchCommits.filter((c) => (c.ref ?? "main") === ref && (path === null || c.paths.some((p) => p === path || p.startsWith(`${path}/`))) && (since === null || Date.parse(c.date) >= Date.parse(since)));
      paginate(res, url, matching.map((c) => ({ sha: c.sha, commit: { message: c.message ?? "change", committer: { date: c.date } } })));
      return;
    }
    if (resource === "actions" && id === "jobs" && sub !== undefined && parts[6] === "logs" && method === "GET") {
      const log = jobLogs.get(Number(sub));
      if (log === undefined) return send(res, 404, { message: "Not Found" });
      if (log === "expired") return send(res, 410, { message: "Logs have expired" });
      res.statusCode = 302;
      res.setHeader("location", `${baseUrl}/_storage/logs/${sub}`);
      res.end();
      return;
    }
    if (resource === "actions" && id === "workflows" && sub !== undefined && parts[6] === "runs" && method === "GET") {
      const matching = workflowRuns.filter((r) => (r.path.endsWith(`/${sub}`) || String(r.id) === sub || sub === `wf-${r.name}`) && runMatches(r, url));
      paginate(res, url, matching.map(rawRunOf(owner, repo)), (slice) => ({ total_count: matching.length, workflow_runs: slice }));
      return;
    }
    if (resource === "actions" && id === "runs") {
      const rawRun = rawRunOf(owner, repo);
      if (sub === undefined && method === "GET") {
        const head = url.searchParams.get("head_sha");
        for (const started of pendingRuns.filter((p) => p.head === head && p.runs.length > 0)) {
          if (started.reads > 0) { started.reads -= 1; continue; }
          workflowRuns.push(...started.runs.splice(0));
          if (started.pull.updateRunsThenPush === true) started.pull.headSha = createHash("sha1").update(`pushed again ${started.head}`).digest("hex");
        }
        const matching = workflowRuns.filter((r) => runMatches(r, url));
        paginate(res, url, matching.map(rawRun), (slice) => ({ total_count: matching.length, workflow_runs: slice }));
        return;
      }
      if (sub !== undefined && parts[6] === "jobs" && method === "GET") {
        const all = jobs.filter((j) => String(j.runId) === sub);
        const latest = Math.max(1, ...all.map((j) => j.attempt ?? 1));
        const matching = all.filter((j) => (url.searchParams.get("filter") === "all" ? true : (j.attempt ?? 1) === latest));
        paginate(res, url, matching.map(rawJob(owner, repo)), (slice) => ({ total_count: matching.length, jobs: slice }));
        return;
      }
      if (sub !== undefined && parts[6] === "attempts" && parts[8] === "jobs" && method === "GET") {
        const matching = jobs.filter((j) => String(j.runId) === sub && String(j.attempt ?? 1) === parts[7]);
        paginate(res, url, matching.map(rawJob(owner, repo)), (slice) => ({ total_count: matching.length, jobs: slice }));
        return;
      }
      const run = workflowRuns.find((r) => String(r.id) === sub);
      if (run === undefined) return send(res, 404, { message: "Not Found" });
      if (parts[6] === undefined && method === "GET") return send(res, 200, rawRun(run));
      if (parts[6] === "rerun-failed-jobs" && method === "POST") {
        if (run.approve === "forbidden") return send(res, 403, { message: "Resource not accessible by integration" });
        if (run.status !== "completed" && run.status !== undefined) return send(res, 403, { message: "Workflow is already running" });
        run.runAttempt = (run.runAttempt ?? 1) + 1;
        run.status = "queued";
        run.conclusion = null;
        if (interruptWrite(req)) return;
        return send(res, 201, {});
      }
      if (parts[6] === "approve" && method === "POST") {
        if (run.approve === "forbidden") return send(res, 403, { message: "Resource not accessible by integration" });
        if (run.approve === "raced") {
          run.status = "queued";
          run.conclusion = null;
          return send(res, 403, { message: "This run is not waiting for approval" });
        }
        if ((run.conclusion === undefined ? "action_required" : run.conclusion) !== "action_required") return send(res, 403, { message: "This run is not waiting for approval" });
        run.status = "queued";
        run.conclusion = null;
        if (interruptWrite(req)) return;
        return send(res, 201, {});
      }
    }
    if (resource === "commits" && sub === "check-suites" && method === "GET") {
      const suites = pulls.filter((p) => (p.headSha ?? "abc123") === id).flatMap((p) => p.checkSuites ?? []);
      paginate(res, url, suites.map((c, i) => ({ id: 7000 + i, status: c.status, conclusion: c.conclusion, head_sha: id, app: c.app === null ? null : { slug: c.app ?? "github-actions" }, ...(c.checkRuns === null ? {} : { latest_check_runs_count: c.checkRuns ?? 1 }) })), (slice) => ({ total_count: suites.length, check_suites: slice }));
      return;
    }
    if (resource === "commits" && sub === "status" && method === "GET") {
      const statuses = pulls.filter((p) => (p.headSha ?? "abc123") === id).flatMap((p) => p.commitStatuses ?? []);
      const state = statuses.some((c) => c.state === "failure" || c.state === "error") ? "failure" : statuses.some((c) => c.state === "pending") || statuses.length === 0 ? "pending" : "success";
      send(res, 200, { state, total_count: statuses.length, statuses: statuses.map((c, i) => ({ id: 8000 + i, context: c.context, state: c.state })) });
      return;
    }
    if (resource === "commits" && sub === "check-runs" && method === "GET") {
      const runs = checkRuns.get(id ?? "");
      if (runs === undefined) return send(res, 422, { message: `No commit found for SHA: ${id}` });
      paginate(res, url, runs.map(rawCheckRun), (slice) => ({ total_count: runs.length, check_runs: slice }));
      return;
    }
    if (resource === "pulls" && id !== undefined && sub === undefined && method === "PATCH") {
      // The state change a close or reopen sends; a merged pull request cannot change state.
      const pull = pulls.find((p) => p.number === Number(id));
      if (!pull) return send(res, 404, { message: "Not Found" });
      const patch = body as { state?: string };
      if (patch.state !== undefined && patch.state !== "open" && patch.state !== "closed") return send(res, 422, { message: "Validation Failed" });
      if (pull.merged === true && patch.state === "open") return send(res, 422, { message: "Validation Failed: the pull request is merged" });
      if (interruptWrite(req)) return;
      if (patch.state !== undefined) pull.state = patch.state;
      return send(res, 200, rawPull(owner, repo, pull, milestoneOf));
    }
    if (resource === "pulls" && id !== undefined && method === "GET") {
      const pull = pulls.find((p) => p.number === Number(id));
      if (!pull) return send(res, 404, { message: "Not Found" });
      readPull(pull);
      send(res, 200, { ...rawPull(owner, repo, pull, milestoneOf), ...(pull.merged === true ? {} : { merge_commit_sha: testMergeOf(pull) }) });
      return;
    }
    send(res, 404, { message: "Not Found" });
  }

  const fake: FakeGitHub = {
    baseUrl,
    requests,
    issues,
    comments,
    timeline,
    closingPulls,
    pulls,
    reviews,
    merges,
    mergeQueues,
    queueEvents,
    enqueues,
    queueAdd,
    queueRemove,
    pushHead,
    gitRepos,
    reportRepo(fullName, files) {
      const created = makeGitRepo(files);
      gitRepos.set(fullName.toLowerCase(), created);
      return created;
    },
    pullFiles,
    pullCommits,
    compareFiles,
    mergeBases,
    history,
    reviewComments,
    reviewThreads,
    checkRuns,
    labels,
    milestones,
    files,
    repositories,
    workflowRuns,
    jobs,
    jobLogs,
    branchCommits,
    rateLimitNext(count, resetInSeconds) {
      rateLimited = count;
      resetIn = resetInSeconds;
    },
    refuseNext(method, path, status, message, times = 1) {
      for (let i = 0; i < times; i++) refusals.push({ method, path, status, message: message ?? `refused with ${status}` });
    },
    garbleNext(method, path) {
      garbles.push({ method, path });
    },
    graphqlErrorNext(count) {
      graphqlErrors = count;
    },
    dropAfterNextWrite() {
      dropNextWrite = true;
    },
    hangAfterNextWrite() {
      hangNextWrite = true;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
  return fake;
}

const FAKE_NOW = "2026-09-01T00:00:00Z";

function rawQueueEntry(e: FakeQueueEntry, index: number): Record<string, unknown> {
  return { state: e.state, position: index + 1, enqueuedAt: e.enqueuedAt, enqueuer: { login: e.enqueuer } };
}

function rawRunOf(owner: string, repo: string): (r: FakeWorkflowRun) => Record<string, unknown> {
  return (r) => ({
    id: r.id,
    name: r.name,
    event: r.event ?? "pull_request",
    status: r.status ?? "completed",
    conclusion: r.conclusion === undefined ? "action_required" : r.conclusion,
    path: r.path,
    head_sha: r.headSha,
    run_attempt: r.runAttempt ?? 1,
    created_at: r.createdAt ?? FAKE_NOW,
    updated_at: r.updatedAt ?? r.createdAt ?? FAKE_NOW,
    head_branch: r.branch ?? "main",
    actor: { login: r.actor ?? "octocat" },
    pull_requests: (r.pullNumbers ?? []).map((number) => ({ number })),
    ...(r.checkSuiteId !== undefined ? { check_suite_id: r.checkSuiteId } : {}),
    ...(r.referencedWorkflows !== undefined ? { referenced_workflows: r.referencedWorkflows } : {}),
    html_url: `https://github.com/${owner}/${repo}/actions/runs/${r.id}`,
  });
}

/** The filters of `GET .../actions/runs`: `head_sha`, `created` (`a..b`, `>=a`, `<b`; both ends inclusive for a range, as GitHub's), `status` (a status or a conclusion), `event` and `branch`. */
function runMatches(r: FakeWorkflowRun, url: URL): boolean {
  const head = url.searchParams.get("head_sha");
  if (head !== null && r.headSha !== head) return false;
  const created = url.searchParams.get("created");
  if (created !== null) {
    const at = Date.parse(r.createdAt ?? FAKE_NOW);
    const range = /^(.+)\.\.(.+)$/.exec(created);
    if (range !== null) {
      if (at < Date.parse(range[1]!) || at > Date.parse(range[2]!)) return false;
    } else if (created.startsWith(">=")) {
      if (at < Date.parse(created.slice(2))) return false;
    } else if (created.startsWith("<")) {
      if (at >= Date.parse(created.slice(1))) return false;
    }
  }
  const status = url.searchParams.get("status");
  if (status !== null && (r.status ?? "completed") !== status && (r.conclusion === undefined ? "action_required" : r.conclusion) !== status) return false;
  const event = url.searchParams.get("event");
  if (event !== null && (r.event ?? "pull_request") !== event) return false;
  const branch = url.searchParams.get("branch");
  if (branch !== null && (r.branch ?? "main") !== branch) return false;
  return true;
}

function rawJob(owner: string, repo: string): (j: FakeJob) => Record<string, unknown> {
  return (j) => ({
    id: j.id,
    run_id: j.runId,
    run_attempt: j.attempt ?? 1,
    name: j.name,
    status: j.status ?? "completed",
    conclusion: j.conclusion === undefined ? "success" : j.conclusion,
    head_sha: "1".repeat(40),
    started_at: j.startedAt ?? FAKE_NOW,
    completed_at: j.completedAt ?? FAKE_NOW,
    runner_name: j.runnerName ?? "GitHub Actions 1",
    html_url: `https://github.com/${owner}/${repo}/actions/runs/${j.runId}/job/${j.id}`,
    steps: (j.steps ?? []).map((st) => ({ number: st.number, name: st.name, status: "completed", conclusion: st.conclusion ?? "success" })),
  });
}

function paginate(res: ServerResponse, url: URL, items: unknown[], wrap: (slice: unknown[]) => unknown = (slice) => slice): void {
  const perPage = Number(url.searchParams.get("per_page") ?? "30");
  const page = Number(url.searchParams.get("page") ?? "1");
  const slice = items.slice((page - 1) * perPage, page * perPage);
  if (page * perPage < items.length) {
    const next = new URL(url);
    next.searchParams.set("page", String(page + 1));
    res.setHeader("link", `<${next.toString()}>; rel="next"`);
  }
  send(res, 200, wrap(slice));
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  return text === "" ? {} : JSON.parse(text);
}

type MilestoneOf = (n: number | null | undefined) => ReturnType<typeof rawMilestone>;

function rawIssueLike(owner: string, repo: string, item: FakeIssue | FakePull, milestoneOf: MilestoneOf) {
  return "head" in item ? rawPull(owner, repo, item, milestoneOf) : rawIssue(owner, repo, item, milestoneOf);
}

function rawIssue(owner: string, repo: string, issue: FakeIssue, milestoneOf: MilestoneOf) {
  return {
    number: issue.number,
    title: issue.title,
    state: issue.state,
    body: issue.body ?? "issue body",
    html_url: `https://github.com/${owner}/${repo}/issues/${issue.number}`,
    user: { login: "octo" },
    labels: issue.labels.map(rawLabel),
    milestone: milestoneOf(issue.milestone),
    comments: 0,
    created_at: issue.createdAt ?? "2026-09-01T00:00:00Z",
    updated_at: issue.updatedAt ?? "2026-09-02T00:00:00Z",
    closed_at: null,
    ...(issue.pullRequest ? { pull_request: { url: "x" } } : {}),
  };
}

function rawComment(owner: string, repo: string, issue: number, comment: FakeComment) {
  return {
    id: comment.id,
    html_url: `https://github.com/${owner}/${repo}/issues/${issue}#issuecomment-${comment.id}`,
    body: comment.body,
    user: { login: comment.author ?? FAKE_VIEWER },
    created_at: comment.createdAt ?? "2026-09-03T00:00:00Z",
  };
}

function rawPull(owner: string, repo: string, pull: FakePull, milestoneOf: MilestoneOf) {
  return {
    number: pull.number,
    title: pull.title,
    state: pull.state,
    body: pull.body,
    html_url: `https://github.com/${owner}/${repo}/pull/${pull.number}`,
    user: { login: pull.author ?? "octo", type: (pull.author ?? "").endsWith("[bot]") ? "Bot" : "User" },
    labels: (pull.labels ?? []).map(rawLabel),
    milestone: milestoneOf(pull.milestone),
    updated_at: pull.updatedAt ?? "2026-09-02T00:00:00Z",
    draft: pull.draft ?? false,
    merged_at: pull.merged === true ? "2026-09-02T00:00:00Z" : null,
    merge_commit_sha: pull.merged === true ? `m${String(pull.number).padStart(39, "0")}` : null,
    head: {
      ref: pull.head.split(":").pop(),
      label: pull.head,
      sha: pull.headSha ?? "abc123",
      repo: pull.headRepository === null ? null : { full_name: pull.headRepository ?? `${owner}/${repo}` },
    },
    base: { ref: pull.base, label: `${owner}:${pull.base}`, sha: pull.baseSha ?? "def456", repo: { full_name: `${owner}/${repo}` } },
    node_id: `PR_${pull.number}`,
    mergeable: pull.mergeable === "MERGEABLE" ? true : pull.mergeable === "CONFLICTING" ? false : null,
    mergeable_state: mergeStateOf(pull).toLowerCase(),
    maintainer_can_modify: pull.maintainerCanModify ?? false,
  };
}

/** The GraphQL id of a pull request's n-th check suite. */
const suiteId = (p: FakePull, index: number): string => `CS_${p.number}_${index}`;

/** What GitHub says of merging a fake pull: one set CLEAN is UNSTABLE while a suite waits for an approval (the rollup does not show it) or a commit status has not passed. */
function mergeStateOf(p: FakePull): string {
  const state = p.mergeState ?? "UNKNOWN";
  const waiting = (p.checkSuites ?? []).some((c) => c.status === "completed" && c.conclusion === "action_required");
  return state === "CLEAN" && (waiting || (p.commitStatuses ?? []).some((c) => c.state !== "success")) ? "UNSTABLE" : state;
}

/** GitHub's `statusCheckRollup` of a fake pull's head: failure, pending (a suite with check runs not completed, or a status pending) or success; null with no check at all. */
function rollupOf(p: FakePull): { state: string } | null {
  // GitHub rolls up check runs, so a suite that has none says nothing here.
  const suites = (p.checkSuites ?? []).filter((c) => c.checkRuns !== 0);
  const statuses = p.commitStatuses ?? [];
  if (suites.length === 0 && statuses.length === 0) return null;
  const failing = (c: string | null): boolean => c !== null && !["success", "neutral", "skipped", "action_required"].includes(c);
  if (suites.some((c) => c.status === "completed" && failing(c.conclusion)) || statuses.some((c) => c.state === "failure" || c.state === "error")) return { state: "FAILURE" };
  if (suites.some((c) => c.status !== "completed" || c.conclusion === "action_required") || statuses.some((c) => c.state === "pending")) return { state: "PENDING" };
  return { state: "SUCCESS" };
}

function rawReview(owner: string, repo: string, pull: number, review: FakeReview) {
  return {
    id: review.id,
    body: review.body,
    state: review.state,
    commit_id: review.commitId,
    author_association: review.association ?? "CONTRIBUTOR",
    html_url: `https://github.com/${owner}/${repo}/pull/${pull}#pullrequestreview-${review.id}`,
    user: { login: review.user ?? FAKE_VIEWER },
    submitted_at: review.submittedAt ?? "2026-09-04T00:00:00Z",
  };
}

function rawLabel(name: string) {
  return { name, color: "ededed", description: null };
}

function rawMilestone(milestones: FakeMilestone[], n: number | null | undefined) {
  const m = n === null || n === undefined ? undefined : milestones.find((x) => x.number === n);
  if (!m) return null;
  return {
    number: m.number,
    title: m.title,
    state: m.state,
    due_on: m.dueOn ?? null,
    open_issues: 0,
    closed_issues: 0,
    html_url: `https://github.com/acme/app/milestone/${m.number}`,
  };
}

function rawPullFile(f: FakePullFile) {
  return {
    sha: createHash("sha1").update(f.filename).digest("hex"),
    filename: f.filename,
    status: f.status ?? "modified",
    additions: f.additions,
    deletions: f.deletions,
    changes: f.additions + f.deletions,
    ...(f.previousFilename !== undefined ? { previous_filename: f.previousFilename } : {}),
    ...(f.patch !== undefined ? { patch: f.patch } : {}),
  };
}

function rawCommit(owner: string, repo: string, c: FakeCommit) {
  const date = c.committedDate ?? "2026-09-01T00:00:00Z";
  return {
    committer: { login: c.committer ?? c.author ?? "octo" },
    sha: c.sha,
    html_url: `https://github.com/${owner}/${repo}/commit/${c.sha}`,
    parents: (c.parents ?? []).map((sha) => ({ sha })),
    author: { login: c.author ?? "octo" },
    commit: { message: c.message, author: { name: c.author ?? "octo", date: c.authoredDate ?? date }, committer: { name: c.committer ?? c.author ?? "octo", date } },
  };
}

function rawReviewComment(owner: string, repo: string, pull: number, c: FakeReviewComment) {
  return {
    id: c.id,
    pull_request_review_id: c.reviewId ?? 1,
    path: c.path,
    line: c.line === undefined ? c.originalLine ?? 1 : c.line,
    original_line: c.originalLine ?? c.line ?? 1,
    side: c.side ?? "RIGHT",
    ...(c.startLine !== undefined ? { start_line: c.startLine } : {}),
    commit_id: c.commitId ?? "abc123",
    original_commit_id: c.commitId ?? "abc123",
    ...(c.inReplyTo !== undefined ? { in_reply_to_id: c.inReplyTo } : {}),
    body: c.body,
    html_url: `https://github.com/${owner}/${repo}/pull/${pull}#discussion_r${c.id}`,
    created_at: c.createdAt ?? "2026-09-05T00:00:00Z",
    user: { login: c.user ?? FAKE_VIEWER },
  };
}

function rawCheckRun(c: FakeCheckRun, i: number) {
  return {
    id: c.id ?? 9000 + i,
    name: c.name,
    status: c.status,
    conclusion: c.conclusion ?? null,
    details_url: c.detailsUrl ?? `https://ci.example/${encodeURIComponent(c.name)}`,
    html_url: `https://github.com/acme/app/runs/${c.id ?? 9000 + i}`,
    started_at: "2026-09-06T00:00:00Z",
    completed_at: c.status === "completed" ? "2026-09-06T00:05:00Z" : null,
    app: { slug: "github-actions" },
  };
}

const COMMENT_PAGE = 100;

function cursorOf(index: number): string {
  return Buffer.from(`c:${index}`).toString("base64");
}

function indexOf(cursor: unknown): number {
  if (typeof cursor !== "string") return 0;
  const m = /^c:(\d+)$/.exec(Buffer.from(cursor, "base64").toString("utf8"));
  return m ? Number(m[1]) : 0;
}

function threadComment(c: FakeThread["comments"][number], thread: FakeThread) {
  return {
    id: `PRRC_${c.id}`,
    databaseId: c.id,
    author: { login: c.author },
    body: c.body,
    createdAt: c.createdAt ?? "2026-09-05T00:00:00Z",
    path: thread.path,
    outdated: thread.isOutdated,
    replyTo: null,
    commit: { oid: "abc123" },
    originalCommit: { oid: "abc123" },
  };
}

function commentConnection(thread: FakeThread, after: unknown) {
  const start = indexOf(after);
  const slice = thread.comments.slice(start, start + COMMENT_PAGE);
  const end = start + slice.length;
  return {
    pageInfo: { hasNextPage: end < thread.comments.length, endCursor: cursorOf(end) },
    nodes: slice.map((c) => threadComment(c, thread)),
  };
}

/** The two review-thread queries the executor sends; anything else is a GraphQL error. */
function graphql(
  res: ServerResponse,
  body: { query?: string; variables?: Record<string, unknown> },
  pulls: FakePull[],
  threads: Map<number, FakeThread[]>,
  issues: FakeIssue[] = [],
  closing: Map<number, FakeClosingPull[]> = new Map(),
  milestones: FakeMilestone[] = [],
  pullFiles: Map<number, FakePullFile[]> = new Map(),
  queueFields: (p: FakePull) => Record<string, unknown> = () => ({ isMergeQueueEnabled: false, mergeQueueEntry: null }),
  said: (p: FakePull) => Record<string, unknown> = () => ({}),
): void {
  const query = body.query ?? "";
  const vars = body.variables ?? {};
  if (query.includes("mergeStateStatus")) {
    // list-pull-states: open pull requests, oldest first, optionally of one base branch.
    const created = (p: FakePull) => p.createdAt ?? "2026-09-01T00:00:00Z";
    const all = pulls
      .filter((p) => p.state === "open" && (vars.base === undefined || vars.base === null || p.base === vars.base))
      .sort((a, b) => (created(a) === created(b) ? a.number - b.number : created(a) < created(b) ? -1 : 1));
    const start = indexOf(vars.after);
    const slice = all.slice(start, start + Number(vars.first ?? 30));
    const end = start + slice.length;
    const own = `${String(vars.owner)}/${String(vars.name)}`;
    send(res, 200, {
      data: {
        repository: {
          pullRequests: {
            nodes: slice.map((p) => {
              const head = p.headRepository === undefined ? own : p.headRepository;
              return {
                number: p.number,
                title: p.title,
                isDraft: p.draft ?? false,
                createdAt: created(p),
                updatedAt: p.updatedAt ?? "2026-09-02T00:00:00Z",
                author: { login: p.author ?? "octo" },
                labels: { nodes: (p.labels ?? []).map((name) => ({ name })) },
                headRefName: p.head.split(":").pop(),
                headRefOid: p.headSha ?? "abc123",
                headRepository: head === null ? null : { nameWithOwner: head },
                isCrossRepository: head !== null && head.toLowerCase() !== own.toLowerCase(),
                baseRefName: p.base,
                baseRefOid: p.baseSha ?? null,
                mergeable: p.mergeable ?? "UNKNOWN",
                mergeStateStatus: mergeStateOf(p),
                maintainerCanModify: p.maintainerCanModify ?? false,
                ...queueFields(p),
                ...(query.includes("ownReviews:") ? said(p) : {}),
                milestone: (() => {
                  const m = p.milestone === undefined || p.milestone === null ? undefined : milestones.find((x) => x.number === p.milestone);
                  return m === undefined ? null : { number: m.number, title: m.title };
                })(),
                files: { totalCount: (pullFiles.get(p.number) ?? []).length, nodes: (pullFiles.get(p.number) ?? []).slice(0, 100).map((f) => ({ path: f.filename, changeType: (f.status ?? "modified").toUpperCase() })) },
                ...(() => {
                  const nodes = (reviews: FakePull["latestReviews"] = []) => ({ nodes: reviews.map((r) => ({ state: r.state.toUpperCase(), author: { login: r.user }, ...(r.association !== undefined ? { authorAssociation: r.association } : {}), commit: { oid: r.commit ?? p.headSha ?? "abc123" }, ...(r.submittedAt !== undefined ? { submittedAt: r.submittedAt } : {}), ...(r.body !== undefined ? { body: r.body } : {}) })) });
                  const standing = p.latestOpinionatedReviews === undefined ? (p.latestReviews ?? []).filter((r) => ["approved", "changes_requested"].includes(r.state.toLowerCase())) : p.latestOpinionatedReviews;
                  return { latestReviews: nodes(p.latestReviews), latestOpinionatedReviews: standing === null ? null : nodes(standing) };
                })(),
                commits: { nodes: [{ commit: { checkSuites: { nodes: (p.checkSuites ?? []).map((c, i) => ({ id: suiteId(p, i), status: c.status.toUpperCase(), conclusion: c.conclusion === null ? null : c.conclusion.toUpperCase(), ...(c.updatedAt !== undefined ? { updatedAt: c.updatedAt } : {}), app: c.app === null ? null : { slug: c.app ?? "github-actions" }, checkRuns: c.checkRuns === null ? null : { totalCount: c.checkRuns ?? 1 } })) }, statusCheckRollup: rollupOf(p) } }] },
              };
            }),
            pageInfo: { hasNextPage: end < all.length, endCursor: end < all.length ? cursorOf(end) : null },
          },
        },
      },
    });
    return;
  }
  if (query.includes("blockedBy")) {
    // list-issue-relations: one aliased issue field i<k> per variable n<k>.
    const repository: Record<string, unknown> = {};
    const missing: number[] = [];
    for (let k = 0; vars[`n${k}`] !== undefined; k++) {
      const number = Number(vars[`n${k}`]);
      const issue = issues.find((i) => i.number === number && !i.pullRequest);
      if (issue === undefined) { repository[`i${k}`] = null; missing.push(number); continue; }
      const m = issue.milestone === undefined || issue.milestone === null ? undefined : milestones.find((x) => x.number === issue.milestone);
      const blockers = (issue.blockedBy ?? []).map((n) => ({ number: n, state: issues.find((i) => i.number === n)?.state === "closed" ? "CLOSED" : "OPEN", repository: { nameWithOwner: `${String(vars.owner)}/${String(vars.name)}` } }));
      repository[`i${k}`] = {
        number,
        state: issue.state === "closed" ? "CLOSED" : "OPEN",
        createdAt: issue.createdAt ?? "2026-09-01T00:00:00Z",
        milestone: m === undefined ? null : { number: m.number, title: m.title, dueOn: m.dueOn ?? null },
        blockedBy: { totalCount: blockers.length, nodes: blockers.slice(0, 20) },
        subIssues: { totalCount: (issue.subIssues ?? []).length },
      };
    }
    if (missing.length > 0) {
      send(res, 200, { data: { repository }, errors: missing.map((n) => ({ type: "NOT_FOUND", message: `Could not resolve to an Issue with the number of ${n}.` })) });
      return;
    }
    send(res, 200, { data: { repository } });
    return;
  }
  if (query.includes("milestones(")) {
    // list-milestone-open-issues: milestones by number, each with its open issues, oldest first.
    const states = Array.isArray(vars.states) ? (vars.states as string[]).map((x) => x.toLowerCase()) : ["open", "closed"];
    const all = [...milestones].filter((m) => states.includes(m.state)).sort((a, b) => a.number - b.number);
    const start = indexOf(vars.after);
    const slice = all.slice(start, start + Number(vars.first ?? 30));
    const end = start + slice.length;
    const sample = Number(vars.sample ?? 5);
    const created = (i: FakeIssue) => i.createdAt ?? "2026-09-01T00:00:00Z";
    send(res, 200, {
      data: {
        repository: {
          milestones: {
            pageInfo: { hasNextPage: end < all.length, endCursor: cursorOf(end) },
            nodes: slice.map((m) => {
              const open = issues.filter((i) => i.milestone === m.number && i.state === "open" && !i.pullRequest).sort((a, b) => (created(a) < created(b) ? -1 : created(a) > created(b) ? 1 : a.number - b.number));
              return { number: m.number, title: m.title, state: m.state.toUpperCase(), dueOn: m.dueOn ?? null, issues: { totalCount: open.length, nodes: open.slice(0, sample).map((i) => ({ number: i.number })) } };
            }),
          },
        },
      },
    });
    return;
  }
  if (query.includes("closedByPullRequestsReferences")) {
    const number = Number(vars.number);
    if (!issues.some((i) => i.number === number)) {
      send(res, 200, { data: { repository: { issue: null } }, errors: [{ type: "NOT_FOUND", message: `Could not resolve to an Issue with the number of ${number}.` }] });
      return;
    }
    const all = closing.get(number) ?? [];
    const start = indexOf(vars.after);
    const slice = all.slice(start, start + Number(vars.first ?? 30));
    const end = start + slice.length;
    send(res, 200, { data: { repository: { issue: { closedByPullRequestsReferences: { pageInfo: { hasNextPage: end < all.length, endCursor: cursorOf(end) }, nodes: slice.map((p) => ({ merged: p.state === "MERGED", ...p })) } } } } });
    return;
  }
  if (query.includes("reviewThreads")) {
    const number = Number(vars.number);
    if (!pulls.some((p) => p.number === number)) {
      send(res, 200, { data: { repository: { pullRequest: null } }, errors: [{ type: "NOT_FOUND", message: `Could not resolve to a PullRequest with the number of ${number}.` }] });
      return;
    }
    const all = threads.get(number) ?? [];
    const start = indexOf(vars.after);
    const first = Number(vars.first ?? 30);
    const slice = all.slice(start, start + first);
    const end = start + slice.length;
    send(res, 200, {
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: end < all.length, endCursor: cursorOf(end) },
              nodes: slice.map((t) => ({
                id: t.id,
                isResolved: t.isResolved,
                isOutdated: t.isOutdated,
                path: t.path,
                line: t.line === undefined ? 1 : t.line,
                originalLine: 1,
                startLine: null,
                diffSide: "RIGHT",
                resolvedBy: t.isResolved ? { login: "maintainer" } : null,
                comments: commentConnection(t, null),
              })),
            },
          },
        },
      },
    });
    return;
  }
  if (query.includes("node(id")) {
    const thread = [...threads.values()].flat().find((t) => t.id === vars.id);
    send(res, 200, { data: { node: thread ? { comments: commentConnection(thread, vars.after) } : null } });
    return;
  }
  send(res, 200, { errors: [{ message: "unsupported query" }] });
}
