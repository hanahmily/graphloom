// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LoopStore, type EvaluateOutcome } from "@graphloom/loop";
import type { HubHealth, HubObservation, HubSubmission } from "@graphloom/sdk";
import { formatHubStatus, hubCommand } from "../src/hub-cli.js";
import { hubRequest, type HubHttpError } from "../src/hub-client.js";
import { inputDigest } from "../src/hub-input.js";
import { createHubLoops, loopChecks, type HubLoops, type HubLoopsOptions, type LoopStatus, type LoopSummary } from "../src/hub-loops.js";
import { loopCommand } from "../src/loop-cli.js";
import { fakeInput, socketEnvironment } from "./hub-test-env.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { vi.restoreAllMocks(); while (cleanups.length) await cleanups.pop()!(); });
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const transcript = { protocol: 1 as const, now: "", rounds: [] };
const cands = (...keys: string[]): EvaluateOutcome => ({ kind: "candidates", candidates: keys.map((key) => ({ key, taskArgs: [] })), transcript });
const refusal = async (promise: Promise<unknown>) => promise.then(() => undefined, (error: unknown) => error as HubHttpError);
const reasons = (decisions: Array<{ subject: string; action: string; reason?: string }>) => decisions.map((d) => [d.subject, d.action === "start" ? "start" : d.reason]);

/** A hub (one slot, the test driver) with loops `nightly` (and, on request, `other`) over a synthetic bundle; ticks see `state.next`. */
async function world(names: string[] = ["nightly"], over: Record<string, unknown> = {}, clock?: { t: number }) {
  const base = await mkdtemp(path.join(os.tmpdir(), "gl-loop-stability-"));
  cleanups.push(() => rm(base, { recursive: true, force: true }));
  const hubDir = path.join(base, "hub");
  const work = path.join(base, "work");
  await mkdir(hubDir, { mode: 0o700 });
  await mkdir(path.join(work, "bundle"), { recursive: true });
  await mkdir(path.join(work, "plugins"));
  await mkdir(path.join(work, "profiles"));
  await symlink(path.join(work, "bundle"), path.join(work, "plugins", "g"));
  await writeFile(path.join(work, "bundle", "graphloom.manifest.json"), JSON.stringify({ graphId: "g", version: "1.0.0", sdkProtocol: 1, entryPoints: { createGraph: "./index.mjs" }, repository: "none", loop: { protocol: 1, reads: [] } }));
  await writeFile(path.join(work, "bundle", "index.mjs"), "export function createGraph() { return {}; }\n");
  await writeFile(path.join(work, "profiles", "p.json"), JSON.stringify({ name: "p" }));
  const env = await socketEnvironment(cleanups, 1);
  const hub = env.service.hub;
  const state = { next: cands("a", "b"), afterIntent: undefined as undefined | ((key: string) => Promise<void>) };
  const options = (): HubLoopsOptions => ({
    directory: hubDir, now: clock !== undefined ? () => new Date(clock.t) : (() => { let t = Date.parse("2026-11-30T10:00:00Z"); return () => new Date(t += 1000); })(), hub,
    evaluate: async () => state.next,
    captureInput: async (taskFile) => { const task = await readFile(taskFile, "utf8"); return { ...fakeInput(taskFile), task, taskDigest: sha(task) }; },
    preflight: async () => ({ ok: true, note: "preflight: passed" }),
    submit: async (input, key, subject) => {
      const result = await hub.submit({ key, requestDigest: inputDigest(input), input, ...(subject !== undefined ? { subject } : {}) });
      return { id: result.id, runId: result.runId };
    },
    afterStep: async (step, key) => { if (step === "intent" && state.afterIntent !== undefined) { const run = state.afterIntent; state.afterIntent = undefined; await run(key); } },
  });
  let loops: HubLoops = createHubLoops(options());
  for (const name of names) {
    const file = path.join(work, `${name}.json`);
    await writeFile(file, JSON.stringify({ name, every: "1d", graph: "g", profile: "p", sink: "hub", limits: { maxStartsPerTick: 1, maxLiveRuns: 5, maxStartsPerDay: 20 }, task: { request: "Handle {key}." }, ...over }));
    await loops.addLoop(file);
    await loops.enableLoop(name, { dryRun: false });
  }
  const id = (key: string) => hub.lookupKey(key, false)!.id;
  /** Drive the hub until the submission's launch is granted, then end it as `how` and settle it. */
  async function end(key: string, how: "failed" | "blocked" | "oom" | "succeeded" | "skipped" | "merged" | "superseded" | "canceled"): Promise<HubSubmission> {
    const sid = id(key);
    for (let i = 0; i < 100 && hub.inspect(sid).launch?.phase !== "granted"; i++) { await hub.tick(); await new Promise((r) => setTimeout(r, 5)); }
    if (how === "canceled") await hub.cancel(sid);
    else {
      const observation = (status: string, continuation: HubObservation["continuation"], outcome?: HubObservation["outcome"]): HubObservation => ({ protocolVersion: 1, observedAt: new Date().toISOString(), stateRevision: 1, progressRevision: 1, status, continuation, ...(outcome !== undefined ? { outcome } : {}) } as HubObservation);
      const operator = { kind: "operator", cause: "question", evidenceRefs: [] } as HubObservation["continuation"];
      const seen = how === "failed" ? observation("failed", { kind: "terminal", cause: "failed" })
        : how === "blocked" || how === "oom" ? observation("stopped", operator)
          : observation("succeeded", { kind: "complete" }, how === "skipped" ? { label: "skipped", summary: "a pull request closes it" } : how === "merged" ? { label: "merged", summary: "squash-merged" } : how === "superseded" ? { label: "superseded", summary: "the pull request moved on before its review began; nothing was reviewed or posted" } : undefined);
      env.driver.executions.set(hub.inspect(sid).launch!.id, { execution: "drained", ownerGone: true, externalStopped: true, observation: seen, ...(how === "oom" ? { memory: { oom: 1, oomKill: 1, oomGroupKill: 1, maxBytes: 1 << 30 } } : {}) });
    }
    for (let i = 0; i < 100 && hub.inspect(sid).launch !== undefined; i++) { await hub.tick(); await new Promise((r) => setTimeout(r, 5)); }
    return hub.inspect(sid);
  }
  return {
    hubDir, work, env, hub, state, options, end, id, socket: env.socket,
    get loops() { return loops; },
    restart: () => { loops = createHubLoops(options()); return loops; },
    tick: (name = "nightly") => loops.tickLoop(name, { dryRun: false }),
    status: async (name = "nightly") => (await loops.loopStatus(name)) as LoopStatus,
    peek: (name = "nightly") => LoopStore.peek(path.join(hubDir, "loops", name)),
  };
}

