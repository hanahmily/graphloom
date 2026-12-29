// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The one head check of a review run, at the last step before Publish (docs/design-pr-triage-loop.md §6.2). A review pins the commit
 * it started on and finishes it; only here does it look at where the pull request's head stands now:
 *
 * - the head did not move: the review covers the pinned commit;
 * - it moved and the pull request's own diff is unchanged (only base merges, or a rebase carrying the same lines, `sameChange`):
 *   the review is published as it is, saying so;
 * - it moved and the author changed the pull request's own diff: one catch-up. A bounded read-only agent job (the graph's reviewer
 *   harness) reviews only the delta, the files whose own diff differs between the pinned commit and the new head, as the head
 *   shows them (base merges are not in it), and the review is published on the new head;
 * - the head moved again during the catch-up: no second one; the review says where the head stands.
 *
 * Everything is derived from the Publish stage's own records (the reads of the pull request and its files, the catch-up job's
 * result), so the graph and the validators reach the same outcome. It FAILS CLOSED the way `sameChange` does: a read that failed, a
 * head that kept moving while its files were read, a patch GitHub omitted all say "moved, not established", and the review is
 * published on the pinned commit with that said.
 */
import type { EvidenceRecord } from "@graphloom/sdk";
import { GET_PULL, PUBLISH_STAGE } from "./constants.js";
import { agentRuns, isObject, producer } from "./evidence.js";
import { wholeSentences } from "./sentences.js";
import type { PullRequest } from "./request.js";
import { sameChange, identityOf } from "./samechange.js";
import { pullFile, READS, readResult, type PullFile, type ReadSpec } from "./snapshot.js";
import { neutralize } from "./post.js";
import { UNTRUSTED_PREAMBLE, untrusted } from "./prompts.js";

const PULL = READS.find((r) => r.key === "pull")!;
const FILES = READS.find((r) => r.key === "files")!;

export const CATCHUP_SCHEMA_NAME = "catchup-v1";
/** The catch-up job's session key. */
export const CATCHUP_JOB = "catchup";
export const MAX_CATCHUP_ITEMS = 10;
const MAX_ITEM_CHARS = 1_500;
/** What the assignment carries of the delta's patches; the rest is named, not shown. */
const MAX_DELTA_CHARS = 40_000;
const MAX_FILE_CHARS = 12_000;
/** A read that failed this often is not tried again: the move is then reported, not established. */
const MAX_FAILED_READS = 2;

const text = { type: "string" };
export const CATCHUP_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["items"],
  properties: {
    items: {
      type: "array",
      items: { type: "object", additionalProperties: false, required: ["path", "line", "text"], properties: { path: text, line: { type: "integer" }, text } },
    },
  },
};

/** One new item the catch-up raised: a line the author's change added, and what is wrong with it. */
export interface CatchUpItem {
  path: string;
  line: number;
  text: string;
}

/** The author's change since the pinned commit, as the new head shows it. */
export interface Delta {
  /** The new head the delta runs to. */
  head: string;
  /** Files whose own diff is new or different at the new head. */
  files: PullFile[];
  /** Files the pull request changed at the pinned commit and no longer changes. */
  dropped: string[];
}

export interface HeadOutcome {
  kind: "unmoved" | "unrelated" | "caught-up" | "uncovered";
  /** The commit the run started on. */
  pinned: string;
  /** The commit the posted review covers: the pinned one, or the head the catch-up reached. */
  cover: string;
  /** Where the head stood at the last read. */
  live: string;
  /** The head the trigger label's removal binds to: a head the review covers or one that did not change the pull request's own diff. */
  consume: string;
  /** The line the review carries under its verdict; absent when the head did not move. */
  line?: string;
  /** New items from the delta (caught-up only). */
  items: CatchUpItem[];
  /** The pull request's files at `cover`, and the paths the delta touched: inline comments move to the body where the diff differs. */
  where?: { files: PullFile[]; delta: string[] };
  reason: string;
  refs: string[];
}

export type HeadCheck =
  /** The next read the check needs (the pull request's metadata, or a page of its files). */
  | { state: "read"; spec: ReadSpec; cursor?: string; why: string }
  /** The catch-up job over this delta is next. */
  | { state: "agent"; delta: Delta; why: string }
  | { state: "settled"; outcome: HeadOutcome };

