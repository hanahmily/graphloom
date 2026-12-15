// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Per-run toolchains (docs/design-toolchains.md). The operator's toolchains
 * config maps each toolchain and exact version to the directory it is installed
 * in; a task names only `name: version`. The run resolves them once, pins the
 * directories, and puts them first on the `PATH` of every process it starts.
 */
import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { IntakeError, TOOLCHAIN_NAME, TOOLCHAIN_VERSION, toolchainFromFile, type ToolchainPin, type ToolchainRequest, type ToolchainSource } from "@graphloom/controller";

export const TOOLCHAINS_CONFIG_ENV = "GRAPHLOOM_TOOLCHAINS_CONFIG";

/** The toolchains GraphLoom knows how to put on a run's PATH: an explicit list, each with its own version check (`VERSION_CHECKS`). */
export const TOOLCHAIN_KINDS = ["go", "helm", "java", "kind", "kubectl", "node"] as const;
export type ToolchainKind = (typeof TOOLCHAIN_KINDS)[number];

/** Each kind's versions, each mapped to its absolute install directory. */
export type ToolchainsConfig = Partial<Record<ToolchainKind, Record<string, string>>>;

/** A toolchain that does not resolve: the task's or the operator's to fix. Refused like an invalid task (a hub blocks on it). */
export class ToolchainError extends IntakeError {
  constructor(message: string) {
    super(message);
    this.name = "ToolchainError";
  }
}

/** Where the toolchains config is: `$GRAPHLOOM_TOOLCHAINS_CONFIG`, otherwise `~/.config/graphloom/toolchains.json`. */
export function toolchainsConfigPath(env: NodeJS.ProcessEnv = process.env): { file: string; explicit: boolean } {
  const explicit = env[TOOLCHAINS_CONFIG_ENV];
  return explicit
    ? { file: path.resolve(explicit), explicit: true }
    : { file: path.join(env.HOME ?? os.homedir(), ".config", "graphloom", "toolchains.json"), explicit: false };
}