describe("one live run per group (limits.maxLivePerGroup, issue 537)", () => {
  const pr = (head: string) => `review:o/r#1@${head.repeat(40)}`;
  const grouped = (...keys: string[]): EvaluateOutcome => ({ kind: "candidates", candidates: keys.map((key) => ({ key, taskArgs: [], group: "pr:o/r#1" })), transcript });

  it("two trigger labels on two heads of one pull request: the second review starts only after the first has ended, whatever the loop's other limits allow", async () => {
    const w = await world(["nightly"], { limits: { maxStartsPerTick: 5, maxLiveRuns: 5, maxStartsPerDay: 20, maxLivePerGroup: 1 } });
    w.state.next = grouped(pr("a"));
    expect(reasons((await w.tick()).decisions)).toEqual([[pr("a"), "start"]]);
    w.state.next = grouped(pr("a"), pr("b"));
    const waiting = await w.tick();
    expect(reasons(waiting.decisions)).toEqual([[pr("a"), expect.stringMatching(/^live: already /)], [pr("b"), expect.stringMatching(/^waiting: 1 run of group "pr:o\/r#1" is live \(s-.* \((?:queued|running)\)\)/)]]);
    expect(w.hub.lookupKey(`loop:nightly:${pr("b")}:0`, false)).toBeUndefined();
    // The first review posts and ends; the next tick picks the newer head up.
    expect((await w.end(`loop:nightly:${pr("a")}:0`, "succeeded")).state).toBe("succeeded");
    const next = await w.tick();
    expect(reasons(next.decisions)).toEqual([[pr("a"), "already succeeded; not restarted"], [pr("b"), "start"]]);
    expect(w.hub.lookupKey(`loop:nightly:${pr("b")}:0`, false)).toBeDefined();
    // The group is recorded with the older run (the record counts while the hub says its run is live).
    expect((await w.peek()).submissions[`loop:nightly:${pr("a")}:0`]).toMatchObject({ group: "pr:o/r#1", settled: { bad: false } });
  });
});

