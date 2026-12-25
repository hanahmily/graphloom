// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { createHash } from "node:crypto";
import { spawn, execFile } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import net from "node:net";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { CONTROL_PROTOCOL, openHub } from "@graphloom/hub";
import type { Hub, HubDriver, HubGrantMessage } from "@graphloom/hub";
import type { HubLaunch, HubSubmission } from "@graphloom/sdk";
import { digestExecutorSource } from "@graphloom/runner";
import { runtimeDigest } from "../src/hub-input.js";
import { selfInstall } from "../src/ownership.js";
import { boundLaunchLogs, launchEndLine, parseRemedy, remedyArgs } from "../src/hub-managed.js";
import { connectToLaunch, shortTmp, type LaunchControl } from "./launch-control.js";
import { observeInitialization } from "../src/hub-initialization.js";
import { readLaunchReport, refusalOf } from "../src/hub-launch-report.js";
import { IntakeError, PRIVATE_REPOSITORY_COMMIT, UpgradeRefusedError } from "@graphloom/controller";
import { RequestRefusedError } from "@graphloom/sdk";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const exec = promisify(execFile);
const folders: string[] = [];
const children: ChildProcess[] = [];
const hubs: Hub[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  for (const hub of hubs.splice(0)) await hub.close({ graceMs: 0 }).catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 20));
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});
/** `noRepository`: the zero-agent graph declares `repository: "none"`, so its task names no repo and the run makes a private one in its state directory. */
async function fixture(mode: HubLaunch["mode"] = "initial", actualRun = false, actualMain = false, failInitialStateWrite = false, body = "await context.grant.verify();", command?: HubLaunch["command"], noRepository = false, extraEnv: NodeJS.ProcessEnv = {}) {
  const directory = await mkdtemp(path.join(shortTmp(), "gl-bs-")); folders.push(directory);
  const repo = path.join(directory, "repo"); await mkdir(repo);
  for (const args of [["init", "-q"], ["config", "user.name", "Test"], ["config", "user.email", "test@example.com"], ["config", "commit.gpgsign", "false"]]) await exec("git", args, { cwd: repo });
  await writeFile(path.join(repo, "README.md"), "fixture\n"); await exec("git", ["add", "."], { cwd: repo }); await exec("git", ["commit", "-qm", "initial"], { cwd: repo });
  const { stdout: head } = await exec("git", ["rev-parse", "HEAD"], { cwd: repo });
  const runtime = selfInstall().record;
  const driver: HubDriver = {
    async probe() {}, async prepare() { return { bootId: "fixture", pid: 1234, startTime: "1" }; }, async grant() {},
    async inspect() { return { execution: "live", ownerGone: false, externalStopped: false }; }, async stop() {}, async kill() {},
  };
  const hubDirectory = path.join(directory, "hub");
  const hub = await openHub({ directory: hubDirectory, driver, autoPoll: false, config: { maxConcurrentRuns: 1, shutdownGraceMs: 0, ...(failInitialStateWrite ? { retry: { baseDelayMs: 0, maxDelayMs: 0 } } : {}) } }); hubs.push(hub);
  const bundle = actualMain ? path.join(directory, "noop") : path.join(root, "examples/plugins/hello");
  if (actualMain) {
    await mkdir(bundle);
    await writeFile(path.join(bundle, "graphloom.manifest.json"), JSON.stringify({ graphId: "noop", version: "1.0.0", sdkProtocol: 1, repairContract: "opaque", ...(noRepository ? { repository: "none" } : {}), entryPoints: { createGraph: "./index.mjs" } }));
    await writeFile(path.join(bundle, "index.mjs"), `export function createGraph() { return { describe() { return { graphId: 'noop', version: '1.0.0', stages: [{id:'done', name:'Done', requirementIds:[]}], requirements: [], defaultValidators: [] }; }, advance() { return {action:{type:'stop',stop:{reason:'complete',blocker:'none'}},reason:'No work required'}; } }; }`);
  }
  const runnerFile = path.join(directory, "runner.json");
  const runnerBytes = JSON.stringify({ harness: "claude-code", allowUnrestricted: true, claude: { command: process.execPath } });
  await writeFile(runnerFile, runnerBytes);
  const task = `graph: ${actualMain ? "noop" : "hello"}\n${noRepository ? "" : "repo: ./repo\n"}request: Create GREETING.txt.\n`;
  const result = await hub.submit({ requestDigest: "a".repeat(64), input: {
    task, taskDigest: createHash("sha256").update(task).digest("hex"), taskPath: path.join(directory, "task.yaml"), repoPath: noRepository ? directory : repo, baseCommit: noRepository ? PRIVATE_REPOSITORY_COMMIT : head.trim(),
    bundlePath: bundle, bundleDigest: await digestExecutorSource(bundle),
    runtimePath: path.join(runtime.root, "apps/graphloom/dist/main.js"), runtimeRoot: runtime.root, runtimeVersion: runtime.version, runtimeDigest: await runtimeDigest(runtime.root), runtimeNode: process.execPath, runtimeConfig: { runner: { path: runnerFile, digest: createHash("sha256").update(runnerBytes).digest("hex") } },
  } });
  if ("archived" in result) throw new Error("unexpected archived submission");
  await hub.tick();
  const submission = hub.inspect(result.id);
  const snapshotFile = path.join(hubDirectory, "scheduler.json");
  const snapshot = JSON.parse(await readFile(snapshotFile, "utf8")); snapshot.submissions[submission.id].launch.mode = mode;
  if (command !== undefined) snapshot.submissions[submission.id].launch.command = command;
  await writeFile(snapshotFile, JSON.stringify(snapshot));
  const marker = path.join(directory, "callback.json"); const active = path.join(directory, "active");
  const script = path.join(directory, "bootstrap.mjs");
  await writeFile(script, `import { writeFile } from 'node:fs/promises';\nimport { managedMain } from ${JSON.stringify(pathToFileURL(path.join(root, "apps/graphloom/dist/hub-managed.js")).href)};\nimport { createController } from ${JSON.stringify(pathToFileURL(path.join(root, "packages/controller/dist/index.js")).href)};\nimport { createScriptedRunner } from ${JSON.stringify(pathToFileURL(path.join(root, "packages/runner/dist/index.js")).href)};\nimport { RequestRefusedError } from ${JSON.stringify(pathToFileURL(path.join(root, "packages/sdk/dist/index.js")).href)};\nprocess.stdout.write('ready\\n');\ntry { await managedMain(${JSON.stringify([hubDirectory, submission.id])}, async (argv, context) => {\nawait writeFile(${JSON.stringify(marker)}, JSON.stringify({argv, grant:context.grant}));\n${actualRun ? `const runner = {...createScriptedRunner({jobs:[async (_job, ctx) => { await writeFile(${JSON.stringify(active)}, 'active'); await new Promise(resolve => { if(ctx.signal?.aborted) resolve(); else ctx.signal?.addEventListener('abort',()=>resolve(),{once:true}); }); return {status:'failed',summary:'fixture interrupted'}; }]}), managed:{async check(){},async drain(){return {drained:true,resources:[]};}}};\nawait createController().run({taskPath:argv[1],stateRoot:${JSON.stringify(path.join(hubDirectory, "runs"))},runId:context.grant.runId,managed:context.grant,onRunCreated:context.created,runner});` : body}\n}); } catch(error) { process.stderr.write(error.message+'\\n'); process.exitCode=1; }`);
  const argv = actualMain ? [path.join(root, "apps/graphloom/dist/main.js"), "__hub-managed", hubDirectory, submission.id] : [script];
  const failpoint = path.join(directory, "fail-initial-state.mjs");
  if (failInitialStateWrite) await writeFile(failpoint, String.raw`
import fs from 'node:fs';
import path from 'node:path';
import {syncBuiltinESMExports} from 'node:module';
const original = fs.promises.open;
fs.promises.open = (file, ...args) => /^state\.\d+\.[a-f0-9-]{36}\.tmp$/.test(path.basename(String(file)))
  ? Promise.reject(new Error('fixture initial state persistence failure')) : original(file, ...args);
syncBuiltinESMExports();
`);
  const env = { ...process.env, HOME: directory, ...extraEnv };
  const processFixture = await startBootstrap(failInitialStateWrite ? ["--import", failpoint, ...argv] : argv, env, actualMain, hubDirectory, submission.id);
  const grant: HubGrantMessage = { protocolVersion: CONTROL_PROTOCOL, type: "grant", hubId: submission.hubId, submissionId: submission.id, runId: submission.runId, launchId: submission.launch!.id, generation: submission.generation, automatic: false };
  return { ...processFixture, driver, directory, grant, marker, active, hub, hubDirectory, submission, snapshotFile, startAgain: () => startBootstrap(argv, env, actualMain, hubDirectory, submission.id) };
}
async function startBootstrap(argv: string[], env: NodeJS.ProcessEnv, actualMain: boolean, hubDirectory: string, submissionId: string) {
  const child = spawn(process.execPath, argv, { stdio: ["ignore", "pipe", "pipe"], env }); children.push(child);
  let stdout = ""; let stderr = "";
  child.stdout!.on("data", (chunk: Buffer) => { stdout += chunk.toString(); }); child.stderr!.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
  const done = new Promise<{ code: number | null; stderr: string }>((resolve) => child.once("close", (code) => resolve({ code, stderr })));
  if (actualMain) await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
  else await eventually(async () => expect(stdout, stderr).toContain("ready"));
  const connections: LaunchControl[] = [];
  /** A hub's connection to the launch's control socket, retried until the bootstrap has bound it. */
  const connect = async (options: { secret?: string; retry?: boolean } = {}) => {
    try { const control = await connectToLaunch(hubDirectory, submissionId, options); connections.push(control); return control; }
    catch (error) {
      // A bootstrap that exited never binds its socket: say so, with what it printed, instead of a bare ENOENT.
      if (child.exitCode !== null) throw new Error(`${error instanceof Error ? error.message : String(error)} (the bootstrap exited with ${child.exitCode}: ${stderr.trim() || "no stderr"})`);
      throw error;
    }
  };
  let current: LaunchControl | undefined;
  const send = async (value: unknown) => { if (current === undefined || current.channel.closed) current = await connect(); await current.send(value as Record<string, unknown>); };
  const disconnect = () => { for (const control of connections.splice(0)) control.close(); current = undefined; };
  return { child, done, send, connect, disconnect, stdout: () => stdout, stderr: () => stderr };
}
/**
 * Replaces a file the running bootstrap reads, atomically. A plain `writeFile` truncates first, so a bootstrap reading the
 * hub's `scheduler.json` at that moment sees an empty or partial record, fails to parse it and exits before it binds its
 * control socket (the `connect ENOENT .../control.sock` flake).
 */
