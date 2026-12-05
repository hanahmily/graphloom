// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { createScriptedRunner } from "@graphloom/runner";
import { createController, IntakeError, intakeTask, parseTaskYaml, readTaskIntake } from "./index.js";
import { resolveRunBase } from "./run-base.js";

const execFileAsync = promisify(execFile);

const temps: string[] = [];
afterEach(async () => {
  while (temps.length > 0) await rm(temps.pop()!, { recursive: true, force: true });
});

const git = async (cwd: string, ...args: string[]) => (await execFileAsync("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", ...args], { cwd })).stdout.trim();

async function commit(repo: string, file: string, text: string): Promise<string> {
  await writeFile(path.join(repo, file), text);
  await git(repo, "add", ".");
  await git(repo, "commit", "-q", "-m", file);
  return git(repo, "rev-parse", "HEAD");
}

/**
 * An upstream repository (the "remote", a plain local directory), a clone of it, and one more commit upstream the
 * clone has not fetched: the clone's local `main` is one commit behind, as a loop's clone was.
 */
async function makeClone() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gl-run-base-"));
  temps.push(dir);
  const upstream = path.join(dir, "upstream");
  await mkdir(upstream);
  await git(upstream, "init", "-q", "-b", "main");
  const first = await commit(upstream, "a.txt", "one\n");
  const clone = path.join(dir, "clone");
  await git(dir, "clone", "-q", upstream, clone);
  const second = await commit(upstream, "b.txt", "two\n");
  return { dir, upstream, clone, first, second };
}

const PLUGIN = `
export function createGraph() {
  return { describe() { return { graphId: "based", version: "1.0.0", stages: [{ id: "s", name: "S", requirementIds: ["r"] }], requirements: [{ id: "r", statement: "r", evidenceSchema: "x-v1" }], defaultValidators: [{ requirementId: "r", validatorId: "v", version: "1" }] }; },
    advance() { return { action: { type: "stop", stop: { reason: "done", blocker: "stop" } }, reason: "stop" }; } };
}
export function validatorById() { return undefined; }
`;

async function writeTask(dir: string, repo: string, extra = ""): Promise<string> {
  const bundle = path.join(dir, "plugins", "based");
  await mkdir(path.join(bundle, "dist"), { recursive: true });
  await writeFile(path.join(bundle, "dist", "index.js"), PLUGIN);
  await writeFile(path.join(bundle, "graphloom.manifest.json"), JSON.stringify({ graphId: "based", version: "1.0.0", sdkProtocol: 1, entryPoints: { createGraph: "./dist/index.js" } }));
  const taskPath = path.join(dir, "task.yaml");
  await writeFile(taskPath, `graph: based\nrepo: ${path.relative(dir, repo)}\n${extra}request: "Go."\n`);
  return taskPath;
}

