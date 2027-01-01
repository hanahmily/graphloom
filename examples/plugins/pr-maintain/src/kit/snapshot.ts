// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { EvidenceRecord, ExecutorPin } from "@graphloom/sdk";
import { GET_PULL, PUBLISH_STAGE, LIST_CHECK_RUNS, LIST_PULLS, LIST_PULL_COMMITS, LIST_PULL_FILES, LIST_PULL_REVIEWS, LIST_PULL_REVIEW_COMMENTS, LIST_REVIEW_THREADS } from "./constants.js";
import { partitionAreas, type Partition } from "./areas.js";
import { isObject, producer } from "./evidence.js";
import { hardCapProblem, reportMode, type ReviewMode } from "./mode.js";
import { parsePatch, type ParsedPatch } from "./patch.js";
import { conversationOf, type Conversation } from "./replies.js";
import type { Limits } from "./profile.js";
import type { PullRequest } from "./request.js";
import { textCut, type TextCut } from "./textcut.js";
import { linkedIssueRefs, linkedIssues, type LinkedIssue } from "./linkedissue.js";
import { detectStack, openPullsOf, type StackInfo } from "./stack.js";
import { pinnedBase } from "./commands.js";
import { localFiles } from "./localdiff.js";
import type { EnvironmentCommand } from "@graphloom/sdk";

export interface PullFile {
  path: string;
  status: string | null;
  previousPath: string | null;
  additions: number;
  deletions: number;
  patch: string | null;
  patchOmitted: boolean;
  parsed: ParsedPatch;
}

export interface PullMeta {
  number: number;
  title: string;
  state: string;
  url: string;
  body: string;
  /** Where the GitHub read cut the body (textcut.ts); absent when it is whole. */
  bodyCut?: TextCut;
  author: string | null;
  labels: string[];
  draft: boolean;
  merged: boolean;
  /** The pinned commit the run reviews (`sha`), and where the pull request's head stood when Fetch read it, when that is another commit (`liveSha`). */
  head: { ref: string | null; sha: string | null; liveSha?: string };
  base: { ref: string | null; sha: string | null };
}

export interface PullCommit {
  sha: string;
  message: string;
}

export interface Snapshot {
  pull: PullMeta;
  /** The open pull request this one is stacked on, when its commits carry that one's head (design §6.12). */
  stack?: StackInfo;
  /** The issues the pull request fixes, as Fetch read them; empty when it names none or none could be read (linkedissue.ts). */
  issues: LinkedIssue[];
  files: PullFile[];
  commits: PullCommit[];
  reviews: unknown[];
  reviewComments: unknown[];
  threads: unknown[];
  /** The comments of the conversation, as Fetch read them; `none` when no earlier item was open (replies.ts). */
  conversation: Conversation;
  checks: Array<{ name: string; status: string | null; conclusion: string | null }>;
  /** Standard, or large with the limits it passed (design §6.9). */
  mode: ReviewMode;
  /** In large mode, the areas the files partition into; recomputed from the files, never stored apart from them. */
  partition?: Partition;
  /** Every evidence record the snapshot rests on. */
  refs: string[];
}

/** One paginated read being assembled from the evidence. */
export interface ReadSpec {
  key: "pull" | "files" | "commits" | "reviews" | "reviewComments" | "threads" | "checks" | "openPulls";
  pin: ExecutorPin;
  label: string;
  paged: boolean;
}

/**
 * The pull request's metadata is read last. Every list is read at some moment, and the head the metadata then
 * shows must still be the requested one: a push in between would otherwise leave lists of a newer head
 * beside metadata of the old one, and the report would mix revisions.
 */
export const READS: readonly ReadSpec[] = [
  { key: "files", pin: LIST_PULL_FILES, label: "changed files", paged: true },
  { key: "commits", pin: LIST_PULL_COMMITS, label: "commits", paged: true },
  { key: "reviews", pin: LIST_PULL_REVIEWS, label: "reviews", paged: true },
  { key: "reviewComments", pin: LIST_PULL_REVIEW_COMMENTS, label: "review comments", paged: true },
  { key: "threads", pin: LIST_REVIEW_THREADS, label: "review threads", paged: true },
  { key: "checks", pin: LIST_CHECK_RUNS, label: "check runs of the head", paged: true },
  { key: "openPulls", pin: LIST_PULLS, label: "open pull requests", paged: true },
  { key: "pull", pin: GET_PULL, label: "pull request metadata", paged: false },
];

