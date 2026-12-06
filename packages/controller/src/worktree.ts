// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { execFile } from "node:child_process";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readlink, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { writeScopeAllows } from "@graphloom/sdk";
import { assertSafeRunId } from "./ids.js";
import { withDirectoryLock } from "./lock.js";
import { gitWithCheckoutUmask } from "./tree-modes.js";

const execFileRaw = promisify(execFile);
const gitCancellation = new AsyncLocalStorage<AbortSignal>();

/**
 * Run `work` so that every git subprocess this module starts inside it is
 * killed when `signal` aborts. Lets a caller cancel a multi-step check (such
 * as a dry-run validation) without threading a signal through each helper.
 */
export function withGitCancellation<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  return gitCancellation.run(signal, work);
}

function execFileAsync(file: string, args: string[], options: { cwd?: string; maxBuffer?: number }) {
  const signal = gitCancellation.getStore();
  return execFileRaw(file, args, { ...options, encoding: "utf8", ...(signal !== undefined ? { signal } : {}) });
}

export interface WorktreeResult {
  worktreePath: string;
  branchName: string;
}

/**
 * Git config key naming the state directory of the run that owns a branch.
 * It lives in the repository, so editing a run's state file cannot claim
 * another run's worktree and branch.
 */
export function runStateDirKey(branchName: string): string {
  return `branch.${branchName}.graphloomStateDir`;
}

/**
 * Create `graphloom/<run-id>` worktree from pinned HEAD, recording `stateDir`
 * as its owner. Does not copy uncommitted source changes. Serialized under a
 * per-repo lock.
 */
export async function createRunWorktree(
  repoPath: string,
  runId: string,
  pinnedHead: string,
  stateDir: string,
  reconcile = false,
): Promise<WorktreeResult> {
  const safeId = assertSafeRunId(runId);
  const graphloomRoot = path.join(repoPath, "graphloom");
  const worktreePath = path.join(graphloomRoot, safeId);
  const branchName = `graphloom/${safeId}`;
  await withDirectoryLock(repoPath, ".graphloom-repo.lock", async () => {
    await assertNoSymlinkComponent(repoPath, "graphloom");
    if (reconcile) {
      const recorded = await execFileAsync("git", ["config", "--get", runStateDirKey(branchName)], { cwd: repoPath }).then((r) => r.stdout.trim()).catch(() => undefined);
      const tip = await execFileAsync("git", ["rev-parse", "--verify", `refs/heads/${branchName}`], { cwd: repoPath }).then((r) => r.stdout.trim()).catch(() => undefined);
      const present = await lstat(worktreePath).then(() => true).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return false; throw error; });
      if (recorded !== undefined && path.resolve(recorded) !== path.resolve(stateDir)) throw new Error("managed intake worktree belongs to another run");
      if ((tip !== undefined || present) && recorded === undefined) throw new Error("managed intake found an unowned worktree or branch");
      if (tip !== undefined && tip !== pinnedHead) throw new Error("partial managed intake branch changed; operator reconciliation required");
      if (present) {
        await assertWorktreeMatches(repoPath, worktreePath, branchName, pinnedHead);
        if ((await listDirtyPaths(worktreePath)).length > 0) throw new Error("partial managed intake worktree changed; operator reconciliation required");
        return;
      }
      // Intent is durable in the controller binding before this owner mark.
      await execFileAsync("git", ["config", runStateDirKey(branchName), path.resolve(stateDir)], { cwd: repoPath });
      if (tip !== undefined) {
        await worktreeAdd(repoPath, [worktreePath, branchName]);
        return;
      }
    }
    await mkdir(graphloomRoot, { recursive: true });
    await assertNoSymlinkComponent(repoPath, "graphloom");
    await worktreeAdd(repoPath, ["-b", branchName, worktreePath, pinnedHead]);
    await execFileAsync("git", ["config", runStateDirKey(branchName), path.resolve(stateDir)], { cwd: repoPath });
  });
  return { worktreePath, branchName };
}

/**
 * `git worktree add` with umask 022 (tree-modes.ts): the run's worktree has a developer's clone's modes even
 * under the hub's private umask, so a check that builds an image from it can read it as another user.
 */
