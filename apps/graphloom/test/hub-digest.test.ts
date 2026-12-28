// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { HubArchiveEntry, HubRunCost, HubSubmission } from "@graphloom/sdk";
import { hubRequest } from "../src/hub-client.js";
import { buildDigest, digestKey, digestRunCost, formatDigest, hubDigest, type HubDigestReply } from "../src/hub-digest.js";
import type { HubEvent } from "../src/hub-events.js";
import { hubCommand } from "../src/hub-cli.js";
import { cursorFile } from "../src/hub-wait.js";
import { fakeInput, socketEnvironment } from "./hub-test-env.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });
async function temporary(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const SINCE = "2026-12-28T00:00:00.000Z";
const UNTIL = "2026-12-28T10:00:00.000Z";
const at = (hour: number, minute = 0) => new Date(Date.parse(SINCE) + hour * 3_600_000 + minute * 60_000).toISOString();
let serial = 0;
function live(over: Partial<HubSubmission> & { outcome?: string } = {}): HubSubmission {
  const id = over.id ?? `s-${++serial}`;
  const { outcome, ...rest } = over;
  return {
    id, runId: `r-${id}`, hubId: "h", acceptedAt: at(1), updatedAt: at(2), requestDigest: "x", contentDigest: "y",
    input: { repoPath: "/repo", baseCommit: "a".repeat(40) } as HubSubmission["input"], desiredAction: "execute", state: "succeeded", queueSequence: 1, generation: 1, automaticResumes: 0,
    retry: { automatic: true, maxAutomaticResumes: 5, maxElapsedMs: 60000, baseDelayMs: 1000, maxDelayMs: 10000 }, failureRepeats: 0, progressRevision: 0, journalBytes: 0,
    ...(outcome !== undefined ? { observation: { protocolVersion: 1, observedAt: at(2), stateRevision: 3, progressRevision: 1, status: "succeeded", outcome: { label: outcome, summary: `did ${outcome}` } } } : {}),
    ...rest,
  };
}
function archived(over: Partial<HubArchiveEntry> & { label?: string } = {}): HubArchiveEntry {
  const id = over.id ?? `a-${++serial}`;
  const { label, ...rest } = over;
  return { archived: true, id, runId: `r-${id}`, repoPath: "/repo", taskPath: "/t", requestDigest: "x", acceptedAt: at(1), settledAt: at(3), archivedAt: at(4), state: "succeeded", ...(label !== undefined ? { outcome: { label, summary: "" } } : {}), ...rest };
}
function event(sequence: number, over: Partial<HubEvent>): HubEvent {
  return { id: `e${sequence}`, sequence, at: at(5), kind: "x", type: "submission.moved", severity: "info", message: "m", next: [], ...over };
}
const prs = (subject: string) => `loop:banyandb-prs:${subject}:0`;

describe("the digest of a window", () => {
  it("counts each loop's starts and ends from the history, groups successes by the plugin's label verbatim, and sums wall time", () => {
    const submissions = [
      live({ key: prs("github:o/r#1@aaa"), outcome: "merged", acceptedAt: at(1), updatedAt: at(1, 30) }),
      live({ key: prs("github:o/r#2@bbb"), outcome: "updated", acceptedAt: at(2), updatedAt: at(2, 10) }),
      live({ key: prs("github:o/r#3@ccc"), outcome: "updated", acceptedAt: at(3), updatedAt: at(3, 20) }),
      // The label is the plugin's: an odd one is grouped as written, and "skipped" is a label like any other.
      live({ key: prs("github:o/r#4@ddd"), outcome: "Skipped (head moved)!", acceptedAt: at(4), updatedAt: at(4, 5) }),
      live({ key: prs("github:o/r#5@eee"), outcome: "skipped", acceptedAt: at(4), updatedAt: at(4, 5) }),
      // Labels that name properties of a plain object are ordinary keys too.
      live({ key: prs("github:o/r#16@rrr"), outcome: "constructor", acceptedAt: at(4), updatedAt: at(4, 5) }),
      live({ key: prs("github:o/r#17@sss"), outcome: "__proto__", acceptedAt: at(4), updatedAt: at(4, 5) }),
      // A success with no outcome label, a failure and a cancel, all in the window.
      live({ key: prs("github:o/r#6@fff"), acceptedAt: at(5), updatedAt: at(5, 1) }),
      live({ key: prs("github:o/r#7@ggg"), state: "failed", acceptedAt: at(5), updatedAt: at(6) }),
      live({ key: prs("github:o/r#8@hhh"), state: "canceled", acceptedAt: at(6), updatedAt: at(6) }),
      // Accepted before the window, ended in it: an end, not a start. Accepted in it, still running: a start, in flight.
      live({ key: prs("github:o/r#9@iii"), outcome: "merged", acceptedAt: "2026-12-27T22:00:00.000Z", updatedAt: at(0, 30) }),
      live({ key: prs("github:o/r#10@jjj"), state: "running", acceptedAt: at(9), updatedAt: at(9) }),
      // Blocked in the window (counted), blocked before it (only in flight elsewhere: not counted as blocked in the window).
      live({ key: prs("github:o/r#11@kkk"), state: "blocked", blocker: "question", acceptedAt: at(7), updatedAt: at(8) }),
      live({ key: prs("github:o/r#12@lll"), state: "blocked", blocker: "question", acceptedAt: "2026-12-27T01:00:00.000Z", updatedAt: "2026-12-27T02:00:00.000Z" }),
      // Ended after the window and before it: neither counts as an end.
      live({ key: prs("github:o/r#13@mmm"), outcome: "merged", acceptedAt: at(9), updatedAt: "2026-12-28T11:00:00.000Z" }),
      live({ key: prs("github:o/r#14@nnn"), outcome: "merged", acceptedAt: "2026-12-27T01:00:00.000Z", updatedAt: "2026-12-27T02:00:00.000Z" }),
      // A rehearsal of the loop: apart from the counts.
      live({ key: `rehearsal:${prs("github:o/r#15@ooo")}`, outcome: "merged", acceptedAt: at(2), updatedAt: at(3), input: { ...live().input, rehearsal: {} } }),
      // Outside loops.
      live({ key: "manual-1", state: "failed", acceptedAt: at(1), updatedAt: at(2) }),
    ];
    const history = [
      // Archived in the window: still counted from the archive index, which outlives the event log.
      archived({ key: prs("github:o/r#20@ppp"), label: "approved", acceptedAt: at(1), settledAt: at(1, 45) }),
      archived({ key: prs("github:o/r#21@qqq"), label: "approved", acceptedAt: at(2), settledAt: at(2, 15) }),
      // An entry for a submission that is still live (an interrupted archive) is not counted twice.
      archived({ id: submissions[0]!.id, key: prs("github:o/r#1@aaa"), label: "merged", acceptedAt: at(1), settledAt: at(1, 30) }),
    ];
    const reply = buildDigest({ hubId: "h", since: SINCE, until: UNTIL, scope: { all: true }, submissions, archived: history, events: [], floor: 0 });
    expect(reply.groups.map((group) => group.loop)).toEqual(["banyandb-prs", undefined]);
    const loop = reply.groups[0]!;
    expect(loop).toMatchObject({
      started: 15, blocked: 1, inFlight: 1,
      ended: { total: 13, failed: 1, canceled: 1, succeeded: { total: 11, withoutOutcome: 1 } },
      rehearsals: { started: 1, ended: 1 },
    });
    const labels = JSON.parse(JSON.stringify(loop.ended.succeeded.byOutcome)) as Record<string, number>;
    expect(Object.entries(labels).sort()).toEqual([["Skipped (head moved)!", 1], ["__proto__", 1], ["approved", 2], ["constructor", 1], ["merged", 2], ["skipped", 1], ["updated", 2]]);
    // Accept to end, summed over the 13 ends: 30+10+20+5+5+5+5+1+60+0+150 (the one accepted before the window)+45+15 minutes.
    expect(loop.wallTimeMs).toBe((30 + 10 + 20 + 5 + 5 + 5 + 5 + 1 + 60 + 0 + 150 + 45 + 15) * 60_000);
    expect(loop.cost).toBeUndefined();
    expect(reply.groups[1]).toMatchObject({ started: 1, ended: { total: 1, failed: 1 } });
    const text = formatDigest(reply);
    expect(text).toContain("loop banyandb-prs: 15 started; 13 ended: 11 succeeded (2 approved, 2 merged, 2 updated, 1 __proto__, 1 constructor, 1 skipped, 1 Skipped (head moved)!, 1 without a label), 1 failed, 1 canceled; 5h 51m wall time");
    expect(text).toContain("1 blocked in the window · 1 in flight now · rehearsals: 1 started, 1 ended");
    expect(text).toContain("outside loops: 1 started; 1 ended: 1 failed");
    expect(text).toContain("Needs you: nothing");
  });

  it("lists what still needs the operator, whenever raised, counts what the hub resolved without them, and only counts the rest", () => {
    const loopEvent = { loop: "banyandb-prs", submissionId: "s-1", runId: "r-s-1" };
    const events = [
      // Open, raised before the window: still needs the operator.
      event(1, { ...loopEvent, at: "2026-12-27T08:00:00.000Z", type: "submission.blocked", severity: "attention", next: ["graphloom hub inspect s-1"] }),
      // Acknowledged: counted, not listed.
      event(2, { ...loopEvent, type: "submission.failed", severity: "attention", ackedAt: at(6) }),
      // Resolved in the window before any acknowledgement, and one acknowledged first (the operator handled it): one counts.
      event(3, { ...loopEvent, type: "submission.blocked", severity: "attention", resolvedAt: at(6), resolvedReason: "submission s-1 is queued" }),
      event(4, { ...loopEvent, type: "submission.blocked", severity: "attention", ackedAt: at(5, 30), resolvedAt: at(6) }),
      // A loop event and moves.
      event(5, { loop: "banyandb-prs", type: "loop.held", severity: "attention", resolvedAt: at(7), resolvedBy: "e6" }),
      event(6, { loop: "banyandb-prs", type: "loop.released" }),
      event(7, { ...loopEvent, type: "submission.moved" }),
      event(8, { ...loopEvent, type: "submission.moved" }),
      // Outside loops, open; and the hub's own.
      event(9, { submissionId: "m-1", runId: "r-m-1", type: "submission.canceled", severity: "attention", next: ["graphloom hub inspect m-1"] }),
      event(10, { type: "hub.capacity", kind: "capacity" }),
      // Before the window, closed: nothing.
      event(11, { ...loopEvent, at: "2026-12-27T08:00:00.000Z", type: "submission.moved" }),
    ];
    const reply = buildDigest({ hubId: "h", since: SINCE, until: UNTIL, scope: { all: true }, submissions: [], archived: [], events, floor: 0 });
    const loop = reply.groups.find((group) => group.loop === "banyandb-prs")!;
    expect(loop.needsYou.map((item) => item.id)).toEqual(["e1"]);
    expect(loop.resolvedWithoutYou).toBe(2);
    expect(loop.otherEvents).toEqual({ "submission.moved": 2, "submission.blocked": 2, "submission.failed": 1, "loop.held": 1, "loop.released": 1 });
    expect(reply.groups.find((group) => group.loop === undefined)!.needsYou.map((item) => item.id)).toEqual(["e9"]);
    expect(reply).toMatchObject({ needsYou: 2, resolvedWithoutYou: 2, hubEvents: { "hub.capacity": 1 } });
    expect(reply.eventsCompleteFrom).toBeUndefined();
    const text = formatDigest(reply);
    expect(text).toContain("Needs you: 2 open");
    expect(text).toContain("; 2 resolved without you");
    expect(text).toMatch(/needs you \(1\):\n {4}\[attention\] e1 .* submission\.blocked: m\n {6}next: graphloom hub inspect s-1/);
    expect(text).toContain("other events: 2 submission.blocked, 2 submission.moved, 1 loop.held, 1 loop.released, 1 submission.failed");
    // A scope of one loop: only its group, named even when nothing happened; another loop with nothing is named too.
    const scoped = buildDigest({ hubId: "h", since: SINCE, until: UNTIL, scope: { loops: ["banyandb-prs", "quiet"], submissions: [] }, submissions: [], archived: [], events, floor: 0 });
    expect(scoped.groups.map((group) => group.loop)).toEqual(["banyandb-prs", "quiet"]);
    expect(scoped).toMatchObject({ needsYou: 1, hubEvents: {} });
    // Retention dropped events in the window: the counts say from when they are complete.
    const partial = buildDigest({ hubId: "h", since: SINCE, until: UNTIL, scope: { all: true }, submissions: [], archived: [], events: events.slice(6), floor: 6 });
    expect(partial.eventsCompleteFrom).toBe(at(5));
    expect(formatDigest(partial)).toContain(`Event counts are complete from ${at(5)}`);
  });

  it("lists long-blocked and repeated-blocker submissions first under needs you, within a group and among groups", () => {
    const attention = (sequence: number, over: Partial<HubEvent>) => event(sequence, { severity: "attention", type: "submission.blocked", next: [`graphloom hub inspect s-${sequence}`], ...over });
    const events = [
      attention(1, { loop: "alpha", submissionId: "s-1" }),
      attention(2, { loop: "alpha", submissionId: "s-2", repeat: 2, message: "blocked again on the same blocker (2nd time)" }),
      attention(3, { loop: "alpha", submissionId: "s-3", type: "submission.failed" }),
      attention(4, { loop: "alpha", submissionId: "s-4", type: "submission.long-blocked", blockedSince: at(1) }),
      attention(5, { loop: "beta", submissionId: "s-5", type: "submission.long-blocked", blockedSince: at(1) }),
      attention(6, { submissionId: "s-6" }),
      attention(7, { submissionId: "s-7", repeat: 3 }),
    ];
    const reply = buildDigest({ hubId: "h", since: SINCE, until: UNTIL, scope: { all: true }, submissions: [], archived: [], events, floor: 0 });
    // Every group holds a hard block, so all lead; the order among them stays loops then outside loops.
    expect(reply.groups.map((group) => group.loop)).toEqual(["alpha", "beta", undefined]);
    expect(reply.groups[0]!.needsYou.map((item) => item.id)).toEqual(["e2", "e4", "e1", "e3"]);
    expect(reply.groups[2]!.needsYou.map((item) => item.id)).toEqual(["e7", "e6"]);
    // A group with only ordinary events follows the ones that hold a long or repeated block.
    const mixed = buildDigest({ hubId: "h", since: SINCE, until: UNTIL, scope: { all: true }, submissions: [], archived: [], events: [attention(1, { loop: "alpha", submissionId: "s-1" }), attention(2, { loop: "beta", submissionId: "s-2", repeat: 2 })], floor: 0 });
    expect(mixed.groups.map((group) => group.loop)).toEqual(["beta", "alpha"]);
    const text = formatDigest(reply);
    expect(text.indexOf("e2")).toBeLessThan(text.indexOf("e1"));
    expect(text).toContain("blocked again on the same blocker (2nd time)");
  });

  it("counts a possible defect under needs you, ahead of ordinary blocks, with triage as its next command", () => {
    const attention = (sequence: number, over: Partial<HubEvent>) => event(sequence, { severity: "attention", type: "submission.blocked", next: [`graphloom hub inspect s-${sequence}`], ...over });
    const events = [attention(1, { submissionId: "s-1" }), attention(2, { submissionId: "s-2", type: "submission.possible-defect", next: ["graphloom hub inspect s-2", "graphloom inspect r-2"], message: "s-2: possible defect: the stop names no decision" })];
    const reply = buildDigest({ hubId: "h", since: SINCE, until: UNTIL, scope: { all: true }, submissions: [], archived: [], events, floor: 0 });
    expect(reply.needsYou).toBe(2);
    expect(reply.groups[0]!.needsYou.map((item) => item.id)).toEqual(["e2", "e1"]);
    const text = formatDigest(reply);
    expect(text).toContain("Needs you: 2 open");
    expect(text).toMatch(/submission\.possible-defect: s-2: possible defect.*\n {6}next: graphloom hub inspect s-2/);
  });

  it("sums each loop's run cost (tokens, reported dollars and interventions apart), says how far the sums go, and counts unknown runs as unknown, not zero", () => {
    const cost = (over: Partial<HubRunCost> = {}): HubRunCost => ({ tokens: { input: 100, output: 50, cacheRead: 800, cacheWrite: 50, total: 1_000 }, tokensComplete: true, costUsd: 0.5, costComplete: true, interventions: 1, wallMs: 60_000, runningMs: 30_000, since: "intake", ...over });
    const withCost = (submission: HubSubmission, c: HubRunCost | undefined): HubSubmission => ({ ...submission, observation: { ...submission.observation!, ...(c !== undefined ? { cost: c } : {}) } });
    const submissions = [
      withCost(live({ key: prs("a"), outcome: "merged" }), cost()),
      withCost(live({ key: prs("b"), outcome: "merged" }), cost({ tokensComplete: false, costUsd: null, costComplete: false, interventions: 2 })),
      withCost(live({ key: prs("c"), outcome: "merged" }), cost({ since: "2026-12-28T01:00:00.000Z" })),
      // An owning runtime older than the cost field, and a run older than the ledger: unknown, both.
      live({ key: prs("d"), outcome: "merged" }),
      withCost(live({ key: prs("e"), outcome: "merged" }), cost({ tokens: null, costUsd: null, interventions: null, since: null })),
    ];
    // An archived run keeps its cost in its archive entry.
    const history = [archived({ key: prs("f"), label: "merged", cost: cost({ costUsd: 1.25, interventions: 0 }) })];
    const reply = buildDigest({ hubId: "h", since: SINCE, until: UNTIL, scope: { all: true }, submissions, archived: history, events: [], floor: 0, cost: digestRunCost });
    expect(reply.groups[0]!.cost).toEqual({ tokens: 4_000, costUsd: 2.25, runsWithCostUsd: 3, interventions: 4, runs: { complete: 2, partial: 1, lowerBound: 1, unknown: 2 } });
    expect(formatDigest(reply)).toContain("cost: 4.0k tokens, $2.25 reported by 3 run(s), 4 interventions; runs: 2 complete, 1 partial, 1 lower bound, 2 unknown");
    // With no reader, no cost.
    expect(buildDigest({ hubId: "h", since: SINCE, until: UNTIL, scope: { all: true }, submissions, archived: history, events: [], floor: 0 }).groups[0]).not.toHaveProperty("cost");
  });
});

const sha = (value: string) => createHash("sha256").update(value).digest("hex");

describe("graphloom hub digest", () => {
  it("is served by the hub with the inbox's scope, and the CLI's default window starts where the last digest on the scope ended", async () => {
    const { service, socket, driver } = await socketEnvironment(cleanups, 1);
    const stateDir = path.join(await temporary("gl-hub-digest-state-"), "hub-digest");
    const a = await service.hub.submit({ key: "loop:nightly:x:0", requestDigest: sha("a"), input: fakeInput() });
    const b = await service.hub.submit({ key: "manual", requestDigest: sha("b"), input: fakeInput() });
    await hubRequest("GET", "/v1/inbox", undefined, socket);
    await service.hub.cancel(b.id);
    for (let i = 0; i < 100 && service.hub.inspect(a.id).launch?.phase !== "granted"; i++) { await service.hub.tick(); await new Promise((r) => setTimeout(r, 5)); }
    driver.complete(service.hub.inspect(a.id));
    for (let i = 0; i < 100 && service.hub.inspect(a.id).state !== "succeeded"; i++) { await service.hub.tick(); await new Promise((r) => setTimeout(r, 5)); }
    expect(service.hub.inspect(a.id).state).toBe("succeeded");

    const run = async (over: Partial<Parameters<typeof hubDigest>[0]> = {}) => {
      const out: string[] = [];
      expect(await hubDigest({ scope: { all: true, loops: [] }, json: true, socket, stateDir, out: (line) => out.push(line), ...over })).toBe(0);
      return { reply: over.json === false ? undefined : JSON.parse(out.join("\n")) as HubDigestReply, text: out.join("\n") };
    };
    const first = await run();
    expect(Date.parse(first.reply!.until) - Date.parse(first.reply!.since)).toBeGreaterThanOrEqual(24 * 3_600_000);
    expect(first.reply!.groups.map((group) => [group.loop, group.started, group.ended.total])).toEqual([["nightly", 1, 1], [undefined, 1, 1]]);
    expect(first.reply!.groups[0]!.ended.succeeded.total).toBe(1);
    expect(first.reply!.groups[1]!.ended.canceled).toBe(1);
    // The cancel waits for the operator; the success (no outcome; a repository) is the operator's to deliver.
    expect(first.reply!.groups[1]!.needsYou.map((item) => item.type)).toEqual(["submission.canceled"]);
    expect(first.reply!.groups[0]!.needsYou.map((item) => item.type)).toEqual(["submission.succeeded"]);
    // The position is saved per scope and hub socket, owner-only.
    const file = cursorFile(stateDir, digestKey(socket, { all: true, loops: [] }));
    expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ version: 1, hubId: first.reply!.hubId, until: first.reply!.until });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(stateDir)).mode & 0o777).toBe(0o700);
    // The next digest on the scope starts there: nothing started or ended since, and the open events are still listed.
    const second = await run();
    expect(second.reply!.since).toBe(first.reply!.until);
    expect(second.reply!.groups.every((group) => group.started === 0 && group.ended.total === 0)).toBe(true);
    expect(second.reply!.needsYou).toBe(2);
    // A loop's scope has its own position: its first digest covers 24h, and leaves the all-scope's file alone.
    const before = await readFile(file, "utf8");
    const scoped = await run({ scope: { all: false, loops: ["nightly"] }, json: false });
    expect(scoped.text).toMatch(/digest · .* · loop nightly · first digest on this scope: the last 24h/);
    expect(scoped.text).toContain("loop nightly: 1 started; 1 ended: 1 succeeded (1 without a label)");
    expect(scoped.text).not.toContain("outside loops");
    expect(await readFile(file, "utf8")).toBe(before);
    expect((await readdir(stateDir)).filter((name) => name.endsWith(".json"))).toHaveLength(2);
    // An explicit --since wins over the saved position.
    const explicit = await run({ since: "2020-01-01T00:00:00.000Z" });
    expect(explicit.reply!.since).toBe("2020-01-01T00:00:00.000Z");
    // The endpoint checks its parameters as the inbox does.
    await expect(hubRequest("GET", "/v1/digest?since=yesterday", undefined, socket)).rejects.toMatchObject({ status: 400 });
    await expect(hubRequest("GET", "/v1/digest?since=2026-12-28T00:00:00Z&until=2026-12-27T00:00:00Z", undefined, socket)).rejects.toMatchObject({ status: 400 });
    await expect(hubRequest("GET", "/v1/digest?loop=..bad", undefined, socket)).rejects.toMatchObject({ status: 400 });
  });

  it("parses its flags and documents digest in hub --help", async () => {
    const printed: string[] = [];
    const log = console.log;
    console.log = (line: string) => { printed.push(line); };
    try { expect(await hubCommand(["digest", "--help"])).toBe(0); } finally { console.log = log; }
    expect(printed.join("\n")).toContain("graphloom hub digest [--since <duration|iso>] [--loop <name> ... | --all] [--json]");
    await expect(hubCommand(["digest", "--all", "--loop", "x"])).rejects.toThrow(/alternative scopes/);
    await expect(hubCommand(["digest", "--since", "soon"])).rejects.toThrow(/--since must be an ISO time/);
    await expect(hubCommand(["digest", "--until", "1h"])).rejects.toThrow(/--until is not valid for hub digest/);
    await expect(hubCommand(["inbox", "--ack-all", "--resolved"])).rejects.toThrow(/--resolved only lists them/);
  });
});

