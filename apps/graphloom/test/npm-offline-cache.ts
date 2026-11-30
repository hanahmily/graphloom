// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The offline npm fixtures of pr-review-coverage-docker.test.ts: a lockfile resolved from the operator's npm cache with no
 * network, and a check that the cache holds every tarball that lockfile makes the sandbox's `npm ci --offline` install
 * on the container's platform. `npm ci` skips an optional dependency it cannot fetch without a word, so a missing native
 * binding (for example `@rolldown/binding-linux-x64-gnu`) would otherwise surface only as vitest failing in the container.
 * Either step that cannot be met fails with the packages it lacks and the fix, never a skip.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/** The command that fills the caches, with network, before the Docker tests run. */
export const WARM_FIX = "run scripts/ci/warm-coverage-caches.sh (with network) to fill it";

/** The platform `npm ci` installs for, as npm's own os/cpu/libc checks see it. */
export interface NpmPlatform {
  os: string;
  cpu: string;
  /** glibc or musl on Linux; undefined elsewhere. */
  libc?: string;
}

interface LockEntry {
  name?: string;
  version?: string;
  integrity?: string;
  link?: boolean;
  inBundle?: boolean;
  os?: string[];
  cpu?: string[];
  libc?: string[];
}

/** npm-install-checks' rule: a `!value` names an excluded value; with any plain values, the current one must be among them. */
function allows(list: string[] | undefined, value: string | undefined): boolean {
  if (list === undefined || list.length === 0) return true;
  if (value === undefined) return true;
  if (list.includes(`!${value}`)) return false;
  const wanted = list.filter((v) => !v.startsWith("!"));
  return wanted.length === 0 || wanted.includes(value) || wanted.includes("any");
}

/** Where npm's cacache keeps the content of one integrity hash, or undefined for one that cannot be read. */
export function cachedContentPath(cache: string, integrity: string): string | undefined {
  const first = integrity.trim().split(/\s+/)[0] ?? "";
  const dash = first.indexOf("-");
  if (dash <= 0) return undefined;
  const algorithm = first.slice(0, dash);
  const hex = Buffer.from(first.slice(dash + 1), "base64").toString("hex");
  if (hex.length < 8) return undefined;
  return path.join(cache, "_cacache", "content-v2", algorithm, hex.slice(0, 2), hex.slice(2, 4), hex.slice(4));
}

/**
 * The `name@version` of every package a lockfile (v2 or v3) has `npm ci` fetch on a platform whose tarball is not in the
 * npm cache: links, bundled packages and optional packages for another platform are not fetched, so not asked for. An
 * entry with no `libc` (npm 10 writes none) passes any libc, as it does for `npm ci`, which then fetches both the glibc
 * and the musl builds; asking for both errs on the safe side.
 */
export function missingFromNpmCache(lockfileText: string, cache: string, platform: NpmPlatform): string[] {
  const lock = JSON.parse(lockfileText) as { packages?: Record<string, LockEntry> };
  if (lock.packages === undefined) throw new Error("the lockfile has no `packages` section (lockfileVersion 2 or 3 is needed)");
  const missing: string[] = [];
  for (const [key, entry] of Object.entries(lock.packages)) {
    if (key === "" || entry.link === true || entry.inBundle === true) continue;
    if (!allows(entry.os, platform.os) || !allows(entry.cpu, platform.cpu)) continue;
    if (platform.os === "linux" && !allows(entry.libc, platform.libc)) continue;
    const name = entry.name ?? key.slice(key.lastIndexOf("node_modules/") + "node_modules/".length);
    const content = entry.integrity === undefined ? undefined : cachedContentPath(cache, entry.integrity);
    if (content === undefined || !existsSync(content)) missing.push(`${name}@${entry.version ?? "?"}`);
  }
  return missing;
}

/** The npm cache `npm` resolves (npm_config_cache or the user's config), as the plugin's probe reads it. */
export function npmCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  const r = spawnSync("npm", ["config", "get", "cache"], { cwd: "/", encoding: "utf8", env });
  const dir = r.stdout?.trim() ?? "";
  if (r.status !== 0 || dir === "") throw new Error(`npm config get cache failed: ${(r.stderr ?? "").trim()}`);
  return dir;
}

/** The platform a Docker image's own Node reports, which is the platform its `npm ci` installs for. */
export function imageNpmPlatform(image: string): NpmPlatform {
  const script = "const h=process.report.getReport().header;console.log([process.platform,process.arch,process.platform==='linux'?(h.glibcVersionRuntime?'glibc':'musl'):''].join(' '))";
  const r = spawnSync("docker", ["run", "--rm", "--network", "none", "--entrypoint", "node", image, "-e", script], { encoding: "utf8", timeout: 120_000 });
  const [os, cpu, libc] = (r.stdout ?? "").trim().split(" ");
  if (r.status !== 0 || os === undefined || cpu === undefined || os === "") throw new Error(`could not read the platform of ${image}: ${(r.stderr ?? "").trim() || `exit ${r.status}`}`);
  return libc === undefined || libc === "" ? { os, cpu } : { os, cpu, libc };
}

/**
 * Writes `dir`'s package-lock.json from the npm cache alone (`npm install --package-lock-only --offline`), then checks the
 * cache holds every package that lockfile installs on `platform`. Throws, naming what is missing and the fix, when not.
 */
export function offlineLockfile(dir: string, platform: NpmPlatform, env: NodeJS.ProcessEnv = process.env): void {
  const cache = npmCacheDir(env);
  const r = spawnSync("npm", ["install", "--package-lock-only", "--offline", "--include=dev", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: dir, encoding: "utf8", env });
  if (r.status !== 0) {
    const version = spawnSync("npm", ["--version"], { encoding: "utf8", env }).stdout?.trim();
    const error = (r.stderr ?? "").split("\n").filter((l) => /npm (error|ERR!)/.test(l) && !/complete log/.test(l)).slice(0, 4).join("; ");
    throw new Error(`npm ${version} could not resolve ${path.basename(dir)}'s lockfile offline from the npm cache ${cache}: ${error || `exit ${r.status}`}. If the cache lacks the packages, ${WARM_FIX}; an error inside npm's resolver (npm 10.8.2's \`reading 'edgesOut'\`, for one) may also need a newer npm`);
  }
  assertCached(readFileSync(path.join(dir, "package-lock.json"), "utf8"), cache, platform);
}

/** Throws, naming each package and the fix, when the npm cache lacks a package the lockfile installs on `platform`. */
export function assertCached(lockfileText: string, cache: string, platform: NpmPlatform): void {
  const missing = missingFromNpmCache(lockfileText, cache, platform);
  if (missing.length > 0) {
    const where = `${platform.os}-${platform.cpu}${platform.libc === undefined ? "" : `-${platform.libc}`}`;
    throw new Error(`the npm cache ${cache} lacks ${missing.length} package(s) the sandbox's npm ci --offline needs on ${where}, so it would skip them and vitest would fail: ${missing.join(", ")}. ${WARM_FIX}, or add them with npm cache add ${missing.map((m) => `'${m}'`).join(" ")}`);
  }
}