/** The operator's toolchains config, or undefined when the default file does not exist. */
export async function loadToolchainsConfig(env: NodeJS.ProcessEnv = process.env): Promise<{ file: string; config?: ToolchainsConfig }> {
  const { file, explicit } = toolchainsConfigPath(env);
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (err) {
    if (!explicit && (err as NodeJS.ErrnoException).code === "ENOENT") return { file };
    throw new ToolchainError(`cannot read toolchains config ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new ToolchainError(`${file}: invalid JSON in toolchains config`);
  }
  return { file, config: parseToolchainsConfig(value, file, env.HOME ?? os.homedir()) };
}

/**
 * `{ "go": { "1.27.4": "~/go1.27.4" }, "java": { "25.0.4": "~/graalvm-jdk-25" }, "kind": { "0.31.0": "~/kind-0.31.0" } }`, directories
 * absolute or `~/`, each holding `bin/<name>`. Versions are written without a leading `v` (`0.31.0`, not `v0.31.0`), whatever the tool prints;
 * a task or graph naming one with the `v` is refused at resolution.
 */
export function parseToolchainsConfig(value: unknown, source = "toolchains config", home: string = os.homedir()): ToolchainsConfig {
  if (!isObject(value)) throw new ToolchainError(`${source}: expected an object of toolchain to versions`);
  const config: ToolchainsConfig = {};
  for (const [kind, versions] of Object.entries(value)) {
    if (!isKind(kind)) throw new ToolchainError(`${source}: ${JSON.stringify(kind)} is not a toolchain GraphLoom puts on PATH (${TOOLCHAIN_KINDS.join(", ")})`);
    if (!isObject(versions)) throw new ToolchainError(`${source}: ${kind}: expected an object of version to install directory`);
    const map: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const [version, dir] of Object.entries(versions)) {
      if (!TOOLCHAIN_VERSION.test(version)) throw new ToolchainError(`${source}: ${kind}: ${JSON.stringify(version)} is not an exact version`);
      if (typeof dir !== "string" || !(dir === "~" || dir.startsWith("~/") || path.isAbsolute(dir)) || /[\u0000-\u001f\u007f:]/.test(dir)) {
        throw new ToolchainError(`${source}: ${kind}.${version}: expected an absolute or ~/ directory`);
      }
      map[version] = path.resolve(dir === "~" ? home : dir.startsWith("~/") ? path.join(home, dir.slice(2)) : dir);
    }
    config[kind] = { ...map };
  }
  return config;
}

/** A version written as the tool prints it (`v0.31.0`): GraphLoom's versions never carry the `v`, so it would never match. */
const LEADING_V = /^v[0-9]/;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isKind(value: string): value is ToolchainKind {
  return (TOOLCHAIN_KINDS as readonly string[]).includes(value);
}

/** What `version` of `kind` is installed as, per the config, in version order. */
function configured(config: ToolchainsConfig | undefined, kind: string): string {
  const versions = isKind(kind) ? Object.keys(config?.[kind] ?? {}) : [];
  return versions.length === 0 ? "none" : versions.sort(compareVersions).join(", ");
}

function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.+_-]/);
  const pb = b.split(/[.+_-]/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const x = pa[i] ?? "";
    const y = pb[i] ?? "";
    const d = /^\d+$/.test(x) && /^\d+$/.test(y) ? Number(x) - Number(y) : x < y ? -1 : x > y ? 1 : 0;
    if (d !== 0) return d;
  }
  return 0;
}

/** One toolchain's resolution: its pin and what its binary reported, or why it does not resolve; `source` when its version was read from a repository file. */
export type ToolchainResolution =
  | { name: string; version: string; pin: ToolchainPin; reported: string; source?: ToolchainSource }
  | { name: string; version: string; problem: string; source?: ToolchainSource };

/**
 * Resolves each requested toolchain against the config and checks that the
 * directory holds that exact version, by its own version command
 * (`VERSION_CHECKS`): `<dir>/bin/go version` must report `go<version>`,
 * `<dir>/bin/java -version` (on stderr) `version "<version>"`, `node
 * --version` and `helm version --template {{.Version}}` `v<version>`, `kind
 * version` `kind v<version>`, `kubectl version --client -o json` a
 * `clientVersion.gitVersion` of `v<version>`.
 */
export async function resolveToolchains(
  requested: Readonly<Record<string, string>>,
  config: ToolchainsConfig | undefined,
  file: string,
  sources: Readonly<Record<string, ToolchainSource>> = {},
): Promise<ToolchainResolution[]> {
  return Promise.all(Object.keys(requested).sort().map(async (name): Promise<ToolchainResolution> => {
    const version = requested[name]!;
    const source = Object.hasOwn(sources, name) ? { source: { ...sources[name]! } } : {};
    const from = source.source !== undefined ? ` (from ${describeSource(source.source)})` : "";
    if (toolchainFromFile(version) !== undefined) return { name, version, problem: `${name} ${version}: the version is read from a repository file at the run's base commit, and there is no repository here` };
    if (!isKind(name)) return { name, version, problem: `toolchain ${name} is not one GraphLoom puts on PATH (${TOOLCHAIN_KINDS.join(", ")})` };
    if (config === undefined) {
      return { name, version, ...source, problem: `the task needs ${name} ${version}${from}, but there is no toolchains config (${file}); map each version to its install directory there, e.g. {"${name}": {"${version}": "${exampleDir(name, version)}"}}${installHint(name, version, source.source)}` };
    }
    if (LEADING_V.test(version)) return { name, version, ...source, problem: `${name} ${version}: write the version without its leading v (${name} ${version.slice(1)})` };
    const dir = config[name]?.[version];
    if (dir === undefined) {
      const register = source.source !== undefined ? `; register it there: add "${version}": "<install dir>" under "${name}"${installHint(name, version, source.source)}` : "";
      return { name, version, ...source, problem: `${name} ${version}${from} is not in the toolchains config ${file} (${name}: ${configured(config, name)})${register}` };
    }
    try {
      const reported = await verifyToolchain(name, version, dir);
      return { name, version, ...source, pin: { name, version, dir, ...source }, reported };
    } catch (err) {
      return { name, version, ...source, problem: `${name} ${version}${from} at ${dir}: ${err instanceof Error ? err.message : String(err)}` };
    }
  }));
}

