// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * A loop definition's task block may declare toolchains (docs/design-loop.md section 6.1, docs/design-toolchains.md section 8):
 * every task the loop composes carries them, add, enable and every tick resolve them against the operator's toolchains config,
 * and each run pins them at its intake. Fake `go`, `java` and `node` trees under a temporary HOME stand for the installs.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { parseTaskYaml, TOOLCHAIN_NAME, TOOLCHAIN_VERSION } from "@graphloom/controller";
import { TOOLCHAIN_FROM } from "@graphloom/sdk";
import { LOOP_TOOLCHAIN_FROM, LOOP_TOOLCHAIN_NAME, LOOP_TOOLCHAIN_VERSION, LoopStore, parseLoopDefinition, type EvaluateOutcome } from "@graphloom/loop";
import type { LoopCandidate } from "@graphloom/sdk";
import { hubRequest, type HubHttpError } from "../src/hub-client.js";
import { inputDigest } from "../src/hub-input.js";
import { composeLoopTask, createHubLoops, type HubLoops, type LoopStatus } from "../src/hub-loops.js";
import { loopCommand } from "../src/loop-cli.js";
import { resolveTaskToolchains } from "../src/toolchains.js";
import { fakeInput, socketEnvironment } from "./hub-test-env.js";

const execFileAsync = promisify(execFile);
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const transcript = { protocol: 1 as const, now: "", rounds: [] };
const cands = (...keys: string[]): EvaluateOutcome => ({ kind: "candidates", candidates: keys.map((key): LoopCandidate => ({ key, taskArgs: ["arg"] })), transcript });
const refusal = async (promise: Promise<unknown>) => promise.then(() => undefined, (error: unknown) => error as HubHttpError);
const KEY = (subject: string) => `loop:nightly:${subject}:0`;
const TOOLCHAINS = { go: "1.27.4", node: "24.22.3" };

async function executable(file: string, text: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
  await chmod(file, 0o755);
}

/** Fake Go, Java and Node installs under a temporary HOME and the toolchains.json that maps them (the operator's file, `~/` paths). */
async function toolchainHome(base: string) {
  const home = path.join(base, "home");
  await executable(path.join(home, "go1.27.4", "bin", "go"), '#!/bin/sh\necho "go version go1.27.4 linux/amd64"\n');
  await executable(path.join(home, "go1.26.9", "bin", "go"), '#!/bin/sh\necho "go version go1.26.9 linux/amd64"\n');
  await executable(path.join(home, "node-v24.22.3", "bin", "node"), "#!/bin/sh\necho v24.22.3\n");
  await executable(path.join(home, "graalvm-jdk-25", "bin", "java"), "#!/bin/sh\necho 'java version \"25.0.4\" 2026-10-20 LTS' >&2\n");
  await executable(path.join(home, "kind-0.31.0", "bin", "kind"), "#!/bin/sh\necho 'kind v0.31.0 go1.25.5 linux/amd64'\n");
  const file = path.join(home, ".config", "graphloom", "toolchains.json");
  const write = async (config: unknown) => { await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, JSON.stringify(config)); };
  await write({ go: { "1.27.4": "~/go1.27.4", "1.26.9": "~/go1.26.9" }, java: { "25.0.4": "~/graalvm-jdk-25" }, kind: { "0.31.0": "~/kind-0.31.0" }, node: { "24.22.3": "~/node-v24.22.3" } });
  return { home, file, write, env: { HOME: home } as NodeJS.ProcessEnv };
}

