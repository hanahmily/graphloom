// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Docker-confined jobs' memory (docs/design-run-hub.md §6.2): each container gets
 * `--memory` and an equal `--memory-swap`, the runner config's `docker.maxMemory`
 * caps them, and a container the kernel OOM-killed is a recognised failure. A stub
 * `docker` on PATH stands in for the daemon; nothing here starts a container.
 */
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DockerConfinement, JobSpec } from "@graphloom/sdk";
import { containerMemory, dockerRunArgs, dockerSizeBytes, withDockerConfinement } from "./sandbox-docker.js";
import type { JobContext, JobEvidenceItem, Runner } from "./types.js";

/** The built wrapper: the package's test script builds before it runs vitest. */
const WRAPPER = fileURLToPath(new URL("../dist/sandbox-docker-run.js", import.meta.url));
const IMAGE = "golang@sha256:" + "a".repeat(64);
const temporary: string[] = [];
afterEach(async () => { vi.unstubAllEnvs(); for (const dir of temporary.splice(0)) await rm(dir, { recursive: true, force: true }); });

function confinement(memory = "8g"): DockerConfinement {
  return { kind: "docker", image: IMAGE, cpus: 2, memory, pids: 128, tmp: "64m", wallClockMs: 60_000, writable: ["."], readOnly: [], env: {} };
}

/** A stub docker: `run` records its arguments and exits with $STUB_RUN_EXIT; `inspect` says $STUB_OOM. */
async function stubDocker(runExit: number, oomKilled: boolean) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gl-docker-memory-"));
  temporary.push(dir);
  await writeFile(path.join(dir, "docker"), `#!/bin/sh
printf '%s\\n' "$*" >> "${dir}/calls"
case "$1" in
  run) exit ${runExit} ;;
  inspect) echo ${oomKilled ? "true" : "false"} exited; exit 0 ;;
  info) echo '[]'; exit 0 ;;
  *) exit 0 ;;
esac
`);
  await chmod(path.join(dir, "docker"), 0o755);
  vi.stubEnv("PATH", `${dir}:${process.env.PATH ?? ""}`);
  const work = path.join(dir, "work");
  await mkdir(work);
  return { dir, work, calls: async () => (await readFile(path.join(dir, "calls"), "utf8")).trim().split("\n") };
}

/** Runs each rewritten command (the wrapper) as the command executor would, and reports like it. */
const commandRunner: Runner = {
  async runJob(job, ctx) {
    const commands = (job.input as { commands: Array<{ id: string; argv: string[] }> }).commands;
    const evidence: JobEvidenceItem[] = [];
    const failures: string[] = [];
    for (const command of commands) {
      const [node, , spec] = command.argv;
      const run = spawnSync(node!, [WRAPPER, spec!], { encoding: "utf8", env: process.env });
      evidence.push({ kind: "command", payload: { command: { id: command.id, argv: command.argv, exitCode: run.status, stderrTail: run.stderr } } });
      if (run.status !== 0) failures.push(`${command.id} exited ${run.status}`);
    }
    return { status: "ok", summary: failures.length ? failures.join("; ") : `${commands.length} command(s) succeeded`, runId: ctx.runId, operationId: ctx.operationId, generation: ctx.generation, evidence };
  },
};

function job(memory: string): JobSpec {
  return { stageId: "check", kind: "command", purpose: "check", instruction: "run the tests", readOnly: true, input: { commands: [{ id: "test", argv: ["go", "test", "./..."] }] }, confinement: confinement(memory) };
}
function context(dir: string, work: string): JobContext {
  return { runId: "run-memory", operationId: `op-${Math.random().toString(36).slice(2, 8)}`, generation: 1, worktreePath: work, artifactDir: path.join(dir, "artifacts") };
}