describe("stop the line (docs/design-loop.md section 8.1)", () => {
  it.each([
    ["failed", "failed", "failed"],
    ["canceled", "canceled", "canceled"],
    ["blocked", "blocked", "blocked"],
    ["oom", "blocked", "blocked (killed for memory)"],
  ] as const)("a run that ends %s holds the loop: nothing further starts, and every surface shows it", async (how, state, outcome) => {
    const w = await world();
    w.state.next = cands("a");
    expect(reasons((await w.tick()).decisions)).toEqual([["a", "start"]]);
    expect((await w.end("loop:nightly:a:0", how)).state).toBe(state);
    w.state.next = cands("a", "b", "c");
    const held = await w.tick();
    expect(held.held).toEqual({ subject: "a", outcome });
    expect(reasons(held.decisions)).toEqual([["a", expect.any(String)], ["b", `held by a (${outcome})`], ["c", `held by a (${outcome})`]]);
    expect(held.submissions).toEqual([]);
    expect(w.hub.lookupKey("loop:nightly:b:0", false)).toBeUndefined();
    // Durable, in the loop's own store.
    expect((await w.peek()).hold).toMatchObject({ subject: "a", key: "loop:nightly:a:0", outcome, submissionId: w.id("loop:nightly:a:0") });
    // status, list, decisions and the hub's health show it.
    expect((await w.status()).held).toMatchObject({ subject: "a", outcome, recorded: true });
    expect(((await w.loops.listLoops()).loops[0] as LoopSummary & { held?: unknown }).held).toMatchObject({ subject: "a", outcome });
    expect((await w.loops.decisions("nightly", 1)).entries[0]).toMatchObject({ held: { subject: "a", outcome } });
    expect((await w.loops.health()).held).toEqual([{ loop: "nightly", subject: "a", outcome, recorded: true }]);
  });

  it.each(["succeeded", "skipped"] as const)("a run that %s does not hold the loop", async (how) => {
    const w = await world();
    w.state.next = cands("a");
    await w.tick();
    expect((await w.end("loop:nightly:a:0", how)).state).toBe("succeeded");
    w.state.next = cands("a", "b");
    const next = await w.tick();
    expect(next.held).toBeUndefined();
    expect(reasons(next.decisions)).toEqual([["a", "already succeeded; not restarted"], ["b", "start"]]);
    expect((await w.peek()).submissions["loop:nightly:a:0"]!.settled).toMatchObject({ outcome: how === "skipped" ? "succeeded (skipped)" : "succeeded", bad: false });
    expect((await w.status()).held).toBeUndefined();
  });

  it("a live, exiting or waiting run is not an end: the loop is not held while it runs", async () => {
    const w = await world();
    w.state.next = cands("a");
    await w.tick();
    const sid = w.id("loop:nightly:a:0");
    for (let i = 0; i < 100 && w.hub.inspect(sid).state !== "running"; i++) { await w.hub.tick(); await new Promise((r) => setTimeout(r, 5)); }
    w.state.next = cands("a", "b");
    const next = await w.tick();
    expect(next.held).toBeUndefined();
    expect(reasons(next.decisions)).toEqual([["a", "live: already running"], ["b", "start"]]);
  });

  it("shows a bad end no tick has recorded yet, and persists the hold across a restart; disable, enable and unpark keep it; release lifts it", async () => {
    const w = await world();
    w.state.next = cands("a");
    await w.tick();
    await w.end("loop:nightly:a:0", "failed");
    // Before any tick: shown, not yet recorded.
    expect((await w.status()).held).toMatchObject({ subject: "a", outcome: "failed", recorded: false });
    // Unpark records it first, so it cannot hide it.
    expect((await w.loops.unpark("nightly", "a")).generation).toBe(1);
    expect((await w.peek()).hold).toMatchObject({ subject: "a", outcome: "failed" });
    await w.loops.disableLoop("nightly");
    await w.loops.enableLoop("nightly", { dryRun: false });
    // A new hub process (the loops host rebuilt on the same directory) reads the hold back.
    w.restart();
    w.state.next = cands("a", "b");
    expect(reasons((await w.tick()).decisions)).toEqual([["a", "held by a (failed)"], ["b", "held by a (failed)"]]);
    // A dry run shows the hold too.
    expect((await w.loops.tickLoop("nightly", { dryRun: true })).held).toEqual({ subject: "a", outcome: "failed" });

    const released = await w.loops.release("nightly", "gao");
    expect(released).toMatchObject({ name: "nightly", by: "gao", released: { subject: "a", key: "loop:nightly:a:0", outcome: "failed" }, acknowledged: [] });
    expect((await w.status()).lastRelease).toMatchObject({ by: "gao", hold: { subject: "a" } });
    expect((await w.status()).held).toBeUndefined();
    expect(await refusal(w.loops.release("nightly"))).toMatchObject({ status: 409, message: expect.stringMatching(/not held/) });
    // The line runs again: the unparked subject starts under its new key.
    expect(reasons((await w.tick()).decisions)).toEqual([["a", "start"], ["b", "maxStartsPerTick reached"]]);
    expect(w.hub.lookupKey("loop:nightly:a:1", false)).toBeDefined();
  });

  it("a hold from a blocked run is lifted by the next tick once that run succeeded, with the lift recorded; a held failed run stays held", async () => {
    const w = await world();
    w.state.next = cands("a");
    await w.tick();
    await w.end("loop:nightly:a:0", "blocked");
    w.state.next = cands("a", "b");
    expect((await w.tick()).held).toEqual({ subject: "a", outcome: "blocked" });
    // Still blocked: still held. The operator resumes it and it finishes.
    expect((await w.tick()).held).toEqual({ subject: "a", outcome: "blocked" });
    await w.hub.resume(w.id("loop:nightly:a:0"));
    await w.end("loop:nightly:a:0", "succeeded");
    const lifted = await w.tick();
    expect(lifted.held).toBeUndefined();
    expect(lifted.autoReleased).toMatchObject({ subject: "a", outcome: "blocked", why: "succeeded", submissionId: w.id("loop:nightly:a:0") });
    expect(reasons(lifted.decisions)).toEqual([["a", expect.any(String)], ["b", "start"]]);
    const status = await w.status();
    expect(status.held).toBeUndefined();
    expect(status.lastRelease).toMatchObject({ by: expect.stringMatching(/^hub \(auto: held submission s-.* succeeded\)$/), hold: { subject: "a", outcome: "blocked" } });
    expect((await w.loops.decisions("nightly", 1)).entries[0]).toMatchObject({ autoReleased: { subject: "a", why: "succeeded" } });
    // A run that ended failed keeps its hold whatever happens to it later, and a release by hand is still how it is lifted.
    await w.end("loop:nightly:b:0", "failed");
    w.state.next = cands("c");
    expect((await w.tick()).held).toEqual({ subject: "b", outcome: "failed" });
    expect((await w.tick()).held).toEqual({ subject: "b", outcome: "failed" });
  });

  it("does not lift the hold of a blocked run that succeeded while another run ended badly after the hold: the operator has not seen it", async () => {
    const w = await world();
    w.state.next = cands("a");
    await w.tick();
    w.state.next = cands("b");
    await w.tick();
    await w.end("loop:nightly:a:0", "blocked");
    w.state.next = cands("x");
    expect((await w.tick()).held).toEqual({ subject: "a", outcome: "blocked" });
    await w.end("loop:nightly:b:0", "failed");
    await w.tick();
    await w.hub.resume(w.id("loop:nightly:a:0"));
    await w.end("loop:nightly:a:0", "succeeded");
    expect((await w.tick()).held).toEqual({ subject: "a", outcome: "blocked" });
  });

  it("release acknowledges every run that had ended badly, so the next tick is not held by another", async () => {
    const w = await world();
    w.state.next = cands("a");
    await w.tick();
    w.state.next = cands("b");
    await w.tick();
    await w.end("loop:nightly:a:0", "canceled");
    await w.end("loop:nightly:b:0", "failed");
    // A tick records both (the first holds the loop); the release still names the second.
    w.state.next = cands("x");
    expect(reasons((await w.tick()).decisions)).toEqual([["x", "held by a (canceled)"]]);
    expect((await w.peek()).submissions["loop:nightly:b:0"]!.settled).toMatchObject({ outcome: "failed", bad: true });
    const released = await w.loops.release("nightly");
    expect(released.released).toMatchObject({ subject: "a", outcome: "canceled" });
    expect(released.acknowledged).toEqual([{ key: "loop:nightly:b:0", outcome: "failed" }]);
    expect(released.by).not.toBe("");
    w.state.next = cands("c");
    expect(reasons((await w.tick()).decisions)).toEqual([["c", "start"]]);
  });
});

