// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The issue a pull request fixes (design-pr-review-graph.md §6.14). The description is read for this link, by plugin code, and for
 * nothing else that reaches a report; the issue's own text, which its reporter wrote before the change existed, is what the report may
 * use to tell the problem. Reading it is a help, never a condition: an issue that cannot be read leaves the report to the code.
 */
import { executorFailureOf, type EvidenceRecord } from "@graphloom/sdk";
import { GET_ISSUE, PUBLISH_STAGE } from "./constants.js";
import { isObject, producer } from "./evidence.js";

/** The most issues Fetch reads: a pull request that closes more is unusual, and each is one read. */
export const MAX_LINKED_ISSUES = 3;

export interface IssueRef {
  owner: string;
  repo: string;
  number: number;
}

export interface LinkedIssue extends IssueRef {
  title: string;
  body: string;
}

/** GitHub's closing keywords before `#10`, `owner/repo#10` or an issue's URL on github.com, as the GitHub executor reads them. */
const CLOSING =
  /(?<![A-Za-z0-9_/-])(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)(?::[ \t]*|[ \t]+:?[ \t]*)(?:([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})#(\d{1,10})|#(\d{1,10})|https?:\/\/github\.com\/([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})\/issues\/(\d{1,10}))(?![A-Za-z0-9_])/gi;

/** The issues the pull request's title and description say it fixes, in order, each once. */
export function linkedIssueRefs(pull: { title: string; body: string }, home: { owner: string; repo: string }): IssueRef[] {
  const out = new Map<string, IssueRef>();
  for (const m of `${pull.title}\n${pull.body.replace(/<!--[\s\S]*?-->/g, "")}`.matchAll(CLOSING)) {
    const ref = m[3] !== undefined ? { owner: m[1]!, repo: m[2]!, number: Number(m[3]) } : m[4] !== undefined ? { owner: home.owner, repo: home.repo, number: Number(m[4]) } : { owner: m[5]!, repo: m[6]!, number: Number(m[7]) };
    if (ref.number >= 1) out.set(`${ref.owner}/${ref.repo}#${ref.number}`.toLowerCase(), ref);
  }
  return [...out.values()].slice(0, MAX_LINKED_ISSUES);
}

/**
 * The linked issues a run may read: those of the pull request's own repository and of the tracker the profile names, and none of a
 * repository the profile calls private. The description is anyone's text, and what is read may be told in a public report, so it does
 * not choose the repository.
 */
export function readableIssues(refs: readonly IssueRef[], home: { owner: string; repo: string }, profile: { issues?: { owner: string; repo: string } | undefined; privateRepos: readonly string[] }): IssueRef[] {
  const name = (r: { owner: string; repo: string }): string => `${r.owner}/${r.repo}`.toLowerCase();
  const open = new Set([name(home), ...(profile.issues !== undefined ? [name(profile.issues)] : [])]);
  for (const p of profile.privateRepos) open.delete(p.toLowerCase());
  return refs.filter((r) => open.has(name(r)));
}

const same = (a: IssueRef, b: IssueRef): boolean => a.number === b.number && a.owner.toLowerCase() === b.owner.toLowerCase() && a.repo.toLowerCase() === b.repo.toLowerCase();

/** The issue reads the evidence holds: the ones that returned an issue, by the issue asked for, and how many failed. */
function issueReads(evidence: readonly EvidenceRecord[]): { read: Array<{ ref: IssueRef; item: Record<string, unknown> }>; failed: number } {
  const read: Array<{ ref: IssueRef; item: Record<string, unknown> }> = [];
  let failed = 0;
  for (const e of evidence) {
    const by = producer(e);
    if (by?.executorId !== GET_ISSUE.id || by.stageId === PUBLISH_STAGE) continue;
    const github = isObject(e.payload) && isObject(e.payload.github) ? e.payload.github : {};
    const query = isObject(github.query) ? github.query : {};
    if (executorFailureOf(e) !== undefined || !isObject(github.item) || typeof query.owner !== "string" || typeof query.repo !== "string" || typeof query.number !== "number") failed += 1;
    else read.push({ ref: { owner: query.owner, repo: query.repo, number: query.number }, item: github.item });
  }
  return { read, failed };
}

/** The next linked issue Fetch has not tried to read. A read that failed is in the evidence and is not repeated. */
export function nextIssueRead(refs: readonly IssueRef[], evidence: readonly EvidenceRecord[]): IssueRef | undefined {
  const { read, failed } = issueReads(evidence);
  return refs.filter((r) => !read.some((x) => same(x.ref, r)))[failed];
}

/** The linked issues the evidence holds. A read that failed, or a number that is a pull request, gives none. */
export function linkedIssues(refs: readonly IssueRef[], evidence: readonly EvidenceRecord[]): LinkedIssue[] {
  const { read } = issueReads(evidence);
  return refs.flatMap((ref) => {
    const item = read.filter((x) => same(x.ref, ref)).at(-1)?.item;
    if (item === undefined || (typeof item.url === "string" && item.url.includes("/pull/"))) return [];
    return [{ ...ref, title: typeof item.title === "string" ? item.title : "", body: typeof item.body === "string" ? item.body : "" }];
  });
}