/** `go.mod at 0123456789ab`. */
export function describeSource(source: ToolchainSource): string {
  return `${source.file} at ${source.commit.slice(0, 12)}`;
}

/**
 * How to install a version a repository file named, where the tool has a one-line way: Go downloads a release into its
 * module cache (`GOTOOLCHAIN=go<v> go version`), and that directory, which holds `bin/go`, is the one to map.
 */
function installHint(name: string, version: string, source: ToolchainSource | undefined): string {
  if (source === undefined || name !== "go") return "";
  const os = process.platform === "win32" ? "windows" : process.platform;
  const arch = process.arch === "x64" ? "amd64" : process.arch === "ia32" ? "386" : process.arch;
  return `; to install it, \`GOTOOLCHAIN=go${version} go version\` downloads it to $(go env GOMODCACHE)/golang.org/toolchain@v0.0.1-go${version}.${os}-${arch}, the directory to map`;
}

/** An example install directory for the no-config refusal. */
function exampleDir(kind: ToolchainKind, version: string): string {
  return kind === "go" ? `~/go${version}` : kind === "java" ? `~/jdk-${version}` : kind === "node" ? `~/.nvm/versions/node/v${version}` : `~/${kind}-${version}`;
}

/** The pins, or a ToolchainError naming every toolchain that does not resolve. */
export function requireResolved(resolutions: readonly ToolchainResolution[]): ToolchainPin[] {
  const problems = resolutions.filter((r): r is Extract<ToolchainResolution, { problem: string }> => "problem" in r).map((r) => r.problem);
  if (problems.length > 0) throw new ToolchainError(problems.join("; "));
  return resolutions.map((r) => (r as Extract<ToolchainResolution, { pin: ToolchainPin }>).pin);
}

/**
 * The task's toolchains resolved against the operator's config, ready to pin; throws a ToolchainError when one does not
 * resolve. A `from:<file>` one is read at `repository`'s commit first (`readDeclaredVersions`).
 */
export async function resolveTaskToolchains(requested: Readonly<Record<string, string>> | undefined, env: NodeJS.ProcessEnv = process.env, repository?: ToolchainRepository): Promise<ToolchainPin[]> {
  if (requested === undefined || Object.keys(requested).length === 0) return [];
  return requireResolved(await resolveDeclaredToolchains(requested, repository, env));
}

/**
 * Each declared toolchain resolved, or why not: `from:<file>` ones read at the repository's commit, then every exact
 * version against the operator's config. An unreadable config is every toolchain's problem.
 */