describe("the subject lock in a loop (docs/design-run-hub.md §3.4)", () => {
  it("a subject held by a hand submission is skipped, naming it, and does not hold the loop", async () => {
    const w = await world();
    const hand = await w.hub.submit({ key: "hand", requestDigest: "d".repeat(64), input: fakeInput("/tasks/hand.yaml"), subject: "a" }) as HubSubmission;
    w.state.next = cands("a", "b");
    const report = await w.tick();
    expect(reasons(report.decisions)).toEqual([["a", expect.stringMatching(new RegExp(`^held by ${hand.id} \\((queued|starting|running)\\)$`))], ["b", "start"]]);
    expect(report.held).toBeUndefined();
    // The loop's submission carries its subject.
    expect(w.hub.inspect(w.id("loop:nightly:b:0")).subject).toBe("b");
  });

  it("two loops on one subject do not both start it", async () => {
    const w = await world(["nightly", "other"]);
    w.state.next = cands("a");
    expect(reasons((await w.tick("nightly")).decisions)).toEqual([["a", "start"]]);
    const first = w.id("loop:nightly:a:0");
    expect(reasons((await w.tick("other")).decisions)).toEqual([["a", expect.stringMatching(new RegExp(`^held by ${first} \\((queued|starting|running)\\)$`))]]);
    expect(w.hub.lookupKey("loop:other:a:0", false)).toBeUndefined();
  });

  it("a submission that takes the subject after the decision wins: the start is skipped and its intent abandoned, not failed", async () => {
    const w = await world();
    let hand: HubSubmission | undefined;
    w.state.afterIntent = async () => { hand = await w.hub.submit({ key: "hand", requestDigest: "d".repeat(64), input: fakeInput("/tasks/hand.yaml"), subject: "a" }) as HubSubmission; };
    w.state.next = cands("a");
    const report = await w.tick();
    expect(report.result).toEqual({ kind: "decided" });
    expect(reasons(report.decisions)).toEqual([["a", expect.stringMatching(new RegExp(`^held by ${hand!.id} \\(`))]]);
    expect((await w.peek()).submissions["loop:nightly:a:0"]).toMatchObject({ abandonedAt: expect.any(String) });
    expect(w.hub.lookupKey("loop:nightly:a:0", false)).toBeUndefined();
  });

  it("a canceled holder releases the subject for the loop", async () => {
    const w = await world();
    const hand = await w.hub.submit({ key: "hand", requestDigest: "d".repeat(64), input: fakeInput("/tasks/hand.yaml"), subject: "a" }) as HubSubmission;
    w.state.next = cands("a");
    expect(reasons((await w.tick()).decisions)[0]![1]).toMatch(/^held by s-/);
    await w.end("hand", "canceled");
    expect(reasons((await w.tick()).decisions)).toEqual([["a", "start"]]);
  });
});

