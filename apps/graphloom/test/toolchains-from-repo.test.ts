// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * A toolchain whose version is read from the repository (docs/design-toolchains.md §2.1): `go: from:go.mod`,
 * `node: from:.nvmrc` and the other readers, read at the run's base commit (never the working tree), resolved against
 * the operator's toolchains config like a literal version, and pinned with where it came from. Fake `go` and `node`
 * scripts in temporary directories stand for the installs; HOME and the toolchains config are temporary.
 */
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { loadRunState, parseTaskYaml, saveRunState } from "@graphloom/controller";
import { describePins, readDeclaredVersions, resolveDeclaredToolchains, resolveTaskToolchains } from "../src/toolchains.js";
import { hubRequest } from "../src/hub-client.js";
import { runHubDoctor } from "../src/hub-environment.js";
import { preflightVerdict } from "../src/hub-preflight.js";
import { sweepStaleBaseCheckouts } from "../src/rehearsal.js";
import { childEnvironment } from "./hub-harness.js";
import { passingDoctor, socketEnvironment } from "./hub-test-env.js";

const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const cli = path.join(root, "apps/graphloom/dist/main.js");
const dirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function executable(file: string, text: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
  await chmod(file, 0o755);
}

async function fakeGo(dir: string, version: string): Promise<string> {
  const install = path.join(dir, `go${version}`);
  await executable(path.join(install, "bin", "go"), `#!/bin/sh\necho "go version go${version} linux/amd64"\n`);
  return install;
}

async function fakeNode(dir: string, version: string): Promise<string> {
  const install = path.join(dir, `node-v${version}`);
  await executable(path.join(install, "bin", "node"), `#!/bin/sh\nif [ "$1" = --version ]; then echo v${version}; exit 0; fi\nexec "${process.execPath}" "$@"\n`);
  return install;
}

const git = (cwd: string, ...args: string[]) => execFileAsync("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", ...args], { cwd }).then((r) => r.stdout.trim());