export async function resolveDeclaredToolchains(declared: Readonly<Record<string, string>>, repository: ToolchainRepository | undefined, env: NodeJS.ProcessEnv = process.env): Promise<ToolchainResolution[]> {
  const read = await readDeclaredVersions(declared, repository);
  let resolutions: ToolchainResolution[] = [];
  if (Object.keys(read.requested).length > 0) {
    try {
      const { file, config } = await loadToolchainsConfig(env);
      resolutions = await resolveToolchains(read.requested, config, file, read.sources);
    } catch (err) {
      if (!(err instanceof ToolchainError)) throw err;
      resolutions = Object.keys(read.requested).sort().map((name) => ({ name, version: read.requested[name]!, ...(Object.hasOwn(read.sources, name) ? { source: read.sources[name]! } : {}), problem: err.message }));
    }
  }
  return [...resolutions, ...read.problems].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

// ---------------------------------------------------------------- versions read from the repository

/** The repository a `from:<file>` toolchain is read from, and the commit: the run's base, never the working tree. */
export interface ToolchainRepository {
  repoPath: string;
  commit: string;
}

/** The files a version is read from, by base name, and the toolchains each may name (docs/design-toolchains.md §2.1). */
const VERSION_FILES: Readonly<Record<string, { kinds: readonly ToolchainKind[] | "any"; read(text: string, kind: ToolchainKind): string }>> = {
  "go.mod": { kinds: ["go"], read: readGoMod },
  ".nvmrc": { kinds: ["node"], read: (text) => readVersionLine(text, { leadingV: true }) },
  ".node-version": { kinds: ["node"], read: (text) => readVersionLine(text, { leadingV: true }) },
  "package.json": { kinds: ["node"], read: readPackageEngines },
  ".java-version": { kinds: ["java"], read: (text) => readVersionLine(text, { leadingV: false }) },
  ".tool-versions": { kinds: "any", read: readToolVersions },
};

/** The largest version file read. */
const MAX_VERSION_FILE_BYTES = 1024 * 1024;

/** A version file's content that names no exact version: what it found, said in the refusal. */
class VersionFileError extends Error {}

/** An exact release: three numeric parts (`1.27.5`, `24.22.3`, `25.0.4`). */
const EXACT_RELEASE = /^\d+\.\d+\.\d+$/;
/** An exact Go release: `1.27.5`, or a prerelease Go names exactly (`1.28rc1`, `1.28beta1`). */
const EXACT_GO_RELEASE = /^(?:\d+\.\d+\.\d+|\d+\.\d+(?:rc|beta)\d+)$/;

/**
 * go.mod's `go` directive (`go 1.27.5`): the version Go itself treats as the module's minimum and the one a profile's
 * check compares `go env GOVERSION` with. A `toolchain go1.27.6` directive is not read: under the run's pin
 * `GOTOOLCHAIN=local` it selects nothing, and it is only a suggestion to newer Go. A language version (`go 1.27`) is not
 * an exact release and is refused.
 */
function readGoMod(text: string): string {
  const lines = text.split("\n").map((line) => line.replace(/\/\/.*$/, "").trim());
  const directive = lines.find((line) => /^go\s/.test(line));
  if (directive === undefined) throw new VersionFileError("it has no go directive");
  const version = directive.slice(2).trim();
  if (!EXACT_GO_RELEASE.test(version)) {
    throw new VersionFileError(`its go directive is ${JSON.stringify(version)}, a language version rather than an exact release such as 1.27.4; write the release in go.mod (go 1.27.4), or a literal version in toolchains`);
  }
  return version;
}

/** `.nvmrc`, `.node-version`, `.java-version`: the first line that is not empty or a comment, an exact release (Node's with an optional `v`). */
function readVersionLine(text: string, options: { leadingV: boolean }): string {
  const line = text.split("\n").map((l) => l.trim()).find((l) => l !== "" && !l.startsWith("#"));
  if (line === undefined) throw new VersionFileError("it names no version");
  const version = options.leadingV && /^v\d/.test(line) ? line.slice(1) : line;
  if (!EXACT_RELEASE.test(version)) throw new VersionFileError(`it holds ${JSON.stringify(line.slice(0, 80))}, not an exact version such as ${options.leadingV ? "24.22.3" : "25.0.4"}`);
  return version;
}

/** package.json's `engines.node`, only when it is one exact version (`24.22.3`, `v24.22.3` or `=24.22.3`), never a range. */
function readPackageEngines(text: string): string {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new VersionFileError("it is not valid JSON");
  }
  const engines = isObject(value) ? value.engines : undefined;
  const node = isObject(engines) ? engines.node : undefined;
  if (typeof node !== "string") throw new VersionFileError("it has no engines.node");
  const version = node.trim().replace(/^[v=]/, "");
  if (!EXACT_RELEASE.test(version)) throw new VersionFileError(`its engines.node is ${JSON.stringify(node.slice(0, 80))}, a range rather than one exact version such as 24.22.3`);
  return version;
}