describe("hub submit --subject and loop release over the socket", () => {
  async function invoke(args: string[]) {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try { const code = await hubCommand(args); return { code, out: log.mock.calls.map((c) => c.join(" ")).join("\n"), err: error.mock.calls.map((c) => c.join(" ")).join("\n") }; }
    finally { log.mockRestore(); error.mockRestore(); }
  }

  it("refuses a second submit of a held subject with 409 naming the holder; --force-subject submits it", async () => {
    const { socket } = await socketEnvironment(cleanups, 0);
    const common = ["--socket", socket, "--no-preflight"];
    const first = JSON.parse((await invoke(["submit", "/tasks/a.yaml", "--subject", "github:o/r#1", ...common])).out) as HubSubmission;
    expect(first.subject).toBe("github:o/r#1");
    const refused = await refusal(invoke(["submit", "/tasks/b.yaml", "--subject", "github:o/r#1", ...common]));
    expect(refused).toMatchObject({ status: 409, message: expect.stringContaining(`subject github:o/r#1 is already held by submission ${first.id} (queued`) });
    const forced = JSON.parse((await invoke(["submit", "/tasks/b.yaml", "--subject", "github:o/r#1", "--force-subject", ...common])).out) as HubSubmission;
    expect(forced.subject).toBe("github:o/r#1");
    expect(forced.id).not.toBe(first.id);
    await expect(invoke(["submit", "/tasks/c.yaml", "--force-subject", ...common])).rejects.toThrow(/--force-subject needs --subject/);
    expect(await refusal(hubRequest("POST", "/v1/submissions", { taskPath: "/tasks/d.yaml", subject: "a\nb" }, socket))).toMatchObject({ status: 400 });
    // The list shows the subject.
    expect((await invoke(["list", "--socket", socket])).out).toContain("subject github:o/r#1");
  });

  it("loop release over the socket refuses a loop that is not held, and an unknown loop", async () => {
    const w = await world();
    const out: string[] = [], err: string[] = [];
    // The test's loops host is not the socket's; the socket's hub has no loops: an unknown loop is 404.
    expect(await loopCommand(["release", "nightly", "--socket", w.socket], (l) => out.push(l), (l) => err.push(l))).toBe(1);
    expect(err.join("\n")).toMatch(/unknown loop nightly/);
  });

  it("hub status names a held loop", () => {
    const text = formatHubStatus({ hubId: "h-1", maxConcurrentRuns: 1, occupiedSlots: 0, submissions: [], loops: { total: 1, incomplete: 0, enabled: 1, live: 1, dryRun: 0, rehearsal: 0, ticking: 0, scheduler: "running", held: [{ loop: "nightly", subject: "github:o/r#1", outcome: "failed", recorded: true }] } } as HubHealth, "/s");
    expect(text).toContain("Loop held: nightly by github:o/r#1 (failed): it starts nothing until graphloom loop release nightly");
  });
});