async function worktreeAdd(repoPath: string, args: string[]): Promise<void> {
  const command = gitWithCheckoutUmask(["worktree", "add", ...args]);
  await execFileAsync(command.file, command.args, { cwd: repoPath });
}

/** Reject if any path component under base is a symlink. */
export async function assertNoSymlinkComponent(
  baseDir: string,
  relative: string,
): Promise<void> {
  let cursor = baseDir;
  for (const part of relative.split(/[/\\]/).filter(Boolean)) {
    cursor = path.join(cursor, part);
    let st;
    try {
      st = await lstat(cursor);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        return;
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new Error(`symlink rejected in path: ${relative}`);
    }
  }
}

/**
 * Changed, untracked and ignored paths in the source checkout, for the run
 * report. A wholly untracked or ignored directory (dependencies, build output)
 * is one entry.
 */
export async function listDirtyPaths(repoPath: string): Promise<string[]> {
  const { stdout } = await execFileAsync(
    "git",
    ["status", "--porcelain", "--untracked-files=normal", "--ignored"],
    { cwd: repoPath, maxBuffer: 64 * 1024 * 1024 },
  );
  return parsePorcelainPaths(stdout);
}

/** How long the source checkout's dirty-path scan for a run report may take before it is skipped. */
export const SOURCE_SCAN_TIMEOUT_MS = 30_000;

/** The source checkout's dirty paths for a run report, or why the scan was skipped. */
export interface SourceScan {
  paths: string[];
  /** Set when no scan result is reported: it timed out or failed. */
  skipped?: string;
}

/**
 * `listDirtyPaths` for a run report, bounded so it never holds the controller
 * after the run's state is final: it leaves out GraphLoom's own trees in the
 * checkout (the run worktrees under `graphloom/`, and `exclude`, such as a
 * state root inside the repository), and gives up after `timeoutMs`. On a
 * timeout the git process is killed and released, so a scan stuck in the kernel
 * (a checkout under memory pressure) cannot keep the process alive.
 */
export async function scanSourceDirtyPaths(
  repoPath: string,
  options: { timeoutMs?: number; exclude?: readonly string[]; git?: string } = {},
): Promise<SourceScan> {
  const timeoutMs = options.timeoutMs ?? SOURCE_SCAN_TIMEOUT_MS;
  const root = path.resolve(repoPath);
  const excluded = new Set(["graphloom"]);
  for (const entry of options.exclude ?? []) {
    const rel = path.relative(root, path.resolve(entry));
    if (rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)) excluded.add(rel.split(path.sep).join("/"));
  }
  const args = ["status", "--porcelain", "--untracked-files=normal", "--ignored", "--", ".", ...[...excluded].map((rel) => `:(exclude,top)${rel}`)];
  return await new Promise<SourceScan>((resolve) => {
    let settled = false;
    const child = execFile(options.git ?? "git", args, { cwd: repoPath, maxBuffer: 64 * 1024 * 1024, encoding: "utf8" }, (error, stdout) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) resolve({ paths: [], skipped: `the source checkout scan failed: ${String(error.message).split("\n")[0]!.slice(0, 300)}` });
      else resolve({ paths: parsePorcelainPaths(stdout) });
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      // A process in uninterruptible sleep dies only once it wakes: nothing of it may hold this one open.
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
      resolve({ paths: [], skipped: `the source checkout scan did not finish within ${timeoutMs} ms and was skipped` });
    }, timeoutMs);
    timer.unref();
  });
}

/**
 * Workspace change manifest relative to pinned HEAD.
 * Includes tracked, untracked, and ignored paths (excluding .git).
 */
export async function workspaceChangeManifest(worktreePath: string): Promise<string[]> {
  const { stdout } = await execFileAsync(
    "git",
    ["status", "--porcelain", "-uall", "--ignored"],
    { cwd: worktreePath, maxBuffer: 64 * 1024 * 1024 },
  );
  return parsePorcelainPaths(stdout);
}

/**
 * Fingerprint of every path git would commit that differs from HEAD: tracked
 * changes and untracked files, not ignored ones (build output, dependencies).
 * Comparing two fingerprints shows which paths a job changed, including a path
 * that was already dirty before it.
 */
