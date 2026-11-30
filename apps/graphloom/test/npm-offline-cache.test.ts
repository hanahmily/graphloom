// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The offline npm fixture check of pr-review-coverage-docker.test.ts: a cache that lacks a package the container's
 * `npm ci --offline` would install (and silently skip, when optional) fails, naming it and the fix; a cache that cannot
 * resolve the lockfile at all fails the same way, never skips. Uses temporary npm caches only, and no network.
 */
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assertCached, cachedContentPath, missingFromNpmCache, offlineLockfile } from "./npm-offline-cache.js";

let tmp: string;
beforeAll(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "gl-npm-offline-"));
});
afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
});

const integrityOf = (text: string): string => `sha512-${createHash("sha512").update(text).digest("base64")}`;

/** A lockfile shaped like the fixture's: vite's rolldown with its per-platform native bindings, all optional. */
function lockfile(): string {
  const pkg = (name: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ version: "1.3.4", resolved: `https://registry.npmjs.org/${name}/-/x.tgz`, integrity: integrityOf(name), ...extra });
  return JSON.stringify({
    name: "fx",
    lockfileVersion: 3,
    packages: {
      "": { name: "fx", devDependencies: { vitest: "4.1.12" } },
      "node_modules/rolldown": pkg("rolldown", { dev: true }),
      "node_modules/@rolldown/binding-linux-x64-gnu": pkg("@rolldown/binding-linux-x64-gnu", { dev: true, optional: true, os: ["linux"], cpu: ["x64"], libc: ["glibc"] }),
      "node_modules/@rolldown/binding-linux-x64-musl": pkg("@rolldown/binding-linux-x64-musl", { dev: true, optional: true, os: ["linux"], cpu: ["x64"], libc: ["musl"] }),
      "node_modules/@rolldown/binding-linux-arm64-gnu": pkg("@rolldown/binding-linux-arm64-gnu", { dev: true, optional: true, os: ["linux"], cpu: ["arm64"], libc: ["glibc"] }),
      "node_modules/@rolldown/binding-darwin-arm64": pkg("@rolldown/binding-darwin-arm64", { dev: true, optional: true, os: ["darwin"], cpu: ["arm64"] }),
      "node_modules/@rolldown/binding-wasm32-wasi": pkg("@rolldown/binding-wasm32-wasi", { dev: true, optional: true, cpu: ["wasm32"] }),
      "node_modules/not-windows": pkg("not-windows", { dev: true, os: ["!win32"] }),
      "node_modules/rolldown/node_modules/bundled": { version: "1.0.0", inBundle: true },
      "node_modules/linked": { resolved: "packages/linked", link: true },
    },
  });
}

/** A temporary npm cache holding the content of exactly these package names. */
async function cacheWith(name: string, packages: string[]): Promise<string> {
  const cache = path.join(tmp, name);
  for (const p of packages) {
    const file = cachedContentPath(cache, integrityOf(p))!;
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, p);
  }
  return cache;
}

const linuxX64 = { os: "linux", cpu: "x64", libc: "glibc" };

describe("the npm cache check of the coverage fixtures", () => {
  it("asks for exactly the packages npm ci installs on the container's platform", async () => {
    const empty = await cacheWith("empty", []);
    expect(missingFromNpmCache(lockfile(), empty, linuxX64)).toEqual(["rolldown@1.3.4", "@rolldown/binding-linux-x64-gnu@1.3.4", "not-windows@1.3.4"]);
    expect(missingFromNpmCache(lockfile(), empty, { os: "linux", cpu: "arm64", libc: "musl" })).toEqual(["rolldown@1.3.4", "not-windows@1.3.4"]);
    expect(missingFromNpmCache(lockfile(), empty, { os: "darwin", cpu: "arm64" })).toEqual(["rolldown@1.3.4", "@rolldown/binding-darwin-arm64@1.3.4", "not-windows@1.3.4"]);
  });

  it("passes a cache that holds them all, whatever it lacks for other platforms", async () => {
    const full = await cacheWith("full", ["rolldown", "@rolldown/binding-linux-x64-gnu", "not-windows"]);
    expect(missingFromNpmCache(lockfile(), full, linuxX64)).toEqual([]);
    expect(() => assertCached(lockfile(), full, linuxX64)).not.toThrow();
  });

  it("fails, naming the missing native binding and the fix, when only the binding is not cached", async () => {
    const partial = await cacheWith("partial", ["rolldown", "not-windows"]);
    expect(() => assertCached(lockfile(), partial, linuxX64)).toThrow(
      `the npm cache ${partial} lacks 1 package(s) the sandbox's npm ci --offline needs on linux-x64-glibc, so it would skip them and vitest would fail: @rolldown/binding-linux-x64-gnu@1.3.4. run scripts/ci/warm-coverage-caches.sh (with network) to fill it, or add them with npm cache add '@rolldown/binding-linux-x64-gnu@1.3.4'`,
    );
  });

  it("fails, with npm's error and the fix, when an empty npm cache cannot resolve the lockfile offline", async () => {
    const dir = path.join(tmp, "project");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "package.json"), `${JSON.stringify({ name: "fx", private: true, devDependencies: { vitest: "4.1.12" } })}\n`);
    const cache = await cacheWith("offline-empty", []);
    expect(() => offlineLockfile(dir, linuxX64, { ...process.env, npm_config_cache: cache, npm_config_update_notifier: "false" })).toThrow(
      new RegExp(`could not resolve project's lockfile offline from the npm cache ${cache.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: .*ENOTCACHED.*scripts/ci/warm-coverage-caches\\.sh`, "s"),
    );
  }, 60_000);
});