describe("retick: a run that ends with a declared outcome brings the next tick forward (docs/design-loop.md section 6.2)", () => {
  const T0 = Date.parse("2026-11-30T10:00:00Z");
  const retick = { retick: { on: ["merged"], after: "1m" } };
  /** Waits for a tick the scheduler started in the background to finish, and fails the test if it does not. */
  async function settled(w: Awaited<ReturnType<typeof world>>, tickId: string): Promise<void> {
    for (let i = 0; i < 500 && (await w.loops.tickStatus("nightly", tickId)).status === "running"; i++) await new Promise((r) => setTimeout(r, 10));
    expect((await w.loops.tickStatus("nightly", tickId)).status).not.toBe("running");
  }

  it("moves the next tick to `after` past the last tick, once per ended run, and the tick that follows records it", async () => {
    const clock = { t: T0 };
    const w = await world(["nightly"], retick, clock);
    w.state.next = cands("a");
    await w.tick();
    expect((await w.end("loop:nightly:a:0", "merged")).state).toBe("succeeded");
    // 10 s after the last tick: asks for a tick at T0 + 1m (the minimum spacing), starts nothing yet.
    clock.t = T0 + 10_000;
    const first = await w.loops.pollSchedule();
    expect(first.started).toEqual([]);
    expect(first.reticked).toEqual([{ loop: "nightly", at: new Date(T0 + 60_000).toISOString(), keys: ["loop:nightly:a:0"] }]);
    // Asking again does not ask twice for the same ended run.
    clock.t = T0 + 59_000;
    expect(await w.loops.pollSchedule()).toEqual({ started: [], failed: [] });
    clock.t = T0 + 61_000;
    w.state.next = cands("a", "b");
    const second = await w.loops.pollSchedule();
    expect(second.started).toHaveLength(1);
    await settled(w, second.started[0]!.tickId);
    expect((await w.peek()).submissions["loop:nightly:a:0"]!.settled).toMatchObject({ outcome: "succeeded (merged)", bad: false });
    // Back on the interval: no further extra tick for that run, however long the loop waits.
    clock.t = T0 + 3_600_000;
    expect(await w.loops.pollSchedule()).toEqual({ started: [], failed: [] });
  });

  it("ticks at once when the last tick is older than `after`", async () => {
    const clock = { t: T0 };
    const w = await world(["nightly"], retick, clock);
    w.state.next = cands("a");
    await w.tick();
    await w.end("loop:nightly:a:0", "merged");
    clock.t = T0 + 3_600_000;
    const report = await w.loops.pollSchedule();
    expect(report.reticked).toEqual([{ loop: "nightly", at: new Date(T0 + 3_600_000).toISOString(), keys: ["loop:nightly:a:0"] }]);
    expect(report.started).toHaveLength(1);
    // The tick runs in the background: let it finish before cleanup removes the loop's directory under it.
    await settled(w, report.started[0]!.tickId);
  });

  it("an outcome the loop did not name, a run that failed, and a loop with no retick ask for nothing", async () => {
    const clock = { t: T0 };
    const w = await world(["nightly"], retick, clock);
    w.state.next = cands("a", "b");
    await w.tick();
    await w.tick();
    await w.end("loop:nightly:a:0", "skipped");
    await w.end("loop:nightly:b:0", "failed");
    clock.t = T0 + 3_600_000;
    expect(await w.loops.pollSchedule()).toEqual({ started: [], failed: [] });
    const plain = await world(["nightly"], {}, clock);
    plain.state.next = cands("a");
    await plain.tick();
    await plain.end("loop:nightly:a:0", "merged");
    clock.t = T0 + 3_600_000;
    expect(await plain.loops.pollSchedule()).toEqual({ started: [], failed: [] });
  });
});

