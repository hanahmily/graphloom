// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LoopStore, type EvaluateOutcome } from "@graphloom/loop";
import type { HubContainedResult, HubContainedSpec } from "@graphloom/hub";
import type { HubHealth, HubInput, HubRehearsal, LoopCandidate } from "@graphloom/sdk";
import { hubRequest, type HubHttpError } from "../src/hub-client.js";
import { inputDigest } from "../src/hub-input.js";
import { createHubLoops as createLoops, type DisableAllReply, type HubLoops, type HubLoopsOptions, type LoopStatus } from "../src/hub-loops.js";
import { createContainedEvaluator } from "../src/loop-evaluator.js";
import { loopCommand } from "../src/loop-cli.js";
import { fakeInput, socketEnvironment } from "./hub-test-env.js";

const cleanups: Array<() => Promise<void>> = [];
/** A host whose background ticks are awaited before the test's directories are removed. */
function createHubLoops(options: HubLoopsOptions): HubLoops {
  const loops = createLoops(options);
  cleanups.push(async () => { for (let i = 0; i < 500 && (await loops.health()).ticking > 0; i++) await new Promise((resolve) => setTimeout(resolve, 10)); });
  return loops;
}
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const transcript = { protocol: 1 as const, now: "", rounds: [] };
const cands = (...keys: string[]): EvaluateOutcome => ({ kind: "candidates", candidates: keys.map((key): LoopCandidate => ({ key, taskArgs: ["arg"] })), transcript });
const refusal = async (promise: Promise<unknown>) => promise.then(() => undefined, (error: unknown) => error as HubHttpError);
const T0 = Date.parse("2026-11-30T10:00:00Z");
const HOUR = 3_600_000;

/** Writes a loop definition `name` for graph `g` (a bundle with a loop key, no repository) into `work`. */
async function writeLoop(work: string, name: string, over: Record<string, unknown> = {}): Promise<string> {
  const file = path.join(work, `${name}.json`);
  await writeFile(file, JSON.stringify({ name, every: "1h", graph: "g", profile: "p", sink: "hub", limits: { maxStartsPerTick: 5, maxLiveRuns: 5, maxStartsPerDay: 50 }, task: { request: "Handle {key} with {args}." }, ...over }));
  return file;
}
async function workDirectory(base: string): Promise<string> {
  const work = path.join(base, "work");
  await mkdir(path.join(work, "plugins"), { recursive: true });
  await mkdir(path.join(work, "bundles", "v1"), { recursive: true });
  await mkdir(path.join(work, "profiles"));
  await symlink(path.join(work, "bundles", "v1"), path.join(work, "plugins", "g"));
  await writeFile(path.join(work, "plugins", "g", "graphloom.manifest.json"), JSON.stringify({ graphId: "g", version: "1.0.0", sdkProtocol: 1, entryPoints: { createGraph: "./index.mjs" }, repository: "none", loop: { protocol: 1, reads: [] } }));
  await writeFile(path.join(work, "plugins", "g", "index.mjs"), "export function createGraph() { return {}; }\n");
  await writeFile(path.join(work, "profiles", "p.json"), JSON.stringify({ name: "p" }));
  return work;
}