/** A repository whose files are committed as given; returns the commit. */
async function commitFiles(repo: string, files: Record<string, string>, message = "c"): Promise<string> {
  for (const [file, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(repo, file)), { recursive: true });
    await writeFile(path.join(repo, file), text);
  }
  await git(repo, "add", "-A");
  await git(repo, "commit", "-q", "--allow-empty", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

async function repository(files: Record<string, string>): Promise<{ repo: string; commit: string }> {
  const repo = path.join(await tempDir("gl-tcf-repo-"), "repo");
  await mkdir(repo);
  await git(repo, "init", "-q");
  return { repo, commit: await commitFiles(repo, files) };
}

describe("reading a toolchain's version from the repository", () => {
  it("reads go.mod's go directive at the commit, not the working tree, and ignores a toolchain directive", async () => {
    const { repo, commit } = await repository({ "go.mod": "module example.com/m\n\n// go 1.20.1 in a comment\ngo 1.27.5\n\ntoolchain go1.27.6\n" });
    // The working tree says otherwise, uncommitted: the commit is what is read.
    await writeFile(path.join(repo, "go.mod"), "module example.com/m\n\ngo 1.26.9\n");
    const read = await readDeclaredVersions({ go: "from:go.mod", node: "24.22.3" }, { repoPath: repo, commit });
    expect(read).toEqual({ requested: { go: "1.27.5", node: "24.22.3" }, sources: { go: { file: "go.mod", commit } }, problems: [] });
  });

  it("reads .nvmrc, .node-version, an exact package.json engines.node, .java-version and .tool-versions, in subdirectories too", async () => {
    const { repo, commit } = await repository({
      ".nvmrc": "v24.22.3\n",
      "web/.node-version": "24.6.0\n",
      "app/package.json": JSON.stringify({ name: "a", engines: { node: "24.1.0" } }),
      ".java-version": "25.0.4\n",
      ".tool-versions": "# asdf\nnodejs 24.22.3\ngolang 1.27.5\nkubectl 1.35.0\n",
    });
    const at = { repoPath: repo, commit };
    expect((await readDeclaredVersions({ node: "from:.nvmrc" }, at)).requested).toEqual({ node: "24.22.3" });
    expect((await readDeclaredVersions({ node: "from:web/.node-version" }, at)).requested).toEqual({ node: "24.6.0" });
    expect((await readDeclaredVersions({ node: "from:app/package.json" }, at)).requested).toEqual({ node: "24.1.0" });
    expect((await readDeclaredVersions({ java: "from:.java-version" }, at)).requested).toEqual({ java: "25.0.4" });
    expect((await readDeclaredVersions({ go: "from:.tool-versions", kubectl: "from:.tool-versions" }, at)).requested).toEqual({ go: "1.27.5", kubectl: "1.35.0" });
  });

  it("refuses a file that names no exact version, saying what it found, and a file or toolchain it cannot read", async () => {
    const { repo, commit } = await repository({
      "go.mod": "module m\n\ngo 1.27\n",
      ".nvmrc": "lts/iron\n",
      "package.json": JSON.stringify({ engines: { node: ">=20" } }),
      ".tool-versions": "nodejs 24.22.3\n",
    });
    const at = { repoPath: repo, commit };
    const problems = async (declared: Record<string, string>) => (await readDeclaredVersions(declared, at)).problems.map((p) => p.problem);
    const short = commit.slice(0, 12);
    expect(await problems({ go: "from:go.mod" })).toEqual([`go from:go.mod: go.mod at ${short}: its go directive is "1.27", a language version rather than an exact release such as 1.27.4; write the release in go.mod (go 1.27.4), or a literal version in toolchains`]);
    expect(await problems({ node: "from:.nvmrc" })).toEqual([`node from:.nvmrc: .nvmrc at ${short}: it holds "lts/iron", not an exact version such as 24.22.3`]);
    expect(await problems({ node: "from:package.json" })).toEqual([`node from:package.json: package.json at ${short}: its engines.node is ">=20", a range rather than one exact version such as 24.22.3`]);
    expect(await problems({ go: "from:.tool-versions" })).toEqual([`go from:.tool-versions: .tool-versions at ${short}: it has no golang line`]);
    expect(await problems({ go: "from:.nvmrc" })).toEqual(["go from:.nvmrc: GraphLoom reads a go version from go.mod, .tool-versions, not from .nvmrc"]);
    expect(await problems({ node: "from:VERSION" })).toEqual(["node from:VERSION: GraphLoom reads a node version from .nvmrc, .node-version, package.json, .tool-versions, not from VERSION"]);
    for (const name of ["constructor", "__proto__", "web/toString"]) expect(await problems({ node: `from:${name}` })).toEqual([expect.stringMatching(/^node from:\S+: GraphLoom reads a node version from .* not from (constructor|__proto__|toString)$/)]);
    expect(await problems({ go: "from:sub/go.mod" })).toEqual([`go from:sub/go.mod: sub/go.mod is not a file in ${repo} at ${short} (the run's base commit)`]);
    expect((await readDeclaredVersions({ go: "from:go.mod" }, undefined)).problems.map((p) => p.problem)).toEqual(["go from:go.mod: the run has no repository to read it from"]);
  });

  it("refuses a version the toolchains config does not map, naming the version, the file and commit, and how to register it", async () => {
    const dir = await tempDir("gl-tcf-reg-");
    const { repo, commit } = await repository({ "go.mod": "module m\n\ngo 1.27.5\n" });
    const go = await fakeGo(dir, "1.27.4");
    const config = path.join(dir, "toolchains.json");
    await writeFile(config, JSON.stringify({ go: { "1.27.4": go } }));
    const env = { HOME: dir, GRAPHLOOM_TOOLCHAINS_CONFIG: config };
    const [r] = await resolveDeclaredToolchains({ go: "from:go.mod" }, { repoPath: repo, commit }, env);
    expect(r).toMatchObject({ name: "go", version: "1.27.5", source: { file: "go.mod", commit } });
    const problem = (r as { problem: string }).problem;
    expect(problem).toContain(`go 1.27.5 (from go.mod at ${commit.slice(0, 12)}) is not in the toolchains config ${config} (go: 1.27.4); register it there: add "1.27.5": "<install dir>" under "go"`);
    expect(problem).toContain("`GOTOOLCHAIN=go1.27.5 go version` downloads it to $(go env GOMODCACHE)/golang.org/toolchain@v0.0.1-go1.27.5.");
    await expect(resolveTaskToolchains({ go: "from:go.mod" }, env, { repoPath: repo, commit })).rejects.toThrow(/go 1\.27\.5 \(from go\.mod at [0-9a-f]{12}\) is not in the toolchains config/);
    // A literal version keeps its message, with no source and no hint.
    const [literal] = await resolveDeclaredToolchains({ go: "1.27.0" }, { repoPath: repo, commit }, env);
    expect((literal as { problem: string }).problem).toBe(`go 1.27.0 is not in the toolchains config ${config} (go: 1.27.4)`);
    // Registered: it resolves and the pin carries where it came from.
    const go5 = await fakeGo(dir, "1.27.5");
    await writeFile(config, JSON.stringify({ go: { "1.27.4": go, "1.27.5": go5 } }));
    const pins = await resolveTaskToolchains({ go: "from:go.mod" }, env, { repoPath: repo, commit });
    expect(pins).toEqual([{ name: "go", version: "1.27.5", dir: go5, source: { file: "go.mod", commit } }]);
    expect(describePins(pins)).toBe(`go 1.27.5 from go.mod at ${commit.slice(0, 12)} (${go5})`);
  });

  it("parses from:<file> in a task's block, and refuses a path that leaves the repository", () => {
    const task = (line: string) => parseTaskYaml(`graph: g\nrepo: ./repo\ntoolchains:\n  ${line}\nrequest: x\n`);
    expect(task("go: from:go.mod").toolchains).toEqual({ go: "from:go.mod" });
    expect(task('node: "from:web/.nvmrc"').toolchains).toEqual({ node: "from:web/.nvmrc" });
    for (const bad of ["go: from:../go.mod", "go: from:/etc/go.mod", "go: from:", "go: from:./go.mod", "go: from:a//go.mod"]) expect(() => task(bad)).toThrow(/nor from:<file>/);
  });
});

/** A graph with no jobs whose environment check prints the Go it sees. */
const PLUGIN = `
export function createGraph() {
  return {
    describe() {
      return {
        graphId: "tc", version: "1.0.0",
        stages: [{ id: "done", name: "Done", requirementIds: [] }], requirements: [], defaultValidators: [],
        environment: { checks: [{ id: "go", argv: ["go", "version"], timeoutMs: 30000 }] },
      };
    },
    advance() { return { action: { type: "stop", stop: { reason: "complete", blocker: "none" } }, reason: "No work required" }; },
  };
}
`;

async function runFixture(toolchains: string, plugin = PLUGIN) {
  const dir = await tempDir("gl-tcf-run-");
  const repo = path.join(dir, "repo");
  await mkdir(repo);
  await git(repo, "init", "-q");
  const bundle = path.join(dir, "bundle");
  await mkdir(bundle);
  await writeFile(path.join(bundle, "graphloom.manifest.json"), JSON.stringify({ graphId: "tc", version: "1.0.0", sdkProtocol: 1, repairContract: "opaque", entryPoints: { createGraph: "./index.mjs" } }));
  await writeFile(path.join(bundle, "index.mjs"), plugin);
  const taskDir = path.join(dir, "task");
  await mkdir(path.join(taskDir, "plugins"), { recursive: true });
  await symlink(bundle, path.join(taskDir, "plugins", "tc"));
  await symlink(repo, path.join(taskDir, "repo"));
  const taskPath = path.join(taskDir, "task.yaml");
  await writeFile(taskPath, `graph: tc\nrepo: ./repo\ntoolchains:\n${toolchains}request: Check the toolchains.\n`);
  const agent = path.join(dir, "claude");
  await executable(agent, `#!/bin/sh\nexec "${process.execPath}" "${path.join(root, "apps/graphloom/test/fixtures/cli-agent.mjs")}" "$@"\n`);
  const runner = path.join(dir, "runner.json");
  await writeFile(runner, JSON.stringify({ harness: "claude-code", allowUnrestricted: true, claude: { command: agent } }));
  const toolchainsFile = path.join(dir, "toolchains.json");
  const env: NodeJS.ProcessEnv = { ...childEnvironment(dir), GRAPHLOOM_RUNNER_CONFIG: runner, GRAPHLOOM_TOOLCHAINS_CONFIG: toolchainsFile };
  const graphloom = (args: string[]) =>
    (args[0] === "__umask077"
      ? execFileAsync("sh", ["-c", 'umask 077 && exec "$0" "$@"', process.execPath, cli, ...args.slice(1)], { cwd: dir, env, maxBuffer: 16 * 1024 * 1024 })
      : execFileAsync(process.execPath, [cli, ...args], { cwd: dir, env, maxBuffer: 16 * 1024 * 1024 })).then(
      ({ stdout, stderr }) => ({ stdout, stderr, code: 0 }),
      (err: { stdout?: string; stderr?: string; code?: number }) => ({ stdout: err.stdout ?? "", stderr: err.stderr ?? "", code: typeof err.code === "number" ? err.code : 1 }),
    );
  return { dir, repo, taskPath, toolchainsFile, graphloom };
}

describe("a run whose Go comes from go.mod", () => {
  it("checks, doctors, pins it from the base commit with its source, shows it in inspect, and a resume --toolchain still moves it", async () => {
    const f = await runFixture("  go: from:go.mod\n");
    const installs = path.join(f.dir, "installs");
    const go4 = await fakeGo(installs, "1.27.4");
    const go5 = await fakeGo(installs, "1.27.5");
    const base = await commitFiles(f.repo, { "go.mod": "module m\n\ngo 1.27.4\n" });
    // An uncommitted bump in the operator's working tree is not the base: the run reads the commit.
    await writeFile(path.join(f.repo, "go.mod"), "module m\n\ngo 1.27.5\n");
    await writeFile(f.toolchainsFile, JSON.stringify({ go: { "1.27.4": go4, "1.27.5": go5 } }));
    const short = base.slice(0, 12);

    const checked = JSON.parse((await f.graphloom(["check", f.taskPath])).stdout) as { problems: string[]; toolchains: string[]; environmentOutputs: Record<string, string> };
    expect(checked.problems.filter((p) => !p.startsWith("harness capability:"))).toEqual([]);
    expect(checked.toolchains).toEqual([`go 1.27.4 from go.mod at ${short} (${go4})`]);
    expect(checked.environmentOutputs.go).toBe("go version go1.27.4 linux/amd64\n");
    const doctor = JSON.parse((await f.graphloom(["doctor", "--json", "--task", f.taskPath])).stdout) as { checks: Array<{ name: string; status: string; detail: string }> };
    expect(doctor.checks.find((c) => c.name === "toolchain go")).toMatchObject({ status: "pass", detail: `1.27.4 from go.mod at ${short} (${go4}): go version go1.27.4 linux/amd64` });

    const run = await f.graphloom(["run", f.taskPath]);
    expect(run.code, run.stderr).toBe(0);
    expect(run.stderr).toContain(`toolchains: go 1.27.4 from go.mod at ${short} (${go4})`);
    const report = JSON.parse(run.stdout) as { stateDir: string };
    const pinned = { name: "go", version: "1.27.4", dir: go4, source: { file: "go.mod", commit: base } };
    expect((await loadRunState(report.stateDir)).toolchains).toEqual([pinned]);
    const inspect = JSON.parse((await f.graphloom(["inspect", report.stateDir])).stdout) as { toolchains: unknown };
    expect(inspect.toolchains).toEqual([pinned]);

    // A resume keeps the pin (the go.mod that changed since is not read again) ...
    const stop = async () => { const s = await loadRunState(report.stateDir); await saveRunState({ ...s, status: "stopped", stopReason: "operator stop" }); };
    await stop();
    await commitFiles(f.repo, {}, "the bump, committed");
    const resumed = await f.graphloom(["resume", report.stateDir]);
    expect(resumed.code, resumed.stderr).toBe(0);
    expect((await loadRunState(report.stateDir)).toolchains).toEqual([pinned]);
    // ... and the operator's literal move still works, recorded without a source.
    await stop();
    const moved = await f.graphloom(["resume", report.stateDir, "--toolchain", "go=1.27.5"]);
    expect(moved.code, moved.stderr).toBe(0);
    const after = await loadRunState(report.stateDir);
    expect(after.toolchains).toEqual([{ name: "go", version: "1.27.5", dir: go5 }]);
    expect(after.toolchainTransitions).toEqual([expect.objectContaining({ from: [pinned], to: [{ name: "go", version: "1.27.5", dir: go5 }] })]);
  }, 120_000);

  it("refuses the run, naming the file, when go.mod's version is not registered or not exact; a literal task is unchanged", async () => {
    const f = await runFixture("  go: from:go.mod\n");
    const go4 = await fakeGo(path.join(f.dir, "installs"), "1.27.4");
    await writeFile(f.toolchainsFile, JSON.stringify({ go: { "1.27.4": go4 } }));
    await commitFiles(f.repo, { "go.mod": "module m\n\ngo 1.27.9\n" });
    const refused = await f.graphloom(["run", f.taskPath]);
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toMatch(/go 1\.27\.9 \(from go\.mod at [0-9a-f]{12}\) is not in the toolchains config .* \(go: 1\.27\.4\); register it there/);
    const checked = await f.graphloom(["check", f.taskPath]);
    expect(checked.code).toBe(1);
    expect(checked.stdout).toContain("go 1.27.9 (from go.mod at");
    await commitFiles(f.repo, { "go.mod": "module m\n\ngo 1.27\n" });
    const inexact = await f.graphloom(["run", f.taskPath]);
    expect(inexact.code).not.toBe(0);
    expect(inexact.stderr).toContain('its go directive is "1.27", a language version');
  }, 120_000);
});

describe("doctor --task --base-source remote (what the hub's preflight runs)", () => {
  it("reads go.mod at the remote's default branch, where a hub submission starts, not at the clone's stale HEAD", async () => {
    const f = await runFixture("  go: from:go.mod\n");
    const installs = path.join(f.dir, "installs");
    const go4 = await fakeGo(installs, "1.27.4");
    const go5 = await fakeGo(installs, "1.27.5");
    await writeFile(f.toolchainsFile, JSON.stringify({ go: { "1.27.4": go4, "1.27.5": go5 } }));
    // The clone tracks a remote that has moved on to Go 1.27.5; its own HEAD still says 1.27.4.
    const remote = path.join(f.dir, "remote.git");
    await execFileAsync("git", ["init", "-q", "--bare", "-b", "main", remote]);
    await git(f.repo, "checkout", "-q", "-b", "main");
    await commitFiles(f.repo, { "go.mod": "module m\n\ngo 1.27.4\n" });
    await git(f.repo, "remote", "add", "origin", remote);
    await git(f.repo, "push", "-q", "-u", "origin", "main");
    const other = path.join(f.dir, "other");
    await execFileAsync("git", ["clone", "-q", remote, other]);
    const bumped = await commitFiles(other, { "go.mod": "module m\n\ngo 1.27.5\n" }, "bump go");
    await git(other, "push", "-q", "origin", "main");
    const goCheck = async (extra: string[]) => (JSON.parse((await f.graphloom(["doctor", "--json", "--task", f.taskPath, ...extra])).stdout) as { checks: Array<{ name: string; detail: string }> }).checks.find((c) => c.name === "toolchain go")?.detail;
    expect(await goCheck([])).toMatch(/^1\.27\.4 from go\.mod at /);
    expect(await goCheck(["--base-source", "remote"])).toBe(`1.27.5 from go.mod at ${bumped.slice(0, 12)} (${go5}): go version go1.27.5 linux/amd64`);
    const bad = await f.graphloom(["doctor", "--task", f.taskPath, "--base-source", "upstream"]);
    expect(bad.stderr).toContain("--base-source needs remote or local");
  }, 120_000);
});

describe("the hub's preflight", () => {
  it("doctors a submission at the base it will start from (the remote's default branch), and a rehearsal at the clone's HEAD", async () => {
    const calls: Array<[string | undefined, string | undefined]> = [];
    const doctor = async (taskPath: string | undefined, baseSource?: "remote" | "local") => { calls.push([taskPath, baseSource]); return passingDoctor(); };
    const env = await socketEnvironment(cleanups, 3, undefined, undefined, undefined, undefined, { doctor });
    await hubRequest("POST", "/v1/submissions", { taskPath: "/tasks/a.yaml", preflight: true }, env.socket);
    await hubRequest("POST", "/v1/submissions", { taskPath: "/tasks/b.yaml", preflight: true, rehearsal: { commands: "stub" } }, env.socket);
    await hubRequest("POST", "/v1/doctor", { taskPath: "/tasks/c.yaml" }, env.socket);
    expect(calls).toEqual([["/tasks/a.yaml", "remote"], ["/tasks/b.yaml", "local"], ["/tasks/c.yaml", "remote"]]);
  });
});

/**
 * A graph whose environment check compares the Go on PATH with go.mod's go line in its working directory, as an issue-fix
 * profile's environment check does (`go env GOVERSION` against go.mod), and one that needs a file only the newer base has.
 */
const BASE_PLUGIN = `
export function createGraph() {
  return {
    describe() {
      return {
        graphId: "tc", version: "1.0.0",
        stages: [{ id: "done", name: "Done", requirementIds: [] }], requirements: [], defaultValidators: [],
        environment: { checks: [
          { id: "go", argv: ["sh", "-c", 'have=$(go version | cut -d" " -f3); want=go$(sed -n "s/^go //p" go.mod); [ "$have" = "$want" ] || { echo "$have found; go.mod needs $want" >&2; exit 1; }; echo "$have"'], timeoutMs: 30000 },
          { id: "check-req", argv: ["sh", "-c", "test -f scripts/check-req || { echo missing scripts/check-req >&2; exit 2; }"], timeoutMs: 30000 },
          { id: "modes", argv: ["stat", "-c", "%a", "go.mod"], timeoutMs: 30000 },
        ] },
      };
    },
    advance() { return { action: { type: "stop", stop: { reason: "complete", blocker: "none" } }, reason: "No work required" }; },
  };
}
`;

/** The operator's clone as git sees it: HEAD, its branches, index and working tree, and its worktrees. */
async function cloneState(repo: string): Promise<string> {
  return [
    await git(repo, "rev-parse", "HEAD"),
    await git(repo, "symbolic-ref", "HEAD"),
    await git(repo, "for-each-ref", "refs/heads", "refs/tags"),
    await git(repo, "status", "--porcelain", "--untracked-files=all"),
    await git(repo, "worktree", "list", "--porcelain"),
  ].join("\n--\n");
}

/**
 * The scenario of #448's report: the clone's checked-out HEAD is stale (go 1.27.4, no scripts/check-req) while the remote's
 * default branch has moved on (go 1.27.5 and the file); toolchains say go: from:go.mod.
 */
async function staleCloneFixture(taskExtra = "") {
  const f = await runFixture("  go: from:go.mod\n", BASE_PLUGIN);
  const installs = path.join(f.dir, "installs");
  const go4 = await fakeGo(installs, "1.27.4");
  const go5 = await fakeGo(installs, "1.27.5");
  await writeFile(f.toolchainsFile, JSON.stringify({ go: { "1.27.4": go4, "1.27.5": go5 } }));
  if (taskExtra !== "") await writeFile(f.taskPath, `graph: tc\nrepo: ./repo\n${taskExtra}toolchains:\n  go: from:go.mod\nrequest: Check the toolchains.\n`);
  const remote = path.join(f.dir, "remote.git");
  await execFileAsync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  await git(f.repo, "checkout", "-q", "-b", "main");
  const stale = await commitFiles(f.repo, { "go.mod": "module m\n\ngo 1.27.4\n" });
  await git(f.repo, "remote", "add", "origin", remote);
  await git(f.repo, "push", "-q", "-u", "origin", "main");
  const other = path.join(f.dir, "other");
  await execFileAsync("git", ["clone", "-q", remote, other]);
  const bumped = await commitFiles(other, { "go.mod": "module m\n\ngo 1.27.5\n", "scripts/check-req": "ok\n" }, "bump go");
  await git(other, "push", "-q", "origin", "main");
  // An untracked file of the operator's: it must stay where it is, untouched.
  await writeFile(path.join(f.repo, "notes.txt"), "mine\n");
  return { ...f, go4, go5, stale, bumped };
}

type DoctorJson = { checks: Array<{ section: string; name: string; status: string; detail: string }> };

describe("environment checks at the base a run starts from", () => {
  it("doctor --task --base-source remote runs them in a checkout of the remote's base, leaving the operator's clone as it was", async () => {
    const f = await staleCloneFixture();
    const before = await cloneState(f.repo);
    const doctor = async (extra: string[]) => {
      // Under the hub's UMask=0077: the base checkout still has a developer's clone's modes, as a run's worktree does.
      const ran = await f.graphloom(["__umask077", "doctor", "--json", "--task", f.taskPath, ...extra]);
      const checks = (JSON.parse(ran.stdout) as DoctorJson).checks;
      return Object.fromEntries(checks.filter((c) => c.section === "task" && /^(toolchain|environment) /.test(c.name)).map((c) => [c.name, `${c.status} ${c.detail}`]));
    };
    expect(await doctor(["--base-source", "remote"])).toEqual({
      "toolchain go": `pass 1.27.5 from go.mod at ${f.bumped.slice(0, 12)} (${f.go5}): go version go1.27.5 linux/amd64`,
      "environment go": "pass go1.27.5",
      "environment check-req": "pass sh -c test -f scripts/check-req || { echo missing scripts/check-req >&2; exit 2; }",
      "environment modes": "pass 644",
    });
    expect(await readdir(os.tmpdir()).then((names) => names.filter((n) => n.startsWith("graphloom-base-checkout-")))).toEqual([]);
    expect(await cloneState(f.repo)).toBe(before);
    // Local (and the default): the clone's HEAD and working tree, as before.
    const local = await doctor(["--base-source", "local"]);
    expect(local["toolchain go"]).toMatch(/^pass 1\.27\.4 from go\.mod at /);
    expect(local["environment go"]).toBe("pass go1.27.4");
    expect(local["environment check-req"]).toMatch(/^fail missing scripts\/check-req \(exit 2\)/);
    expect(await doctor([])).toEqual(local);
    expect(await cloneState(f.repo)).toBe(before);
  }, 120_000);

  it("the hub's preflight (its doctor child, read at the remote's base) would not refuse a loop's or a submission's start", async () => {
    const f = await staleCloneFixture();
    const before = await cloneState(f.repo);
    const env: NodeJS.ProcessEnv = { ...childEnvironment(f.dir), GRAPHLOOM_TOOLCHAINS_CONFIG: f.toolchainsFile };
    const { report } = await runHubDoctor(env, { directory: f.dir, runnerConfig: path.join(f.dir, "runner.json") }, f.taskPath, 120_000, "remote");
    const verdict = preflightVerdict(report);
    expect(verdict.failures.filter((c) => c.section === "task")).toEqual([]);
    expect(report.checks.filter((c) => c.section === "task" && c.name.startsWith("environment ")).map((c) => [c.name, c.status])).toEqual([["environment go", "pass"], ["environment check-req", "pass"], ["environment modes", "pass"]]);
    expect(await cloneState(f.repo)).toBe(before);
  }, 120_000);

  it("check runs them where the task's base is: baseSource: remote in the task reads the remote's default branch", async () => {
    const f = await staleCloneFixture("baseSource: remote\n");
    const before = await cloneState(f.repo);
    const checked = JSON.parse((await f.graphloom(["check", f.taskPath])).stdout) as { problems: string[]; toolchains: string[]; environmentOutputs: Record<string, string> };
    expect(checked.problems.filter((p) => !p.startsWith("harness capability:"))).toEqual([]);
    expect(checked.toolchains).toEqual([`go 1.27.5 from go.mod at ${f.bumped.slice(0, 12)} (${f.go5})`]);
    expect(checked.environmentOutputs.go).toBe("go1.27.5\n");
    expect(await cloneState(f.repo)).toBe(before);
  }, 120_000);
});

describe("a base checkout a killed doctor left behind", () => {
  it("is removed by the next one when its process is gone; a live one's, one with no owner pid, another prefix and a link are kept", async () => {
    const tmp = await tempDir("gl-tcf-sweep-");
    const dead = await new Promise<number>((done) => { const child = execFile(process.execPath, ["-e", ""]); child.on("exit", () => done(child.pid!)); });
    const make = async (name: string, owner?: number) => { const dir = path.join(tmp, name); await mkdir(path.join(dir, "repository"), { recursive: true }); if (owner !== undefined) await writeFile(path.join(dir, "owner.pid"), `${owner}\n`); return dir; };
    await make("graphloom-base-checkout-dead", dead);
    await make("graphloom-base-checkout-live", process.pid);
    await make("graphloom-base-checkout-new");
    const old = await make("graphloom-base-checkout-backup");
    await utimes(old, new Date(0), new Date(0));
    await make("other-dead", dead);
    const target = await make("target", dead);
    await symlink(target, path.join(tmp, "graphloom-base-checkout-link"));
    await sweepStaleBaseCheckouts(tmp);
    expect((await readdir(tmp)).sort()).toEqual(["graphloom-base-checkout-backup", "graphloom-base-checkout-link", "graphloom-base-checkout-live", "graphloom-base-checkout-new", "other-dead", "target"]);
  });
});