/** A hub dir with a loop `nightly` (a synthetic bundle, no repository), a real hub, and a live-capable host that resolves toolchains in a temporary HOME. */
async function world(task: Record<string, unknown> = { request: "Handle {key} with {args}.", toolchains: TOOLCHAINS }, first: EvaluateOutcome = cands("a"), add = true) {
  const base = await mkdtemp(path.join(os.tmpdir(), "gl-loop-tc-"));
  cleanups.push(() => rm(base, { recursive: true, force: true }));
  const tc = await toolchainHome(base);
  const hubDir = path.join(base, "hub");
  const work = path.join(base, "work");
  await mkdir(hubDir, { mode: 0o700 });
  await mkdir(path.join(work, "plugins"), { recursive: true });
  await mkdir(path.join(work, "bundles", "v1"), { recursive: true });
  await mkdir(path.join(work, "profiles"));
  await symlink(path.join(work, "bundles", "v1"), path.join(work, "plugins", "g"));
  await writeFile(path.join(work, "plugins", "g", "graphloom.manifest.json"), JSON.stringify({ graphId: "g", version: "1.0.0", sdkProtocol: 1, entryPoints: { createGraph: "./index.mjs" }, repository: "none", loop: { protocol: 1, reads: [] } }));
  await writeFile(path.join(work, "plugins", "g", "index.mjs"), "export function createGraph() { return {}; }\n");
  await writeFile(path.join(work, "profiles", "p.json"), JSON.stringify({ name: "p" }));
  const file = path.join(work, "loop.json");
  const define = (t: Record<string, unknown> | undefined) => JSON.stringify({ name: "nightly", every: "1d", graph: "g", profile: "p", sink: "hub", limits: { maxStartsPerTick: 5, maxLiveRuns: 5, maxStartsPerDay: 5 }, ...(t !== undefined ? { task: t } : {}) });
  await writeFile(file, define(task));
  const env = await socketEnvironment(cleanups, 0);
  const hub = env.service.hub;
  const state = { next: first, calls: 0, submitted: [] as string[], preflights: 0 };
  const loops: HubLoops = createHubLoops({
    directory: hubDir, now: (() => { let t = Date.parse("2026-11-30T10:00:00Z"); return () => new Date(t += 1000); })(), hub, env: tc.env,
    evaluate: async () => { state.calls++; return state.next; },
    captureInput: async (taskFile) => { const text = await readFile(taskFile, "utf8"); return { ...fakeInput(taskFile), task: text, taskDigest: sha(text) }; },
    preflight: async () => { state.preflights++; return { ok: true, note: "preflight: passed" }; },
    submit: async (input, key) => { state.submitted.push(key); const result = await hub.submit({ key, requestDigest: inputDigest(input), input }); return { id: result.id, runId: result.runId }; },
  });
  if (add) await loops.addLoop(file);
  const dir = path.join(hubDir, "loops", "nightly");
  return { base, tc, hub, loops, state, file, dir, define, replace: async (t: Record<string, unknown> | undefined) => { await writeFile(file, define(t)); return loops.addLoop(file, { replace: true }); }, live: () => loops.enableLoop("nightly", { dryRun: false }), tick: () => loops.tickLoop("nightly", { dryRun: false }), dry: () => loops.tickLoop("nightly", { dryRun: true }) };
}