describe("docker-confined jobs' memory", () => {
  it("passes --memory with an equal --memory-swap, without --rm, and caps it at the runner's ceiling", () => {
    const args = dockerRunArgs(confinement("8g"), { runId: "r", operationId: "o", name: "n", cwd: "/w", writable: [], readOnly: [], argv: ["true"], uid: 1, gid: 1 });
    expect(args.join(" ")).toContain("--memory 8g --memory-swap 8g");
    expect(args).not.toContain("--rm");
    expect(containerMemory("8g", { maxMemory: "6g" })).toEqual({ memory: "6g", capped: true });
    expect(containerMemory("4g", { maxMemory: "6g" })).toEqual({ memory: "4g", capped: false });
    expect(containerMemory("8g")).toEqual({ memory: "8g", capped: false });
    expect(dockerSizeBytes("512m")).toBe(512 * 1024 ** 2);
    expect(() => withDockerConfinement(commandRunner, { maxMemory: "lots" })).toThrow(/docker size/);
  });

  it("reports a container the kernel OOM-killed at its memory limit as that, and removes it", async () => {
    const stub = await stubDocker(137, true);
    const runner = withDockerConfinement(commandRunner, { maxMemory: "6g" });
    const result = await runner.runJob(job("8g"), context(stub.dir, stub.work));
    expect(result.summary).toBe("test exited 137; test: the container was killed at its memory limit (--memory 6g, the runner config's docker.maxMemory in place of the declared 8g; exit 137, OOMKilled)");
    const command = (result.evidence![0]!.payload as { command: { argv: string[]; stderrTail: string; sandbox: Record<string, unknown> } }).command;
    expect(command.argv).toEqual(["go", "test", "./..."]);
    expect(command.sandbox).toMatchObject({ kind: "docker", image: IMAGE, memory: "6g", declaredMemory: "8g", oomKilled: true, oomBasis: "docker" });
    expect(command.stderrTail).toContain("was killed at its memory limit (--memory 6g; OOMKilled)");
    const calls = await stub.calls();
    const run = calls.find((call) => call.startsWith("run "))!;
    expect(run).toContain("--memory 6g --memory-swap 6g");
    expect(run).not.toContain("--rm");
    expect(calls).toContainEqual(expect.stringMatching(/^inspect --format \{\{\.State\.OOMKilled\}\} \{\{\.State\.Status\}\} graphloom-run-memory-/));
    expect(calls).toContainEqual(expect.stringMatching(/^rm -f -v graphloom-run-memory-/));
  });

  it("infers a memory kill from exit 137 when Docker did not record OOMKilled (#371), and leaves a job under the ceiling as it is", async () => {
    const stub = await stubDocker(137, false);
    const result = await withDockerConfinement(commandRunner, { maxMemory: "6g" }).runJob(job("4g"), context(stub.dir, stub.work));
    expect(result.summary).toBe("test exited 137; test: the container was killed at its memory limit (--memory 4g; inferred: exit 137 with a memory limit and no stop requested; Docker did not record OOMKilled)");
    const command = (result.evidence![0]!.payload as { command: { stderrTail: string; sandbox: Record<string, unknown> } }).command;
    expect(command.sandbox).toMatchObject({ kind: "docker", image: IMAGE, memory: "4g", oomKilled: true, oomBasis: "inferred-exit-137" });
    expect(command.sandbox).not.toHaveProperty("declaredMemory");
    expect(command.stderrTail).toContain("(--memory 4g; inferred: exit 137 with a memory limit and no stop requested; Docker did not record OOMKilled)");
    expect((await stub.calls()).find((call) => call.startsWith("run "))).toContain("--memory 4g --memory-swap 4g");
  });
});

/** A stub whose `inspect` says `false exited` for its first `falseReads` calls and `true exited` after (never true if `Infinity`). */
async function lateOomDocker(runExit: number, falseReads: number) {
  const stub = await stubDocker(runExit, false);
  await writeFile(path.join(stub.dir, "docker"), `#!/bin/sh
printf '%s\\n' "$*" >> "${stub.dir}/calls"
case "$1" in
  run) exit ${runExit} ;;
  inspect)
    n=$(grep -c '^inspect ' "${stub.dir}/calls")
    if [ "$n" -le ${Number.isFinite(falseReads) ? falseReads : 1_000_000} ]; then echo "false exited"; else echo "true exited"; fi
    exit 0 ;;
  *) exit 0 ;;
esac
`);
  return { ...stub, inspects: async () => (await stub.calls()).filter((call) => call.startsWith("inspect ")).length };
}

