// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { EvaluateOutcome } from "@graphloom/loop";
import type { HubStatus, HubSubmission, LoopCandidate } from "@graphloom/sdk";
import { hubRequest } from "../src/hub-client.js";
import { blockerCommands, HubEvents, shellQuote, type HubAckReply, type HubEvent, type HubInboxReply, type HubWaitReply } from "../src/hub-events.js";
import { missingApprovalInputs, serveHub } from "../src/hub-server.js";
import { hubCommand } from "../src/hub-cli.js";
import { loopCommand } from "../src/loop-cli.js";
import { cursorFile, HUB_WAIT_TIMEOUT_EXIT, hubAcknowledge, hubInbox, hubWait, type WaitOptions } from "../src/hub-wait.js";
import { fakeInput, passingDoctor, socketEnvironment } from "./hub-test-env.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });
async function temporary(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A submission as the hub's status lists it, in `state`. */
function submission(over: Partial<HubSubmission> = {}): HubSubmission {
  return {
    id: "s-1", runId: "r-1", hubId: "hub-wait-test", acceptedAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", requestDigest: "x", contentDigest: "y",
    input: { taskFile: "/t/task.yaml", taskPath: "/t/task.yaml", repoPath: "/repo", baseCommit: "a".repeat(40), bundlePath: "/b", bundleDigest: "d", runtimePath: "/r" } as HubSubmission["input"],
    desiredAction: "execute", state: "queued", queueSequence: 1, generation: 0, automaticResumes: 0,
    retry: { automatic: true, maxAutomaticResumes: 5, maxElapsedMs: 60000, baseDelayMs: 1000, maxDelayMs: 10000 }, failureRepeats: 0, progressRevision: 0, journalBytes: 0, ...over,
  };
}
const status = (...submissions: HubSubmission[]): HubStatus => ({ hubId: "hub-wait-test", maxConcurrentRuns: 3, occupiedSlots: 0, submissions });
const observation = (status: string, extra: Record<string, unknown> = {}) => ({ protocolVersion: 1 as const, observedAt: "2026-12-01T00:00:00Z", stateRevision: 2, progressRevision: 1, status, ...extra });
const typed = (events: HubEvent[]) => events.filter((event) => event.type !== "submission.moved" && event.type !== "hub.capacity");

describe("the event log", () => {
  it("records each submission event with its severity and next commands, and raises nothing for what the first capture already found", async () => {
    const dir = await temporary("gl-hub-events-");
    const events = await HubEvents.open(dir, "hub-wait-test");
    // Already blocked when the history starts: recorded as the baseline, not raised as new.
    await events.capture(status(submission({ id: "s-old", runId: "r-old", state: "blocked", blocker: "old news" })));
    expect(typed(events.read(0).events)).toEqual([]);
    const question = "the supervisor stopped. Waiting for the operator's answer to question q1: which base? Answer: graphloom hub resume s-b --answer q1 --text \"<answer>\"; or decline: graphloom hub resume s-b --decline q1 --reason \"<why>\"";
    await events.capture(status(
      submission({ id: "s-b", runId: "r-b", state: "blocked", blocker: question, key: "loop:nightly:github:o/r#1:0", subject: "github:o/r#1" }),
      submission({ id: "s-ok", runId: "r-ok", state: "succeeded", observation: observation("succeeded") }),
      submission({ id: "s-skip", runId: "r-skip", state: "succeeded", observation: observation("succeeded", { outcome: { label: "skipped", summary: "a pull request already closes it" } }) }),
      // A run whose base a refresh moved: its own commits are logged from where they sit now, not from the captured base.
      submission({ id: "s-moved", runId: "r-moved", state: "succeeded", observation: observation("succeeded", { runBase: "b".repeat(40) }) }),
      // A success its graph says leaves nothing to deliver (it pushed itself): news, with no branch to deliver.
      submission({ id: "s-pushed", runId: "r-pushed", state: "succeeded", observation: observation("succeeded", { outcome: { label: "pushed", summary: "pushed 1234 to fix/7", nothingToDeliver: true } }) }),
      // A success whose graph reported its delivery as data: the event names that branch and commit, not the run's own worktree branch.
      submission({ id: "s-del", runId: "r-del", state: "succeeded", observation: observation("succeeded", { runBase: "c".repeat(40), outcome: { label: "delivered", summary: "acceptance: 3 met", delivery: { branch: "fix/14431", commit: "869712f09abc", bodyArtifact: "artifacts/reports/op-9/deliver.out" } } }) }),
      // A delivery the run also published: the event names where.
      submission({ id: "s-pub", runId: "r-pub", state: "succeeded", observation: observation("succeeded", { runBase: "c".repeat(40), outcome: { label: "delivered", summary: "acceptance: 1 met", delivery: { branch: "fix/1", commit: "869712f09abc", url: "https://github.com/o/r/pull/9", number: 9 } } }) }),
      submission({ id: "s-f", runId: "r-f", state: "failed", blocker: "terminal: budget exhausted" }),
      submission({ id: "s-c", runId: "r-c", state: "canceled" }),
      submission({ id: "s-m", runId: "r-m", state: "waiting", lastLaunchMemory: { launchId: "l-1", recordedAt: "2026-12-01T00:00:00Z", oom: 1, oomKills: 1 } as NonNullable<HubSubmission["lastLaunchMemory"]> }),
      submission({ id: "s-q", runId: "r-q", state: "running" }),
    ));
    const all = events.read(0).events;
    const byId = (id: string, type: string) => all.find((event) => event.submissionId === id && event.type === type)!;
    expect(byId("s-b", "submission.blocked")).toMatchObject({ severity: "attention", loop: "nightly", subject: "github:o/r#1",
      next: ["graphloom hub inspect s-b", "graphloom hub resume s-b --answer q1 --text \"<answer>\"", "graphloom hub resume s-b --decline q1 --reason \"<why>\""] });
    expect(byId("s-ok", "submission.succeeded")).toMatchObject({ severity: "attention", message: expect.stringContaining("deliver branch graphloom/r-ok of /repo"),
      next: ["graphloom inspect r-ok", `git -C /repo log --oneline ${"a".repeat(40)}..graphloom/r-ok`, "graphloom hub archive s-ok"] });
    expect(byId("s-del", "submission.succeeded")).toMatchObject({ severity: "attention", outcome: "delivered",
      message: "s-del · r-del · succeeded (delivered): acceptance: 3 met; delivered branch fix/14431 at 869712f09abc of /repo; report: artifacts/reports/op-9/deliver.out",
      next: ["graphloom inspect r-del", `git -C /repo log --oneline ${"c".repeat(40)}..fix/14431`, "git -C /repo show --stat 869712f09abc", "graphloom hub archive s-del"] });
    expect(byId("s-del", "submission.succeeded").message).not.toContain("graphloom/r-del");
    expect(byId("s-pub", "submission.succeeded").message).toBe("s-pub · r-pub · succeeded (delivered): acceptance: 1 met; delivered branch fix/1 at 869712f09abc of /repo; published: https://github.com/o/r/pull/9 (#9)");
    expect(byId("s-skip", "submission.succeeded")).toMatchObject({ severity: "info", outcome: "skipped", message: expect.stringContaining("a pull request already closes it") });
    expect(byId("s-moved", "submission.succeeded").next).toEqual(["graphloom inspect r-moved", `git -C /repo log --oneline ${"b".repeat(40)}..graphloom/r-moved`, "graphloom hub archive s-moved"]);
    expect(byId("s-pushed", "submission.succeeded")).toMatchObject({ severity: "info", outcome: "pushed", message: "s-pushed · r-pushed · succeeded (pushed): pushed 1234 to fix/7; nothing to deliver", next: ["graphloom hub inspect s-pushed", "graphloom hub archive s-pushed"] });
    expect(byId("s-f", "submission.failed")).toMatchObject({ severity: "attention", next: expect.arrayContaining(["graphloom hub logs s-f"]) });
    expect(byId("s-c", "submission.canceled")).toMatchObject({ severity: "attention" });
    // Killed for memory while the hub retries it by itself (waiting): news, nothing waits for the operator.
    expect(byId("s-m", "submission.memory-killed")).toMatchObject({ severity: "info", message: expect.stringContaining("killed for memory") });
    expect(byId("s-q", "submission.moved")).toMatchObject({ severity: "info", next: [] });
    for (const event of all) expect(event.id).toBe(`e${event.sequence}`);
    // The same state again raises nothing; a new blocker while blocked does.
    const cursor = events.read().cursor;
    await events.capture(status(submission({ id: "s-b", runId: "r-b", state: "blocked", blocker: question, key: "loop:nightly:github:o/r#1:0", subject: "github:o/r#1" })));
    expect(typed(events.read(cursor).events)).toEqual([]);
    await events.capture(status(submission({ id: "s-b", runId: "r-b", state: "blocked", blocker: "approval publish: graphloom hub resume s-b --approve publish", key: "loop:nightly:github:o/r#1:0" })));
    expect(typed(events.read(cursor).events)).toEqual([expect.objectContaining({ type: "submission.blocked", next: ["graphloom hub inspect s-b", "graphloom hub resume s-b --approve publish"] })]);
    // Durable: a reopened history has the same ids and raises nothing again.
    const reopened = await HubEvents.open(dir, "hub-wait-test");
    expect(reopened.read(0).events.map((event) => event.id)).toEqual(events.read(0).events.map((event) => event.id));
  });

  it("ends a success's message with what the run cost when it reported it, and leaves unknown figures out (docs/design-run-hub.md §8.3)", async () => {
    const events = await HubEvents.open(await temporary("gl-hub-events-"), "hub-wait-test");
    await events.capture(status());
    const cost = (over: Record<string, unknown>) => ({ tokens: { input: 200_000, output: 50_000, cacheRead: 900_000, cacheWrite: 50_000, total: 1_200_000 }, tokensComplete: true, costUsd: null, costComplete: false, interventions: 3, wallMs: 1, runningMs: 1, since: "intake", ...over });
    await events.capture(status(
      submission({ id: "s-c1", runId: "r-c1", state: "succeeded", observation: observation("succeeded", { outcome: { label: "pushed", summary: "pushed", nothingToDeliver: true }, cost: cost({}) }) }),
      submission({ id: "s-c2", runId: "r-c2", state: "succeeded", observation: observation("succeeded", { cost: cost({ tokensComplete: false, interventions: 1 }) }) }),
      submission({ id: "s-c3", runId: "r-c3", state: "succeeded", observation: observation("succeeded", { cost: cost({ tokens: null, interventions: null }) }) }),
    ));
    const message = (id: string) => typed(events.read(0).events).find((e) => e.submissionId === id)!.message;
    expect(message("s-c1")).toBe("s-c1 · r-c1 · succeeded (pushed): pushed; nothing to deliver · 1.2M tokens, 3 interventions");
    expect(message("s-c2")).toBe("s-c2 · r-c2 · succeeded; deliver branch graphloom/r-c2 of /repo · at least 1.2M tokens, 1 intervention");
    // A run that predates the cost ledger says nothing about its cost rather than zero.
    expect(message("s-c3")).toBe("s-c3 · r-c3 · succeeded; deliver branch graphloom/r-c3 of /repo");
  });

  it("raises submission.plugin-defect (attention, with the next commands) for a run blocked on a final plugin defect, not submission.blocked", async () => {
    const events = await HubEvents.open(await temporary("gl-hub-events-"), "hub-wait-test");
    await events.capture(status());
    const blocker = "undeclared edge: the graph acted for update but the tail is route; out-edges of route: route → hold";
    const defect = submission({ id: "s-d", runId: "r-d", state: "blocked", blocker, key: "loop:banyandb-prs:github:o/r#9@abc:0", subject: "github:o/r#9", observation: observation("stopped", { blocker, continuation: { kind: "operator", cause: "plugin-defect", evidenceRefs: [] } }) });
    await events.capture(status(defect));
    const raised = typed(events.read(0).events);
    expect(raised).toEqual([expect.objectContaining({ type: "submission.plugin-defect", severity: "attention", loop: "banyandb-prs", subject: "github:o/r#9", message: expect.stringContaining("undeclared edge"), next: ["graphloom hub inspect s-d", "graphloom hub logs s-d", "graphloom hub resume s-d --update-plugin", "graphloom hub cancel s-d"] })]);
    // An operator stop that is not a defect stays a plain blocked event.
    await events.capture(status(defect, submission({ id: "s-u", runId: "r-u", state: "blocked", blocker: "needs you", observation: observation("stopped", { continuation: { kind: "operator", cause: "unknown", evidenceRefs: [] } }) })));
    expect(typed(events.read(0).events).map((e) => `${e.submissionId}:${e.type}`)).toEqual(["s-d:submission.plugin-defect", "s-u:submission.blocked"]);
  });

  it("raises submission.possible-defect (attention, triage first, no answer command) for a block that names no decision, and resolves it when the submission leaves blocked", async () => {
    const events = await HubEvents.open(await temporary("gl-hub-events-"), "hub-wait-test");
    await events.capture(status());
    const blocker = "Possible defect, a loop: this stop repeats the blocker the operator already answered (question grain, answer ev-4)";
    const loopy = submission({ id: "s-p", runId: "r-p", state: "blocked", blocker, key: "loop:banyandb-issues:github:o/r#5:0", subject: "github:o/r#5", observation: observation("stopped", { blocker, continuation: { kind: "operator", cause: "possible-defect", evidenceRefs: [] } }) });
    await events.capture(status(loopy));
    const raised = typed(events.read(0).events);
    expect(raised).toEqual([expect.objectContaining({ type: "submission.possible-defect", severity: "attention", loop: "banyandb-issues", subject: "github:o/r#5", message: expect.stringContaining("triage it as a bug"), next: ["graphloom hub inspect s-p", "graphloom inspect r-p", "graphloom hub logs s-p", "graphloom hub cancel s-p"] })]);
    expect(raised[0]!.next!.join(" ")).not.toContain("--answer");
    await events.capture(status(submission({ id: "s-p", runId: "r-p", state: "queued", generation: 1, key: "loop:banyandb-issues:github:o/r#5:0" })));
    expect(typed(events.read(0).events)[0]).toMatchObject({ resolvedReason: "submission s-p is queued" });
  });

  it("builds a blocked approval's commands from its declared inputs, not from the blocker's text, and keeps a long blocker's lines whole", async () => {
    const events = await HubEvents.open(await temporary("gl-hub-events-"), "hub-wait-test");
    await events.capture(status());
    const pick = { id: "pick", description: "Pick a side", inputs: [{ name: "item", pattern: "[A-Z][0-9]+", required: true }, { name: "side", pattern: "left|right", required: true, description: "Which side stands" }, { name: "note" }] };
    // The run's blocker: long cases, then its own (example) command on the last line, which a mid-line cut once truncated.
    const blocker = [`Decide on A7.`, `Case one: ${"x".repeat(1400)}`, `Case two: ${"y".repeat(1400)}`, "Rule on it: graphloom hub resume s-a --approve pick --input item=A7 --input side=left (or side=right)", "Or: graphloom hub resume s-a --decline pick --reason \"…\""].join("\n");
    await events.capture(status(submission({ id: "s-a", runId: "r-a", state: "blocked", blocker, observation: observation("stopped", { blocker, approvals: [pick] }) })));
    const event = typed(events.read(0).events).find((e) => e.submissionId === "s-a")!;
    expect(event).toMatchObject({ type: "submission.blocked", approvals: [pick] });
    expect(event.next).toEqual([
      "graphloom hub inspect s-a",
      "graphloom hub resume s-a --approve pick --input item=<[A-Z][0-9]+> --input side=<left|right> [--input note=<note>]",
      'graphloom hub resume s-a --decline pick [--reason "<why>"]',
    ]);
    // The message is cut at a line boundary, saying where the rest is; never inside a line.
    expect(event.message).toMatch(/\n…\(clipped; graphloom hub inspect s-a shows the whole blocker\)$/);
    expect(event.message).not.toContain("Rule on it");
    // Without declared approvals (an owning runtime that predates them) the blocker's own whole commands are named.
    await events.capture(status(submission({ id: "s-o", runId: "r-o", state: "blocked", blocker, observation: observation("stopped", { blocker }) })));
    expect(typed(events.read(0).events).find((e) => e.submissionId === "s-o")!.next).toEqual([
      "graphloom hub inspect s-o",
      "graphloom hub resume s-o --approve pick --input item=A7 --input side=left",
      'graphloom hub resume s-o --decline pick --reason "…"',
    ]);
    // An approval with eight required inputs and long patterns: its approve command is kept whole.
    const wide = { id: "wide", inputs: Array.from({ length: 8 }, (_, i) => ({ name: `input-${i}`, pattern: `(${"a".repeat(36)}|${"b".repeat(36)})`, required: true })) };
    await events.capture(status(submission({ id: "s-w", runId: "r-w", state: "blocked", blocker: "decide: --approve wide", observation: observation("stopped", { blocker: "decide: --approve wide", approvals: [wide] }) })));
    const approve = typed(events.read(0).events).find((e) => e.submissionId === "s-w")!.next[1]!;
    expect(approve.length).toBeGreaterThan(600);
    expect(approve).toMatch(/--input input-7=<\(a{36}\|b{36}\)>$/);
    // An approve missing a required input is refused by the hub at once, as the controller would refuse it.
    const blocked = submission({ id: "s-a", runId: "r-a", state: "blocked", observation: observation("stopped", { blocker, approvals: [pick] }) });
    expect(missingApprovalInputs(blocked, "pick", { item: "A7" })).toBe('approval "pick" needs input side: --input side=<left|right> (Which side stands); nothing was recorded (graphloom hub inspect s-a lists every input)');
    expect(missingApprovalInputs(blocked, "pick", { item: "A7", side: "left" })).toBeUndefined();
    expect(missingApprovalInputs(blocked, "other", {})).toBeUndefined();
  });

  it("makes a success with nothing to deliver (no repository, a rehearsal) info, keeps failures attention, and names the hub's resume for a plain run resume", async () => {
    const events = await HubEvents.open(await temporary("gl-hub-events-"), "hub-wait-test");
    await events.capture(status());
    await events.capture(status(submission({ id: "s-j", runId: "r-j", state: "succeeded", observation: observation("succeeded") })), { repository: () => false });
    expect(events.read(0).events.find((event) => event.type === "submission.succeeded")).toMatchObject({ severity: "info", message: expect.stringContaining("nothing to deliver"), next: ["graphloom hub inspect s-j", "graphloom hub archive s-j"] });
    // A rehearsal's success is news too; failures still need the operator, for every graph.
    const rehearsalInput = { ...submission().input, rehearsal: {} };
    await events.capture(status(
      submission({ id: "s-rh", runId: "r-rh", state: "succeeded", observation: observation("succeeded"), input: rehearsalInput }),
      submission({ id: "s-rf", runId: "r-rf", state: "failed", input: rehearsalInput }),
      submission({ id: "s-nf", runId: "r-nf", state: "failed" }),
    ), { repository: () => false });
    const after = events.read(0).events;
    expect(after.find((event) => event.submissionId === "s-rh")).toMatchObject({ type: "submission.succeeded", severity: "info", rehearsal: true, next: ["graphloom hub inspect s-rh", "graphloom hub archive s-rh"] });
    expect(after.find((event) => event.submissionId === "s-rf")).toMatchObject({ type: "submission.failed", severity: "attention" });
    expect(after.find((event) => event.submissionId === "s-nf")).toMatchObject({ type: "submission.failed", severity: "attention" });
    expect(blockerCommands("reconcile it, then `graphloom resume r-9 --reconciled`: maybe", "s-9")).toEqual(["graphloom hub resume s-9 --reconciled"]);
    expect(blockerCommands("restore it, or resume with --toolchain go=1.22 to move it", "s-9")).toEqual([]);
    expect(shellQuote("/home/me/my repo/it's")).toBe("'/home/me/my repo/it'\\''s'");
    expect(shellQuote("/repo/a-b_c.d")).toBe("/repo/a-b_c.d");
  });

  it("keeps unacknowledged attention events past the move retention, drops them once acknowledged, and reports the gap", async () => {
    const events = await HubEvents.open(await temporary("gl-hub-events-"), "hub-wait-test");
    await events.capture(status());
    await events.capture(status(submission({ id: "s-c", runId: "r-c", state: "canceled" })));
    const canceled = events.read(0).events.find((event) => event.type === "submission.canceled")!;
    for (let index = 0; index < 600; index++) await events.capture({ ...status(), maxConcurrentRuns: index % 2 });
    expect(events.inbox({ all: true }, false).events.map((event) => event.id)).toEqual([canceled.id]);
    expect(events.read(0).gap).toBe(true);
    expect(events.poll({ since: 0, scope: { all: true }, until: "attention" })).toMatchObject({ gap: true, events: [expect.objectContaining({ id: canceled.id })] });
    expect(await events.acknowledge({ ids: [canceled.id, "e999999"] })).toEqual({ acknowledged: [canceled.id], already: [], unknown: ["e999999"] });
    // Acknowledged, it is an ordinary event again: retention drops it with the oldest moves.
    expect(events.read(0).events.some((event) => event.id === canceled.id)).toBe(false);
    expect(await events.acknowledge({ ids: [canceled.id] })).toMatchObject({ unknown: [canceled.id] });
  });

  it("lists every retained unacknowledged attention event in the inbox, not a page of it", async () => {
    const events = await HubEvents.open(await temporary("gl-hub-events-"), "hub-wait-test");
    await events.capture(status());
    await events.capture(status(...Array.from({ length: 1100 }, (_, index) => submission({ id: `s-${index}`, runId: `r-${index}`, state: "canceled" }))));
    const inbox = events.inbox({ all: true }, false).events;
    expect(inbox).toHaveLength(1100);
    expect(inbox.at(-1)?.submissionId).toBe("s-1099");
  });

  it("reads a version 1 history as moves and raises nothing for what it already knew", async () => {
    const dir = await temporary("gl-hub-events-");
    const v1 = { version: 1, hubId: "hub-wait-test", sequence: 7, marks: {}, events: [{ sequence: 7, at: "2026-12-01T00:00:00Z", kind: "blocked", submissionId: "s-1", runId: "r-1", message: "s-1 · r-1 · blocked" }] };
    await writeFile(path.join(dir, "events.json"), JSON.stringify(v1));
    const events = await HubEvents.open(dir, "hub-wait-test");
    expect(events.read(6).events).toEqual([expect.objectContaining({ id: "e7", type: "submission.moved", severity: "info", next: [] })]);
    await events.capture(status(submission({ state: "blocked", blocker: "x" })));
    expect(typed(events.read(7).events)).toEqual([]);
    expect(JSON.parse(await readFile(path.join(dir, "events.json"), "utf8"))).toMatchObject({ version: 2, seeded: true });
  });

  it("resolves a wait when a matching event is appended, not for others, and at the timeout with the cursor", async () => {
    const events = await HubEvents.open(await temporary("gl-hub-events-"), "hub-wait-test");
    await events.capture(status());
    const start = events.read().cursor;
    const waiting = events.wait({ since: start, scope: { loops: [], submissions: ["s-2"] }, until: "attention" }, 10_000);
    await events.capture(status(submission({ id: "s-1", state: "canceled" }), submission({ id: "s-2", state: "running" })));
    await events.capture(status(submission({ id: "s-1", state: "canceled" }), submission({ id: "s-2", state: "failed" })));
    const reply = await waiting;
    expect(reply.events).toEqual([expect.objectContaining({ submissionId: "s-2", type: "submission.failed" })]);
    expect(reply.cursor).toBe(events.read().cursor);
    const timedOut = await events.wait({ since: reply.cursor, scope: { all: true }, until: "attention" }, 20);
    expect(timedOut).toMatchObject({ timedOut: true, events: [], cursor: reply.cursor });
  });
});

/** A synthetic bundle `g` (no repository) with a loop `nightly` definition, as the loop tests build it. */
async function loopWork(): Promise<{ work: string; file: string; manifest: string }> {
  const work = await temporary("gl-hub-wait-loop-");
  await mkdir(path.join(work, "plugins"), { recursive: true });
  await mkdir(path.join(work, "bundles", "v1"), { recursive: true });
  await mkdir(path.join(work, "profiles"));
  await symlink(path.join(work, "bundles", "v1"), path.join(work, "plugins", "g"));
  const manifest = path.join(work, "plugins", "g", "graphloom.manifest.json");
  await writeFile(manifest, JSON.stringify({ graphId: "g", version: "1.0.0", sdkProtocol: 1, entryPoints: { createGraph: "./index.mjs" }, repository: "none", loop: { protocol: 1, reads: [] } }));
  await writeFile(path.join(work, "plugins", "g", "index.mjs"), "export function createGraph() { return {}; }\n");
  await writeFile(path.join(work, "profiles", "p.json"), JSON.stringify({ name: "p" }));
  const file = path.join(work, "nightly.json");
  await writeFile(file, JSON.stringify({ name: "nightly", every: "1h", graph: "g", profile: "p", sink: "hub", limits: { maxStartsPerTick: 5, maxLiveRuns: 5, maxStartsPerDay: 50 }, task: { request: "Handle {key}." } }));
  return { work, file, manifest };
}
/** The manifest at a new version with a changed contract (the loop's reads): a real change, not a version-only one, which a tick accepts. */
const changedManifest = (original: string, version: string) => original.replace("1.0.0", version).replace('"reads":[]', '"reads":["acme/list"]');
const transcript = { protocol: 1 as const, now: "", rounds: [] };
const candidates = (...keys: string[]): EvaluateOutcome => ({ kind: "candidates", candidates: keys.map((key): LoopCandidate => ({ key, taskArgs: [] })), transcript });

async function loopHub(over: Record<string, unknown> = {}, slots = 0) {
  const next = { outcome: candidates("a") };
  const env = await socketEnvironment(cleanups, slots, undefined, fakeInput, undefined, undefined, { loopEvaluate: async () => next.outcome, loopTimer: { every: () => () => undefined } });
  const { file, manifest } = await loopWork();
  if (Object.keys(over).length > 0) await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), ...over }));
  await hubRequest("POST", "/v1/loops", { definitionPath: file }, env.socket);
  await hubRequest("POST", "/v1/loops/nightly/enable", {}, env.socket);
  const tick = async () => {
    const { tickId } = await hubRequest<{ tickId: string }>("POST", "/v1/loops/nightly/tick", {}, env.socket);
    for (let i = 0; i < 500; i++) {
      const reply = await hubRequest<{ status: string }>("GET", `/v1/loops/nightly/ticks/${tickId}`, undefined, env.socket);
      if (reply.status !== "running") return reply;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("tick did not finish");
  };
  // The whole retained trace, resolved events included (a wait never hands out a resolved one).
  const all = async () => (await hubRequest<{ events: HubEvent[] }>("GET", "/v1/events?since=0", undefined, env.socket)).events;
  return { ...env, next, file, manifest, tick, all };
}