export async function worktreeChangeFingerprints(worktreePath: string): Promise<Map<string, string>> {
  const { stdout } = await execFileAsync("git", ["status", "--porcelain", "-z", "-uall"], {
    cwd: worktreePath,
    maxBuffer: 64 * 1024 * 1024,
  });
  const paths = new Set<string>();
  const entries = stdout.split("\0");
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    if (entry.length < 4) continue;
    paths.add(entry.slice(3));
    // Renames and copies are followed by their source path.
    if (entry[0] === "R" || entry[0] === "C") paths.add(entries[(i += 1)]!);
  }
  const fingerprints = new Map<string, string>();
  for (const rel of paths) {
    if (rel === ".git" || rel.startsWith(".git/")) continue;
    fingerprints.set(rel, await fingerprintPath(path.join(worktreePath, rel)));
  }
  return fingerprints;
}

/**
 * The workspace change relative to the pinned base commit: every path that
 * differs from it, including changes an agent committed, and every untracked
 * file Git does not ignore, each with a fingerprint of its content. The digest
 * identifies the candidate that checks, reviews, and receipts are bound to.
 */
export async function candidateChange(
  worktreePath: string,
  pinnedHead: string,
  /** A base the identity names too: set once a run's base moved, so the same bytes on another base are another candidate. */
  identityBase?: string,
): Promise<{ digest: string; fingerprints: Map<string, string> }> {
  const options = { cwd: worktreePath, maxBuffer: 64 * 1024 * 1024 };
  const [tracked, untracked] = await Promise.all([
    execFileAsync("git", ["diff", "--name-only", "--no-renames", "-z", pinnedHead, "--"], options),
    execFileAsync("git", ["ls-files", "--others", "--exclude-standard", "-z"], options),
  ]);
  const paths = new Set(
    `${tracked.stdout}\0${untracked.stdout}`.split("\0").filter((rel) => rel !== "" && rel !== ".git" && !rel.startsWith(".git/")),
  );
  const fingerprints = new Map<string, string>();
  for (const rel of [...paths].sort()) {
    fingerprints.set(rel, await fingerprintPath(path.join(worktreePath, rel)));
  }
  const identity = identityBase === undefined ? [...fingerprints] : [["@base", identityBase], ...fingerprints];
  return { digest: createHash("sha256").update(JSON.stringify(identity)).digest("hex"), fingerprints };
}

async function fingerprintPath(file: string): Promise<string> {
  const st = await lstat(file).catch(() => undefined);
  if (st === undefined) return "missing";
  if (st.isSymbolicLink()) return `link:${await readlink(file)}`;
  if (!st.isFile()) return "other";
  // Git records the executable bit, so a delivered commit differs when only it changes.
  const kind = (st.mode & 0o111) !== 0 ? "exec" : "file";
  return `${kind}:${createHash("sha256").update(await readFile(file)).digest("hex")}`;
}

/**
 * Paths a job changed that still differ from HEAD. A path restored to HEAD is
 * left out, so a correction may undo a stray change outside its scope.
 */
export function changedPaths(before: Map<string, string>, after: Map<string, string>): string[] {
  return [...after].filter(([rel, fp]) => before.get(rel) !== fp).map(([rel]) => rel).sort();
}

/**
 * The subset of `paths` tracked at HEAD. A path missing from the pre-job
 * status snapshot may still have existed before the job (any clean tracked
 * file), so "new" also requires that HEAD does not track it.
 */
export async function trackedAtHead(worktreePath: string, paths: string[]): Promise<Set<string>> {
  if (paths.length === 0) return new Set();
  const { stdout } = await execFileAsync("git", ["ls-tree", "-r", "-z", "--name-only", "HEAD", "--", ...paths], {
    cwd: worktreePath,
    maxBuffer: 64 * 1024 * 1024,
  });
  return new Set(stdout.split("\0").filter((p) => p.length > 0));
}

/**
 * Changed paths a job was not allowed to write: for a read-only job, any path
 * that existed before and was modified or removed (a path `isNewPath` reports
 * as new — one that did not exist before the job ran — is not a violation: a
 * read-only reviewer may leave its own scratch artifacts behind, it may not
 * touch what was already there); for any other job, those outside
 * `writeScope`.
 */
