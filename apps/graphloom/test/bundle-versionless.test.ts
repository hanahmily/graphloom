// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { execFileSync } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { versionlessDigest } from "../src/bundle-versionless.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

/** A bundle at `version` shaped like a shipped one: manifest, package.json, lockfile with a local SDK entry, sources, dist, a vendored file. */
async function bundle(version: string, sdk = "0.2.39"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gl-versionless-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, "graphloom.manifest.json"), `${JSON.stringify({ graphId: "g", version, sdkProtocol: 2, loop: { protocol: 1, reads: ["acme/list"] }, entryPoints: { createGraph: "./dist/index.js" }, digests: { sourceTree: `tree-${version}`, files: { "package.json": `pkg-${version}` } } }, null, 2)}\n`);
  await writeFile(path.join(dir, "package.json"), `${JSON.stringify({ name: "@acme/g", version, dependencies: { "@graphloom/sdk": "file:../../../packages/sdk", left: "^1.2.0" } }, null, 2)}\n`);
  await writeFile(path.join(dir, "package-lock.json"), `${JSON.stringify({
    name: "@acme/g", version: "0.17.1", lockfileVersion: 3,
    packages: {
      "": { name: "@acme/g", version: "0.17.1", dependencies: { left: "^1.2.0" } },
      "../../../packages/sdk": { name: "@graphloom/sdk", version: sdk },
      "../helper": { name: "@acme/helper", version: "1.0.0" },
      "node_modules/left": { version: "1.2.3", resolved: "https://registry.npmjs.org/left/-/left-1.2.3.tgz", integrity: "sha512-aaa" },
    },
  }, null, 2)}\n`);
  await mkdir(path.join(dir, "src"));
  await mkdir(path.join(dir, "dist"));
  await mkdir(path.join(dir, "vendor", "skill"), { recursive: true });
  await writeFile(path.join(dir, "src", "graph.ts"), `export const GRAPH_VERSION = "${version}";\nexport const definition = {\n  graphId: "g",\n  version: '${version}',\n  protocol: "1.0.0",\n};\n`);
  await writeFile(path.join(dir, "dist", "index.js"), `export const GRAPH_VERSION = "${version}";\nexport function createGraph() { return { version: GRAPH_VERSION }; }\n`);
  await writeFile(path.join(dir, "dist", "index.d.ts"), `export declare const GRAPH_VERSION = "${version}";\n`);
  await writeFile(path.join(dir, "vendor", "skill", "SKILL.md"), "# a vendored skill\n");
  return dir;
}
const digestOf = async (dir: string) => (await versionlessDigest(dir)).versionlessDigest;

