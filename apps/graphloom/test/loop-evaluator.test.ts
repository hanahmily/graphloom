// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { lstat, mkdir, mkdtemp, readFile, readlink, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubClosingError, HubContainmentUnavailable, type HubContainedResult, type HubContainedSpec } from "@graphloom/hub";
import { parseLoopDefinition } from "@graphloom/loop";
import type { LoopEvaluationRequest } from "../src/hub-loops.js";
import { createContainedEvaluator, evaluatorEnvironment, EVALUATOR_MAX_STDOUT, EVALUATOR_TIMEOUT_MS, parseEvaluatorResult, prepareEvalDirectory, Semaphore } from "../src/loop-evaluator.js";
import { LOOP_EVALUATE_START_LINE } from "../src/loop-evaluate-child.js";

const dirs: string[] = [];
afterEach(async () => { while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true }); });
const transcript = { protocol: 1, now: "2026-11-30T10:00:00Z", rounds: [] };
const result = (over: Partial<HubContainedResult> = {}): HubContainedResult => ({ exitCode: 0, signal: null, stdout: "", stderrTail: "", timedOut: false, outputTooLarge: false, oomKilled: false, ...over });
const line = (outcome: unknown) => `${JSON.stringify({ outcome, transcript })}\n`;

async function request(): Promise<LoopEvaluationRequest> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gl-loop-evaluator-"));
  dirs.push(dir);
  await mkdir(path.join(dir, "bundle"));
  await writeFile(path.join(dir, "profile.json"), JSON.stringify({ loop: {} }));
  const definition = parseLoopDefinition({ name: "n", every: "1h", graph: "g", profile: "p", sink: "hub", limits: { maxLiveRuns: 1, maxStartsPerDay: 1 } });
  return { name: "n", definition, directory: dir, loopDir: dir, profileFile: path.join(dir, "profile.json"), bundle: { path: path.join(dir, "bundle"), manifestDigest: "a".repeat(64), version: "1.0.0" } };
}
const env = { HOME: "/home/x", PATH: "/usr/bin" };

