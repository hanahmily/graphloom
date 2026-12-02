// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * `release.sh prepare` and `publish` (docs/design-release.md §3, §6 steps 1,
 * 2, 9, and 10, phase R5), and the helpers in `scripts/release/prepare.mjs`.
 * Each end-to-end test runs the real release.sh in a small fixture
 * repository with its own bare remote, a stub `gh` (`scripts/release/stub-gh.sh`)
 * in place of GitHub, and a throwaway signing key. Nothing here touches the
 * network, the real repository, its remote, or a real release.
 */
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { chmod, copyFile, cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const prepareModule = path.join(repoRoot, "scripts", "release", "prepare.mjs");
const HEADER = "// SPDX-License-Identifier: Apache-2.0\n// Copyright 2026 Hongtao Gao and the GraphLoom contributors\n";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let P: any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let G: any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let A: any;
beforeAll(async () => {
  P = await import(pathToFileURL(prepareModule).href);
  G = await import(pathToFileURL(path.join(repoRoot, "scripts", "release", "gate.mjs")).href);
  A = await import(pathToFileURL(path.join(repoRoot, "scripts", "release", "assemble.mjs")).href);
});

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    spawnSync("chmod", ["-R", "u+w", dir]);
    await rm(dir, { recursive: true, force: true });
  }
});

async function tempDir(): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "gl-release-publish-")));
  dirs.push(dir);
  return dir;
}

/** release.sh's work directories left under `tmp` (its TMPDIR). */
function workDirs(tmp: string): string[] {
  return readdirSync(tmp).filter((name) => /^graphloom-release-[A-Za-z0-9]{6}$/.test(name));
}

const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