describe("a blocked run of a loop with hold: subject (docs/design-loop.md section 8.1)", () => {
  it("raises one attention event naming the subject, holds nothing, and is not raised again for the same run", async () => {
    const h = await loopHub({ hold: "subject" }, 1);
    await h.tick();
    const started = (await h.all()).find((event) => event.type === "loop.started")!;
    const sid = started.submissionId!;
    const hub = h.service.hub;
    for (let i = 0; i < 100 && hub.inspect(sid).launch?.phase !== "granted"; i++) { await hub.tick(); await new Promise((r) => setTimeout(r, 5)); }
    const seen = { protocolVersion: 1, observedAt: new Date().toISOString(), stateRevision: 1, progressRevision: 1, status: "stopped", continuation: { kind: "operator", cause: "question", evidenceRefs: [] } };
    h.driver.executions.set(hub.inspect(sid).launch!.id, { execution: "drained", ownerGone: true, externalStopped: true, observation: seen } as never);
    for (let i = 0; i < 100 && hub.inspect(sid).state !== "blocked"; i++) { await hub.tick(); await new Promise((r) => setTimeout(r, 5)); }
    expect(hub.inspect(sid).state).toBe("blocked");
    await h.tick(); await h.tick();
    const events = await h.all();
    expect(events.filter((event) => event.type === "loop.held")).toEqual([]);
    expect(events.filter((event) => event.type === "loop.subject-blocked")).toEqual([expect.objectContaining({ severity: "attention", loop: "nightly", subject: "a", submissionId: sid, next: ["graphloom loop status nightly", `graphloom hub inspect ${sid}`], message: expect.stringContaining("the loop goes on with the others") })]);
    // The loop's own commands say it plainly: a subject is blocked, the loop is not held.
    const status: string[] = [];
    expect(await loopCommand(["status", "nightly", "--socket", h.socket], (l) => status.push(l), () => undefined)).toBe(0);
    expect(status.join("\n")).toContain(`SUBJECT BLOCKED: a: run `);
    expect(status.join("\n")).not.toContain("HELD by");
    const list: string[] = [];
    await loopCommand(["list", "--socket", h.socket], (l) => list.push(l), () => undefined);
    expect(list.join("\n")).toContain("1 subject(s) BLOCKED");
    const text: string[] = [];
    const log = console.log;
    console.log = (line: string) => { text.push(line); };
    try { await hubCommand(["status", "--socket", h.socket]); } finally { console.log = log; }
    expect(text.join("\n")).toContain("Loop subject blocked: nightly: a");
  });
});