/** A hub dir, a real hub, a controllable clock and timer, and a host with a loop `nightly` (every 1h, jitter 0). */
async function world(first: EvaluateOutcome | Error = cands("a")) {
  const base = await mkdtemp(path.join(os.tmpdir(), "gl-loop-sched-"));
  cleanups.push(() => rm(base, { recursive: true, force: true }));
  const hubDir = path.join(base, "hub");
  await mkdir(hubDir, { mode: 0o700 });
  const work = await workDirectory(base);
  const env = await socketEnvironment(cleanups, 0);
  const hub = env.service.hub;
  const clock = { t: T0 };
  const timers: Array<() => void> = [];
  let stops = 0;
  const state = {
    next: first as EvaluateOutcome | Error, calls: [] as string[], active: 0, peak: 0, gate: undefined as undefined | Promise<void>,
    submitted: [] as Array<{ key: string; rehearsal: HubRehearsal | undefined }>, preflights: [] as Array<HubRehearsal | undefined>, canTick: true,
  };
  const options = (): HubLoopsOptions => ({
    directory: hubDir, now: () => new Date(clock.t), hub, jitter: () => 0,
    canTick: () => state.canTick,
    timer: { every: (poll) => { timers.push(poll); return () => { stops++; }; } },
    evaluate: async (request) => {
      state.calls.push(request.name); state.active++; state.peak = Math.max(state.peak, state.active);
      try { await state.gate; if (state.next instanceof Error) throw state.next; return state.next; } finally { state.active--; }
    },
    captureInput: async (taskFile) => { const task = await readFile(taskFile, "utf8"); return { ...fakeInput(taskFile), task, taskDigest: sha(task) }; },
    preflight: async (_file, rehearsal) => { state.preflights.push(rehearsal); return { ok: true, note: "preflight: passed" }; },
    submit: async (input: HubInput, key) => {
      state.submitted.push({ key, rehearsal: input.rehearsal });
      const result = await hub.submit({ key, requestDigest: inputDigest(input), input });
      return { id: result.id, runId: result.runId };
    },
  });
  const loops: HubLoops = createHubLoops(options());
  await loops.addLoop(await writeLoop(work, "nightly"));
  const dir = path.join(hubDir, "loops", "nightly");
  const status = async (name = "nightly") => (await loops.loopStatus(name)) as LoopStatus;
  const control = async (name = "nightly") => JSON.parse(await readFile(path.join(hubDir, "loops", name, "loop.json"), "utf8")) as Record<string, unknown>;
  return { base, work, hubDir, dir, env, hub, loops, state, clock, timers, stops: () => stops, options, status, control, live: () => loops.enableLoop("nightly", { dryRun: false }), poll: () => loops.pollSchedule() };
}
/** Lets the background tick a poll started finish: the status route reports it done. */
async function settle(w: { loops: HubLoops }, name: string, tickId: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const reply = await w.loops.tickStatus(name, tickId);
    if (reply.status !== "running") return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("the tick did not finish");
}