describe("composeLoopTask with toolchains", () => {
  const base = { graph: "g", request: "Handle a.", config: "profile.json" };
  it("writes the block through composeTask, in name order before the request, and intake reads back exactly it", () => {
    const text = composeLoopTask({ ...base, grants: { sourceRepair: true }, toolchains: { node: "24.22.3", go: "1.27.4" } });
    expect(text).toBe('graph: g\nconfig: profile.json\ngrants:\n  sourceRepair: true\ntoolchains:\n  go: 1.27.4\n  node: 24.22.3\nrequest: "Handle a."\n');
    expect(parseTaskYaml(text).toolchains).toEqual(TOOLCHAINS);
    expect(composeLoopTask(base)).not.toMatch(/toolchains/);
  });
  it("a request can never write or alter the block: a newline is refused, and a lookalike line stays inside the request", () => {
    expect(() => composeLoopTask({ ...base, request: "x\ntoolchains:\n  go: 1.0.0", toolchains: TOOLCHAINS })).toThrow(/control character/);
    expect(() => composeLoopTask({ ...base, request: "x\ntoolchains:\n  go: 1.0.0" })).toThrow(/control character/);
    const quoted = composeLoopTask({ ...base, request: 'say "toolchains: {go: 1.0.0}"', toolchains: TOOLCHAINS });
    expect(parseTaskYaml(quoted)).toMatchObject({ toolchains: TOOLCHAINS, request: 'say "toolchains: {go: 1.0.0}"' });
  });
  it("writes a from:<file> declaration as it is, and intake reads it back", () => {
    const text = composeLoopTask({ ...base, toolchains: { go: "from:go.mod", node: "24.22.3" } });
    expect(text).toBe('graph: g\nconfig: profile.json\ntoolchains:\n  go: from:go.mod\n  node: 24.22.3\nrequest: "Handle a."\n');
    expect(parseTaskYaml(text).toolchains).toEqual({ go: "from:go.mod", node: "24.22.3" });
    expect(() => composeLoopTask({ ...base, toolchains: { go: "from:../go.mod" } })).toThrow(/exact version or from:<file>/);
  });
  it("refuses a block that is not name: exact version", () => {
    for (const bad of [{}, { go: ">=1.27" }, { go: "1.27.4\nrequest: y" }, { Go: "1.27.4" }, { go: "/opt/go" }]) {
      expect(() => composeLoopTask({ ...base, toolchains: bad })).toThrow();
    }
  });
  it("the loop definition and the task file share their name and version rules", () => {
    expect(LOOP_TOOLCHAIN_NAME.source).toBe(TOOLCHAIN_NAME.source);
    expect(LOOP_TOOLCHAIN_VERSION.source).toBe(TOOLCHAIN_VERSION.source);
    expect(LOOP_TOOLCHAIN_FROM.source).toBe(TOOLCHAIN_FROM.source);
    expect(parseLoopDefinition({ name: "n", every: "1h", graph: "g", profile: "p", sink: "hub", limits: { maxLiveRuns: 1, maxStartsPerDay: 1 }, task: { request: "x", toolchains: TOOLCHAINS } }).task!.toolchains).toEqual(TOOLCHAINS);
  });
});

describe("composeLoopTask with a base source (docs/design-run-hub.md §3.5)", () => {
  const base = { graph: "g", request: "Handle a.", config: "profile.json", repo: "repo" };
  it("writes baseSource: only when the definition sets it, before the request, and intake reads back exactly it", () => {
    const text = composeLoopTask({ ...base, baseSource: "local" });
    expect(text).toBe('graph: g\nrepo: repo\nconfig: profile.json\nbaseSource: local\nrequest: "Handle a."\n');
    expect(parseTaskYaml(text).baseSource).toBe("local");
    expect(composeLoopTask(base)).not.toMatch(/baseSource/);
    expect(() => composeLoopTask({ graph: "g", request: "Handle a.", config: "profile.json", baseSource: "local" })).toThrow(/has no repository/);
  });
  it("the loop definition takes remote or local", () => {
    const definition = (baseSource: unknown) => parseLoopDefinition({ name: "n", every: "1h", graph: "g", profile: "p", sink: "hub", limits: { maxLiveRuns: 1, maxStartsPerDay: 1 }, task: { request: "x", baseSource } });
    expect(definition("local").task!.baseSource).toBe("local");
    expect(definition("remote").task!.baseSource).toBe("remote");
    expect(() => definition("origin")).toThrow(/task.baseSource must be "remote" or "local"/);
  });
});