async function replaceFile(file: string, content: string): Promise<void> {
  const temporary = `${file}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  await writeFile(temporary, content);
  await rename(temporary, file);
}
async function eventuallyValue<T>(fn: () => Promise<T>): Promise<T> {
  let failure: unknown;
  for (let i = 0; i < 200; i++) { try { return await fn(); } catch (error) { failure = error; await new Promise((resolve) => setTimeout(resolve, 25)); } }
  throw failure;
}
async function eventually(fn: () => Promise<void>): Promise<void> {
  let failure: unknown;
  for (let i = 0; i < 200; i++) { try { await fn(); return; } catch (error) { failure = error; await new Promise((resolve) => setTimeout(resolve, 10)); } }
  throw failure;
}
describe("managed CLI control-socket bootstrap", () => {
  it("waits for its durable grant before materializing a task or invoking graph execution", async () => {
    const f = await fixture();
    await expect(readFile(f.marker)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(path.join(path.dirname(f.submission.input.taskFile), "launch-task.yaml"))).rejects.toMatchObject({ code: "ENOENT" });
    await f.send(f.grant); const result = await f.done; expect(result.code, result.stderr).toBe(0);
    const called = JSON.parse(await readFile(f.marker, "utf8"));
    expect(called.argv[0]).toBe("run"); expect(called.argv[1]).toMatch(/launch-task.yaml$/);
    expect(called.grant).toMatchObject({ launchId: f.grant.launchId, runId: f.grant.runId, generation: 1 });
  });
  it("runs the compiled main entry through managed intake with a zero-agent graph", async () => {
    const f = await fixture("initial", false, true);
    await expect(readFile(path.join(f.hubDirectory, "runs", f.submission.runId, "state.json"))).rejects.toMatchObject({ code: "ENOENT" });
    await f.send(f.grant);
    const result = await f.done; expect(result.code, result.stderr).toBe(0);
    // The launch's stderr (hub logs) ends with how the run ended.
    expect(result.stderr.trim().split("\n").at(-1)).toBe(`graphloom: run ${f.submission.runId} succeeded`);
    const state = JSON.parse(await readFile(path.join(f.hubDirectory, "runs", f.submission.runId, "state.json"), "utf8"));
    expect(state).toMatchObject({ runId: f.submission.runId, status: "succeeded", definition: { graphId: "noop" } });
    expect(state.receipts).toEqual([]);
    const binding = JSON.parse(await readFile(path.join(f.hubDirectory, "runs", f.submission.runId, "managed-run.json"), "utf8"));
    expect(binding).toMatchObject({ submissionId: f.submission.id, runId: f.submission.runId, generation: f.submission.generation });
  });
  it("retries a failed initial state write through compiled main while retaining the run and worktree", async () => {
    const f = await fixture("initial", false, true, true); await f.send(f.grant);
    const first = await f.done; expect(first).toMatchObject({ code: 1, stderr: expect.stringContaining("fixture initial state persistence failure") });
    const stateDir = path.join(f.hubDirectory, "runs", f.submission.runId);
    await expect(readFile(path.join(stateDir, "state.json"))).rejects.toMatchObject({ code: "ENOENT" });
    const worktree = path.join(f.submission.input.repoPath, "graphloom", f.submission.runId);
    const before = await lstat(worktree);
    const observed = await observeInitialization(stateDir, f.submission, f.submission.launch!);
    expect(observed).toMatchObject({ continuation: { kind: "automatic", cause: "initialization-failed" } });
    f.driver.inspect = async () => ({ execution: "drained", ownerGone: true, externalStopped: true, observation: observed });
    await f.hub.tick();
    const next = f.hub.inspect(f.submission.id);
    expect(next).toMatchObject({ runId: f.submission.runId, automaticResumes: 1, launch: { mode: "initial", generation: 2, automatic: true } });
    const child = await f.startAgain(); await child.send({ ...f.grant, launchId: next.launch!.id, generation: next.generation, automatic: true });
    const second = await child.done; expect(second.code, second.stderr).toBe(0);
    const state = JSON.parse(await readFile(path.join(stateDir, "state.json"), "utf8"));
    expect(state).toMatchObject({ runId: f.submission.runId, status: "succeeded", worktreePath: worktree });
    expect((await lstat(worktree)).ino).toBe(before.ino);
    expect(JSON.parse(await readFile(path.join(stateDir, "managed-run.json"), "utf8"))).toMatchObject({ generation: 2, launchId: next.launch!.id });
    await expect(readFile(path.join(stateDir, "managed-execution-started.json"))).resolves.toBeDefined();
    f.driver.inspect = async () => ({ execution: "drained", ownerGone: true, externalStopped: true, observation: { protocolVersion: 1, observedAt: new Date().toISOString(), stateRevision: state.stateRevision, progressRevision: 0, status: "succeeded", continuation: { kind: "complete" } } });
    await f.hub.tick(); expect(f.hub.inspect(next.id).state).toBe("succeeded");
  });
  it("runs a graph that works without a repository in a private repository inside the run's state directory", async () => {
    const f = await fixture("initial", false, true, false, undefined, undefined, true); await f.send(f.grant);
    const result = await f.done; expect(result.code, result.stderr).toBe(0);
    const stateDir = path.join(f.hubDirectory, "runs", f.submission.runId);
    const state = JSON.parse(await readFile(path.join(stateDir, "state.json"), "utf8"));
    expect(state).toMatchObject({ runId: f.submission.runId, status: "succeeded", intake: { repoPath: path.join(stateDir, "repository"), pinnedHead: PRIVATE_REPOSITORY_COMMIT }, worktreePath: path.join(stateDir, "repository", "graphloom", f.submission.runId) });
    expect(state.intake.task.repo).toBeUndefined();
    // The launch task has no repository link or base, and the submission's own repository was never touched.
    const launchDirectory = path.dirname(f.submission.input.taskFile);
    expect(await readFile(path.join(launchDirectory, "launch-task.yaml"), "utf8")).not.toMatch(/^(repo|base):/m);
    await expect(lstat(path.join(launchDirectory, "repo"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(path.join(f.directory, "graphloom"))).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("retries a failed initial state write of a graph without a repository, keeping its private repository and worktree", async () => {
    const f = await fixture("initial", false, true, true, undefined, undefined, true); await f.send(f.grant);
    const first = await f.done; expect(first).toMatchObject({ code: 1, stderr: expect.stringContaining("fixture initial state persistence failure") });
    const stateDir = path.join(f.hubDirectory, "runs", f.submission.runId);
    await expect(readFile(path.join(stateDir, "state.json"))).rejects.toMatchObject({ code: "ENOENT" });
    const worktree = path.join(stateDir, "repository", "graphloom", f.submission.runId);
    const before = await lstat(worktree);
    const observed = await observeInitialization(stateDir, f.submission, f.submission.launch!);
    expect(observed).toMatchObject({ continuation: { kind: "automatic", cause: "initialization-failed" } });
    f.driver.inspect = async () => ({ execution: "drained", ownerGone: true, externalStopped: true, observation: observed });
    await f.hub.tick();
    const next = f.hub.inspect(f.submission.id);
    expect(next).toMatchObject({ automaticResumes: 1, launch: { mode: "initial", generation: 2, automatic: true } });
    const child = await f.startAgain(); await child.send({ ...f.grant, launchId: next.launch!.id, generation: next.generation, automatic: true });
    const second = await child.done; expect(second.code, second.stderr).toBe(0);
    const state = JSON.parse(await readFile(path.join(stateDir, "state.json"), "utf8"));
    expect(state).toMatchObject({ status: "succeeded", worktreePath: worktree, intake: { pinnedHead: PRIVATE_REPOSITORY_COMMIT } });
    expect((await lstat(worktree)).ino).toBe(before.ino);
  });
  it("rejects a mismatched generation without invoking execution", async () => {
    const f = await fixture(); await f.send({ ...f.grant, generation: 2 });
    expect(await f.done).toMatchObject({ code: 1, stderr: expect.stringMatching(/does not match/) });
    await expect(readFile(f.marker)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("refuses a matching wire grant whose durable reservation is withdrawn", async () => {
    const f = await fixture(); await f.hub.pause(f.submission.id); await f.send(f.grant);
    expect(await f.done).toMatchObject({ code: 1, stderr: expect.stringMatching(/withdrawn/) });
    await expect(readFile(f.marker)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("exits on SIGTERM before grant without work, and a lost channel before grant only waits", async () => {
    const f = await fixture(); (await f.connect()).close(); await new Promise((resolve) => setTimeout(resolve, 100)); f.child.kill("SIGTERM");
    expect(await f.done).toMatchObject({ code: 1, stderr: expect.stringMatching(/before its start grant/) });
    await expect(readFile(f.marker)).rejects.toMatchObject({ code: "ENOENT" });
    // A hub that connects and goes away before it grants leaves the launch waiting; the next hub grants it.
    const g = await fixture(); const first = await g.connect(); first.close();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(g.child.exitCode).toBeNull(); await expect(readFile(g.marker)).rejects.toMatchObject({ code: "ENOENT" });
    await g.send(g.grant); const result = await g.done; expect(result.code, result.stderr).toBe(0);
  });
  it("ignores a duplicate grant, and drops a connection that sends an oversized or unauthenticated frame, without work", async () => {
    const f = await fixture(); const socket = (await connectToLaunch(f.hubDirectory, f.submission.id)).channel; socket.close();
    const launch = JSON.parse(await readFile(f.snapshotFile, "utf8")).submissions[f.submission.id].launch;
    // Oversized frame after a valid hello: that connection is dropped; the launch still waits.
    const raw = net.createConnection(launch.unit.socket);
    await new Promise<void>((resolve) => raw.once("connect", resolve));
    raw.write(`${JSON.stringify({ protocolVersion: CONTROL_PROTOCOL, type: "hello", launchId: launch.id, secret: launch.unit.secret })}\n`);
    raw.write("x".repeat(20000));
    raw.resume();
    await new Promise<void>((resolve) => raw.once("close", () => resolve()));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(f.child.exitCode).toBeNull(); await expect(readFile(f.marker)).rejects.toMatchObject({ code: "ENOENT" });
    const control = await f.connect();
    await control.send(f.grant); await control.send(f.grant).catch(() => undefined);
    const result = await f.done; expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(await readFile(f.marker, "utf8")).grant).toMatchObject({ launchId: f.grant.launchId });
  });
  it("refuses a hello with the wrong secret or launch, and gives a second hub connection a status frame", async () => {
    const f = await fixture();
    await expect(f.connect({ secret: "0".repeat(64), retry: false })).rejects.toThrow(/refused|secret|ENOENT|ECONNREFUSED/);
    const first = await f.connect();
    expect(first.channel.status).toMatchObject({ type: "status", protocolVersion: 2, launchId: f.grant.launchId, granted: false, created: false, settled: false });
    // A second hub connects while the first is still attached: it is told where the launch stands.
    const second = await f.connect();
    expect(second.channel.status).toMatchObject({ type: "status", launchId: f.grant.launchId, granted: false });
    await first.send(f.grant);
    const third = await eventuallyValue(async () => { const c = await f.connect({ retry: false }); if (!(c.channel.status as unknown as { granted: boolean }).granted) { c.close(); throw new Error("not granted yet"); } return c; });
    expect(third.channel.status).toMatchObject({ granted: true });
    const result = await f.done; expect(result.code, result.stderr).toBe(0);
  });
  it("sends created and settled frames to every connected hub, and a grant needs no deadline of the hub's", async () => {
    const f = await fixture("initial", true);
    const control = await f.connect();
    // The bootstrap waits for its grant; one that comes late is still honoured.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(f.child.exitCode).toBeNull();
    await control.send(f.grant);
    const created = await control.receive("created"); expect(created).toMatchObject({ runId: f.grant.runId, launchId: f.grant.launchId });
    await eventually(async () => expect(await readFile(f.active, "utf8")).toBe("active"));
    f.child.kill("SIGTERM");
    await f.done;
  });
  it("maps a reconciliation reservation to the reconciliation-only CLI path", async () => {
    const f = await fixture("reconcile"); await f.send(f.grant); const result = await f.done;
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(await readFile(f.marker, "utf8")).argv).toEqual(["__hub-reconcile", path.join(f.hubDirectory, "runs", f.submission.runId)]);
  });
  it("refuses any operator remedy attached to an automatic continuation", async () => {
    const f = await fixture("resume"); const snapshot = JSON.parse(await readFile(f.snapshotFile, "utf8"));
    snapshot.submissions[f.submission.id].launch.automatic = true;
    snapshot.submissions[f.submission.id].launch.command = { id: "unsafe", kind: "resume", acceptedAt: new Date().toISOString(), remedy: { reconciled: true } };
    await replaceFile(f.snapshotFile, JSON.stringify(snapshot)); await f.send({ ...f.grant, automatic: true });
    expect(await f.done).toMatchObject({ code: 1, stderr: expect.stringMatching(/operator remedies/) });
    await expect(readFile(f.marker)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("preserves a planned interruption when SIGTERM is delivered, or when only the durable record carries the stop", async () => {
    for (const kind of ["signal", "poll"]) {
      const f = await fixture("initial", true, false, false, undefined, undefined, false, { GRAPHLOOM_LAUNCH_STOP_POLL_MS: "50" }); await f.send(f.grant);
      await eventually(async () => expect(await readFile(f.active, "utf8")).toBe("active"));
      // No hub is connected when the stop is recorded.
      f.disconnect();
      await f.hub.close({ graceMs: 0 });
      const stored = JSON.parse(await readFile(f.snapshotFile, "utf8")) as { submissions: Record<string, HubSubmission> };
      const stopId = stored.submissions[f.submission.id]!.launch!.stopCommandId;
      expect(stopId).toBeDefined();
      if (kind === "signal") f.child.kill("SIGTERM");
      const result = await f.done; expect(result.code, result.stderr).toBe(0);
      const state = JSON.parse(await readFile(path.join(f.hubDirectory, "runs", f.submission.runId, "state.json"), "utf8"));
      expect(state.managedContinuation).toMatchObject({ cause: "service-interruption", interruptionCommandId: stopId });
      expect(state.status).toBe("stopped");
    }
  });
  it("keeps running when the control channel closes: losing a hub never stops a run", async () => {
    const f = await fixture("initial", true); await f.send(f.grant);
    await eventually(async () => expect(await readFile(f.active, "utf8")).toBe("active"));
    f.disconnect();
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(f.child.exitCode).toBeNull(); expect(f.child.signalCode).toBeNull();
    // The next hub connects and is told the launch is granted and created.
    const next = await f.connect();
    expect(next.channel.status).toMatchObject({ granted: true, created: true, settled: false });
  });
});

describe("a launch's log bound (docs/design-hub-run-separation.md §3.3)", () => {
  it("stops appending at 1 MiB, notes the cut once, and a write to a broken pipe never throws", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "graphloom-logbound-")); folders.push(directory);
    const script = path.join(directory, "log.mjs");
    await writeFile(script, `import { boundLaunchLogs } from ${JSON.stringify(pathToFileURL(path.join(root, "apps/graphloom/dist/hub-managed.js")).href)};\nboundLaunchLogs();\nconst chunk = 'x'.repeat(64 * 1024) + '\\n';\nfor (let i = 0; i < 24; i++) process.stderr.write(chunk);\nprocess.stderr.write('after the cut\\n');\nprocess.stdout.write('stdout line\\n');\n`);
    const out = path.join(directory, "out.log"); const err = path.join(directory, "err.log");
    const { open } = await import("node:fs/promises");
    const [outFile, errFile] = [await open(out, "a"), await open(err, "a")];
    const child = spawn(process.execPath, [script], { stdio: ["ignore", outFile.fd, errFile.fd] });
    const code = await new Promise<number | null>((resolve) => child.once("close", resolve));
    await outFile.close(); await errFile.close();
    expect(code).toBe(0);
    const text = await readFile(err, "utf8");
    expect(Buffer.byteLength(text)).toBeLessThan(1024 * 1024 + 200);
    expect(text).toContain(`graphloom: log cut at ${1024 * 1024} bytes`);
    expect(text.match(/log cut at/g)).toHaveLength(1);
    expect(text).not.toContain("after the cut");
    expect(await readFile(out, "utf8")).toBe("stdout line\n");
    // EPIPE tolerance: the reader of a pipe goes away; the writer neither throws nor exits non-zero.
    const epipe = path.join(directory, "epipe.mjs");
    await writeFile(epipe, `import { boundLaunchLogs } from ${JSON.stringify(pathToFileURL(path.join(root, "apps/graphloom/dist/hub-managed.js")).href)};\nboundLaunchLogs();\nawait new Promise(r => setTimeout(r, 300));\nfor (let i = 0; i < 50; i++) { process.stderr.write('line ' + i + '\\n'); await new Promise(r => setTimeout(r, 5)); }\nprocess.stdout.write('survived\\n');\n`);
    const writer = spawn(process.execPath, [epipe], { stdio: ["ignore", "pipe", "pipe"] });
    writer.stderr!.destroy();
    let survived = ""; writer.stdout!.on("data", (chunk: Buffer) => { survived += chunk.toString(); });
    const writerCode = await new Promise<number | null>((resolve) => writer.once("close", resolve));
    expect(writerCode).toBe(0); expect(survived).toBe("survived\n");
  });
  it("is exported with a configurable bound for fake streams", () => {
    const written: string[] = [];
    const stream = { write: (chunk: unknown) => { written.push(Buffer.from(chunk as Buffer).toString()); return true; }, on: () => stream } as unknown as NodeJS.WriteStream;
    boundLaunchLogs(10, [{ stream, fd: -1 }]);
    stream.write("123456\n"); stream.write("abcdefgh\n"); stream.write("more\n");
    expect(written.join("")).toBe("123456\nabc\ngraphloom: log cut at 10 bytes\n");
  });
});

describe("a managed launch's report of its own end (docs/design-run-hub.md §6.1)", () => {
  const approve = (id: string): HubLaunch["command"] => ({ id, kind: "resume", acceptedAt: new Date().toISOString(), remedy: { approve: "not-an-approval", inputs: { ruling: "yes" } } });
  it("reports a refused remedy with its structured cause, and the hub blocks on it with the reason", async () => {
    const reason = 'graph hello declares no approval "not-an-approval"; it declares ruling';
    const f = await fixture("resume", false, false, false, `throw new RequestRefusedError(${JSON.stringify(reason)}, "invalid-remedy");`, approve("cmd-wrong"));
    await f.send(f.grant);
    const result = await f.done; expect(result.code).toBe(1);
    // The log starts with what the launch runs and ends with how it ended.
    const lines = result.stderr.trim().split("\n");
    expect(lines[0]).toBe(`graphloom: run ${f.submission.runId} resuming (launch ${f.grant.launchId}, generation 1): --approve not-an-approval --input ruling=yes`);
    expect(lines).toContain(`graphloom: run ${f.submission.runId} refused: ${reason} (final)`);
    const report = await readLaunchReport(f.hubDirectory, f.submission.id, { id: f.grant.launchId, generation: 1 });
    expect(report).toMatchObject({ outcome: "refused", refusal: { cause: "invalid-remedy", reason }, command: { id: "cmd-wrong", applied: false } });
    f.driver.inspect = async () => ({ execution: "drained", ownerGone: true, externalStopped: true, ...(report ? { report } : {}) });
    await f.hub.tick();
    expect(f.hub.inspect(f.submission.id)).toMatchObject({ state: "blocked", blocker: `launch refused: ${reason}` });
  });
  it("reports any other failure as an error, and a resume the run never applied as not applied", async () => {
    const f = await fixture("resume", false, false, false, "await context.grant.verify();", approve("cmd-held"));
    // The pause lands as the launch starts (written beside the live hub, which keeps the fixture's command on the launch).
    const stored = JSON.parse(await readFile(f.snapshotFile, "utf8")); stored.submissions[f.submission.id].desiredAction = "hold"; await replaceFile(f.snapshotFile, JSON.stringify(stored));
    await f.send(f.grant);
    const result = await f.done; expect(result).toMatchObject({ code: 1, stderr: expect.stringContaining(`graphloom: run ${f.submission.runId} error: managed launch grant is absent, stale, or withdrawn`) });
    const report = await readLaunchReport(f.hubDirectory, f.submission.id, { id: f.grant.launchId, generation: 1 });
    expect(report).toMatchObject({ outcome: "error", error: "managed launch grant is absent, stale, or withdrawn", command: { id: "cmd-held", applied: false } });
    expect(report).not.toHaveProperty("refusal");
    // A report for another launch is not this one's.
    expect(await readLaunchReport(f.hubDirectory, f.submission.id, { id: f.grant.launchId, generation: 2 })).toBeUndefined();
  });
  it("classifies refusals by error type, never by message text", () => {
    expect(refusalOf(new RequestRefusedError("no scenario named \"x\"", "invalid-scenario"))).toEqual({ cause: "invalid-scenario", reason: "no scenario named \"x\"" });
    expect(refusalOf(new IntakeError("task.yaml must declare graph and request"))).toMatchObject({ cause: "invalid-task" });
    expect(refusalOf(new UpgradeRefusedError("older release"))).toMatchObject({ cause: "upgrade-refused" });
    expect(refusalOf(new Error("no scenario named \"x\"; this bundle declares: happy"))).toBeUndefined();
  });
});

describe("managed operator remedy argv", () => {
  it("roundtrips explicit values without shell interpretation", () => {
    const remedy = { approve: "decision", inputs: { command: "$(literal) `text`" } };
    expect(parseRemedy(["resume", "run", ...remedyArgs(remedy)])).toEqual(remedy);
    expect(remedyArgs(undefined)).toEqual([]);
  });

  it("carries the operator's answer to the resume as --answer and --text, the text verbatim (core §19)", () => {
    const remedy = { answer: "grain", text: "Per row.\nNot $(per batch) `ever`." };
    expect(remedyArgs(remedy)).toEqual(["--answer", "grain", "--text", "Per row.\nNot $(per batch) `ever`."]);
    expect(parseRemedy(["resume", "run", ...remedyArgs(remedy)])).toEqual(remedy);
    expect(parseRemedy(["resume", "run", "--decline", "grain", "--reason", "not now"])).toEqual({ decline: "grain", reason: "not now" });
  });

  it("carries the operator's recheck to the resume as --recheck (core §6, re-running a check)", () => {
    const remedy = { recheck: "final-checks" };
    expect(remedyArgs(remedy)).toEqual(["--recheck", "final-checks"]);
    expect(parseRemedy(["resume", "run", ...remedyArgs(remedy)])).toEqual(remedy);
    expect(() => parseRemedy(["resume", "run", "--recheck"])).toThrow(/--recheck needs a value/);
  });

  it("carries the operator's toolchain moves to the resume as --toolchain flags (docs/design-toolchains.md)", () => {
    const remedy = { toolchains: { go: "1.27.4", node: "24.22.3" } };
    expect(remedyArgs(remedy)).toEqual(["--toolchain", "go=1.27.4", "--toolchain", "node=24.22.3"]);
    expect(parseRemedy(["resume", "run", ...remedyArgs(remedy)])).toEqual(remedy);
    expect(() => parseRemedy(["resume", "run", "--toolchain", "go=../../bin"])).toThrow(/not an exact version/);
  });
});

describe("the launch's last log line", () => {
  it("names the run's stop reason, the blocker when it says more, and whether a resume runs the graph again", () => {
    expect(launchEndLine({ runId: "r-1", status: "stopped", stopReason: "environment check go-version failed:\n  go: not found", blocker: "Fetch cannot build without go", stopRetryable: false }))
      .toBe("graphloom: run r-1 stopped: environment check go-version failed: go: not found; blocker: Fetch cannot build without go (final)");
    expect(launchEndLine({ runId: "r-1", status: "stopped", stopReason: "quota", blocker: "quota", stopRetryable: true })).toBe("graphloom: run r-1 stopped: quota (retryable)");
    expect(launchEndLine({ runId: "r-1", status: "succeeded" })).toBe("graphloom: run r-1 succeeded");
    expect(launchEndLine({ runId: "r-1", status: "succeeded", outcome: { label: "skipped", summary: "skipped (nothing delivered): acme/app#40 is closed" } })).toBe("graphloom: run r-1 succeeded (skipped): skipped (nothing delivered): acme/app#40 is closed");
  });
});
