// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { confineWorker, confinementUnsupported, sharedCacheDirFor } from "./confine.js";

const unsupported = await confinementUnsupported();
const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "gl-shared-cache-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const mode = (p: string) => statSync(p).mode & 0o777;

function launch(name: string, options: { env?: NodeJS.ProcessEnv; shared?: string; writable?: string[] }) {
  const wt = path.join(root, `wt-${name}`);
  mkdirSync(wt, { recursive: true });
  return confineWorker({
    command: "sh",
    args: ["-c", 'printf "%s\\n%s\\n%s\\n" "$GOCACHE" "$GOMODCACHE" "$GOLANGCI_LINT_CACHE"'],
    env: { ...options.env },
    cwd: wt,
    scratchDir: path.join(root, `scratch-${name}`),
    writable: [wt, ...(options.writable ?? [])],
    keepUserState: false,
    operatorGo: { modCache: path.join(root, "operator-mod"), proxy: "", flags: "", redirect: true },
    ...(options.shared !== undefined ? { sharedCacheDir: options.shared } : {}),
  });
}

describe("sharedCacheDirFor", () => {
  it("gives one directory per repository path and a different one for another repository", () => {
    const a = sharedCacheDirFor(path.join(root, "caches"), path.join(root, "repo-a"));
    expect(sharedCacheDirFor(path.join(root, "caches"), path.join(root, "repo-a"))).toBe(a);
    expect(sharedCacheDirFor(path.join(root, "caches"), path.join(root, "repo-b"))).not.toBe(a);
    expect(path.dirname(a)).toBe(path.join(root, "caches"));
    expect(path.basename(a)).toMatch(/^repo-a-[0-9a-f]{12}$/);
  });
});

describe("shared build caches in a confined job", () => {
  it("points the Go build, module and golangci-lint caches into the shared directory and binds it read-write", () => {
    const shared = path.join(root, "caches", "repo");
    const l = launch("env", { shared });
    expect(l.env.GOCACHE).toBe(path.join(shared, "go-build"));
    expect(l.env.GOMODCACHE).toBe(path.join(shared, "go-mod"));
    expect(l.env.GOLANGCI_LINT_CACHE).toBe(path.join(shared, "golangci-lint"));
    const bind = l.args.findIndex((a, i) => a === "--bind" && l.args[i + 1] === shared);
    expect(bind, l.args.join(" ")).toBeGreaterThanOrEqual(0);
    expect(l.args[bind + 2]).toBe(shared);
  });

  it("gives two checkouts of one repository the same caches", () => {
    const shared = path.join(root, "caches", "twice");
    expect(launch("one", { shared }).env.GOCACHE).toBe(launch("two", { shared }).env.GOCACHE);
  });

  it("creates the directory private, and tightens one that exists with wider permissions", () => {
    const shared = path.join(root, "caches", "private");
    launch("private", { shared });
    for (const dir of [shared, path.join(shared, "go-build"), path.join(shared, "go-mod"), path.join(shared, "golangci-lint")]) expect(mode(dir), dir).toBe(0o700);
    mkdirSync(path.join(root, "caches", "wide"), { mode: 0o755 });
    launch("wide", { shared: path.join(root, "caches", "wide") });
    expect(mode(path.join(root, "caches", "wide"))).toBe(0o700);
  });

  it("keeps a cache the job's environment names when the job can write it", () => {
    const shared = path.join(root, "caches", "respect");
    const own = path.join(root, "own-gocache");
    mkdirSync(own);
    const l = launch("respect", { shared, writable: [own], env: { GOCACHE: own, GOLANGCI_LINT_CACHE: "/home/operator/.cache/golangci-lint" } });
    expect(l.env.GOCACHE).toBe(own);
    // An unwritable location cannot work under confinement: the shared directory takes its place.
    expect(l.env.GOLANGCI_LINT_CACHE).toBe(path.join(shared, "golangci-lint"));
    expect(l.env.GOMODCACHE).toBe(path.join(shared, "go-mod"));
  });

  it("changes nothing without a shared directory: the caches stay in the run's scratch directory", () => {
    const l = launch("off", {});
    expect(l.env.GOCACHE).toBe(path.join(root, "scratch-off", "go", "cache"));
    expect(l.env.GOMODCACHE).toBe(path.join(root, "scratch-off", "go", "mod"));
    expect(l.env.GOLANGCI_LINT_CACHE).toBeUndefined();
  });

  it.skipIf(unsupported !== undefined)("lets a sandboxed job write the shared caches and keeps them after the job", () => {
    const shared = path.join(root, "caches", "live");
    const wt = path.join(root, "wt-live");
    mkdirSync(wt, { recursive: true });
    const l = confineWorker({
      command: "sh",
      args: ["-c", 'echo built > "$GOCACHE/entry" && echo lint > "$GOLANGCI_LINT_CACHE/entry" && echo mod > "$GOMODCACHE/entry"'],
      env: { ...process.env },
      cwd: wt,
      scratchDir: path.join(root, "scratch-live"),
      writable: [wt],
      keepUserState: false,
      operatorGo: { modCache: path.join(root, "operator-mod"), proxy: "", flags: "", redirect: true },
      sharedCacheDir: shared,
    });
    const res = spawnSync(l.command, l.args, { env: l.env, cwd: wt, encoding: "utf8", stdio: ["ignore", "pipe", "pipe", "pipe"] });
    expect(res.status, res.stderr).toBe(0);
    for (const dir of ["go-build", "go-mod", "golangci-lint"]) expect(statSync(path.join(shared, dir, "entry")).isFile()).toBe(true);
  });
});