/** asdf's name for each toolchain in `.tool-versions`. */
const TOOL_VERSIONS_NAME: Readonly<Record<ToolchainKind, string>> = { go: "golang", helm: "helm", java: "java", kind: "kind", kubectl: "kubectl", node: "nodejs" };

/** `.tool-versions`: the toolchain's line (`golang 1.27.5`, `nodejs 24.22.3`), its first version, an exact release. */
function readToolVersions(text: string, kind: ToolchainKind): string {
  const tool = TOOL_VERSIONS_NAME[kind];
  const line = text.split("\n").map((l) => l.replace(/#.*$/, "").trim()).find((l) => l.split(/\s+/)[0] === tool);
  if (line === undefined) throw new VersionFileError(`it has no ${tool} line`);
  const version = line.split(/\s+/)[1] ?? "";
  if (!(kind === "go" ? EXACT_GO_RELEASE : EXACT_RELEASE).test(version)) throw new VersionFileError(`its ${tool} line names ${JSON.stringify(version.slice(0, 80))}, not an exact version`);
  return version;
}

/**
 * The declared toolchains with every `from:<file>` read at the repository's commit (`git cat-file`, so the working tree,
 * its uncommitted edits and its checked-out branch play no part): the exact versions to resolve, where each read one came
 * from, and the declarations that name no version (an unknown file, a file the toolchain cannot be read from, a file
 * missing at the commit, or content that is not one exact version), each saying what it found.
 */
export async function readDeclaredVersions(
  declared: Readonly<Record<string, string>>,
  repository: ToolchainRepository | undefined,
): Promise<{ requested: Record<string, string>; sources: Record<string, ToolchainSource>; problems: Array<Extract<ToolchainResolution, { problem: string }>> }> {
  const requested: Record<string, string> = {};
  const sources: Record<string, ToolchainSource> = {};
  const problems: Array<Extract<ToolchainResolution, { problem: string }>> = [];
  for (const name of Object.keys(declared).sort()) {
    const value = declared[name]!;
    const file = toolchainFromFile(value);
    if (file === undefined) {
      requested[name] = value;
      continue;
    }
    const problem = (text: string, source?: ToolchainSource) => problems.push({ name, version: value, ...(source !== undefined ? { source } : {}), problem: `${name} ${value}: ${text}` });
    if (!isKind(name)) { problem(`toolchain ${name} is not one GraphLoom puts on PATH (${TOOLCHAIN_KINDS.join(", ")})`); continue; }
    const base = path.posix.basename(file);
    // Own entries only: a file named `constructor` or `__proto__` is just an unknown file.
    const reader = Object.hasOwn(VERSION_FILES, base) ? VERSION_FILES[base] : undefined;
    const readable = Object.entries(VERSION_FILES).filter(([, r]) => r.kinds === "any" || r.kinds.includes(name)).map(([f]) => f);
    if (reader === undefined || (reader.kinds !== "any" && !reader.kinds.includes(name))) {
      problem(`GraphLoom reads a ${name} version from ${readable.join(", ")}, not from ${base}`);
      continue;
    }
    if (repository === undefined) { problem("the run has no repository to read it from"); continue; }
    const source: ToolchainSource = { file, commit: repository.commit };
    let text: string;
    try {
      text = await readFileAtCommit(repository.repoPath, repository.commit, file);
    } catch (err) {
      problem(err instanceof Error ? err.message : String(err), source);
      continue;
    }
    try {
      const version = reader.read(text, name);
      if (!TOOLCHAIN_VERSION.test(version)) throw new VersionFileError(`it names ${JSON.stringify(version.slice(0, 80))}, not an exact version`);
      requested[name] = version;
      sources[name] = source;
    } catch (err) {
      if (!(err instanceof VersionFileError)) throw err;
      problem(`${describeSource(source)}: ${err.message}`, source);
    }
  }
  return { requested, sources, problems };
}

/** A file's bytes as committed at `commit`, as UTF-8 text; an error naming the file and the commit when it is not there. */
async function readFileAtCommit(repoPath: string, commit: string, file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", ["-C", repoPath, "cat-file", "blob", `${commit}:${file}`], { timeout: VERIFY_TIMEOUT_MS, maxBuffer: MAX_VERSION_FILE_BYTES, encoding: "utf8" }, (error, stdout) => {
      if (error) reject(new Error(`${file} is not a file in ${repoPath} at ${commit.slice(0, 12)} (the run's base commit)`));
      else resolve(stdout);
    });
  });
}

