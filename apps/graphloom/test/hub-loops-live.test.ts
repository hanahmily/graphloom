// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseTaskYaml } from "@graphloom/controller";
import { HubClosingError } from "@graphloom/hub";
import { LoopStore, type EvaluateOutcome } from "@graphloom/loop";
import type { LoopCandidate } from "@graphloom/sdk";
import { hubRequest, type HubHttpError } from "../src/hub-client.js";
import { inputDigest } from "../src/hub-input.js";
import { createHubLoops, type HubLoops, type HubLoopsOptions, type LiveStep, type LoopEvaluationRequest, type LoopStatus, type TickReport } from "../src/hub-loops.js";
import { fakeInput, socketEnvironment } from "./hub-test-env.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const transcript = { protocol: 1 as const, now: "", rounds: [] };
const cands = (...keys: string[]): EvaluateOutcome => ({ kind: "candidates", candidates: keys.map((key): LoopCandidate => ({ key, taskArgs: ["arg"] })), transcript });
const refusal = async (promise: Promise<unknown>) => promise.then(() => undefined, (error: unknown) => error as HubHttpError);
const KEY = (subject: string, generation = 0) => `loop:nightly:${subject}:${generation}`;

/** A hub dir with a loop `nightly` (a task template, limits 5/5/5) over a synthetic bundle, a real hub, and a live-capable host. */
async function world(over: Record<string, unknown> = {}, first: EvaluateOutcome = cands("a"), extra: { repository?: boolean; repositories?: Record<string, string>; profile?: Record<string, unknown> } = {}) {
  const base = await mkdtemp(path.join(os.tmpdir(), "gl-loop-live-"));
  cleanups.push(() => rm(base, { recursive: true, force: true }));
  const hubDir = path.join(base, "hub");
  const work = path.join(base, "work");
  await mkdir(hubDir, { mode: 0o700 });
  await mkdir(path.join(work, "plugins"), { recursive: true });
  await mkdir(path.join(work, "bundles", "v1"), { recursive: true });
  await mkdir(path.join(work, "profiles"));
  await symlink(path.join(work, "bundles", "v1"), path.join(work, "plugins", "g"));
  const manifest = path.join(work, "plugins", "g", "graphloom.manifest.json");
  const manifestText = (version: string) => JSON.stringify({ graphId: "g", version, sdkProtocol: 1, entryPoints: { createGraph: "./index.mjs" }, repository: extra.repository === true ? "required" : "none", loop: { protocol: 1, reads: [] } });
  await writeFile(manifest, manifestText("1.0.0"));
  await writeFile(path.join(work, "plugins", "g", "index.mjs"), "export function createGraph() { return {}; }\n");
  await writeFile(path.join(work, "profiles", "p.json"), JSON.stringify(extra.profile ?? { name: "p" }));
  // A repository graph: a git repository next to the loop (outside the hub dir), named by the loop file unless the test uses the map.
  const repo = path.join(base, "checkout");
  if (extra.repository === true) {
    await mkdir(repo);
    const git = (...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repo, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
    git("init", "-q"); await writeFile(path.join(repo, "f"), "x"); git("add", "f"); git("commit", "-q", "-m", "init");
  }
  const file = path.join(work, "loop.json");
  const definition = { name: "nightly", every: "1d", graph: "g", profile: "p", sink: "hub", limits: { maxStartsPerTick: 5, maxLiveRuns: 5, maxStartsPerDay: 5 }, task: { request: "Handle {key} with {args}." }, ...(extra.repository === true && extra.repositories === undefined ? { repo: "../checkout" } : {}), ...over };
  await writeFile(file, JSON.stringify(definition));
  const env = await socketEnvironment(cleanups, 0);
  const hub = env.service.hub;
  const state = {
    next: first, calls: 0, requests: [] as LoopEvaluationRequest[], during: undefined as undefined | (() => Promise<void>),
    submitted: [] as string[], preflights: [] as string[], preflightFails: undefined as string[] | undefined, failAt: undefined as undefined | { step: LiveStep; key?: string },
    submitFails: false, map: Object.fromEntries(Object.entries(extra.repositories ?? {}).map(([k, v]) => [k, v === "@checkout" ? repo : v])) as Record<string, string>,
  };
  const options = (): HubLoopsOptions => ({
    directory: hubDir, now: (() => { let t = Date.parse("2026-11-30T10:00:00Z"); return () => new Date(t += 1000); })(), hub,
    evaluate: async (request) => { state.calls++; state.requests.push(request); await state.during?.(); return state.next; },
    ...(extra.repositories !== undefined ? { repositories: async () => state.map } : {}),
    captureInput: async (taskFile) => {
      const task = await readFile(taskFile, "utf8");
      // What intake reads for a repository task: the real path of the task's own `repo:` link.
      const linked = parseTaskYaml(task).repo;
      const repoPath = linked !== undefined ? await realpath(path.join(path.dirname(taskFile), linked)) : fakeInput(taskFile).repoPath;
      return { ...fakeInput(taskFile), task, taskDigest: sha(task), repoPath };
    },
    preflight: async (taskFile) => { state.preflights.push(taskFile); return state.preflightFails ? { ok: false, failures: state.preflightFails } : { ok: true, note: "preflight: passed" }; },
    submit: async (input, key) => {
      if (state.submitFails) throw new Error("hub refused the submission");
      state.submitted.push(key);
      const result = await hub.submit({ key, requestDigest: inputDigest(input), input });
      return { id: result.id, runId: result.runId };
    },
    afterStep: (step, key) => { if (state.failAt?.step === step && (state.failAt.key === undefined || state.failAt.key === key)) { state.failAt = undefined; throw new Error(`crash after ${step}`); } },
  });
  const loops: HubLoops = createHubLoops(options());
  await loops.addLoop(file);
  const dir = path.join(hubDir, "loops", "nightly");
  const live = async () => { await loops.enableLoop("nightly", { dryRun: false }); };
  return { repo, base, work, hubDir, dir, env, hub, loops, state, live, file, options, manifest, manifestText, tick: () => loops.tickLoop("nightly", { dryRun: false }), dry: () => loops.tickLoop("nightly", { dryRun: true }), peek: () => LoopStore.peek(dir) };
}

describe("a live tick", () => {
  it("writes the intent, composes the task, captures and submits it under the loop's key, and records started", async () => {
    const w = await world({}, cands("a"));
    await w.live();
    const report = await w.tick();
    expect(report).toMatchObject({ dryRun: false, result: { kind: "decided" }, decisions: [{ subject: "a", action: "start", key: KEY("a") }] });
    expect(report.submissions).toHaveLength(1);
    const found = w.hub.lookupKey(KEY("a"), false)!;
    expect(found).toMatchObject({ archived: false, state: "queued" });
    expect(report.submissions![0]).toMatchObject({ subject: "a", key: KEY("a"), submissionId: found.id, runId: found.runId });
    expect((await w.peek()).submissions[KEY("a")]).toMatchObject({ subject: "a", generation: 0, runId: found.runId });
    // The task: composed through the task template, the profile copy and the pinned bundle next to it.
    const taskDir = path.join(w.dir, "tasks", sha(KEY("a")).slice(0, 16));
    const task = parseTaskYaml(await readFile(path.join(taskDir, "task.yaml"), "utf8"));
    expect(task).toMatchObject({ graph: "g", config: "profile.json", request: "Handle a with arg." });
    expect(task.repo).toBeUndefined();
    expect(JSON.parse(await readFile(path.join(taskDir, "profile.json"), "utf8"))).toEqual({ name: "p" });
    expect(await readlink(path.join(taskDir, "plugins", "g"))).toBe(await realpath(path.join(w.work, "bundles", "v1")));
    expect((await stat(taskDir)).mode & 0o777).toBe(0o700);
    expect((await stat(path.join(taskDir, "task.yaml"))).mode & 0o777).toBe(0o600);
    // What the hub captured is that task.
    expect((await w.hub.inspect(found.id)).input.taskPath).toBe(path.join(taskDir, "task.yaml"));
    // Its plugin source is the loop's own link, unresolved: an explicit hub resume --update-plugin follows it, the run's pin does not.
    expect((await w.hub.inspect(found.id)).input.pluginLink).toBe(path.join(w.work, "plugins", "g"));
    const logged = JSON.parse((await readFile(path.join(w.dir, "decisions.ndjson"), "utf8")).trim()) as Record<string, unknown>;
    expect(logged).toMatchObject({ dryRun: false, started: 1, submissions: [{ key: KEY("a") }] });
  });

  it("a second live tick starts nothing: the key is known, and no second submission or intent appears", async () => {
    const w = await world({}, cands("a"));
    await w.live();
    await w.tick();
    const before = await readFile(path.join(w.dir, "state.json"));
    const again = await w.tick();
    expect(again).toMatchObject({ result: { kind: "decided" }, decisions: [{ action: "skip", reason: "live: already queued" }], submissions: [] });
    expect(w.state.submitted).toEqual([KEY("a")]);
    expect(w.hub.list().submissions).toHaveLength(1);
    expect(await readFile(path.join(w.dir, "state.json"))).toEqual(before);
  });

  it("honours maxStartsPerTick, maxLiveRuns and maxStartsPerDay through decide()", async () => {
    const w = await world({ limits: { maxStartsPerTick: 2, maxLiveRuns: 5, maxStartsPerDay: 5 } }, cands("a", "b", "c"));
    await w.live();
    let report = await w.tick();
    expect(report.decisions.map((d) => [d.subject, d.action, d.reason])).toEqual([["a", "start", undefined], ["b", "start", undefined], ["c", "skip", "maxStartsPerTick reached"]]);
    expect(w.state.submitted).toEqual([KEY("a"), KEY("b")]);
    const live = await world({ limits: { maxStartsPerTick: 5, maxLiveRuns: 1, maxStartsPerDay: 5 } }, cands("a", "b"));
    await live.live();
    report = await live.tick();
    expect(report.decisions.map((d) => [d.subject, d.action])).toEqual([["a", "start"], ["b", "skip"]]);
    const day = await world({ limits: { maxStartsPerTick: 5, maxLiveRuns: 5, maxStartsPerDay: 1 } }, cands("a", "b"));
    await day.live();
    report = await day.tick();
    expect(report.decisions.map((d) => [d.subject, d.action, d.reason])).toEqual([["a", "start", undefined], ["b", "skip", "maxStartsPerDay reached"]]);
    report = await day.tick();
    expect(report.decisions.map((d) => d.action)).toEqual(["skip", "skip"]);
    expect(day.state.submitted).toHaveLength(1);
  });

  it("is refused for a disabled loop, a dry-run loop and a loop that is not complete; a dry run of a disabled loop is allowed", async () => {
    const w = await world();
    expect(await refusal(w.tick())).toMatchObject({ status: 409, message: expect.stringMatching(/disabled: a live tick needs graphloom loop enable nightly/) });
    expect((await w.dry()).result.kind).toBe("decided");
    await w.loops.enableLoop("nightly", { dryRun: true });
    expect(await refusal(w.tick())).toMatchObject({ status: 409, message: expect.stringMatching(/dry-run mode.*without --dry-run/) });
    const dryTick = await w.dry();
    expect(dryTick.dryRun).toBe(true);
    await w.live();
    await rm(path.join(w.dir, "profile.json"));
    expect(await refusal(w.tick())).toMatchObject({ status: 409, message: expect.stringMatching(/incomplete/) });
    expect(w.state.submitted).toEqual([]);
    expect(w.state.calls).toBe(2);
  });

  it("a host without submit, capture or preflight answers a live tick with 503", async () => {
    const w = await world();
    await w.live();
    const bare = createHubLoops({ directory: w.hubDir, hub: w.hub, evaluate: async () => cands("a") });
    expect(await refusal(bare.tickLoop("nightly", { dryRun: false }))).toMatchObject({ status: 503 });
    expect(w.state.submitted).toEqual([]);
  });

  it.each([
    ["refused", { kind: "refused", reason: "profile refused", transcript } as EvaluateOutcome],
    ["blocked", { kind: "blocked", reason: "hook failed", transcript } as EvaluateOutcome],
    ["deferred", { kind: "deferred", until: "2026-12-01T00:00:00Z", reason: "rate limit", transcript } as EvaluateOutcome],
  ])("a %s evaluator outcome submits nothing and writes no intent", async (_name, outcome) => {
    const w = await world({}, outcome);
    await w.live();
    const report = await w.tick();
    expect(report.result.kind).toBe(outcome.kind);
    expect(report.submissions).toEqual([]);
    expect(w.hub.list().submissions).toEqual([]);
    expect(await readdir(w.dir)).not.toContain("state.json");
    expect(await readdir(w.dir)).not.toContain("tasks");
  });

  it("an evaluator that throws (timeout, oom, garbage output) is blocked, submits nothing", async () => {
    const w = await world();
    await w.live();
    const loops = createHubLoops({ ...w.options(), evaluate: async () => { throw new Error("timed out after 360 s (its cgroup was killed)"); } });
    const report = await loops.tickLoop("nightly", { dryRun: false });
    expect(report.result).toEqual({ kind: "blocked", reason: "evaluator failed: timed out after 360 s (its cgroup was killed)" });
    expect(w.hub.list().submissions).toEqual([]);
    expect(await readdir(w.dir)).not.toContain("state.json");
  });

  it("a bundle that changed during the tick blocks it before any intent", async () => {
    const w = await world({}, cands("a"));
    await w.live();
    await mkdir(path.join(w.work, "bundles", "v2"));
    await writeFile(path.join(w.work, "bundles", "v2", "graphloom.manifest.json"), w.manifestText("2.0.0"));
    w.state.during = async () => { await rm(path.join(w.work, "plugins", "g")); await symlink(path.join(w.work, "bundles", "v2"), path.join(w.work, "plugins", "g")); };
    const report = await w.tick();
    expect(report.result).toEqual({ kind: "blocked", reason: "bundle changed during the tick" });
    expect(report.submissions).toEqual([]);
    expect(w.hub.list().submissions).toEqual([]);
    expect(await readdir(w.dir)).not.toContain("state.json");
  });

  it("holds the in-flight flag through the starts: a second tick, unpark, disable and rm are all refused meanwhile", async () => {
    const w = await world({}, cands("a"));
    await w.live();
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    let reached!: () => void;
    const at = new Promise<void>((resolve) => { reached = resolve; });
    const loops = createHubLoops({ ...w.options(), afterStep: async (step) => { if (step === "intent") { reached(); await hold; } } });
    const first = loops.tickLoop("nightly", { dryRun: false });
    await at;
    expect(await refusal(loops.tickLoop("nightly", { dryRun: false }))).toMatchObject({ status: 409, message: expect.stringMatching(/already has a tick in flight/) });
    expect(await refusal(loops.tickLoop("nightly", { dryRun: true }))).toMatchObject({ status: 409 });
    expect(await refusal(loops.disableLoop("nightly"))).toMatchObject({ status: 409, message: expect.stringMatching(/tick in flight/) });
    expect(await refusal(loops.enableLoop("nightly", { dryRun: true }))).toMatchObject({ status: 409 });
    expect(await refusal(loops.unpark("nightly", "a"))).toMatchObject({ status: 409 });
    expect(await refusal(loops.removeLoop("nightly"))).toMatchObject({ status: 409 });
    expect(await refusal(loops.addLoop(w.file, { replace: true }))).toMatchObject({ status: 409, message: expect.stringMatching(/tick in flight/) });
    release();
    expect((await first).submissions).toHaveLength(1);
    expect(w.state.submitted).toEqual([KEY("a")]);
  });
});

describe("one live run per group (limits.maxLivePerGroup, issue 537)", () => {
  const grouped = (...pairs: Array<[string, string]>): EvaluateOutcome => ({ kind: "candidates", candidates: pairs.map(([key, group]): LoopCandidate => ({ key, taskArgs: ["arg"], group })), transcript });
  const HEAD1 = "review:o/r#1@" + "a".repeat(40);
  const HEAD2 = "review:o/r#1@" + "b".repeat(40);
  const OTHER = "review:o/r#2@" + "c".repeat(40);

  it("two heads of one pull request: one review runs, the newer waits with the older run named, and another pull request is not held", async () => {
    const w = await world({ limits: { maxStartsPerTick: 5, maxLiveRuns: 5, maxStartsPerDay: 5, maxLivePerGroup: 1 } }, grouped([HEAD1, "pr:o/r#1"]));
    await w.live();
    const first = await w.tick();
    expect(first.decisions).toMatchObject([{ subject: HEAD1, action: "start" }]);
    const older = w.hub.lookupKey(KEY(HEAD1), false)!;
    expect((await w.peek()).submissions[KEY(HEAD1)]).toMatchObject({ group: "pr:o/r#1" });
    // The pull request has a new head and the label is applied again, with another pull request's review beside it.
    w.state.next = grouped([HEAD2, "pr:o/r#1"], [OTHER, "pr:o/r#2"]);
    const second = await w.tick();
    expect(second.decisions.map((d) => [d.subject, d.action])).toEqual([[HEAD2, "skip"], [OTHER, "start"]]);
    expect(second.decisions[0]!.reason).toBe(`waiting: 1 run of group "pr:o/r#1" is live (${older.id} (queued)); maxLivePerGroup 1; offered again when it has ended`);
    // The dry run and the loop's decisions show the same reason.
    expect((await w.dry()).decisions[0]).toMatchObject({ subject: HEAD2, action: "skip", reason: expect.stringMatching(/^waiting: 1 run of group "pr:o\/r#1" is live/) });
    expect((await w.loops.decisions("nightly", 5)).entries.length).toBeGreaterThan(0);
    expect(w.state.submitted).toEqual([KEY(HEAD1), KEY(OTHER)]);
  });

  it("a branch update and a review of the same pull request run at once: a loop with no group limit never waits for a review", async () => {
    const w = await world({ limits: { maxStartsPerTick: 5, maxLiveRuns: 5, maxStartsPerDay: 5, maxLivePerGroup: 1 } }, grouped([HEAD1, "pr:o/r#1"]));
    await w.live();
    await w.tick();
    const other = path.join(w.work, "maintain.json");
    await writeFile(other, JSON.stringify({ name: "maintain", every: "1d", graph: "g", profile: "p", sink: "hub", limits: { maxStartsPerTick: 5, maxLiveRuns: 5, maxStartsPerDay: 5 }, task: { request: "Update {args}." } }));
    await w.loops.addLoop(other);
    await w.loops.enableLoop("maintain", { dryRun: false });
    // pr-maintain's subject names the pull request and head in its own words, and its candidate carries no group.
    w.state.next = { kind: "candidates", candidates: [{ key: "github:o/r#1@" + "a".repeat(12), taskArgs: ["o/r 1"] }], transcript };
    const update = await w.loops.tickLoop("maintain", { dryRun: false });
    expect(update.decisions).toMatchObject([{ action: "start" }]);
    expect(w.hub.lookupKey(KEY(HEAD1), false)).toMatchObject({ state: "queued" });
    expect(w.hub.lookupKey("loop:maintain:github:o/r#1@" + "a".repeat(12) + ":0", false)).toMatchObject({ state: "queued" });
  });
});

describe("task building", () => {
  it("skips a candidate with a control character as unsafe and starts the rest; nothing for it is written", async () => {
    const w = await world({}, { kind: "candidates", candidates: [{ key: "bad\nkey", taskArgs: [] }, { key: "ok", taskArgs: ["x"] }, { key: "arg", taskArgs: ["line\nbreak"] }], transcript });
    await w.live();
    const report = await w.tick();
    expect(report.decisions.map((d) => [d.subject, d.action, d.reason?.slice(0, 16)])).toEqual([["bad\nkey", "skip", "unsafe candidate"], ["ok", "start", undefined], ["arg", "skip", "unsafe candidate"]]);
    expect(w.state.submitted).toEqual([KEY("ok")]);
    expect(await readdir(path.join(w.dir, "tasks"))).toEqual([sha(KEY("ok")).slice(0, 16)]);
    expect(Object.keys((await w.peek()).submissions)).toEqual([KEY("ok")]);
  });

  it("a dry run reports the same candidate as unsafe and writes nothing", async () => {
    const w = await world({}, cands("fine"));
    w.state.next = { kind: "candidates", candidates: [{ key: "x", taskArgs: ["a\tb"] }], transcript };
    const report = await w.dry();
    expect(report.decisions[0]).toMatchObject({ action: "skip", reason: expect.stringMatching(/^unsafe candidate/) });
    expect(await readdir(w.dir)).not.toContain("tasks");
  });

  it("braces in a key stay braces; an oversized expansion is unsafe; grants from the definition reach the task", async () => {
    const w = await world({ task: { request: "Do {key}: {args}", grants: { sourceRepair: true } } }, { kind: "candidates", candidates: [{ key: "{args}", taskArgs: ["{key}"] }, { key: "big", taskArgs: ["y".repeat(4100)] }], transcript });
    await w.live();
    const report = await w.tick();
    expect(report.decisions.map((d) => d.action)).toEqual(["start", "skip"]);
    expect(report.decisions[1]!.reason).toMatch(/^unsafe candidate: the expanded request is/);
    const task = parseTaskYaml(await readFile(path.join(w.dir, "tasks", sha(KEY("{args}")).slice(0, 16), "task.yaml"), "utf8"));
    expect(task.request).toBe("Do {args}: {key}");
    expect(task.grants).toEqual({ sourceRepair: true, validatorSubstitution: false });
  });

  it("a loop with no task template cannot be enabled live, and a live tick of one is blocked with no intent", async () => {
    const w = await world({ task: undefined });
    expect(await refusal(w.loops.enableLoop("nightly", { dryRun: false }))).toMatchObject({ status: 409, message: expect.stringMatching(/no task template/) });
    await w.loops.enableLoop("nightly", { dryRun: true });
    expect(((await w.loops.loopStatus("nightly")) as LoopStatus)).toMatchObject({ enabled: true, mode: "dry-run" });
  });
});

describe("preflight", () => {
  it("runs once per tick, against the first start's composed task, before any intent", async () => {
    const w = await world({}, cands("a", "b", "c"));
    await w.live();
    let intentWhenPreflighted: unknown;
    const loops = createHubLoops({ ...w.options(), preflight: async (taskFile) => { w.state.preflights.push(taskFile); intentWhenPreflighted = await readdir(w.dir); return { ok: true, note: "ok" }; } });
    await loops.tickLoop("nightly", { dryRun: false });
    expect(w.state.preflights).toEqual([path.join(w.dir, "tasks", sha(KEY("a")).slice(0, 16), "task.yaml")]);
    expect(intentWhenPreflighted).not.toContain("state.json");
    expect(w.state.submitted).toEqual([KEY("a"), KEY("b"), KEY("c")]);
  });

  it("the first start being unsafe moves the preflight to the next one; no start means no preflight", async () => {
    const w = await world({}, { kind: "candidates", candidates: [{ key: "bad", taskArgs: ["x\ny"] }, { key: "good", taskArgs: [] }], transcript });
    await w.live();
    await w.tick();
    expect(w.state.preflights).toEqual([path.join(w.dir, "tasks", sha(KEY("good")).slice(0, 16), "task.yaml")]);
    const none = await world({}, cands("a"));
    await none.live();
    await none.tick();
    const preflights = none.state.preflights.length;
    await none.tick(); // the key is known now: nothing to start, so nothing to preflight
    expect(none.state.preflights.length).toBe(preflights);
  });

  it("a failing preflight blocks the tick: no intent, no submission, the starts reported as not started", async () => {
    const w = await world({}, cands("a", "b"));
    await w.live();
    w.state.preflightFails = ["git: not found", "docker: daemon down"];
    const report = await w.tick();
    expect(report.result).toEqual({ kind: "blocked", reason: "preflight: git: not found; docker: daemon down" });
    expect(report.decisions.map((d) => [d.action, d.reason])).toEqual([["skip", "not started: preflight failed"], ["skip", "not started: preflight failed"]]);
    expect(w.hub.list().submissions).toEqual([]);
    expect(w.state.submitted).toEqual([]);
    expect(await readdir(w.dir)).not.toContain("state.json");
    // Fixed, the next tick starts them.
    w.state.preflightFails = undefined;
    expect((await w.tick()).submissions).toHaveLength(2);
  });

  it("a preflight that throws blocks the tick the same way", async () => {
    const w = await world();
    await w.live();
    const loops = createHubLoops({ ...w.options(), preflight: async () => { throw new Error("doctor crashed"); } });
    expect((await loops.tickLoop("nightly", { dryRun: false })).result).toEqual({ kind: "blocked", reason: "preflight: doctor crashed" });
    expect(w.hub.list().submissions).toEqual([]);
  });
});

describe("crash points and recovery", () => {
  /** Fails the tick at `step` for candidate a, then starts a new host over the same directory (the hub is the same), as a restart would. */
  async function crash(step: LiveStep) {
    const w = await world({}, cands("a"));
    await w.live();
    w.state.failAt = { step };
    const report = await w.tick();
    return { w, report };
  }

  it("after the intent: no submission exists, so recovery abandons the intent and the next tick starts it again exactly once", async () => {
    const { w, report } = await crash("intent");
    expect(report.result).toMatchObject({ kind: "blocked", reason: expect.stringContaining(`start failed for ${KEY("a")}: crash after intent`) });
    expect(w.hub.list().submissions).toEqual([]);
    expect((await w.peek()).submissions[KEY("a")]!.runId).toBeUndefined();
    const restarted = createHubLoops(w.options());
    const recovery = await restarted.recover();
    expect(recovery).toEqual({ recovered: [{ loop: "nightly", key: KEY("a"), action: "abandoned" }], errors: [] });
    expect((await w.peek()).submissions[KEY("a")]).toMatchObject({ abandonedAt: expect.any(String) });
    expect(w.hub.list().submissions).toEqual([]);
    expect(w.state.submitted).toEqual([]);
    const next = await restarted.tickLoop("nightly", { dryRun: false });
    expect(next.submissions).toHaveLength(1);
    expect(w.state.submitted).toEqual([KEY("a")]);
    expect((await w.peek()).submissions[KEY("a")]).toMatchObject({ runId: expect.any(String) });
    expect((await w.peek()).submissions[KEY("a")]!.abandonedAt).toBeUndefined();
    expect(w.hub.list().submissions).toHaveLength(1);
  });

  it.each(["task", "captured"] as const)("after %s: nothing was submitted, recovery abandons, and no duplicate follows", async (step) => {
    const { w } = await crash(step);
    expect(w.hub.list().submissions).toEqual([]);
    const restarted = createHubLoops(w.options());
    expect((await restarted.recover()).recovered).toEqual([{ loop: "nightly", key: KEY("a"), action: "abandoned" }]);
    await restarted.tickLoop("nightly", { dryRun: false });
    expect(w.hub.list().submissions).toHaveLength(1);
    expect(w.state.submitted).toEqual([KEY("a")]);
  });

  it("after the submit, before started: recovery finds the key in the hub and records started; it submits nothing and a later tick skips it", async () => {
    const { w, report } = await crash("submitted");
    // The submission landed: the report says so, though the ledger (no run id yet) is left for recovery.
    expect(report.decisions[0]).toMatchObject({ action: "start" });
    expect(report.submissions).toHaveLength(1);
    expect(w.hub.list().submissions).toHaveLength(1);
    const real = w.hub.list().submissions[0]!;
    expect((await w.peek()).submissions[KEY("a")]!.runId).toBeUndefined();
    const restarted = createHubLoops(w.options());
    const submittedBefore = w.state.submitted.length;
    expect((await restarted.recover()).recovered).toEqual([{ loop: "nightly", key: KEY("a"), action: "started", runId: real.runId, submissionId: real.id }]);
    expect(w.state.submitted.length).toBe(submittedBefore);
    expect((await w.peek()).submissions[KEY("a")]).toMatchObject({ runId: real.runId });
    const next = await restarted.tickLoop("nightly", { dryRun: false });
    expect(next.decisions[0]).toMatchObject({ action: "skip", reason: "live: already queued" });
    expect(w.hub.list().submissions).toHaveLength(1);
  });

  it("after started: the start is complete, recovery has nothing to do", async () => {
    const { w, report } = await crash("started");
    expect(report.submissions).toHaveLength(1);
    expect(report.result.kind).toBe("blocked");
    expect(report.decisions[0]!.action).toBe("start");
    expect((await createHubLoops(w.options()).recover())).toEqual({ recovered: [], errors: [] });
    expect(w.hub.list().submissions).toHaveLength(1);
    expect((await w.peek()).submissions[KEY("a")]!.runId).toBe(w.hub.list().submissions[0]!.runId);
  });

  it("a failure ends the tick: the later candidates are not attempted, and are reported so", async () => {
    const w = await world({}, cands("a", "b"));
    await w.live();
    w.state.failAt = { step: "submitted", key: KEY("a") };
    const report = await w.tick();
    expect(report.decisions.map((d) => [d.subject, d.action, d.reason?.slice(0, 29)])).toEqual([["a", "start", undefined], ["b", "skip", "not attempted: an earlier sta"]]);
    expect(w.state.submitted).toEqual([KEY("a")]);
  });

  it("a submit the hub refuses leaves the intent; the next live tick recovers it itself (no restart) and starts again", async () => {
    const w = await world({}, cands("a"));
    await w.live();
    w.state.submitFails = true;
    const report = await w.tick();
    expect(report.result).toMatchObject({ kind: "blocked", reason: expect.stringContaining("hub refused the submission") });
    expect(Object.keys((await w.peek()).submissions)).toEqual([KEY("a")]);
    w.state.submitFails = false;
    const next = await w.tick();
    expect(next.submissions).toHaveLength(1);
    expect(w.hub.list().submissions).toHaveLength(1);
    const log = (await readFile(path.join(w.dir, "decisions.ndjson"), "utf8")).trim().split("\n").map((l) => JSON.parse(l) as { result: { kind: string }; recovery?: unknown[] });
    expect(log.map((l) => l.result.kind)).toEqual(["blocked", "recovered", "decided"]);
    expect(log[1]!.recovery).toEqual([{ key: KEY("a"), action: "abandoned" }]);
  });

  it.each(["intent", "task", "captured", "submitted", "started"] as const)("the hub starts to close after %s: the tick is interrupted, never blocked; what landed is recorded, the rest is not attempted", async (step) => {
    const w = await world({}, cands("a", "b"));
    await w.live();
    const stop = new AbortController();
    const loops = createHubLoops({ ...w.options(), closing: stop.signal, afterStep: (at) => { if (at === step) stop.abort(); } });
    const report = await loops.tickLoop("nightly", { dryRun: false });
    const landed = step === "submitted" || step === "started";
    expect(report.result).toEqual({ kind: "interrupted", reason: landed ? "the hub stopped after 1 of 2 starts" : "the hub stopped before anything was started" });
    expect(report.decisions.map((d) => [d.subject, d.action])).toEqual([["a", landed ? "start" : "skip"], ["b", "skip"]]);
    expect(w.state.submitted).toEqual(landed ? [KEY("a")] : []);
    // A tick that started something keeps its interval: the next one would start up to maxStartsPerTick more.
    const control = JSON.parse(await readFile(path.join(w.dir, "loop.json"), "utf8")) as { lastTickStartedAt: string; nextTickAt: string; lastTick?: unknown };
    const wait = Date.parse(control.nextTickAt) - Date.parse(control.lastTickStartedAt);
    if (landed) expect(wait).toBeGreaterThanOrEqual(24 * 3_600_000); else expect(wait).toBe(60_000);
    expect(control.lastTick).toBeUndefined();
    // Recovery as after a crash: a is settled by what the hub holds, and each subject runs once.
    const restarted = createHubLoops(w.options());
    expect((await restarted.recover()).recovered.map((r) => r.action)).toEqual(landed ? [] : ["abandoned"]);
    await restarted.tickLoop("nightly", { dryRun: false });
    expect(w.hub.list().submissions.map((s) => s.key).sort()).toEqual([KEY("a"), KEY("b")]);
  });

  it("a submit the hub refuses because it is closing is interrupted; any other failure of it while closing stays a blocked tick", async () => {
    for (const [error, kind] of [[new HubClosingError("hub is closed"), "interrupted"], [new Error("disk full"), "blocked"]] as const) {
      const w = await world({}, cands("a"));
      await w.live();
      const stop = new AbortController();
      const loops = createHubLoops({ ...w.options(), closing: stop.signal, submit: async () => { stop.abort(); throw error; } });
      expect((await loops.tickLoop("nightly", { dryRun: false })).result.kind).toBe(kind);
      expect((await createHubLoops(w.options()).recover()).recovered).toEqual([{ loop: "nightly", key: KEY("a"), action: "abandoned" }]);
    }
  });

  it("a hub already closing before the evaluation asks no evaluator; a bundle that is gone still blocks", async () => {
    const w = await world({}, cands("a"));
    await w.live();
    const loops = createHubLoops({ ...w.options(), closing: AbortSignal.abort() });
    expect((await loops.tickLoop("nightly", { dryRun: false })).result).toEqual({ kind: "interrupted", reason: "the hub stopped before the evaluation" });
    expect(w.state.calls).toBe(0);
    await rm(path.join(w.work, "plugins", "g"), { recursive: true, force: true });
    expect((await loops.tickLoop("nightly", { dryRun: false })).result).toEqual({ kind: "blocked", reason: "bundle missing" });
  });

  it("unpark settles a dangling intent itself, even on a disabled loop; it submits nothing", async () => {
    const w = await world({}, cands("a"));
    await w.live();
    w.state.submitFails = true;
    await w.tick();
    await w.loops.disableLoop("nightly");
    const reply = await w.loops.unpark("nightly", "a");
    expect(reply.generation).toBe(1);
    expect(w.hub.list().submissions).toHaveLength(0);
  });

  it("recovery finds a key whose submission was archived since (a tombstone) and records started", async () => {
    const { w } = await crash("submitted");
    const sub = w.hub.list().submissions[0]!;
    await w.hub.cancel(sub.id, { commandId: "c" });
    await w.hub.archive(sub.id);
    expect(w.hub.lookupKey(KEY("a"), false)).toMatchObject({ archived: true });
    const recovery = await createHubLoops(w.options()).recover();
    expect(recovery.recovered).toEqual([{ loop: "nightly", key: KEY("a"), action: "started", runId: sub.runId, submissionId: sub.id }]);
  });

  it("recovery is idempotent, leaves finished and untouched loops alone, and reports an unreadable state as an error without throwing", async () => {
    const { w } = await crash("intent");
    const restarted = createHubLoops(w.options());
    await restarted.recover();
    const bytes = await readFile(path.join(w.dir, "state.json"));
    expect(await restarted.recover()).toEqual({ recovered: [], errors: [] });
    expect(await readFile(path.join(w.dir, "state.json"))).toEqual(bytes);
    await writeFile(path.join(w.dir, "state.json"), "{ not json");
    const broken = await restarted.recover();
    expect(broken.recovered).toEqual([]);
    expect(broken.errors).toEqual([{ loop: "nightly", error: expect.stringMatching(/not valid JSON/) }]);
    expect(await refusal(restarted.tickLoop("nightly", { dryRun: false }))).toBeUndefined();
    const report = await restarted.tickLoop("nightly", { dryRun: false });
    expect(report.result).toMatchObject({ kind: "blocked", reason: expect.stringMatching(/^recovery failed: .*not valid JSON/) });
    expect(w.hub.list().submissions).toEqual([]);
  });

  it("recovery with no hub submissions writes nothing for a loop that never had an intent", async () => {
    const w = await world();
    expect(await createHubLoops(w.options()).recover()).toEqual({ recovered: [], errors: [] });
    expect(await readdir(w.dir)).not.toContain("state.json");
    expect(await readdir(w.dir)).not.toContain("state.lock");
  });
});

describe("enable and disable", () => {
  it("flip only the flag: atomic, idempotent, mode set by enable, a new loop disabled, and a replace that widens goes back to disabled", async () => {
    const w = await world();
    expect(await w.loops.loopStatus("nightly")).toMatchObject({ enabled: false, mode: "live" });
    const before = await readFile(path.join(w.dir, "definition.json"));
    expect(await w.loops.enableLoop("nightly", { dryRun: true })).toMatchObject({ enabled: true, mode: "dry-run" });
    expect(await w.loops.enableLoop("nightly", { dryRun: false })).toMatchObject({ enabled: true, mode: "live" });
    expect(await w.loops.enableLoop("nightly", { dryRun: false })).toMatchObject({ enabled: true, mode: "live" });
    expect(await w.loops.disableLoop("nightly")).toMatchObject({ enabled: false });
    expect(await w.loops.disableLoop("nightly")).toMatchObject({ enabled: false });
    expect(await readFile(path.join(w.dir, "definition.json"))).toEqual(before);
    expect(JSON.parse(await readFile(path.join(w.dir, "loop.json"), "utf8"))).toEqual({ schema: "graphloom-loop-control-v1", enabled: false, mode: "live" });
    expect((await readdir(w.dir)).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    await w.live();
    await writeFile(w.file, JSON.stringify({ name: "nightly", every: "1h", graph: "g", profile: "p", sink: "hub", limits: { maxStartsPerTick: 5, maxLiveRuns: 5, maxStartsPerDay: 5 }, task: { request: "Handle {key} ({args})." } }));
    const replaced = await w.loops.addLoop(w.file, { replace: true });
    expect(replaced).toMatchObject({ disabled: true });
    expect(replaced.loop.enabled).toBe(false);
  });

  it("are refused for an unknown and an incomplete loop", async () => {
    const w = await world();
    expect(await refusal(w.loops.enableLoop("nope", { dryRun: false }))).toMatchObject({ status: 404 });
    expect(await refusal(w.loops.disableLoop("../x"))).toMatchObject({ status: 400 });
    await rm(path.join(w.dir, "profile.json"));
    expect(await refusal(w.loops.enableLoop("nightly", { dryRun: true }))).toMatchObject({ status: 409, message: expect.stringMatching(/incomplete/) });
    expect(await refusal(w.loops.disableLoop("nightly"))).toMatchObject({ status: 409 });
  });

  it("go over the routes; rehearsal mode is accepted, exclusive with dry-run", async () => {
    const w = await world();
    const status = (p: Promise<unknown>) => p.then(() => 200, (e: { status: number; message: string }) => `${e.status} ${e.message}`);
    // These are the host's routes through serveHub: a loop is added over HTTP there.
    const served = await socketEnvironment(cleanups, 0);
    await hubRequest("POST", "/v1/loops", { definitionPath: w.file }, served.socket);
    expect(await hubRequest("POST", "/v1/loops/nightly/enable", {}, served.socket)).toMatchObject({ enabled: true, mode: "live" });
    expect(await hubRequest("POST", "/v1/loops/nightly/enable", { dryRun: true }, served.socket)).toMatchObject({ enabled: true, mode: "dry-run" });
    expect(await hubRequest("POST", "/v1/loops/nightly/enable", { rehearsal: true }, served.socket)).toMatchObject({ enabled: true, mode: "rehearsal" });
    expect(await status(hubRequest("POST", "/v1/loops/nightly/enable", { rehearsal: "x" }, served.socket))).toMatch(/^400/);
    expect(await status(hubRequest("POST", "/v1/loops/nightly/enable", { dryRun: true, rehearsal: true }, served.socket))).toMatch(/^400/);
    expect(await status(hubRequest("POST", "/v1/loops/nightly/enable", { dryRun: "x" }, served.socket))).toMatch(/^400/);
    expect(await status(hubRequest("POST", "/v1/loops/nightly/enable", { other: 1 }, served.socket))).toMatch(/^400/);
    expect(await hubRequest("POST", "/v1/loops/nightly/disable", {}, served.socket)).toMatchObject({ enabled: false });
    expect(await status(hubRequest("POST", "/v1/loops/nightly/disable", { x: 1 }, served.socket))).toMatch(/^400/);
    expect(await status(hubRequest("POST", "/v1/loops/nope/disable", {}, served.socket))).toMatch(/^404/);
    expect(await status(hubRequest("GET", "/v1/loops/nightly/enable", undefined, served.socket))).toMatch(/^404/);
  });
});


describe("a live tick for a graph that needs a repository", () => {
  const taskOf = async (w: Awaited<ReturnType<typeof world>>, key: string) => {
    const dir = path.join(w.dir, "tasks", sha(key).slice(0, 16));
    return { dir, task: parseTaskYaml(await readFile(path.join(dir, "task.yaml"), "utf8")) };
  };

  it("submits with a repo: line naming the task's own link to the resolved repository, preflighted against that task", async () => {
    const w = await world({}, cands("a"), { repository: true });
    await w.live();
    const report = await w.tick();
    expect(report).toMatchObject({ result: { kind: "decided" }, decisions: [{ subject: "a", action: "start" }] });
    const { dir, task } = await taskOf(w, KEY("a"));
    expect(task).toMatchObject({ graph: "g", repo: "repo", config: "profile.json", request: "Handle a with arg." });
    expect(task.base).toBeUndefined();
    expect(await readlink(path.join(dir, "repo"))).toBe(await realpath(w.repo));
    expect(w.state.preflights).toEqual([path.join(dir, "task.yaml")]);
    const found = w.hub.lookupKey(KEY("a"), false)!;
    expect((await w.hub.inspect(found.id)).input.repoPath).toBe(await realpath(w.repo));
    expect((await w.peek()).submissions[KEY("a")]).toMatchObject({ runId: found.runId });
  });

  it("two starts of one loop share the repository through separate task directories; maxLiveRuns still caps", async () => {
    const w = await world({ limits: { maxStartsPerTick: 5, maxLiveRuns: 1, maxStartsPerDay: 5 } }, cands("a", "b"), { repository: true });
    await w.live();
    const report = await w.tick();
    expect(report.decisions.map((d) => [d.subject, d.action])).toEqual([["a", "start"], ["b", "skip"]]);
    const open = await world({}, cands("a", "b"), { repository: true });
    await open.live();
    await open.tick();
    const a = await taskOf(open, KEY("a")), b = await taskOf(open, KEY("b"));
    expect(a.dir).not.toBe(b.dir);
    expect(await realpath(path.join(a.dir, "repo"))).toBe(await realpath(path.join(b.dir, "repo")));
  });

  it("a task argument cannot reach repo: and a candidate with a newline is skipped as unsafe", async () => {
    const w = await world({}, { kind: "candidates", candidates: [{ key: "a", taskArgs: ["x\nrepo: /etc"] }, { key: "b", taskArgs: ["repo: /etc"] }], transcript });
    void w;
    const r = await world({}, { kind: "candidates", candidates: [{ key: "a", taskArgs: ["x\nrepo: /etc"] }, { key: "b", taskArgs: ["repo: /etc and grants:"] }], transcript }, { repository: true });
    await r.live();
    const report = await r.tick();
    expect(report.decisions.map((d) => [d.subject, d.action])).toEqual([["a", "skip"], ["b", "start"]]);
    expect(report.decisions[0]!.reason).toMatch(/unsafe candidate/);
    const { task } = await taskOf(r, KEY("b"));
    expect(task.repo).toBe("repo");
    expect(task.request).toBe("Handle b with repo: /etc and grants:.");
    expect(task.grants).toBeUndefined();
  });

  it("resolves through the runner config's map, read again at every tick, and blocks a tick whose resolution changed", async () => {
    const w = await world({}, cands("a", "b"), { repository: true, repositories: { "acme/widgets": "@checkout" }, profile: { name: "p", project: "acme/widgets" } });
    await w.live();
    expect(JSON.parse(await readFile(path.join(w.dir, "definition.json"), "utf8"))).toMatchObject({ repository: { path: await realpath(w.repo), source: "runner-config", project: "acme/widgets" } });
    const ok = await w.tick();
    expect(ok.result.kind).toBe("decided");
    expect((await taskOf(w, KEY("a"))).task.repo).toBe("repo");
    // The map now names another repository: blocked, and nothing is evaluated or submitted.
    const calls = w.state.calls;
    w.state.next = cands("c");
    w.state.map = { "acme/widgets": path.join(w.base, "work") };
    expect((await w.tick()).result).toMatchObject({ kind: "blocked", reason: expect.stringMatching(/not inside a git repository/) });
    w.state.map = {};
    expect((await w.tick()).result).toMatchObject({ kind: "blocked", reason: expect.stringMatching(/no task repository resolves; tried: the loop file has no repo; the runner config's repositories map has no entry/) });
    expect(w.state.calls).toBe(calls);
    expect(w.state.submitted).toEqual([KEY("a"), KEY("b")]);
  });

  it("rehearsal mode resolves and links the same way", async () => {
    const w = await world({}, cands("a"), { repository: true });
    await w.loops.enableLoop("nightly", { dryRun: false, rehearsal: true });
    const report = await w.tick();
    expect(report).toMatchObject({ rehearsal: true, result: { kind: "decided" }, decisions: [{ action: "start" }] });
    const dir = path.join(w.dir, "rehearsal", "tasks", sha(KEY("a")).slice(0, 16));
    expect(parseTaskYaml(await readFile(path.join(dir, "task.yaml"), "utf8"))).toMatchObject({ repo: "repo" });
    expect(await realpath(path.join(dir, "repo"))).toBe(await realpath(w.repo));
  });

  it("a dry run reports decisions and writes no task", async () => {
    const w = await world({}, cands("a"), { repository: true });
    const report = await w.dry();
    expect(report).toMatchObject({ dryRun: true, result: { kind: "decided" } });
    expect(await readdir(w.dir)).not.toContain("tasks");
  });

  it("blocks the tick, submitting nothing, when the repository is no longer a git repository, moved, or the map entry changed", async () => {
    const w = await world({}, cands("a"), { repository: true });
    await w.live();
    await rm(path.join(w.repo, ".git"), { recursive: true });
    const gone = await w.tick();
    expect(gone.result).toMatchObject({ kind: "blocked", reason: expect.stringMatching(/^repository: the loop's repo .* is not inside a git repository/) });
    expect(w.state.calls).toBe(0);
    expect(w.state.submitted).toEqual([]);
    // Pointing the loop at another repository without add: the definition's source is the captured copy, so a moved link is a changed path.
    const other = await world({}, cands("a"), { repository: true });
    await other.live();
    const moved = path.join(other.base, "moved");
    await rename(other.repo, moved);
    await symlink(moved, other.repo);
    const report = await other.tick();
    expect(report.result).toMatchObject({ kind: "blocked", reason: expect.stringMatching(/repository changed since add: now .*moved .*was .*checkout/) });
    expect(other.state.submitted).toEqual([]);
  });

  it("recovery of an earlier tick's intent is unaffected by a repository", async () => {
    const w = await world({}, cands("a"), { repository: true });
    await w.live();
    w.state.failAt = { step: "task" };
    const first = await w.tick();
    expect(first.result).toMatchObject({ kind: "blocked" });
    expect((await w.peek()).submissions[KEY("a")]?.runId).toBeUndefined();
    await rm(path.join(w.repo, ".git"), { recursive: true });
    await w.tick();
    // Recovery ran before the repository check: the intent whose submit never landed is abandoned, nothing is submitted.
    expect((await w.peek()).submissions[KEY("a")]).toMatchObject({ abandonedAt: expect.any(String) });
    expect(w.state.submitted).toEqual([]);
  });
});