export interface ReadResult {
  items: unknown[];
  item?: Record<string, unknown>;
  complete: boolean;
  nextCursor: string | null;
  refs: string[];
}

/**
 * What the evidence holds for one read: a paged list is the chain of results
 * since the latest one that started from the first page, in order; `complete`
 * is the last link's own claim.
 */
export function readResult(evidence: readonly EvidenceRecord[], spec: ReadSpec): ReadResult | undefined {
  let chain: ReadResult | undefined;
  for (const record of evidence) {
    if (producer(record)?.executorId !== spec.pin.id) continue;
    const github = isObject(record.payload) ? record.payload.github : undefined;
    if (!isObject(github)) continue;
    if (!spec.paged) {
      const item = isObject(github.item) ? github.item : undefined;
      if (item !== undefined) chain = { items: [], item, complete: true, nextCursor: null, refs: [record.ref] };
      continue;
    }
    if (!Array.isArray(github.items)) continue;
    const page = isObject(github.page) ? github.page : {};
    const starts = page.startCursor === undefined || page.startCursor === "1" || page.startCursor === "start";
    const items = github.items as unknown[];
    const link = { complete: page.complete === true, nextCursor: typeof page.nextCursor === "string" ? page.nextCursor : null };
    chain = starts || chain === undefined ? { items: [...items], ...link, refs: [record.ref] } : { items: [...chain.items, ...items], ...link, refs: [...chain.refs, record.ref] };
  }
  return chain;
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

export function pullFile(raw: unknown): PullFile | undefined {
  if (!isObject(raw) || typeof raw.path !== "string") return undefined;
  const patch = str(raw.patch);
  return {
    path: raw.path,
    status: str(raw.status),
    previousPath: str(raw.previousPath),
    additions: typeof raw.additions === "number" ? raw.additions : 0,
    deletions: typeof raw.deletions === "number" ? raw.deletions : 0,
    patch,
    patchOmitted: raw.patchOmitted === true,
    parsed: parsePatch(patch),
  };
}

export type SnapshotState =
  | { state: "reading"; next: ReadSpec; cursor?: string; why: string }
  /** The pinned commit is not the head any more: its own diff is read from the Git objects (localdiff.ts), by these commands. */
  | { state: "local"; commands: EnvironmentCommand[]; why: string }
  | { state: "ready"; snapshot: Snapshot }
  | { state: "incompatible"; problem: string; refs: string[] };

/**
 * The PR snapshot the evidence holds: the next read it still needs, or the
 * whole snapshot, or why this pull request cannot be reported (head moved,
 * past a profile limit, touches `.graphloom/`).
 */
export function snapshotState(allEvidence: readonly EvidenceRecord[], pr: PullRequest, limits: Limits, excludeRoots: readonly string[] = []): SnapshotState {
  // The Publish stage reads the pull request's reviews and comments again, page by page, as its own flow: those pages are not Fetch's
  // complete chain and must never replace it (a pull request with over a thousand reviews would otherwise look unread).
  const evidence = allEvidence.filter((e) => producer(e)?.stageId !== PUBLISH_STAGE);
  const results = new Map<string, ReadResult>();
  for (const spec of READS) {
    const r = readResult(evidence, spec);
    if (r === undefined) return { state: "reading", next: spec, why: `read the ${spec.label} of ${pr.owner}/${pr.repo}#${pr.number}` };
    if (!r.complete) {
      if (r.nextCursor === null) return { state: "incompatible", problem: `the ${spec.label} could not be read whole: the list stopped without a next page`, refs: r.refs };
      return { state: "reading", next: spec, cursor: r.nextCursor, why: `read the next page of the ${spec.label}` };
    }
    results.set(spec.key, r);
  }
  const refs = [...results.values()].flatMap((r) => r.refs);
  const item = results.get("pull")!.item!;
  const head = isObject(item.head) ? item.head : {};
  const base = isObject(item.base) ? item.base : {};
  const bodyCut = textCut(item);
  const pull: PullMeta = {
    number: typeof item.number === "number" ? item.number : pr.number,
    title: str(item.title) ?? "",
    state: str(item.state) ?? "",
    url: str(item.url) ?? "",
    body: str(item.body) ?? "",
    ...(bodyCut !== undefined ? { bodyCut } : {}),
    author: str(item.author),
    labels: Array.isArray(item.labels) ? item.labels.filter((l): l is string => typeof l === "string") : [],
    draft: item.draft === true,
    merged: item.merged === true,
    head: { ref: str(head.ref), sha: str(head.sha) },
    base: { ref: str(base.ref), sha: str(base.sha) },
  };
  let files: PullFile[];
  if (pull.head.sha !== pr.head) {
    // The review pins the commit it started on (docs/design-pr-triage-loop.md §6.2): the head moved, so GitHub's file list describes
    // another commit, and the pinned commit's own diff against its merge base is read from the Git objects.
    const base = pinnedBase(allEvidence);
    if (base === undefined) return { state: "incompatible", problem: `the pull request's head is ${pull.head.sha ?? "unknown"}, not the pinned ${pr.head}, and the pinned base is not recorded, so the pinned commit's diff cannot be read locally`, refs };
    const local = localFiles(allEvidence, base, pr.head, limits.hardMaxFiles);
    if (local.state === "run") return { state: "local", commands: local.commands, why: local.why };
    if (local.state === "failed") return { state: "incompatible", problem: local.reason, refs: [...refs, ...local.refs] };
    files = local.files;
    refs.push(...local.refs);
    pull.head = { ...pull.head, sha: pr.head, ...(pull.head.sha !== null ? { liveSha: pull.head.sha } : {}) };
  } else {
    files = results.get("files")!.items.map(pullFile).filter((f): f is PullFile => f !== undefined);
  }
  // Past a `max*` limit the pull request is reviewed in large mode; only the hard caps refuse it (design §6.9).
  const refused = hardCapProblem(files, limits);
  if (refused !== undefined) return { state: "incompatible", problem: refused, refs };
  const mode = reportMode(files, limits);
  const graphloom = files.find((f) => f.path.startsWith(".graphloom/") || f.path === ".graphloom" || f.previousPath?.startsWith(".graphloom/") === true);
  if (graphloom !== undefined) {
    return { state: "incompatible", problem: `the pull request touches ${graphloom.path}: .graphloom/ holds this graph's own files and a pull request may not change it`, refs };
  }
  const commits = results.get("commits")!.items.flatMap((c) => (isObject(c) && typeof c.sha === "string" ? [{ sha: c.sha, message: str(c.message) ?? "" }] : []));
  const stack = detectStack({ number: pull.number, head: pr.head }, commits, openPullsOf(results.get("openPulls")!.items));
  return {
    state: "ready",
    snapshot: {
      pull,
      ...(stack !== undefined ? { stack } : {}),
      issues: linkedIssues(linkedIssueRefs(pull, pr), evidence),
      files,
      commits,
      reviews: results.get("reviews")!.items,
      reviewComments: results.get("reviewComments")!.items,
      threads: results.get("threads")!.items,
      conversation: conversationOf(evidence),
      checks: results.get("checks")!.items.flatMap((c) => (isObject(c) && typeof c.name === "string" ? [{ name: c.name, status: str(c.status), conclusion: str(c.conclusion) }] : [])),
      mode,
      ...(mode.mode === "large" ? { partition: partitionAreas(files, limits, excludeRoots) } : {}),
      refs,
    },
  };
}

/** The job input for a read, bounded and as complete as one call can make it. */
export function readInput(spec: ReadSpec, pr: PullRequest, cursor?: string): Record<string, unknown> {
  const base = { owner: pr.owner, repo: pr.repo };
  if (spec.key === "pull") return { ...base, number: pr.number };
  if (spec.key === "openPulls") return { ...base, state: "open", perPage: 100, maxPages: 10, ...(cursor !== undefined ? { cursor } : {}) };
  if (spec.key === "checks") return { ...base, sha: pr.head, perPage: 100, maxPages: 10, ...(cursor !== undefined ? { cursor } : {}) };
  return { ...base, number: pr.number, perPage: 100, maxPages: 10, ...(cursor !== undefined ? { cursor } : {}) };
}

/** A file's names: a rename counts under both. */
export function fileNames(f: PullFile): string[] {
  return f.previousPath !== null && f.previousPath !== f.path ? [f.path, f.previousPath] : [f.path];
}

export const isDeleted = (f: PullFile): boolean => f.status === "removed";