describe("a loop with toolchains", () => {
  it("add records them in the definition capture and status shows them", async () => {
    const w = await world();
    const status = (await w.loops.loopStatus("nightly")) as LoopStatus;
    expect(status.definition.task!.toolchains).toEqual(TOOLCHAINS);
    const capture = JSON.parse(await readFile(path.join(w.dir, "definition.json"), "utf8")) as { definition: { task: { toolchains: unknown } } };
    expect(capture.definition.task.toolchains).toEqual(TOOLCHAINS);
    expect(JSON.stringify(capture)).not.toContain("go1.27.4");
  });

  it("a live tick submits a task that carries the block, and intake pins the toolchain directories", async () => {
    const w = await world(undefined, cands("a"));
    await w.live();
    const report = await w.tick();
    expect(report).toMatchObject({ result: { kind: "decided" }, decisions: [{ subject: "a", action: "start", key: KEY("a") }] });
    expect(report.submissions).toHaveLength(1);
    const stored = w.hub.inspect(w.hub.lookupKey(KEY("a"), false)!.id);
    const text = await readFile(stored.input.taskPath, "utf8");
    expect(text).toMatch(/^graph: g\nconfig: profile\.json\ntoolchains:\n {2}go: 1\.27\.4\n {2}node: 24\.22\.3\nrequest: "Handle a with arg\."\n$/);
    // Pinned at intake as for a hand-written task: `graphloom run` resolves the captured task's block (declaredTaskToolchains, resolveTaskToolchains)
    // and hands the pins to the controller, which records exactly the task's toolchains.
    const task = parseTaskYaml(text);
    const pins = await resolveTaskToolchains(task.toolchains, w.tc.env);
    expect(pins.map((p) => `${p.name}=${p.version}`)).toEqual(Object.entries(task.toolchains!).map(([n, v]) => `${n}=${v}`));
    expect(pins).toEqual([
      { name: "go", version: "1.27.4", dir: path.join(w.tc.home, "go1.27.4") },
      { name: "node", version: "24.22.3", dir: path.join(w.tc.home, "node-v24.22.3") },
    ]);
  });

  it("a candidate's taskArgs and key cannot reach the block: a newline skips the candidate as unsafe, a lookalike stays in the request", async () => {
    const w = await world(undefined, { kind: "candidates", candidates: [{ key: "evil", taskArgs: ["x\ntoolchains:\n  go: 1.0.0"] }, { key: "quoted", taskArgs: ["toolchains: {go: 1.0.0}"] }], transcript });
    await w.live();
    const report = await w.tick();
    expect(report.decisions.map((d) => [d.subject, d.action])).toEqual([["evil", "skip"], ["quoted", "start"]]);
    expect(report.decisions[0]!.reason).toMatch(/unsafe candidate.*control character/);
    const taskFile = await readFile(w.hub.inspect(w.hub.lookupKey(KEY("quoted"), false)!.id).input.taskPath, "utf8");
    expect(parseTaskYaml(taskFile).toolchains).toEqual(TOOLCHAINS);
    expect(w.state.submitted).toEqual([KEY("quoted")]);
  });

  it("a dry-run tick previews starts and writes nothing", async () => {
    const w = await world();
    const report = await w.dry();
    expect(report).toMatchObject({ dryRun: true, result: { kind: "decided" }, decisions: [{ action: "start" }] });
    await expect(LoopStore.peek(w.dir)).resolves.toMatchObject({ submissions: {} });
  });

  it("a rehearsal tick carries the block into its rehearsal task", async () => {
    const w = await world(undefined, cands("a"));
    await w.loops.enableLoop("nightly", { dryRun: false, rehearsal: true });
    const report = await w.tick();
    expect(report.rehearsal).toBe(true);
    expect(report.submissions).toHaveLength(1);
    const found = w.hub.lookupKey(KEY("a"), true)!;
    expect(parseTaskYaml(await readFile(w.hub.inspect(found.id).input.taskPath, "utf8")).toolchains).toEqual(TOOLCHAINS);
  });

  it("an unknown version is refused at add, naming the mapped versions, and nothing is captured", async () => {
    const w = await world({ request: "x", toolchains: { go: "1.27.0", node: "24.22.3" } }, cands("a"), false);
    const error = await refusal(w.loops.addLoop(w.file));
    expect(error?.message).toMatch(/go 1\.27\.0 is not in the toolchains config .*toolchains\.json \(go: 1\.26\.9, 1\.27\.4\)/);
    await expect(w.loops.listLoops()).resolves.toEqual({ loops: [] });
  });

  it("no toolchains config at all is refused at add with the example mapping", async () => {
    const w = await world(undefined, cands("a"), false);
    await rm(w.tc.file);
    expect((await refusal(w.loops.addLoop(w.file)))?.message).toMatch(/no toolchains config.*"go": \{"1\.27\.4"/);
  });

  it("a version whose binary reports another is refused at add", async () => {
    const w = await world({ request: "x", toolchains: { go: "1.27.4" } }, cands("a"), false);
    await w.tc.write({ go: { "1.27.4": "~/go1.26.9" } });
    expect((await refusal(w.loops.addLoop(w.file)))?.message).toMatch(/go 1\.27\.4 at .*go1\.26\.9.*reports.*not go1\.27\.4/);
  });

  it("a toolchain removed after add blocks the tick (dry-run and live) and enable, and nothing is submitted", async () => {
    const w = await world(undefined, cands("a"));
    await w.live();
    await w.tc.write({ go: { "1.26.9": "~/go1.26.9" }, node: { "24.22.3": "~/node-v24.22.3" } });
    const live = await w.tick();
    expect(live.result).toMatchObject({ kind: "blocked", reason: expect.stringMatching(/^toolchains: go 1\.27\.4 is not in the toolchains config .*\(go: 1\.26\.9\)/) });
    expect(live.submissions).toEqual([]);
    const dry = await w.dry();
    expect(dry.result).toMatchObject({ kind: "blocked", reason: expect.stringMatching(/^toolchains: go 1\.27\.4 is not in the toolchains config/) });
    expect(w.state.calls).toBe(0);
    expect(w.state.submitted).toEqual([]);
    expect(w.hub.list().submissions).toEqual([]);
    for (const mode of [{ dryRun: true }, { dryRun: false }, { dryRun: false, rehearsal: true }]) {
      expect((await refusal(w.loops.enableLoop("nightly", mode)))?.message).toMatch(/cannot be enabled: toolchains: go 1\.27\.4 is not in the toolchains config/);
    }
    // Restored: the next tick goes through.
    await w.tc.write({ go: { "1.27.4": "~/go1.27.4" }, node: { "24.22.3": "~/node-v24.22.3" } });
    expect((await w.tick()).result).toMatchObject({ kind: "decided" });
    expect(w.state.submitted).toEqual([KEY("a")]);
  });

  it("a replace that changes the toolchains (or removes them) disables the loop again; the same toolchains keep it enabled", async () => {
    const w = await world();
    await w.live();
    let reply = await w.replace({ request: "Handle {key} with {args}.", toolchains: TOOLCHAINS });
    expect(reply).toMatchObject({ replaced: true });
    expect(reply.disabled).toBeUndefined();
    expect(reply.loop.enabled).toBe(true);
    reply = await w.replace({ request: "Handle {key} with {args}.", toolchains: { node: "24.22.3", go: "1.26.9" } });
    expect(reply).toMatchObject({ replaced: true, disabled: true, reason: expect.stringContaining("the task's toolchains") });
    expect(reply.loop.enabled).toBe(false);
    await w.live();
    reply = await w.replace({ request: "Handle {key} with {args}." });
    expect(reply).toMatchObject({ disabled: true, reason: expect.stringContaining("the task's toolchains") });
    // Order alone is not a change.
    await w.replace({ request: "Handle {key} with {args}.", toolchains: { go: "1.27.4", node: "24.22.3" } });
    await w.live();
    reply = await w.replace({ request: "Handle {key} with {args}.", toolchains: { node: "24.22.3", go: "1.27.4" } });
    expect(reply.disabled).toBeUndefined();
    expect(reply.loop.enabled).toBe(true);
  });

  it("a loop declaring a JDK resolves it at add, its tasks carry it, and an unmapped one is refused naming the mapped", async () => {
    const java = { java: "25.0.4" };
    const w = await world({ request: "Handle {key} with {args}.", toolchains: java }, cands("a"));
    await w.live();
    expect((await w.tick()).submissions).toHaveLength(1);
    const text = await readFile(w.hub.inspect(w.hub.lookupKey(KEY("a"), false)!.id).input.taskPath, "utf8");
    expect(text).toMatch(/^graph: g\nconfig: profile\.json\ntoolchains:\n {2}java: 25\.0\.4\nrequest: /);
    expect(await resolveTaskToolchains(parseTaskYaml(text).toolchains, w.tc.env)).toEqual([{ name: "java", version: "25.0.4", dir: path.join(w.tc.home, "graalvm-jdk-25") }]);
    const refused = await world({ request: "x", toolchains: { java: "25.0.3" } }, cands("a"), false);
    expect((await refusal(refused.loops.addLoop(refused.file)))?.message).toMatch(/java 25\.0\.3 is not in the toolchains config .*\(java: 25\.0\.4\)/);
  });

  it("a from:go.mod loop needs no replace when the repository bumps Go: each start's task carries the declaration and resolves at its own base", async () => {
    const declared = { go: "from:go.mod", node: "24.22.3" };
    const w = await world({ request: "Handle {key} with {args}.", toolchains: declared }, cands("a"));
    // The repository the runs start from: go.mod says 1.27.4 at the first start.
    const repo = path.join(w.base, "repo");
    await mkdir(repo);
    const git = (...args: string[]) => execFileAsync("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", ...args], { cwd: repo }).then((r) => r.stdout.trim());
    const commitGo = async (version: string) => { await writeFile(path.join(repo, "go.mod"), `module m\n\ngo ${version}\n`); await git("add", "-A"); await git("commit", "-q", "-m", version); return git("rev-parse", "HEAD"); };
    await git("init", "-q");
    const first = await commitGo("1.27.4");
    await w.live();
    expect((await w.tick()).submissions).toHaveLength(1);
    const taskOf = async (subject: string) => readFile(w.hub.inspect(w.hub.lookupKey(KEY(subject), false)!.id).input.taskPath, "utf8");
    const textA = await taskOf("a");
    expect(parseTaskYaml(textA).toolchains).toEqual(declared);
    // Each run resolves its task's block at its own base at intake (main.ts: declaredTaskToolchains, resolveTaskToolchains).
    expect(await resolveTaskToolchains(parseTaskYaml(textA).toolchains, w.tc.env, { repoPath: repo, commit: first })).toEqual([
      { name: "go", version: "1.27.4", dir: path.join(w.tc.home, "go1.27.4"), source: { file: "go.mod", commit: first } },
      { name: "node", version: "24.22.3", dir: path.join(w.tc.home, "node-v24.22.3") },
    ]);
    // The repository moves to Go 1.26.9 (registered): the loop is not replaced, stays enabled, and its next start resolves the new version.
    const bumped = await commitGo("1.26.9");
    expect((await w.replace({ request: "Handle {key} with {args}.", toolchains: { node: "24.22.3", go: "from:go.mod" } })).disabled).toBeUndefined();
    w.state.next = cands("b");
    expect((await w.tick()).submissions).toHaveLength(1);
    const textB = await taskOf("b");
    expect(textB.replace(/b with/, "a with")).toBe(textA);
    expect((await resolveTaskToolchains(parseTaskYaml(textB).toolchains, w.tc.env, { repoPath: repo, commit: bumped }))[0]).toEqual({ name: "go", version: "1.26.9", dir: path.join(w.tc.home, "go1.26.9"), source: { file: "go.mod", commit: bumped } });
    // A version not registered blocks nothing in the hub process (it names no version until a base is known); the run's intake refuses it.
    const unregistered = await commitGo("1.28.1");
    expect((await w.dry()).result).toMatchObject({ kind: "decided" });
    await expect(resolveTaskToolchains(parseTaskYaml(textB).toolchains, w.tc.env, { repoPath: repo, commit: unregistered })).rejects.toThrow(/go 1\.28\.1 \(from go\.mod at [0-9a-f]{12}\) is not in the toolchains config .*register it there/);
  });

  it("a loop without toolchains never reads the toolchains config", async () => {
    const w = await world({ request: "x" }, cands("a"), false);
    await rm(w.tc.file);
    await w.loops.addLoop(w.file);
    await w.live();
    expect((await w.tick()).result).toMatchObject({ kind: "decided" });
  });
});