/**
 * A resume's toolchains: the run's pinned versions, with the operator's
 * `--toolchain` moves over them, resolved against the config as it is now.
 * Only the moved toolchains may differ from the pin (the controller records the
 * move as a transition); any other difference stops the run instead.
 */
export async function resumeToolchainRequest(
  pinned: readonly ToolchainPin[],
  moves: Readonly<Record<string, string>> | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ToolchainRequest> {
  const wanted: Record<string, string> = { ...Object.fromEntries(pinned.map((p) => [p.name, p.version])), ...(moves ?? {}) };
  const moved = moves !== undefined ? { moved: Object.keys(moves).sort() } : {};
  if (Object.keys(wanted).length === 0) return { pins: [], ...moved };
  let resolutions: ToolchainResolution[];
  try {
    const { file, config } = await loadToolchainsConfig(env);
    resolutions = await resolveToolchains(wanted, config, file);
  } catch (err) {
    // An unreadable config: every pinned toolchain is unresolved, and the controller records the stop.
    if (!(err instanceof ToolchainError) || moves !== undefined) throw err;
    return { pins: [], problems: [err.message] };
  }
  // A move the operator asked for must resolve; it is refused, and the run left as it is.
  requireResolved(resolutions.filter((r) => moves !== undefined && Object.hasOwn(moves, r.name)));
  const problems = resolutions.flatMap((r) => ("problem" in r ? [`pinned ${r.problem}`] : []));
  return {
    pins: resolutions.flatMap((r) => ("pin" in r ? [r.pin] : [])),
    ...moved,
    ...(problems.length > 0 ? { problems } : {}),
  };
}

const VERIFY_TIMEOUT_MS = 10_000;

/**
 * How each kind reports its version: the arguments `<dir>/bin/<kind>` runs with (nothing that reaches a network, a
 * cluster or a download), and a check of what it printed that returns the line naming the version, or throws saying
 * what it reported instead.
 */
const VERSION_CHECKS: Readonly<Record<ToolchainKind, { args: readonly string[]; check(out: { stdout: string; stderr: string }, version: string, command: string): string }>> = {
  // `go version go1.27.4 linux/amd64`
  go: { args: ["version"], check: (out, version, command) => firstLine(out.stdout, command, (line) => new RegExp(`^go version go${escapeRegExp(version)}(?:\\s|$)`).test(line), `go${version}`) },
  // `v4.1.1`, with no newline
  helm: { args: ["version", "--template", "{{.Version}}"], check: (out, version, command) => firstLine(out.stdout, command, (line) => line === `v${version}`, `v${version}`) },
  // On stderr, `openjdk version "25.0.4" 2026-...` or `java version "25.0.4" ...`, possibly after a `Picked up
  // JAVA_TOOL_OPTIONS` note; the quoted version must be exactly the pinned one.
  java: {
    args: ["-version"],
    check: (out, version, command) => {
      const lines = out.stderr.split("\n").map((l) => l.trim());
      const line = lines.find((l) => /^\S+ version "[^"]*"/.test(l)) ?? lines.find((l) => l !== "") ?? "";
      const reported = /^\S+ version "([^"]*)"/.exec(line)?.[1];
      if (reported !== version) throw new Error(`${command} reports ${JSON.stringify(line.slice(0, 200))}, not version "${version}"`);
      return line;
    },
  },
  // `kind v0.31.0 go1.25.5 linux/amd64`
  kind: { args: ["version"], check: (out, version, command) => firstLine(out.stdout, command, (line) => new RegExp(`^kind v${escapeRegExp(version)}(?:\\s|$)`).test(line), `kind v${version}`) },
  // `{"clientVersion": {"gitVersion": "v1.35.0", ...}, "kustomizeVersion": "v5..."}`: the client's own, never a server's.
  kubectl: {
    args: ["version", "--client", "-o", "json"],
    check: (out, version, command) => {
      let reported: unknown;
      try {
        reported = (JSON.parse(out.stdout) as { clientVersion?: { gitVersion?: unknown } } | null)?.clientVersion?.gitVersion;
      } catch {
        throw new Error(`${command} printed no JSON: ${JSON.stringify(out.stdout.trim().slice(0, 200))}`);
      }
      if (reported !== `v${version}`) throw new Error(`${command} reports clientVersion.gitVersion ${JSON.stringify(typeof reported === "string" ? reported.slice(0, 100) : reported ?? null)}, not v${version}`);
      return `clientVersion.gitVersion ${reported}`;
    },
  },
  // `v24.22.3`
  node: { args: ["--version"], check: (out, version, command) => firstLine(out.stdout, command, (line) => line === `v${version}`, `v${version}`) },
};

