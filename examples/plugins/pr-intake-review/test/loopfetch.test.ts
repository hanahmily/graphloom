// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { BASE_REFRESH_SCHEMA, type EvidenceRecord, type RunView } from "@graphloom/sdk";
import { describe, expect, it } from "vitest";
import { advancePullRequest } from "../src/graph.js";
import { guardCommand, GUARD_BEHIND, GUARD_NO_HEAD, GUARD_UNRELATED } from "../src/kit/commands.js";
import { ALIGN_ID, loopFetch, pullRef } from "../src/kit/loopfetch.js";
import { REHEARSAL_HEAD, REHEARSAL_REQUEST } from "../src/rehearsal.js";
import { viewOf, type Simulation } from "./support.js";

const HEAD = REHEARSAL_HEAD;
const MB = "b".repeat(40);
const producer = { operationId: "op", stageId: "fetch", attempt: 1, purpose: "work", readOnly: false, kind: "command" };

const command = (ref: string, id: string, exitCode: number, stdoutTail = ""): EvidenceRecord => ({ ref, kind: "command", candidateDigest: "d0", payload: { producer, command: { id, argv: id === "head-guard" ? guardCommand(HEAD).argv : [id], exitCode, stdoutTail, stderrTail: "" } } });
const refresh = (ref: string, head: string, error?: string, incoming: Array<{ commit: string; subject: string }> = []): EvidenceRecord => ({ ref, kind: "other", payload: { schema: BASE_REFRESH_SCHEMA, stageId: "fetch", source: "remote", ref: pullRef(7), head, previous: "a".repeat(40), base: "a".repeat(40), rebase: false, moved: false, behind: true, fastForward: true, incoming, incomingTotal: 0, conflicts: [], conflictTotal: 0, ...(error !== undefined ? { error } : {}) } });
const run = (evidence: EvidenceRecord[], at: number) => ({ record: evidence[at]!, command: (evidence[at]!.payload as { command: never }).command });
const pull = { number: 7, head: HEAD };

describe("Fetch in a loop start (design-pr-triage-loop §2)", () => {
  it("fetches refs/pull/<N>/head when the guard finds the head missing", () => {
    const ev = [command("g1", "head-guard", GUARD_NO_HEAD)];
    expect(loopFetch(ev, pull, run(ev, 0))).toMatchObject({ state: "refresh", ref: "refs/pull/7/head" });
  });

  it("runs the guard again once the ref was fetched at the head the request names", () => {
    const ev = [command("g1", "head-guard", GUARD_NO_HEAD), refresh("r1", HEAD)];
    expect(loopFetch(ev, pull, run(ev, 0)).state).toBe("again");
  });

  it("says what is known of the new head, assuming no author's push", () => {
    const said = (incoming: Array<{ commit: string; subject: string }>) => {
      const ev = [command("g1", "head-guard", GUARD_NO_HEAD), refresh("r1", "c".repeat(40), undefined, incoming)];
      const lf = loopFetch(ev, pull, run(ev, 0));
      return lf.state === "superseded" ? lf.reason : lf.state;
    };
    const merge = said([{ commit: "c".repeat(40), subject: "Merge branch 'main' into feat/x" }, { commit: "d".repeat(40), subject: "Add x" }]);
    expect(merge).toContain(`moved from ${HEAD.slice(0, 12)} to ${"c".repeat(12)}`);
    expect(merge).toContain('the new head is a merge commit; its subject: "Merge branch \'main\' into feat/x"');
    expect(merge).not.toContain("author pushed");
    const commit = said([{ commit: "c".repeat(40), subject: "Fix the race\nsecond line" }]);
    expect(commit).toContain('the new head\'s subject: "Fix the race second line"');
    expect(commit).not.toContain("merge of the base");
    // Nothing listed: the head moved, neutrally.
    expect(said([])).toMatch(/^the pull request's head moved from \w{12} to c{12} \(refs\/pull\/7\/head\) before Fetch; the new head is a new subject$/);
  });

  it("ends superseded when the ref stands at another commit: the head moved since the loop looked", () => {
    const ev = [command("g1", "head-guard", GUARD_NO_HEAD), refresh("r1", "c".repeat(40))];
    expect(loopFetch(ev, pull, run(ev, 0))).toMatchObject({ state: "superseded", refs: ["r1"] });
  });

  it("goes to the supervisor when the fetch failed, or the head is still missing after two fetches", () => {
    let ev = [command("g1", "head-guard", GUARD_NO_HEAD), refresh("r1", "", "fatal: could not read")];
    expect(loopFetch(ev, pull, run(ev, 0))).toMatchObject({ state: "failed", retryable: true });
    ev = [refresh("r0", HEAD), refresh("r00", HEAD), command("g1", "head-guard", GUARD_NO_HEAD)];
    expect(loopFetch(ev, pull, run(ev, 2)).state).toBe("failed");
  });

  it("moves HEAD to the merge base when the pull request is behind, then runs the guard again", () => {
    let ev = [command("g1", "head-guard", GUARD_BEHIND, `${MB}\n`)];
    const step = loopFetch(ev, pull, run(ev, 0));
    expect(step).toMatchObject({ state: "align", command: { id: ALIGN_ID, argv: ["sh", "-c", expect.stringContaining("reset --soft"), ALIGN_ID, MB] } });
    ev = [...ev, command("a1", ALIGN_ID, 0, `base=${MB}\n`)];
    expect(loopFetch(ev, pull, run(ev, 0)).state).toBe("again");
    ev = [...ev.slice(0, 1), command("a1", ALIGN_ID, 1)];
    expect(loopFetch(ev, pull, run(ev, 0)).state).toBe("failed");
  });

  it("refuses histories with no merge base, and leaves every other guard result alone", () => {
    const ev = [command("g1", "head-guard", GUARD_UNRELATED)];
    expect(loopFetch(ev, pull, run(ev, 0))).toMatchObject({ state: "failed", retryable: false });
    const other = [command("g2", "head-guard", 128)];
    expect(loopFetch(other, pull, run(other, 0)).state).toBe("none");
  });
});

describe("the graph's Fetch on a loop start", () => {
  const at = (evidence: EvidenceRecord[]): RunView => viewOf({ evidence, receipts: [] } as unknown as Simulation, { task: { request: REHEARSAL_REQUEST } });

  it("asks for a read-only refresh of the pull ref, then validates Fetch on a moved head (superseded.test.ts ends the run)", () => {
    const g = command("g1", "head-guard", GUARD_NO_HEAD);
    const first = advancePullRequest(at([g]));
    expect(first.action).toMatchObject({ type: "refresh_base", refreshBase: { stageId: "fetch", ref: "refs/pull/7/head", rebase: false } });
    const moved = advancePullRequest(at([g, refresh("r1", "c".repeat(40))]));
    expect(moved.action).toMatchObject({ type: "validate", validate: { stageId: "fetch" } });
  });

  it("dispatches the one writer job again after the fetch, with the guard first", () => {
    const g = command("g1", "head-guard", GUARD_NO_HEAD);
    const again = advancePullRequest(at([g, refresh("r1", HEAD)]));
    expect(again.action.type).toBe("dispatch");
    const job = (again.action as { job: { input: { commands: Array<{ id: string }> } } }).job;
    expect(job.input.commands.map((c) => c.id)).toEqual(["head-guard", "head-checkout", "head-tree", "review-dir"]);
  });
});
