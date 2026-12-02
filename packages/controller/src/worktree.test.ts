// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  candidateChange,
  changedPaths,
  createRunWorktree,
  listDirtyPaths,
  pathsOutsideWriteScope,
  readWorktreeFile,
  scanSourceDirtyPaths,
  workspaceChangeManifest,
  worktreeChangeFingerprints,
} from "./worktree.js";

const execFileAsync = promisify(execFile);
const cleanup: string[] = [];

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function repo(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "graphloom-worktree-"));
  cleanup.push(dir);
  await execFileAsync("git", ["init"], { cwd: dir });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  await execFileAsync("git", ["config", "user.name", "Test"], { cwd: dir });
  await writeFile(path.join(dir, "tracked.txt"), "one\n");
  await writeFile(path.join(dir, ".gitignore"), "build/\n");
  await execFileAsync("git", ["add", "."], { cwd: dir });
  await execFileAsync("git", ["commit", "-m", "init"], { cwd: dir });
  return dir;
}

describe("readWorktreeFile", () => {
  it("reads a tracked file's own content", async () => {
    const dir = await repo();
    expect(await readWorktreeFile(dir, "tracked.txt")).toBe("one\n");
  });

  it("is undefined for a path that does not exist", async () => {
    const dir = await repo();
    expect(await readWorktreeFile(dir, "nope.txt")).toBeUndefined();
  });

  it("is undefined, not a thrown EISDIR, for a path naming a directory", async () => {
    // Regression: a real model's plan legitimately quoted a Go package path
    // ("./pkg/timestamp", a directory) in a field the controller later
    // observed — found live, running the former banyandb-fix graph for real.
    // Node's readFile throws EISDIR on a directory; observeWorkspace
    // (loop.ts) turned that into an unconditional run-stopping "observe
    // rejected", for a path that was never missing, just not a file.
    const dir = await repo();
    await mkdir(path.join(dir, "pkg", "timestamp"), { recursive: true });
    expect(await readWorktreeFile(dir, "pkg/timestamp")).toBeUndefined();
  });
});

describe("source checkout dirt", () => {
  it("lists a large ignored build tree as one entry", async () => {
    const dir = await repo();
    const deps = path.join(dir, "build", "node_modules", "pkg");
    await mkdir(deps, { recursive: true });
    const name = "a".repeat(200);
    await Promise.all(Array.from({ length: 6000 }, (_, i) => writeFile(path.join(deps, `${name}-${i}.js`), "")));
    await writeFile(path.join(dir, "tracked.txt"), "two\n");
    await writeFile(path.join(dir, "notes.md"), "x\n");

    expect((await listDirtyPaths(dir)).sort()).toEqual(["build/", "notes.md", "tracked.txt"]);
    expect(await workspaceChangeManifest(dir)).toHaveLength(6002);
  });
});

describe("the bounded source checkout scan for a run report", () => {
  it("leaves out the run worktrees under graphloom/ and an excluded state root", async () => {
    const dir = await repo();
    await mkdir(path.join(dir, "graphloom", "run-1"), { recursive: true });
    await writeFile(path.join(dir, "graphloom", "run-1", "big.txt"), "x\n");
    await mkdir(path.join(dir, ".state", "runs"), { recursive: true });
    await writeFile(path.join(dir, ".state", "runs", "state.json"), "{}\n");
    await writeFile(path.join(dir, "notes.md"), "x\n");
    const scan = await scanSourceDirtyPaths(dir, { exclude: [path.join(dir, ".state"), "/elsewhere/outside"] });
    expect(scan).toEqual({ paths: ["notes.md"] });
    expect((await listDirtyPaths(dir)).sort()).toEqual([".state/", "graphloom/", "notes.md"]);
  });

  it("gives up on a scan that does not finish, without waiting for git, and says it skipped it", async () => {
    const dir = await repo();
    const git = path.join(dir, "slow-git");
    await writeFile(git, "#!/bin/sh\nexec sleep 60\n");
    await chmod(git, 0o755);
    const started = Date.now();
    const scan = await scanSourceDirtyPaths(dir, { timeoutMs: 200, git });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(scan.paths).toEqual([]);
    expect(scan.skipped).toMatch(/did not finish within 200 ms and was skipped/);
  });

  it("reports a failed scan as skipped rather than failing the report", async () => {
    const dir = await repo();
    const scan = await scanSourceDirtyPaths(dir, { git: path.join(dir, "no-such-git") });
    expect(scan.paths).toEqual([]);
    expect(scan.skipped).toMatch(/scan failed/);
  });
});