describe("a run's base (docs/design-run-hub.md §3.5)", () => {
  it("remote: fetches the remote's default branch and pins its head, leaving the clone's branches and working tree alone", async () => {
    const env = await makeClone();
    const statusBefore = await git(env.clone, "status", "--porcelain=v1", "--branch");
    const at = new Date("2026-12-05T10:00:00.000Z");
    const base = await resolveRunBase(env.clone, "remote", { now: () => at });
    expect(base).toEqual({ source: "remote", commit: env.second, remote: "origin", branch: "main", fetchedAt: at.toISOString() });
    // The local branch and the working tree are as they were; only the remote-tracking ref moved.
    expect(await git(env.clone, "rev-parse", "main")).toBe(env.first);
    expect(await git(env.clone, "rev-parse", "HEAD")).toBe(env.first);
    expect(await git(env.clone, "rev-parse", "refs/remotes/origin/main")).toBe(env.second);
    await expect(readFile(path.join(env.clone, "b.txt"), "utf8")).rejects.toThrow();
    expect((await git(env.clone, "status", "--porcelain=v1", "--branch")).split("\n").slice(1)).toEqual(statusBefore.split("\n").slice(1));
  });

  it("local: the clone's checked-out HEAD, and no fetch", async () => {
    const env = await makeClone();
    expect(await resolveRunBase(env.clone, "local")).toEqual({ source: "local", commit: env.first });
    expect(await git(env.clone, "rev-parse", "refs/remotes/origin/main")).toBe(env.first);
  });

  it("refuses when the fetch fails, naming the remote and git's error, and never falls back to the local branch", async () => {
    const env = await makeClone();
    await rm(env.upstream, { recursive: true, force: true });
    const attempt = resolveRunBase(env.clone, "remote");
    await expect(attempt).rejects.toThrow(IntakeError);
    await expect(attempt).rejects.toThrow(/cannot fetch main from remote origin of .*clone, so the run would start from a stale local branch: .*baseSource: local/);
  });

  it("starts a repository with no remote from its HEAD and says so", async () => {
    const env = await makeClone();
    await git(env.upstream, "checkout", "-q", "main");
    const base = await resolveRunBase(env.upstream, "remote");
    expect(base).toEqual({ source: "local", commit: env.second, note: "the repository has no remote, so the run starts from its checked-out HEAD" });
  });

  it("asks the remote for its default branch when the clone does not record one, and follows the branch's upstream remote", async () => {
    const env = await makeClone();
    // A second remote the checked-out branch tracks, whose HEAD the clone has never recorded.
    await git(env.clone, "remote", "rename", "origin", "upstream");
    await git(env.clone, "remote", "add", "origin", path.join(env.dir, "nowhere"));
    await execFileAsync("git", ["symbolic-ref", "--delete", "refs/remotes/upstream/HEAD"], { cwd: env.clone }).catch(() => undefined);
    await git(env.clone, "branch", "--set-upstream-to=upstream/main", "main");
    const base = await resolveRunBase(env.clone, "remote");
    expect(base).toMatchObject({ source: "remote", remote: "upstream", branch: "main", commit: env.second });
  });

  it("task.yaml: baseSource is remote or local, and is refused beside base:", () => {
    expect(parseTaskYaml("graph: g\nrepo: r\nbaseSource: remote\nrequest: go\n").baseSource).toBe("remote");
    expect(parseTaskYaml("graph: g\nrepo: r\nbaseSource: 'local'\nrequest: go\n").baseSource).toBe("local");
    expect(parseTaskYaml("graph: g\nrepo: r\nrequest: go\n").baseSource).toBeUndefined();
    expect(() => parseTaskYaml("graph: g\nrepo: r\nbaseSource: origin\nrequest: go\n")).toThrow("baseSource must be remote or local");
    expect(() => parseTaskYaml("graph: g\nrepo: r\nbase: abc123\nbaseSource: remote\nrequest: go\n")).toThrow(/remove one of them/);
  });

  it("intake: the caller's default applies to a task that names neither, the task's baseSource wins, and the pin records the base", async () => {
    const env = await makeClone();
    const plain = await writeTask(env.dir, env.clone);
    // `graphloom run`'s default: the clone's HEAD.
    const local = await intakeTask(plain);
    expect(local.pinnedHead).toBe(env.first);
    expect(local.base).toEqual({ source: "local", commit: env.first });
    // A hub submission's default: the remote's head.
    const remote = await readTaskIntake(plain, { defaultBaseSource: "remote" });
    expect(remote.repository).toMatchObject({ mode: "git", pinnedHead: env.second, base: { source: "remote", remote: "origin", branch: "main", commit: env.second } });
    // The task's own choice wins over the caller's.
    const optedOut = await writeTask(env.dir, env.clone, "baseSource: local\n");
    expect((await readTaskIntake(optedOut, { defaultBaseSource: "remote" })).repository).toMatchObject({ pinnedHead: env.first, base: { source: "local" } });
    const based = await writeTask(env.dir, env.clone, `base: ${env.first}\n`);
    expect((await intakeTask(based, { defaultBaseSource: "remote" })).base).toEqual({ source: "task", commit: env.first, requested: env.first });
  });

  it("records the base a caller resolved before the task pinned it (a hub launch), only for the commit intake pinned", async () => {
    const env = await makeClone();
    const taskPath = await writeTask(env.dir, env.clone, `base: ${env.second}\n`);
    await git(env.clone, "fetch", "-q", "origin");
    const recorded = { source: "remote" as const, commit: env.second, remote: "origin", branch: "main", fetchedAt: "2026-12-05T10:00:00.000Z" };
    const controller = createController();
    const report = await controller.run({ taskPath, runner: createScriptedRunner({ jobs: [] }), stateRoot: path.join(env.dir, "state"), base: recorded });
    expect((await controller.inspect(report.stateDir, { stateRoot: path.join(env.dir, "state") })).base).toEqual(recorded);
    await expect(controller.run({ taskPath, runner: createScriptedRunner({ jobs: [] }), stateRoot: path.join(env.dir, "state"), base: { ...recorded, commit: env.first } }))
      .rejects.toThrow(`the recorded base ${env.first} is not the commit the task pins (${env.second})`);
  });
});