describe("the version-independent digest of a bundle", () => {
  it("is the same for two bundles that differ only in their version stamps, the lockfile's local versions and JSON layout", async () => {
    const a = await bundle("0.35.0", "0.2.39");
    const b = await bundle("0.35.1", "0.2.40");
    const found = await versionlessDigest(a);
    expect(found).toMatchObject({ version: "0.35.0", versionlessDigest: expect.stringMatching(/^v1:[0-9a-f]{64}$/) });
    expect(await digestOf(b)).toBe(found.versionlessDigest);
    // A reformatted manifest is the same manifest.
    const manifest = JSON.parse(await readFile(path.join(b, "graphloom.manifest.json"), "utf8")) as Record<string, unknown>;
    await writeFile(path.join(b, "graphloom.manifest.json"), JSON.stringify(manifest));
    expect(await digestOf(b)).toBe(found.versionlessDigest);
  });

  it("normalizes only whole stamp lines: declarations and properties named for a version, with or without a type or quotes", async () => {
    const a = await bundle("1.0.0");
    const b = await bundle("1.0.1");
    const stamps = (v: string) => `export const GRAPH_VERSION: string = "${v}";\nlet pluginVersion = '${v}';\nconst meta = {\n  "version": "${v}",\n  apiVersion: '${v}'\n};\n`;
    await writeFile(path.join(a, "src", "stamps.ts"), stamps("1.0.0"));
    await writeFile(path.join(b, "src", "stamps.ts"), stamps("1.0.1"));
    expect(await digestOf(b)).toBe(await digestOf(a));
  });

  it("ignores node_modules and .git", async () => {
    const a = await bundle("1.0.0");
    const b = await bundle("1.0.1");
    await mkdir(path.join(b, "node_modules", "x"), { recursive: true });
    await writeFile(path.join(b, "node_modules", "x", "index.js"), "changed");
    await mkdir(path.join(b, ".git"));
    await writeFile(path.join(b, ".git", "HEAD"), "ref");
    expect(await digestOf(b)).toBe(await digestOf(a));
  });

  const changes: Array<[string, (dir: string) => Promise<void>]> = [
    ["built JavaScript", (dir) => writeFile(path.join(dir, "dist", "index.js"), `export const GRAPH_VERSION = "1.0.1";\nexport function createGraph() { return { version: GRAPH_VERSION, more: 1 }; }\n`)],
    ["a source file", (dir) => writeFile(path.join(dir, "src", "graph.ts"), `export const GRAPH_VERSION = "1.0.1";\nexport const definition = {\n  graphId: "g",\n  version: '1.0.1',\n  protocol: "1.0.1",\n};\n`)],
    ["a version-like literal that is not the bundle's own version", (dir) => writeFile(path.join(dir, "dist", "index.d.ts"), `export declare const GRAPH_VERSION = "1.0.2";\n`)],
    ["the manifest's topology or contracts", async (dir) => {
      const file = path.join(dir, "graphloom.manifest.json");
      const m = JSON.parse(await readFile(file, "utf8")) as { loop: { reads: string[] } };
      m.loop.reads.push("acme/more");
      await writeFile(file, JSON.stringify(m));
    }],
    ["a dependency range in package.json", async (dir) => {
      const file = path.join(dir, "package.json");
      const p = JSON.parse(await readFile(file, "utf8")) as { dependencies: Record<string, string> };
      p.dependencies.left = "^1.3.0";
      await writeFile(file, JSON.stringify(p));
    }],
    ["a registry entry in the lockfile", async (dir) => {
      const file = path.join(dir, "package-lock.json");
      const l = JSON.parse(await readFile(file, "utf8")) as { packages: Record<string, { version?: string; integrity?: string }> };
      l.packages["node_modules/left"]!.version = "1.2.4";
      await writeFile(file, JSON.stringify(l));
    }],
    ["the order of package.json's conditional exports", async (dir) => {
      const file = path.join(dir, "package.json");
      const p = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
      await writeFile(file, JSON.stringify({ ...p, exports: { ".": { default: "./fallback.js", node: "./node.js" } } }));
    }],
    ["a regular expression that quotes the version", (dir) => writeFile(path.join(dir, "dist", "index.d.ts"), `export declare const GRAPH_VERSION = "1.0.1";\nexport const pattern = /version="1.0.1"/;\n`)],
    ["a call that passes the version inline", (dir) => writeFile(path.join(dir, "dist", "index.d.ts"), `export declare const GRAPH_VERSION = "1.0.1";\nconfigure({ version: "1.0.1" });\n`)],
    ["a local file: dependency other than the SDK (its version is the only evidence)", async (dir) => {
      const file = path.join(dir, "package-lock.json");
      const l = JSON.parse(await readFile(file, "utf8")) as { packages: Record<string, { name?: string; version?: string }> };
      l.packages["../helper"]!.version = "2.0.0";
      await writeFile(file, JSON.stringify(l));
    }],
    ["a declaration whose expression continues on the next line", (dir) => writeFile(path.join(dir, "src", "graph.ts"), `export const GRAPH_VERSION = "1.0.1";\nconst isOne = "1.0.1"\n  === "1.0.0";\nexport const definition = {\n  graphId: "g",\n  version: '1.0.1',\n  protocol: "1.0.0",\n};\n`)],
    ["a property whose expression continues on the next line", (dir) => writeFile(path.join(dir, "src", "graph.ts"), `export const GRAPH_VERSION = "1.0.1";\nexport const definition = {\n  graphId: "g",\n  version: '1.0.1'\n    + "-x",\n  protocol: "1.0.0",\n};\n`)],
    ["a vendored file", (dir) => writeFile(path.join(dir, "vendor", "skill", "SKILL.md"), "# a changed skill\n")],
    ["an added file", (dir) => writeFile(path.join(dir, "dist", "extra.js"), "")],
    ["a removed file", (dir) => rm(path.join(dir, "vendor", "skill", "SKILL.md"))],
    ["a renamed file", (dir) => rename(path.join(dir, "vendor", "skill", "SKILL.md"), path.join(dir, "vendor", "skill", "README.md"))],
    ["a file's executable bit", (dir) => chmod(path.join(dir, "dist", "index.js"), 0o755)],
    ["a link's target", (dir) => symlink("../src", path.join(dir, "dist", "src"))],
  ];
  it.each(changes)("differs when %s changed with the version", async (what, change) => {
    const a = await bundle("1.0.0");
    const b = await bundle("1.0.1");
    // The baseline holds the same construct at its own version, so only the change (or the stamp rule's refusal) differs.
    if (what.startsWith("the order")) {
      const p = JSON.parse(await readFile(path.join(a, "package.json"), "utf8")) as Record<string, unknown>;
      await writeFile(path.join(a, "package.json"), JSON.stringify({ ...p, exports: { ".": { node: "./node.js", default: "./fallback.js" } } }));
    }
    if (what.startsWith("a regular expression")) await writeFile(path.join(a, "dist", "index.d.ts"), `export declare const GRAPH_VERSION = "1.0.0";\nexport const pattern = /version="1.0.0"/;\n`);
    if (what.startsWith("a declaration whose")) await writeFile(path.join(a, "src", "graph.ts"), `export const GRAPH_VERSION = "1.0.0";\nconst isOne = "1.0.0"\n  === "1.0.0";\nexport const definition = {\n  graphId: "g",\n  version: '1.0.0',\n  protocol: "1.0.0",\n};\n`);
    if (what.startsWith("a property whose")) await writeFile(path.join(a, "src", "graph.ts"), `export const GRAPH_VERSION = "1.0.0";\nexport const definition = {\n  graphId: "g",\n  version: '1.0.0'\n    + "-x",\n  protocol: "1.0.0",\n};\n`);
    if (what.startsWith("a call")) await writeFile(path.join(a, "dist", "index.d.ts"), `export declare const GRAPH_VERSION = "1.0.0";\nconfigure({ version: "1.0.0" });\n`);
    await change(b);
    expect(await digestOf(b)).not.toBe(await digestOf(a));
  });

  it("differs when an unrelated literal equal to the old version is left behind (a version-only change it cannot prove)", async () => {
    const a = await bundle("1.0.0");
    const b = await bundle("1.0.1");
    await writeFile(path.join(a, "dist", "sample.js"), `export const sample = {\n  version: "1.0.0",\n};\n`);
    await cp(path.join(a, "dist", "sample.js"), path.join(b, "dist", "sample.js"));
    expect(await digestOf(b)).not.toBe(await digestOf(a));
  });

  it("refuses a bundle holding a FIFO, and one whose manifest has no version", async () => {
    const a = await bundle("1.0.0");
    execFileSync("mkfifo", [path.join(a, "dist", "pipe")]);
    await expect(versionlessDigest(a)).rejects.toThrow(/not a regular file, directory or link/);
    const b = await bundle("1.0.0");
    await writeFile(path.join(b, "graphloom.manifest.json"), JSON.stringify({ graphId: "g" }));
    await expect(versionlessDigest(b)).rejects.toThrow(/no version/);
  });
});