describe("write-scope change detection", () => {
  it("reports edited, new, and renamed paths but not ignored ones", async () => {
    const dir = await repo();
    const before = await worktreeChangeFingerprints(dir);
    expect(before.size).toBe(0);

    await mkdir(path.join(dir, "src/deep"), { recursive: true });
    await writeFile(path.join(dir, "src/deep/new.ts"), "x\n");
    await mkdir(path.join(dir, "build"));
    await writeFile(path.join(dir, "build/out.js"), "ignored\n");
    await rename(path.join(dir, "tracked.txt"), path.join(dir, "moved.txt"));
    await execFileAsync("git", ["add", "-A"], { cwd: dir });

    expect(changedPaths(before, await worktreeChangeFingerprints(dir))).toEqual(["moved.txt", "src/deep/new.ts", "tracked.txt"]);
  });

  it("lists each untracked file rather than its new directory", async () => {
    const dir = await repo();
    const before = await worktreeChangeFingerprints(dir);
    await mkdir(path.join(dir, "notes/day"), { recursive: true });
    await writeFile(path.join(dir, "notes/day/one.md"), "x\n");

    expect(changedPaths(before, await worktreeChangeFingerprints(dir))).toEqual(["notes/day/one.md"]);
  });

  it("reports a path already dirty only when its content changes again", async () => {
    const dir = await repo();
    await writeFile(path.join(dir, "tracked.txt"), "two\n");
    const before = await worktreeChangeFingerprints(dir);

    expect(changedPaths(before, await worktreeChangeFingerprints(dir))).toEqual([]);
    await writeFile(path.join(dir, "tracked.txt"), "three\n");
    expect(changedPaths(before, await worktreeChangeFingerprints(dir))).toEqual(["tracked.txt"]);
  });

  it("leaves out a path restored to HEAD", async () => {
    const dir = await repo();
    await writeFile(path.join(dir, "tracked.txt"), "two\n");
    await writeFile(path.join(dir, "stray.txt"), "stray\n");
    const before = await worktreeChangeFingerprints(dir);

    await writeFile(path.join(dir, "tracked.txt"), "one\n");
    await rm(path.join(dir, "stray.txt"));
    expect(changedPaths(before, await worktreeChangeFingerprints(dir))).toEqual([]);
  });

  it("allows exact paths and files under directory entries", () => {
    const changed = ["README.md", "src/a.ts", "src/nested/b.ts", "srcx/c.ts", "docs"];
    expect(pathsOutsideWriteScope(changed, { writeScope: ["README.md", "src/"] })).toEqual(["srcx/c.ts", "docs"]);
    expect(pathsOutsideWriteScope(changed, { writeScope: ["src", "docs"] })).toEqual(["README.md", "srcx/c.ts"]);
    expect(pathsOutsideWriteScope(changed, {})).toEqual(changed);
    expect(pathsOutsideWriteScope(changed, { readOnly: true, writeScope: ["README.md"] })).toEqual(changed);
  });

  it("allows the whole workspace except excluded paths", () => {
    const changed = ["README.md", "api/proto/v1/a.proto", "api/protox.go", "go.mod", "pkg/x.go"];
    expect(pathsOutsideWriteScope(changed, { writeScope: [".", "!api/proto/", "!go.mod"] })).toEqual(["api/proto/v1/a.proto", "go.mod"]);
    expect(pathsOutsideWriteScope(changed, { writeScope: ["pkg", "!pkg/x.go"] })).toEqual(["README.md", "api/proto/v1/a.proto", "api/protox.go", "go.mod", "pkg/x.go"]);
  });

  it("a read-only job may add its own new files, but not touch a path that already existed", () => {
    const changed = ["scratch/verify_test.go", "README.md"];
    // No isNewPath function supplied: every changed path is still a violation (today's existing callers).
    expect(pathsOutsideWriteScope(changed, { readOnly: true })).toEqual(changed);
    // Only "README.md" pre-existed; the new scratch file is not a violation.
    expect(pathsOutsideWriteScope(changed, { readOnly: true }, (rel) => rel !== "README.md")).toEqual(["README.md"]);
    // Every changed path is new: nothing is a violation.
    expect(pathsOutsideWriteScope(changed, { readOnly: true }, () => true)).toEqual([]);
  });
});

