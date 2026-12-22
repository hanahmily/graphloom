// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Stacked pull requests (design-pr-review-graph.md §6.12): a head branch that carries the commits of another open pull request.
 * Decided in code from two facts, with no model: this pull request's commits and the open pull requests' heads. The other pull
 * request is the one whose head commit is among this one's commits (the deepest, when several are); the commits up to and
 * including it are inherited, the commits after it are this pull request's own.
 */
import type { PullCommit } from "./snapshot.js";

/** An open pull request, as the listing reports it. */
export interface OpenPull {
  number: number;
  title: string;
  headSha: string;
}

/** The pull request this one is stacked on, and how its commits split. */
export interface StackInfo {
  number: number;
  title: string;
  /** The other pull request's head, which this one carries. */
  headSha: string;
  /** Commits of this pull request that belong to the other one (up to and including its head). */
  inherited: number;
  /** Commits only this pull request adds. */
  own: number;
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** The open pull requests a `list-pulls` result names, as `OpenPull`s. */
export function openPullsOf(items: readonly unknown[]): OpenPull[] {
  return items.flatMap((x) => {
    if (!isObject(x) || typeof x.number !== "number") return [];
    const head = isObject(x.head) ? x.head : {};
    const sha = typeof head.sha === "string" ? head.sha : typeof x.headSha === "string" ? x.headSha : "";
    return /^[0-9a-f]{40,64}$/.test(sha) ? [{ number: x.number, title: typeof x.title === "string" ? x.title : "", headSha: sha }] : [];
  });
}

/** The stack this pull request is part of, or undefined when its commits carry no other open pull request's head. */
export function detectStack(self: { number: number; head: string }, commits: readonly PullCommit[], open: readonly OpenPull[]): StackInfo | undefined {
  let best: { pull: OpenPull; at: number } | undefined;
  for (const pull of open) {
    if (pull.number === self.number || pull.headSha === self.head) continue;
    const at = commits.findIndex((c) => c.sha === pull.headSha);
    // The other head must be strictly below this one's own head commit, or this pull request adds nothing.
    if (at < 0 || at >= commits.length - 1) continue;
    if (best === undefined || at > best.at) best = { pull, at };
  }
  return best === undefined ? undefined : { number: best.pull.number, title: best.pull.title, headSha: best.pull.headSha, inherited: best.at + 1, own: commits.length - best.at - 1 };
}

/** What the reporter is told of a stack. */
export const stackPrompt = (s: StackInfo): string =>
  `This pull request is stacked on #${s.number} ("${s.title.replace(/\s+/g, " ").slice(0, 120)}"): its branch carries that pull request's ${s.inherited} commit${s.inherited === 1 ? "" : "s"} (up to ${s.headSha.slice(0, 12)}) and adds ${s.own} of its own. In "whatsNew" set "inherited": true on each change the carried commits deliver and false on each change this pull request itself adds (read the commit messages and the diff to tell them apart); describe what is new in this pull request first, and keep the example and the files to read first about what it adds.`;
