// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createScriptedGraph, dispatch, stop, validate, type GraphDefinition } from "@graphloom/sdk";
import { createScriptedRunner, type Runner } from "@graphloom/runner";
import { createController, deleteManagedRun, loadRunState, saveRunState } from "./index.js";
import { liveCandidateDigest } from "./admit.js";
import { HELLO_VERSION } from "./testing/hello-version.js";

const execFileAsync = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const helloBundle = path.join(path.resolve(here, "../../.."), "examples/plugins/hello");

const definition: GraphDefinition = {
  graphId: "hello",
  version: HELLO_VERSION,
  stages: [
    { id: "write", name: "Write", requirementIds: ["greeting-bytes"] },
    { id: "review", name: "Review", requirementIds: ["independent-review"] },
  ],
  requirements: [
    {
      id: "greeting-bytes",
      statement:
        "GREETING.txt contains exactly the UTF-8 bytes Hello, GraphLoom!\\n and is the only changed path in the workspace (excluding Git metadata).",
      evidenceSchema: "workspace-bytes-v1",
    },
    {
      id: "independent-review",
      statement:
        "An independent read-only reviewer approves the current GREETING.txt revision against the pinned task.",
      evidenceSchema: "review-verdict-v1",
    },
  ],
  defaultValidators: [
    { requirementId: "greeting-bytes", validatorId: "exact-greeting", version: "1" },
    {
      requirementId: "independent-review",
      validatorId: "independent-reviewer",
      version: "1",
      independence: "separate-reviewer",
    },
  ],
};
const unused = { evaluate: () => ({ status: "inconclusive" as const, reason: "unused" }) };
const validators = { "exact-greeting": unused, "independent-reviewer": unused };

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!().catch(() => undefined);
});

async function makeEnv() {
  const taskDir = await mkdtemp(path.join(os.tmpdir(), "gl-delete-"));
  cleanups.push(() => rm(taskDir, { recursive: true, force: true }));
  const repoPath = path.join(taskDir, "test-repo");
  await mkdir(repoPath, { recursive: true });
  const git = (...args: string[]) => execFileAsync("git", args, { cwd: repoPath });
  await git("init");
  await git("config", "user.email", "test@example.com");
  await git("config", "user.name", "Test");
  await writeFile(path.join(repoPath, "README.md"), "repo\n", "utf8");
  await git("add", "README.md");
  await git("commit", "-m", "init");
  await mkdir(path.join(taskDir, "plugins"), { recursive: true });
  await symlink(helloBundle, path.join(taskDir, "plugins/hello"));
  const taskPath = path.join(taskDir, "task.yaml");
  await writeFile(taskPath, "graph: hello\nrepo: ./test-repo\nrequest: Create GREETING.txt.\n", "utf8");
  return { taskPath, repoPath, stateRoot: path.join(taskDir, "state"), git };
}

type Env = Awaited<ReturnType<typeof makeEnv>>;

async function stoppedRun(env: Env, runId: string) {
  const report = await createController().run({
    taskPath: env.taskPath,
    plugin: createScriptedGraph({ definition, advances: [stop({ reason: "paused", blocker: "test pause" }, "pause")] }),
    runner: createScriptedRunner({ jobs: [] }),
    validators,
    stateRoot: env.stateRoot,
    runId,
  });
  expect(report.status).toBe("stopped");
  return report;
}

/** Every file under `dir` (relative path -> bytes as text; a directory is `null`), so a test sees names and contents. */
async function tree(dir: string): Promise<Record<string, string | null>> {
  const out: Record<string, string | null> = {};
  const walk = async (current: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const rel = path.relative(dir, full);
      if (entry.isDirectory()) { out[rel] = null; await walk(full); }
      else out[rel] = await readFile(full, "latin1").catch(() => "(unreadable)");
    }
  };
  await walk(dir);
  return out;
}

async function branches(env: Env): Promise<string> {
  return (await env.git("branch", "--list", "graphloom/*")).stdout.trim();
}