describe('a loop with hold: "subject" (docs/design-loop.md section 8.1): a blocked run stops only its own subject', () => {
  it("skips the blocked subject with a clear reason, starts the others, counts the blocked run against no slot, and shows it everywhere", async () => {
    const w = await world(["nightly"], { hold: "subject", limits: { maxStartsPerTick: 1, maxLiveRuns: 1, maxStartsPerDay: 20 } });
    w.state.next = cands("a");
    await w.tick();
    await w.end("loop:nightly:a:0", "blocked");
    w.state.next = cands("a", "b", "c");
    const next = await w.tick();
    expect(next.held).toBeUndefined();
    expect(next.blockedSubjects).toEqual([expect.objectContaining({ subject: "a", key: "loop:nightly:a:0", submissionId: w.id("loop:nightly:a:0") })]);
    // maxLiveRuns is 1 and a blocked run is live to the hub, yet b starts: the blocked run holds no slot of the loop.
    expect(reasons(next.decisions)).toEqual([["a", "blocked: waiting for the operator, subject skipped (resume or cancel the run, or unpark the subject)"], ["b", "start"], ["c", "maxStartsPerTick reached"]]);
    expect((await w.peek()).hold).toBeUndefined();
    // Never silent: status, list, health, doctor, hub status and the decision log.
    const status = await w.status();
    expect(status.held).toBeUndefined();
    expect(status.blockedSubjects).toEqual([expect.objectContaining({ subject: "a", runId: expect.any(String) })]);
    expect(((await w.loops.listLoops()).loops[0] as LoopSummary & { blockedSubjects?: unknown[] }).blockedSubjects).toHaveLength(1);
    const health = await w.loops.health();
    expect(health.held).toBeUndefined();
    expect(health.blockedSubjects).toEqual([expect.objectContaining({ loop: "nightly", subject: "a" })]);
    expect(loopChecks(health)).toEqual([expect.objectContaining({ name: "subject blocked", status: "warn", detail: expect.stringContaining("nightly: a is blocked") })]);
    expect(formatHubStatus({ hubId: "h-1", maxConcurrentRuns: 1, occupiedSlots: 0, submissions: [], loops: health } as unknown as HubHealth, "/s")).toContain("Loop subject blocked: nightly: a");
    expect((await w.loops.decisions("nightly", 1)).entries[0]).toMatchObject({ blockedSubjects: [{ subject: "a" }] });
  });

  it("the shipped intake review loop keeps selecting other pull requests while one run waits on pr-validity (a stop for the operator's decision is a blocked run)", async () => {
    const shipped = JSON.parse(await readFile(new URL("../../../examples/plugins/pr-intake-review/loops/banyandb-intake-review.json", import.meta.url), "utf8")) as { hold: string; limits: Record<string, number> };
    expect(shipped.hold).toBe("subject");
    const w = await world(["nightly"], { hold: shipped.hold, limits: { maxStartsPerTick: shipped.limits.maxStartsPerTick, maxLiveRuns: shipped.limits.maxLiveRuns, maxStartsPerDay: 20 } });
    w.state.next = cands("a");
    await w.tick();
    // The run stopped on `pr-validity`: the hub shows it blocked, waiting for the maintainer.
    await w.end("loop:nightly:a:0", "blocked");
    w.state.next = cands("a", "b");
    const next = await w.tick();
    expect(next.held).toBeUndefined();
    expect(reasons(next.decisions)).toEqual([["a", "blocked: waiting for the operator, subject skipped (resume or cancel the run, or unpark the subject)"], ["b", "start"]]);
  });

  it("frees the subject when the operator resolves the run: resumed and succeeded it is done, canceled it stays recorded, and nothing is held at any step", async () => {
    const w = await world(["nightly"], { hold: "subject" });
    w.state.next = cands("a");
    await w.tick();
    await w.end("loop:nightly:a:0", "blocked");
    // Only the blocked subject is offered, so no other run takes the hub's one slot here.
    expect((await w.tick()).held).toBeUndefined();
    await w.hub.resume(w.id("loop:nightly:a:0"));
    await w.end("loop:nightly:a:0", "succeeded");
    w.state.next = cands("a", "b");
    const after = await w.tick();
    expect(after.held).toBeUndefined();
    expect(after.blockedSubjects).toBeUndefined();
    expect(reasons(after.decisions)).toContainEqual(["a", "already succeeded; not restarted"]);
    expect((await w.peek()).submissions["loop:nightly:a:0"]!.settled).toMatchObject({ outcome: "succeeded", bad: false });
    expect((await w.loops.health()).blockedSubjects).toBeUndefined();
  });

  it("still holds the loop when a run ends failed or canceled, and a loop that says nothing (or hold: loop) holds on a blocked run as before", async () => {
    const failing = await world(["nightly"], { hold: "subject" });
    failing.state.next = cands("a");
    await failing.tick();
    await failing.end("loop:nightly:a:0", "failed");
    failing.state.next = cands("b");
    expect((await failing.tick()).held).toEqual({ subject: "a", outcome: "failed" });
    for (const over of [{}, { hold: "loop" }]) {
      const w = await world(["nightly"], over);
      w.state.next = cands("a");
      await w.tick();
      await w.end("loop:nightly:a:0", "blocked");
      w.state.next = cands("b");
      const held = await w.tick();
      expect(held.held).toEqual({ subject: "a", outcome: "blocked" });
      expect(reasons(held.decisions)).toContainEqual(["b", "held by a (blocked)"]);
    }
  });

  it("a review superseded before it began is a success: nothing is held or blocked, the subject is done for that head, and the next head starts", async () => {
    const w = await world(["nightly"], { hold: "subject" });
    w.state.next = cands("a");
    await w.tick();
    await w.end("loop:nightly:a:0", "superseded");
    w.state.next = cands("a", "a2");
    const after = await w.tick();
    expect(after.held).toBeUndefined();
    expect(after.blockedSubjects).toBeUndefined();
    expect(reasons(after.decisions)).toEqual([["a", "already succeeded; not restarted"], ["a2", "start"]]);
    expect((await w.peek()).submissions["loop:nightly:a:0"]!.settled).toMatchObject({ outcome: "succeeded (superseded)", bad: false });
    expect((await w.peek()).hold).toBeUndefined();
  });

  describe("an operator's cancel", () => {
    it("of a blocked run resolves its subject and does not hold the loop; the subject is not started again and the others go on", async () => {
      const w = await world(["nightly"], { hold: "subject" });
      w.state.next = cands("a");
      await w.tick();
      await w.end("loop:nightly:a:0", "blocked");
      expect((await w.tick()).blockedSubjects).toHaveLength(1);
      await w.hub.cancel(w.id("loop:nightly:a:0"));
      expect(w.hub.lookupKey("loop:nightly:a:0", false)).toMatchObject({ state: "canceled", canceledWhileBlocked: true });
      w.state.next = cands("a", "b");
      const after = await w.tick();
      expect(after.held).toBeUndefined();
      expect(after.blockedSubjects).toBeUndefined();
      expect(reasons(after.decisions)).toEqual([["a", "already canceled; not restarted"], ["b", "start"]]);
      expect((await w.peek()).submissions["loop:nightly:a:0"]!.settled).toMatchObject({ outcome: "canceled while blocked", bad: false });
      expect((await w.peek()).hold).toBeUndefined();
      expect((await w.status()).held).toBeUndefined();
      // Archived, the cancel still reads as the resolution of a blocked run.
      await w.hub.archive(w.id("loop:nightly:a:0"));
      expect(w.hub.lookupKey("loop:nightly:a:0", false)).toMatchObject({ archived: true, state: "canceled", canceledWhileBlocked: true });
    });

    it("of a run that was running normally still holds the loop", async () => {
      const w = await world(["nightly"], { hold: "subject" });
      w.state.next = cands("a");
      await w.tick();
      await w.end("loop:nightly:a:0", "canceled");
      expect(w.hub.lookupKey("loop:nightly:a:0", false)?.canceledWhileBlocked).toBeUndefined();
      w.state.next = cands("b");
      const held = await w.tick();
      expect(held.held).toEqual({ subject: "a", outcome: "canceled" });
      expect(reasons(held.decisions)).toEqual([["b", "held by a (canceled)"]]);
    });

    it("of a run that was blocked, resumed and canceled while running still holds the loop", async () => {
      const w = await world(["nightly"], { hold: "subject" });
      w.state.next = cands("a");
      await w.tick();
      await w.end("loop:nightly:a:0", "blocked");
      await w.hub.resume(w.id("loop:nightly:a:0"));
      await w.end("loop:nightly:a:0", "canceled");
      expect(w.hub.lookupKey("loop:nightly:a:0", false)?.canceledWhileBlocked).toBeUndefined();
      w.state.next = cands("b");
      expect((await w.tick()).held).toEqual({ subject: "a", outcome: "canceled" });
    });

    it("of a blocked run under hold: loop is unchanged: the blocked run held the loop, and its cancel lifts that hold", async () => {
      const w = await world(["nightly"], { hold: "loop" });
      w.state.next = cands("a");
      await w.tick();
      await w.end("loop:nightly:a:0", "blocked");
      w.state.next = cands("b");
      expect((await w.tick()).held).toEqual({ subject: "a", outcome: "blocked" });
      await w.hub.cancel(w.id("loop:nightly:a:0"));
      const after = await w.tick();
      expect(after.held).toBeUndefined();
      expect(reasons(after.decisions)).toContainEqual(["b", "start"]);
    });
  });

  it("validates the loop file's hold", async () => {
    const w = await world(["nightly"], { hold: "subject" });
    const file = path.join(w.work, "bad.json");
    await writeFile(file, JSON.stringify({ name: "bad", every: "1d", graph: "g", profile: "p", sink: "hub", limits: { maxLiveRuns: 1, maxStartsPerDay: 1 }, hold: "everything" }));
    await expect(w.loops.addLoop(file)).rejects.toThrow(/hold must be "loop".*"subject"/);
  });
});