const HEAD = /^[0-9a-f]{40}$/;
const short = (sha: string): string => sha.slice(0, 12);

const headOf = (item: Record<string, unknown> | undefined): string | undefined => {
  const sha = isObject(item?.head) ? (item!.head as { sha?: unknown }).sha : undefined;
  return typeof sha === "string" && HEAD.test(sha) ? sha : undefined;
};

/** Reads of an executor that produced no result: a failure. */
function failedReads(evidence: readonly EvidenceRecord[], spec: ReadSpec): number {
  return evidence.filter((e) => {
    if (producer(e)?.executorId !== spec.pin.id) return false;
    const github = isObject(e.payload) ? e.payload.github : undefined;
    return !(isObject(github) && (isObject(github.item) || Array.isArray(github.items)));
  }).length;
}

/** The delta: what the new head's own diff holds that the reviewed one did not. */
export function deltaOf(reviewed: readonly PullFile[], live: readonly PullFile[], head: string): Delta {
  const before = new Map(reviewed.map((f) => [f.path, identityOf(f)] as const));
  const files = live.filter((f) => !before.has(f.path) || identityOf(f) === undefined || before.get(f.path) !== identityOf(f));
  const now = new Set(live.map((f) => f.path));
  return { head, files, dropped: reviewed.filter((f) => !now.has(f.path)).map((f) => f.path) };
}

const sideText = (f: PullFile, line: number, side: "RIGHT" | "LEFT"): string | undefined =>
  f.parsed.lines.find((l) => (side === "RIGHT" ? (l.kind === "add" || l.kind === "ctx") && l.line === line : l.kind === "del" ? l.line === line : l.kind === "ctx" && l.baseLine === line))?.text;

/** Whether an inline comment of the pinned review still lies on the same line of the same text at `cover`. */
export function stillAnchored(item: { path?: string | undefined; line?: number | undefined; startLine?: number | undefined; side: "RIGHT" | "LEFT" }, pinned: readonly PullFile[], live: readonly PullFile[], delta: readonly string[]): boolean {
  if (item.path === undefined || item.line === undefined || delta.includes(item.path)) return false;
  const a = pinned.find((f) => f.path === item.path);
  const b = live.find((f) => f.path === item.path);
  if (a === undefined || b === undefined) return false;
  for (let n = item.startLine ?? item.line; n <= item.line; n += 1) {
    const x = sideText(a, n, item.side);
    if (x === undefined || x !== sideText(b, n, item.side)) return false;
  }
  return true;
}

