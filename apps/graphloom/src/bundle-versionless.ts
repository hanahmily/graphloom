// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * A bundle's version-independent digest (docs/design-loop.md section 11, "Version-only changes"): a content digest over every
 * file of the resolved bundle directory, with the bundle's own version stamps normalized, so two bundles that differ only in
 * their version number hash the same and any other difference (built JavaScript, sources, the manifest's topology, contracts
 * and requirements, profiles, vendored files and tools, the lockfile's dependencies) does not.
 *
 * The files are those the hub's submission bundle digest covers (`digestExecutorSource`: every file, `node_modules` and `.git`
 * skipped), with each file's executable bit, and a link recorded by its target rather than refused.
 *
 * Generic bundle handling: it names no plugin, graph or field of one beyond the manifest's `version`, npm's `package.json` and
 * `package-lock.json`, and the version stamps a release's version bump writes (docs/design-release.md section 6, "What the
 * bump writes"). Every path is hashed with its bytes, so an added, removed or renamed file is a difference.
 */
import { createHash } from "node:crypto";
import { lstat, readdir, readlink } from "node:fs/promises";
import path from "node:path";
import { readRegularFile } from "./safe-read.js";

/** The digest's format: a stored digest of another format is never compared (it reads as "no digest", today's behaviour). */
export const VERSIONLESS_FORMAT = "v1";
const MAX_FILES = 20_000;
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_BYTES = 512 * 1024 * 1024;
const MAX_DEPTH = 32;
/** GraphLoom's own SDK: a bundle's local dependency on it moves with the product version, and the install supplies it. */
const SDK_PACKAGE = "@graphloom/sdk";
const SOURCE = /\.(?:[cm]?[jt]s|tsx|jsx)$/;

export interface VersionlessBundle {
  /** `v1:` and the sha256 of the normalized listing. */
  versionlessDigest: string;
  /** sha256 of the manifest's bytes as this pass read them (what the loop's capture and tick compare first). */
  manifestDigest: string;
  version: string;
}

