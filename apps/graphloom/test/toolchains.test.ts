// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Per-run toolchains (docs/design-toolchains.md): resolution against the operator's toolchains config, the
 * environment a run's processes get, the pin at intake and on resume, `check` and `doctor --task`, an agent
 * session's environment, two hub runs on different toolchains at once, and toolchains a graph declares from its
 * task config (an issue-fix profile's). Every toolchain is a fake `go`, `java`, `node`, `kind`, `helm` or `kubectl`
 * script in a temporary directory that prints its version (`java` to stderr, as the real one does); nothing is
 * downloaded.
 */
import { execFile } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { loadRunState, saveRunState } from "@graphloom/controller";
import type { HubSubmission } from "@graphloom/sdk";
import { hubRequest } from "../src/hub-client.js";
import { preflightVerdict } from "../src/hub-preflight.js";
import type { DoctorReport } from "../src/doctor.js";
import {
  bundleDeclaredToolchains,
  parseToolchainsConfig,
  resolveToolchains,
  ToolchainError,
  toolchainEnvironment,
  toolchainFlags,
} from "../src/toolchains.js";
import { childEnvironment, useTestHubs } from "./hub-harness.js";

const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const cli = path.join(root, "apps/graphloom/dist/main.js");
const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
const { startHub, waitForState } = useTestHubs();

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

/**
 * A fake Go install: `go version` prints the version; `go check` (the test plugin's environment check) logs when
 * it starts and ends to `log`, so two runs can be seen overlapping. Anything else fails, as `go env` may.
 */
async function fakeGo(dir: string, version: string, log?: string): Promise<string> {
  const install = path.join(dir, `go${version}`);
  await executable(path.join(install, "bin", "go"), [
    "#!/bin/sh",
    'case "$1" in',
    `  version) echo "go version go${version} linux/amd64" ;;`,
    `  check) ${log !== undefined ? `echo "start ${version} $(date +%s%N)" >> "${log}"; sleep 3; echo "end ${version} $(date +%s%N)" >> "${log}";` : ""} echo "go version go${version} linux/amd64" ;;`,
    "  *) exit 2 ;;",
    "esac",
    "",
  ].join("\n"));
  return install;
}

/** A fake Node install: `node --version` prints the version, anything else runs the real Node (an agent CLI's shebang). */
async function fakeNode(dir: string, version: string): Promise<string> {
  const install = path.join(dir, `node-v${version}`);
  await executable(path.join(install, "bin", "node"), `#!/bin/sh\nif [ "$1" = --version ]; then echo v${version}; exit 0; fi\nexec "${process.execPath}" "$@"\n`);
  return install;
}

/**
 * A fake JDK: `java -version` prints the version banner to stderr, as the real one does (nothing on stdout), in the
 * vendor's form (`openjdk version "25.0.4" ...` or `java version "25.0.4" ...`); `-XshowSettings` (the test plugin's
 * environment check) prints the JAVA_HOME it was given. Anything else fails.
 */
async function fakeJava(dir: string, version: string, banner: "openjdk" | "java" = "java", folder = `jdk-${version}`): Promise<string> {
  const install = path.join(dir, folder);
  await executable(path.join(install, "bin", "java"), [
    "#!/bin/sh",
    'case "$1" in',
    `  -version) echo '${banner} version "${version}" 2026-10-20 LTS' >&2; echo '${banner === "java" ? "Java(TM) SE" : "OpenJDK"} Runtime Environment (build ${version}+8-LTS)' >&2 ;;`,
    '  -XshowSettings) echo "java.home=$JAVA_HOME" ;;',
    "  *) exit 2 ;;",
    "esac",
    "",
  ].join("\n"));
  return install;
}

/** A fake kind: only `kind version` prints, as the real one does (`kind v0.31.0 go1.25.5 linux/amd64`); anything else fails. */
async function fakeKind(dir: string, version: string, printed = `v${version}`): Promise<string> {
  const install = path.join(dir, `kind-${version}`);
  await executable(path.join(install, "bin", "kind"), `#!/bin/sh
if [ "$*" = version ]; then echo "kind ${printed} go1.25.5 linux/amd64"; exit 0; fi
exit 2
`);
  return install;
}

/** A fake Helm: only `helm version --template {{.Version}}` prints, the bare `v4.1.1` with no newline; anything else fails. */
async function fakeHelm(dir: string, version: string, printed = `v${version}`): Promise<string> {
  const install = path.join(dir, `helm-${version}`);
  await executable(path.join(install, "bin", "helm"), `#!/bin/sh
if [ "$1" = version ] && [ "$2" = --template ] && [ "$3" = '{{.Version}}' ] && [ $# = 3 ]; then printf '%s' '${printed}'; exit 0; fi
exit 2
`);
  return install;
}

/** A fake kubectl: only `kubectl version --client -o json` prints, the client's JSON (no server is asked); anything else fails. */
async function fakeKubectl(dir: string, version: string, printed: string = JSON.stringify({ clientVersion: { major: "1", minor: "35", gitVersion: `v${version}`, gitCommit: "abc", platform: "linux/amd64" }, kustomizeVersion: "v5.7.1" }, null, 2)): Promise<string> {
  const install = path.join(dir, `kubectl-${version}`);
  await executable(path.join(install, "bin", "kubectl"), `#!/bin/sh
if [ "$*" = "version --client -o json" ]; then cat <<'EOF'
${printed}
EOF
exit 0; fi
exit 2
`);
  return install;
}

describe("resolving a task's toolchains", () => {
  it("parses the operator's config: known toolchains, exact versions, absolute or ~/ directories", () => {
    expect(parseToolchainsConfig({ go: { "1.27.4": "~/go1.27.4" }, node: { "24.22.3": "/opt/node" } }, "t", "/home/me")).toEqual({
      go: { "1.27.4": "/home/me/go1.27.4" },
      node: { "24.22.3": "/opt/node" },
    });
    expect(parseToolchainsConfig({ java: { "25.0.4": "~/graalvm-jdk-25" } }, "t", "/home/me")).toEqual({ java: { "25.0.4": "/home/me/graalvm-jdk-25" } });
    expect(parseToolchainsConfig({ kind: { "0.31.0": "~/kind-0.31.0" }, helm: { "4.1.1": "/opt/helm" }, kubectl: { "1.35.0": "~/kubectl" } }, "t", "/home/me")).toEqual({
      kind: { "0.31.0": "/home/me/kind-0.31.0" },
      helm: { "4.1.1": "/opt/helm" },
      kubectl: { "1.35.0": "/home/me/kubectl" },
    });
    expect(() => parseToolchainsConfig({ rust: { "1.80.0": "/opt/rust" } })).toThrow(/not a toolchain GraphLoom puts on PATH \(go, helm, java, kind, kubectl, node\)/);
    expect(() => parseToolchainsConfig({ go: { "1.27.4": "go1.27.4" } })).toThrow(/absolute or ~\/ directory/);
    expect(() => parseToolchainsConfig({ go: { ">=1.27": "/opt/go" } })).toThrow(/not an exact version/);
    expect(() => parseToolchainsConfig({ go: ["/opt/go"] })).toThrow(ToolchainError);
  });

  it("resolves a configured version whose binary reports it, and refuses an unknown one naming what is installed", async () => {
    const dir = await tempDir("gl-tc-resolve-");
    const config = { go: { "1.27.4": await fakeGo(dir, "1.27.4"), "1.26.9": await fakeGo(dir, "1.26.9") }, node: { "24.22.3": await fakeNode(dir, "24.22.3") } };
    const ok = await resolveToolchains({ go: "1.27.4", node: "24.22.3" }, config, "toolchains.json");
    expect(ok).toEqual([
      { name: "go", version: "1.27.4", pin: { name: "go", version: "1.27.4", dir: config.go["1.27.4"] }, reported: "go version go1.27.4 linux/amd64" },
      { name: "node", version: "24.22.3", pin: { name: "node", version: "24.22.3", dir: config.node["24.22.3"] }, reported: "v24.22.3" },
    ]);
    const [unknown] = await resolveToolchains({ go: "1.27.0" }, config, "toolchains.json");
    expect(unknown).toEqual({ name: "go", version: "1.27.0", problem: "go 1.27.0 is not in the toolchains config toolchains.json (go: 1.26.9, 1.27.4)" });
    const [none] = await resolveToolchains({ go: "1.27.4" }, undefined, "toolchains.json");
    expect((none as { problem: string }).problem).toMatch(/no toolchains config \(toolchains.json\).*"go": \{"1.27.4": "~\/go1.27.4"\}/);
    const [kind] = await resolveToolchains({ rust: "1.80.0" }, config, "toolchains.json");
    expect((kind as { problem: string }).problem).toMatch(/rust is not one GraphLoom puts on PATH/);
  });

  it("resolves a JDK whose java -version names exactly the version on stderr, and refuses another or an unknown one", async () => {
    const dir = await tempDir("gl-tc-java-");
    const graal = await fakeJava(dir, "25.0.4", "java", "graalvm-jdk-25");
    const temurin = await fakeJava(dir, "21.0.9", "openjdk");
    const config = { java: { "25.0.4": graal, "21.0.9": temurin } };
    expect(await resolveToolchains({ java: "25.0.4" }, config, "t")).toEqual([
      { name: "java", version: "25.0.4", pin: { name: "java", version: "25.0.4", dir: graal }, reported: 'java version "25.0.4" 2026-10-20 LTS' },
    ]);
    expect(await resolveToolchains({ java: "21.0.9" }, config, "t")).toEqual([
      { name: "java", version: "21.0.9", pin: { name: "java", version: "21.0.9", dir: temurin }, reported: 'openjdk version "21.0.9" 2026-10-20 LTS' },
    ]);
    // An unknown version names the mapped ones; with no config at all, the example mapping is a JDK directory.
    const [unknown] = await resolveToolchains({ java: "25.0.3" }, config, "toolchains.json");
    expect(unknown).toEqual({ name: "java", version: "25.0.3", problem: "java 25.0.3 is not in the toolchains config toolchains.json (java: 21.0.9, 25.0.4)" });
    const [none] = await resolveToolchains({ java: "25.0.4" }, undefined, "toolchains.json");
    expect((none as { problem: string }).problem).toMatch(/"java": \{"25\.0\.4": "~\/jdk-25\.0\.4"\}/);
    // The version must be exactly the quoted one: neither a longer one that starts with it nor a shorter one.
    const [longer] = await resolveToolchains({ java: "25.0.4" }, { java: { "25.0.4": await fakeJava(dir, "25.0.4.1", "openjdk") } }, "t");
    expect((longer as { problem: string }).problem).toMatch(/-version reports "openjdk version \\"25\.0\.4\.1\\" 2026-10-20 LTS", not version "25\.0\.4"/);
    const [shorter] = await resolveToolchains({ java: "25.0.4" }, { java: { "25.0.4": await fakeJava(dir, "25", "openjdk") } }, "t");
    expect((shorter as { problem: string }).problem).toMatch(/reports "openjdk version \\"25\\".*not version "25\.0\.4"/);
    // A java that prints its version on stdout only (no banner on stderr) is not taken for one that reports it.
    const stdoutOnly = path.join(dir, "stdout-jdk");
    await executable(path.join(stdoutOnly, "bin", "java"), `#!/bin/sh\necho 'java version "25.0.4"'\n`);
    const [quiet] = await resolveToolchains({ java: "25.0.4" }, { java: { "25.0.4": stdoutOnly } }, "t");
    expect((quiet as { problem: string }).problem).toMatch(/reports "", not version "25\.0\.4"/);
  });

  it("resolves kind, helm and kubectl by their own version commands, and refuses another version, a v prefix or an unknown one", async () => {
    const dir = await tempDir("gl-tc-k8s-");
    const config = {
      kind: { "0.31.0": await fakeKind(dir, "0.31.0"), "0.30.0": await fakeKind(dir, "0.30.0") },
      helm: { "4.1.1": await fakeHelm(dir, "4.1.1") },
      kubectl: { "1.35.0": await fakeKubectl(dir, "1.35.0") },
    };
    expect(await resolveToolchains({ kind: "0.31.0", helm: "4.1.1", kubectl: "1.35.0" }, config, "t")).toEqual([
      { name: "helm", version: "4.1.1", pin: { name: "helm", version: "4.1.1", dir: config.helm["4.1.1"] }, reported: "v4.1.1" },
      { name: "kind", version: "0.31.0", pin: { name: "kind", version: "0.31.0", dir: config.kind["0.31.0"] }, reported: "kind v0.31.0 go1.25.5 linux/amd64" },
      { name: "kubectl", version: "1.35.0", pin: { name: "kubectl", version: "1.35.0", dir: config.kubectl["1.35.0"] }, reported: "clientVersion.gitVersion v1.35.0" },
    ]);
    // Unmapped: the mapped versions are named; with no config at all, the example directory is ~/<name>-<version>.
    const [unknown] = await resolveToolchains({ kind: "0.29.0" }, config, "toolchains.json");
    expect(unknown).toEqual({ name: "kind", version: "0.29.0", problem: "kind 0.29.0 is not in the toolchains config toolchains.json (kind: 0.30.0, 0.31.0)" });
    const [none] = await resolveToolchains({ helm: "4.1.1" }, undefined, "toolchains.json");
    expect((none as { problem: string }).problem).toMatch(/"helm": \{"4\.1\.1": "~\/helm-4\.1\.1"\}/);
    // Written as the tool prints it, a version never matches: refused with the form to use, before the config is consulted.
    const [prefixed] = await resolveToolchains({ kind: "v0.31.0" }, config, "t");
    expect((prefixed as { problem: string }).problem).toBe("kind v0.31.0: write the version without its leading v (kind 0.31.0)");
    // Exactly the version: a longer one that starts with it, or another, is refused naming what the binary reported.
    const wrong = async (name: string, install: string) => ((await resolveToolchains({ [name]: name === "kind" ? "0.31.0" : name === "helm" ? "4.1.1" : "1.35.0" }, { [name]: { [name === "kind" ? "0.31.0" : name === "helm" ? "4.1.1" : "1.35.0"]: install } }, "t"))[0] as { problem: string }).problem;
    expect(await wrong("kind", await fakeKind(path.join(dir, "a"), "0.31.0", "v0.31.0-alpha"))).toMatch(/kind version reports "kind v0\.31\.0-alpha go1\.25\.5 linux\/amd64", not kind v0\.31\.0$/);
    expect(await wrong("kind", await fakeKind(path.join(dir, "b"), "0.31.0", "v0.30.0"))).toMatch(/not kind v0\.31\.0$/);
    expect(await wrong("helm", await fakeHelm(path.join(dir, "c"), "4.1.1", "v4.1.10"))).toMatch(/helm version --template \{\{\.Version\}\} reports "v4\.1\.10", not v4\.1\.1$/);
    expect(await wrong("kubectl", await fakeKubectl(path.join(dir, "d"), "1.35.0", JSON.stringify({ clientVersion: { gitVersion: "v1.35.0-rc.1" } })))).toMatch(/kubectl version --client -o json reports clientVersion\.gitVersion "v1\.35\.0-rc\.1", not v1\.35\.0$/);
    expect(await wrong("kubectl", await fakeKubectl(path.join(dir, "e"), "1.35.0", "Client Version: v1.35.0"))).toMatch(/printed no JSON: "Client Version: v1\.35\.0"/);
    expect(await wrong("kubectl", await fakeKubectl(path.join(dir, "f"), "1.35.0", "{}"))).toMatch(/reports clientVersion\.gitVersion null, not v1\.35\.0$/);
  });

  it("puts kind, helm and kubectl first on PATH and sets nothing else for them", () => {
    const pins = [{ name: "helm", version: "4.1.1", dir: "/t/helm" }, { name: "kind", version: "0.31.0", dir: "/t/kind" }, { name: "kubectl", version: "1.35.0", dir: "/t/kubectl" }];
    const env = toolchainEnvironment(pins, { PATH: "/usr/local/bin:/t/kind/bin:/usr/bin", KEEP: "1" });
    expect(env).toEqual({ PATH: "/t/helm/bin:/t/kind/bin:/t/kubectl/bin:/usr/local/bin:/usr/bin", KEEP: "1" });
  });

  it("refuses a directory whose binary reports another version, or that is missing", async () => {
    const dir = await tempDir("gl-tc-wrong-");
    const [wrong] = await resolveToolchains({ go: "1.27.4" }, { go: { "1.27.4": await fakeGo(dir, "1.27.0") } }, "t");
    expect((wrong as { problem: string }).problem).toMatch(/reports "go version go1.27.0 linux\/amd64", not go1.27.4/);
    const [missing] = await resolveToolchains({ node: "24.22.3" }, { node: { "24.22.3": path.join(dir, "nowhere") } }, "t");
    expect((missing as { problem: string }).problem).toMatch(/the directory does not exist/);
  });

  it("puts each toolchain's bin first on PATH, pins Go with GOROOT and GOTOOLCHAIN=local, and keeps Corepack from prompting", () => {
    const env = toolchainEnvironment(
      [{ name: "go", version: "1.27.4", dir: "/t/go1.27.4" }, { name: "node", version: "24.22.3", dir: "/t/node" }],
      { PATH: "/home/me/go1.25.8/bin:/t/node/bin:/usr/bin", GOTOOLCHAIN: "auto", KEEP: "1" },
    );
    expect(env.PATH).toBe("/t/go1.27.4/bin:/t/node/bin:/home/me/go1.25.8/bin:/usr/bin");
    expect(env).toMatchObject({ GOROOT: "/t/go1.27.4", GOTOOLCHAIN: "local", COREPACK_ENABLE_DOWNLOAD_PROMPT: "0", KEEP: "1" });
    const untouched = { PATH: "/usr/bin", GOTOOLCHAIN: "auto" };
    expect(toolchainEnvironment([], untouched)).toBe(untouched);
    expect(toolchainEnvironment([{ name: "node", version: "24.22.3", dir: "/t/node" }], untouched)).not.toHaveProperty("GOROOT");
    expect(toolchainEnvironment([{ name: "node", version: "24.22.3", dir: "/t/node" }], untouched)).not.toHaveProperty("JAVA_HOME");
  });

  it("puts a JDK's bin first on PATH and points JAVA_HOME at it, over the one the environment named", () => {
    const env = toolchainEnvironment(
      [{ name: "go", version: "1.27.4", dir: "/t/go1.27.4" }, { name: "java", version: "25.0.4", dir: "/t/graalvm-jdk-25" }],
      { PATH: "/usr/lib/jvm/java-17/bin:/t/graalvm-jdk-25/bin:/usr/bin", JAVA_HOME: "/usr/lib/jvm/java-17" },
    );
    expect(env.PATH).toBe("/t/go1.27.4/bin:/t/graalvm-jdk-25/bin:/usr/lib/jvm/java-17/bin:/usr/bin");
    expect(env).toMatchObject({ JAVA_HOME: "/t/graalvm-jdk-25", GOROOT: "/t/go1.27.4" });
    expect(env).not.toHaveProperty("COREPACK_ENABLE_DOWNLOAD_PROMPT");
  });

  it("reads resume's --toolchain moves", () => {
    expect(toolchainFlags(["resume", "r", "--toolchain", "go=1.27.4", "--toolchain", "node=24.22.3"])).toEqual({ go: "1.27.4", node: "24.22.3" });
    expect(toolchainFlags(["resume", "r", "--toolchain", "java=25.0.4"])).toEqual({ java: "25.0.4" });
    expect(toolchainFlags(["resume", "r"])).toBeUndefined();
    expect(() => toolchainFlags(["--toolchain", "go"])).toThrow(/<name>=<version>/);
    expect(() => toolchainFlags(["--toolchain", "go=../bin"])).toThrow(/not an exact version/);
    expect(() => toolchainFlags(["--toolchain", "go=1.27.4", "--toolchain", "go=1.27.5"])).toThrow(/twice/);
  });
});

/** A graph with no jobs whose environment check prints what the run's processes see. */
const PLUGIN = `
export function createGraph() {
  return {
    describe() {
      return {
        graphId: "tc", version: "1.0.0",
        stages: [{ id: "done", name: "Done", requirementIds: [] }], requirements: [], defaultValidators: [],
        environment: { checks: [{ id: "toolchains", argv: ["sh", "-c", ${JSON.stringify('echo "go=$(go check) node=$(node --version) goroot=$GOROOT gotoolchain=$GOTOOLCHAIN corepack=$COREPACK_ENABLE_DOWNLOAD_PROMPT"')}], timeoutMs: 30000 }] },
      };
    },
    advance() { return { action: { type: "stop", stop: { reason: "complete", blocker: "none" } }, reason: "No work required" }; },
  };
}
`;

/** The same graph, whose environment check prints what a JDK pin gives the run's processes. */
const JAVA_PLUGIN = PLUGIN.replace(
  JSON.stringify('echo "go=$(go check) node=$(node --version) goroot=$GOROOT gotoolchain=$GOTOOLCHAIN corepack=$COREPACK_ENABLE_DOWNLOAD_PROMPT"'),
  JSON.stringify('echo "java=$(java -version 2>&1 | head -n 1) settings=$(java -XshowSettings) javahome=$JAVA_HOME"'),
);

/** A repository, the test graph, and a task per toolchain set, run with a temporary HOME and the given toolchains config. */
async function graphFixture(tasks: Record<string, string>, plugin = PLUGIN) {
  const dir = await tempDir("gl-tc-run-");
  const repo = path.join(dir, "repo");
  await mkdir(repo);
  await execFileAsync("git", ["init", "-q"], { cwd: repo });
  await execFileAsync("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: repo });
  const bundle = path.join(dir, "bundle");
  await mkdir(bundle);
  await writeFile(path.join(bundle, "graphloom.manifest.json"), JSON.stringify({ graphId: "tc", version: "1.0.0", sdkProtocol: 1, repairContract: "opaque", entryPoints: { createGraph: "./index.mjs" } }));
  await writeFile(path.join(bundle, "index.mjs"), plugin);
  const taskPaths: Record<string, string> = {};
  for (const [name, toolchains] of Object.entries(tasks)) {
    const taskDir = path.join(dir, name);
    await mkdir(path.join(taskDir, "plugins"), { recursive: true });
    await symlink(bundle, path.join(taskDir, "plugins", "tc"));
    await symlink(repo, path.join(taskDir, "repo"));
    taskPaths[name] = path.join(taskDir, "task.yaml");
    await writeFile(taskPaths[name], `graph: tc\nrepo: ./repo\n${toolchains}request: Check the toolchains.\n`);
  }
  // The fake Claude Code answers the capability probe (`--help`) as the real one does; no job of this graph runs it.
  const agent = path.join(dir, "claude");
  await executable(agent, `#!/bin/sh\nexec "${process.execPath}" "${path.join(root, "apps/graphloom/test/fixtures/cli-agent.mjs")}" "$@"\n`);
  const runner = path.join(dir, "runner.json");
  await writeFile(runner, JSON.stringify({ harness: "claude-code", allowUnrestricted: true, claude: { command: agent } }));
  const toolchainsFile = path.join(dir, "toolchains.json");
  const env: NodeJS.ProcessEnv = { ...childEnvironment(dir), GRAPHLOOM_RUNNER_CONFIG: runner, GRAPHLOOM_TOOLCHAINS_CONFIG: toolchainsFile };
  const graphloom = (args: string[], cwd = dir) =>
    execFileAsync(process.execPath, [cli, ...args], { cwd, env, maxBuffer: 16 * 1024 * 1024 }).then(
      ({ stdout, stderr }) => ({ stdout, stderr, code: 0 }),
      (err: { stdout?: string; stderr?: string; code?: number }) => ({ stdout: err.stdout ?? "", stderr: err.stderr ?? "", code: typeof err.code === "number" ? err.code : 1 }),
    );
  return { dir, repo, runner, toolchainsFile, env, taskPaths, graphloom };
}

/** What the run's environment check printed, from its recorded evidence. */
async function checkOutput(stateDir: string): Promise<string[]> {
  const text = JSON.stringify(await loadRunState(stateDir));
  return [...text.matchAll(/go=go version go[^"\\]*?corepack=[0-9]*/g)].map((m) => m[0]);
}

describe("a run's toolchains", () => {
  it("checks and doctors the task, puts the toolchains on every process of the run, pins them, and keeps them across a resume", async () => {
    const f = await graphFixture({ task: "toolchains:\n  go: 1.27.4\n  node: 24.22.3\n", unknown: "toolchains:\n  go: 1.27.0\nrequest: x\n" });
    const installs = path.join(f.dir, "installs");
    const go = await fakeGo(installs, "1.27.4");
    const goOld = await fakeGo(installs, "1.26.9");
    const node = await fakeNode(installs, "24.22.3");
    await writeFile(f.toolchainsFile, JSON.stringify({ go: { "1.27.4": go, "1.26.9": goOld }, node: { "24.22.3": node } }));

    // check and doctor --task resolve them as run will; an unknown version names what is installed.
    // (The fake agent's --help lacks a flag the capability probe wants, a problem of its own; only the toolchains matter here.)
    const checked = JSON.parse((await f.graphloom(["check", f.taskPaths.task!])).stdout) as { problems: string[]; environmentOutputs: Record<string, string> };
    expect(checked.problems.filter((p) => !p.startsWith("harness capability:"))).toEqual([]);
    expect(checked.environmentOutputs.toolchains).toBe(`go=go version go1.27.4 linux/amd64 node=v24.22.3 goroot=${go} gotoolchain=local corepack=0\n`);
    const refused = await f.graphloom(["check", f.taskPaths.unknown!]);
    expect(refused.code).toBe(1);
    expect(refused.stdout).toContain(`toolchains: go 1.27.0 is not in the toolchains config ${f.toolchainsFile} (go: 1.26.9, 1.27.4)`);
    const doctor = JSON.parse((await f.graphloom(["doctor", "--json", "--task", f.taskPaths.task!])).stdout) as { checks: Array<{ name: string; status: string; detail: string }> };
    expect(doctor.checks.find((c) => c.name === "toolchain go")).toMatchObject({ status: "pass", detail: `1.27.4 (${go}): go version go1.27.4 linux/amd64` });
    expect(doctor.checks.find((c) => c.name === "toolchain node")).toMatchObject({ status: "pass" });
    expect(doctor.checks.find((c) => c.name === "environment toolchains")).toMatchObject({ status: "pass", detail: `go=go version go1.27.4 linux/amd64 node=v24.22.3 goroot=${go} gotoolchain=local corepack=0` });
    const doctorUnknown = JSON.parse((await f.graphloom(["doctor", "--json", "--task", f.taskPaths.unknown!])).stdout) as typeof doctor;
    expect(doctorUnknown.checks.find((c) => c.name === "toolchain go")).toMatchObject({ status: "fail", detail: expect.stringContaining("(go: 1.26.9, 1.27.4)") });

    // run: an unknown version refuses it before it starts; a resolved one is pinned and seen by the environment check.
    const notStarted = await f.graphloom(["run", f.taskPaths.unknown!]);
    expect(notStarted.code).not.toBe(0);
    expect(notStarted.stderr).toContain("go 1.27.0 is not in the toolchains config");
    const run = await f.graphloom(["run", f.taskPaths.task!]);
    expect(run.code, run.stderr).toBe(0);
    expect(run.stderr).toContain(`toolchains: go 1.27.4 (${go}), node 24.22.3 (${node})`);
    const report = JSON.parse(run.stdout) as { stateDir: string; status: string };
    expect((await loadRunState(report.stateDir)).toolchains).toEqual([{ name: "go", version: "1.27.4", dir: go }, { name: "node", version: "24.22.3", dir: node }]);
    expect(await checkOutput(report.stateDir)).toEqual([`go=go version go1.27.4 linux/amd64 node=v24.22.3 goroot=${go} gotoolchain=local corepack=0`]);

    // A resume runs on the pin; a directory that moved under the same version stops it until the operator moves it.
    const stop = async () => { const s = await loadRunState(report.stateDir); await saveRunState({ ...s, status: "stopped", stopReason: "operator stop" }); };
    await stop();
    const moved = path.join(f.dir, "moved-go");
    await cp(go, moved, { recursive: true });
    await writeFile(f.toolchainsFile, JSON.stringify({ go: { "1.27.4": moved, "1.26.9": goOld }, node: { "24.22.3": node } }));
    const mismatch = await f.graphloom(["resume", report.stateDir]);
    expect(mismatch.code).toBe(1);
    expect(JSON.parse(mismatch.stdout)).toMatchObject({ status: "stopped", stopReason: "toolchain pin mismatch", blocker: expect.stringContaining(`go is pinned to 1.27.4 at ${go}, but resolves to 1.27.4 at ${moved}`) });

    const repinned = await f.graphloom(["resume", report.stateDir, "--toolchain", "go=1.26.9"]);
    expect(repinned.code, repinned.stderr).toBe(0);
    const after = await loadRunState(report.stateDir);
    expect(after.toolchains).toEqual([{ name: "go", version: "1.26.9", dir: goOld }, { name: "node", version: "24.22.3", dir: node }]);
    expect(after.toolchainTransitions).toEqual([expect.objectContaining({ from: [{ name: "go", version: "1.27.4", dir: go }, { name: "node", version: "24.22.3", dir: node }], to: after.toolchains })]);
    expect((await checkOutput(report.stateDir)).at(-1)).toBe(`go=go version go1.26.9 linux/amd64 node=v24.22.3 goroot=${goOld} gotoolchain=local corepack=0`);

    // Gone from the config altogether: the run stops on it, recorded, naming the pin and how to move it.
    await stop();
    await writeFile(f.toolchainsFile, JSON.stringify({ node: { "24.22.3": node } }));
    const gone = await f.graphloom(["resume", report.stateDir]);
    expect(gone.code).toBe(1);
    expect(JSON.parse(gone.stdout)).toMatchObject({
      status: "stopped",
      stopReason: "toolchain pin mismatch",
      blocker: expect.stringMatching(/^pinned go 1\.26\.9 is not in the toolchains config .*resume with --toolchain <name>=<version> to move it$/),
    });
    // A move the operator asks for must itself resolve; it is refused and the run left as it is.
    const badMove = await f.graphloom(["resume", report.stateDir, "--toolchain", "go=1.99.0"]);
    expect(badMove.code).not.toBe(0);
    expect(badMove.stderr).toContain("go 1.99.0 is not in the toolchains config");
    expect((await loadRunState(report.stateDir)).toolchains?.find((t) => t.name === "go")?.version).toBe("1.26.9");
  }, 120_000);

  it("checks, doctors, pins and moves a JDK like any toolchain, with its bin first on PATH and JAVA_HOME set", async () => {
    expect(JAVA_PLUGIN).not.toBe(PLUGIN);
    const f = await graphFixture({ task: "toolchains:\n  java: 25.0.4\n", unknown: "toolchains:\n  java: 25.0.3\n" }, JAVA_PLUGIN);
    const installs = path.join(f.dir, "installs");
    const graal = await fakeJava(installs, "25.0.4", "java", "graalvm-jdk-25");
    const temurin = await fakeJava(installs, "21.0.9", "openjdk");
    await writeFile(f.toolchainsFile, JSON.stringify({ java: { "25.0.4": graal, "21.0.9": temurin } }));
    const seen = (home: string, banner: string) => `java=${banner} settings=java.home=${home} javahome=${home}`;

    const checked = JSON.parse((await f.graphloom(["check", f.taskPaths.task!])).stdout) as { problems: string[]; environmentOutputs: Record<string, string> };
    expect(checked.problems.filter((p) => !p.startsWith("harness capability:"))).toEqual([]);
    expect(checked.environmentOutputs.toolchains).toBe(`${seen(graal, 'java version "25.0.4" 2026-10-20 LTS')}\n`);
    const refused = await f.graphloom(["check", f.taskPaths.unknown!]);
    expect(refused.code).toBe(1);
    expect(refused.stdout).toContain(`toolchains: java 25.0.3 is not in the toolchains config ${f.toolchainsFile} (java: 21.0.9, 25.0.4)`);
    const doctor = JSON.parse((await f.graphloom(["doctor", "--json", "--task", f.taskPaths.task!])).stdout) as { checks: Array<{ name: string; status: string; detail: string }> };
    expect(doctor.checks.find((c) => c.name === "toolchain java")).toMatchObject({ status: "pass", detail: `25.0.4 (${graal}): java version "25.0.4" 2026-10-20 LTS` });
    const doctorUnknown = JSON.parse((await f.graphloom(["doctor", "--json", "--task", f.taskPaths.unknown!])).stdout) as typeof doctor;
    expect(doctorUnknown.checks.find((c) => c.name === "toolchain java")).toMatchObject({ status: "fail", detail: expect.stringContaining("(java: 21.0.9, 25.0.4)") });

    const notStarted = await f.graphloom(["run", f.taskPaths.unknown!]);
    expect(notStarted.code).not.toBe(0);
    expect(notStarted.stderr).toContain("java 25.0.3 is not in the toolchains config");
    const run = await f.graphloom(["run", f.taskPaths.task!]);
    expect(run.code, run.stderr).toBe(0);
    expect(run.stderr).toContain(`toolchains: java 25.0.4 (${graal})`);
    const report = JSON.parse(run.stdout) as { stateDir: string };
    expect((await loadRunState(report.stateDir)).toolchains).toEqual([{ name: "java", version: "25.0.4", dir: graal }]);
    const outputs = async () => [...JSON.stringify(await loadRunState(report.stateDir)).matchAll(/java=[^"\\]*?\\"[^"\\]*\\"[^"\\]*? settings=\S* javahome=[^"\\\s]*/g)].map((m) => m[0]);
    expect(await outputs()).toEqual([seen(graal, 'java version \\"25.0.4\\" 2026-10-20 LTS')]);

    // A JDK whose binary now reports another version stops the resume; the operator moves the pin explicitly.
    const s = await loadRunState(report.stateDir);
    await saveRunState({ ...s, status: "stopped", stopReason: "operator stop" });
    await fakeJava(installs, "25.0.5", "java", "graalvm-jdk-25");
    const mismatch = await f.graphloom(["resume", report.stateDir]);
    expect(mismatch.code).toBe(1);
    expect(JSON.parse(mismatch.stdout)).toMatchObject({ status: "stopped", stopReason: "toolchain pin mismatch", blocker: expect.stringMatching(/^pinned java 25\.0\.4 at .*graalvm-jdk-25: .*not version "25\.0\.4"/) });
    const moved = await f.graphloom(["resume", report.stateDir, "--toolchain", "java=21.0.9"]);
    expect(moved.code, moved.stderr).toBe(0);
    const after = await loadRunState(report.stateDir);
    expect(after.toolchains).toEqual([{ name: "java", version: "21.0.9", dir: temurin }]);
    expect(after.toolchainTransitions).toEqual([expect.objectContaining({ from: [{ name: "java", version: "25.0.4", dir: graal }], to: after.toolchains })]);
    expect((await outputs()).at(-1)).toBe(seen(temurin, 'openjdk version \\"21.0.9\\" 2026-10-20 LTS'));
  }, 120_000);

  it("gives a coding-agent session the run's toolchains", async () => {
    const dir = await tempDir("gl-tc-agent-");
    const repo = path.join(dir, "repo");
    await mkdir(repo);
    await execFileAsync("git", ["init", "-q"], { cwd: repo });
    await execFileAsync("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: repo });
    await mkdir(path.join(dir, "plugins"));
    await symlink(path.join(root, "examples/plugins/hello"), path.join(dir, "plugins/hello"));
    await writeFile(path.join(dir, "task.yaml"), "graph: hello\nrepo: ./repo\ntoolchains:\n  go: 1.27.4\n  java: 25.0.4\n  node: 24.22.3\nrequest: Create GREETING.txt.\n");
    const go = await fakeGo(path.join(dir, "installs"), "1.27.4");
    const java = await fakeJava(path.join(dir, "installs"), "25.0.4");
    const node = await fakeNode(path.join(dir, "installs"), "24.22.3");
    await writeFile(path.join(dir, "toolchains.json"), JSON.stringify({ go: { "1.27.4": go }, java: { "25.0.4": java }, node: { "24.22.3": node } }));
    // The agent records what it sees in its own login directory (its writable state), then is the usual fake.
    const agent = path.join(dir, "agent.sh");
    const configDir = path.join(dir, "claude-config");
    await executable(agent, [
      "#!/bin/sh",
      `{ echo "go=$(go version)"; echo "node=$(node --version)"; echo "GOROOT=$GOROOT"; echo "GOTOOLCHAIN=$GOTOOLCHAIN"; echo "java=$(java -version 2>&1 | head -n 1)"; echo "JAVA_HOME=$JAVA_HOME"; echo "COREPACK=$COREPACK_ENABLE_DOWNLOAD_PROMPT"; echo "PATH=$PATH"; } >> "$CLAUDE_CONFIG_DIR/toolchain-env.txt"`,
      `exec "${process.execPath}" "${path.join(root, "apps/graphloom/test/fixtures/cli-agent.mjs")}" "$@"`,
      "",
    ].join("\n"));
    await mkdir(configDir);
    await writeFile(path.join(dir, "runner.json"), JSON.stringify({ harness: "claude-code", allowUnrestricted: true, claude: { command: agent, configDir } }));
    const env = { ...childEnvironment(dir), GRAPHLOOM_RUNNER_CONFIG: path.join(dir, "runner.json"), GRAPHLOOM_TOOLCHAINS_CONFIG: path.join(dir, "toolchains.json") };
    const run = await execFileAsync(process.execPath, [cli, "run", "task.yaml"], { cwd: dir, env }).catch((err: { stdout: string; stderr: string }) => err);
    expect(JSON.parse(run.stdout).status, run.stderr).toBe("succeeded");
    const seen = (await readFile(path.join(configDir, "toolchain-env.txt"), "utf8")).split("\n");
    expect(seen).toContain("go=go version go1.27.4 linux/amd64");
    expect(seen).toContain("node=v24.22.3");
    expect(seen).toContain(`GOROOT=${go}`);
    expect(seen).toContain("GOTOOLCHAIN=local");
    expect(seen).toContain("COREPACK=0");
    expect(seen).toContain('java=java version "25.0.4" 2026-10-20 LTS');
    expect(seen).toContain(`JAVA_HOME=${java}`);
    expect(seen.find((l) => l.startsWith("PATH="))).toMatch(new RegExp(`^PATH=${go}/bin:${java}/bin:${node}/bin:`));
  }, 120_000);
});

/** A graph that declares its task config's `toolchains` as its own (as issue-fix does a profile's), whose environment check prints what the run sees. */
const PROFILE_PLUGIN = PLUGIN
  .replace("describe() {", "describe(config) {")
  .replace('graphId: "tc", version: "1.0.0",', 'graphId: "tc", version: "1.0.0", ...(config && config.toolchains ? { toolchains: config.toolchains } : {}),')
  .replace(
    JSON.stringify('echo "go=$(go check) node=$(node --version) goroot=$GOROOT gotoolchain=$GOTOOLCHAIN corepack=$COREPACK_ENABLE_DOWNLOAD_PROMPT"'),
    JSON.stringify("echo \"go=$(go version) kind=$(kind version) helm=$(helm version --template '{{.Version}}') kubectl=$(kubectl version --client -o json | grep gitVersion | tr -d ' ,')\""),
  );

describe("toolchains a graph declares from its task config", () => {
  it("are checked, doctored, refused when unmapped, pinned at intake under the task's own, and seen by the run's processes", async () => {
    expect(PROFILE_PLUGIN).toContain("describe(config)");
    expect(PROFILE_PLUGIN).toContain("kubectl version");
    const f = await graphFixture({ profile: "config: profile.json\n", override: "config: profile.json\ntoolchains:\n  go: 1.26.9\n", unmapped: "config: profile.json\n" }, PROFILE_PLUGIN);
    const declared = { go: "1.27.4", kind: "0.31.0", helm: "4.1.1", kubectl: "1.35.0" };
    for (const name of ["profile", "override"]) await writeFile(path.join(path.dirname(f.taskPaths[name]!), "profile.json"), JSON.stringify({ toolchains: declared }));
    await writeFile(path.join(path.dirname(f.taskPaths.unmapped!), "profile.json"), JSON.stringify({ toolchains: { ...declared, kind: "0.30.0" } }));
    const installs = path.join(f.dir, "installs");
    const go = await fakeGo(installs, "1.27.4");
    const goOld = await fakeGo(installs, "1.26.9");
    const kind = await fakeKind(installs, "0.31.0");
    const helm = await fakeHelm(installs, "4.1.1");
    const kubectl = await fakeKubectl(installs, "1.35.0");
    await writeFile(f.toolchainsFile, JSON.stringify({ go: { "1.27.4": go, "1.26.9": goOld }, kind: { "0.31.0": kind }, helm: { "4.1.1": helm }, kubectl: { "1.35.0": kubectl } }));
    const seen = (goVersion: string) => `go=go version go${goVersion} linux/amd64 kind=kind v0.31.0 go1.25.5 linux/amd64 helm=v4.1.1 kubectl="gitVersion":"v1.35.0"`;

    // The bundle's declaration for a config, as the hub's loops ask for it.
    expect(await bundleDeclaredToolchains(path.join(f.dir, "bundle"), { toolchains: declared })).toEqual(declared);
    expect(await bundleDeclaredToolchains(path.join(f.dir, "bundle"), {})).toBeUndefined();

    // check resolves the graph's declared toolchains as run will; an unmapped one names the mapped versions.
    const checked = JSON.parse((await f.graphloom(["check", f.taskPaths.profile!])).stdout) as { problems: string[]; environmentOutputs: Record<string, string> };
    expect(checked.problems.filter((p) => !p.startsWith("harness capability:"))).toEqual([]);
    expect(checked.environmentOutputs.toolchains).toBe(`${seen("1.27.4")}\n`);
    const refused = await f.graphloom(["check", f.taskPaths.unmapped!]);
    expect(refused.code).toBe(1);
    expect(refused.stdout).toContain(`toolchains: kind 0.30.0 is not in the toolchains config ${f.toolchainsFile} (kind: 0.31.0)`);

    // doctor --task, which the hub's submit preflight runs: a pass per declared toolchain, and an unmapped one refuses the submission.
    const doctor = JSON.parse((await f.graphloom(["doctor", "--json", "--task", f.taskPaths.profile!])).stdout) as DoctorReport;
    expect(doctor.checks.find((c) => c.name === "toolchain kind")).toMatchObject({ status: "pass", detail: `0.31.0 (${kind}): kind v0.31.0 go1.25.5 linux/amd64` });
    expect(doctor.checks.find((c) => c.name === "toolchain helm")).toMatchObject({ status: "pass", detail: `4.1.1 (${helm}): v4.1.1` });
    expect(doctor.checks.find((c) => c.name === "toolchain kubectl")).toMatchObject({ status: "pass", detail: `1.35.0 (${kubectl}): clientVersion.gitVersion v1.35.0` });
    expect(preflightVerdict(doctor).failures.filter((c) => c.name.startsWith("toolchain ") || c.name.startsWith("environment "))).toEqual([]);
    const doctorUnmapped = JSON.parse((await f.graphloom(["doctor", "--json", "--task", f.taskPaths.unmapped!])).stdout) as DoctorReport;
    expect(preflightVerdict(doctorUnmapped).failures.find((c) => c.name === "toolchain kind")).toMatchObject({ status: "fail", detail: expect.stringContaining("kind 0.30.0 is not in the toolchains config") });
    expect(preflightVerdict(doctorUnmapped).failures.find((c) => c.name === "toolchain kind")?.detail).toContain("(kind: 0.31.0)");

    // run: the unmapped one is refused before it starts; the declared ones are pinned and on every process's PATH.
    const notStarted = await f.graphloom(["run", f.taskPaths.unmapped!]);
    expect(notStarted.code).not.toBe(0);
    expect(notStarted.stderr).toContain("kind 0.30.0 is not in the toolchains config");
    const run = await f.graphloom(["run", f.taskPaths.profile!]);
    expect(run.code, run.stderr).toBe(0);
    const pins = [{ name: "go", version: "1.27.4", dir: go }, { name: "helm", version: "4.1.1", dir: helm }, { name: "kind", version: "0.31.0", dir: kind }, { name: "kubectl", version: "1.35.0", dir: kubectl }];
    const report = JSON.parse(run.stdout) as { stateDir: string };
    expect((await loadRunState(report.stateDir)).toolchains).toEqual(pins);
    expect(JSON.stringify(await loadRunState(report.stateDir))).toContain(seen("1.27.4").replace(/"/g, '\\"'));

    // The task's own block wins for a name both declare; the graph's others still come with it.
    const overridden = await f.graphloom(["run", f.taskPaths.override!]);
    expect(overridden.code, overridden.stderr).toBe(0);
    const state = await loadRunState((JSON.parse(overridden.stdout) as { stateDir: string }).stateDir);
    expect(state.toolchains).toEqual([{ name: "go", version: "1.26.9", dir: goOld }, ...pins.slice(1)]);
    expect(JSON.stringify(state)).toContain(seen("1.26.9").replace(/"/g, '\\"'));
  }, 180_000);
});

describe("toolchains under a hub", () => {
  it("runs two submissions at once, each on its own toolchains", async () => {
    const f = await graphFixture({ a: "toolchains:\n  go: 1.27.4\n  node: 24.22.3\n", b: "toolchains:\n  go: 1.26.9\n  node: 26.13.0\n" });
    const installs = path.join(f.dir, "installs");
    const log = path.join(f.dir, "go-checks.log");
    const goNew = await fakeGo(installs, "1.27.4", log);
    const goOld = await fakeGo(installs, "1.26.9", log);
    const node24 = await fakeNode(installs, "24.22.3");
    const node26 = await fakeNode(installs, "26.13.0");
    await writeFile(f.toolchainsFile, JSON.stringify({ go: { "1.27.4": goNew, "1.26.9": goOld }, node: { "24.22.3": node24, "26.13.0": node26 } }));
    const hub = await startHub(f.runner, { env: f.env, maxConcurrentRuns: 2 });
    const a = await hubRequest<HubSubmission>("POST", "/v1/submissions", { taskPath: f.taskPaths.a, key: "tc-a" }, hub.socket);
    const b = await hubRequest<HubSubmission>("POST", "/v1/submissions", { taskPath: f.taskPaths.b, key: "tc-b" }, hub.socket);
    const doneA = await waitForState(hub, a.id, ["succeeded", "failed", "blocked"]);
    const doneB = await waitForState(hub, b.id, ["succeeded", "failed", "blocked"]);
    expect(doneA.state, hub.driver.log()).toBe("succeeded");
    expect(doneB.state, hub.driver.log()).toBe("succeeded");
    const runs = path.join(hub.directory, "runs");
    const states = await Promise.all((await readdir(runs)).map((id) => loadRunState(path.join(runs, id))));
    const byGo = new Map(states.map((s) => [s.toolchains?.find((t) => t.name === "go")?.version, s]));
    expect(await checkOutput(byGo.get("1.27.4")!.stateDir)).toEqual([`go=go version go1.27.4 linux/amd64 node=v24.22.3 goroot=${goNew} gotoolchain=local corepack=0`]);
    expect(await checkOutput(byGo.get("1.26.9")!.stateDir)).toEqual([`go=go version go1.26.9 linux/amd64 node=v26.13.0 goroot=${goOld} gotoolchain=local corepack=0`]);
    // Both environment checks were running at the same time.
    const times = Object.fromEntries((await readFile(log, "utf8")).trim().split("\n").map((line) => line.split(" ")).map(([event, version, at]) => [`${event} ${version}`, BigInt(at!)]));
    expect(times["start 1.27.4"]! < times["end 1.26.9"]! && times["start 1.26.9"]! < times["end 1.27.4"]!, JSON.stringify(Object.keys(times))).toBe(true);
  }, 180_000);
});