describe("the wrapper reads the OOM flag after an exit 137", () => {
  it("re-reads it until the daemon has set it, when the first reads say false", async () => {
    const stub = await lateOomDocker(137, 3);
    const result = await withDockerConfinement(commandRunner, { maxMemory: "6g" }).runJob(job("4g"), context(stub.dir, stub.work));
    expect(result.summary).toContain("test: the container was killed at its memory limit");
    const sandbox = (result.evidence![0]!.payload as { command: { sandbox: Record<string, unknown> } }).command.sandbox;
    expect(sandbox).toMatchObject({ oomKilled: true });
    expect(await stub.inspects()).toBe(4);
    expect(await stub.calls()).toContainEqual(expect.stringMatching(/^rm -f -v graphloom-run-memory-/));
  });

  it("gives up within its bound when the flag is never set, and reports the kill as inferred", async () => {
    const stub = await lateOomDocker(137, Infinity);
    const started = Date.now();
    const result = await withDockerConfinement(commandRunner, { maxMemory: "6g" }).runJob(job("4g"), context(stub.dir, stub.work));
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result.summary).toContain("test: the container was killed at its memory limit (--memory 4g; inferred:");
    const sandbox = (result.evidence![0]!.payload as { command: { sandbox: Record<string, unknown> } }).command.sandbox;
    expect(sandbox).toMatchObject({ oomKilled: true, oomBasis: "inferred-exit-137" });
    expect(await stub.inspects()).toBe(5);
    expect(await stub.calls()).toContainEqual(expect.stringMatching(/^rm -f -v graphloom-run-memory-/));
  });

  it("does not inspect at all after an exit other than 137", async () => {
    const stub = await lateOomDocker(1, 0);
    const result = await withDockerConfinement(commandRunner, { maxMemory: "6g" }).runJob(job("4g"), context(stub.dir, stub.work));
    expect(result.summary).toBe("test exited 1");
    expect(await stub.inspects()).toBe(0);
    expect((result.evidence![0]!.payload as { command: { sandbox: Record<string, unknown> } }).command.sandbox).not.toHaveProperty("oomKilled");
  });
});

/** Runs the built wrapper on a spec of its own, against the stub docker on PATH. */
async function runWrapper(dir: string, spec: Record<string, unknown>) {
  const file = path.join(dir, "spec.json");
  await writeFile(file, JSON.stringify({ name: "graphloom-wrapper-test", guards: [], args: ["run", "--name", "graphloom-wrapper-test", IMAGE], ...spec }));
  const run = spawnSync(process.execPath, [WRAPPER, file], { encoding: "utf8", env: process.env, timeout: 30_000 });
  let end: unknown;
  try { end = JSON.parse(await readFile(`${file}.end.json`, "utf8")); } catch { end = undefined; }
  return { status: run.status, stderr: run.stderr, end };
}

describe("what the wrapper does not call a memory kill", () => {
  it("leaves the exit 137 of a container with no memory limit as it is", async () => {
    const stub = await stubDocker(137, false);
    const { status, stderr, end } = await runWrapper(stub.dir, { wallClockMs: 60_000 });
    expect(status).toBe(137);
    expect(end).toEqual({ exitCode: 137, oomKilled: false });
    expect(stderr).not.toContain("memory limit");
  });

  it("reports a container it ended at its wall clock as that (124), not as a memory kill", async () => {
    const stub = await stubDocker(137, false);
    await writeFile(path.join(stub.dir, "docker"), `#!/bin/sh
printf '%s\\n' "$*" >> "${stub.dir}/calls"
case "$1" in
  run) sleep 30 & echo $! > "${stub.dir}/sleeper"; wait; exit 137 ;;
  kill) kill "$(cat "${stub.dir}/sleeper")"; exit 0 ;;
  inspect) echo "false exited"; exit 0 ;;
  *) exit 0 ;;
esac
`);
    const { status, stderr, end } = await runWrapper(stub.dir, { wallClockMs: 300, memory: "16m" });
    expect(status).toBe(124);
    expect(stderr).toContain("exceeded its wall clock");
    expect(stderr).not.toContain("memory limit");
    expect(end).toBeUndefined();
  });

  it("reports a container it stopped on a signal as that (143), not as a memory kill", async () => {
    const stub = await stubDocker(137, false);
    await writeFile(path.join(stub.dir, "docker"), `#!/bin/sh
printf '%s\\n' "$*" >> "${stub.dir}/calls"
case "$1" in
  run) sleep 30 & echo $! > "${stub.dir}/sleeper"; wait; exit 137 ;;
  kill) kill "$(cat "${stub.dir}/sleeper")"; exit 0 ;;
  *) exit 0 ;;
esac
`);
    const file = path.join(stub.dir, "spec.json");
    await writeFile(file, JSON.stringify({ name: "graphloom-wrapper-test", guards: [], wallClockMs: 60_000, memory: "16m", args: ["run", IMAGE] }));
    const { spawn } = await import("node:child_process");
    const child = spawn(process.execPath, [WRAPPER, file], { env: process.env, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    await vi.waitFor(async () => expect((await readFile(path.join(stub.dir, "calls"), "utf8"))).toContain("run "), { timeout: 10_000 });
    child.kill("SIGTERM");
    const status = await new Promise<number | null>((resolve) => child.once("exit", resolve));
    expect(status).toBe(143);
    expect(stderr).not.toContain("memory limit");
    await expect(readFile(`${file}.end.json`, "utf8")).rejects.toThrow();
    expect(await readFile(path.join(stub.dir, "calls"), "utf8")).toMatch(/^kill graphloom-wrapper-test$/m);
  });
});