describe("deleting a run", () => {
  it("removes a stopped run's worktree, branch, and state directory", async () => {
    const env = await makeEnv();
    const run = await stoppedRun(env, "done-with");
    expect(await branches(env)).toContain("graphloom/done-with");

    const report = await createController().delete("done-with", { stateRoot: env.stateRoot });
    expect(report).toEqual({ runId: "done-with", stateDir: run.stateDir, worktreePath: run.worktreePath, branch: "graphloom/done-with" });
    expect(await readdir(env.stateRoot)).toEqual([]);
    expect(existsSync(run.worktreePath)).toBe(false);
    expect(await branches(env)).toBe("");
    expect((await env.git("worktree", "list")).stdout).not.toContain(run.worktreePath);
    expect((await env.git("config", "--get-regexp", "graphloom").catch(() => ({ stdout: "" }))).stdout).toBe("");
    expect(existsSync(path.join(env.repoPath, "README.md"))).toBe(true);
    await expect(createController().delete(run.stateDir)).rejects.toThrow();
  });

  it("refuses to discard uncommitted changes or branch commits unless forced", async () => {
    const env = await makeEnv();
    const dirty = await stoppedRun(env, "dirty");
    await writeFile(path.join(dirty.worktreePath, "notes.md"), "unsaved\n", "utf8");
    await expect(createController().delete(dirty.stateDir)).rejects.toThrow(
      "cannot delete run dirty: its worktree has uncommitted changes (notes.md); pass force to discard them",
    );
    expect(existsSync(dirty.stateDir)).toBe(true);
    await createController().delete(dirty.stateDir, { force: true });
    expect(existsSync(dirty.worktreePath)).toBe(false);

    await writeFile(path.join(env.repoPath, ".git", "info", "exclude"), "*.log\n", "utf8");
    const ignored = await stoppedRun(env, "ignored");
    await writeFile(path.join(ignored.worktreePath, "build.log"), "output\n", "utf8");
    await expect(createController().delete(ignored.stateDir)).rejects.toThrow(
      "cannot delete run ignored: its worktree has uncommitted changes (build.log); pass force to discard them",
    );
    await createController().delete(ignored.stateDir, { force: true });

    const committed = await stoppedRun(env, "committed");
    await writeFile(path.join(committed.worktreePath, "work.md"), "work\n", "utf8");
    await execFileAsync("git", ["add", "work.md"], { cwd: committed.worktreePath });
    await execFileAsync("git", ["commit", "-m", "agent work"], { cwd: committed.worktreePath });
    await expect(createController().delete(committed.stateDir)).rejects.toThrow(
      "cannot delete run committed: branch graphloom/committed has 1 commit(s) beyond the pinned head; pass force to discard them",
    );
    expect(await branches(env)).toContain("graphloom/committed");
    await createController().delete(committed.stateDir, { force: true });
    expect(await branches(env)).toBe("");
  });

  it("a dry run refuses what a real delete would refuse, and removes nothing", async () => {
    const env = await makeEnv();
    const hubStateDir = path.join(path.dirname(env.stateRoot), "hub");
    const options = (runId: string) => ({ hubStateDir, submissionId: "s-1", runId, repoPath: env.repoPath });
    const dirty = await stoppedRun(env, "dry-dirty");
    await writeFile(path.join(dirty.worktreePath, "notes.md"), "unsaved\n", "utf8");
    await expect(deleteManagedRun(dirty.stateDir, { ...options("dry-dirty"), dryRun: true })).rejects.toThrow("cannot delete run dry-dirty: its worktree has uncommitted changes and the run did not succeed (notes.md); pass force to discard them");
    // With force a dry run reports what a forced delete would remove, and still removes nothing.
    expect(await deleteManagedRun(dirty.stateDir, { ...options("dry-dirty"), dryRun: true, force: true })).toMatchObject({ runId: "dry-dirty", worktreePath: dirty.worktreePath });
    expect(existsSync(dirty.stateDir) && existsSync(dirty.worktreePath)).toBe(true);
    expect(await branches(env)).toContain("graphloom/dry-dirty");

    const committed = await stoppedRun(env, "dry-committed");
    await writeFile(path.join(committed.worktreePath, "work.md"), "work\n", "utf8");
    await execFileAsync("git", ["add", "work.md"], { cwd: committed.worktreePath });
    await execFileAsync("git", ["commit", "-m", "agent work"], { cwd: committed.worktreePath });
    await expect(deleteManagedRun(committed.stateDir, { ...options("dry-committed"), dryRun: true })).rejects.toThrow("branch graphloom/dry-committed has 1 commit(s) beyond the pinned head; pass force to discard them");

    const clean = await stoppedRun(env, "dry-clean");
    expect(await deleteManagedRun(clean.stateDir, { ...options("dry-clean"), dryRun: true })).toMatchObject({ runId: "dry-clean" });
    expect(existsSync(clean.stateDir) && existsSync(clean.worktreePath)).toBe(true);
    expect(await branches(env)).toContain("graphloom/dry-clean");
    // The same run is then really deleted.
    expect(await deleteManagedRun(clean.stateDir, options("dry-clean"))).toMatchObject({ runId: "dry-clean" });
    expect(existsSync(clean.stateDir)).toBe(false);
  });

  it("a dry run of a run whose repository directory is gone succeeds, creates nothing, and the real delete then succeeds the same way", async () => {
    const env = await makeEnv();
    const hubStateDir = path.join(path.dirname(env.stateRoot), "hub");
    const options = (runId: string) => ({ hubStateDir, submissionId: "s-1", runId, repoPath: env.repoPath });
    for (const withState of [true, false]) {
      const runId = withState ? "repo-gone" : "repo-gone-stateless";
      const run = await stoppedRun(env, runId);
      if (!withState) await rm(path.join(run.stateDir, "state.json"));
      await rm(env.repoPath, { recursive: true, force: true });
      const before = await tree(path.dirname(env.repoPath));
      expect(await deleteManagedRun(run.stateDir, { ...options(runId), dryRun: true })).toMatchObject({ runId });
      expect(await deleteManagedRun(run.stateDir, { ...options(runId), dryRun: true, force: true })).toMatchObject({ runId });
      // Nothing was created or changed: not the repository directory, not a lock file in it, not the state directory.
      expect(existsSync(env.repoPath)).toBe(false);
      expect(await tree(path.dirname(env.repoPath))).toEqual(before);
      expect(await deleteManagedRun(run.stateDir, options(runId))).toMatchObject({ runId });
      expect(existsSync(run.stateDir)).toBe(false);
      expect(existsSync(env.repoPath)).toBe(false);
      await mkdir(env.repoPath, { recursive: true });
      await execFileAsync("git", ["init", "-q"], { cwd: env.repoPath });
      await execFileAsync("git", ["-c", "user.email=t@e", "-c", "user.name=T", "commit", "-q", "--allow-empty", "-m", "i"], { cwd: env.repoPath });
    }
  });

  it("a dry run of a run that never saved state removes nothing from its state directory, with or without force", async () => {
    const env = await makeEnv();
    const hubStateDir = path.join(path.dirname(env.stateRoot), "hub");
    const run = await stoppedRun(env, "stateless-dry");
    await rm(path.join(run.stateDir, "state.json"));
    await mkdir(path.join(run.stateDir, "scratch"), { recursive: true });
    await writeFile(path.join(run.stateDir, "scratch", "evidence.txt"), "keep me\n", "utf8");
    await writeFile(path.join(run.stateDir, "notes.json"), "{\"a\":1}", "utf8");
    const before = await tree(run.stateDir);
    expect(Object.keys(before).length).toBeGreaterThan(2);
    const options = { hubStateDir, submissionId: "s-1", runId: "stateless-dry", repoPath: env.repoPath };
    // Without force the worktree the repository still records is a refusal, and nothing moved.
    await expect(deleteManagedRun(run.stateDir, { ...options, dryRun: true })).rejects.toThrow("pass force to discard it");
    expect(await tree(run.stateDir)).toEqual(before);
    expect(await deleteManagedRun(run.stateDir, { ...options, dryRun: true, force: true })).toMatchObject({ runId: "stateless-dry" });
    expect(await tree(run.stateDir)).toEqual(before);
    expect(existsSync(run.worktreePath)).toBe(true);
    expect(await branches(env)).toContain("graphloom/stateless-dry");
    // A clean variant: no worktree or branch recorded at all, so the dry run has nothing to refuse and still touches no file.
    const clean = await stoppedRun(env, "stateless-clean");
    await createController().delete(clean.stateDir, { force: true });
    await mkdir(path.join(clean.stateDir, "scratch"), { recursive: true });
    await writeFile(path.join(clean.stateDir, "scratch", "x.txt"), "x", "utf8");
    const cleanBefore = await tree(clean.stateDir);
    expect(await deleteManagedRun(clean.stateDir, { ...options, runId: "stateless-clean", dryRun: true })).toMatchObject({ runId: "stateless-clean" });
    expect(await tree(clean.stateDir)).toEqual(cleanBefore);
  });

  it("preserves ignored files unless deletion is explicitly forced", async () => {
    const env = await makeEnv();
    await writeFile(path.join(env.repoPath, ".gitignore"), "notes.private\ncache/\n");
    await env.git("add", ".gitignore");
    await env.git("commit", "-m", "ignore local files");
    const run = await stoppedRun(env, "ignored");
    await writeFile(path.join(run.worktreePath, "notes.private"), "keep this\n");
    await mkdir(path.join(run.worktreePath, "cache"));
    await writeFile(path.join(run.worktreePath, "cache", "notes.txt"), "also keep\n");

    await expect(createController().delete(run.stateDir)).rejects.toThrow("pass force to discard");
    expect(existsSync(path.join(run.worktreePath, "notes.private"))).toBe(true);
    expect(existsSync(path.join(run.worktreePath, "cache", "notes.txt"))).toBe(true);
    expect(existsSync(run.stateDir)).toBe(true);
    expect(await branches(env)).toContain("graphloom/ignored");

    await createController().delete(run.stateDir, { force: true });
    expect(existsSync(run.worktreePath)).toBe(false);
    expect(existsSync(run.stateDir)).toBe(false);
  });

  it("refuses a run that is running, owned by a live controller, or has an active session", async () => {
    const env = await makeEnv();
    const run = await stoppedRun(env, "busy");
    const state = await loadRunState(run.stateDir);
    await saveRunState({ ...state, status: "running" });
    await expect(createController().delete(run.stateDir)).rejects.toThrow("cannot delete run busy: it is running; stop it first");

    await saveRunState({ ...(await loadRunState(run.stateDir)), status: "stopped" });
    const owner = spawn("sleep", ["30"], { stdio: "ignore" });
    cleanups.push(async () => owner.kill());
    const claim = { ownerId: "other", controllerPid: owner.pid, claimedAt: new Date().toISOString(), expiresAt: Date.now() + 60_000 };
    await writeFile(path.join(run.stateDir, "run.owner.json"), JSON.stringify(claim), "utf8");
    await expect(createController().delete(run.stateDir)).rejects.toThrow(
      `cannot delete run busy: it is owned by live controller pid ${owner.pid}; stop it first`,
    );
    expect(existsSync(run.stateDir)).toBe(true);

    const controller = createController();
    let started!: () => void;
    const jobStarted = new Promise<void>((resolve) => (started = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const running = controller.run({
      taskPath: env.taskPath,
      plugin: createScriptedGraph({
        definition,
        advances: [dispatch({ stageId: "write", kind: "agent", purpose: "work", instruction: "wait", writeScope: ["GREETING.txt"] }, "wait")],
      }),
      runner: createScriptedRunner({
        jobs: [
          async () => {
            started();
            await gate;
            return { status: "failed" as const, summary: "stopped" };
          },
        ],
      }),
      validators,
      stateRoot: env.stateRoot,
      runId: "live",
    });
    await jobStarted;
    const live = path.join(env.stateRoot, "live");
    await expect(controller.delete(live)).rejects.toThrow("cannot delete run live: it has an active controller session; stop it first");
    await controller.stop(live);
    release();
    await running;
    await controller.delete(live, { force: true });
    expect(existsSync(live)).toBe(false);
  });

  it("refuses a state file whose worktree or branch is not the run's own", async () => {
    const env = await makeEnv();
    const run = await stoppedRun(env, "tampered");
    const state = await loadRunState(run.stateDir);
    await saveRunState({ ...state, worktreePath: env.repoPath });
    await expect(createController().delete(run.stateDir)).rejects.toThrow(
      `cannot delete run tampered: its worktree ${env.repoPath} is not ${run.worktreePath}`,
    );
    await saveRunState({ ...state, worktreeBranch: "main" });
    await expect(createController().delete(run.stateDir)).rejects.toThrow(
      "cannot delete run tampered: its branch main is not graphloom/tampered",
    );
    expect(existsSync(path.join(env.repoPath, "README.md"))).toBe(true);

    await saveRunState(state);
    const moved = path.join(env.stateRoot, "moved");
    await rename(run.stateDir, moved);
    await expect(createController().delete(moved, { force: true })).rejects.toThrow(
      `cannot delete run tampered: its state directory ${moved} is not named for it`,
    );
  });

  it("refuses to delete another run's worktree and branch, even with force", async () => {
    const env = await makeEnv();
    const other = await makeEnv();
    const run = await stoppedRun(env, "same");
    const theirs = await stoppedRun(other, "same");
    const state = await loadRunState(run.stateDir);
    await saveRunState({
      ...state,
      intake: { ...state.intake, repoPath: other.repoPath },
      worktreePath: theirs.worktreePath,
    });
    await expect(createController().delete(run.stateDir, { force: true })).rejects.toThrow(
      `cannot delete run same: branch graphloom/same in ${other.repoPath} belongs to the run at ${theirs.stateDir}`,
    );
    expect(existsSync(theirs.worktreePath)).toBe(true);
    expect(await branches(other)).toContain("graphloom/same");

    await saveRunState(state);
    await env.git("config", "--unset", "branch.graphloom/same.graphloomStateDir");
    await expect(createController().delete(run.stateDir, { force: true })).rejects.toThrow(
      `cannot delete run same: ${env.repoPath} does not record which run owns branch graphloom/same; remove it with git`,
    );
    expect(existsSync(run.worktreePath)).toBe(true);
  });

  it("keeps a commit made to the branch after the check", async () => {
    const env = await makeEnv();
    const run = await stoppedRun(env, "raced");
    const realGit = (await execFileAsync("sh", ["-c", "command -v git"])).stdout.trim();
    const bin = path.join(path.dirname(env.stateRoot), "bin");
    await mkdir(bin, { recursive: true });
    await writeFile(
      path.join(bin, "git"),
      [
        "#!/bin/sh",
        'if [ "$1" = worktree ] && [ "$2" = remove ]; then',
        `  c=$(${realGit} commit-tree -p refs/heads/graphloom/raced -m late "$(${realGit} rev-parse HEAD^{tree})")`,
        `  ${realGit} update-ref refs/heads/graphloom/raced "$c"`,
        "fi",
        `exec ${realGit} "$@"`,
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH ?? ""}`);
    cleanups.push(async () => vi.unstubAllEnvs());
    await expect(createController().delete(run.stateDir)).rejects.toThrow(
      "cannot delete run raced: branch graphloom/raced moved while it was being deleted; run delete again",
    );
    vi.unstubAllEnvs();
    expect((await env.git("log", "-1", "--format=%s", "graphloom/raced")).stdout.trim()).toBe("late");
    await expect(createController().delete(run.stateDir)).rejects.toThrow(
      "cannot delete run raced: branch graphloom/raced has 1 commit(s) beyond the pinned head; pass force to discard them",
    );
    await createController().delete(run.stateDir, { force: true });
    expect(await branches(env)).toBe("");
  });

  it("removes read-only directories a Go module cache leaves in the state directory and the worktree", async () => {
    const env = await makeEnv();
    const run = await stoppedRun(env, "modcache");
    for (const root of [path.join(run.stateDir, "scratch"), run.worktreePath]) {
      const cache = path.join(root, "go", "mod", "example.com", "m@v1.0.0");
      await mkdir(cache, { recursive: true });
      await writeFile(path.join(cache, "go.mod"), "module example.com/m\n", "utf8");
      await chmod(cache, 0o555);
      await chmod(path.dirname(cache), 0o555);
      cleanups.push(() => chmod(path.dirname(cache), 0o755).then(() => chmod(cache, 0o755)).catch(() => undefined));
    }
    // The worktree's cache is untracked: force discards it, as for any uncommitted change.
    await createController().delete("modcache", { stateRoot: env.stateRoot, force: true });
    expect(await readdir(env.stateRoot)).toEqual([]);
    expect(existsSync(run.worktreePath)).toBe(false);
    expect(await branches(env)).toBe("");
  });

  it("deletes a managed run only for the hub submission its binding names", async () => {
    const env = await makeEnv();
    const run = await stoppedRun(env, "managed");
    const hubStateDir = path.join(path.dirname(env.stateRoot), "hub");
    await writeFile(path.join(run.stateDir, "managed-run.json"), JSON.stringify({ protocolVersion: 1, hubId: "h-1", hubStateDir, submissionId: "s-1", runId: "managed", generation: 1, launchId: "l-1" }), "utf8");
    await expect(createController().delete(run.stateDir)).rejects.toThrow("cannot delete a hub-managed run; archive it through the hub, then remove its files with graphloom hub purge");
    await expect(deleteManagedRun(run.stateDir, { hubStateDir, submissionId: "s-2", runId: "managed", repoPath: env.repoPath })).rejects.toThrow(`it belongs to hub submission s-1 of the hub at ${hubStateDir}`);
    await expect(deleteManagedRun(run.stateDir, { hubStateDir: path.join(hubStateDir, "other"), submissionId: "s-1", runId: "managed", repoPath: env.repoPath })).rejects.toThrow("it belongs to hub submission s-1");
    // A controller killed mid-run leaves `running`; the hub has drained it, so that label is no refusal.
    await saveRunState({ ...await loadRunState(run.stateDir), status: "running" });
    expect(await deleteManagedRun(run.stateDir, { hubStateDir, submissionId: "s-1", runId: "managed", repoPath: env.repoPath })).toMatchObject({ runId: "managed", worktreePath: run.worktreePath });
    expect(existsSync(run.stateDir)).toBe(false);
    expect(existsSync(run.worktreePath)).toBe(false);
    expect(await branches(env)).toBe("");
    expect(await deleteManagedRun(run.stateDir, { hubStateDir, submissionId: "s-1", runId: "managed", repoPath: env.repoPath })).toBeUndefined();
  });

  it("finishes a managed delete that stopped after state.json went, and one whose run never saved state only with force", async () => {
    const env = await makeEnv();
    const hubStateDir = path.join(path.dirname(env.stateRoot), "hub");
    const run = await stoppedRun(env, "leftover");
    await createController().delete(run.stateDir).catch(() => undefined);
    // What a delete interrupted after removing state.json leaves: the state directory alone.
    await mkdir(path.join(run.stateDir, "scratch", "ro"), { recursive: true });
    await chmod(path.join(run.stateDir, "scratch", "ro"), 0o555);
    expect(await deleteManagedRun(run.stateDir, { hubStateDir, submissionId: "s-1", runId: "leftover", repoPath: env.repoPath })).toMatchObject({ runId: "leftover" });
    expect(existsSync(run.stateDir)).toBe(false);

    const stateless = await stoppedRun(env, "stateless");
    await rm(path.join(stateless.stateDir, "state.json"));
    await expect(deleteManagedRun(stateless.stateDir, { hubStateDir, submissionId: "s-2", runId: "stateless", repoPath: env.repoPath })).rejects.toThrow("cannot delete run stateless: it has no saved state but");
    expect(existsSync(stateless.worktreePath)).toBe(true);
    await deleteManagedRun(stateless.stateDir, { hubStateDir, submissionId: "s-2", runId: "stateless", repoPath: env.repoPath, force: true });
    expect(existsSync(stateless.stateDir)).toBe(false);
    expect(existsSync(stateless.worktreePath)).toBe(false);
    expect(await branches(env)).toBe("");
  });

  it("finishes a delete that stopped partway", async () => {
    const env = await makeEnv();
    const run = await stoppedRun(env, "partial");
    await rm(run.worktreePath, { recursive: true, force: true });
    await createController().delete(run.stateDir);
    expect(existsSync(run.stateDir)).toBe(false);
    expect(await branches(env)).toBe("");

    const noBranch = await stoppedRun(env, "no-branch");
    await env.git("worktree", "remove", "--force", noBranch.worktreePath);
    await env.git("branch", "-D", "graphloom/no-branch");
    await createController().delete(noBranch.stateDir);
    expect(existsSync(noBranch.stateDir)).toBe(false);
  });
});

/** docs/design-run-hub.md §4.3: the hub's purge tells a succeeded run's own uncommitted change from somebody's work. */
describe("the hub deleting a succeeded run that left its change uncommitted", () => {
  const passing = { evaluate: () => ({ status: "passed" as const, reason: "ok" }) };

  /** A real run that writes a new file, edits a tracked one, stages both as a review's checkout does, leaves an ignored file, and ends as `end` says. */
  async function changedRun(runId: string, end: "succeeded" | "stopped" = "succeeded", prepare?: (env: Env) => Promise<void>) {
    const env = await makeEnv();
    await writeFile(path.join(env.repoPath, "KEPT.md"), "kept\n");
    await env.git("add", "KEPT.md");
    await env.git("commit", "-q", "-m", "kept");
    await prepare?.(env);
    await writeFile(path.join(env.repoPath, ".git", "info", "exclude"), "*.log\n", "utf8");
    const runner: Runner = {
      async runJob(job, ctx) {
        const identity = { runId: ctx.runId, operationId: ctx.operationId, generation: ctx.generation };
        if (job.purpose === "work") {
          await writeFile(path.join(ctx.worktreePath, "GREETING.txt"), "Hello, GraphLoom!\n");
          await writeFile(path.join(ctx.worktreePath, "README.md"), "changed by the run\n");
          await writeFile(path.join(ctx.worktreePath, "build.log"), "output\n");
          await execFileAsync("git", ["add", "-A"], { cwd: ctx.worktreePath });
        }
        if (job.kind === "command") return { status: "ok", summary: "ran", evidence: [{ kind: "command", payload: { command: { id: "check", argv: ["true"], exitCode: 0, stdoutTail: "", stderrTail: "" } } }], ...identity };
        return { status: "ok", summary: "done", evidence: job.purpose === "review" ? [{ kind: "review", payload: { verdict: "approved", summary: "ok" } }] : [], ...identity };
      },
    };
    const report = await createController().run({
      taskPath: env.taskPath,
      plugin: createScriptedGraph({
        definition,
        advances: [
          dispatch({ stageId: "write", kind: "agent", purpose: "work", instruction: "write", writeScope: ["."] }, "write"),
          dispatch({ stageId: "write", kind: "command", purpose: "check", instruction: "check", readOnly: true, input: { commands: [{ id: "check", argv: ["true"] }] } }, "check"),
          ...(end === "stopped" ? [stop({ reason: "paused", blocker: "test pause" }, "pause")] : [
            validate({ stageId: "write" }, "accept"),
            dispatch({ stageId: "review", kind: "agent", purpose: "review", instruction: "review", readOnly: true }, "review"),
            validate({ stageId: "review" }, "accept"),
            stop({ reason: "complete", blocker: "done" }, "complete"),
          ]),
        ],
      }),
      runner,
      validators: { "exact-greeting": passing, "independent-reviewer": passing },
      stateRoot: env.stateRoot,
      runId,
    });
    expect(report.status).toBe(end);
    const options = { hubStateDir: path.join(path.dirname(env.stateRoot), "hub"), submissionId: "s-1", runId, repoPath: env.repoPath };
    return {
      env, report,
      file: (name: string) => path.join(report.worktreePath, name),
      purge: (more: Omit<Parameters<typeof deleteManagedRun>[1], keyof typeof options> = {}) => deleteManagedRun(report.stateDir, { ...options, ...more }),
    };
  }
  type Changed = Awaited<ReturnType<typeof changedRun>>;

  /** Both the dry run and the purge refuse for `why`, and every file stays as it was. */
  async function keeps(run: Changed, why: string, branch = true) {
    const before = await tree(run.report.worktreePath);
    const state = await readFile(path.join(run.report.stateDir, "state.json"), "utf8");
    for (const dryRun of [true, false]) await expect(run.purge({ dryRun })).rejects.toThrow(why);
    expect(await tree(run.report.worktreePath)).toEqual(before);
    expect(await readFile(path.join(run.report.stateDir, "state.json"), "utf8")).toBe(state);
    if (branch) expect(await branches(run.env)).toContain(run.report.runId);
  }
  const uncommitted = "its worktree has uncommitted changes";

  it("removes it without force, ignored files too, as its dry run said; a plain delete keeps refusing", async () => {
    const run = await changedRun("own");
    await expect(createController().delete(run.report.stateDir)).rejects.toThrow(`cannot delete run own: ${uncommitted} (`);
    expect(await run.purge({ dryRun: true })).toMatchObject({ runId: "own", worktreePath: run.report.worktreePath });
    expect(await readFile(run.file("GREETING.txt"), "utf8")).toBe("Hello, GraphLoom!\n");
    expect(await run.purge()).toMatchObject({ runId: "own" });
    expect(existsSync(run.report.worktreePath) || existsSync(run.report.stateDir)).toBe(false);
    expect(await branches(run.env)).toBe("");
    expect(await readFile(path.join(run.env.repoPath, "README.md"), "utf8")).toBe("repo\n");
  });

  it.each<[string, (run: Changed) => Promise<unknown>, string]>([
    ["an edited tracked file", (run) => writeFile(run.file("README.md"), "my edit\n"), "other than the ones the run recorded"],
    ["an edit of a file the run made", (run) => writeFile(run.file("GREETING.txt"), "my edit\n"), "other than the ones the run recorded"],
    ["a new untracked file", (run) => writeFile(run.file("notes.md"), "mine\n"), "other than the ones the run recorded"],
    ["a removed file", (run) => rm(run.file("GREETING.txt")), "other than the ones the run recorded"],
    ["a changed mode", (run) => chmod(run.file("README.md"), 0o755), "other than the ones the run recorded"],
    ["content that is only staged", async (run) => {
      await writeFile(run.file("README.md"), "my staged edit\n");
      await execFileAsync("git", ["add", "README.md"], { cwd: run.report.worktreePath });
      await writeFile(run.file("README.md"), "changed by the run\n");
    }, "with staged content that is not in the files"],
    ["content that is only staged, under a name that starts with a space", async (run) => {
      // The run's own files here; the digest is recorded again for them.
      for (const name of [" a", " z"]) await writeFile(run.file(name), "run\n");
      await execFileAsync("git", ["add", "-A"], { cwd: run.report.worktreePath });
      const state = await loadRunState(run.report.stateDir);
      await saveRunState({ ...state, candidateDigest: (await liveCandidateDigest(state))! });
      await writeFile(run.file(" z"), "my staged edit\n");
      await execFileAsync("git", ["add", "-A"], { cwd: run.report.worktreePath });
      await writeFile(run.file(" z"), "run\n");
    }, "with staged content that is not in the files"],
    ["an edit hidden by assume-unchanged", async (run) => {
      await execFileAsync("git", ["update-index", "--assume-unchanged", "KEPT.md"], { cwd: run.report.worktreePath });
      await writeFile(run.file("KEPT.md"), "my edit\n");
    }, "and files whose edits Git is told to hide"],
    ["an edit hidden by skip-worktree", async (run) => {
      await execFileAsync("git", ["update-index", "--skip-worktree", "KEPT.md"], { cwd: run.report.worktreePath });
      await writeFile(run.file("KEPT.md"), "my edit\n");
    }, "and files whose edits Git is told to hide"],
    ["a mode change hidden by core.fileMode", async (run) => {
      await run.env.git("config", "core.fileMode", "false");
      await chmod(run.file("KEPT.md"), 0o755);
    }, "that the run's digest does not cover"],
    ["commits on a detached HEAD, with the run's files put back", async (run) => {
      const cwd = run.report.worktreePath;
      const own = await readFile(run.file("README.md"), "utf8");
      const git = (...args: string[]) => execFileAsync("git", args, { cwd });
      await git("checkout", "-q", "--detach");
      await writeFile(run.file("README.md"), "my work\n");
      await git("commit", "-q", "-am", "mine");
      await writeFile(run.file("README.md"), own);
      await git("read-tree", `graphloom/${run.report.runId}`);
    }, "and is no longer on the run's branch"],
    ["a file that cannot be read", (run) => chmod(run.file("GREETING.txt"), 0o000), "whose digest cannot be computed"],
  ])("refuses %s after the run", async (_name, edit, why) => {
    const run = await changedRun("edited");
    await edit(run);
    await keeps(run, `cannot delete run edited: ${uncommitted} ${why} (`);
  });

  it("refuses a missing, malformed or different recorded digest", async () => {
    const run = await changedRun("undigested");
    const state = await loadRunState(run.report.stateDir);
    const { candidateDigest, ...without } = state;
    expect(candidateDigest).toMatch(/^[0-9a-f]{64}$/);
    await saveRunState(without);
    await keeps(run, "and the run recorded no digest of its own (");
    const file = path.join(run.report.stateDir, "state.json");
    for (const [digest, why] of [[null, "and the run recorded no digest of its own"], ["", "other than the ones the run recorded"], ["0".repeat(64), "other than the ones the run recorded"]] as const) {
      await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), candidateDigest: digest }));
      await keeps(run, why);
    }
  });

  it("refuses a digest it cannot compute: the run's base commit is not in the repository", async () => {
    const run = await changedRun("baseless");
    const state = await loadRunState(run.report.stateDir);
    await saveRunState({ ...state, intake: { ...state.intake, pinnedHead: "1".repeat(40) } });
    await keeps(run, "whose digest cannot be computed (");
  });

  it("refuses an untracked file in a submodule, which the digest does not see", async () => {
    const run = await changedRun("module", "succeeded", async (env) => {
      const lib = path.join(path.dirname(env.repoPath), "lib");
      await mkdir(lib);
      await execFileAsync("git", ["init", "-q"], { cwd: lib });
      await execFileAsync("git", ["-c", "user.email=t@e", "-c", "user.name=T", "commit", "-q", "--allow-empty", "-m", "i"], { cwd: lib });
      await env.git("-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "lib");
      await env.git("commit", "-q", "-m", "lib");
    });
    await execFileAsync("git", ["-c", "protocol.file.allow=always", "submodule", "update", "-q", "--init"], { cwd: run.report.worktreePath });
    for (const setting of [undefined, "all"]) {
      if (setting !== undefined) await run.env.git("config", "diff.ignoreSubmodules", setting);
      await writeFile(run.file("lib/notes.md"), "mine\n");
      await keeps(run, "that the run's digest does not cover (");
    }
  });

  it("refuses a file whose name is not valid text: the digest looks for it under another name", async () => {
    const run = await changedRun("bytes");
    const file = Buffer.concat([Buffer.from(`${run.report.worktreePath}/n`), Buffer.from([0xff])]);
    await writeFile(file, "run\n");
    const state = await loadRunState(run.report.stateDir);
    await saveRunState({ ...state, candidateDigest: (await liveCandidateDigest(state))! });
    await writeFile(file, "my edit\n");
    for (const dryRun of [true, false]) await expect(run.purge({ dryRun })).rejects.toThrow("that the run's digest does not cover (");
    expect(await readFile(file, "utf8")).toBe("my edit\n");
  });

  it("refuses a link whose target is not valid text: the digest does not tell two such targets apart", async () => {
    const run = await changedRun("link");
    const target = (byte: number) => Buffer.from([0x6e, byte]);
    await symlink(target(0xff), run.file("link"));
    const state = await loadRunState(run.report.stateDir);
    await saveRunState({ ...state, candidateDigest: (await liveCandidateDigest(state))! });
    await rm(run.file("link"));
    await symlink(target(0xfe), run.file("link"));
    expect(await liveCandidateDigest(state)).toBe((await loadRunState(run.report.stateDir)).candidateDigest);
    await keeps(run, "that the run's digest does not cover (");
  });

  it("refuses a nested repository, which a digest holds by name alone", async () => {
    const run = await changedRun("nested");
    await mkdir(run.file("vendor"));
    await execFileAsync("git", ["init", "-q"], { cwd: run.file("vendor") });
    await execFileAsync("git", ["-c", "user.email=t@e", "-c", "user.name=T", "commit", "-q", "--allow-empty", "-m", "i"], { cwd: run.file("vendor") });
    const state = await loadRunState(run.report.stateDir);
    // The run itself left it, so the digest is the recorded one; an edit inside it would not show.
    await saveRunState({ ...state, candidateDigest: (await liveCandidateDigest(state))! });
    await keeps(run, "that the run's digest does not cover (");
  });

  it("refuses a run that did not succeed, although nobody touched its change", async () => {
    const run = await changedRun("unfinished", "stopped");
    await keeps(run, `${uncommitted} and the run did not succeed (`);
    for (const status of ["failed", "running"] as const) {
      await saveRunState({ ...(await loadRunState(run.report.stateDir)), status });
      await keeps(run, `${uncommitted} and the run did not succeed (`);
    }
  });

  it("refuses commits on its branch as before, the run's own change or not", async () => {
    const run = await changedRun("ahead");
    await execFileAsync("git", ["commit", "-q", "-m", "kept"], { cwd: run.report.worktreePath });
    await keeps(run, "branch graphloom/ahead has 1 commit(s) beyond the pinned head; pass force to discard them");
  });

  it("refuses an edit made between the dry run and the purge", async () => {
    const run = await changedRun("later");
    await run.purge({ dryRun: true });
    await writeFile(run.file("README.md"), "my edit\n");
    await keeps(run, "other than the ones the run recorded (");
  });

  it("looks again right before the removal: an edit made while the purge ran is kept", async () => {
    const run = await changedRun("during");
    const state = await loadRunState(run.report.stateDir);
    await saveRunState({ ...state, definition: { ...state.definition, environment: { teardown: [{ id: "cluster", argv: ["true"] }] } } });
    // The purge runs the teardown the run still owes between its checks and the removal.
    const runner: Runner = {
      async runJob(_job, ctx) {
        await writeFile(run.file("README.md"), "my edit\n");
        return { status: "ok", summary: "ran", evidence: [{ kind: "command", payload: { command: { id: "cluster", exitCode: 0, stdoutTail: "", stderrTail: "" } } }], runId: ctx.runId, operationId: ctx.operationId, generation: ctx.generation };
      },
    };
    await expect(run.purge({ teardown: { runner } })).rejects.toThrow(`cannot delete run during: ${uncommitted} other than the ones the run recorded; pass force to discard them`);
    expect(await readFile(run.file("README.md"), "utf8")).toBe("my edit\n");
    expect(existsSync(run.report.stateDir)).toBe(true);
    expect(await branches(run.env)).toContain("graphloom/during");
  });
});