/** The catch-up job's items that lie on a line the delta added (everything else it returned is dropped). */
export function validItems(output: unknown, delta: Delta): { items: CatchUpItem[]; dropped: number } {
  const list = isObject(output) && Array.isArray(output.items) ? output.items : [];
  const items: CatchUpItem[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    if (!isObject(raw) || typeof raw.path !== "string" || typeof raw.line !== "number" || !Number.isInteger(raw.line) || raw.line < 1 || typeof raw.text !== "string") continue;
    const f = delta.files.find((x) => x.path === raw.path);
    const body = raw.text.replace(/\s+/g, " ").trim();
    if (f === undefined || body === "" || !f.parsed.lines.some((l) => l.kind === "add" && l.line === raw.line)) continue;
    const key = `${raw.path}:${raw.line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({ path: raw.path, line: raw.line, text: wholeSentences(body, (t) => t.length <= MAX_ITEM_CHARS) ?? body });
    if (items.length >= MAX_CATCHUP_ITEMS) break;
  }
  return { items, dropped: list.length - items.length };
}

/**
 * Where the head check stands, from the Publish stage's records: the reads it needs next, the catch-up job, or the outcome. `reviewed`
 * is the file list of the pinned commit's snapshot.
 */
export function headCheck(allEvidence: readonly EvidenceRecord[], pr: Pick<PullRequest, "head">, reviewed: readonly PullFile[]): HeadCheck {
  const evidence = allEvidence.filter((e) => producer(e)?.stageId === PUBLISH_STAGE);
  const at = (ref: string): number => allEvidence.findIndex((e) => e.ref === ref);
  const settle = (o: Partial<HeadOutcome> & Pick<HeadOutcome, "kind" | "live" | "reason">): HeadCheck => ({ state: "settled", outcome: { pinned: pr.head, cover: pr.head, consume: pr.head, items: [], refs: [], ...o } });
  const unestablished = (live: string, why: string, refs: string[] = []): HeadCheck =>
    settle({ kind: "uncovered", live, reason: why, refs, line: `Reviewed at \`${short(pr.head)}\`; the head has since moved to \`${short(live)}\` (${why}).` });

  const pulls = evidence.flatMap((e) => {
    const g = isObject(e.payload) ? e.payload.github : undefined;
    return producer(e)?.executorId === GET_PULL.id && isObject(g) && isObject(g.item) ? [{ ref: e.ref, pos: at(e.ref), head: headOf(g.item) }] : [];
  });
  const first = pulls[0];
  if (first === undefined) {
    if (failedReads(evidence, PULL) >= MAX_FAILED_READS) return unestablished(pr.head, "the pull request's current head could not be read");
    return { state: "read", spec: PULL, why: "read where the pull request's head stands now: the review pins its commit, and this is the one check of the head" };
  }
  if (first.head === undefined) return unestablished(pr.head, "the pull request's current head is not a commit id", [first.ref]);
  const live = first.head;
  if (live === pr.head) return settle({ kind: "unmoved", live, reason: "the head did not move", refs: [first.ref] });

  const files = readResult(evidence, FILES);
  if (files === undefined) {
    if (failedReads(evidence, FILES) >= MAX_FAILED_READS) return unestablished(live, "its files could not be read, so whether the pull request's own diff changed is not established", [first.ref]);
    return { state: "read", spec: FILES, why: `the head moved to ${short(live)}: read the files it changes, to see whether the pull request's own diff is the reviewed one` };
  }
  if (!files.complete) {
    if (files.nextCursor === null || failedReads(evidence, FILES) >= MAX_FAILED_READS + 8) return unestablished(live, "its files could not be read whole, so whether the pull request's own diff changed is not established", files.refs);
    return { state: "read", spec: FILES, cursor: files.nextCursor, why: "read the next page of the changed files at the new head" };
  }
  const lastFile = Math.max(...files.refs.map(at));
  // The head must hold while its files are read: a read of the metadata after the last page names the same head.
  const stable = pulls.find((p) => p.pos > lastFile);
  if (stable === undefined) {
    if (failedReads(evidence, PULL) >= MAX_FAILED_READS) return unestablished(live, "its head could not be confirmed after its files were read", [...files.refs]);
    return { state: "read", spec: PULL, why: "read the pull request's head again: it must not have moved while its files were read" };
  }
  const refs = [first.ref, ...files.refs, stable.ref];
  if (stable.head !== live) return unestablished(stable.head ?? live, "the head kept moving while its files were read", refs);
  const liveFiles = files.items.flatMap((raw) => pullFile(raw) ?? []);
  if (liveFiles.length !== files.items.length) return unestablished(live, "a changed file of the current head could not be read", refs);
  const verdict = sameChange(reviewed, liveFiles);
  if (verdict.same) {
    return settle({ kind: "unrelated", live, consume: live, reason: `the head moved to ${short(live)} and ${verdict.reason}`, refs, line: `Reviewed at \`${short(pr.head)}\`; the head has since moved to \`${short(live)}\` (no change to the pull request's own diff).` });
  }

  // The author changed the pull request's own diff: one catch-up over the delta, then one look at where the head stands.
  const delta = deltaOf(reviewed, liveFiles, live);
  const unread = delta.files.filter((f) => f.patch === null && (f.patchOmitted || f.additions + f.deletions > 0));
  if (unread.length > 0) return unestablished(live, `the patch of ${unread.map((f) => f.path).slice(0, 3).join(", ")} was not given, so the change cannot be reviewed`, refs);
  const run = agentRuns(evidence, CATCHUP_SCHEMA_NAME).filter((r) => at(r.record.ref) > lastFile).at(-1);
  if (run === undefined && delta.files.length > 0) return { state: "agent", delta, why: `the author changed the pull request's own diff: review the ${delta.files.length} file${delta.files.length === 1 ? "" : "s"} of the change since ${short(pr.head)} (base merges left out), once` };
  const after = run === undefined ? stable : pulls.find((p) => p.pos > at(run.record.ref));
  if (after === undefined) {
    if (failedReads(evidence, PULL) >= MAX_FAILED_READS) return unestablished(live, "its head could not be read after the catch-up", refs);
    return { state: "read", spec: PULL, why: "read where the head stands after the catch-up: it is published on the head the catch-up reached, and a later push is the next round's" };
  }
  const all = [...refs, ...(run !== undefined ? [run.record.ref] : []), after.ref];
  const done = run === undefined ? { items: [], dropped: 0, ok: true } : run.status === "completed" ? { ...validItems(run.output, delta), ok: true } : { items: [], dropped: 0, ok: false };
  const where = { files: liveFiles, delta: delta.files.map((f) => f.path) };
  if (!done.ok) {
    return settle({ kind: "uncovered", live: after.head ?? live, reason: "the catch-up review did not complete", refs: all, line: `Reviewed at \`${short(pr.head)}\`; the head has since moved to \`${short(live)}\` with a change to the pull request's own diff that this review did not cover (its catch-up did not complete).` });
  }
  const again = after.head !== undefined && after.head !== live;
  return settle({
    kind: "caught-up",
    cover: live,
    live: after.head ?? live,
    consume: again ? pr.head : live,
    items: done.items,
    where,
    reason: `the head moved to ${short(live)} and the pull request's own diff changed (${verdict.reason})`,
    refs: all,
    line: `Reviewed at \`${short(pr.head)}\`, caught up to \`${short(live)}\`${again ? `; the head has since moved again to \`${short(after.head!)}\` (the next round's: there is one catch-up per run)` : ""}.`,
  });
}

/** What the catch-up reviewer is given: the author's change since the pinned commit, bounded, and what to report. */
export function planCatchUp(i: { pr: Pick<PullRequest, "owner" | "repo" | "number" | "head">; delta: Delta; focus: string }): string {
  let used = 0;
  let cut = 0;
  const shown = i.delta.files.map((f) => {
    const patch = f.patch ?? "";
    const room = MAX_DELTA_CHARS - used;
    if (f.patch === null || room < 200) {
      cut += f.patch === null ? 0 : 1;
      return `${f.path} (${f.status ?? "changed"}): ${f.patch === null ? "no patch from the host (binary or too large)" : "patch not shown (this review's bound)"}`;
    }
    const body = patch.length <= Math.min(MAX_FILE_CHARS, room) ? patch : `${patch.slice(0, Math.min(MAX_FILE_CHARS, room))}\n… (the patch is cut here)`;
    used += body.length;
    return untrusted(`${f.path} (${f.status ?? "changed"}), hunks at ${short(i.delta.head)}`, body);
  });
  return [
    `You review one update of ${i.pr.owner}/${i.pr.repo}#${i.pr.number}. A review of commit ${i.pr.head} was done; since then its author changed the pull request's own diff, and the head is now ${i.delta.head}. Below is only that change, the files whose own diff differs now (merges of the base branch are left out). You are read-only: change nothing. The worktree holds the reviewed commit ${short(i.pr.head)}, not the new head, so judge from the hunks.`,
    UNTRUSTED_PREAMBLE,
    `Report only NEW problems the change introduces, in ${i.focus}. Do not repeat what the earlier review said, and say nothing of code outside these hunks. Each item names a file, the head-side line number of an ADDED line of its patch (a line starting with +), and one or two sentences of what is wrong and why. Report nothing when you find nothing; at most ${MAX_CATCHUP_ITEMS} items. Return {"items": [{"path": ..., "line": ..., "text": ...}]}.`,
    ...(i.delta.dropped.length > 0 ? [`The pull request no longer changes: ${i.delta.dropped.slice(0, 20).join(", ")}.`] : []),
    ...shown,
    ...(cut > 0 ? [`${cut} more file patch${cut === 1 ? "" : "es"} not shown: they exceed the bound of ${MAX_DELTA_CHARS} characters.`] : []),
  ].join("\n\n");
}