/** Polls until the condition holds: the evaluator prepares its directory before it runs, which takes a variable time on a loaded host. */
async function until(condition: () => boolean, what: string, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
/** A short settle after the awaited state, so an evaluator that wrongly ran beyond the cap would have started by now. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 100));
const config = { loopEvaluatorMemory: 512 * 1024 * 1024, loopEvaluators: 1 };

describe("the child's environment", () => {
  it("drops the write token variable and the hub's own socket variables, keeps the read token and the runner config path", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gl-loop-env-"));
    dirs.push(dir);
    const runner = path.join(dir, "runner.json");
    await writeFile(runner, JSON.stringify({ harness: "pi", allowUnrestricted: true, github: { tokenEnv: "READ_TOKEN", writeTokenEnv: "WRITE_TOKEN", pushTokenEnv: "PUSH_TOKEN" } }));
    const out = await evaluatorEnvironment({ ...env, READ_TOKEN: "r", WRITE_TOKEN: "w", PUSH_TOKEN: "p", GRAPHLOOM_HUB_SOCKET: "/s", GRAPHLOOM_HUB_STATE: "/d", OTHER: "o" }, { runnerConfig: runner });
    expect(out).toMatchObject({ READ_TOKEN: "r", OTHER: "o", PATH: "/usr/bin", GRAPHLOOM_RUNNER_CONFIG: runner });
    expect("WRITE_TOKEN" in out).toBe(false);
    expect("PUSH_TOKEN" in out).toBe(false);
    expect("GRAPHLOOM_HUB_SOCKET" in out).toBe(false);
    expect("GRAPHLOOM_HUB_STATE" in out).toBe(false);
  });

  it("refuses to build an environment when the runner config cannot be read (the write token's name would be unknown)", async () => {
    await expect(evaluatorEnvironment(env, { runnerConfig: "/nonexistent/runner.json" })).rejects.toThrow(/runner config cannot be read, so the write token variable is unknown/);
  });
});

describe("the eval directory", () => {
  it("is fresh each time, private, with plugins/<graph> linked to the resolved bundle and the profile copied", async () => {
    const r = await request();
    const first = await prepareEvalDirectory(r);
    await writeFile(path.join(first.directory, "stale"), "x");
    const second = await prepareEvalDirectory(r);
    expect(second.directory).toBe(path.join(r.directory, "eval"));
    await expect(lstat(path.join(second.directory, "stale"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readlink(path.join(second.directory, "plugins", "g"))).toBe(r.bundle.path);
    expect(await readFile(second.profile, "utf8")).toBe(JSON.stringify({ loop: {} }));
    expect((await stat(second.directory)).mode & 0o777).toBe(0o700);
    expect((await stat(second.profile)).mode & 0o777).toBe(0o600);
    // The bundle itself is never touched by the cleanup of a previous eval directory.
    expect((await stat(r.bundle.path)).isDirectory()).toBe(true);
  });
});

describe("the contained evaluator", () => {
  function evaluator(run: (spec: HubContainedSpec) => Promise<HubContainedResult> | HubContainedResult, over: Partial<Parameters<typeof createContainedEvaluator>[0]> = {}) {
    const specs: HubContainedSpec[] = [];
    const evaluate = createContainedEvaluator({ runContained: async (spec) => { specs.push(spec); return run(spec); }, environment: env, config, command: () => ({ executable: "/usr/bin/node", args: ["/install/main.js"] }), ...over });
    return { evaluate, specs };
  }

  it("runs __loop-evaluate with the pinned bundle and digest, the start line, the memory limit, the timeout and the bounds", async () => {
    const r = await request();
    const { evaluate, specs } = evaluator(() => result({ stdout: line({ kind: "candidates", candidates: [{ key: "day:1", taskArgs: [] }] }) }));
    const outcome = await evaluate(r, "2026-11-30T10:00:00Z");
    expect(outcome).toMatchObject({ kind: "candidates", candidates: [{ key: "day:1", taskArgs: [] }], transcript });
    const spec = specs[0]!;
    expect(spec).toMatchObject({ executable: "/usr/bin/node", cwd: path.join(r.directory, "eval"), startLine: LOOP_EVALUATE_START_LINE, memoryMax: 512 * 1024 * 1024, timeoutMs: EVALUATOR_TIMEOUT_MS, maxStdoutBytes: EVALUATOR_MAX_STDOUT });
    expect(EVALUATOR_TIMEOUT_MS).toBe(6 * 60_000);
    expect(EVALUATOR_MAX_STDOUT).toBe(8 * 1024 * 1024);
    expect(spec.args).toEqual(["/install/main.js", "__loop-evaluate", "g", "--out", path.join(r.directory, "eval"), "--profile", path.join(r.directory, "eval", "profile.json"), "--now", "2026-11-30T10:00:00Z", "--bundle", r.bundle.path, "--bundle-digest", "a".repeat(64), "--loop-name", "n", "--json"]);
    expect(spec.env).toEqual(env);
  });

  it("maps the hook's exit codes to outcomes: 2 refused, 3 blocked, 4 deferred", async () => {
    const r = await request();
    expect(await evaluator(() => result({ exitCode: 2, stdout: line({ kind: "refused", reason: "no loop section" }) })).evaluate(r, "2026-11-30T10:00:00Z")).toMatchObject({ kind: "refused", reason: "no loop section" });
    expect(await evaluator(() => result({ exitCode: 3, stdout: line({ kind: "blocked", reason: "hook error" }) })).evaluate(r, "2026-11-30T10:00:00Z")).toMatchObject({ kind: "blocked", reason: "hook error" });
    expect(await evaluator(() => result({ exitCode: 4, stdout: line({ kind: "deferred", until: "2026-12-01T00:00:00Z", reason: "rate limit" }) })).evaluate(r, "2026-11-30T10:00:00Z")).toMatchObject({ kind: "deferred", until: "2026-12-01T00:00:00Z" });
  });

  it.each([
    ["a timeout", result({ timedOut: true, signal: "SIGKILL", exitCode: null }), /^timed out after 360 s/],
    ["an OOM kill", result({ oomKilled: true, signal: "SIGKILL", exitCode: null }), /^out of memory \(its cgroup's memory\.max is 512 MiB/],
    ["too much output", result({ outputTooLarge: true, signal: "SIGKILL", exitCode: null }), /^its output was more than 8 MiB/],
    ["somebody's SIGKILL", result({ signal: "SIGKILL", exitCode: null }), /^killed by SIGKILL$/],
    ["a signal", result({ signal: "SIGSEGV", exitCode: null, stderrTail: "boom" }), /^killed by SIGSEGV: boom/],
    ["exit 1 with an error line", result({ exitCode: 1, stdout: `${JSON.stringify({ error: "the bundle's manifest digest abc differs from the pinned def" })}\n` }), /manifest digest abc differs from the pinned def/],
    ["exit 1 and no output", result({ exitCode: 1, stderrTail: "cannot start" }), /^cannot start/],
    ["an odd exit code", result({ exitCode: 7, stdout: line({ kind: "blocked", reason: "x" }), stderrTail: "weird" }), /^the evaluator exited with 7: weird/],
    ["no output at all", result({ exitCode: 0 }), /printed 0 lines/],
    ["two lines", result({ exitCode: 0, stdout: `${line({ kind: "candidates", candidates: [] })}${line({ kind: "candidates", candidates: [] })}` }), /printed 2 lines/],
    ["garbage", result({ exitCode: 0, stdout: "not json\n" }), /not JSON/],
    ["a non-object", result({ exitCode: 0, stdout: "[1]\n" }), /no outcome and transcript/],
    ["an outcome that disagrees with the exit code", result({ exitCode: 0, stdout: line({ kind: "blocked", reason: "x" }) }), /does not match its exit code 0/],
    ["a malformed candidate", result({ exitCode: 0, stdout: line({ kind: "candidates", candidates: [{ key: "", taskArgs: [] }] }) }), /malformed candidate/],
    ["candidates with a non-string argument", result({ exitCode: 0, stdout: line({ kind: "candidates", candidates: [{ key: "a", taskArgs: [1] }] }) }), /malformed candidate/],
    ["too many candidates", result({ exitCode: 0, stdout: line({ kind: "candidates", candidates: Array.from({ length: 501 }, (_, i) => ({ key: `k${i}`, taskArgs: [] })) }) }), /501 candidates/],
    ["a deferral without a valid instant", result({ exitCode: 4, stdout: line({ kind: "deferred", until: "tomorrow", reason: "x" }) }), /no valid until/],
  ])("%s throws, so the tick is blocked: evaluator failed", async (_name, run, message) => {
    const r = await request();
    await expect(evaluator(() => run).evaluate(r, "2026-11-30T10:00:00Z")).rejects.toThrow(message);
  });

  it("fails closed: a host without runContained, or one that cannot contain the child, runs nothing", async () => {
    const r = await request();
    await expect(createContainedEvaluator({ runContained: undefined, environment: env, config })(r, "2026-11-30T10:00:00Z")).rejects.toThrow(/containment unavailable/);
    const { evaluate } = evaluator(() => { throw new HubContainmentUnavailable("no cgroup"); }, {});
    await expect(evaluate(r, "2026-11-30T10:00:00Z")).rejects.toThrow(/^containment unavailable: no cgroup$/);
    const other = evaluator(() => { throw new Error("spawn ENOENT"); });
    await expect(other.evaluate(r, "2026-11-30T10:00:00Z")).rejects.toThrow(/the contained child did not complete: spawn ENOENT/);
  });

  it("a child the closing hub killed or did not start is told apart by the driver's own error, passed on as it is", async () => {
    const r = await request();
    await expect(evaluator(() => { throw new HubClosingError("the hub is closing: it killed the contained child"); }).evaluate(r, "2026-11-30T10:00:00Z")).rejects.toBeInstanceOf(HubClosingError);
  });

  it("an unbounded memory setting (null) is passed as no limit", async () => {
    const r = await request();
    const { evaluate, specs } = evaluator(() => result({ stdout: line({ kind: "candidates", candidates: [] }) }), { config: { loopEvaluatorMemory: null, loopEvaluators: 1 } });
    await evaluate(r, "2026-11-30T10:00:00Z");
    expect(specs[0]!.memoryMax).toBeNull();
  });

  it("the global cap serialises evaluators in order: with loopEvaluators 1 the second waits for the first, with 2 both run", async () => {
    const a = await request(), b = await request();
    let active = 0, peak = 0;
    const releases: Array<() => void> = [];
    const order: string[] = [];
    const run = async (spec: HubContainedSpec) => {
      active++; peak = Math.max(peak, active);
      order.push(spec.cwd!);
      await new Promise<void>((resolve) => releases.push(resolve));
      active--;
      return result({ stdout: line({ kind: "candidates", candidates: [] }) });
    };
    const one = evaluator(run);
    const first = one.evaluate(a, "2026-11-30T10:00:00Z");
    const second = one.evaluate(b, "2026-11-30T10:00:00Z");
    await until(() => order.length >= 1, "the first evaluator to start");
    await settle();
    expect(active).toBe(1);
    expect(order).toEqual([path.join(a.directory, "eval")]);
    releases.shift()!();
    await first;
    await until(() => order.length >= 2, "the second evaluator to start after the first");
    expect(order).toEqual([path.join(a.directory, "eval"), path.join(b.directory, "eval")]);
    releases.shift()!();
    await second;
    expect(peak).toBe(1);
    active = 0; peak = 0; releases.length = 0;
    const two = evaluator(run, { config: { ...config, loopEvaluators: 2 } });
    const both = [two.evaluate(a, "2026-11-30T10:00:00Z"), two.evaluate(b, "2026-11-30T10:00:00Z")];
    await until(() => active === 2, "both evaluators to run at once");
    expect(peak).toBe(2);
    releases.forEach((release) => release());
    await Promise.all(both);
  });

  it("a failing evaluator releases its slot", async () => {
    const r = await request();
    const { evaluate } = evaluator(() => result({ timedOut: true }));
    await expect(evaluate(r, "2026-11-30T10:00:00Z")).rejects.toThrow();
    await expect(evaluate(r, "2026-11-30T10:00:00Z")).rejects.toThrow(/timed out/);
  });
});

describe("parseEvaluatorResult", () => {
  it("takes one JSON line with a trailing newline", () => {
    expect(parseEvaluatorResult(result({ stdout: line({ kind: "candidates", candidates: [] }) }))).toMatchObject({ kind: "candidates", candidates: [] });
  });

  it("keeps a candidate's exclusivity group, checked, through to the engine's one start per group", async () => {
    const { decide, parseLoopDefinition } = await import("@graphloom/loop");
    const candidates = [{ key: "a", taskArgs: [], exclusive: "merge-live" }, { key: "b", taskArgs: [], exclusive: "merge-live" }, { key: "c", taskArgs: [] }];
    const out = parseEvaluatorResult(result({ stdout: line({ kind: "candidates", candidates }) })) as { candidates: unknown[] };
    expect(out.candidates).toEqual(candidates);
    const loop = parseLoopDefinition({ name: "L", every: "1m", graph: "g", profile: "p", sink: "hub", limits: { maxStartsPerTick: 10, maxLiveRuns: 10, maxStartsPerDay: 10 } });
    const ds = decide({ loop, now: "2026-01-01T00:00:00Z", candidates: out.candidates as never, knownKeys: new Map(), liveRunCount: 0, startsToday: 0 });
    expect(ds.map((d) => d.action)).toEqual(["start", "skip", "start"]);
    for (const bad of ["", 3]) expect(() => parseEvaluatorResult(result({ stdout: line({ kind: "candidates", candidates: [{ key: "a", taskArgs: [], exclusive: bad }] }) }))).toThrow(/malformed candidate/);
  });

  it("keeps a candidate's group, checked, and refuses a malformed one", () => {
    const candidates = [{ key: "a", taskArgs: [], group: "pr:o/r#1" }, { key: "b", taskArgs: [] }];
    expect(parseEvaluatorResult(result({ stdout: line({ kind: "candidates", candidates }) }))).toMatchObject({ candidates });
    for (const bad of ["", 3]) expect(() => parseEvaluatorResult(result({ stdout: line({ kind: "candidates", candidates: [{ key: "a", taskArgs: [], group: bad }] }) }))).toThrow(/malformed candidate/);
  });

  it("keeps the plugin's skipped subjects with their reasons, checked", () => {
    const skipped = [{ key: "github:o/r#2", reason: "blocked by #20 (open)" }];
    expect(parseEvaluatorResult(result({ stdout: line({ kind: "candidates", candidates: [], skipped }) }))).toMatchObject({ kind: "candidates", candidates: [], skipped });
    expect("skipped" in parseEvaluatorResult(result({ stdout: line({ kind: "candidates", candidates: [], skipped: [] }) }))).toBe(false);
    for (const bad of [{}, [{ key: "k" }], [{ key: "k", reason: "a\nb" }], [{ key: "k", reason: "x".repeat(513) }], Array.from({ length: 501 }, (_, i) => ({ key: `k${i}`, reason: "x" }))]) {
      expect(() => parseEvaluatorResult(result({ stdout: line({ kind: "candidates", candidates: [], skipped: bad }) })), JSON.stringify(bad).slice(0, 40)).toThrow(/skipped/);
    }
  });

  it("keeps the hook's notices, checked again", () => {
    const notices = [{ id: "n1", text: "look" }];
    expect(parseEvaluatorResult(result({ stdout: line({ kind: "candidates", candidates: [], notices }) }))).toMatchObject({ notices });
    for (const bad of [{}, [{ id: "a", text: "\u001b[2J" }]]) expect(() => parseEvaluatorResult(result({ stdout: line({ kind: "candidates", candidates: [], notices: bad }) }))).toThrow(/notices/);
  });
});

describe("Semaphore", () => {
  it("grants in request order and never exceeds its capacity", async () => {
    const s = new Semaphore(1);
    const order: number[] = [];
    const r1 = await s.acquire();
    const waiting = [2, 3].map(async (n) => { const release = await s.acquire(); order.push(n); release(); });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(order).toEqual([]);
    r1();
    await Promise.all(waiting);
    expect(order).toEqual([2, 3]);
  });
});