describe("the CLI with toolchains, over a real hub's socket", () => {
  const janitor = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "examples", "plugins", "hub-janitor");
  it("loop status prints them, add refuses an unknown version, and the help names the key", async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), "gl-loop-tc-cli-"));
    cleanups.push(() => rm(base, { recursive: true, force: true }));
    const tc = await toolchainHome(base);
    const saved = { HOME: process.env.HOME, GRAPHLOOM_TOOLCHAINS_CONFIG: process.env.GRAPHLOOM_TOOLCHAINS_CONFIG };
    process.env.HOME = tc.home;
    delete process.env.GRAPHLOOM_TOOLCHAINS_CONFIG;
    cleanups.push(async () => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
    const work = path.join(base, "work");
    await mkdir(path.join(work, "plugins"), { recursive: true });
    await symlink(janitor, path.join(work, "plugins", "hub-janitor"));
    const define = (toolchains: Record<string, string>) => JSON.stringify({ name: "hub-housekeeping", every: "1d", graph: "hub-janitor", profile: "default", sink: "hub", limits: { maxLiveRuns: 2, maxStartsPerDay: 2 }, task: { request: "Housekeeping for {key}.", toolchains } });
    const file = path.join(work, "hub-housekeeping.json");
    const env = await socketEnvironment(cleanups, 0);
    const run = async (argv: string[]) => {
      const out: string[] = [], err: string[] = [];
      const code = await loopCommand([...argv, "--socket", env.socket], (l) => out.push(l), (l) => err.push(l), { pollMs: 100, timeoutMs: 60_000 });
      return { code, text: out.join("\n"), err: err.join("\n") };
    };
    await writeFile(file, define({ go: "1.27.0" }));
    const refused = await run(["add", file]);
    expect(refused.code).toBe(1);
    expect(refused.err).toMatch(/go 1\.27\.0 is not in the toolchains config .*\(go: 1\.26\.9, 1\.27\.4\)/);
    await writeFile(file, define({ node: "24.22.3", go: "1.27.4" }));
    expect((await run(["add", file])).code).toBe(0);
    const status = await run(["status", "hub-housekeeping"]);
    expect(status.text).toMatch(/^toolchains: go 1\.27\.4, node 24\.22\.3$/m);
    expect(JSON.parse((await hubRequest<{ definition: unknown }>("GET", "/v1/loops/hub-housekeeping", undefined, env.socket).then((r) => JSON.stringify(r)))).definition).toMatchObject({ task: { toolchains: TOOLCHAINS } });
    const enableDry = await run(["enable", "hub-housekeeping", "--dry-run"]);
    expect(enableDry.text).toBe("loop hub-housekeeping is enabled (dry-run)");
    await tc.write({ go: { "1.26.9": "~/go1.26.9" }, node: { "24.22.3": "~/node-v24.22.3" } });
    const dry = await run(["tick", "hub-housekeeping", "--dry-run"]);
    expect(dry.text).toMatch(/blocked: toolchains: go 1\.27\.4 is not in the toolchains config/);
    const help: string[] = [];
    await loopCommand(["--help"], (l) => help.push(l));
    expect(help.join("\n")).toMatch(/"toolchains": \{ "go": "1\.27\.4"/);
  }, 60_000);
});