/** The section a caught-up review adds under its verdict. */
export function catchUpSection(o: Pick<HeadOutcome, "pinned" | "cover" | "items">): string {
  const head = `The author's change since \`${short(o.pinned)}\` (merges of the base branch left out), reviewed up to \`${short(o.cover)}\`:`;
  if (o.items.length === 0) return `${head} no new item.`;
  return [`${head} ${o.items.length} new item${o.items.length === 1 ? "" : "s"}.`, ...o.items.map((x) => `- \`${neutralize(x.path)}:${x.line}\`: ${neutralize(x.text)}`)].join("\n");
}

/** The part of a graph's review plan the head check changes. */
export interface HeadPlan {
  body: string;
  comments: Array<{ path: string; line: number; side: "RIGHT" | "LEFT"; startLine?: number; body: string }>;
  items: Array<{ id: string; body: string; inline: boolean; path?: string | undefined; line?: number | undefined; startLine?: number | undefined; side: "RIGHT" | "LEFT" }>;
  firstLine: string;
  verdict: "passed" | "changes-requested";
  open: number;
  problem?: string;
}

const MAX_BODY = 40_000;
const MAX_INPUT_JSON = 240_000;

/**
 * The review plan as the head check leaves it (its `extraOpen` is the number of new items, which count as open): the line under the verdict (the head moved, and whether the review caught up), for a
 * catch-up the new items (they count as open, so the verdict line follows) and the head marker of the commit the review now covers,
 * and the inline comments that no longer lie on the same line of the same text at that commit moved into the body, where they are
 * still read. The new items are in the body only: the ledger records the pinned review's findings, and the next round re-reads.
 */
