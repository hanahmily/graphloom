// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The fake GitHub's branches, commits and trees as the version reads see them (docs/design-pr-maintain.md §22): which commit a branch
 * points to and since when (`/activity`), a commit's parents, and the files at a commit (GraphQL's `object(expression:)`). It holds no
 * content of its own: a file is one of the fake's `files`, at the refs they name.
 */
import { createHash } from "node:crypto";
import type { FakeFile } from "./fake-github.js";

/** A move of a branch, as GitHub's activity lists it. */
export interface FakeRefUpdate {
  /** The branch; "main" when absent. */
  ref?: string;
  before: string;
  after: string;
  /** When it landed, which is not the commit's own date. */
  timestamp: string;
  /** `push`, `merge_queue_merge`, `pr_merge`, ...; "push" when absent. */
  type?: string;
}

export interface FakeGitCommit {
  parents: string[];
  committedDate?: string;
}

const sha1 = (text: string): string => createHash("sha1").update(text).digest("hex");
const ZERO = "0".repeat(40);

/** The head of a branch no update was seeded for: it has been there since long ago. */
export const fakeBranchHead = (branch: string): string => sha1(`fake head of ${branch}`);

export interface FakeHistory {
  /** Per commit; one only an update or a branch names has no parents. */
  commits: Map<string, FakeGitCommit>;
  /** The updates of every branch, oldest first. */
  refUpdates: FakeRefUpdate[];
  /** A branch's updates, newest first. */
  updatesOf(branch: string): Required<FakeRefUpdate>[];
  headOf(branch: string): string;
  /** Whether `commit` is the branch's head or behind it: an earlier version, or an ancestor of one. */
  contains(branch: string, commit: string): boolean;
  /** GraphQL's `object(expression:)`, every field a query may ask for; null for what is not there. */
  object(expression: string): Record<string, unknown> | null;
}

/** `known` names the branches there are besides those with updates. */
export function createFakeHistory(files: FakeFile[], known: () => string[], seed: FakeRefUpdate[] = []): FakeHistory {
  const commits = new Map<string, FakeGitCommit>();
  const refUpdates = [...seed];
  const updatesOf = (branch: string): Required<FakeRefUpdate>[] => {
    const own = refUpdates.filter((u) => (u.ref ?? "main") === branch).map((u) => ({ type: "push", ...u, ref: branch }));
    return own.length > 0 ? own.reverse() : [{ ref: branch, before: ZERO, after: fakeBranchHead(branch), timestamp: "2026-01-01T00:00:00Z", type: "branch_creation" }];
  };
  const headOf = (branch: string): string => updatesOf(branch)[0]!.after;
  const branches = (): string[] => [...new Set(["main", ...known(), ...refUpdates.map((u) => u.ref ?? "main")])];
  const isCommit = (sha: string): boolean => commits.has(sha) || branches().some((b) => updatesOf(b).some((u) => u.after === sha || (u.before === sha && sha !== ZERO)));

  /** The files at a commit, by path: one seeded for the commit, or for a branch it is the head of, goes before one of every ref. */
  const at = (sha: string): Map<string, FakeFile> => {
    const out = new Map<string, FakeFile>();
    for (const own of [false, true]) {
      for (const f of files) {
        const here = f.ref === undefined ? !own : own && (f.ref === sha || (branches().includes(f.ref) && headOf(f.ref) === sha));
        if (here) out.set(f.path, f);
      }
    }
    return out;
  };
  const blobOf = (f: FakeFile): Record<string, unknown> => {
    const bytes = Buffer.isBuffer(f.content) ? f.content : Buffer.from(f.content, "utf8");
    const binary = bytes.includes(0);
    return { __typename: "Blob", oid: createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex"), byteSize: f.size ?? bytes.length, isBinary: binary, isTruncated: false, text: binary ? null : bytes.toString("utf8") };
  };
  const treeOf = (tree: Map<string, FakeFile>, dir: string): Record<string, unknown> | null => {
    const prefix = dir === "" ? "" : `${dir}/`;
    const under = [...tree].filter(([p]) => p.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1));
    if (under.length === 0) return null;
    const names = [...new Set(under.map(([p]) => p.slice(prefix.length).split("/")[0]!))];
    return {
      __typename: "Tree",
      oid: sha1(under.map(([p, f]) => `${p}\0${String(blobOf(f).oid)}`).join("\n")),
      entries: names.map((name) => {
        const file = tree.get(`${prefix}${name}`);
        if (file === undefined) return { name, type: "tree", mode: 0o040000, oid: treeOf(tree, `${prefix}${name}`)!.oid, object: { __typename: "Tree" } };
        const blob = blobOf(file);
        return { name, type: "blob", mode: file.symlink === true ? 0o120000 : 0o100644, oid: blob.oid, object: blob };
      }),
    };
  };

  return {
    commits,
    refUpdates,
    updatesOf,
    headOf,
    contains(branch, commit) {
      const seen = new Set<string>();
      const queue = updatesOf(branch).flatMap((u) => [u.after, u.before]);
      while (queue.length > 0) {
        const sha = queue.pop()!;
        if (sha === ZERO || seen.has(sha)) continue;
        if (sha === commit) return true;
        seen.add(sha);
        queue.push(...(commits.get(sha)?.parents ?? []));
      }
      return false;
    },
    object(expression) {
      const colon = expression.indexOf(":");
      const rev = colon < 0 ? expression : expression.slice(0, colon);
      const branch = /^refs\/heads\/(.+)$/.exec(rev)?.[1];
      const sha = branch === undefined ? rev : branches().includes(branch) ? headOf(branch) : undefined;
      if (sha === undefined || !isCommit(sha)) return null;
      if (colon < 0) {
        const commit = commits.get(sha);
        const parents = commit?.parents ?? [];
        return { __typename: "Commit", oid: sha, committedDate: commit?.committedDate ?? "2026-09-01T00:00:00Z", parents: { totalCount: parents.length, nodes: parents.map((oid) => ({ oid })) } };
      }
      const path = expression.slice(colon + 1);
      const tree = at(sha);
      const file = tree.get(path);
      return file !== undefined ? blobOf(file) : treeOf(tree, path);
    },
  };
}