describe("the daily start cap in the loop's own text", () => {
  const statusOf = async (socket: string) => { const out: string[] = []; expect(await loopCommand(["status", "nightly", "--socket", socket], (l) => out.push(l), () => undefined)).toBe(0); return out.join("\n"); };
  it("is named when a declared cap skipped subjects, and never printed (nor undefined) when the loop has none", async () => {
    const capped = await loopHub({ limits: { maxStartsPerTick: 5, maxLiveRuns: 5, maxStartsPerDay: 1 } });
    capped.next.outcome = candidates("a", "b", "c");
    await capped.tick();
    const text = await statusOf(capped.socket);
    expect(text).toContain("DAILY CAP: 2 subject(s) skipped by maxStartsPerDay (1 of 1 starts today");
    expect(text).toContain("starts today: 1,");
    const open = await loopHub({ limits: { maxStartsPerTick: 5, maxLiveRuns: 5 } });
    open.next.outcome = candidates("a", "b", "c");
    await open.tick();
    const plain = await statusOf(open.socket);
    expect(plain).not.toMatch(/DAILY CAP|undefined/);
    expect(plain).toContain("starts today: 3,");
  });
});

describe("loop events on a real hub", () => {
  it("records a start, a hold and its release, and a block only when it is new", async () => {
    const h = await loopHub();
    await h.tick();
    const started = (await h.all()).find((event) => event.type === "loop.started")!;
    expect(started).toMatchObject({ severity: "info", loop: "nightly", subject: "a", next: [`graphloom hub wait --submission ${started.submissionId}`, `graphloom hub inspect ${started.submissionId}`] });
    // The loop's submission is canceled: the next live tick holds the loop (stop the line).
    await hubRequest("POST", `/v1/submissions/${started.submissionId}/cancel`, {}, h.socket);
    await h.tick();
    await h.tick();
    const held = (await h.all()).filter((event) => event.type === "loop.held");
    expect(held).toEqual([expect.objectContaining({ severity: "attention", loop: "nightly", subject: "a", submissionId: started.submissionId, next: ["graphloom loop status nightly", `graphloom hub inspect ${started.submissionId}`, "graphloom loop release nightly"] })]);
    // The canceled submission is in the loop's scope too.
    const inbox = await hubRequest<HubInboxReply>("GET", "/v1/inbox?loop=nightly", undefined, h.socket);
    expect(inbox.events.map((event) => event.type)).toEqual(["submission.canceled", "loop.held"]);
    await hubRequest("POST", "/v1/loops/nightly/release", { by: "tester" }, h.socket);
    const released = (await h.all()).filter((event) => event.type === "loop.released");
    expect(released).toEqual([expect.objectContaining({ severity: "info", loop: "nightly", message: expect.stringContaining("released by tester") })]);
    // The release ended the hold: its event is resolved by the release, not acknowledged, and leaves the inbox; the cancel stays.
    expect((await h.all()).find((event) => event.type === "loop.held")).toMatchObject({ resolvedAt: expect.any(String), resolvedBy: released[0]!.id, resolvedReason: "loop nightly is no longer held" });
    expect((await h.all()).find((event) => event.type === "loop.held")!.ackedAt).toBeUndefined();
    expect((await hubRequest<HubInboxReply>("GET", "/v1/inbox?loop=nightly", undefined, h.socket)).events.map((event) => event.type)).toEqual(["submission.canceled"]);

    // A changed bundle blocks every tick; only the first is raised, and again after a tick that was not blocked.
    const original = await readFile(h.manifest, "utf8");
    await writeFile(h.manifest, changedManifest(original, "1.0.1"));
    await h.tick(); await h.tick();
    const blocked = (await h.all()).filter((event) => event.type === "loop.blocked");
    expect(blocked).toEqual([expect.objectContaining({ severity: "attention", message: expect.stringContaining("bundle changed since add"),
      next: ["graphloom loop status nightly", `graphloom loop add ${h.file} --replace`, "graphloom loop tick nightly"] })]);
    await writeFile(h.manifest, original);
    h.next.outcome = candidates();
    await h.tick();
    await writeFile(h.manifest, changedManifest(original, "1.0.1"));
    await h.tick();
    expect((await h.all()).filter((event) => event.type === "loop.blocked")).toHaveLength(2);
  });

  it("shows what the hook wants looked at once, as attention that holds nothing and that a blocked tick leaves open; a dry run and a rehearsal only print it", async () => {
    const h = await loopHub();
    const notice = { id: "n1", text: "look at this" };
    const said = async (args: string[]) => { const out: string[] = []; await loopCommand([...args, "--socket", h.socket], (l) => out.push(l), () => undefined); return out.join("\n"); };
    const raised = async () => (await h.all()).filter((event) => event.type === "loop.notice");
    h.next.outcome = { ...candidates("a"), notices: [notice] } as EvaluateOutcome;
    expect(await said(["tick", "nightly", "--dry-run"])).toContain("would show in the inbox, once: n1: look at this");
    await hubRequest("POST", "/v1/loops/nightly/enable", { rehearsal: true }, h.socket);
    await h.tick();
    expect(await raised()).toEqual([]);
    await hubRequest("POST", "/v1/loops/nightly/enable", {}, h.socket);
    await h.tick(); await h.tick();
    const [event, ...more] = await raised();
    expect(more).toEqual([]);
    expect(event).toMatchObject({ severity: "attention", loop: "nightly", message: "loop nightly: look at this" });
    // The loop started its run and is not held.
    expect((await h.all()).filter((e) => e.type === "loop.started" && e.rehearsal === undefined)).toHaveLength(1);
    expect((await h.all()).filter((e) => e.type === "loop.held")).toEqual([]);
    expect(await said(["decisions", "nightly"])).toContain("notice n1: look at this");
    // A tick with no answer of the hook says nothing about it.
    h.next.outcome = { kind: "blocked", reason: "no", transcript };
    await h.tick();
    const inbox = async () => (await hubRequest<HubInboxReply>("GET", "/v1/inbox?loop=nightly", undefined, h.socket)).events.map((e) => e.type);
    expect(await inbox()).toContain("loop.notice");
    expect((JSON.parse(await readFile(path.join(h.directory, "events.json"), "utf8")) as { loops: Record<string, unknown> }).loops.nightly).toMatchObject({ notices: [{ id: "n1" }] });
    const digest = await hubRequest<{ groups: { loop?: string; needsYou: HubEvent[] }[] }>("GET", "/v1/digest?loop=nightly", undefined, h.socket);
    expect(digest.groups.find((g) => g.loop === "nightly")!.needsYou.map((e) => e.type)).toContain("loop.notice");
    await hubRequest("POST", "/v1/inbox/ack", { ids: [event!.id] }, h.socket);
    expect(await inbox()).not.toContain("loop.notice");
  });

  it("keeps a hold's event open through a tick blocked before it read the hold, and resolves one whose release was never written at the next start", async () => {
    const h = await loopHub();
    await h.tick();
    const started = (await h.all()).find((event) => event.type === "loop.started")!;
    await hubRequest("POST", `/v1/submissions/${started.submissionId}/cancel`, {}, h.socket);
    await h.tick();
    const held = (await h.all()).find((event) => event.type === "loop.held")!;
    expect(held.resolvedAt).toBeUndefined();
    // A changed bundle blocks the tick before it reads the hold: that says nothing about the hold, which stays open and is not raised again.
    const original = await readFile(h.manifest, "utf8");
    await writeFile(h.manifest, changedManifest(original, "1.0.1"));
    await h.tick();
    await writeFile(h.manifest, original);
    await h.tick();
    expect((await h.all()).filter((event) => event.type === "loop.held")).toEqual([expect.objectContaining({ id: held.id })]);
    expect((await h.all()).find((event) => event.id === held.id)!.resolvedAt).toBeUndefined();
    expect((await hubRequest<HubInboxReply>("GET", "/v1/inbox?loop=nightly", undefined, h.socket)).events.map((event) => event.type)).toContain("loop.held");
    // The operator releases; the hub stops before the log records it (simulated: the release's write undone in the log).
    await hubRequest("POST", "/v1/loops/nightly/release", { by: "tester" }, h.socket);
    await h.service.close();
    const file = path.join(h.directory, "events.json");
    const stored = JSON.parse(await readFile(file, "utf8")) as { loops: Record<string, Record<string, string>>; events: HubEvent[] };
    stored.loops.nightly = { ...stored.loops.nightly, held: "lost" };
    for (const event of stored.events) if (event.id === held.id) { delete event.resolvedAt; delete event.resolvedReason; delete event.resolvedBy; }
    await writeFile(file, JSON.stringify(stored));
    // The loops' own state says nightly is not held: the next hub resolves the hold's event as it starts, before any tick.
    const restarted = await serveHub({ config: h.config, driver: h.driver, doctor: passingDoctor, environment: { HOME: h.directory, PATH: process.env.PATH }, captureInput: async (input) => fakeInput(input), loopEvaluate: async () => h.next.outcome, loopTimer: { every: () => () => undefined } });
    cleanups.push(() => restarted.close());
    const after = (await hubRequest<{ events: HubEvent[] }>("GET", "/v1/events?since=0", undefined, h.socket)).events.find((event) => event.id === held.id)!;
    expect(after).toMatchObject({ resolvedReason: "loop nightly is no longer held" });
    expect(after.ackedAt).toBeUndefined();
  });

  it("acknowledges by id the loop.blocked events the inbox lists, however the shell passed the ids, and still reports an unknown id", async () => {
    const h = await loopHub();
    const original = await readFile(h.manifest, "utf8");
    // A loop blocked three times (each after a tick that was not): three open loop.blocked events.
    for (const version of ["1.0.1", "1.0.2", "1.0.3"]) {
      await writeFile(h.manifest, changedManifest(original, version));
      await h.tick();
      await writeFile(h.manifest, original);
      await h.tick();
    }
    // Each block was resolved by the clean tick after it: the inbox leaves them out, and lists them with resolved=1.
    expect((await hubRequest<HubInboxReply>("GET", "/v1/inbox?loop=nightly", undefined, h.socket))).toMatchObject({ events: [], resolvedHidden: 3 });
    const blocked = async () => (await hubRequest<HubInboxReply>("GET", "/v1/inbox?loop=nightly&resolved=1", undefined, h.socket)).events.filter((event) => event.type === "loop.blocked");
    const listed = (await blocked()).map((event) => event.id);
    expect(listed).toHaveLength(3);
    expect((await blocked()).every((event) => event.resolvedAt !== undefined && event.resolvedReason === "loop nightly's ticks are no longer blocked" && event.ackedAt === undefined)).toBe(true);
    const cli = async (...args: string[]) => {
      const printed: string[] = [];
      const log = console.log;
      console.log = (line: string) => { printed.push(line); };
      try { return { code: await hubCommand(["inbox", ...args, "--socket", h.socket]), printed }; } finally { console.log = log; }
    };
    // zsh passes an unquoted `$ids` (the inbox's ids joined by spaces) as one argument.
    expect(await cli("--ack", `${listed[0]} ${listed[1]} `)).toEqual({ code: 0, printed: [`acknowledged 2: ${listed[0]} ${listed[1]}`] });
    // A bare sequence number names its event; an id never recorded is still reported, and exits 1.
    expect(await cli("--ack", listed[2]!.slice(1), "e999999")).toEqual({ code: 1, printed: [`acknowledged 1: ${listed[2]}`, "unknown (never recorded, or dropped by retention): e999999"] });
    expect(await blocked()).toEqual([]);
    await expect(cli("--ack", " , ")).rejects.toThrow(/at least one event id/);
  });
});