export function withHeadOutcome<T extends HeadPlan>(
  plan: T,
  o: HeadOutcome,
  a: { marker: (head: string) => string; firstLine: (open: number) => string; pinnedFiles: readonly PullFile[]; /** Lines of the body that stop being true once an item is open (a clean review's note). */ dropWhenOpen?: readonly string[] },
): T & { extraOpen: number } {
  if (o.kind === "unmoved") return { ...plan, extraOpen: 0 };
  let body = plan.body;
  let comments = plan.comments;
  let items = plan.items;
  let firstLine = plan.firstLine;
  if (o.cover !== o.pinned) body = body.replace(a.marker(o.pinned), a.marker(o.cover));
  if (o.items.length > 0) {
    firstLine = a.firstLine(plan.open + o.items.length);
    body = body.startsWith(`${plan.firstLine}\n`) ? `${firstLine}\n${body.slice(plan.firstLine.length + 1)}` : body;
    for (const drop of a.dropWhenOpen ?? []) body = body.replace(`${drop}\n\n`, "").replace(drop, "");
  }
  if (o.kind === "caught-up" && o.where !== undefined) {
    const where = o.where;
    const moved = items.filter((x) => x.inline && !stillAnchored(x, a.pinnedFiles, where.files, where.delta));
    if (moved.length > 0) {
      const ids = new Set(moved.map((x) => x.id));
      comments = comments.filter((c) => !moved.some((x) => x.body === c.body));
      items = items.map((x) => (ids.has(x.id) ? { ...x, inline: false } : x));
      const left = items.filter((x) => x.inline).length;
      body = body.replace(/\d+ items? (?:is|are) commented on the diff\./, left === 0 ? "" : `${left} item${left === 1 ? " is" : "s are"} commented on the diff.`);
      body = `${body}\n\n${moved.map((x) => x.body).join("\n\n")}`;
    }
  }
  const extra = [o.line, o.kind === "caught-up" ? catchUpSection(o) : undefined].filter((x): x is string => x !== undefined).join("\n\n");
  const cut = body.indexOf("\n\n");
  body = (cut < 0 ? `${body}\n\n${extra}` : `${body.slice(0, cut)}\n\n${extra}${body.slice(cut)}`).replace(/\n{3,}/g, "\n\n");
  const bytes = Buffer.byteLength(JSON.stringify({ body, comments }), "utf8");
  const problem = plan.problem ?? (body.length > MAX_BODY || bytes > MAX_INPUT_JSON ? `the review with its head line and the catch-up's items is ${body.length} characters (${bytes} bytes), past what one review carries` : undefined);
  // `open` and `verdict` stay the pinned review's; the graph adds `extraOpen` where it counts the new items.
  return { ...plan, body, comments, items, firstLine, extraOpen: o.items.length, ...(problem !== undefined ? { problem } : {}) };
}