describe("the scheduler's polls", () => {
  it("starts nothing for a disabled loop, and a never-ticked enabled loop is due at once", async () => {
    const w = await world();
    expect(await w.poll()).toEqual({ started: [], failed: [] });
    await w.live();
    const report = await w.poll();
    expect(report.started).toEqual([{ loop: "nightly", tickId: expect.any(String), dryRun: false }]);
    await settle(w, "nightly", report.started[0]!.tickId);
    expect(w.state.submitted.map((s) => s.key)).toEqual(["loop:nightly:a:0"]);
  });

  it("persists lastTickStartedAt, nextTickAt (start + every + jitter) and lastTick in loop.json", async () => {
    const w = await world();
    await w.live();
    const { started } = await w.poll();
    await settle(w, "nightly", started[0]!.tickId);
    expect(await w.control()).toMatchObject({
      enabled: true, mode: "live", lastTickStartedAt: new Date(T0).toISOString().replace(".000Z", "Z"), nextTickAt: new Date(T0 + HOUR).toISOString(),
      lastTick: { tickId: started[0]!.tickId, dryRun: false, result: "decided" },
    });
    const status = await w.status();
    expect(status.schedule).toMatchObject({ nextTickAt: new Date(T0 + HOUR).toISOString(), disablePending: false });
  });

  it("does not tick again before the interval and ticks at it; the jitter source moves the time", async () => {
    const w = await world();
    const jittered = createHubLoops({ ...w.options(), jitter: () => 0.5 });
    await jittered.enableLoop("nightly", { dryRun: false });
    const { started } = await jittered.pollSchedule();
    await settle({ loops: jittered }, "nightly", started[0]!.tickId);
    // every 1h: the spread is 10% = 6m, capped at 5m: half of it is 2m30s.
    expect((await w.control())["nextTickAt"]).toBe(new Date(T0 + HOUR + 150_000).toISOString());
    w.clock.t = T0 + HOUR + 149_000;
    expect((await jittered.pollSchedule()).started).toEqual([]);
    w.clock.t = T0 + HOUR + 150_000;
    expect((await jittered.pollSchedule()).started).toHaveLength(1);
  });

  it("a loop overdue after downtime ticks once and goes back on its interval (no catch-up burst)", async () => {
    const w = await world();
    await w.live();
    await settle(w, "nightly", (await w.poll()).started[0]!.tickId);
    // The hub was down for ten intervals; a new host over the same directory finds the loop overdue.
    w.clock.t = T0 + 10 * HOUR;
    const restarted = createHubLoops(w.options());
    await restarted.recover();
    const first = await restarted.pollSchedule();
    expect(first.started).toHaveLength(1);
    await settle({ loops: restarted }, "nightly", first.started[0]!.tickId);
    expect((await restarted.pollSchedule()).started).toEqual([]);
    expect((await w.control())["nextTickAt"]).toBe(new Date(T0 + 11 * HOUR).toISOString());
    w.clock.t = T0 + 11 * HOUR;
    expect((await restarted.pollSchedule()).started).toHaveLength(1);
  });

  it("ticks a dry-run loop dry (decisions recorded, nothing submitted, no intent)", async () => {
    const w = await world();
    await w.loops.enableLoop("nightly", { dryRun: true });
    const { started } = await w.poll();
    expect(started[0]).toMatchObject({ dryRun: true });
    await settle(w, "nightly", started[0]!.tickId);
    expect(w.state.submitted).toEqual([]);
    expect(w.hub.list().submissions).toHaveLength(0);
    expect(Object.keys((await LoopStore.peek(w.dir)).submissions)).toEqual([]);
    expect(await w.control()).toMatchObject({ mode: "dry-run", lastTick: { dryRun: true, result: "decided" } });
  });

  it("starts at most one tick per loop: a poll while one is in flight starts nothing", async () => {
    const w = await world();
    await w.live();
    let open!: () => void;
    w.state.gate = new Promise<void>((resolve) => { open = resolve; });
    const { started } = await w.poll();
    expect(started).toHaveLength(1);
    w.clock.t = T0 + 5 * HOUR;
    for (let i = 0; i < 200 && w.state.calls.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect((await w.poll()).started).toEqual([]);
    expect(w.state.calls).toHaveLength(1);
    open();
    await settle(w, "nightly", started[0]!.tickId);
  });

  it("starts nothing while the host says no (the hub is closing or has a fault) and starts when it says yes again", async () => {
    const w = await world();
    await w.live();
    w.state.canTick = false;
    expect(await w.poll()).toEqual({ started: [], failed: [] });
    expect(w.state.calls).toEqual([]);
    w.state.canTick = true;
    expect((await w.poll()).started).toHaveLength(1);
  });

  it("a deferred outcome holds scheduled ticks back until its time, a later tick clears it", async () => {
    const until = new Date(T0 + 3 * HOUR).toISOString().replace(".000Z", "Z");
    const w = await world({ kind: "deferred", until, reason: "rate limit", transcript });
    await w.live();
    await settle(w, "nightly", (await w.poll()).started[0]!.tickId);
    expect(await w.control()).toMatchObject({ deferredUntil: until, lastTick: { result: "deferred", reason: "rate limit" } });
    w.state.next = cands("a");
    w.clock.t = T0 + 2 * HOUR;
    expect((await w.poll()).started).toEqual([]);
    expect((await w.status()).schedule).toMatchObject({ nextTickAt: new Date(until).toISOString(), deferredUntil: until });
    w.clock.t = T0 + 3 * HOUR;
    const { started } = await w.poll();
    expect(started).toHaveLength(1);
    await settle(w, "nightly", started[0]!.tickId);
    expect(await w.control()).not.toHaveProperty("deferredUntil");
    expect(w.state.submitted).toHaveLength(1);
  });

  it("a failing tick is recorded and the schedule moves on; a tick that cannot start is recorded too, not retried every poll", async () => {
    const w = await world(new Error("evaluator exploded"));
    await w.live();
    const { started } = await w.poll();
    await settle(w, "nightly", started[0]!.tickId);
    expect(await w.control()).toMatchObject({ lastTick: { result: "blocked", reason: expect.stringMatching(/evaluator failed: evaluator exploded/) } });
    // A tick that throws after the evaluator (its log cannot be written) is a failed tick, not a crash.
    w.clock.t = T0 + HOUR;
    await rm(path.join(w.dir, "decisions.ndjson"), { force: true });
    await mkdir(path.join(w.dir, "decisions.ndjson"));
    const second = await w.poll();
    expect(second.started).toHaveLength(1);
    await settle(w, "nightly", second.started[0]!.tickId);
    expect(await w.loops.tickStatus("nightly", second.started[0]!.tickId)).toMatchObject({ status: "failed" });
    expect(await w.control()).toMatchObject({ lastTick: { result: "failed" }, nextTickAt: new Date(T0 + 2 * HOUR).toISOString() });
    // A host that cannot submit cannot start a live tick: recorded as failed, and not tried again at every poll.
    w.clock.t = T0 + 3 * HOUR;
    const { submit: _submit, ...withoutSubmit } = w.options();
    const mute = createHubLoops(withoutSubmit);
    expect((await mute.pollSchedule()).failed).toEqual([{ loop: "nightly", error: expect.stringMatching(/cannot submit runs/) }]);
    expect(await w.control()).toMatchObject({ lastTick: { tickId: "none", result: "failed" }, nextTickAt: new Date(T0 + 4 * HOUR).toISOString() });
    expect(await mute.pollSchedule()).toEqual({ started: [], failed: [] });
  });

  it("ignores a loop that is incomplete", async () => {
    const w = await world();
    await w.live();
    await rm(path.join(w.dir, "profile.json"));
    expect(await w.poll()).toEqual({ started: [], failed: [] });
  });
});

describe("review fixes", () => {
  it("a reason with control characters or an empty one never makes the loop incomplete", async () => {
    const w = await world(new Error("bad\u0000thing\u0007"));
    await w.live();
    const { started } = await w.poll();
    await settle(w, "nightly", started[0]!.tickId);
    const stored = await w.control();
    expect(JSON.stringify(stored)).not.toMatch(/\\u0000|\\u0007/);
    expect((await w.status()).stateError).toBeUndefined();
    // An odd reason already on disk (empty, NUL) is tolerated on read.
    for (const reason of ["", "x\u0000y", 7]) {
      await writeFile(path.join(w.dir, "loop.json"), JSON.stringify({ ...stored, lastTick: { ...(stored["lastTick"] as object), reason } }));
      const status = await w.status();
      expect(status.stateError).toBeUndefined();
      expect(status.schedule.lastTick?.reason).toEqual(expect.any(String));
    }
  });

  it("a replace that changes every resets the schedule of a disabled loop", async () => {
    const w = await world();
    await w.live();
    await settle(w, "nightly", (await w.poll()).started[0]!.tickId);
    await w.loops.disableLoop("nightly");
    expect(await w.control()).toHaveProperty("nextTickAt");
    await w.loops.addLoop(await writeLoop(w.work, "nightly", { every: "30m" }), { replace: true });
    const after = await w.control();
    expect(after).not.toHaveProperty("nextTickAt");
    expect(after).not.toHaveProperty("lastTickStartedAt");
    expect(after).toMatchObject({ enabled: false });
  });

  it("a failed deferred disable write does not leave the loop unschedulable", async () => {
    const w = await world();
    await w.live();
    let open!: () => void;
    w.state.gate = new Promise<void>((resolve) => { open = resolve; });
    const { started } = await w.poll();
    await w.loops.disableAll();
    const file = path.join(w.dir, "loop.json");
    const saved = await readFile(file, "utf8");
    await rm(file);
    await mkdir(file);
    open();
    for (let i = 0; i < 200 && (await w.loops.health()).ticking > 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    await rm(file, { recursive: true });
    await writeFile(file, saved);
    expect((await w.status()).schedule.disablePending).toBe(false);
    w.clock.t = T0 + 9 * HOUR;
    expect((await w.poll()).started).toHaveLength(1);
    void started;
  });

  it("a poll that finds the host no longer willing right before starting does not start", async () => {
    const w = await world();
    await w.live();
    let calls = 0;
    const loops = createHubLoops({ ...w.options(), canTick: () => ++calls === 1 });
    expect(await loops.pollSchedule()).toEqual({ started: [], failed: [] });
    expect(calls).toBe(2);
  });

  it("the latest decisions shown are those of the loop's current mode", async () => {
    const w = await world();
    await w.loops.enableLoop("nightly", { dryRun: true });
    await settle(w, "nightly", (await w.poll()).started[0]!.tickId);
    expect(Object.keys((await w.status()).latest)).toEqual(["a"]);
    await w.loops.enableLoop("nightly", { dryRun: false, rehearsal: true });
    expect((await w.status()).latest).toEqual({});
  });
});

describe("the timer", () => {
  it("startScheduler arms one 30 s timer once, its beat polls, stopScheduler stops it and later beats do nothing", async () => {
    const w = await world();
    await w.live();
    const loops = createHubLoops(w.options());
    loops.startScheduler();
    loops.startScheduler();
    expect(w.timers).toHaveLength(1);
    expect((await loops.health()).scheduler).toBe("running");
    w.timers[0]!();
    for (let i = 0; i < 200 && w.state.calls.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(w.state.calls).toEqual(["nightly"]);
    for (let i = 0; i < 200 && (await loops.health()).ticking > 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    loops.stopScheduler();
    expect(w.stops()).toBe(1);
    expect((await loops.health()).scheduler).toBe("stopped");
    w.clock.t = T0 + 9 * HOUR;
    expect(await loops.pollSchedule()).toEqual({ started: [], failed: [] });
  });
});

describe("the evaluator cap across scheduled ticks", () => {
  it("with loopEvaluators 1 two loops that are due together never evaluate at the same time", async () => {
    const w = await world();
    await w.loops.addLoop(await writeLoop(w.work, "other"));
    let active = 0, peak = 0;
    const release: Array<() => void> = [];
    const runContained = async (spec: HubContainedSpec): Promise<HubContainedResult> => {
      void spec; active++; peak = Math.max(peak, active);
      await new Promise<void>((resolve) => release.push(resolve));
      active--;
      return { exitCode: 0, signal: null, stdout: `${JSON.stringify({ outcome: { kind: "candidates", candidates: [] }, transcript })}\n`, stderrTail: "", timedOut: false, outputTooLarge: false, oomKilled: false };
    };
    const evaluate = createContainedEvaluator({ runContained, environment: { HOME: w.base, PATH: process.env.PATH }, config: { loopEvaluatorMemory: null, loopEvaluators: 1 }, command: () => ({ executable: "/usr/bin/node", args: ["/install/main.js"] }) });
    const loops = createHubLoops({ ...w.options(), evaluate });
    await loops.enableLoop("nightly", { dryRun: false });
    await loops.enableLoop("other", { dryRun: false });
    const { started } = await loops.pollSchedule();
    expect(started.map((s) => s.loop)).toEqual(["nightly", "other"]);
    for (let i = 0; i < 100 && release.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(active).toBe(1);
    release.shift()!();
    for (let i = 0; i < 100 && release.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    release.shift()!();
    for (const s of started) await settle({ loops }, s.loop, s.tickId);
    expect(peak).toBe(1);
  });
});

describe("the kill switch", () => {
  it("disables every loop; an incomplete loop and a disabled one are reported, not changed", async () => {
    const w = await world();
    await w.loops.addLoop(await writeLoop(w.work, "second"));
    await w.loops.addLoop(await writeLoop(w.work, "third"));
    await w.loops.addLoop(await writeLoop(w.work, "broken"));
    await w.live();
    await w.loops.enableLoop("second", { dryRun: true });
    await rm(path.join(w.hubDir, "loops", "broken", "profile.json"));
    const reply = await w.loops.disableAll();
    expect(reply).toEqual({ disabled: ["nightly", "second"], alreadyDisabled: ["third"], pending: [], incomplete: ["broken"] });
    expect((await w.status()).enabled).toBe(false);
    expect((await w.status("second")).enabled).toBe(false);
    expect(await w.poll()).toEqual({ started: [], failed: [] });
  });

  it("does not interrupt a tick in flight: its loop is pending, finishes its tick, and is then disabled", async () => {
    const w = await world();
    await w.live();
    let open!: () => void;
    w.state.gate = new Promise<void>((resolve) => { open = resolve; });
    const { started } = await w.poll();
    const reply = await w.loops.disableAll();
    expect(reply).toMatchObject({ disabled: [], pending: ["nightly"] });
    expect((await w.status()).schedule.disablePending).toBe(true);
    expect((await w.status()).enabled).toBe(true);
    // No new scheduled tick for it meanwhile, and the tick that is in flight still completes with its submission.
    w.clock.t = T0 + 9 * HOUR;
    expect((await w.poll()).started).toEqual([]);
    open();
    await settle(w, "nightly", started[0]!.tickId);
    expect(w.state.submitted.map((s) => s.key)).toEqual(["loop:nightly:a:0"]);
    for (let i = 0; i < 100 && (await w.status()).enabled; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    const after = await w.status();
    expect(after).toMatchObject({ enabled: false, schedule: { disablePending: false } });
    expect(await w.control()).toMatchObject({ enabled: false, lastTick: { result: "decided" } });
    expect(await w.poll()).toEqual({ started: [], failed: [] });
  });
});

describe("health", () => {
  it("counts the loops by mode and names the earliest next tick", async () => {
    const w = await world();
    await w.loops.addLoop(await writeLoop(w.work, "b", { every: "2h" }));
    await w.loops.addLoop(await writeLoop(w.work, "c"));
    expect(await w.loops.health()).toEqual({ total: 3, incomplete: 0, enabled: 0, live: 0, dryRun: 0, rehearsal: 0, ticking: 0, scheduler: "stopped" });
    await w.live();
    await w.loops.enableLoop("b", { dryRun: true });
    await w.loops.enableLoop("c", { dryRun: false, rehearsal: true });
    const health = await w.loops.health();
    expect(health).toMatchObject({ total: 3, enabled: 3, live: 1, dryRun: 1, rehearsal: 1, next: { at: new Date(T0).toISOString() } });
  });
});

describe("rehearsal mode", () => {
  it("is exclusive with dry-run, needs a task template and is reported by status", async () => {
    const w = await world();
    expect(await refusal(w.loops.enableLoop("nightly", { dryRun: true, rehearsal: true }))).toMatchObject({ status: 400, message: expect.stringMatching(/exclude each other/) });
    await w.loops.addLoop(await writeLoop(w.work, "bare", { task: undefined }));
    expect(await refusal(w.loops.enableLoop("bare", { dryRun: false, rehearsal: true }))).toMatchObject({ status: 409, message: expect.stringMatching(/no task template/) });
    expect(await w.loops.enableLoop("nightly", { dryRun: false, rehearsal: true })).toMatchObject({ enabled: true, mode: "rehearsal" });
  });

  it("ticks on a separate store, submits rehearsals under hub keys scoped apart, and leaves the loop's own store alone", async () => {
    const w = await world(cands("a", "b"));
    await w.loops.enableLoop("nightly", { dryRun: false, rehearsal: true });
    const { started } = await w.poll();
    await settle(w, "nightly", started[0]!.tickId);
    const report = await w.loops.tickStatus("nightly", started[0]!.tickId);
    expect(report).toMatchObject({ status: "done", dryRun: false, rehearsal: true, result: { kind: "decided" } });
    // The hub's rehearsal scope holds the keys; the real one does not.
    const key = "loop:nightly:a:0";
    expect(w.hub.lookupKey(key, true)).toMatchObject({ archived: false, state: "queued" });
    expect(w.hub.lookupKey(key, false)).toBeUndefined();
    expect(w.hub.inspect(w.hub.lookupKey(key, true)!.id).input.rehearsal).toEqual({});
    expect(w.state.submitted).toEqual([{ key, rehearsal: {} }, { key: "loop:nightly:b:0", rehearsal: {} }]);
    expect(w.state.preflights).toEqual([{}]);
    // The separate store, with its own generations and ledger; the real state.json is never created.
    expect(Object.keys((await LoopStore.peek(path.join(w.dir, "rehearsal"))).submissions).sort()).toEqual([key, "loop:nightly:b:0"]);
    await expect(stat(path.join(w.dir, "state.json"))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await stat(path.join(w.dir, "rehearsal", "tasks"))).isDirectory()).toBe(true);
    await expect(stat(path.join(w.dir, "tasks"))).rejects.toMatchObject({ code: "ENOENT" });
    const status = await w.status();
    expect(status).toMatchObject({ mode: "rehearsal", startsToday: 2, liveRuns: 2 });
    expect((await w.loops.decisions("nightly", 1)).entries[0]).toMatchObject({ rehearsal: true, dryRun: false, started: 2 });
    // A second tick sees the rehearsal keys as live and starts nothing; real-scope lookups never see them.
    w.clock.t = T0 + HOUR;
    const again = await w.poll();
    await settle(w, "nightly", again.started[0]!.tickId);
    expect(await w.loops.tickStatus("nightly", again.started[0]!.tickId)).toMatchObject({ rehearsal: true, decisions: [{ action: "skip", reason: "live: already queued" }, { action: "skip" }] });
    expect(w.state.submitted).toHaveLength(2);
  });

  it("a live loop and its rehearsal do not share keys: switching mode starts the same subject again, as a real run", async () => {
    const w = await world(cands("a"));
    await w.loops.enableLoop("nightly", { dryRun: false, rehearsal: true });
    await w.loops.tickLoop("nightly", { dryRun: false });
    await w.live();
    const report = await w.loops.tickLoop("nightly", { dryRun: false });
    expect(report).toMatchObject({ decisions: [{ action: "start", key: "loop:nightly:a:0" }] });
    expect(report.rehearsal).toBeUndefined();
    expect(w.hub.lookupKey("loop:nightly:a:0", false)).toBeDefined();
    expect(w.hub.lookupKey("loop:nightly:a:0", true)).toBeDefined();
    expect(w.state.submitted.map((s) => s.rehearsal)).toEqual([{}, undefined]);
  });

  it("recovers an unfinished intent of the rehearsal store against the rehearsal scope, without submitting", async () => {
    const w = await world(cands("a"));
    await w.loops.enableLoop("nightly", { dryRun: false, rehearsal: true });
    // A crash after the submission landed: the intent is in the rehearsal store, the hub holds the rehearsal key.
    const input = { ...fakeInput(), rehearsal: {} };
    const landed = await w.hub.submit({ key: "loop:nightly:a:0", requestDigest: inputDigest(input), input });
    const store = await LoopStore.open(path.join(w.dir, "rehearsal"));
    await store.intent("a", "loop:nightly:a:0", "2026-11-30T09:00:00Z");
    await store.intent("b", "loop:nightly:b:0", "2026-11-30T09:00:00Z");
    await store.close();
    const report = await createHubLoops(w.options()).recover();
    expect(report.recovered).toEqual([
      { loop: "nightly", key: "loop:nightly:a:0", action: "started", runId: landed.runId, submissionId: landed.id },
      { loop: "nightly", key: "loop:nightly:b:0", action: "abandoned" },
    ]);
    expect(w.state.submitted).toEqual([]);
  });
});

describe("over the socket", () => {
  it("the kill switch route, enable with rehearsal, scheduled ticks on the hub's timer and the health summary", async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), "gl-loop-sched-http-"));
    cleanups.push(() => rm(base, { recursive: true, force: true }));
    const work = await workDirectory(base);
    const timers: Array<() => void> = [];
    let calls = 0;
    const evaluate: NonNullable<HubLoopsOptions["evaluate"]> = async () => { calls++; return cands("a"); };
    const { socket, directory } = await socketEnvironment(cleanups, 0, undefined, undefined, undefined, undefined, {
      loopEvaluate: evaluate, loopTimer: { every: (poll) => { timers.push(poll); return () => undefined; } }, loopJitter: () => 0, loopNow: () => new Date(T0),
    });
    expect(timers).toHaveLength(1);
    await hubRequest("POST", "/v1/loops", { definitionPath: await writeLoop(work, "nightly") }, socket);
    await hubRequest("POST", "/v1/loops", { definitionPath: await writeLoop(work, "disable") }, socket);
    expect(await refusal(hubRequest("POST", "/v1/loops/nightly/enable", { rehearsal: "yes" }, socket))).toMatchObject({ status: 400 });
    expect(await refusal(hubRequest("POST", "/v1/loops/nightly/enable", { dryRun: true, rehearsal: true }, socket))).toMatchObject({ status: 400 });
    expect(await hubRequest("POST", "/v1/loops/nightly/enable", { rehearsal: true }, socket)).toMatchObject({ enabled: true, mode: "rehearsal" });
    expect(await hubRequest("POST", "/v1/loops/disable/enable", { dryRun: true }, socket)).toMatchObject({ mode: "dry-run" });
    let health = await hubRequest<HubHealth>("GET", "/v1/health", undefined, socket);
    expect(health.loops).toMatchObject({ total: 2, enabled: 2, rehearsal: 1, dryRun: 1, live: 0, scheduler: "running", next: { at: new Date(T0).toISOString() } });
    // The hub's own timer beat runs the due loops.
    timers[0]!();
    for (let i = 0; i < 300 && calls < 2; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls).toBe(2);
    for (let i = 0; i < 300; i++) {
      health = await hubRequest<HubHealth>("GET", "/v1/health", undefined, socket);
      if (health.loops?.ticking === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(health.loops?.ticking).toBe(0);
    expect(health.counts).toEqual({ queued: 1 });
    expect(health.rehearsalCounts).toEqual({ queued: 1 });
    expect(JSON.parse(await readFile(path.join(directory, "loops", "nightly", "loop.json"), "utf8"))).toMatchObject({ lastTick: { result: "decided" } });
    // The kill switch has its own route (a loop may be named "disable").
    const killed = await hubRequest<DisableAllReply>("POST", "/v1/loops-all/disable", {}, socket);
    expect(killed.disabled).toEqual(["disable", "nightly"]);
    expect(await hubRequest("GET", "/v1/loops/disable", undefined, socket)).toMatchObject({ name: "disable", enabled: false });
    expect(await refusal(hubRequest("POST", "/v1/loops-all/disable", { extra: 1 }, socket))).toMatchObject({ status: 400 });
    health = await hubRequest<HubHealth>("GET", "/v1/health", undefined, socket);
    expect(health.loops).toMatchObject({ enabled: 0, live: 0 });
    // The CLI.
    const out: string[] = [], err: string[] = [];
    await hubRequest("POST", "/v1/loops/nightly/enable", { dryRun: true }, socket);
    expect(await loopCommand(["disable", "--all", "--socket", socket], (l) => out.push(l), (l) => err.push(l))).toBe(0);
    expect(out.join("\n")).toMatch(/disabled 1 loop: nightly/);
    expect(await loopCommand(["enable", "nightly", "--rehearsal", "--socket", socket], (l) => out.push(l), (l) => err.push(l))).toBe(0);
    expect(out.at(-1)).toBe("loop nightly is enabled (rehearsal)");
    expect(await loopCommand(["status", "nightly", "--socket", socket], (l) => out.push(l), (l) => err.push(l))).toBe(0);
    expect(out.at(-1)).toMatch(/schedule: next tick/);
    expect(await loopCommand(["enable", "nightly", "--dry-run", "--rehearsal", "--socket", socket], (l) => out.push(l), (l) => err.push(l))).toBe(1);
    expect(await loopCommand(["enable", "--all", "nightly", "--socket", socket], (l) => out.push(l), (l) => err.push(l))).toBe(1);
    expect(await loopCommand(["disable", "--all", "nightly", "--socket", socket], (l) => out.push(l), (l) => err.push(l))).toBe(1);
    expect(await loopCommand(["tick", "nightly", "--rehearsal", "--socket", socket], (l) => out.push(l), (l) => err.push(l))).toBe(1);
  });
});