function must(r: SpawnSyncReturns<string>, what: string): string {
  if (r.status !== 0) throw new Error(`${what} exited ${r.status}\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  return r.stdout;
}

const COMPLETE_SECTION = (version: string) => `## [${version}] - 2026-10-27

The release.

### Added

- Something an operator notices.

### Upgrade notes

- **State format:** 1, no migrations.
- **Configuration:** unchanged.
- **SDK protocol:** 1.
- **Node:** ${process.versions.node}.
- **Digests:** none changed.
`;

describe("prepare.mjs helpers (§3, §6 step 2)", () => {
  it("bumps the lockstep versions and the dependencies on them, never a file: link, an executor, a plugin, or testkit", async () => {
    const root = await tempDir();
    await writeJson(path.join(root, "package.json"), { name: "graphloom", version: "0.0.0", workspaces: ["packages/*", "executors/*", "apps/*", "examples/plugins/*"] });
    await writeJson(path.join(root, "packages/sdk/package.json"), { name: "@graphloom/sdk", version: "0.0.0" });
    await writeJson(path.join(root, "packages/runner/package.json"), { name: "@graphloom/runner", version: "0.0.0", dependencies: { "@graphloom/sdk": "0.0.0", other: "^1.0.0" } });
    await writeJson(path.join(root, "packages/testkit/package.json"), { name: "@graphloom/testkit", version: "0.0.0", devDependencies: { "@graphloom/runner": "0.0.0" } });
    await writeJson(path.join(root, "apps/graphloom/package.json"), { name: "@graphloom/cli", version: "0.0.0", dependencies: { "@graphloom/sdk": "0.0.0", "@graphloom/executor-command": "0.1.0" } });
    await writeJson(path.join(root, "executors/command/package.json"), { name: "@graphloom/executor-command", version: "0.1.0", dependencies: { "@graphloom/sdk": "0.0.0" } });
    await writeJson(path.join(root, "examples/plugins/hello/package.json"), { name: "@graphloom/plugin-hello", version: "0.1.0", dependencies: { "@graphloom/sdk": "file:../../../packages/sdk" } });
    await writeJson(path.join(root, "examples/plugins/hello/package-lock.json"), {
      name: "@graphloom/plugin-hello",
      lockfileVersion: 3,
      packages: { "": { name: "@graphloom/plugin-hello", version: "0.1.0" }, "../../../packages/sdk": { name: "@graphloom/sdk", version: "0.0.0" }, "node_modules/@graphloom/sdk": { resolved: "../../../packages/sdk", link: true } },
    });
    const changed = P.bumpVersions(root, "0.1.0");
    expect(changed.sort()).toEqual(
      ["package.json", "packages/sdk/package.json", "packages/runner/package.json", "packages/testkit/package.json", "apps/graphloom/package.json", "executors/command/package.json", "examples/plugins/hello/package-lock.json"].sort(),
    );
    const read = (rel: string) => JSON.parse(readFileSync(path.join(root, rel), "utf8"));
    expect(read("package.json").version).toBe("0.1.0");
    expect(read("packages/runner/package.json")).toMatchObject({ version: "0.1.0", dependencies: { "@graphloom/sdk": "0.1.0", other: "^1.0.0" } });
    expect(read("packages/testkit/package.json")).toMatchObject({ version: "0.0.0", devDependencies: { "@graphloom/runner": "0.1.0" } });
    expect(read("apps/graphloom/package.json").dependencies).toEqual({ "@graphloom/sdk": "0.1.0", "@graphloom/executor-command": "0.1.0" });
    expect(read("executors/command/package.json")).toMatchObject({ version: "0.1.0", dependencies: { "@graphloom/sdk": "0.1.0" } });
    expect(read("examples/plugins/hello/package.json").dependencies["@graphloom/sdk"]).toBe("file:../../../packages/sdk");
    expect(read("examples/plugins/hello/package-lock.json").packages["../../../packages/sdk"].version).toBe("0.1.0");
    expect(P.bumpVersions(root, "0.1.0")).toEqual([]);
  });

  it("drafts a section with TODO markers, which the check refuses until each upgrade note is filled in", () => {
    const draft = P.insertSection("# Changelog\n\nPreamble.\n", P.draftSection("0.2.0", "2026-11-01", ["feat(cli): a new flag", "fix: a crash", "docs: a page"], { node: "24.22.1" }));
    expect(draft).toMatch(/^# Changelog\n\nPreamble\.\n\n## \[0\.2\.0\] - 2026-11-01\n/);
    expect(draft).toContain("### Added\n\n- a new flag\n");
    expect(draft).toContain("### Fixed\n\n- a crash\n");
    expect(draft).toContain("### Changed\n\n- docs: a page\n");
    expect(draft).toContain("- **Node:** 24.22.1 (bundled).");
    expect(P.checkSection(draft, "0.2.0")).toContain("the 0.2.0 section still has a TODO marker");

    const older = `# Changelog\n\n${COMPLETE_SECTION("0.1.0")}`;
    const both = P.insertSection(older, COMPLETE_SECTION("0.2.0"));
    expect(both.indexOf("## [0.2.0]")).toBeLessThan(both.indexOf("## [0.1.0]"));
    expect(P.checkSection(both, "0.2.0")).toEqual([]);
    expect(P.checkSection(both, "0.3.0")).toEqual(['CHANGELOG.md has no "## [0.3.0]" section']);
    const noNode = both.replace(/^- \*\*Node:\*\*.*$/m, "");
    expect(P.checkSection(noNode, "0.2.0")).toEqual(['the 0.2.0 upgrade notes have no "- **Node:**" entry']);
    const noEntries = COMPLETE_SECTION("0.2.0").replace("### Added", "### Other");
    expect(P.checkSection(noEntries, "0.2.0")).toContain("the 0.2.0 section has no Added, Changed, or Fixed entries");
    expect(P.checkSection(COMPLETE_SECTION("0.2.0").replace(/### Upgrade notes[\s\S]*/, ""), "0.2.0")).toContain('the 0.2.0 section has no "### Upgrade notes"');
  });

  it("writes the components table into the section, replaces it in place, and matches it against release.json", () => {
    const release = {
      executors: [{ package: "@graphloom/executor-github", version: "0.1.0", digest: "a" }, { package: "@graphloom/executor-command", version: "0.2.0", digest: "b" }],
      plugins: [{ graphId: "issue-fix", version: "0.15.0" }, { graphId: "hello", version: "0.1.0" }],
    };
    const table = P.componentsTable(release);
    expect(table.split("\n").slice(1, -1)).toEqual([
      "| Component | Kind | Version |",
      "|---|---|---|",
      "| @graphloom/executor-command | executor | 0.2.0 |",
      "| @graphloom/executor-github | executor | 0.1.0 |",
      "| hello | plugin | 0.1.0 |",
      "| issue-fix | plugin | 0.15.0 |",
    ]);
    const text = `# Changelog\n\n${COMPLETE_SECTION("0.2.0")}\n${COMPLETE_SECTION("0.1.0")}`;
    const once = P.withTable(text, "0.2.0", table);
    expect(once.indexOf("### Components")).toBeLessThan(once.indexOf("## [0.1.0]"));
    expect(P.checkSection(once, "0.2.0", table)).toEqual([]);
    const changed = P.componentsTable({ ...release, plugins: [{ graphId: "hello", version: "0.2.0" }] });
    expect(P.checkSection(once, "0.2.0", changed)).toEqual(["the 0.2.0 components table does not match the components this tree or release.json records"]);
    const twice = P.withTable(once, "0.2.0", changed);
    expect(twice.match(/### Components/g)).toHaveLength(1);
    expect(P.checkSection(twice, "0.2.0", changed)).toEqual([]);
    expect(P.findSection(twice, "0.1.0").body).not.toContain("### Components");
  });

  it("applies the bump rule: a changed digest needs a new version, a new state format a migrator and a fixture, a new protocol a breaking release", () => {
    const previous = {
      version: "0.1.0",
      stateFormat: 1,
      sdk: { sdkProtocol: 1 },
      executors: [{ package: "@graphloom/executor-github", version: "0.1.0", digest: "aaa" }, { package: "@graphloom/executor-command", version: "0.1.0", digest: "bbb" }],
      plugins: [{ graphId: "hello", version: "0.1.0", manifestSha256: "m1", sourceTree: "s1" }],
    };
    const same = structuredClone(previous);
    expect(P.componentProblems(previous, { ...same, version: "0.1.1" })).toEqual([]);
    const changed = {
      ...structuredClone(previous),
      version: "0.1.1",
      executors: [{ package: "@graphloom/executor-github", version: "0.1.0", digest: "ccc" }, { package: "@graphloom/executor-command", version: "0.1.1", digest: "ddd" }, { package: "@graphloom/executor-new", version: "0.1.0", digest: "e" }],
      plugins: [{ graphId: "hello", version: "0.1.0", manifestSha256: "m2", sourceTree: "s1" }],
    };
    expect(P.componentProblems(previous, changed)).toEqual([
      "executor @graphloom/executor-github: its digest changed since 0.1.0, but its version is still 0.1.0; bump it",
      "plugin hello: its manifest changed since 0.1.0, but its version is still 0.1.0; bump it",
    ]);
    const format2 = { ...same, version: "0.2.0", stateFormat: 2 };
    expect(P.componentProblems(previous, format2, { migrates: () => false, fixtures: [] })).toEqual([
      "stateFormat changed from 1 to 2, but there is no migration path from format 1 (§5.2)",
      "stateFormat changed from 1 to 2, but no committed fixture under packages/controller/test/fixtures/state-formats/ is in format 1 (§6 step 8.8)",
    ]);
    expect(P.componentProblems(previous, format2, { migrates: (from: number) => from === 1, fixtures: [{ dir: "v0.1", stateFormat: 1 }] })).toEqual([]);
    expect(P.componentProblems({ ...previous, stateFormat: 2 }, { ...same, version: "0.2.0" })).toEqual(["stateFormat 1 is older than 0.1.0's 2"]);
    expect(P.componentProblems(previous, { ...same, version: "0.1.1", sdk: { sdkProtocol: 2 } })).toEqual([
      "sdkProtocol changed from 1 to 2, which is a breaking change, but 0.1.1 is not a breaking release after 0.1.0 (§3)",
    ]);
    expect(P.componentProblems(previous, { ...same, version: "0.2.0", sdkProtocol: 2 })).toEqual([]);
  });

  it("orders component versions against the previous release: lower or equal-with-a-new-digest is refused, equal-and-same or higher passes", () => {
    const previous = {
      version: "0.2.3",
      stateFormat: 1,
      executors: [{ package: "@graphloom/executor-command", version: "0.1.4", digest: "d1" }],
      plugins: [{ graphId: "hello", version: "0.1.4", manifestSha256: "m1", sourceTree: "s1" }],
    };
    const at = (exec: { version: string; digest: string }, plugin: { version: string; manifestSha256: string; sourceTree: string }) => ({
      version: "0.2.4",
      stateFormat: 1,
      executors: [{ package: "@graphloom/executor-command", ...exec }],
      plugins: [{ graphId: "hello", ...plugin }],
    });
    // Lower: refused, whatever the digest (main lagging a local snapshot).
    expect(P.componentProblems(previous, at({ version: "0.1.3", digest: "d2" }, { version: "0.1.3", manifestSha256: "m2", sourceTree: "s2" }))).toEqual([
      "executor @graphloom/executor-command: its version 0.1.3 is lower than 0.1.4 in 0.2.3; a component's version never goes backwards",
      "plugin hello: its version 0.1.3 is lower than 0.1.4 in 0.2.3; a component's version never goes backwards",
    ]);
    expect(P.componentProblems(previous, at({ version: "0.1.3", digest: "d1" }, { version: "0.0.9", manifestSha256: "m1", sourceTree: "s1" }))).toHaveLength(2);
    // Equal with a different digest or manifest: refused.
    expect(P.componentProblems(previous, at({ version: "0.1.4", digest: "d2" }, { version: "0.1.4", manifestSha256: "m1", sourceTree: "s2" }))).toEqual([
      "executor @graphloom/executor-command: its digest changed since 0.2.3, but its version is still 0.1.4; bump it",
      "plugin hello: its manifest changed since 0.2.3, but its version is still 0.1.4; bump it",
    ]);
    // Equal with the same digest, or higher with any: passes.
    expect(P.componentProblems(previous, at({ version: "0.1.4", digest: "d1" }, { version: "0.1.4", manifestSha256: "m1", sourceTree: "s1" }))).toEqual([]);
    expect(P.componentProblems(previous, at({ version: "0.1.5", digest: "d2" }, { version: "0.2.0", manifestSha256: "m2", sourceTree: "s2" }))).toEqual([]);
    expect(P.componentProblems(previous, at({ version: "0.10.0", digest: "d1" }, { version: "1.0.0", manifestSha256: "m1", sourceTree: "s1" }))).toEqual([]);
  });

  it("finds the newest release tag, optionally below a version", () => {
    const tags = ["v0.1.0", "v0.10.0", "v0.9.3", "release-1", "v1.0.0-rc.1", "0.11.0", ""];
    expect(P.latestVersion(tags)).toBe("0.10.0");
    expect(P.latestVersion(tags, "0.10.0")).toBe("0.9.3");
    expect(P.latestVersion(tags, "0.1.0")).toBeUndefined();
    expect(P.latestVersion([])).toBeUndefined();
  });
});

// ---------------------------------------------------------------- fixture repository

interface Fixture {
  base: string;
  repo: string;
  remote: string;
  releases: string;
  ghLog: string;
  gateLog: string;
  nodeDir: string;
  key: string;
  otherKey: string;
  signers: string;
  env: NodeJS.ProcessEnv;
  git(...args: string[]): string;
  releaseSh(args: string[], extra?: NodeJS.ProcessEnv): SpawnSyncReturns<string>;
  ghCalls(): string[];
}

describe("bumpComponents: the automatic component bump (§3, §6 step 2)", () => {
  async function tree() {
    const root = await tempDir();
    await writeJson(path.join(root, "package.json"), { name: "graphloom", version: "0.2.0", workspaces: ["packages/*", "executors/*", "apps/*", "examples/plugins/*"] });
    await writeJson(path.join(root, "packages/testkit/package.json"), { name: "@graphloom/testkit", version: "0.0.0", devDependencies: { "@graphloom/executor-github": "0.2.1" } });
    await writeJson(path.join(root, "apps/graphloom/package.json"), {
      name: "@graphloom/cli",
      version: "0.2.0",
      dependencies: { "@graphloom/executor-command": "0.1.5", "@graphloom/executor-github": "^0.2.1" },
    });
    await writeJson(path.join(root, "executors/command/package.json"), { name: "@graphloom/executor-command", version: "0.1.5" });
    await writeJson(path.join(root, "executors/github/package.json"), { name: "@graphloom/executor-github", version: "0.2.1" });
    await writeJson(path.join(root, "executors/untouched/package.json"), { name: "@graphloom/executor-untouched", version: "1.0.0" });
    for (const [dir, id, version, declaration] of [
      ["alpha", "alpha", "0.3.0", 'export const GRAPH_VERSION = "0.3.0";\n'],
      ["beta", "beta", "0.4.1", 'export const graph = {\n  id: "beta",\n  version: "0.4.1",\n  other: { version: "1" },\n};\n'],
      ["gamma", "gamma", "0.5.0", 'export const GRAPH_VERSION = "0.5.0";\n'],
    ] as const) {
      const d = path.join(root, "examples/plugins", dir);
      await writeJson(path.join(d, "package.json"), { name: `@graphloom/plugin-${dir}`, version });
      await writeJson(path.join(d, "graphloom.manifest.json"), { graphId: id, version });
      await writeJson(path.join(d, "package-lock.json"), { name: `@graphloom/plugin-${dir}`, version, lockfileVersion: 3, packages: { "": { name: `@graphloom/plugin-${dir}`, version } } });
      await mkdir(path.join(d, "src"), { recursive: true });
      await writeFile(path.join(d, "src", "graph.ts"), declaration);
      await mkdir(path.join(d, "vendor"), { recursive: true });
      await writeFile(path.join(d, "vendor", "ignored.ts"), `export const GRAPH_VERSION = "${version}";\n`);
    }
    return root;
  }
  const previous = {
    version: "0.2.0",
    executors: [
      { package: "@graphloom/executor-command", version: "0.1.5", digest: "a" },
      { package: "@graphloom/executor-github", version: "0.2.0", digest: "b" },
      { package: "@graphloom/executor-untouched", version: "1.0.0", digest: "c" },
    ],
    plugins: [
      { graphId: "alpha", version: "0.3.0", manifestSha256: "m1", sourceTree: "t1" },
      { graphId: "beta", version: "0.4.1", manifestSha256: "m2", sourceTree: "t2" },
      { graphId: "gamma", version: "0.4.9", manifestSha256: "m3", sourceTree: "t3" },
    ],
  };
  const current = {
    executors: [
      { package: "@graphloom/executor-command", version: "0.1.5", digest: "changed" },
      // The operator bumped github already (0.2.0 -> 0.2.1), so it is left alone.
      { package: "@graphloom/executor-github", version: "0.2.1", digest: "changed" },
      { package: "@graphloom/executor-untouched", version: "1.0.0", digest: "c" },
    ],
    plugins: [
      { graphId: "alpha", version: "0.3.0", manifestSha256: "changed", sourceTree: "t1" },
      { graphId: "beta", version: "0.4.1", manifestSha256: "m2", sourceTree: "changed" },
      { graphId: "gamma", version: "0.5.0", manifestSha256: "changed", sourceTree: "changed" },
    ],
  };

  it("patch-bumps a component changed only at an unchanged version, in every place its version lives", async () => {
    const root = await tree();
    const bumped = P.bumpComponents(root, current, previous);
    expect(bumped).toEqual([
      { kind: "executor", name: "@graphloom/executor-command", from: "0.1.5", to: "0.1.6" },
      { kind: "plugin", name: "alpha", from: "0.3.0", to: "0.3.1" },
      { kind: "plugin", name: "beta", from: "0.4.1", to: "0.4.2" },
    ]);
    const read = (rel: string) => JSON.parse(readFileSync(path.join(root, rel), "utf8"));
    expect(read("executors/command/package.json").version).toBe("0.1.6");
    expect(read("apps/graphloom/package.json").dependencies).toEqual({ "@graphloom/executor-command": "0.1.6", "@graphloom/executor-github": "^0.2.1" });
    expect(read("examples/plugins/alpha/package.json").version).toBe("0.3.1");
    expect(read("examples/plugins/alpha/package-lock.json")).toMatchObject({ version: "0.3.1", packages: { "": { version: "0.3.1" } } });
    expect(readFileSync(path.join(root, "examples/plugins/alpha/src/graph.ts"), "utf8")).toBe('export const GRAPH_VERSION = "0.3.1";\n');
    expect(readFileSync(path.join(root, "examples/plugins/beta/src/graph.ts"), "utf8")).toContain('  version: "0.4.2",\n  other: { version: "1" },');
    // A vendored tree is never rewritten.
    expect(readFileSync(path.join(root, "examples/plugins/alpha/vendor/ignored.ts"), "utf8")).toContain('"0.3.0"');
  });

  it("leaves a component the operator already bumped, and one with no change, alone", async () => {
    const root = await tree();
    P.bumpComponents(root, current, previous);
    const read = (rel: string) => JSON.parse(readFileSync(path.join(root, rel), "utf8"));
    expect(read("executors/github/package.json").version).toBe("0.2.1");
    expect(read("packages/testkit/package.json").devDependencies["@graphloom/executor-github"]).toBe("0.2.1");
    expect(read("executors/untouched/package.json").version).toBe("1.0.0");
    expect(read("examples/plugins/gamma/package.json").version).toBe("0.5.0");
    expect(readFileSync(path.join(root, "examples/plugins/gamma/src/graph.ts"), "utf8")).toBe('export const GRAPH_VERSION = "0.5.0";\n');
  });

  it("makes the bump rule hold: after the bump, the changed components' versions differ from the previous release", async () => {
    const root = await tree();
    expect(P.componentProblems(previous, current)).toHaveLength(3);
    const bumped = P.bumpComponents(root, current, previous);
    const after = {
      ...current,
      executors: current.executors.map((e) => ({ ...e, version: bumped.find((b: { name: string }) => b.name === e.package)?.to ?? e.version })),
      plugins: current.plugins.map((p) => ({ ...p, version: bumped.find((b: { name: string }) => b.name === p.graphId)?.to ?? p.version })),
    };
    expect(P.componentProblems(previous, after)).toEqual([]);
    // Bumping again with the new versions is a no-op: nothing is raised twice.
    expect(P.bumpComponents(root, after, previous)).toEqual([]);
  });

  it("starts above the previous release when main lags it (a local snapshot), changed or not", async () => {
    const root = await tree();
    // The installed snapshot recorded higher versions than main has: command 0.1.7, alpha 0.3.4, beta 0.4.1 unchanged.
    const snapshot = {
      ...previous,
      version: "0.2.3",
      executors: [{ package: "@graphloom/executor-command", version: "0.1.7", digest: "a" }, ...previous.executors.slice(1)],
      plugins: [
        { graphId: "alpha", version: "0.3.4", manifestSha256: "changed", sourceTree: "t1" },
        ...previous.plugins.slice(1),
      ],
    };
    const bumped = P.bumpComponents(root, current, snapshot);
    expect(bumped).toEqual([
      { kind: "executor", name: "@graphloom/executor-command", from: "0.1.5", to: "0.1.8" },
      // alpha's digest equals the snapshot's, but 0.3.0 is below 0.3.4: it still moves above.
      { kind: "plugin", name: "alpha", from: "0.3.0", to: "0.3.5" },
      { kind: "plugin", name: "beta", from: "0.4.1", to: "0.4.2" },
    ]);
    const read = (rel: string) => JSON.parse(readFileSync(path.join(root, rel), "utf8"));
    expect(read("executors/command/package.json").version).toBe("0.1.8");
    expect(read("apps/graphloom/package.json").dependencies["@graphloom/executor-command"]).toBe("0.1.8");
    expect(read("examples/plugins/alpha/package.json").version).toBe("0.3.5");
    expect(read("examples/plugins/alpha/package-lock.json")).toMatchObject({ version: "0.3.5", packages: { "": { version: "0.3.5" } } });
    expect(readFileSync(path.join(root, "examples/plugins/alpha/src/graph.ts"), "utf8")).toBe('export const GRAPH_VERSION = "0.3.5";\n');
    // gamma (0.5.0, above the snapshot's 0.4.9) and github (0.2.1, above 0.2.0) are left alone.
    expect(read("examples/plugins/gamma/package.json").version).toBe("0.5.0");
    expect(read("executors/github/package.json").version).toBe("0.2.1");
    const after = {
      ...current,
      executors: current.executors.map((e) => ({ ...e, version: bumped.find((b: { name: string }) => b.name === e.package)?.to ?? e.version })),
      plugins: current.plugins.map((p) => ({ ...p, version: bumped.find((b: { name: string }) => b.name === p.graphId)?.to ?? p.version })),
    };
    expect(P.componentProblems(snapshot, current).length).toBeGreaterThan(0);
    expect(P.componentProblems(snapshot, after)).toEqual([]);
    expect(P.bumpComponents(root, after, snapshot)).toEqual([]);
  });

  it("refuses a plugin whose version is declared in two source files", async () => {
    const root = await tree();
    await writeFile(path.join(root, "examples/plugins/alpha/src/other.ts"), 'export const GRAPH_VERSION = "0.3.0";\n');
    expect(() => P.bumpComponents(root, current, previous)).toThrow(/2 source files declare version 0\.3\.0/);
  });
});

const LOCKSTEP_PACKAGES = ["sdk", "agent-harness", "controller", "plugin-host", "supervisor", "runner", "hub", "monitor"];

const GENERATE_MANIFEST = `${HEADER}import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const tree = createHash("sha256").update(readFileSync("package.json")).update(readFileSync("package-lock.json")).digest("hex");
writeFileSync("graphloom.manifest.json", JSON.stringify({ graphId: "hello", version: pkg.version, digests: { sourceTree: tree } }, null, 2) + "\\n");
`;

const GATE_MARK = `${HEADER}import { appendFileSync } from "node:fs";
appendFileSync(process.env.FIXTURE_GATE_LOG, process.argv[2] + " " + process.cwd() + "\\n");
`;

/**
 * A small GraphLoom-shaped repository: the real `scripts/`, lockstep package
 * stubs whose committed `dist/` re-exports the real runner's digest, an
 * executor, a plugin with its own lockfile and manifest script, and a gate
 * that records where it ran. `main` is pushed to a bare remote.
 */
async function makeFixture(): Promise<Fixture> {
  const base = await tempDir();
  const repo = path.join(base, "repo");
  const remote = path.join(base, "remote.git");
  const releases = path.join(base, "releases");
  const stubBin = path.join(base, "stub-bin");
  const home = path.join(base, "home");
  const ghLog = path.join(base, "gh.log");
  const gateLog = path.join(base, "gate.log");
  for (const d of [repo, releases, stubBin, home]) await mkdir(d, { recursive: true });
  await writeFile(ghLog, "");
  await writeFile(gateLog, "");
  await copyFile(path.join(repoRoot, "scripts", "release", "stub-gh.sh"), path.join(stubBin, "gh"));
  await chmod(path.join(stubBin, "gh"), 0o755);
  await writeFile(path.join(home, ".gitconfig"), "[user]\n\tname = Release Test\n\temail = release-test@example.invalid\n[init]\n\tdefaultBranch = main\n");

  // The pinned Node of the fixture is the Node running the tests, with its own npm.
  const nodeDir = path.join(base, "node");
  await mkdir(path.join(nodeDir, "bin"), { recursive: true });
  await symlink(process.execPath, path.join(nodeDir, "bin", "node"));
  const npm = spawnSync("sh", ["-c", "command -v npm"], { encoding: "utf8" }).stdout.trim();
  await symlink(await realpath(npm), path.join(nodeDir, "bin", "npm"));

  const keys = path.join(base, "keys");
  await mkdir(keys);
  for (const n of ["release", "other"]) must(spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", n, "-f", path.join(keys, n)], { encoding: "utf8" }), "ssh-keygen");
  const signers = `graphloom-release namespaces="graphloom-release,git" ${(await readFile(path.join(keys, "release.pub"), "utf8")).trim()}\n`;

  await cp(path.join(repoRoot, "scripts"), path.join(repo, "scripts"), { recursive: true });
  await writeFile(path.join(repo, "scripts", "gate-mark.mjs"), GATE_MARK);
  await writeFile(path.join(repo, ".gitignore"), "node_modules/\nrelease-out/\n");
  await writeJson(path.join(repo, "package.json"), {
    name: "graphloom",
    private: true,
    version: "0.0.0",
    license: "Apache-2.0",
    type: "module",
    workspaces: ["packages/*", "executors/*", "apps/*", "examples/plugins/*"],
    scripts: { build: "node scripts/gate-mark.mjs build", typecheck: "node scripts/gate-mark.mjs typecheck", test: "node scripts/gate-mark.mjs test" },
  });
  const runnerDist = pathToFileURL(path.join(repoRoot, "packages", "runner", "dist", "index.js")).href;
  for (const p of LOCKSTEP_PACKAGES) {
    await writeJson(path.join(repo, "packages", p, "package.json"), { name: `@graphloom/${p}`, version: "0.0.0", type: "module", ...(p === "sdk" ? {} : { dependencies: { "@graphloom/sdk": "0.0.0" } }) });
  }
  await mkdir(path.join(repo, "packages/sdk/dist"), { recursive: true });
  await mkdir(path.join(repo, "packages/runner/dist"), { recursive: true });
  await mkdir(path.join(repo, "packages/controller/dist"), { recursive: true });
  await writeFile(path.join(repo, "packages/sdk/dist/index.js"), "export const PROTOCOL_VERSION = 1;\n");
  await writeFile(path.join(repo, "packages/runner/dist/index.js"), `export { digestExecutorSource } from ${JSON.stringify(runnerDist)};\n`);
  await writeFile(
    path.join(repo, "packages/controller/dist/index.js"),
    "export const CURRENT_STATE_FORMAT = 1;\nexport function migrationPath(from) { if (from !== 1) throw new Error(`no migrator from ${from}`); return []; }\n",
  );
  await writeJson(path.join(repo, "packages/testkit/package.json"), { name: "@graphloom/testkit", version: "0.0.0", private: true, dependencies: { "@graphloom/sdk": "0.0.0" } });
  await writeJson(path.join(repo, "apps/graphloom/package.json"), { name: "@graphloom/cli", version: "0.0.0", dependencies: { "@graphloom/sdk": "0.0.0", "@graphloom/executor-command": "0.1.0" } });
  await writeJson(path.join(repo, "executors/command/package.json"), { name: "@graphloom/executor-command", version: "0.1.0", type: "module", dependencies: { "@graphloom/sdk": "0.0.0" } });
  await writeFile(path.join(repo, "executors/command/index.js"), `${HEADER}export const command = true;\n`);
  const hello = path.join(repo, "examples/plugins/hello");
  await writeJson(path.join(hello, "package.json"), {
    name: "@graphloom/plugin-hello",
    version: "0.1.0",
    type: "module",
    scripts: { manifest: "node ./scripts/generate-manifest.mjs" },
    dependencies: { "@graphloom/sdk": "file:../../../packages/sdk" },
  });
  await writeJson(path.join(hello, "package-lock.json"), {
    name: "@graphloom/plugin-hello",
    version: "0.1.0",
    lockfileVersion: 3,
    requires: true,
    packages: {
      "": { name: "@graphloom/plugin-hello", version: "0.1.0", dependencies: { "@graphloom/sdk": "file:../../../packages/sdk" } },
      "../../../packages/sdk": { name: "@graphloom/sdk", version: "0.0.0" },
      "node_modules/@graphloom/sdk": { resolved: "../../../packages/sdk", link: true },
    },
  });
  await mkdir(path.join(hello, "scripts"), { recursive: true });
  await writeFile(path.join(hello, "scripts", "generate-manifest.mjs"), GENERATE_MANIFEST);
  must(spawnSync(process.execPath, ["scripts/generate-manifest.mjs"], { cwd: hello, encoding: "utf8" }), "generate-manifest");
  await writeJson(path.join(repo, "release", "node.json"), { version: process.versions.node, platform: "linux-x64", sha256: "0".repeat(64) });

  const env: NodeJS.ProcessEnv = {
    HOME: home,
    PATH: `${stubBin}:${process.env.PATH ?? ""}`,
    LANG: "C.UTF-8",
    TMPDIR: base,
    GRAPHLOOM_RELEASE_REPO: "stub/graphloom",
    GRAPHLOOM_STUB_GH_RELEASES: releases,
    GRAPHLOOM_STUB_GH_LOG: ghLog,
    FIXTURE_GATE_LOG: gateLog,
    npm_config_cache: path.join(base, "npm-cache"),
  };
  const git = (...args: string[]) => must(spawnSync("git", args, { cwd: repo, env, encoding: "utf8" }), `git ${args.join(" ")}`).trim();
  must(spawnSync("npm", ["install", "--package-lock-only", "--ignore-scripts", "--offline", "--no-audit", "--no-fund"], { cwd: repo, env, encoding: "utf8" }), "npm install --package-lock-only");
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "fixture");
  must(spawnSync("git", ["init", "-q", "--bare", remote], { env, encoding: "utf8" }), "git init --bare");
  git("remote", "add", "origin", remote);
  git("push", "-q", "origin", "main");
  git("fetch", "-q", "origin");

  return {
    base,
    repo,
    remote,
    releases,
    ghLog,
    gateLog,
    nodeDir,
    key: path.join(keys, "release"),
    otherKey: path.join(keys, "other"),
    signers,
    env,
    git,
    releaseSh: (args, extra = {}) => spawnSync(path.join(repo, "scripts", "release.sh"), args, { cwd: repo, env: { ...env, ...extra }, encoding: "utf8", timeout: 120_000 }),
    ghCalls: () => readFileSync(ghLog, "utf8").split("\n").filter(Boolean),
  };
}

describe("release.sh prepare (§6 steps 1-2)", () => {
  it("refuses another branch, a dirty tree, an existing tag, and a version not above the latest release", async () => {
    const fx = await makeFixture();
    fx.git("checkout", "-q", "-b", "elsewhere");
    let r = fx.releaseSh(["prepare", "0.1.0", "--no-pr", "--node-dir", fx.nodeDir]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("prepare runs on main, not elsewhere");
    fx.git("checkout", "-q", "main");

    await writeFile(path.join(fx.repo, "package.json"), readFileSync(path.join(fx.repo, "package.json"), "utf8").replace('"private": true', '"private": false'));
    r = fx.releaseSh(["prepare", "0.1.0", "--no-pr", "--node-dir", fx.nodeDir]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("the tree is not clean (only CHANGELOG.md may differ from main)");
    fx.git("checkout", "-q", "--", "package.json");

    fx.git("tag", "v0.1.0");
    r = fx.releaseSh(["prepare", "0.1.0", "--no-pr", "--node-dir", fx.nodeDir]);
    expect(r.stderr).toContain("tag v0.1.0 already exists");
    fx.git("tag", "-d", "v0.1.0");

    await mkdir(path.join(fx.releases, "v0.2.0"));
    await writeJson(path.join(fx.releases, "v0.2.0", "release.json"), { version: "0.2.0" });
    r = fx.releaseSh(["prepare", "0.1.0", "--no-pr", "--node-dir", fx.nodeDir]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("0.1.0 is not greater than the latest release 0.2.0");
    r = fx.releaseSh(["prepare", "0.3.0", "--first", "--no-pr", "--node-dir", fx.nodeDir]);
    expect(r.stderr).toContain("--first, but 0.2.0 is already released");
    // A --previous release (a local snapshot's) must be below the version prepared.
    await writeJson(path.join(fx.base, "snapshot.json"), { version: "0.3.0" });
    r = fx.releaseSh(["prepare", "0.3.0", "--no-pr", "--previous", path.join(fx.base, "snapshot.json"), "--node-dir", fx.nodeDir]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("--previous is release 0.3.0, which is not below 0.3.0");
    expect(fx.git("branch", "--list", "release/*")).toBe("");
  }, 60_000);

  it("writes a changelog draft and stops, then refuses the draft until its TODOs are filled in", async () => {
    const fx = await makeFixture();
    let r = fx.releaseSh(["prepare", "0.1.0", "--no-pr", "--node-dir", fx.nodeDir]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("wrote a draft 0.1.0 section into CHANGELOG.md");
    const draft = readFileSync(path.join(fx.repo, "CHANGELOG.md"), "utf8");
    expect(draft).toContain("## [0.1.0] - ");
    expect(draft).toContain("- fixture");
    expect(draft).toContain(`- **Node:** ${process.versions.node} (bundled).`);
    expect(fx.git("status", "--porcelain")).toBe("?? CHANGELOG.md");
    r = fx.releaseSh(["prepare", "0.1.0", "--no-pr", "--node-dir", fx.nodeDir]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("the 0.1.0 section still has a TODO marker");
    expect(fx.git("rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    // A failure removes the work directory too, saying how to keep it; --keep-work keeps it.
    expect(r.stderr).toMatch(/work directory removed: .*\(rerun with --keep-work to keep it\)/);
    expect(workDirs(fx.base)).toEqual([]);
    r = fx.releaseSh(["prepare", "0.1.0", "--no-pr", "--keep-work", "--node-dir", fx.nodeDir]);
    expect(r.status).toBe(1);
    const kept = workDirs(fx.base);
    expect(kept).toHaveLength(1);
    expect(r.stderr).toContain(`work directory kept: ${path.join(fx.base, kept[0]!)}`);
  }, 60_000);

  it("bumps, refreshes lockfiles and manifests, commits on release/v<version>, gates the commit in a staged clone, and prints the PR commands", async () => {
    const fx = await makeFixture();
    const manifestBefore = readFileSync(path.join(fx.repo, "examples/plugins/hello/graphloom.manifest.json"), "utf8");
    await writeFile(path.join(fx.repo, "CHANGELOG.md"), `# Changelog\n\n${COMPLETE_SECTION("0.1.0")}`);
    const r = fx.releaseSh(["prepare", "0.1.0", "--no-pr", "--node-dir", fx.nodeDir]);
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(fx.git("rev-parse", "--abbrev-ref", "HEAD")).toBe("release/v0.1.0");
    expect(fx.git("status", "--porcelain")).toBe("");
    expect(fx.git("log", "-1", "--format=%s")).toBe("release: v0.1.0");
    const files = fx.git("diff", "--name-only", "main", "HEAD").split("\n").sort();
    expect(files).toEqual(
      [
        "CHANGELOG.md",
        "apps/graphloom/package.json",
        "examples/plugins/hello/graphloom.manifest.json",
        "examples/plugins/hello/package-lock.json",
        "executors/command/package.json",
        "package-lock.json",
        "package.json",
        ...LOCKSTEP_PACKAGES.map((p) => `packages/${p}/package.json`),
        "packages/testkit/package.json",
      ].sort(),
    );
    const lock = JSON.parse(fx.git("show", "HEAD:package-lock.json"));
    expect(lock.version).toBe("0.1.0");
    expect(lock.packages["packages/sdk"].version).toBe("0.1.0");
    expect(readFileSync(path.join(fx.repo, "examples/plugins/hello/graphloom.manifest.json"), "utf8")).not.toBe(manifestBefore);
    const changelog = readFileSync(path.join(fx.repo, "CHANGELOG.md"), "utf8");
    expect(changelog).toContain("| @graphloom/executor-command | executor | 0.1.0 |\n| hello | plugin | 0.1.0 |");

    // The manifests were regenerated on a built copy, and the gate ran in a clean clone of the release commit; neither in the repository.
    const gate = readFileSync(fx.gateLog, "utf8").trim().split("\n");
    expect(gate.map((l) => l.split(" ")[0])).toEqual(["build", "build", "typecheck", "test"]);
    expect(gate[0]!.endsWith("/manifests")).toBe(true);
    const staged = gate[1]!.split(" ")[1]!;
    expect(staged).not.toBe(fx.repo);
    expect(staged.endsWith("/src")).toBe(true);
    expect(gate.slice(1).every((l) => l.endsWith(` ${staged}`))).toBe(true);
    // The passed gate is recorded for build to reuse: exactly the commit's tree, the gate's commands, the pinned Node.
    const commit = fx.git("rev-parse", "HEAD");
    const record = JSON.parse(readFileSync(path.join(fx.repo, "release-out", "gate", "v0.1.0.json"), "utf8"));
    expect(record).toMatchObject({
      kind: "graphloom-release-gate",
      version: "0.1.0",
      result: "pass",
      source: "local",
      node: `v${process.versions.node}`,
      testedCommit: commit,
      testedTree: fx.git("rev-parse", "HEAD^{tree}"),
      releaseCommit: commit,
      commands: ["NODE_ENV=development npm ci --include=dev", "npm run build", "npm run typecheck", "npm test"],
    });
    expect(Date.parse(record.finishedAt)).toBeGreaterThanOrEqual(Date.parse(record.startedAt));
    expect(r.stdout).toContain(`gate record: ${path.join(fx.repo, "release-out", "gate", "v0.1.0.json")}`);
    expect(r.stdout).toContain("components: no previous release to compare with");
    expect(r.stdout).toContain(`git push -u origin release/v0.1.0`);
    expect(r.stdout).toMatch(/gh pr create -R stub\/graphloom --base main --head release\/v0\.1\.0 --title release:\\ v0\.1\.0 --body-file /);
    expect(fx.ghCalls().some((c) => c.startsWith("pr create"))).toBe(false);
    // The printed command's PR body outlives the work directory, alone: the work directory itself is gone.
    const body = /^PR body: (.+)$/m.exec(r.stdout)?.[1];
    expect(body).toBeDefined();
    expect(r.stdout).toContain(`--body-file ${body}`);
    expect(path.dirname(body!)).toBe(fx.base);
    expect(readFileSync(body!, "utf8")).toContain("Release v0.1.0: lockstep versions");
    expect(workDirs(fx.base)).toEqual([]);
    expect(r.stderr).not.toContain("work directory kept");
    expect(spawnSync("git", ["ls-remote", "--heads", fx.remote, "release/v0.1.0"], { encoding: "utf8" }).stdout).toBe("");
  }, 120_000);

  it("pushes the branch and opens the PR, and bumps the components the lockstep bump changed against the previous release", async () => {
    const fx = await makeFixture();
    await writeFile(path.join(fx.repo, "CHANGELOG.md"), `# Changelog\n\n${COMPLETE_SECTION("0.1.0")}`);
    let r = fx.releaseSh(["prepare", "0.1.0", "--node-dir", fx.nodeDir]);
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(spawnSync("git", ["ls-remote", "--heads", fx.remote, "release/v0.1.0"], { encoding: "utf8" }).stdout).toContain("refs/heads/release/v0.1.0");
    const pr = fx.ghCalls().find((c) => c.startsWith("pr create"));
    expect(pr).toContain("--base main --head release/v0.1.0 --title release: v0.1.0");

    // "Merge" it, publish 0.1.0 as recorded with other digests, and prepare 0.1.1 with no manual bump:
    // prepare raises the patch version of the executor and the plugin itself (§3).
    fx.git("checkout", "-q", "main");
    fx.git("merge", "-q", "--ff-only", "release/v0.1.0");
    fx.git("push", "-q", "origin", "main");
    await mkdir(path.join(fx.releases, "v0.1.0"));
    await writeJson(path.join(fx.releases, "v0.1.0", "release.json"), {
      version: "0.1.0",
      stateFormat: 1,
      sdk: { sdkProtocol: 1 },
      executors: [{ package: "@graphloom/executor-command", version: "0.1.0", digest: "f".repeat(64) }],
      plugins: [{ graphId: "hello", version: "0.1.0", manifestSha256: "e".repeat(64), sourceTree: "d".repeat(64) }],
    });
    const changelog = readFileSync(path.join(fx.repo, "CHANGELOG.md"), "utf8");
    await writeFile(path.join(fx.repo, "CHANGELOG.md"), P.insertSection(changelog, COMPLETE_SECTION("0.1.1")));
    r = fx.releaseSh(["prepare", "0.1.1", "--node-dir", fx.nodeDir]);
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(r.stdout).toContain("previous release: 0.1.0");
    expect(r.stdout).toContain("component bump: executor @graphloom/executor-command 0.1.0 -> 0.1.1");
    expect(r.stdout).toContain("component bump: plugin hello 0.1.0 -> 0.1.1");
    expect(r.stdout).toContain("components: the bump rule holds against 0.1.0");
    const show = (f: string) => JSON.parse(fx.git("show", `HEAD:${f}`));
    expect(show("executors/command/package.json").version).toBe("0.1.1");
    expect(show("apps/graphloom/package.json").dependencies["@graphloom/executor-command"]).toBe("0.1.1");
    expect(show("examples/plugins/hello/package.json").version).toBe("0.1.1");
    expect(show("examples/plugins/hello/package-lock.json")).toMatchObject({ version: "0.1.1", packages: { "": { version: "0.1.1" } } });
    expect(show("examples/plugins/hello/graphloom.manifest.json").version).toBe("0.1.1");
    expect(show("package-lock.json").packages["executors/command"].version).toBe("0.1.1");
    expect(fx.git("status", "--porcelain")).toBe("");
    const body = readFileSync(`${fx.ghLog}.pr-body`, "utf8");
    expect(body).toContain("- executor @graphloom/executor-command: 0.1.0 -> 0.1.1");
    expect(body).toContain("- plugin hello: 0.1.0 -> 0.1.1");
    expect(fx.ghCalls().filter((c) => c.startsWith("pr create"))).toHaveLength(2);
  }, 180_000);

  it("prepares a local snapshot against the installed snapshot's release.json: components main lags move above it", async () => {
    const fx = await makeFixture();
    await writeFile(path.join(fx.repo, "CHANGELOG.md"), `# Changelog\n\n${COMPLETE_SECTION("0.1.0")}`);
    // The installed snapshot 0.0.9 was prepared on a branch never merged back: it recorded higher versions than main's 0.1.0.
    const snapshot = path.join(fx.base, "installed-release.json");
    await writeJson(snapshot, {
      version: "0.0.9",
      stateFormat: 1,
      executors: [{ package: "@graphloom/executor-command", version: "0.1.2", digest: "f".repeat(64) }],
      plugins: [{ graphId: "hello", version: "0.1.4", manifestSha256: "e".repeat(64), sourceTree: "d".repeat(64) }],
    });
    // An older release is published; prepare names the release it compares against, --previous's, not the latest tag.
    await mkdir(path.join(fx.releases, "v0.0.5"));
    await writeJson(path.join(fx.releases, "v0.0.5", "release.json"), { version: "0.0.5" });
    const r = fx.releaseSh(["prepare", "0.1.0", "--no-pr", "--previous", snapshot, "--node-dir", fx.nodeDir]);
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(r.stdout).toContain(`previous release: 0.0.9 (--previous ${snapshot}; the latest published release is 0.0.5)`);
    expect(r.stdout).not.toContain("previous release: 0.0.5");
    expect(r.stdout).toContain("component bump: executor @graphloom/executor-command 0.1.0 -> 0.1.3");
    expect(r.stdout).toContain("component bump: plugin hello 0.1.0 -> 0.1.5");
    expect(r.stdout).toContain("components: the bump rule holds against 0.0.9");
    const show = (f: string) => JSON.parse(fx.git("show", `HEAD:${f}`));
    expect(show("executors/command/package.json").version).toBe("0.1.3");
    expect(show("examples/plugins/hello/graphloom.manifest.json").version).toBe("0.1.5");
    expect(fx.ghCalls().some((c) => c.startsWith("pr create"))).toBe(false);
  }, 180_000);
});

// ---------------------------------------------------------------- publish

interface Assets {
  dir: string;
  commit: string;
}

/** A fake release tree whose CLI answers `version` and `doctor`, packed with the real install.sh and launcher. */
async function makeAssets(
  fx: Fixture,
  version: string,
  options: { signWith?: "release" | "other"; reproduced?: boolean; stateFormat?: number; gateResult?: Record<string, unknown> } = {},
): Promise<Assets> {
  const commit = fx.git("rev-parse", "HEAD");
  const name = `graphloom-${version}-linux-x64`;
  const work = path.join(fx.base, `assets-${version}-${Math.random().toString(16).slice(2)}`);
  const tree = path.join(work, "tree", name);
  const dir = path.join(work, "out");
  for (const d of [path.join(tree, "bin"), path.join(tree, "node", "bin"), path.join(tree, "apps", "graphloom", "dist"), path.join(tree, "release"), dir]) await mkdir(d, { recursive: true });
  await writeFile(path.join(dir, `graphloom-sdk-${version}.tgz`), `sdk ${version}\n`);
  const release = {
    product: "graphloom",
    version,
    license: "Apache-2.0",
    platform: "linux-x64",
    git: { tag: `v${version}`, commit, sourceDateEpoch: 0 },
    node: { version: process.versions.node },
    sdk: { version, sdkProtocol: 1, sha256: sha256(`sdk ${version}\n`) },
    stateFormat: options.stateFormat ?? 1,
    executors: [{ package: "@graphloom/executor-command", version: "0.1.0", digest: "d".repeat(64) }],
    plugins: [{ graphId: "hello", version: "0.1.0", manifestSha256: "m", sourceTree: "s" }],
    ...(options.gateResult ? { gateResult: options.gateResult } : {}),
  };
  await writeJson(path.join(tree, "release.json"), release);
  await copyFile(path.join(fx.repo, "scripts", "release", "launcher.sh"), path.join(tree, "bin", "graphloom"));
  await chmod(path.join(tree, "bin", "graphloom"), 0o755);
  await symlink(process.execPath, path.join(tree, "node", "bin", "node"));
  for (const f of ["install.sh", "shim.sh"]) await copyFile(path.join(fx.repo, "scripts", f), path.join(tree, f));
  await writeFile(path.join(tree, "release", "allowed_signers"), fx.signers);
  await writeFile(path.join(tree, "apps", "graphloom", "package.json"), `{"type":"module"}\n`);
  await writeFile(
    path.join(tree, "apps", "graphloom", "dist", "main.js"),
    `const [cmd] = process.argv.slice(2);\nif (cmd === "version") console.log(${JSON.stringify(`graphloom ${version} (${commit.slice(0, 7)})`)});\nelse if (cmd === "doctor") console.log("doctor: stub");\n`,
  );
  // The shipped controller's migrators: a path from format 1 to the release's format.
  await mkdir(path.join(tree, "packages", "controller", "dist"), { recursive: true });
  await writeFile(path.join(tree, "packages", "controller", "package.json"), `{"type":"module"}\n`);
  await writeFile(
    path.join(tree, "packages", "controller", "dist", "index.js"),
    `export const CURRENT_STATE_FORMAT = ${options.stateFormat ?? 1};\nexport function migrationPath(from) { if (from !== 1) throw new Error("no migrator from " + from); return []; }\n`,
  );
  must(spawnSync("tar", ["-czf", path.join(dir, `${name}.tar.gz`), "-C", path.join(work, "tree"), name], { encoding: "utf8" }), "tar");
  await writeJson(path.join(dir, "release.json"), release);
  await copyFile(path.join(fx.repo, "scripts", "install.sh"), path.join(dir, "install.sh"));
  const names = [`${name}.tar.gz`, `graphloom-sdk-${version}.tgz`, "release.json", "install.sh"];
  const sums = names.map((n) => `${sha256(readFileSync(path.join(dir, n)))}  ${n}`).join("\n") + "\n";
  await writeFile(path.join(dir, "SHA256SUMS"), sums);
  must(
    spawnSync("ssh-keygen", ["-q", "-Y", "sign", "-f", options.signWith === "other" ? fx.otherKey : fx.key, "-n", "graphloom-release", path.join(dir, "SHA256SUMS")], { encoding: "utf8" }),
    "ssh-keygen -Y sign",
  );
  if (options.reproduced !== false) {
    const assets = Object.fromEntries(names.map((n) => [n, sha256(readFileSync(path.join(dir, n)))]));
    await writeJson(path.join(dir, "reproduced.json"), { commit, comparedTo: "/elsewhere", assets });
  }
  return { dir, commit };
}

/** Commits the release key's allowed_signers and a complete 0.1.0 changelog with the assets' components, and pushes main. */
async function releasableFixture(): Promise<Fixture> {
  const fx = await makeFixture();
  await writeFile(path.join(fx.repo, "release", "allowed_signers"), fx.signers);
  const table = P.componentsTable({
    executors: [{ package: "@graphloom/executor-command", version: "0.1.0" }],
    plugins: [{ graphId: "hello", version: "0.1.0" }],
  });
  await writeFile(path.join(fx.repo, "CHANGELOG.md"), P.withTable(`# Changelog\n\n${COMPLETE_SECTION("0.1.0")}`, "0.1.0", table));
  fx.git("add", "-A");
  fx.git("commit", "-q", "-m", "release key and changelog");
  fx.git("push", "-q", "origin", "main");
  return fx;
}

describe("release.sh build's work directory (§6 R5)", () => {
  it("is removed when the build fails, naming --keep-work, and kept only with --keep-work; the log stays in <out>", async () => {
    const fx = await makeFixture();
    // The fixture's product version is 0.0.0: the build stages the commit, then refuses 0.9.9.
    const out = path.join(fx.base, "out");
    let r = fx.releaseSh(["build", "0.9.9", "--unsigned", "--out", out]);
    expect(r.status).toBe(1);
    const said = r.stdout + r.stderr;
    expect(said).toContain("the product version at");
    expect(said).toMatch(/work directory removed: .*\(rerun with --keep-work to keep it\)/);
    expect(workDirs(fx.base)).toEqual([]);
    expect(readFileSync(path.join(out, "build.log"), "utf8")).toContain("is 0.0.0, not 0.9.9");
    const kept = path.join(fx.base, "out-kept");
    r = fx.releaseSh(["build", "0.9.9", "--unsigned", "--out", kept, "--keep-work"]);
    expect(r.status).toBe(1);
    expect(workDirs(fx.base)).toHaveLength(1);
    expect(r.stdout + r.stderr).toContain("work directory kept: ");
  }, 60_000);
});

const integrityOf = (name: string) => `sha512-${createHash("sha512").update(name).digest("base64")}`;

/**
 * The fixture made buildable with no network: its pinned Node is this Node with its npm, packed as a runtime
 * tarball into a release Node cache (XDG_CACHE_HOME) whose digest the committed release/node.json pins; and,
 * unless `registryPackage` is false, the hello plugin's lockfile gains a registry package, vite, which step
 * 8.6's offline install would fetch.
 */
async function buildable(fx: Fixture, { registryPackage = true }: { registryPackage?: boolean } = {}): Promise<NodeJS.ProcessEnv> {
  const name = `node-v${process.versions.node}-linux-x64`;
  const runtime = path.join(fx.base, "runtime", name);
  await cp(fx.nodeDir, runtime, { recursive: true, verbatimSymlinks: true });
  const cacheHome = path.join(fx.base, "xdg-cache");
  const nodeCache = path.join(cacheHome, "graphloom-release", "node");
  await mkdir(nodeCache, { recursive: true });
  const tarball = path.join(nodeCache, `${name}.tar.xz`);
  must(spawnSync("tar", ["-cJf", tarball, "-C", path.dirname(runtime), name], { encoding: "utf8" }), "tar");
  await writeJson(path.join(fx.repo, "release", "node.json"), { version: process.versions.node, platform: "linux-x64", sha256: sha256(readFileSync(tarball)) });
  if (registryPackage) {
    const lockFile = path.join(fx.repo, "examples/plugins/hello/package-lock.json");
    const lock = JSON.parse(readFileSync(lockFile, "utf8"));
    lock.packages["node_modules/vite"] = { version: "8.3.7", resolved: "https://registry.npmjs.org/vite/-/vite-8.3.7.tgz", integrity: integrityOf("vite"), dev: true };
    lock.packages["node_modules/@rolldown/binding-darwin-arm64"] = { version: "1.2.18", resolved: "https://registry.npmjs.org/x.tgz", integrity: integrityOf("darwin"), dev: true, optional: true, os: ["darwin"], cpu: ["arm64"] };
    await writeJson(lockFile, lock);
  }
  fx.git("add", "-A");
  fx.git("commit", "-q", "-m", "buildable");
  return { XDG_CACHE_HOME: cacheHome };
}

describe("release.sh build's npm cache check (§6 \"Offline npm installs\")", () => {
  it.runIf(process.platform === "linux" && process.arch === "x64")(
    "fails before the gate, naming the package and the warm command, when the npm cache lacks one; passes on to the gate when it holds it",
    async () => {
      const fx = await makeFixture();
      const extra = await buildable(fx);
      // A cache npm has an index entry for vite in, but not its content: the case the check exists for.
      const cache = path.join(fx.base, "check-cache");
      await mkdir(path.join(cache, "_cacache", "index-v5", "00", "00"), { recursive: true });
      await writeFile(path.join(cache, "_cacache", "index-v5", "00", "00", "entries"), "make-fetch-happen:request-cache:https://registry.npmjs.org/vite/-/vite-8.3.7.tgz\n");
      let r = fx.releaseSh(["build", "0.0.0", "--unsigned", "--out", path.join(fx.base, "out-gap")], { ...extra, npm_config_cache: cache });
      const said = r.stdout + r.stderr;
      expect(r.status, said).toBe(1);
      expect(said).toContain(
        `the npm cache ${cache} lacks 1 package(s) that step 8.6's npm i --offline of the external hello plugin installs on linux-x64-glibc, so it would fail with ENOTCACHED: vite@8.3.7. Run scripts/release/warm-caches.sh (with network, and the same npm_config_cache) to fill it, or add them with npm cache add 'vite@8.3.7'`,
      );
      expect(said).toContain("release.sh: the npm cache cannot install the external plugin offline");
      expect(readFileSync(fx.gateLog, "utf8")).toBe("");

      // The same cache once vite's content is in it: the check passes and the gate runs.
      const hex = Buffer.from(integrityOf("vite").slice("sha512-".length), "base64").toString("hex");
      const content = path.join(cache, "_cacache", "content-v2", "sha512", hex.slice(0, 2), hex.slice(2, 4), hex.slice(4));
      await mkdir(path.dirname(content), { recursive: true });
      await writeFile(content, "vite");
      r = fx.releaseSh(["build", "0.0.0", "--unsigned", "--out", path.join(fx.base, "out-warm")], { ...extra, npm_config_cache: cache });
      expect(r.stdout + r.stderr).toMatch(/npm cache .* holds every package .*examples\/plugins\/hello\/package-lock\.json installs on linux-x64-glibc/);
      expect(readFileSync(fx.gateLog, "utf8")).toContain("build ");
    },
    240_000,
  );
});

const ASSET_NAMES = ["graphloom-0.1.0-linux-x64.tar.gz", "graphloom-sdk-0.1.0.tgz", "release.json", "install.sh", "SHA256SUMS", "SHA256SUMS.sig"];

describe("release.sh publish (§6 steps 9-10)", () => {
  it("--dry-run checks everything, signs the tag only in a scratch clone, prints the commands, and installs through a stub gh", async () => {
    const fx = await releasableFixture();
    const assets = await makeAssets(fx, "0.1.0");
    const r = fx.releaseSh(["publish", "0.1.0", "--assets", assets.dir, "--signing-key", fx.key, "--dry-run"]);
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(r.stdout).toContain(`signature: SHA256SUMS.sig verifies against release/allowed_signers at ${assets.commit}`);
    expect(r.stdout).toContain("reproduced: /elsewhere");
    expect(r.stdout).toContain("previous release: none; 0.1.0 is the first release");
    expect(r.stdout).toContain('Good "git" signature for graphloom-release');
    expect(r.stdout).toMatch(new RegExp(`git -C ${fx.repo} -c gpg.format=ssh -c user.signingKey=${fx.key} tag -s -a -m GraphLoom\\\\ v0\\.1\\.0 v0\\.1\\.0 ${assets.commit}`));
    expect(r.stdout).toContain(`git -C ${fx.repo} push origin refs/tags/v0.1.0`);
    expect(r.stdout).toContain(`gh release create v0.1.0 -R stub/graphloom --verify-tag --title GraphLoom\\ v0.1.0 --notes-file `);
    for (const a of ASSET_NAMES) expect(r.stdout).toContain(`${assets.dir}/${a}`);
    expect(r.stdout).toContain("signature: verified");
    expect(r.stdout).toContain(`installed through gh in a fresh HOME: graphloom 0.1.0 (${assets.commit.slice(0, 7)})`);
    expect(r.stdout).toContain("nothing was tagged, pushed, or released");
    // Nothing shared changed.
    expect(fx.git("tag", "-l")).toBe("");
    expect(spawnSync("git", ["ls-remote", "--tags", fx.remote], { encoding: "utf8" }).stdout).toBe("");
    expect(await readdir(fx.releases)).toEqual([]);
    expect(fx.ghCalls().some((c) => c.startsWith("release create"))).toBe(false);
  }, 120_000);

  it("tags, pushes the signed tag, creates the release with every asset and the changelog section, re-verifies it, and installs it through gh", async () => {
    const fx = await releasableFixture();
    const assets = await makeAssets(fx, "0.1.0");
    const r = fx.releaseSh(["publish", "0.1.0", "--assets", assets.dir], { GRAPHLOOM_RELEASE_SIGNING_KEY: fx.key });
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(fx.git("rev-parse", "v0.1.0^{commit}")).toBe(assets.commit);
    expect(fx.git("cat-file", "-t", "v0.1.0")).toBe("tag");
    expect(spawnSync("git", ["ls-remote", "--tags", fx.remote], { encoding: "utf8" }).stdout).toContain("refs/tags/v0.1.0");
    const signersFile = path.join(fx.base, "verify_signers");
    await writeFile(signersFile, fx.signers);
    expect(spawnSync("git", ["-c", `gpg.ssh.allowedSignersFile=${signersFile}`, "verify-tag", "v0.1.0"], { cwd: fx.repo, env: fx.env, encoding: "utf8" }).status).toBe(0);
    const published = (await readdir(path.join(fx.releases, "v0.1.0"))).filter((f) => !f.startsWith("."));
    expect(published.sort()).toEqual([...ASSET_NAMES].sort());
    for (const a of ASSET_NAMES) expect(readFileSync(path.join(fx.releases, "v0.1.0", a))).toEqual(readFileSync(path.join(assets.dir, a)));
    const notes = readFileSync(path.join(fx.releases, "v0.1.0", ".notes"), "utf8");
    expect(notes.startsWith("The release.\n")).toBe(true);
    expect(notes).toContain("### Upgrade notes");
    expect(notes).toContain("| hello | plugin | 0.1.0 |");
    expect(r.stdout).toContain("published: v0.1.0 re-downloaded; SHA256SUMS and its signature verify");
    expect(r.stdout).toContain(`installed through gh in a fresh HOME: graphloom 0.1.0 (${assets.commit.slice(0, 7)})`);
    expect(fx.ghCalls()).toContainEqual(expect.stringMatching(/^release download v0\.1\.0 -R stub\/graphloom -D .*-p graphloom-0\.1\.0-linux-x64\.tar\.gz -p SHA256SUMS$/));

    // A second publish of the same version is refused: the release exists.
    const again = fx.releaseSh(["publish", "0.1.0", "--assets", assets.dir, "--signing-key", fx.key, "--dry-run"]);
    expect(again.status).toBe(1);
    expect(again.stderr).toContain("stub/graphloom already has a release v0.1.0");
  }, 120_000);

  it("refuses assets signed by another key, without reproduction evidence, of a commit not on main, or tampered with", async () => {
    const fx = await releasableFixture();
    const publish = (dir: string) => fx.releaseSh(["publish", "0.1.0", "--assets", dir, "--signing-key", fx.key, "--dry-run"]);

    let r = publish((await makeAssets(fx, "0.1.0", { signWith: "other" })).dir);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("SHA256SUMS.sig does not verify against release/allowed_signers at");

    r = publish((await makeAssets(fx, "0.1.0", { reproduced: false })).dir);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("has no reproduced.json; build again with --compare-to");

    const tampered = await makeAssets(fx, "0.1.0");
    await writeFile(path.join(tampered.dir, "install.sh"), "#!/bin/sh\necho tampered\n");
    r = publish(tampered.dir);
    expect(r.stderr).toContain("an asset does not match SHA256SUMS");

    r = fx.releaseSh(["publish", "0.1.0", "--assets", (await makeAssets(fx, "0.1.0")).dir, "--signing-key", fx.otherKey, "--dry-run"]);
    expect(r.stderr).toContain("is not the one release/allowed_signers names");

    fx.git("commit", "-q", "--allow-empty", "-m", "unpushed");
    r = publish((await makeAssets(fx, "0.1.0")).dir);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/the release commit [0-9a-f]{40} is not on origin\/main/);
    expect(fx.git("tag", "-l")).toBe("");
    expect(await readdir(fx.releases)).toEqual([]);
  }, 120_000);

  it("--dry-run accepts a tag an earlier attempt left at the commit, verifying it as it is", async () => {
    const fx = await releasableFixture();
    const assets = await makeAssets(fx, "0.1.0");
    fx.git("-c", "gpg.format=ssh", "-c", `user.signingKey=${fx.key}`, "tag", "-s", "-a", "-m", "GraphLoom v0.1.0", "v0.1.0", assets.commit);
    const before = fx.git("rev-parse", "v0.1.0");
    const r = fx.releaseSh(["publish", "0.1.0", "--assets", assets.dir, "--signing-key", fx.key, "--dry-run"]);
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(r.stdout).not.toContain("tag -s -a");
    expect(r.stdout).toContain(`push origin refs/tags/v0.1.0`);
    expect(fx.git("rev-parse", "v0.1.0")).toBe(before);
    expect(spawnSync("git", ["ls-remote", "--tags", fx.remote], { encoding: "utf8" }).stdout).toBe("");
  }, 60_000);

  it("never skips pushing the tag for a remote tag the release key did not sign, and reuses one it did", async () => {
    const fx = await releasableFixture();
    const assets = await makeAssets(fx, "0.1.0");
    fx.git("tag", "v0.1.0", assets.commit);
    fx.git("push", "-q", "origin", "refs/tags/v0.1.0");
    fx.git("tag", "-d", "v0.1.0");
    let r = fx.releaseSh(["publish", "0.1.0", "--assets", assets.dir, "--signing-key", fx.key, "--dry-run"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("tag v0.1.0 on origin is not signed by the release key");

    spawnSync("git", ["--git-dir", fx.remote, "tag", "-d", "v0.1.0"], { encoding: "utf8" });
    fx.git("-c", "gpg.format=ssh", "-c", `user.signingKey=${fx.key}`, "tag", "-s", "-a", "-m", "GraphLoom v0.1.0", "v0.1.0", assets.commit);
    fx.git("push", "-q", "origin", "refs/tags/v0.1.0");
    const remoteTag = fx.git("rev-parse", "v0.1.0");
    fx.git("tag", "-d", "v0.1.0");
    r = fx.releaseSh(["publish", "0.1.0", "--assets", assets.dir, "--signing-key", fx.key]);
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(r.stdout).toContain("tag: v0.1.0 on origin is signed by the release key");
    expect(fx.git("rev-parse", "v0.1.0")).toBe(remoteTag);
  }, 90_000);

  it("checks a new state format against the shipped migrators and the fixtures committed at the release commit", async () => {
    const fx = await releasableFixture();
    await mkdir(path.join(fx.releases, "v0.1.0"));
    await writeJson(path.join(fx.releases, "v0.1.0", "release.json"), {
      version: "0.1.0",
      stateFormat: 1,
      sdk: { sdkProtocol: 1 },
      executors: [{ package: "@graphloom/executor-command", version: "0.1.0", digest: "d".repeat(64) }],
      plugins: [{ graphId: "hello", version: "0.1.0", manifestSha256: "m", sourceTree: "s" }],
    });
    const table = P.componentsTable({ executors: [{ package: "@graphloom/executor-command", version: "0.1.0" }], plugins: [{ graphId: "hello", version: "0.1.0" }] });
    const changelog = readFileSync(path.join(fx.repo, "CHANGELOG.md"), "utf8");
    await writeFile(path.join(fx.repo, "CHANGELOG.md"), P.withTable(P.insertSection(changelog, COMPLETE_SECTION("0.2.0")), "0.2.0", table));
    fx.git("commit", "-q", "-am", "0.2.0 changelog");
    fx.git("push", "-q", "origin", "main");
    const publish = (dir: string) => fx.releaseSh(["publish", "0.2.0", "--assets", dir, "--signing-key", fx.key, "--dry-run"]);
    let r = publish((await makeAssets(fx, "0.2.0", { stateFormat: 2 })).dir);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("stateFormat changed from 1 to 2, but no committed fixture under packages/controller/test/fixtures/state-formats/ is in format 1");

    await writeJson(path.join(fx.repo, "packages/controller/test/fixtures/state-formats/v0.1/fixture.json"), { stateFormat: 1 });
    fx.git("add", "-A");
    fx.git("commit", "-q", "-m", "format 1 fixture");
    fx.git("push", "-q", "origin", "main");
    r = publish((await makeAssets(fx, "0.2.0", { stateFormat: 2 })).dir);
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(r.stdout).toContain("components: the bump rule holds against 0.1.0");
    expect(r.stdout).toContain("dry run: would also install 0.1.0 in a fresh HOME, run graphloom upgrade, and require graphloom 0.2.0");
  }, 90_000);

  it("refuses a release commit with no committed allowed_signers, naming how to create the key", async () => {
    const fx = await makeFixture();
    await writeFile(path.join(fx.repo, "CHANGELOG.md"), `# Changelog\n\n${COMPLETE_SECTION("0.1.0")}`);
    fx.git("add", "-A");
    fx.git("commit", "-q", "-m", "changelog");
    fx.git("push", "-q", "origin", "main");
    const assets = await makeAssets(fx, "0.1.0");
    const r = fx.releaseSh(["publish", "0.1.0", "--assets", assets.dir, "--signing-key", fx.key, "--dry-run"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("ssh-keygen -t ed25519 -C graphloom-release -f ~/.ssh/graphloom-release");
    expect(r.stderr).toContain("release/allowed_signers is not committed at");
    expect(existsSync(path.join(fx.repo, "release", "allowed_signers"))).toBe(false);
    const none = fx.releaseSh(["publish", "0.1.0", "--assets", assets.dir, "--dry-run"]);
    expect(none.stderr).toContain("no signing key: pass --signing-key <file> or set GRAPHLOOM_RELEASE_SIGNING_KEY");
  }, 60_000);
});

// ---------------------------------------------------------------- reusing a gate result

const GATE_COMMANDS = ["NODE_ENV=development npm ci --include=dev", "npm run build", "npm run typecheck", "npm test"];
const onLinuxX64 = process.platform === "linux" && process.arch === "x64";

/** A successful full-tier CI run (a push to main of ci.yml) on `sha`, as `gh run list --json` prints it. */
const ciRun = (id: number, sha: string, over: Record<string, unknown> = {}) => ({
  databaseId: id,
  url: `https://github.com/stub/graphloom/actions/runs/${id}`,
  headSha: sha,
  headBranch: "main",
  event: "push",
  status: "completed",
  conclusion: "success",
  workflowName: "CI",
  ...over,
});

/** The gate steps a fixture release.sh ran since `gateLog` was emptied: build, typecheck, test. */
const gateSteps = (fx: Fixture) =>
  readFileSync(fx.gateLog, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => l.split(" ")[0]);

describe("gate.mjs: the bump-only diff and the reuse decision (§6 \"Reusing a gate result\")", () => {
  /** The fixture with a plugin source that declares the graph's version, committed on main. */
  async function withSource(): Promise<Fixture> {
    const fx = await makeFixture();
    await mkdir(path.join(fx.repo, "examples/plugins/hello/src"), { recursive: true });
    await writeFile(path.join(fx.repo, "examples/plugins/hello/src/graph.ts"), `${HEADER}export const GRAPH_VERSION = "0.1.0";\nexport const steps = 1;\n`);
    fx.git("add", "-A");
    fx.git("commit", "-q", "-m", "hello source");
    return fx;
  }

  /** Makes the changes prepare's bump makes, commits them, and returns the commit. */
  function bump(fx: Fixture): string {
    P.bumpVersions(fx.repo, "0.1.0");
    must(spawnSync("npm", ["install", "--package-lock-only", "--ignore-scripts", "--offline", "--no-audit", "--no-fund"], { cwd: fx.repo, env: fx.env, encoding: "utf8" }), "npm install");
    const hello = path.join(fx.repo, "examples/plugins/hello");
    // A component bump: package.json, its own lockfile, the graph's version declaration, the regenerated manifest.
    for (const f of ["package.json", "package-lock.json"]) {
      const j = JSON.parse(readFileSync(path.join(hello, f), "utf8"));
      j.version = "0.1.1";
      if (j.packages?.[""]) j.packages[""].version = "0.1.1";
      writeFileSync(path.join(hello, f), `${JSON.stringify(j, null, 2)}\n`);
    }
    const src = path.join(hello, "src/graph.ts");
    writeFileSync(src, readFileSync(src, "utf8").replace('GRAPH_VERSION = "0.1.0"', 'GRAPH_VERSION = "0.1.1"'));
    must(spawnSync(process.execPath, ["scripts/generate-manifest.mjs"], { cwd: hello, encoding: "utf8" }), "generate-manifest");
    writeFileSync(path.join(fx.repo, "CHANGELOG.md"), `# Changelog\n\n${COMPLETE_SECTION("0.1.0")}`);
    fx.git("add", "-A");
    fx.git("commit", "-q", "-m", "release: v0.1.0");
    return fx.git("rev-parse", "HEAD");
  }

  /** Commits `edit`'s change on top of HEAD, returns what bumpOnlyDiff says against `from`, and drops the commit. */
  async function tryChange(fx: Fixture, from: string, edit: () => Promise<void> | void) {
    await edit();
    fx.git("add", "-A");
    fx.git("commit", "-q", "-m", "change");
    const d = G.bumpOnlyDiff(fx.repo, from, "HEAD");
    fx.git("reset", "-q", "--hard", "HEAD~1");
    return d;
  }

  it("tells the same tree and the release bump apart from every other change", async () => {
    const fx = await withSource();
    const base = fx.git("rev-parse", "HEAD");
    expect(G.bumpOnlyDiff(fx.repo, base, base)).toMatchObject({ same: true, others: [] });
    const release = bump(fx);
    const d = G.bumpOnlyDiff(fx.repo, base, release);
    expect(d.same).toBe(false);
    expect(d.others).toEqual([]);
    // Every kind of file the bump writes changed.
    expect(d.files).toEqual(
      expect.arrayContaining([
        "CHANGELOG.md",
        "package.json",
        "package-lock.json",
        "packages/sdk/package.json",
        "packages/testkit/package.json",
        "examples/plugins/hello/package.json",
        "examples/plugins/hello/package-lock.json",
        "examples/plugins/hello/graphloom.manifest.json",
        "examples/plugins/hello/src/graph.ts",
      ]),
    );
    expect(must(spawnSync(process.execPath, [path.join(fx.repo, "scripts/release/gate.mjs"), "bump-only", "--repo", fx.repo, "--from", base, "--to", release], { encoding: "utf8" }), "gate.mjs bump-only")).toBe("bump-only\n");

    const hello = path.join(fx.repo, "examples/plugins/hello");
    const editJson = (file: string, f: (j: Record<string, any>) => void) => {
      const j = JSON.parse(readFileSync(file, "utf8"));
      f(j);
      writeFileSync(file, `${JSON.stringify(j, null, 2)}\n`);
    };
    // A registry package in a lockfile.
    expect(
      (await tryChange(fx, base, () => editJson(path.join(hello, "package-lock.json"), (j) => (j.packages["node_modules/left-pad"] = { version: "1.3.0", resolved: "https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz" })))).others,
    ).toEqual(["M examples/plugins/hello/package-lock.json"]);
    // A package.json change beyond versions, and a source change beyond the version declaration.
    expect((await tryChange(fx, base, () => editJson(path.join(hello, "package.json"), (j) => (j.scripts.build = "tsc")))).others).toEqual(["M examples/plugins/hello/package.json"]);
    // Adding or removing a dependency on an in-repository package is no version bump, though its range is one.
    const runnerPkg = path.join(fx.repo, "packages/runner/package.json");
    expect((await tryChange(fx, base, () => editJson(runnerPkg, (j) => delete j.dependencies["@graphloom/sdk"]))).others).toEqual(["M packages/runner/package.json"]);
    expect((await tryChange(fx, base, () => editJson(runnerPkg, (j) => (j.dependencies["@graphloom/controller"] = "0.1.0")))).others).toEqual(["M packages/runner/package.json"]);
    expect((await tryChange(fx, base, () => editJson(runnerPkg, (j) => (j.dependencies["@graphloom/sdk"] = "file:../sdk")))).others).toEqual(["M packages/runner/package.json"]);
    expect((await tryChange(fx, base, () => writeFileSync(path.join(hello, "src/graph.ts"), readFileSync(path.join(hello, "src/graph.ts"), "utf8").replace("steps = 1", "steps = 2")))).others).toEqual([
      "M examples/plugins/hello/src/graph.ts",
    ]);
    // A manifest whose graph changed, the pinned Node, and a new file.
    expect((await tryChange(fx, base, () => editJson(path.join(hello, "graphloom.manifest.json"), (j) => (j.graphId = "other")))).others).toEqual(["M examples/plugins/hello/graphloom.manifest.json"]);
    expect((await tryChange(fx, base, () => editJson(path.join(fx.repo, "release/node.json"), (j) => (j.version = "1.0.0")))).others).toEqual(["M release/node.json"]);
    expect((await tryChange(fx, release, () => writeFileSync(path.join(fx.repo, "scripts/extra.mjs"), HEADER))).others).toEqual(["A scripts/extra.mjs"]);
    // Against the release commit itself, a further changelog edit is still only what the bump writes.
    expect((await tryChange(fx, release, () => writeFileSync(path.join(fx.repo, "CHANGELOG.md"), `# Changelog\n\n${COMPLETE_SECTION("0.1.0")}\nMore.\n`))).others).toEqual([]);
  }, 60_000);

  it("reuses a passed record for the same or a bump-only tree on the same Node and gate, and runs the gate otherwise", async () => {
    const fx = await withSource();
    const base = fx.git("rev-parse", "HEAD");
    const release = bump(fx);
    const tree = (rev: string) => fx.git("rev-parse", `${rev}^{tree}`);
    const record = G.gateRecord({
      version: "0.1.0",
      source: "local",
      node: "v26.0.0",
      "tested-commit": release,
      "tested-tree": tree(release),
      "release-commit": release,
      started: "2026-12-01T00:00:00Z",
      finished: "2026-12-01T00:28:00Z",
    });
    expect(record.commands).toEqual(GATE_COMMANDS);
    const decide = (over: Record<string, unknown> = {}) => G.decide({ repo: fx.repo, version: "0.1.0", commit: release, node: "v26.0.0", record, ...over });

    expect(decide()).toEqual({
      reuse: true,
      reason: `release.sh prepare's gate passed on v26.0.0 at 2026-12-01T00:28:00Z for ${release}, the same tree`,
      gateResult: { source: "prepare", testedCommit: release, testedTree: tree(release), diff: "same", node: "v26.0.0", finishedAt: "2026-12-01T00:28:00Z" },
    });
    // A later changelog edit (as in review of the release PR) differs only in what the bump writes.
    writeFileSync(path.join(fx.repo, "CHANGELOG.md"), `${readFileSync(path.join(fx.repo, "CHANGELOG.md"), "utf8")}\nReviewed.\n`);
    fx.git("commit", "-q", "-am", "changelog edit");
    const edited = fx.git("rev-parse", "HEAD");
    expect(decide({ commit: edited })).toMatchObject({ reuse: true, gateResult: { source: "prepare", diff: "bump-only", testedCommit: release } });
    // Anything else runs the gate, naming the file.
    await writeFile(path.join(fx.repo, "scripts/extra.mjs"), HEADER);
    fx.git("add", "-A");
    fx.git("commit", "-q", "-m", "a script");
    const other = fx.git("rev-parse", "HEAD");
    const ran = decide({ commit: other });
    expect(ran).toMatchObject({ reuse: false, gateResult: { source: "build" } });
    expect(ran.reason).toContain(`${other}'s tree differs from the tested tree ${tree(release)} beyond the version bump: A scripts/extra.mjs`);

    expect(decide({ node: "v26.1.0" }).reason).toContain("it ran on Node v26.0.0, not the pinned v26.1.0");
    expect(decide({ version: "0.2.0" }).reason).toContain("it is for 0.1.0, not 0.2.0");
    expect(decide({ record: { ...record, commands: ["npm test"] } }).reason).toContain("its commands");
    expect(decide({ record: { ...record, result: "fail" } }).reuse).toBe(false);
    expect(decide({ record: undefined })).toEqual({ reuse: false, reason: "there is no gate record from release.sh prepare", gateResult: { source: "build" } });
    expect(decide({ record: { ...record, testedTree: "0".repeat(40) } }).reason).toContain(`the tested tree ${"0".repeat(40)} is not in this repository`);

    // A CI record (prepare --snapshot) counts only for a --snapshot --unsigned build.
    const run = { id: 8, url: "https://github.com/stub/graphloom/actions/runs/8", workflow: "CI", event: "push", branch: "main", headSha: base, conclusion: "success" };
    const ciRecord = { ...G.gateRecord({ version: "0.1.0", source: "ci", "tested-commit": base, "tested-tree": tree(base), "release-commit": release, started: "s", finished: "f" }, run) };
    expect(ciRecord.node).toBeUndefined();
    expect(decide({ record: ciRecord }).reason).toContain("it trusts CI run 8, which only a --snapshot --unsigned build may rely on");
    expect(decide({ record: ciRecord, snapshot: true }).reuse).toBe(false);
    expect(decide({ record: ciRecord, snapshot: true, unsigned: true })).toEqual({
      reuse: true,
      reason: `CI run 8 (${run.url}) passed the full tier on ${base}, which differs from this commit only by the version bump`,
      gateResult: { source: "ci", testedCommit: base, testedTree: tree(base), diff: "bump-only", run },
    });

    // With no record, a snapshot build asks for a CI run on the commit, then on its first parent (the main commit).
    const asked: string[] = [];
    const findRun = (_repo: string, sha: string) => {
      asked.push(sha);
      return sha === base ? { run } : { reason: `no run on ${sha}` };
    };
    expect(decide({ record: undefined, snapshot: true, unsigned: true, ghRepo: "stub/graphloom", findRun })).toMatchObject({ reuse: true, gateResult: { source: "ci", testedCommit: base, diff: "bump-only" } });
    expect(asked).toEqual([release, base]);
    const none = decide({ record: undefined, snapshot: true, unsigned: true, ghRepo: "stub/graphloom", findRun: (_r: string, sha: string) => ({ reason: `no run on ${sha}` }) });
    expect(none.reuse).toBe(false);
    expect(none.reason).toBe(`there is no gate record from release.sh prepare; no run on ${release}; no run on ${base}`);
    // Never without --snapshot --unsigned.
    expect(decide({ record: undefined, snapshot: true, ghRepo: "stub/graphloom", findRun }).reuse).toBe(false);
  }, 60_000);

  it("takes only a successful full-tier run: a push to main of the exact commit, completed with success, newest first", () => {
    const sha = "a".repeat(40);
    const runs = [
      ciRun(1, sha),
      ciRun(2, sha, { conclusion: "failure" }),
      ciRun(3, sha, { event: "pull_request" }),
      ciRun(4, sha, { headBranch: "release/v0.1.0" }),
      ciRun(5, sha, { status: "in_progress", conclusion: "" }),
      ciRun(6, "b".repeat(40)),
      ciRun(7, sha),
    ];
    expect(G.successfulFullTierRuns(runs, sha).map((r: { databaseId: number }) => r.databaseId)).toEqual([7, 1]);
    expect(G.successfulFullTierRuns(undefined, sha)).toEqual([]);
  });

  it("records the gate result in release.json", async () => {
    const fx = await makeFixture();
    const sdkTgz = path.join(fx.base, "sdk.tgz");
    await writeFile(sdkTgz, "sdk\n");
    const common = { src: fx.repo, dest: fx.repo, version: "0.0.0", commit: fx.git("rev-parse", "HEAD"), epoch: 0, sdkTgz, nodePin: { version: "26.0.0", sha256: "0".repeat(64) }, platform: "linux-x64", repairable: [] };
    const gateResult = { source: "prepare", testedCommit: "c", testedTree: "t", diff: "same", node: "v26.0.0", finishedAt: "f" };
    const release = await A.releaseManifest({ ...common, gateResult });
    expect(release.gate).toEqual(GATE_COMMANDS);
    expect(release.gateResult).toEqual(gateResult);
    expect(Object.keys(release).slice(-2)).toEqual(["gate", "gateResult"]);
    expect("gateResult" in (await A.releaseManifest(common))).toBe(false);
  });
});

describe("release.sh prepare --snapshot: trusting the full-tier CI run (§6 \"Reusing a gate result\")", () => {
  it("is refused for a release that opens a PR, and for a build that is signed", async () => {
    const fx = await makeFixture();
    let r = fx.releaseSh(["prepare", "0.1.0", "--snapshot", "--node-dir", fx.nodeDir]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("--snapshot is for a local snapshot release, which opens no PR: pass --no-pr too");
    r = fx.releaseSh(["build", "0.1.0", "--snapshot", "--signing-key", fx.key]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("--snapshot is for a local snapshot release, which publish never takes: pass --unsigned too");
    r = fx.releaseSh(["build", "0.1.0", "--snapshot", "--unsigned", "--gate"]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("--gate and --snapshot are mutually exclusive");
    expect(fx.git("branch", "--list", "release/*")).toBe("");
  }, 60_000);

  it("skips only the gate's typecheck and tests when CI passed on main, recording the run in the gate record and the changelog", async () => {
    const fx = await makeFixture();
    await writeFile(path.join(fx.repo, "CHANGELOG.md"), `# Changelog\n\n${COMPLETE_SECTION("0.1.0")}`);
    const base = fx.git("rev-parse", "HEAD");
    const runs = path.join(fx.base, "runs.json");
    await writeJson(runs, [ciRun(7, base, { conclusion: "failure" }), ciRun(9, base, { event: "pull_request" }), ciRun(8, base)]);
    const r = fx.releaseSh(["prepare", "0.1.0", "--no-pr", "--snapshot", "--node-dir", fx.nodeDir], { GRAPHLOOM_STUB_GH_RUNS: runs });
    expect(r.status, r.stderr + r.stdout).toBe(0);
    const url = "https://github.com/stub/graphloom/actions/runs/8";
    expect(r.stdout).toContain(`gate: CI run 8 (${url}) passed the full tier on ${base}; the local gate's typecheck and tests will not run`);
    expect(fx.ghCalls()).toContain(`run list -R stub/graphloom --workflow ci.yml --commit ${base} --event push --branch main --limit 20 --json databaseId,url,headSha,headBranch,event,status,conclusion,workflowName`);
    // The manifests' build and the staged clone's install and build ran; the typecheck and tests did not.
    expect(gateSteps(fx)).toEqual(["build", "build"]);
    const commit = fx.git("rev-parse", "HEAD");
    const record = JSON.parse(readFileSync(path.join(fx.repo, "release-out", "gate", "v0.1.0.json"), "utf8"));
    expect(record).toMatchObject({ source: "ci", result: "pass", testedCommit: base, testedTree: fx.git("rev-parse", `${base}^{tree}`), releaseCommit: commit, ci: { id: 8, url, headSha: base } });
    const changelog = fx.git("show", "HEAD:CHANGELOG.md");
    expect(changelog).toContain(`- **Gate:** CI run 8 (${url}) passed the full tier on ${base}; a local snapshot, so no local gate ran.\n`);
    // It is the last upgrade note, before the components table.
    expect(changelog.indexOf("- **Gate:**")).toBeGreaterThan(changelog.indexOf("- **Digests:**"));
    expect(changelog.indexOf("- **Gate:**")).toBeLessThan(changelog.indexOf("### Components"));
    const body = /^PR body: (.+)$/m.exec(r.stdout)?.[1];
    expect(readFileSync(body!, "utf8")).toContain(`Gated by CI run 8 (${url}), the full tier on ${base}`);
  }, 120_000);

  it("falls back to the local gate, saying so, when main has no successful full-tier CI run", async () => {
    const fx = await makeFixture();
    await writeFile(path.join(fx.repo, "CHANGELOG.md"), `# Changelog\n\n${COMPLETE_SECTION("0.1.0")}`);
    const base = fx.git("rev-parse", "HEAD");
    const runs = path.join(fx.base, "runs.json");
    await writeJson(runs, [ciRun(7, base, { conclusion: "failure" })]);
    const r = fx.releaseSh(["prepare", "0.1.0", "--no-pr", "--snapshot", "--node-dir", fx.nodeDir], { GRAPHLOOM_STUB_GH_RUNS: runs });
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(r.stdout).toContain(`gate: --snapshot, but stub/graphloom has no successful full-tier CI run (ci.yml, a push to main) on ${base}; falling back to the local gate`);
    expect(gateSteps(fx)).toEqual(["build", "build", "typecheck", "test"]);
    expect(JSON.parse(readFileSync(path.join(fx.repo, "release-out", "gate", "v0.1.0.json"), "utf8")).source).toBe("local");
    expect(fx.git("show", "HEAD:CHANGELOG.md")).not.toContain("**Gate:**");
  }, 120_000);
});

describe("release.sh build reuses prepare's gate result (§6 \"Reusing a gate result\")", () => {
  /** Runs a kept-work fixture build of 0.1.0 and returns what it said, the gate steps it ran, and the gate result it passed to assemble. */
  function build(fx: Fixture, extra: NodeJS.ProcessEnv, flags: string[]) {
    writeFileSync(fx.gateLog, "");
    const out = path.join(fx.base, `out-${Math.random().toString(16).slice(2)}`);
    const r = fx.releaseSh(["build", "0.1.0", "--out", out, "--keep-work", ...flags], extra);
    const said = r.stdout + r.stderr;
    const work = /work directory kept: (.+)$/m.exec(said)?.[1];
    const resultFile = work ? path.join(work, "gate-result.json") : "";
    return { r, said, steps: gateSteps(fx), gateResult: resultFile && existsSync(resultFile) ? JSON.parse(readFileSync(resultFile, "utf8")) : undefined };
  }

  it.runIf(onLinuxX64)(
    "reuses it for the same tree and a bump-only diff; runs the gate for any other change and with --gate",
    async () => {
      const fx = await makeFixture();
      const extra = await buildable(fx, { registryPackage: false });
      fx.git("push", "-q", "origin", "main");
      await writeFile(path.join(fx.repo, "CHANGELOG.md"), `# Changelog\n\n${COMPLETE_SECTION("0.1.0")}`);
      const p = fx.releaseSh(["prepare", "0.1.0", "--no-pr", "--node-dir", fx.nodeDir], extra);
      expect(p.status, p.stderr + p.stdout).toBe(0);
      const release = fx.git("rev-parse", "HEAD");
      const node = `v${process.versions.node}`;

      let b = build(fx, extra, ["--unsigned"]);
      expect(b.said).toContain(`gate: reused: release.sh prepare's gate passed on ${node} at `);
      expect(b.said).toContain(`for ${release}, the same tree`);
      expect(b.said).toContain(`== 4. gate: reused; npm ci and build on ${node}`);
      expect(b.steps).toEqual(["build"]);
      expect(b.gateResult).toMatchObject({ source: "prepare", testedCommit: release, testedTree: fx.git("rev-parse", "HEAD^{tree}"), diff: "same", node });

      // A changelog edit after prepare: a bump-only diff.
      await writeFile(path.join(fx.repo, "CHANGELOG.md"), `${readFileSync(path.join(fx.repo, "CHANGELOG.md"), "utf8")}\nReviewed.\n`);
      fx.git("commit", "-q", "-am", "changelog edit");
      b = build(fx, extra, ["--unsigned"]);
      expect(b.said).toContain(`for ${release}, whose tree differs from this commit's only by the version bump`);
      expect(b.steps).toEqual(["build"]);
      expect(b.gateResult).toMatchObject({ source: "prepare", testedCommit: release, diff: "bump-only" });

      // --gate runs it anyway.
      b = build(fx, extra, ["--unsigned", "--gate"]);
      expect(b.said).toContain("gate: running: --gate");
      expect(b.steps).toEqual(["build", "typecheck", "test"]);
      expect(b.gateResult).toEqual({ source: "build" });

      // Any other change runs it, naming the file.
      await writeFile(path.join(fx.repo, "scripts", "extra.mjs"), HEADER);
      fx.git("add", "-A");
      fx.git("commit", "-q", "-m", "a script");
      b = build(fx, extra, ["--unsigned"]);
      expect(b.said).toContain("gate: running: the gate record cannot be reused: ");
      expect(b.said).toContain("beyond the version bump: A scripts/extra.mjs");
      expect(b.steps).toEqual(["build", "typecheck", "test"]);
      expect(b.gateResult).toEqual({ source: "build" });
    },
    300_000,
  );

  it.runIf(onLinuxX64)(
    "--snapshot --unsigned relies on the CI run prepare --snapshot trusted, or finds one itself; any other build runs the gate",
    async () => {
      const fx = await makeFixture();
      const extra = await buildable(fx, { registryPackage: false });
      fx.git("push", "-q", "origin", "main");
      await writeFile(path.join(fx.repo, "CHANGELOG.md"), `# Changelog\n\n${COMPLETE_SECTION("0.1.0")}`);
      const base = fx.git("rev-parse", "HEAD");
      const runs = path.join(fx.base, "runs.json");
      await writeJson(runs, [ciRun(8, base)]);
      const withRuns = { ...extra, GRAPHLOOM_STUB_GH_RUNS: runs };
      const p = fx.releaseSh(["prepare", "0.1.0", "--no-pr", "--snapshot", "--node-dir", fx.nodeDir], withRuns);
      expect(p.status, p.stderr + p.stdout).toBe(0);
      const url = "https://github.com/stub/graphloom/actions/runs/8";

      let b = build(fx, withRuns, ["--unsigned"]);
      expect(b.said).toContain("gate: running: the gate record cannot be reused: it trusts CI run 8, which only a --snapshot --unsigned build may rely on");
      expect(b.steps).toEqual(["build", "typecheck", "test"]);

      b = build(fx, withRuns, ["--unsigned", "--snapshot"]);
      expect(b.said).toContain(`gate: reused: CI run 8 (${url}) passed the full tier on ${base}, which differs from this commit only by the version bump`);
      expect(b.steps).toEqual(["build"]);
      expect(b.gateResult).toMatchObject({ source: "ci", testedCommit: base, diff: "bump-only", run: { id: 8, url } });

      // With no record (prepared elsewhere), it asks gh about the commit and the main commit it was cut from.
      await rm(path.join(fx.repo, "release-out", "gate"), { recursive: true });
      const calls = fx.ghCalls().length;
      b = build(fx, withRuns, ["--unsigned", "--snapshot"]);
      expect(b.gateResult).toMatchObject({ source: "ci", testedCommit: base, run: { id: 8 } });
      expect(fx.ghCalls().slice(calls).filter((c) => c.startsWith("run list")).map((c) => /--commit (\w+)/.exec(c)?.[1])).toEqual([fx.git("rev-parse", "HEAD"), base]);

      // No successful run: the local gate, saying why.
      b = build(fx, extra, ["--unsigned", "--snapshot"]);
      expect(b.said).toContain(`gate: running: there is no gate record from release.sh prepare; stub/graphloom has no successful full-tier CI run (ci.yml, a push to main) on ${fx.git("rev-parse", "HEAD")}`);
      expect(b.steps).toEqual(["build", "typecheck", "test"]);
      expect(b.gateResult).toEqual({ source: "build" });
    },
    300_000,
  );
});

describe("release.sh publish refuses a build that trusted CI (§6 \"Reusing a gate result\")", () => {
  it("refuses assets whose release.json records a CI run in place of the local gate", async () => {
    const fx = await releasableFixture();
    const assets = await makeAssets(fx, "0.1.0", { gateResult: { source: "ci", run: { id: 8 } } });
    const r = fx.releaseSh(["publish", "0.1.0", "--assets", assets.dir, "--signing-key", fx.key, "--dry-run"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("release.json records a build that relied on a CI run instead of a local gate (a local snapshot)");
    expect(fx.git("tag", "-l")).toBe("");
  }, 60_000);
});
