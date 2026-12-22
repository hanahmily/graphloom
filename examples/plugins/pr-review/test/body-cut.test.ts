// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { EvidenceRecord } from "@graphloom/sdk";
import { describe, expect, it } from "vitest";
import { GET_PULL, LIST_CHECK_RUNS, LIST_PULLS, LIST_PULL_COMMITS, LIST_PULL_FILES, LIST_PULL_REVIEWS, LIST_PULL_REVIEW_COMMENTS, LIST_REVIEW_THREADS } from "../src/kit/constants.js";
import { pullText } from "../src/kit/prompts.js";
import { snapshotState, type Snapshot } from "../src/kit/snapshot.js";
import { describeCut, textCut } from "../src/kit/textcut.js";
import { REHEARSAL_HEAD } from "../src/rehearsal.js";
import { profileOf } from "./support.js";

/**
 * A long pull request body reaches the review whole (executor-github 0.10.0 returns up to GitHub's 65,536 characters),
 * and a body the read cut, flagged or cut silently by an older executor at 4,000 characters, is said to be cut.
 */
const producer = (id: string) => ({ operationId: "op", stageId: "fetch", purpose: "diagnostic", readOnly: true, kind: "command", executorId: id });
const empty = (pin: { id: string }): EvidenceRecord => ({ ref: `r-${pin.id}`, kind: "other", payload: { producer: producer(pin.id), github: { items: [], page: { startCursor: "1", nextCursor: null, complete: true } } } });
const pullRecord = (fields: Record<string, unknown>): EvidenceRecord => ({
  ref: "r-pull",
  kind: "other",
  payload: { producer: producer(GET_PULL.id), github: { item: { number: 7, title: "t", state: "open", url: "u", author: "a", labels: [], head: { ref: "h", sha: REHEARSAL_HEAD }, base: { ref: "main", sha: "b".repeat(40) }, ...fields } } },
});
const pr = { mode: "report" as const, owner: "apache", repo: "skywalking-banyandb", number: 7, head: REHEARSAL_HEAD };
const lists = [LIST_PULL_FILES, LIST_PULL_COMMITS, LIST_PULL_REVIEWS, LIST_PULL_REVIEW_COMMENTS, LIST_REVIEW_THREADS, LIST_CHECK_RUNS, LIST_PULLS].map(empty);
const snapshot = (fields: Record<string, unknown>): Snapshot => {
  const s = snapshotState([...lists, pullRecord(fields)], pr, profileOf().limits);
  if (s.state !== "ready") throw new Error(`not ready: ${JSON.stringify(s)}`);
  return s.snapshot;
};
const STATED = "## Purpose (last section)\n\nThis change also removes the legacy stream path.";
const LONG = `${"Context for the reviewer. ".repeat(240)}\n\n${STATED}`;

describe("a pull request's body in the review", () => {
  it("keeps a body past 4,000 characters whole in the snapshot, its last section included", () => {
    expect(LONG.indexOf("Purpose")).toBeGreaterThan(6_000);
    const s = snapshot({ body: LONG, bodyTruncated: false, bodyLength: LONG.length });
    expect(s.pull.body).toBe(LONG);
    expect(s.pull.bodyCut).toBeUndefined();
    // The prompt inlines the first 8,000 characters and says so: the stated purpose is matched against the whole text.
    expect(pullText(s)).toContain(STATED);
  });

  it("says when the read cut the body, outside the author's untrusted block", () => {
    const s = snapshot({ body: `${"y".repeat(65_536)}…`, bodyTruncated: true, bodyLength: 70_000 });
    expect(s.pull.bodyCut).toEqual({ shown: 65_536, length: 70_000 });
    const text = pullText(s);
    expect(text).toMatch(/<\/untrusted>\n\(The GitHub read returned only part of this body: it was cut at 65,536 characters of 70,000 \(4,464 characters missing\)\./);
  });

  it("takes an older executor's silent 4,000-character cut as cut, and a flagged whole body as whole", () => {
    expect(snapshot({ body: `${"z".repeat(4_000)}…` }).pull.bodyCut).toEqual({ shown: 4_000, length: null });
    expect(snapshot({ body: `${"z".repeat(4_000)}…`, bodyTruncated: false, bodyLength: 4_001 }).pull.bodyCut).toBeUndefined();
    expect(snapshot({ body: "short…" }).pull.bodyCut).toBeUndefined();
  });

  it("reads a commit message's flag the same way and describes a cut in words", () => {
    expect(textCut({ message: `${"m".repeat(65_536)}…`, messageTruncated: true, messageLength: 66_000 }, "message")).toEqual({ shown: 65_536, length: 66_000 });
    expect(describeCut({ shown: 4_000, length: null })).toBe("cut at 4,000 characters of an unknown length (an executor-github before 0.10.0 cut it silently)");
  });
});

describe("the open pull requests read (design §6.12)", () => {
  const sha = (c: string): string => c.repeat(40);
  const withItems = (pin: { id: string }, items: unknown[]): EvidenceRecord => ({ ref: `r-${pin.id}`, kind: "other", payload: { producer: producer(pin.id), github: { items, page: { startCursor: "1", nextCursor: null, complete: true } } } });
  const state = (open: unknown[]) => {
    const commits = ["1", "2", "3"].map((c) => ({ sha: sha(c), parents: [], message: `m${c}`, messageTruncated: false }));
    const records = lists.map((r) => (r.ref === `r-${LIST_PULL_COMMITS.id}` ? withItems(LIST_PULL_COMMITS, commits) : r.ref === `r-${LIST_PULLS.id}` ? withItems(LIST_PULLS, open) : r));
    return snapshotState([...records, pullRecord({ head: { ref: "h", sha: sha("3") } })], { ...pr, head: sha("3") }, profileOf().limits);
  };
  it("marks a pull request stacked on another open one whose head its commits carry", () => {
    const s = state([{ number: 5, title: "base work", head: { sha: sha("2") } }]);
    expect(s.state === "ready" && s.snapshot.stack).toEqual({ number: 5, title: "base work", headSha: sha("2"), inherited: 2, own: 1 });
  });
  it("is not stacked when no open pull request's head is among its commits", () => {
    const s = state([{ number: 5, title: "other", head: { sha: sha("9") } }]);
    expect(s.state === "ready" && s.snapshot.stack).toBeUndefined();
  });
});