const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * JSON re-serialized as parsed, so whitespace and layout do not count. Key order is kept: it can carry meaning (Node resolves
 * a package's conditional `exports` in property order).
 */
const canonical = (value: unknown): string => JSON.stringify(value);

/**
 * The bytes of `rel` with the bundle's version stamps taken out, given the bundle's own `version` (the manifest's):
 * - `graphloom.manifest.json`: without `version` and `digests` (the digests are of files this pass hashes itself);
 * - the top-level `package.json`: without `version`;
 * - the top-level `package-lock.json`: without its own `version`, the root entry's (`packages[""]`) and that of the local
 *   entry of GraphLoom's own SDK (a `packages` key not under `node_modules/` whose `name` is `@graphloom/sdk`: the install
 *   supplies it and its version is the product's, docs/design-release.md section 3.1). Every other entry keeps its version:
 *   a registry entry with its `resolved` and `integrity`, and any other local (`file:`) dependency, whose files the bundle
 *   does not hold, so its version is the only evidence of a change to it;
 * - a JavaScript or TypeScript file (`.js`, `.mjs`, `.cjs`, `.ts`, `.mts`, `.cts`, `.d.ts`, `.jsx`, `.tsx`): a line that is
 *   a version stamp and nothing else has its version replaced by a placeholder. A stamp line is a declaration
 *   ending in `;` (`export const GRAPH_VERSION = "0.35.0";`, `export declare const GRAPH_VERSION = "0.35.0";`, with `let` or
 *   `var`, an optional `: string`) or a property ending in `,` or followed by a line that starts with `}` (`version: "0.1.3",`,
 *   `"version": "0.1.3"`), whose name contains `version` in any case and whose value is a whole quoted string literal equal to
 *   the bundle's own version. Whole, terminated lines only, so the version inside a regular expression, a call, a longer
 *   string or an expression that continues on the next line is never replaced. Only the bundle's own version is replaced, so a
 *   stamp that changes to anything else, a literal under another name, or one left at the old version still differs.
 * Anything else is hashed as it is. A JSON file named above that does not parse is hashed as it is.
 */
function normalized(rel: string, bytes: Buffer, version: string): Buffer | string {
  if (rel === "graphloom.manifest.json" || rel === "package.json" || rel === "package-lock.json") {
    let value: unknown;
    try { value = JSON.parse(bytes.toString("utf8")); } catch { return bytes; }
    if (value === null || typeof value !== "object" || Array.isArray(value)) return bytes;
    const object = { ...(value as Record<string, unknown>) };
    delete object.version;
    if (rel === "graphloom.manifest.json") delete object.digests;
    if (rel === "package-lock.json" && object.packages !== null && typeof object.packages === "object" && !Array.isArray(object.packages)) {
      object.packages = Object.fromEntries(Object.entries(object.packages as Record<string, unknown>).map(([key, entry]) => {
        if (key.split("/").includes("node_modules") || entry === null || typeof entry !== "object" || Array.isArray(entry)) return [key, entry];
        if (key !== "" && (entry as { name?: unknown }).name !== SDK_PACKAGE) return [key, entry];
        const { version: _version, ...rest } = entry as Record<string, unknown>;
        void _version;
        return [key, rest];
      }));
    }
    return canonical(object);
  }
  if (SOURCE.test(rel)) {
    const text = bytes.toString("utf8");
    if (!Buffer.from(text, "utf8").equals(bytes)) return bytes;
    const v = escape(version);
    const declaration = new RegExp(`^([ \\t]*(?:export[ \\t]+)?(?:declare[ \\t]+)?(?:const|let|var)[ \\t]+([A-Za-z_$][\\w$]*)[ \\t]*(?::[ \\t]*string[ \\t]*)?=[ \\t]*)(["'])${v}\\3([ \\t]*;[ \\t]*\\r?)$`, "gm");
    const property = new RegExp(`^([ \\t]*([A-Za-z_$][\\w$]*|"[A-Za-z_$][\\w$]*"|'[A-Za-z_$][\\w$]*')[ \\t]*:[ \\t]*)(["'])${v}\\3([ \\t]*(?:,[ \\t]*\\r?$|\\r?(?=\\n[ \\t]*\\})))`, "gm");
    const stamp = (whole: string, head: string, name: string, quote: string, tail: string) => /version/i.test(name) ? `${head}${quote}\u0000bundle-version\u0000${quote}${tail}` : whole;
    return text.replace(declaration, stamp).replace(property, stamp);
  }
  return bytes;
}

/**
 * The version-independent digest of the bundle at `directory` (a resolved directory, not a link). Walks it without following
 * links (a link is hashed as its target's text), skips every `node_modules` and `.git` directory, and refuses (throws) anything that is
 * not a regular file, directory or link, more than 20 000 files, a file over 64 MiB or 512 MiB in all: a caller treats a
 * refusal as "no digest", so the loop falls back to blocking on the manifest digest.
 */
export async function versionlessDigest(directory: string): Promise<VersionlessBundle> {
  const manifestBytes = await readRegularFile(path.join(directory, "graphloom.manifest.json"), 1024 * 1024, { follow: false, what: "manifest" });
  let manifest: unknown;
  try { manifest = JSON.parse(manifestBytes.toString("utf8")); } catch { throw new Error("the bundle's manifest is not valid JSON"); }
  const version = (manifest as { version?: unknown } | null)?.version;
  if (typeof version !== "string" || version === "") throw new Error("the bundle's manifest has no version");
  const lines: string[] = [];
  let files = 0;
  let total = 0;
  const walk = async (dir: string, prefix: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH) throw new Error(`the bundle is nested deeper than ${MAX_DEPTH} directories`);
    for (const name of (await readdir(dir)).sort()) {
      if (name === "node_modules" || name === ".git") continue;
      const full = path.join(dir, name);
      const rel = prefix === "" ? name : `${prefix}/${name}`;
      const stat = await lstat(full);
      if (++files > MAX_FILES) throw new Error(`the bundle holds more than ${MAX_FILES} files`);
      if (stat.isDirectory()) { await walk(full, rel, depth + 1); continue; }
      if (stat.isSymbolicLink()) { lines.push(`l\0${rel}\0${await readlink(full)}`); continue; }
      if (!stat.isFile()) throw new Error(`${rel} in the bundle is not a regular file, directory or link`);
      // The manifest is the one this pass read and parsed, so the digest and the version belong together.
      const bytes = rel === "graphloom.manifest.json" ? manifestBytes : await readRegularFile(full, MAX_FILE_BYTES, { follow: false, what: "bundle file" });
      total += bytes.length;
      if (total > MAX_TOTAL_BYTES) throw new Error(`the bundle's files exceed ${MAX_TOTAL_BYTES} bytes`);
      lines.push(`f\0${rel}\0${(stat.mode & 0o111) !== 0 ? "x" : "-"}\0${sha256(normalized(rel, bytes, version))}`);
    }
  };
  await walk(directory, "", 0);
  return { versionlessDigest: `${VERSIONLESS_FORMAT}:${sha256(lines.join("\n"))}`, manifestDigest: sha256(manifestBytes), version };
}