/** The first line of `text` when `ok` accepts it; else an error naming what the command reported and what it should have. */
function firstLine(text: string, command: string, ok: (line: string) => boolean, expected: string): string {
  const line = text.trim().split("\n")[0]?.trim() ?? "";
  if (!ok(line)) throw new Error(`${command} reports ${JSON.stringify(line.slice(0, 200))}, not ${expected}`);
  return line;
}

/** Runs the toolchain's own binary, with nothing that could make it switch or download, and returns the line naming its version. */
export async function verifyToolchain(kind: ToolchainKind, version: string, dir: string): Promise<string> {
  const info = await stat(dir).catch(() => undefined);
  if (info === undefined || !info.isDirectory()) throw new Error("the directory does not exist");
  const bin = path.join(dir, "bin", kind);
  const { args, check } = VERSION_CHECKS[kind];
  const env: NodeJS.ProcessEnv = {
    PATH: `${path.join(dir, "bin")}${path.delimiter}${process.env.PATH ?? ""}`,
    HOME: process.env.HOME ?? os.homedir(),
    ...(kind === "go" ? { GOROOT: dir, GOTOOLCHAIN: "local" } : {}),
    ...(kind === "java" ? { JAVA_HOME: dir } : {}),
  };
  const out = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    execFile(bin, [...args], { env, cwd: os.tmpdir(), timeout: VERIFY_TIMEOUT_MS, maxBuffer: 64 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${bin} ${args.join(" ")} failed: ${error.message.split("\n")[0]}`));
      else resolve({ stdout, stderr });
    });
  });
  return check(out, version, `${bin} ${args.join(" ")}`);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The environment a run's processes get: each toolchain's `bin` first on
 * `PATH` (in name order), and for Go `GOROOT` and `GOTOOLCHAIN=local` (the
 * pinned Go, never one it would download for a newer `go.mod`), for Java
 * `JAVA_HOME`, for Node `COREPACK_ENABLE_DOWNLOAD_PROMPT=0`. No pins: `env`
 * unchanged.
 */
export function toolchainEnvironment(pins: readonly ToolchainPin[], env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (pins.length === 0) return env;
  const bins = pins.map((p) => path.join(p.dir, "bin"));
  const rest = (env.PATH ?? "").split(path.delimiter).filter((entry) => entry !== "" && !bins.includes(path.resolve(entry)));
  const out: NodeJS.ProcessEnv = { ...env, PATH: [...bins, ...rest].join(path.delimiter) };
  for (const pin of pins) {
    if (pin.name === "go") {
      out.GOROOT = pin.dir;
      out.GOTOOLCHAIN = "local";
    } else if (pin.name === "java") {
      out.JAVA_HOME = pin.dir;
    } else if (pin.name === "node") {
      out.COREPACK_ENABLE_DOWNLOAD_PROMPT = "0";
    }
  }
  return out;
}

/**
 * Puts the run's toolchains into this process's environment, which every
 * process the run starts inherits (its jobs, agents, environment checks and
 * supervisor). Each run is its own `graphloom run`/`resume` process, under a
 * hub as well, so runs with different toolchains never share one.
 */
export function applyToolchains(pins: readonly ToolchainPin[], env: NodeJS.ProcessEnv = process.env): void {
  const next = toolchainEnvironment(pins, env);
  for (const [name, value] of Object.entries(next)) if (env[name] !== value) env[name] = value;
  if (env === process.env) applied = [...applied, ...pins.map((p) => p.dir).filter((dir) => !applied.includes(dir))];
}

let applied: string[] = [];

/** The toolchain directories this process applied to its own environment: what every runner it builds lets confined jobs read. */
export function appliedToolchainDirs(): readonly string[] {
  return applied;
}

/** The directories a confined job must still read. */
export function toolchainDirs(pins: readonly ToolchainPin[]): string[] {
  return pins.map((p) => p.dir);
}

/**
 * A rehearsal's toolchains (docs/design-toolchains.md): put on PATH when they resolve, never pinned (a rehearsal's
 * run is the stand-ins'), at its start and when a kept one continues. One that does not resolve refuses a rehearsal
 * whose commands run for real, and is only noted for one whose commands are stubbed, since no command needs it.
 */
export async function applyRehearsalToolchains(requested: Readonly<Record<string, string>> | undefined, commands: "stub" | "run" | undefined, repository?: ToolchainRepository): Promise<void> {
  try {
    applyToolchains(await resolveTaskToolchains(requested, process.env, repository));
  } catch (err) {
    if (commands === "run") throw err;
    console.error(`toolchains: not applied (${err instanceof Error ? err.message : String(err)}); the stubbed commands do not need them`);
  }
}

/** `--toolchain <name>=<version>` flags (repeatable), by name. */
export function toolchainFlags(args: readonly string[]): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] !== "--toolchain") continue;
    const value = args[i + 1];
    const eq = value?.indexOf("=") ?? -1;
    if (value === undefined || value.startsWith("--") || eq <= 0) throw new Error("--toolchain needs <name>=<version>, such as go=1.27.4");
    const name = value.slice(0, eq);
    const version = value.slice(eq + 1);
    if (!TOOLCHAIN_NAME.test(name)) throw new Error(`--toolchain ${value}: ${JSON.stringify(name)} is not a toolchain name`);
    if (!TOOLCHAIN_VERSION.test(version)) throw new Error(`--toolchain ${value}: ${JSON.stringify(version)} is not an exact version`);
    if (Object.hasOwn(out, name)) throw new Error(`--toolchain ${name} is given twice`);
    out[name] = version;
    i += 1;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** A pin as one line: `go 1.27.4 (/home/me/go1.27.4)`, or `go 1.27.5 from go.mod at 0123456789ab (/home/me/go1.27.5)`. */
export function describePins(pins: readonly ToolchainPin[]): string {
  return pins.map((p) => `${p.name} ${p.version}${p.source !== undefined ? ` from ${describeSource(p.source)}` : ""} (${p.dir})`).join(", ");
}
