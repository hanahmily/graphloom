// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HubClosingError, type HubContainedResult } from "@graphloom/hub";
import type { HubHealth, HubInput } from "@graphloom/sdk";
import { hubRequest } from "../src/hub-client.js";
import type { LoopStatus } from "../src/hub-loops.js";
import { serveHub, type HubServiceOptions } from "../src/hub-server.js";
import { loopCommand } from "../src/loop-cli.js";
import { fakeInput, passingDoctor, SocketTestDriver } from "./hub-test-env.js";

// A hub that stops while a loop's tick is running (docs/design-loop.md section 6.1, "A tick the hub's stop cuts off"): a real hub
// over its socket, stopped and started again on the same directory, with the real evaluator on a stand-in for its contained child.

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });
const T0 = Date.parse("2026-11-30T10:00:00Z");
const MINUTE = 60_000, HOUR = 60 * MINUTE;
const iso = (ms: number) => new Date(ms).toISOString();
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const never = <T>() => new Promise<T>(() => undefined);
const until = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 20_000, interval: 10 });

/** As the Linux driver does: closing it ends a contained child that still runs with a HubClosingError, and nothing starts after it. */
class ClosingDriver extends SocketTestDriver {
  running = new Set<(error: Error) => void>();
  private closed = false;
  hang = (): Promise<HubContainedResult> => new Promise((_resolve, reject) => {
    if (this.closed) reject(new HubClosingError()); else this.running.add(reject);
  });
  async close(): Promise<void> { this.closed = true; for (const reject of this.running) reject(new HubClosingError()); this.running.clear(); }
}
const ended = (over: Partial<HubContainedResult> = {}): HubContainedResult => ({ exitCode: 0, signal: null, stdout: "", stderrTail: "", timedOut: false, outputTooLarge: false, oomKilled: false, ...over });
const found = (...keys: string[]) => async () => ended({ stdout: `${JSON.stringify({ outcome: { kind: "candidates", candidates: keys.map((key) => ({ key, taskArgs: [] })) }, transcript: { protocol: 1, now: "", rounds: [] } })}\n` });