describe("the subjects behind each outcome label", () => {
  const input = (submissions: HubSubmission[]) => ({ hubId: "h", since: SINCE, until: UNTIL, scope: { all: true, loops: [], submissions: [] }, submissions, archived: [], events: [], floor: 0 });
  it("lists the subjects of each label, newest first, capped, and prints them", () => {
    const many = Array.from({ length: 25 }, (_, i) => live({ key: prs(`github:o/r#${i + 100}@x`), subject: `github:o/r#${i + 100}@x`, outcome: "held", acceptedAt: at(1), updatedAt: at(2, i) }));
    const other = live({ key: prs("github:o/r#1@a"), subject: "github:o/r#1@a", outcome: "advanced", acceptedAt: at(1), updatedAt: at(3) });
    const bare = live({ key: prs("github:o/r#2@b"), outcome: "advanced", acceptedAt: at(1), updatedAt: at(3) });
    const reply = buildDigest(input([...many, other, bare]));
    const succeeded = reply.groups[0]!.ended.succeeded;
    expect(succeeded.byOutcome).toEqual({ held: 25, advanced: 2 });
    expect(succeeded.subjects!.held).toHaveLength(20);
    expect(succeeded.subjects!.held![0]).toBe("github:o/r#124@x");
    expect(succeeded.subjects!.advanced).toEqual(["github:o/r#1@a"]);
    const text = formatDigest(reply);
    expect(text).toMatch(/held: github:o\/r#124@x.*\(and 5 more\)/);
    expect(text).toMatch(/advanced: github:o\/r#1@a \(and 1 more\)/);
  });
});