/** `hub wait` against a socket, its output captured, its cursors in a temporary directory. */
function waiter(socket: string, cursorDir: string) {
  return async (over: Partial<WaitOptions> = {}) => {
    const out: string[] = [], err: string[] = [];
    const code = await hubWait({ scope: { all: true, loops: [], submissions: [] }, until: "attention", json: false, socket, cursorDir, out: (line) => out.push(line), err: (line) => err.push(line), ...over });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
}
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

describe("graphloom hub wait and inbox", () => {
  it("returns on a matching event, ignores others, honours --until, and times out with exit 3 and a resumable cursor", async () => {
    const { service, socket } = await socketEnvironment(cleanups, 0);
    const cursorDir = path.join(await temporary("gl-hub-wait-state-"), "hub-wait");
    const wait = waiter(socket, cursorDir);
    const first = await wait({ timeoutMs: 0 });
    expect(first.code).toBe(HUB_WAIT_TIMEOUT_EXIT);
    expect(first.out).toMatch(/^nothing yet; cursor \d+ \(resume: graphloom hub wait --all --since \d+/);
    expect(first.err).toContain("first wait on this scope");
    const a = await service.hub.submit({ key: "a", requestDigest: sha("a"), input: fakeInput() });
    const b = await service.hub.submit({ key: "b", requestDigest: sha("b"), input: fakeInput() });
    // Waiting on b: a's cancel does not end it, b's does.
    const pending = wait({ scope: { all: false, loops: [], submissions: [b.id] }, timeoutMs: 20_000, json: true });
    await service.hub.cancel(a.id);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await service.hub.cancel(b.id);
    const done = await pending;
    expect(done.code).toBe(0);
    const reply = JSON.parse(done.out) as HubWaitReply;
    expect(reply.events).toEqual([expect.objectContaining({ submissionId: b.id, type: "submission.canceled", severity: "attention" })]);
    // --until attention ignores a move; --until moves returns it.
    const c = await service.hub.submit({ key: "c", requestDigest: sha("c"), input: fakeInput() });
    const quiet = await wait({ scope: { all: false, loops: [], submissions: [c.id] }, timeoutMs: 1500, since: reply.cursor - 5 });
    expect(quiet.code).toBe(HUB_WAIT_TIMEOUT_EXIT);
    const moves = await wait({ scope: { all: false, loops: [], submissions: [c.id] }, until: "moves", since: reply.cursor, timeoutMs: 5000 });
    expect(moves.code).toBe(0);
    expect(moves.out).toMatch(/\[info\] e\d+ .* submission\.moved: .*queued/);
    expect(moves.out).toMatch(/\ncursor \d+$/);
  });

  it("picks up an event that happened between two waits from the saved cursor", async () => {
    const { service, socket } = await socketEnvironment(cleanups, 0);
    const cursorDir = path.join(await temporary("gl-hub-wait-state-"), "hub-wait");
    const wait = waiter(socket, cursorDir);
    expect((await wait({ timeoutMs: 0 })).code).toBe(HUB_WAIT_TIMEOUT_EXIT);
    // No wait is running while this happens.
    const a = await service.hub.submit({ key: "a", requestDigest: sha("a"), input: fakeInput() });
    await service.hub.cancel(a.id);
    await hubRequest("GET", "/v1/inbox", undefined, socket);
    const next = await wait({ timeoutMs: 0 });
    expect(next.code).toBe(0);
    expect(next.out).toContain(`submission.canceled: ${a.id}`);
    expect(next.out).toContain(`next: graphloom hub inspect ${a.id}`);
    // Delivered once: the same wait again has nothing.
    expect((await wait({ timeoutMs: 0 })).code).toBe(HUB_WAIT_TIMEOUT_EXIT);
    // One file per scope: a wait on another scope keeps its own cursor and leaves this one alone.
    const before = await readFile(cursorFile(cursorDir, `${socket}|all|attention`), "utf8");
    expect(JSON.parse(before)).toMatchObject({ version: 1, key: `${socket}|all|attention`, cursor: expect.any(Number) });
    expect((await wait({ timeoutMs: 0, until: "moves", since: 0 })).code).toBe(0);
    expect(await readFile(cursorFile(cursorDir, `${socket}|all|attention`), "utf8")).toBe(before);
    expect((await readdir(cursorDir)).sort()).toEqual([path.basename(cursorFile(cursorDir, `${socket}|all|attention`)), path.basename(cursorFile(cursorDir, `${socket}|all|moves`))].sort());
  });

  it("survives a hub restart mid-wait, and fails clearly when no hub is reachable", async () => {
    const env = await socketEnvironment(cleanups, 0);
    const cursorDir = path.join(await temporary("gl-hub-wait-state-"), "hub-wait");
    const wait = waiter(env.socket, cursorDir);
    expect((await wait({ timeoutMs: 0 })).code).toBe(HUB_WAIT_TIMEOUT_EXIT);
    const pending = wait({ timeoutMs: 30_000, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 200))) });
    await new Promise((resolve) => setTimeout(resolve, 300));
    await env.service.close();
    await new Promise((resolve) => setTimeout(resolve, 500));
    const restarted = await serveHub({ config: env.config, driver: env.driver, doctor: passingDoctor, environment: { HOME: env.directory, PATH: process.env.PATH }, captureInput: async (file) => fakeInput(file) });
    cleanups.push(() => restarted.close());
    const a = await restarted.hub.submit({ key: "after-restart", requestDigest: sha("after"), input: fakeInput() });
    await restarted.hub.cancel(a.id);
    const done = await pending;
    expect(done.code).toBe(0);
    expect(done.out).toContain(`submission.canceled: ${a.id}`);
    expect(done.err).toContain("lost the hub");
    await restarted.close();
    const unreachable = await wait({ timeoutMs: 1000 }).then(() => undefined, (error: unknown) => error as Error);
    expect(unreachable?.message).toMatch(/cannot reach hub at .*is the hub running\? \(graphloom hub status\)/);
  });

  it("lists the inbox by scope, acknowledges by id and by scope, durably and for every session", async () => {
    const { service, socket, directory } = await socketEnvironment(cleanups, 0);
    const a = await service.hub.submit({ key: "loop:nightly:x:0", requestDigest: sha("a"), input: fakeInput() });
    const b = await service.hub.submit({ key: "b", requestDigest: sha("b"), input: fakeInput() });
    await hubRequest("GET", "/v1/inbox", undefined, socket);
    await service.hub.cancel(a.id); await service.hub.cancel(b.id);
    const lines: string[] = [];
    expect(await hubInbox({ scope: { all: true, loops: [], submissions: [] }, done: false, json: false, socket, out: (line) => lines.push(line) })).toBe(0);
    expect(lines.join("\n")).toMatch(/\[attention\] e\d+ .* submission\.canceled: /);
    const loopOnly = await hubRequest<HubInboxReply>("GET", "/v1/inbox?loop=nightly", undefined, socket);
    expect(loopOnly.events.map((event) => event.submissionId)).toEqual([a.id]);
    const bySubmission = await hubRequest<HubInboxReply>("GET", `/v1/inbox?submission=${b.runId}`, undefined, socket);
    expect(bySubmission.events.map((event) => event.submissionId)).toEqual([b.id]);
    const out: string[] = [];
    expect(await hubAcknowledge({ ids: [loopOnly.events[0]!.id], done: false, json: false, socket, out: (line) => out.push(line) })).toBe(0);
    expect(out[0]).toBe(`acknowledged 1: ${loopOnly.events[0]!.id}`);
    expect(await hubAcknowledge({ ids: ["e424242"], done: false, json: false, socket, out: () => undefined })).toBe(1);
    expect((await hubRequest<HubInboxReply>("GET", "/v1/inbox", undefined, socket)).events.map((event) => event.submissionId)).toEqual([b.id]);
    const scoped = await hubRequest<HubAckReply>("POST", "/v1/inbox/ack", { all: true, submissions: [b.id] }, socket);
    expect(scoped.acknowledged).toHaveLength(1);
    expect((await hubRequest<HubInboxReply>("GET", "/v1/inbox", undefined, socket)).events).toEqual([]);
    const stored = JSON.parse(await readFile(path.join(directory, "events.json"), "utf8")) as { events: HubEvent[] };
    expect(stored.events.filter((event) => event.type === "submission.canceled").every((event) => event.ackedAt !== undefined)).toBe(true);
    await expect(hubRequest("POST", "/v1/inbox/ack", { ids: ["e1"], all: true }, socket)).rejects.toMatchObject({ status: 400 });
    await expect(hubRequest("GET", "/v1/inbox?loop=..bad", undefined, socket)).rejects.toMatchObject({ status: 400 });
    await expect(hubRequest("GET", "/v1/events/wait?until=never", undefined, socket)).rejects.toMatchObject({ status: 400 });
  });

  it("parses its flags and documents wait and inbox in hub --help", async () => {
    const printed: string[] = [];
    const log = console.log;
    console.log = (line: string) => { printed.push(line); };
    try {
      expect(await hubCommand(["wait", "--help"])).toBe(0);
      expect(await hubCommand(["inbox", "--help"])).toBe(0);
    } finally { console.log = log; }
    expect(printed.join("\n")).toContain("graphloom hub wait [--loop <name> ... | --submission <submission> ... | --all] [--until <attention|done|moves>]");
    expect(printed.join("\n")).toContain("--ack-all");
    await expect(hubCommand(["wait", "--all", "--loop", "x"])).rejects.toThrow(/alternative scopes/);
    await expect(hubCommand(["wait", "--until", "soon"])).rejects.toThrow(/--until must be one of attention, done, moves/);
    await expect(hubCommand(["wait", "--timeout", "forever"])).rejects.toThrow(/--timeout must be a duration/);
    await expect(hubCommand(["inbox", "--ack", "e1", "--ack-all"])).rejects.toThrow(/--ack names events/);
  });
});