async function world() {
  const base = await mkdtemp(path.join(os.tmpdir(), "gl-loop-stop-"));
  cleanups.push(() => rm(base, { recursive: true, force: true }));
  const directory = path.join(base, "hub");
  await mkdir(directory, { mode: 0o700 });
  const bundle = path.join(base, "plugins", "g");
  await mkdir(path.join(base, "bundle"));
  await mkdir(path.dirname(bundle));
  await mkdir(path.join(base, "profiles"));
  await symlink(path.join(base, "bundle"), bundle);
  await writeFile(path.join(bundle, "graphloom.manifest.json"), JSON.stringify({ graphId: "g", version: "1.0.0", sdkProtocol: 1, entryPoints: { createGraph: "./index.mjs" }, repository: "none", loop: { protocol: 1, reads: [] } }));
  await writeFile(path.join(bundle, "index.mjs"), "export function createGraph() { return {}; }\n");
  await writeFile(path.join(base, "profiles", "p.json"), "{}");
  const definition = path.join(base, "nightly.json");
  await writeFile(definition, JSON.stringify({ name: "nightly", every: "1h", graph: "g", profile: "p", sink: "hub", limits: { maxStartsPerTick: 1, maxLiveRuns: 5, maxStartsPerDay: 1 }, task: { request: "Handle {key}." } }));
  const clock = { t: T0 };
  const socket = path.join(directory, "hub.sock");
  const capture = async (file: string): Promise<HubInput> => { const task = readFileSync(file, "utf8"); return { ...fakeInput(file), task, taskDigest: sha(task) }; };
  /** A hub on the directory (the first, or the one after a restart); `beat` is its scheduler's 30 s timer. */
  const start = async (over: Partial<HubServiceOptions> = {}) => {
    const driver = new ClosingDriver();
    let beat = () => {};
    const service = await serveHub({
      config: { directory, socket, cgroupRoot: "/not-used", maxConcurrentRuns: 0, retry: { automatic: true, maxAutomaticResumes: 5, maxElapsedMs: 60000, baseDelayMs: 1000, maxDelayMs: 10000 }, pollIntervalMs: 1000, shutdownGraceMs: 0 },
      driver, environment: { HOME: base, PATH: process.env.PATH }, doctor: passingDoctor, captureInput: capture,
      loopTimer: { every: (poll) => { beat = poll; return () => undefined; } }, loopJitter: () => 0, loopNow: () => new Date(clock.t), ...over,
    });
    cleanups.push(() => service.close());
    return { service, driver, beat: () => beat() };
  };
  const control = async () => JSON.parse(await readFile(path.join(directory, "loops", "nightly", "loop.json"), "utf8")) as { nextTickAt?: string; lastTick?: { result: string; reason?: string } };
  const log = async () => (await readFile(path.join(directory, "loops", "nightly", "decisions.ndjson"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { result: { kind: string; reason?: string }; recovery?: Array<{ key: string; action: string }> });
  const get = <T>(route: string) => hubRequest<T>("GET", route, undefined, socket);
  const events = async (type: string) => (await get<{ events: Array<{ type: string; message: string }> }>("/v1/events?since=0")).events.filter((e) => e.type === type);
  const status = () => get<LoopStatus>("/v1/loops/nightly");
  /** Every tick of the running hub has ended, its events recorded with it. */
  const idle = async (ticks: number) => { await until(async () => { expect((await log()).filter((e) => e.result.kind !== "recovered")).toHaveLength(ticks); expect((await get<HubHealth>("/v1/health")).loops?.ticking).toBe(0); }); };
  const cli = async (...argv: string[]) => { const out: string[] = [], err: string[] = []; const code = await loopCommand([...argv, "--socket", socket], (l) => out.push(l), (l) => err.push(l), { pollMs: 10, timeoutMs: 30_000 }); return { code, out: out.join("\n"), err: err.join("\n") }; };
  const add = async () => { await hubRequest("POST", "/v1/loops", { definitionPath: definition }, socket); await hubRequest("POST", "/v1/loops/nightly/enable", {}, socket); };
  return { clock, start, control, log, get, events, status, idle, cli, add };
}
const KEY = "loop:nightly:a:0";

describe("the hub stops while a loop's tick is running", () => {
  it("during the evaluation: no blocked mark and no event, the loop ticks again a minute after that tick's start, and submits once", async () => {
    const w = await world();
    const first = await w.start();
    await w.add();
    first.driver.contained = first.driver.hang;
    first.beat();
    await until(() => expect(first.driver.running.size).toBe(1));
    await first.service.close();
    await until(async () => expect((await w.control()).nextTickAt).toBe(iso(T0 + MINUTE)));
    expect((await w.control()).lastTick).toBeUndefined();
    expect((await w.log()).map((e) => e.result)).toEqual([{ kind: "interrupted", reason: "the hub stopped during the evaluation" }]);

    // Restarted at once: not before the minute is over.
    w.clock.t = T0 + 5_000;
    const second = await w.start();
    second.driver.contained = found("a");
    expect((await w.status()).schedule.nextTickAt).toBe(iso(T0 + MINUTE));
    expect(await w.status()).not.toHaveProperty("blocked");
    w.clock.t = T0 + MINUTE;
    second.beat();
    await w.idle(2);
    expect(second.service.hub.list().submissions.map((s) => s.key)).toEqual([KEY]);
    expect(await w.status()).toMatchObject({ startsToday: 1, schedule: { nextTickAt: iso(T0 + MINUTE + HOUR), lastTick: { result: "decided" } } });
    expect(await w.events("loop.blocked")).toEqual([]);
    // The day's one start is spent, once.
    second.driver.contained = found("a", "b");
    w.clock.t = T0 + MINUTE + HOUR;
    second.beat();
    await w.idle(3);
    expect(second.service.hub.list().submissions).toHaveLength(1);
  }, 60_000);

  it("a child killed by anything else blocks the tick as before, and a tick cut off later neither clears nor replaces that", async () => {
    const w = await world();
    const first = await w.start();
    await w.add();
    first.driver.contained = async () => ended({ exitCode: null, signal: "SIGKILL" });
    first.beat();
    await w.idle(1);
    const blocked = { kind: "blocked", reason: "evaluator failed: killed by SIGKILL" };
    expect((await w.log())[0]!.result).toEqual(blocked);
    expect(await w.control()).toMatchObject({ nextTickAt: iso(T0 + HOUR), lastTick: { result: "blocked", reason: blocked.reason } });
    await until(async () => expect(await w.events("loop.blocked")).toHaveLength(1));

    first.driver.contained = first.driver.hang;
    w.clock.t = T0 + HOUR;
    first.beat();
    await until(() => expect(first.driver.running.size).toBe(1));
    await first.service.close();
    await until(async () => expect((await w.control()).nextTickAt).toBe(iso(T0 + HOUR + MINUTE)));
    expect((await w.control()).lastTick).toMatchObject({ result: "blocked", reason: blocked.reason });

    const second = await w.start();
    expect(await w.status()).toMatchObject({ blocked: { reason: blocked.reason } });
    const open = async () => (await w.get<{ events: Array<{ type: string }> }>("/v1/inbox")).events.map((e) => e.type);
    expect(await open()).toEqual(["loop.blocked"]);
    // The same block again raises nothing new: the mark was kept, not dropped and set again.
    second.driver.contained = async () => ended({ exitCode: null, signal: "SIGKILL" });
    w.clock.t = T0 + HOUR + MINUTE;
    second.beat();
    await w.idle(3);
    expect(await w.events("loop.blocked")).toHaveLength(1);
    second.driver.contained = found();
    w.clock.t += HOUR;
    second.beat();
    await w.idle(4);
    await until(async () => expect(await open()).toEqual([]));
    expect(await w.status()).not.toHaveProperty("blocked");
  }, 60_000);

  it.each(["preflight", "capture"] as const)("during the %s of a start: nothing lands, recovery settles the intent, and the next tick submits once", async (point) => {
    const w = await world();
    let reached = false;
    const stuck = <T>() => { reached = true; return never<T>(); };
    const first = await w.start(point === "preflight" ? { doctor: stuck } : { captureInput: stuck });
    await w.add();
    first.driver.contained = found("a");
    first.beat();
    await until(() => expect(reached).toBe(true));
    await first.service.close();
    await until(async () => expect((await w.control()).nextTickAt).toBe(iso(T0 + MINUTE)));
    expect((await w.log()).map((e) => e.result)).toEqual([{ kind: "interrupted", reason: "the hub stopped before anything was started" }]);
    expect(first.service.hub.list().submissions).toEqual([]);

    const second = await w.start();
    expect((await w.log()).slice(1).map((e) => e.recovery)).toEqual(point === "preflight" ? [] : [[{ key: KEY, action: "abandoned" }]]);
    second.driver.contained = found("a");
    w.clock.t = T0 + MINUTE;
    second.beat();
    await w.idle(2);
    expect(second.service.hub.list().submissions.map((s) => s.key)).toEqual([KEY]);
    expect((await w.status()).startsToday).toBe(1);
    expect(await w.events("loop.blocked")).toEqual([]);
  }, 60_000);

  it.each([["a manual live tick", []], ["a dry run", ["--dry-run"]]] as const)("%s: the caller is told the hub stopped, and the log says how the tick ended", async (_name, flags) => {
    const w = await world();
    const first = await w.start();
    await w.add();
    first.driver.contained = first.driver.hang;
    const answer = w.cli("tick", "nightly", ...flags);
    await until(() => expect(first.driver.running.size).toBe(1));
    await first.service.close();
    const told = await answer;
    expect(told.code).toBe(1);
    expect(told.err).toMatch(/^graphloom loop tick: the hub stopped, or cannot be reached, before tick t-\S+ answered \(.*\); once it runs again, graphloom loop decisions nightly shows how the tick ended/);
    await until(async () => expect(await w.log()).toHaveLength(1));
    // Only a tick that counts for the schedule moves it.
    if (flags.length === 0) await until(async () => expect((await w.control()).nextTickAt).toBe(iso(T0 + MINUTE)));
    else expect(await w.control()).not.toHaveProperty("nextTickAt");
    await w.start();
    expect((await w.cli("decisions", "nightly")).out).toMatch(/: interrupted: the hub stopped during the evaluation/);
  }, 60_000);
});