export function pathsOutsideWriteScope(
  changed: string[],
  job: { readOnly?: boolean; writeScope?: string[] },
  isNewPath?: (rel: string) => boolean,
): string[] {
  if (job.readOnly === true) return isNewPath === undefined ? changed : changed.filter((rel) => !isNewPath(rel));
  return changed.filter((rel) => !writeScopeAllows(rel, job.writeScope ?? []));
}

function parsePorcelainPaths(stdout: string): string[] {
  const paths: string[] = [];
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    // XY PATH or XY ORIG -> PATH (rename/copy)
    const raw = line.slice(3).trim();
    if (raw.includes(" -> ")) {
      const [from, to] = raw.split(" -> ");
      if (from) pushPath(paths, from.trim());
      if (to) pushPath(paths, to.trim());
    } else {
      pushPath(paths, raw);
    }
  }
  return [...new Set(paths)].sort();
}

function pushPath(paths: string[], p: string): void {
  if (p === ".git" || p.startsWith(".git/")) return;
  paths.push(p);
}

export async function readWorktreeFile(
  worktreePath: string,
  relativePath: string,
): Promise<string | undefined> {
  const rootReal = await realpath(worktreePath);
  // Lexical containment before any walk that could treat escapes as missing.
  const targetLexical = path.resolve(worktreePath, relativePath);
  if (targetLexical !== worktreePath && !targetLexical.startsWith(worktreePath + path.sep)) {
    throw new Error(`path escapes worktree: ${relativePath}`);
  }
  if (relativePath.split(/[/\\]/).includes("..")) {
    throw new Error(`path escapes worktree: ${relativePath}`);
  }

  let cursor = worktreePath;
  const parts = relativePath.split(/[/\\]/).filter(Boolean);
  for (const part of parts) {
    cursor = path.join(cursor, part);
    let st;
    try {
      st = await lstat(cursor);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        return undefined;
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new Error(`symlink rejected in worktree path: ${relativePath}`);
    }
  }

  const targetReal = await realpath(targetLexical).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") {
      return undefined;
    }
    throw err;
  });
  if (targetReal === undefined) {
    return undefined;
  }
  if (targetReal !== rootReal && !targetReal.startsWith(rootReal + path.sep)) {
    throw new Error(`path escapes worktree: ${relativePath}`);
  }

  // A quoted path naming a directory (a Go package path, e.g. "./pkg/timestamp",
  // is a legitimate thing for a plan or review to reference) is not a file to
  // read — treat it as "missing" (observeWorkspace already has that
  // convention for undefined) rather than crashing the run over readFile's
  // own EISDIR.
  if ((await lstat(targetReal)).isDirectory()) {
    return undefined;
  }

  try {
    return await readFile(targetReal, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return undefined;
    }
    throw err;
  }
}

export async function assertWorktreeMatches(
  repoPath: string,
  worktreePath: string,
  branchName: string,
  pinnedHead: string,
): Promise<void> {
  const { stdout } = await execFileAsync("git", ["worktree", "list", "--porcelain"], {
    cwd: repoPath,
  });
  const blocks = stdout.split("\n\n");
  const expectedPath = await realpath(worktreePath).catch(() => null);
  if (!expectedPath) {
    throw new Error(`worktree missing: ${worktreePath}`);
  }
  let found = false;
  for (const block of blocks) {
    const lines = block.split("\n");
    const wt = lines.find((l) => l.startsWith("worktree "))?.slice("worktree ".length);
    const branch = lines.find((l) => l.startsWith("branch "))?.slice("branch ".length);
    const head = lines.find((l) => l.startsWith("HEAD "))?.slice("HEAD ".length);
    if (!wt) continue;
    const wtReal = await realpath(wt).catch(() => null);
    if (wtReal === expectedPath) {
      found = true;
      if (branch && branch !== `refs/heads/${branchName}`) {
        throw new Error(
          `worktree branch mismatch: expected ${branchName}, got ${branch}`,
        );
      }
      void head;
      void pinnedHead;
      break;
    }
  }
  if (!found) {
    throw new Error(`worktree not registered: ${worktreePath}`);
  }
}