describe("the daily start cap is optional (docs/design-loop.md section 8)", () => {
  const limits = (extra: Record<string, unknown>) => ({ limits: { maxStartsPerTick: 5, maxLiveRuns: 50, ...extra } });

  it("counts the skipped subjects over every decision, not the part of them the tick's log line keeps", async () => {
    const w = await world(["nightly"], limits({ maxStartsPerDay: 1 }));
    w.state.next = cands(...Array.from({ length: 700 }, (_, i) => `s${i}`));
    await w.tick();
    expect((await w.status()).dailyCap).toMatchObject({ cap: 1, skipped: 699 });
  });

  it("a loop without it starts every candidate tick after tick, and prints and warns about no cap", async () => {
    const w = await world(["nightly"], limits({}));
    w.state.next = cands("a", "b", "c");
    expect(reasons((await w.tick()).decisions)).toEqual([["a", "start"], ["b", "start"], ["c", "start"]]);
    w.state.next = cands("d", "e", "f");
    expect(reasons((await w.tick()).decisions)).toEqual([["d", "start"], ["e", "start"], ["f", "start"]]);
    const status = await w.status();
    expect(status.startsToday).toBe(6);
    expect(status.dailyCap).toBeUndefined();
    expect(status.definition.limits.maxStartsPerDay).toBeUndefined();
    const health = await w.loops.health();
    expect(health.dailyCap).toBeUndefined();
    expect(loopChecks(health).map((c) => c.name)).not.toContain("daily cap");
  });

  it("a loop that declares it still stops at it, and the skip is shown in status and doctor with the number of skipped subjects", async () => {
    const w = await world(["nightly"], limits({ maxStartsPerDay: 2 }));
    w.state.next = cands("a", "b", "c", "d");
    const first = await w.tick();
    expect(reasons(first.decisions)).toEqual([["a", "start"], ["b", "start"], ["c", "maxStartsPerDay reached"], ["d", "maxStartsPerDay reached"]]);
    const status = await w.status();
    expect(status.dailyCap).toMatchObject({ cap: 2, startsToday: 2, skipped: 2, tickId: first.tickId });
    const health = await w.loops.health();
    expect(health.dailyCap).toEqual([expect.objectContaining({ loop: "nightly", cap: 2, skipped: 2 })]);
    expect(loopChecks(health)).toContainEqual(expect.objectContaining({ name: "daily cap", status: "warn", detail: expect.stringContaining("skipped 2 subject(s) for maxStartsPerDay (2 of 2 starts today") }));
  });
});
