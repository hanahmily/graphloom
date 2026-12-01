// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Whether the npm cache can satisfy a lockfile with no network (docs/design-release.md §6, "Offline npm installs").
 *
 *   node scripts/release/npm-cache.mjs check --lockfile <package-lock.json> --cache <dir>
 *        [--platform <os-cpu[-libc]>] [--for <what installs it>] [--fix <how to fill the cache>]
 *
 * An `npm ci --offline` or `npm i --offline` from a lockfile reads each tarball from npm's cacache by its integrity: a
 * tarball whose content is not there fails the install with ENOTCACHED (or, for an optional package, is skipped without
 * a word), even when the cache's index still names it. This checks, in a second and with no npm or network, that the
 * content of every package the lockfile installs on a platform (default: the platform of the Node running this) is in
 * the cache, and fails naming every one that is not and the fix. The release build runs it before its gate, so a cache
 * gap costs seconds instead of a whole build; apps/graphloom/test/npm-offline-cache.ts uses the same rules.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs, runMain } from "./lib.mjs";

/** npm-install-checks' rule: a `!value` names an excluded value; with any plain values, the current one must be among them. */
function allows(list, value) {
  if (list === undefined || list.length === 0) return true;
  if (value === undefined) return true;
  if (list.includes(`!${value}`)) return false;
  const wanted = list.filter((v) => !v.startsWith("!"));
  return wanted.length === 0 || wanted.includes(value) || wanted.includes("any");
}

/** Where npm's cacache keeps the content of one integrity hash, or undefined for one that cannot be read. */
export function cachedContentPath(cache, integrity) {
  const first = integrity.trim().split(/\s+/)[0] ?? "";
  const dash = first.indexOf("-");
  if (dash <= 0) return undefined;
  const algorithm = first.slice(0, dash);
  const hex = Buffer.from(first.slice(dash + 1), "base64").toString("hex");
  if (hex.length < 8) return undefined;
  return path.join(cache, "_cacache", "content-v2", algorithm, hex.slice(0, 2), hex.slice(2, 4), hex.slice(4));
}

/**
 * The `name@version` of every package a lockfile (v2 or v3) has npm fetch on a platform whose tarball is not in the
 * npm cache. Not fetched, so not asked for: the root, a workspace or `file:` directory a link points at (its key is not
 * under `node_modules/`), links, bundled packages, `file:` tarballs, and optional packages for another platform. An
 * entry with no `libc` (npm 10 writes none) passes any libc, as it does for `npm ci`, which then fetches both the glibc
 * and the musl builds; asking for both errs on the safe side.
 */
export function missingFromNpmCache(lockfileText, cache, platform) {
  const lock = JSON.parse(lockfileText);
  if (lock.packages === undefined) throw new Error("the lockfile has no `packages` section (lockfileVersion 2 or 3 is needed)");
  const missing = [];
  for (const [key, entry] of Object.entries(lock.packages)) {
    const at = key.lastIndexOf("node_modules/");
    if (at < 0 || entry.link === true || entry.inBundle === true) continue;
    if (typeof entry.resolved === "string" && entry.resolved.startsWith("file:")) continue;
    if (!allows(entry.os, platform.os) || !allows(entry.cpu, platform.cpu)) continue;
    if (platform.os === "linux" && !allows(entry.libc, platform.libc)) continue;
    const name = entry.name ?? key.slice(at + "node_modules/".length);
    const content = entry.integrity === undefined ? undefined : cachedContentPath(cache, entry.integrity);
    if (content === undefined || !existsSync(content)) missing.push(`${name}@${entry.version ?? "?"}`);
  }
  return missing;
}

/** The platform npm installs for on this Node: os, cpu, and on Linux the libc. */
export function hostNpmPlatform() {
  if (process.platform !== "linux") return { os: process.platform, cpu: process.arch };
  const header = process.report.getReport().header;
  return { os: process.platform, cpu: process.arch, libc: header.glibcVersionRuntime ? "glibc" : "musl" };
}

/** Parses `linux-x64-glibc`, `linux-arm64-musl`, `darwin-arm64`. */
export function parsePlatform(text) {
  const [os, cpu, libc, ...rest] = text.split("-");
  if (!os || !cpu || rest.length > 0 || (libc !== undefined && libc !== "glibc" && libc !== "musl")) {
    throw new Error(`--platform must look like linux-x64-glibc or darwin-arm64, not ${JSON.stringify(text)}`);
  }
  return libc === undefined ? { os, cpu } : { os, cpu, libc };
}

export function platformName(platform) {
  return `${platform.os}-${platform.cpu}${platform.libc === undefined ? "" : `-${platform.libc}`}`;
}

/** The error a cache lacking `missing` gets: every package, the cache, and the fix. */
export function missingMessage({ missing, cache, platform, what, fix }) {
  return (
    `the npm cache ${cache} lacks ${missing.length} package(s) that ${what} installs on ${platformName(platform)}, so it would fail with ENOTCACHED: ` +
    `${missing.join(", ")}. ${fix}, or add them with npm cache add ${missing.map((m) => `'${m}'`).join(" ")}`
  );
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  runMain(async () => {
    const { flags, positional } = parseArgs(process.argv.slice(2));
    if (positional[0] !== "check" || !flags.lockfile || !flags.cache) {
      throw new Error("usage: npm-cache.mjs check --lockfile <package-lock.json> --cache <dir> [--platform <os-cpu[-libc]>] [--for <what>] [--fix <how>]");
    }
    const platform = flags.platform ? parsePlatform(flags.platform) : hostNpmPlatform();
    const missing = missingFromNpmCache(readFileSync(flags.lockfile, "utf8"), flags.cache, platform);
    if (missing.length > 0) {
      const what = flags.for ?? `npm ci --offline of ${flags.lockfile}`;
      const fix = flags.fix ?? "fill the cache (with network)";
      throw new Error(missingMessage({ missing, cache: flags.cache, platform, what, fix }));
    }
    console.log(`npm cache ${flags.cache} holds every package ${flags.lockfile} installs on ${platformName(platform)}`);
  });
}