describe("candidate change", () => {
  it("covers committed and uncommitted changes against the pinned base, but not ignored files", async () => {
    const dir = await repo();
    const base = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: dir })).stdout.trim();
    const empty = await candidateChange(dir, base);
    expect([...empty.fingerprints.keys()]).toEqual([]);

    await writeFile(path.join(dir, "tracked.txt"), "two\n");
    await execFileAsync("git", ["commit", "-am", "agent commit"], { cwd: dir });
    await writeFile(path.join(dir, "new.txt"), "x\n");
    await mkdir(path.join(dir, "build"));
    await writeFile(path.join(dir, "build/out.js"), "ignored\n");
    const changed = await candidateChange(dir, base);
    expect([...changed.fingerprints.keys()]).toEqual(["new.txt", "tracked.txt"]);
    expect(changed.digest).not.toBe(empty.digest);

    await writeFile(path.join(dir, "build/out.js"), "still ignored\n");
    expect((await candidateChange(dir, base)).digest).toBe(changed.digest);
    await writeFile(path.join(dir, "new.txt"), "y\n");
    expect((await candidateChange(dir, base)).digest).not.toBe(changed.digest);
  });

  it("changes when only a file's executable bit changes", async () => {
    const dir = await repo();
    const base = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: dir })).stdout.trim();
    await writeFile(path.join(dir, "run.sh"), "echo hi\n");
    const plain = await candidateChange(dir, base);
    await chmod(path.join(dir, "run.sh"), 0o755);
    expect((await candidateChange(dir, base)).digest).not.toBe(plain.digest);
  });
});

describe("createRunWorktree modes", () => {
  it("checks the run's worktree out with a clone's modes under a private umask", async () => {
    const dir = await repo();
    await writeFile(path.join(dir, "run.sh"), "#!/bin/sh\n", { mode: 0o755 });
    await mkdir(path.join(dir, "sub"));
    await writeFile(path.join(dir, "sub", "file.txt"), "x\n");
    await execFileAsync("git", ["add", "."], { cwd: dir });
    await execFileAsync("git", ["commit", "-m", "more"], { cwd: dir });
    const head = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: dir })).stdout.trim();
    const stateDir = await mkdtemp(path.join(os.tmpdir(), "graphloom-worktree-state-"));
    cleanup.push(stateDir);
    const previous = process.umask(0o077);
    try {
      const { worktreePath } = await createRunWorktree(dir, "run-modes", head, stateDir);
      const mode = async (rel: string) => ((await stat(path.join(worktreePath, rel))).mode & 0o777).toString(8);
      expect(await mode("tracked.txt")).toBe("644");
      expect(await mode("run.sh")).toBe("755");
      expect(await mode("sub")).toBe("755");
      expect(await mode("sub/file.txt")).toBe("644");
      expect(((await stat(stateDir)).mode & 0o777).toString(8)).toBe("700");
    } finally {
      process.umask(previous);
    }
  });
});
