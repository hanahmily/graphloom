// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createGitRepo, createScope, execFileAsync, exampleBundle, startHttpsGit, type GitRepo } from "@graphloom/testkit";
import { githubFetchAuth, githubFetchHint, githubFetchTarget, githubReadToken, parseTaskNewArgs, taskNew, type TaskNewOptions } from "../src/task-new.js";
import { check } from "../src/rehearsal.js";

const scope = createScope();
afterEach(() => scope.dispose());

// The operator's own runner config (and its read token) never reaches these tests: each run names a config of the test's.
let runnerConfigDir: string;
let noTokenConfig: string;
beforeAll(async () => {
  runnerConfigDir = await mkdtemp(path.join(os.tmpdir(), "gl-tasknew-runner-"));
  noTokenConfig = path.join(runnerConfigDir, "runner.json");
  await writeFile(noTokenConfig, JSON.stringify({ harness: "codex", allowUnrestricted: true }));
});
afterAll(() => rm(runnerConfigDir, { recursive: true, force: true }));
const testEnv = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({ ...process.env, GRAPHLOOM_RUNNER_CONFIG: noTokenConfig, ...extra });

const STUB_SOURCE = `
export function createGraph() {
  return {
    describe: () => ({ graphId: "stub", version: "1", stages: [{ id: "s", name: "S", requirementIds: [] }], requirements: [], defaultValidators: [] }),
    advance: () => ({ action: { type: "stop", stop: { reason: "complete" } }, reason: "x" }),
    prepareTask(input) {
      const [mode, json] = input.args;
      if (mode === "refuse") return { refused: "no such thing: " + json };
      if (mode === "throw") throw new Error("boom");
      if (mode === "env") return { refused: "env=" + Object.keys(process.env).sort().join(",") };
      if (mode === "echo") return { summary: "echo", steps: [{ kind: "writeTask", path: "echo/task.yaml", fields: { request: JSON.stringify(input) } }] };
      return JSON.parse(json);
    },
  };
}
`;
const NO_HOOK_SOURCE = STUB_SOURCE.replace("    prepareTask(input) {", "    notPrepare(input) {");

async function stubBundle(out: string, graph: string, source = STUB_SOURCE): Promise<string> {
  const dir = path.join(out, "plugins", graph);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "index.mjs"), source);
  await writeFile(path.join(dir, "graphloom.manifest.json"), JSON.stringify({ graphId: graph, version: "1", sdkProtocol: 1, entryPoints: { createGraph: "./index.mjs" } }));
  return dir;
}

function output() {
  const lines: string[] = [];
  const errors: string[] = [];
  return { lines, errors, out: (l: string) => void lines.push(l), err: (l: string) => void errors.push(l) };
}

async function run(options: Partial<TaskNewOptions> & { graph: string; args: string[] }, io = output()) {
  const code = await taskNew({ env: testEnv(), ...options }, io.out, io.err);
  return { code, ...io };
}

interface World {
  dir: string;
  out: string;
  repo: GitRepo;
  /** The bare repository the fixture serves, with the pull request's head at refs/pull/7/head. */
  bare: string;
  head: string;
  base: string;
  url: string;
}

/** A clone whose https remote is served by a local smart-HTTPS git, and a pull request 7 whose head is two commits past the base. */
async function world(): Promise<World> {
  const dir = await scope.tempDir("gl-tasknew-");
  const serve = path.join(dir, "serve");
  await mkdir(serve, { recursive: true });
  const origin = await createGitRepo(path.join(dir, "origin"), { files: { "a.txt": "one\n" } });
  const base = await origin.git("rev-parse", "HEAD");
  await origin.git("checkout", "-q", "-b", "feature");
  await origin.write({ "b.txt": "two\n" });
  await origin.commit("feature one");
  await origin.write({ "c.txt": "three\n" });
  await origin.commit("feature two");
  const head = await origin.git("rev-parse", "HEAD");
  const bare = path.join(serve, "widgets.git");
  await execFileAsync("git", ["clone", "-q", "--bare", origin.path, bare]);
  await execFileAsync("git", ["update-ref", "refs/pull/7/head", head], { cwd: bare });
  const server = await startHttpsGit(scope, serve);
  const repo = await createGitRepo(path.join(dir, "clone"), { files: { "a.txt": "one\n" } });
  const url = server.url("widgets.git");
  await repo.git("remote", "add", "origin", "https://github.com/acme/widgets.git");
  // The fixture stands in for GitHub: this repository's own config rewrites the URL and trusts the test certificate.
  await repo.git("config", `url.${url}.insteadOf`, "https://github.com/acme/widgets.git");
  await repo.git("config", "http.sslCAInfo", server.caFile);
  const out = path.join(dir, "ws");
  await mkdir(out, { recursive: true });
  return { dir, out, repo, bare, head, base, url };
}

const NS = "refs/graphloom/stub";
function fetchPlan(w: World, extra: object[] = [], fields: Record<string, string> = { request: "Do it." }): string {
  return JSON.stringify({
    summary: "stub plan",
    steps: [
      { kind: "fetch", remote: "origin", refspec: "refs/pull/7/head", intoRef: `${NS}/7/head` },
      { kind: "fetch", remote: "origin", refspec: "refs/heads/main", intoRef: `${NS}/7/base` },
      { kind: "resolve", name: "headSha", revParse: `${NS}/7/head` },
      { kind: "updateRef", from: "${headSha}", to: `${NS}/7/heads/\${headSha}` },
      { kind: "resolve", name: "mergeBase", mergeBase: [`${NS}/7/head`, `${NS}/7/base`] },
      ...extra,
      { kind: "writeTask", path: "t/task.yaml", fields },
    ],
  });
}

/** A world whose served repository also has a `main` branch at the base. */
async function worldWithMain(): Promise<World> {
  const w = await world();
  await execFileAsync("git", ["update-ref", "refs/heads/main", w.base], { cwd: w.bare });
  return w;
}

describe("graphloom task new: the plan runs as the plan says", () => {
  it("fetches over https into the graph's refs, binds the ids, pins the head, and writes the task with a plugins link", async () => {
    const w = await worldWithMain();
    const bundle = await stubBundle(w.out, "stub");
    const before = {
      head: await w.repo.git("rev-parse", "HEAD"),
      branch: await w.repo.git("symbolic-ref", "HEAD"),
      status: await w.repo.git("status", "--porcelain"),
      index: await w.repo.git("ls-files", "-s"),
      refs: await w.repo.git("for-each-ref", "--format=%(refname)", "refs/heads"),
    };
    const fields = { base: "${mergeBase}", request: "Report on acme/widgets#7 at ${headSha}." };
    const r = await run({ graph: "stub", args: ["plan", fetchPlan(w, [], fields)], repo: w.repo.path, out: w.out });
    expect(r.errors).toEqual([]);
    expect(r.code).toBe(0);
    expect(await w.repo.git("rev-parse", `${NS}/7/head`)).toBe(w.head);
    expect(await w.repo.git("rev-parse", `${NS}/7/base`)).toBe(w.base);
    expect(await w.repo.git("rev-parse", `${NS}/7/heads/${w.head}`)).toBe(w.head);
    // The configured remote's own fetch mapping did not also write refs/remotes/origin/*: only the plan's refs changed.
    expect(await w.repo.git("for-each-ref", "--format=%(refname)", "refs/remotes")).toBe("");
    const task = await readFile(path.join(w.out, "t", "task.yaml"), "utf8");
    // The clone is outside the task's directory, so the task names it through a link beside it (intake refuses a path that leaves it).
    expect(task).toBe(`graph: stub\nrepo: repo\nbase: ${w.base}\nrequest: "Report on acme/widgets#7 at ${w.head}."\n`);
    expect(await realpath(path.join(w.out, "t", "repo"))).toBe(await realpath(w.repo.path));
    expect(path.isAbsolute(await readlink(path.join(w.out, "t", "repo")))).toBe(false);
    // The task's directory is not --out, so `run` finds the same bundle through the link beside it.
    const link = path.join(w.out, "t", "plugins", "stub");
    expect(await realpath(link)).toBe(await realpath(bundle));
    expect(path.isAbsolute(await readlink(link))).toBe(false);
    // Nothing was checked out, staged or moved.
    expect(await w.repo.git("rev-parse", "HEAD")).toBe(before.head);
    expect(await w.repo.git("symbolic-ref", "HEAD")).toBe(before.branch);
    expect(await w.repo.git("status", "--porcelain")).toBe(before.status);
    expect(await w.repo.git("ls-files", "-s")).toBe(before.index);
    expect(await w.repo.git("for-each-ref", "--format=%(refname)", "refs/heads")).toBe(before.refs);
    // One line per step, the task's path, the next command.
    expect(r.lines.filter((l) => l.startsWith("step "))).toHaveLength(6);
    expect(r.lines.at(-1)).toMatch(/^next: graphloom check /);
  }, 60_000);

  it("runs no hook and reads no user configuration: reference-transaction, post-checkout and a global hooks path leave no marker", async () => {
    const w = await worldWithMain();
    await stubBundle(w.out, "stub");
    const marker = path.join(w.dir, "marker");
    const script = `#!/bin/sh\necho "$0" >> ${marker}\nexit 0\n`;
    for (const hook of ["reference-transaction", "post-checkout", "post-merge", "post-fetch", "pre-auto-gc"]) {
      const file = path.join(w.repo.path, ".git", "hooks", hook);
      await writeFile(file, script);
      await chmod(file, 0o755);
    }
    // A user-level configuration that would run hooks and a credential helper, if it were read.
    const home = path.join(w.dir, "home");
    await mkdir(path.join(home, ".config", "git"), { recursive: true });
    const globalHooks = path.join(w.dir, "global-hooks");
    await mkdir(globalHooks);
    for (const hook of ["reference-transaction", "post-checkout"]) {
      await writeFile(path.join(globalHooks, hook), script);
      await chmod(path.join(globalHooks, hook), 0o755);
    }
    const config = `[core]\n\thooksPath = ${globalHooks}\n[credential]\n\thelper = !sh -c 'echo helper >> ${marker}'\n`;
    await writeFile(path.join(home, ".gitconfig"), config);
    await writeFile(path.join(home, ".config", "git", "config"), config);
    const env = { ...testEnv(), HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig") };
    // Even a repository-level hooks path is overridden.
    await w.repo.git("config", "core.hooksPath", path.join(w.repo.path, ".git", "hooks"));
    const r = await run({ graph: "stub", args: ["plan", fetchPlan(w)], repo: w.repo.path, out: w.out, env });
    expect(r.errors).toEqual([]);
    expect(r.code).toBe(0);
    expect(await stat(marker).catch(() => undefined)).toBeUndefined();
    expect(await w.repo.git("rev-parse", `${NS}/7/head`)).toBe(w.head);
  }, 60_000);

  it("a real criss-cross history is refused: exactly one merge base is required", async () => {
    const w = await world();
    await stubBundle(w.out, "stub");
    const r0 = await createGitRepo(path.join(w.dir, "cc"), { files: { f: "0\n" } });
    const root = await r0.git("rev-parse", "HEAD");
    await r0.git("checkout", "-q", "-b", "a");
    await r0.write({ a: "a\n" });
    await r0.commit("a1");
    await r0.git("checkout", "-q", "-b", "b", root);
    await r0.write({ b: "b\n" });
    await r0.commit("b1");
    // a2 = merge of b1 into a; b2 = merge of a1 into b: each side contains the other's first commit.
    await r0.git("checkout", "-q", "a");
    await r0.git("merge", "-q", "--no-edit", "b");
    await r0.git("checkout", "-q", "b");
    await r0.git("merge", "-q", "--no-edit", "a~1");
    const aTip = await r0.git("rev-parse", "a");
    const bTip = await r0.git("rev-parse", "b");
    expect((await r0.git("merge-base", "--all", "a", "b")).split("\n").length).toBe(2);
    await execFileAsync("git", ["fetch", "-q", r0.path, "a:refs/heads/ca", "b:refs/heads/cb"], { cwd: w.repo.path });
    await w.repo.git("update-ref", `${NS}/a`, aTip);
    await w.repo.git("update-ref", `${NS}/b`, bTip);
    const plan = JSON.stringify({
      summary: "criss",
      steps: [
        { kind: "resolve", name: "mb", mergeBase: [`${NS}/a`, `${NS}/b`] },
        { kind: "writeTask", path: "t/task.yaml", fields: { base: "${mb}", request: "x" } },
      ],
    });
    const r = await run({ graph: "stub", args: ["plan", plan], repo: w.repo.path, out: w.out });
    expect(r.code).toBe(1);
    expect(r.errors.join("\n")).toMatch(/2 merge bases/);
    expect(await stat(path.join(w.out, "t", "task.yaml")).catch(() => undefined)).toBeUndefined();
  }, 60_000);

  it("updateRef creates, accepts the same value, and fails on a moved ref", async () => {
    const w = await world();
    await stubBundle(w.out, "stub");
    const pin = (target: string) =>
      JSON.stringify({
        summary: "pin",
        steps: [
          { kind: "resolve", name: "t", revParse: target },
          { kind: "updateRef", from: "${t}", to: `${NS}/pinned` },
          { kind: "writeTask", path: "t/task.yaml", fields: { request: "x" } },
        ],
      });
    const first = await w.repo.git("rev-parse", "HEAD");
    await w.repo.git("update-ref", `${NS}/one`, first);
    await w.repo.write({ extra: "x\n" });
    await w.repo.commit("second");
    await w.repo.git("update-ref", `${NS}/two`, await w.repo.git("rev-parse", "HEAD"));
    expect((await run({ graph: "stub", args: ["plan", pin(`${NS}/one`)], repo: w.repo.path, out: w.out })).code).toBe(0);
    expect(await w.repo.git("rev-parse", `${NS}/pinned`)).toBe(await w.repo.git("rev-parse", `${NS}/one`));
    // The same value again is left as is (the task file needs --force the second time).
    const again = await run({ graph: "stub", args: ["plan", pin(`${NS}/one`)], repo: w.repo.path, out: w.out, force: true });
    expect(again.code).toBe(0);
    expect(again.lines.join("\n")).toMatch(/already at/);
    const moved = await run({ graph: "stub", args: ["plan", pin(`${NS}/two`)], repo: w.repo.path, out: w.out, force: true });
    expect(moved.code).toBe(1);
    expect(moved.errors.join("\n")).toMatch(/pinned ref moved/);
  }, 60_000);

  it("a failing step stops the plan: no task, and the refs written before it stay", async () => {
    const w = await world();
    await stubBundle(w.out, "stub");
    // The served repository has no branch "nope", so the second fetch fails after the first one wrote its ref.
    const r = await run({ graph: "stub", args: ["plan", fetchPlan(w).replace("refs/heads/main", "refs/heads/nope")], repo: w.repo.path, out: w.out });
    expect(r.code).toBe(1);
    expect(r.errors.join("\n")).toMatch(/fetch/);
    expect(await stat(path.join(w.out, "t", "task.yaml")).catch(() => undefined)).toBeUndefined();
    expect(await w.repo.git("rev-parse", `${NS}/7/head`)).toBe(w.head);
  }, 60_000);

  it("refuses a remote that is not https and a plan outside the namespace before any step runs", async () => {
    const w = await world();
    await stubBundle(w.out, "stub");
    await w.repo.git("remote", "add", "local", w.bare);
    const plan = (remote: string, intoRef = `${NS}/h`) =>
      JSON.stringify({ summary: "x", steps: [{ kind: "fetch", remote, refspec: "refs/pull/7/head", intoRef }, { kind: "writeTask", path: "t/task.yaml", fields: { request: "x" } }] });
    const viaName = await run({ graph: "stub", args: ["plan", plan("local")], repo: w.repo.path, out: w.out });
    expect(viaName.code).toBe(2);
    expect(viaName.errors.join("\n")).toMatch(/must be https/);
    const viaFile = await run({ graph: "stub", args: ["plan", plan(`file://${w.bare}`)], repo: w.repo.path, out: w.out });
    expect(viaFile.code).toBe(2);
    expect(viaFile.errors.join("\n")).toMatch(/only https/);
    const outside = await run({ graph: "stub", args: ["plan", plan("origin", "refs/heads/main")], repo: w.repo.path, out: w.out });
    expect(outside.code).toBe(2);
    expect(await w.repo.git("rev-parse", "--verify", "--quiet", `${NS}/h`).catch(() => "")).toBe("");
  }, 60_000);
});

describe("graphloom task new: dry runs, overwrites and refusals", () => {
  it("--dry-run runs only read-only git commands and writes nothing", async () => {
    const w = await worldWithMain();
    await stubBundle(w.out, "stub");
    // A git on PATH that records its argv and runs the real one.
    const bin = path.join(w.dir, "bin");
    await mkdir(bin);
    const log = path.join(w.dir, "git.log");
    const realGit = (await execFileAsync("sh", ["-c", "command -v git"])).stdout.trim();
    await writeFile(path.join(bin, "git"), `#!/bin/sh\necho "$@" >> ${log}\nexec ${realGit} "$@"\n`);
    await chmod(path.join(bin, "git"), 0o755);
    const env = { ...testEnv(), PATH: `${bin}:${process.env.PATH}` };
    const fields = { base: "${mergeBase}", request: "Report at ${headSha}." };
    const r = await run({ graph: "stub", args: ["plan", fetchPlan(w, [], fields)], repo: w.repo.path, out: w.out, dryRun: true, env });
    expect(r.errors).toEqual([]);
    expect(r.code).toBe(0);
    const calls = (await readFile(log, "utf8")).trim().split("\n");
    for (const call of calls) expect(call, call).toMatch(/\b(rev-parse|remote)\b/);
    expect(calls.join("\n")).not.toMatch(/fetch|update-ref|merge-base/);
    expect(await w.repo.git("for-each-ref", "--format=%(refname)", "refs/graphloom")).toBe("");
    expect(await stat(path.join(w.out, "t")).catch(() => undefined)).toBeUndefined();
    // The plan and the task with its references unresolved.
    const text = r.lines.join("\n");
    expect(text).toContain("plan: stub plan");
    expect(text).toContain("fetch refs/pull/7/head from origin");
    expect(text).toContain("base: \"${mergeBase}\"");
    expect(text).toContain("Report at ${headSha}.");
  }, 60_000);

  it("refuses a graph that works without a repository, before any step runs", async () => {
    const w = await worldWithMain();
    const dir = await stubBundle(w.out, "stub");
    const manifest = path.join(dir, "graphloom.manifest.json");
    await writeFile(manifest, JSON.stringify({ ...JSON.parse(await readFile(manifest, "utf8")), repository: "none" }));
    for (const dryRun of [false, true]) {
      const r = await run({ graph: "stub", args: ["plan", fetchPlan(w, [], {})], repo: w.repo.path, out: w.out, dryRun });
      expect(r.code).toBe(2);
      expect(r.errors.join("\n")).toContain("graph stub works without a repository; write task.yaml by hand");
    }
    expect(await w.repo.git("for-each-ref", "--format=%(refname)", "refs/graphloom")).toBe("");
  }, 60_000);

  it("refuses a plan whose task cannot be composed before any step runs, in a dry run too", async () => {
    const w = await worldWithMain();
    await stubBundle(w.out, "stub");
    for (const dryRun of [false, true]) {
      const r = await run({ graph: "stub", args: ["plan", fetchPlan(w, [], {})], repo: w.repo.path, out: w.out, dryRun });
      expect(r.code).toBe(2);
      expect(r.errors.join("\n")).toMatch(/must declare graph and request|cannot be written/);
    }
    expect(await w.repo.git("for-each-ref", "--format=%(refname)", "refs/graphloom")).toBe("");
  }, 60_000);

  it("refuses a symbolic fetch destination, and a generated link whose parent leaves --out, before anything is written", async () => {
    const w = await worldWithMain();
    await stubBundle(w.out, "stub");
    // A destination that is a symbolic ref to a branch: a fetch would move the branch.
    await w.repo.git("branch", "victim");
    const victim = await w.repo.git("rev-parse", "victim");
    await w.repo.git("symbolic-ref", `${NS}/7/head`, "refs/heads/victim");
    const symbolic = await run({ graph: "stub", args: ["plan", fetchPlan(w)], repo: w.repo.path, out: w.out });
    expect(symbolic.code).toBe(2);
    expect(symbolic.errors.join("\n")).toMatch(/is a symbolic ref/);
    expect(await w.repo.git("rev-parse", "victim")).toBe(victim);
    await w.repo.git("symbolic-ref", "--delete", `${NS}/7/head`);
    // The task directory's plugins/ is a link out of --out: the bundle link would be written, and --force would delete, outside.
    const elsewhere = path.join(w.dir, "elsewhere");
    await mkdir(path.join(elsewhere, "stub"), { recursive: true });
    await mkdir(path.join(w.out, "t"), { recursive: true });
    await symlink(elsewhere, path.join(w.out, "t", "plugins"));
    for (const force of [false, true]) {
      const escaped = await run({ graph: "stub", args: ["plan", fetchPlan(w)], repo: w.repo.path, out: w.out, force });
      expect(escaped.code).toBe(2);
      expect(escaped.errors.join("\n")).toMatch(/symbolic link that leaves --out/);
    }
    expect(await stat(path.join(elsewhere, "stub")).catch(() => undefined)).toBeDefined();
    expect(await w.repo.git("for-each-ref", "--format=%(refname)", "refs/graphloom")).toBe("");
  }, 60_000);

  it("refuses to replace an existing task before any step runs, and replaces it with --force", async () => {
    const w = await worldWithMain();
    await stubBundle(w.out, "stub");
    const taskPath = path.join(w.out, "t", "task.yaml");
    await mkdir(path.dirname(taskPath), { recursive: true });
    await writeFile(taskPath, "graph: stub\nrepo: x\nrequest: old\n");
    const refused = await run({ graph: "stub", args: ["plan", fetchPlan(w)], repo: w.repo.path, out: w.out });
    expect(refused.code).toBe(2);
    expect(refused.errors.join("\n")).toMatch(/already exists; --force replaces it/);
    expect(await w.repo.git("for-each-ref", "--format=%(refname)", "refs/graphloom")).toBe("");
    expect(await readFile(taskPath, "utf8")).toContain("request: old");
    const forced = await run({ graph: "stub", args: ["plan", fetchPlan(w)], repo: w.repo.path, out: w.out, force: true });
    expect(forced.code).toBe(0);
    expect(await readFile(taskPath, "utf8")).toContain('request: "Do it."');
  }, 60_000);

  it("writes a request that needs quoting as a block scalar intake reads back", async () => {
    const w = await worldWithMain();
    await stubBundle(w.out, "stub");
    const request = 'Say "hi" \\ there\nsecond line';
    const r = await run({ graph: "stub", args: ["plan", fetchPlan(w, [], { request })], repo: w.repo.path, out: w.out });
    expect(r.code).toBe(0);
    const { parseTaskYaml } = await import("@graphloom/controller");
    expect(parseTaskYaml(await readFile(path.join(w.out, "t", "task.yaml"), "utf8")).request).toBe(request);
  }, 60_000);

  it("exits 2 with the plugin's message for a bundle without the hook, a hook that throws, a refusal and a malformed plan", async () => {
    const w = await world();
    await stubBundle(w.out, "stub");
    await stubBundle(w.out, "nohook", NO_HOOK_SOURCE);
    const exits = async (graph: string, args: string[]) => run({ graph, args, repo: w.repo.path, out: w.out });
    const none = await exits("nohook", ["plan", "{}"]);
    expect(none.code).toBe(2);
    expect(none.errors.join("\n")).toContain("graph nohook does not prepare tasks; write task.yaml by hand");
    const thrown = await exits("stub", ["throw"]);
    expect(thrown.code).toBe(2);
    expect(thrown.errors.join("\n")).toMatch(/prepareTask failed.*boom/);
    const refused = await exits("stub", ["refuse", "this"]);
    expect(refused.code).toBe(2);
    expect(refused.errors.join("\n")).toContain("no such thing: this");
    const malformed = await exits("stub", ["plan", JSON.stringify({ summary: "x", steps: [{ kind: "run", argv: ["id"] }] })]);
    expect(malformed.code).toBe(2);
    expect(malformed.errors.join("\n")).toMatch(/step 1 \(run\)/);
    const timeout = await run({ graph: "stub", args: ["plan", "{"], repo: w.repo.path, out: w.out });
    expect(timeout.code).toBe(2);
    expect(await w.repo.git("for-each-ref", "--format=%(refname)", "refs/graphloom")).toBe("");
  }, 60_000);

  it("runs the hook with the filtered plugin environment: no GitHub token, write token or other credential reaches it", async () => {
    const w = await world();
    await stubBundle(w.out, "stub");
    const secrets = { GH_TOKEN: "r", GITHUB_TOKEN: "r", REVIEW_READ_TOKEN: "r", REVIEW_WRITE_TOKEN: "w", SOME_SERVICE_TOKEN: "t", OPENAI_API_KEY: "k", DEPLOY_KEY: "k" };
    const r = await run({ graph: "stub", args: ["env"], repo: w.repo.path, out: w.out, env: { ...process.env, ...secrets } });
    expect(r.code).toBe(2);
    const line = r.errors.join("\n").match(/env=([A-Za-z0-9_,]*)/);
    expect(line).not.toBeNull();
    const names = line![1]!.split(",");
    for (const name of Object.keys(secrets)) expect(names).not.toContain(name);
    expect(names).toEqual(expect.arrayContaining(["PATH", "HOME", "GRAPHLOOM_PLUGIN_CWD"]));
  }, 60_000);

  it("hands the hook what the CLI read: the arguments verbatim, the remotes, HEAD and the profile", async () => {
    const w = await world();
    await stubBundle(w.out, "stub");
    await mkdir(path.join(w.out, "profiles"), { recursive: true });
    await writeFile(path.join(w.out, "profiles", "p.json"), '{"name":"p"}');
    const r = await run({ graph: "stub", args: ["echo", "--base", "dev", "--review"], repo: w.repo.path, out: w.out, profile: "p" });
    expect(r.code).toBe(0);
    const task = await readFile(path.join(w.out, "echo", "task.yaml"), "utf8");
    const { parseTaskYaml } = await import("@graphloom/controller");
    const input = JSON.parse(parseTaskYaml(task).request) as { args: string[]; repo: { remotes: Array<{ name: string; url: string }>; head: string }; profile: unknown; options: unknown };
    expect(input.args).toEqual(["echo", "--base", "dev", "--review"]);
    expect(input.repo.head).toBe(await w.repo.git("rev-parse", "HEAD"));
    expect(input.repo.remotes).toEqual([{ name: "origin", url: w.url }]);
    expect(input.profile).toEqual({ name: "p" });
    expect(input.options).toEqual({ dryRun: false });
    expect(task).toContain("config: profile.json");
    expect(await realpath(path.join(w.out, "echo", "profile.json"))).toBe(await realpath(path.join(w.out, "profiles", "p.json")));
  }, 60_000);

  it("resolves a graph only under --out/plugins, and a profile by path or name", async () => {
    const w = await world();
    await stubBundle(w.out, "stub");
    expect((await run({ graph: "../stub", args: ["echo"], repo: w.repo.path, out: w.out })).code).toBe(2);
    expect((await run({ graph: "missing", args: ["echo"], repo: w.repo.path, out: w.out })).errors.join("\n")).toMatch(/no graph bundle missing/);
    expect((await run({ graph: "stub", args: ["echo"], repo: w.repo.path, out: w.out, profile: "nope" })).errors.join("\n")).toMatch(/profile nope was not found/);
    expect((await run({ graph: "stub", args: ["echo"], repo: w.repo.path, out: w.out, profile: "../x.json" })).errors.join("\n")).toMatch(/was not found/);
    await writeFile(path.join(w.dir, "prof.json"), '{"name":"by-path"}');
    const byPath = await run({ graph: "stub", args: ["echo"], repo: w.repo.path, out: w.out, profile: path.join(w.dir, "prof.json") });
    expect(byPath.code).toBe(0);
    // A symlinked directory that leaves --out is refused.
    await symlink(w.dir, path.join(w.out, "echo2"));
    await rm(path.join(w.out, "echo"), { recursive: true, force: true });
    const escape = JSON.stringify({ summary: "x", steps: [{ kind: "writeTask", path: "echo2/task.yaml", fields: { request: "x" } }] });
    const escaped = await run({ graph: "stub", args: ["plan", escape], repo: w.repo.path, out: w.out });
    expect(escaped.code).toBe(2);
    expect(escaped.errors.join("\n")).toMatch(/leaves --out/);
    expect(await lstat(path.join(w.dir, "task.yaml")).catch(() => undefined)).toBeUndefined();
  }, 60_000);
});

describe("graphloom task new: argument parsing", () => {
  it("takes its own flags and leaves the plugin's arguments verbatim, `--` ends the CLI's", () => {
    const parsed = parseTaskNewArgs(["pr-review", "a/b#1", "--base", "dev", "--repo", "r", "--profile=p", "--dry-run", "--review", "--", "--force", "--out"]);
    expect(parsed.error).toBeUndefined();
    expect(parsed.options).toMatchObject({ graph: "pr-review", repo: "r", profile: "p", dryRun: true, args: ["a/b#1", "--base", "dev", "--review", "--force", "--out"] });
    expect(parsed.options.force).toBeUndefined();
    expect(parseTaskNewArgs([]).error).toMatch(/graph id/);
    expect(parseTaskNewArgs(["g", "--out"]).error).toMatch(/--out needs a value/);
  });
});

describe("pr-review: graphloom task new, end to end against a fixture remote", () => {
  const profile = { name: "widgets", project: "acme/widgets", environment: { checks: [] } };

  async function prWorld(): Promise<World & { profilePath: string }> {
    const w = await worldWithMain();
    await mkdir(path.join(w.out, "plugins"), { recursive: true });
    await symlink(exampleBundle("pr-review"), path.join(w.out, "plugins", "pr-review"));
    const profilePath = path.join(w.out, "profiles", "widgets.json");
    await mkdir(path.dirname(profilePath), { recursive: true });
    await writeFile(profilePath, JSON.stringify(profile));
    return { ...w, profilePath };
  }

  it("fetches the pull request's head and base, pins heads/<sha>, writes the task with base and the request, and the task passes check", async () => {
    const w = await prWorld();
    const r = await run({ graph: "pr-review", args: ["acme/widgets#7"], repo: w.repo.path, out: w.out, profile: "widgets" });
    expect(r.errors).toEqual([]);
    expect(r.code).toBe(0);
    const R = "refs/graphloom/pr-review/acme/widgets/7";
    expect(await w.repo.git("rev-parse", `${R}/head`)).toBe(w.head);
    expect(await w.repo.git("rev-parse", `${R}/base`)).toBe(w.base);
    expect(await w.repo.git("rev-parse", `${R}/heads/${w.head}`)).toBe(w.head);
    const taskPath = path.join(w.out, "reviews", "widgets-7", "task.yaml");
    const task = await readFile(taskPath, "utf8");
    expect(task).toContain("graph: pr-review");
    expect(task).toContain(`base: ${w.base}`);
    expect(task).toContain(`request: "Review on acme/widgets#7 at ${w.head}."`);
    expect(task).toContain("config: profile.json");
    expect(r.lines[0]).toBe("plan: review of acme/widgets#7 against main");
    const checked = await check(taskPath);
    expect(checked.problems).toEqual([]);
    // A rerun without --force refuses; the pinned head is created once.
    expect((await run({ graph: "pr-review", args: ["acme/widgets#7"], repo: w.repo.path, out: w.out, profile: "widgets" })).code).toBe(2);
    expect((await run({ graph: "pr-review", args: ["https://github.com/acme/widgets/pull/7"], repo: w.repo.path, out: w.out, profile: "widgets", force: true })).code).toBe(0);
    expect(await w.repo.git("rev-parse", `${R}/heads/${w.head}`)).toBe(w.head);
  }, 120_000);

  it("--base names another branch and --review is accepted (every run reviews); a wrong project, a missing profile and a malformed argument are refused", async () => {
    const w = await prWorld();
    await execFileAsync("git", ["update-ref", "refs/heads/release", w.base], { cwd: w.bare });
    const r = await run({ graph: "pr-review", args: ["acme/widgets#7", "--base", "release", "--review"], repo: w.repo.path, out: w.out, profile: "widgets" });
    expect(r.code).toBe(0);
    expect(r.lines[0]).toBe("plan: review of acme/widgets#7 against release");
    expect(await readFile(path.join(w.out, "reviews", "widgets-7", "task.yaml"), "utf8")).toContain(`request: "Review on acme/widgets#7 at ${w.head}."`);
    const refused = async (args: string[], extra: Partial<TaskNewOptions> = { profile: "widgets" }) => run({ graph: "pr-review", args, repo: w.repo.path, out: w.out, ...extra });
    expect((await refused(["other/thing#7"])).errors.join("\n")).toMatch(/not this profile's project \(acme\/widgets\)/);
    expect((await refused(["acme/widgets#7"], {})).errors.join("\n")).toMatch(/needs a task config/);
    expect((await refused(["acme/widgets"])).errors.join("\n")).toMatch(/not a pull request/);
    expect((await refused(["acme/widgets#0"])).errors.join("\n")).toMatch(/not a pull request/);
    expect((await refused([])).errors.join("\n")).toMatch(/exactly one pull request/);
    expect((await refused(["acme/widgets#7", "--bogus"])).errors.join("\n")).toMatch(/unknown argument/);
    expect((await refused(["acme/widgets#7", "--base", "a..b"])).errors.join("\n")).toMatch(/not a branch name/);
  }, 120_000);

  it("--no-report writes the request suffix the validators read (pr-review 1.x); --all-questions is refused, naming pr-design-review", async () => {
    const w = await prWorld();
    const r = await run({ graph: "pr-review", args: ["acme/widgets#7", "--no-report"], repo: w.repo.path, out: w.out, profile: "widgets" });
    expect(r.errors).toEqual([]);
    expect(r.code).toBe(0);
    const taskPath = path.join(w.out, "reviews", "widgets-7", "task.yaml");
    expect(await readFile(taskPath, "utf8")).toContain(`request: "Review on acme/widgets#7 at ${w.head}, without a report."`);
    expect((await check(taskPath)).problems).toEqual([]);
    const refused = await run({ graph: "pr-review", args: ["acme/widgets#7", "--all-questions"], repo: w.repo.path, out: w.out, profile: "widgets", force: true });
    expect(refused.code).toBe(2);
    expect(refused.errors.join("\n")).toMatch(/pr-design-review/);
  }, 120_000);
});

describe("pr-design-review: graphloom task new, end to end against a fixture remote", () => {
  const profile = { name: "widgets", project: "acme/widgets", environment: { checks: [] } };

  it("writes refs only under refs/graphloom/pr-design-review/ and the task in its own -design directory; the task passes check", async () => {
    const w = await worldWithMain();
    await mkdir(path.join(w.out, "plugins"), { recursive: true });
    await symlink(exampleBundle("pr-design-review"), path.join(w.out, "plugins", "pr-design-review"));
    await mkdir(path.join(w.out, "profiles"), { recursive: true });
    await writeFile(path.join(w.out, "profiles", "widgets.json"), JSON.stringify(profile));
    const before = (await w.repo.git("for-each-ref", "--format=%(refname)")).split("\n").filter(Boolean);
    const r = await run({ graph: "pr-design-review", args: ["acme/widgets#7", "--all-questions"], repo: w.repo.path, out: w.out, profile: "widgets" });
    expect(r.errors).toEqual([]);
    expect(r.code).toBe(0);
    const R = "refs/graphloom/pr-design-review/acme/widgets/7";
    const added = (await w.repo.git("for-each-ref", "--format=%(refname)")).split("\n").filter((ref) => ref !== "" && !before.includes(ref));
    expect(added.sort()).toEqual([`${R}/base`, `${R}/head`, `${R}/heads/${w.head}`]);
    const taskPath = path.join(w.out, "reviews", "widgets-7-design", "task.yaml");
    const task = await readFile(taskPath, "utf8");
    expect(task).toContain("graph: pr-design-review");
    expect(task).toContain(`request: "Design review on acme/widgets#7 at ${w.head}, asking every question."`);
    expect(r.lines[0]).toBe("plan: design review of acme/widgets#7 against main, asking every question even if the change is judged unnecessary");
    expect((await check(taskPath)).problems).toEqual([]);
    const refused = await run({ graph: "pr-design-review", args: ["acme/widgets#7", "--no-report"], repo: w.repo.path, out: w.out, profile: "widgets", force: true });
    expect(refused.errors.join("\n")).toMatch(/--no-report is not an option of pr-design-review/);
  }, 120_000);
});

describe("graphloom task new: a fetch from a private GitHub repository reads with the runner config's read token", () => {
  const TOKEN = "ghp_secretReadToken0123456789";
  const BASIC = Buffer.from(`x-access-token:${TOKEN}`).toString("base64");
  const TOKEN_ENV = "GL_TEST_READ_TOKEN";

  it("recognises exactly https://github.com/<owner>/<repo>[.git][/] as GitHub's", () => {
    for (const url of ["https://github.com/acme/widgets", "https://github.com/acme/widgets.git", "https://github.com/acme/widgets/", "https://GitHub.com/acme/my_repo.js.git"]) {
      expect(githubFetchTarget(url), url).toMatchObject({ owner: "acme", url });
    }
    expect(githubFetchTarget("https://github.com/acme/widgets.git")).toEqual({ owner: "acme", repo: "widgets", url: "https://github.com/acme/widgets.git" });
    for (const url of [
      "http://github.com/acme/widgets", "ssh://git@github.com/acme/widgets", "git@github.com:acme/widgets.git",
      "https://x-access-token:t@github.com/acme/widgets", "https://user@github.com/acme/widgets", "https://github.com@evil.example/acme/widgets",
      "https://github.com.evil.example/acme/widgets", "https://gist.github.com/acme/widgets", "https://api.github.com/acme/widgets",
      "https://github.com:8443/acme/widgets", "https://github.com/acme/widgets?x=1", "https://github.com/acme/widgets#x",
      "https://github.com/acme/widgets/extra", "https://github.com/acme", "https://github.com/../widgets", "https://github.com/acme/%2e%2e",
      "https://localhost:1234/acme/widgets.git", "origin",
    ]) expect(githubFetchTarget(url), url).toBeUndefined();
    // A test origin is matched the same way, port included.
    expect(githubFetchTarget("https://localhost:1234/acme/widgets.git", "https://localhost:1234")).toMatchObject({ owner: "acme", repo: "widgets" });
    expect(githubFetchTarget("https://localhost:1235/acme/widgets.git", "https://localhost:1234")).toBeUndefined();
  });

  it("composes the header for the remote's URL alone, through GIT_CONFIG_* and never as an argument", () => {
    const auth = githubFetchAuth(githubFetchTarget("https://github.com/acme/widgets.git")!, TOKEN);
    expect(auth.env).toEqual({
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.https://github.com/acme/widgets.git.extraheader",
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${BASIC}`,
    });
    expect(Buffer.from(auth.env.GIT_CONFIG_VALUE_0!.split(" ").at(-1)!, "base64").toString()).toBe(`x-access-token:${TOKEN}`);
    expect(auth.secrets).toEqual([TOKEN, BASIC]);
  });

  it("takes the token from the runner config's github.tokenEnv, only when it is set and the config's GitHub is github.com", () => {
    const env = { [TOKEN_ENV]: TOKEN };
    expect(githubReadToken(undefined, env)).toEqual({});
    expect(githubReadToken({ harness: "codex", allowUnrestricted: true }, env)).toEqual({});
    expect(githubReadToken({ harness: "codex", allowUnrestricted: true, github: { tokenEnv: TOKEN_ENV } }, env)).toEqual({ name: TOKEN_ENV, token: TOKEN });
    expect(githubReadToken({ harness: "codex", allowUnrestricted: true, github: { tokenEnv: TOKEN_ENV } }, {})).toEqual({ name: TOKEN_ENV });
    expect(githubReadToken({ harness: "codex", allowUnrestricted: true, github: { tokenEnv: TOKEN_ENV } }, { [TOKEN_ENV]: "" })).toEqual({ name: TOKEN_ENV });
    // The write token is never the fetch's.
    expect(githubReadToken({ harness: "codex", allowUnrestricted: true, github: { writeTokenEnv: TOKEN_ENV } }, env)).toEqual({});
    expect(githubReadToken({ harness: "codex", allowUnrestricted: true, github: { tokenEnv: TOKEN_ENV, baseUrl: "https://api.github.com/" } }, env)).toEqual({ name: TOKEN_ENV, token: TOKEN });
    expect(githubReadToken({ harness: "codex", allowUnrestricted: true, github: { tokenEnv: TOKEN_ENV, baseUrl: "https://ghe.example/api/v3" } }, env)).toEqual({ name: TOKEN_ENV });
  });

  it("says what to do about an authentication failure, and nothing about any other", () => {
    const target = githubFetchTarget("https://github.com/acme/widgets.git")!;
    const denied = "remote: Repository not found. fatal: Authentication failed for 'https://github.com/acme/widgets.git/'";
    expect(githubFetchHint(target, {}, denied)).toMatch(/if acme\/widgets is private, set the runner config's read token: name a variable in its github\.tokenEnv/);
    expect(githubFetchHint(target, { name: TOKEN_ENV }, denied)).toMatch(new RegExp(`export ${TOKEN_ENV}=<token>`));
    expect(githubFetchHint(target, { name: TOKEN_ENV, token: TOKEN }, denied)).toMatch(new RegExp(`sent the read token in ${TOKEN_ENV}.*can read acme/widgets`));
    expect(githubFetchHint(target, { name: TOKEN_ENV, token: TOKEN }, denied)).not.toContain(TOKEN);
    expect(githubFetchHint(target, {}, "fatal: couldn't find remote ref refs/heads/nope")).toBe("");
  });

  interface Private {
    w: { dir: string; out: string; repo: GitRepo; head: string; base: string };
    server: Awaited<ReturnType<typeof startHttpsGit>>;
    origin: string;
    url: string;
    tokenConfig: string;
  }

  /** A clone whose origin is a private acme/widgets on a local https server that serves only `AUTHORIZATION: basic <x-access-token:TOKEN>`. */
  async function privateWorld(): Promise<Private> {
    const dir = await scope.tempDir("gl-tasknew-private-");
    const serve = path.join(dir, "serve");
    await mkdir(path.join(serve, "acme"), { recursive: true });
    const upstream = await createGitRepo(path.join(dir, "upstream"), { files: { "a.txt": "one\n" } });
    const base = await upstream.git("rev-parse", "HEAD");
    await upstream.git("checkout", "-q", "-b", "feature");
    await upstream.write({ "b.txt": "two\n" });
    await upstream.commit("feature");
    const head = await upstream.git("rev-parse", "HEAD");
    const bare = path.join(serve, "acme", "widgets.git");
    await execFileAsync("git", ["clone", "-q", "--bare", upstream.path, bare]);
    await execFileAsync("git", ["update-ref", "refs/pull/7/head", head], { cwd: bare });
    await execFileAsync("git", ["update-ref", "refs/heads/main", base], { cwd: bare });
    const server = await startHttpsGit(scope, serve, { authorization: `basic ${BASIC}` });
    const url = server.url("acme/widgets.git");
    const repo = await createGitRepo(path.join(dir, "clone"), { files: { "a.txt": "one\n" } });
    await repo.git("remote", "add", "origin", url);
    await repo.git("config", "http.sslCAInfo", server.caFile);
    const out = path.join(dir, "ws");
    await mkdir(out, { recursive: true });
    await stubBundle(out, "stub");
    const tokenConfig = path.join(dir, "runner.json");
    await writeFile(tokenConfig, JSON.stringify({ harness: "codex", allowUnrestricted: true, github: { tokenEnv: TOKEN_ENV } }));
    return { w: { dir, out, repo, head, base }, server, origin: new URL(url).origin, url, tokenConfig };
  }

  const plan = (remote: string) => JSON.stringify({
    summary: "private plan",
    steps: [
      { kind: "fetch", remote, refspec: "refs/pull/7/head", intoRef: `${NS}/7/head` },
      { kind: "fetch", remote, refspec: "refs/heads/main", intoRef: `${NS}/7/base` },
      { kind: "resolve", name: "headSha", revParse: `${NS}/7/head` },
      { kind: "writeTask", path: "t/task.yaml", fields: { request: "Review at ${headSha}." } },
    ],
  });

  /** Nothing the CLI printed holds the token, raw or encoded. */
  const clean = (r: { lines: string[]; errors: string[] }): void => {
    const all = [...r.lines, ...r.errors].join("\n");
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain(BASIC);
  };

  it("fetches a private repository with the token, sent as the header to that repository only, and never prints or writes it", async () => {
    const p = await privateWorld();
    // A git on PATH that records each command's argv and its GIT_CONFIG_* environment, then runs the real git.
    const bin = path.join(p.w.dir, "bin");
    await mkdir(bin);
    const log = path.join(p.w.dir, "git.log");
    const realGit = (await execFileAsync("sh", ["-c", "command -v git"])).stdout.trim();
    await writeFile(path.join(bin, "git"), `#!/bin/sh\necho "ARGV $*" >> ${log}\nenv | grep '^GIT_CONFIG_' | sort >> ${log}\nexec ${realGit} "$@"\n`);
    await chmod(path.join(bin, "git"), 0o755);
    const env = testEnv({ GRAPHLOOM_RUNNER_CONFIG: p.tokenConfig, [TOKEN_ENV]: TOKEN, PATH: `${bin}:${process.env.PATH}` });

    const dry = await run({ graph: "stub", args: ["plan", plan("origin")], repo: p.w.repo.path, out: p.w.out, env, githubOrigin: p.origin, dryRun: true });
    expect(dry.code).toBe(0);
    clean(dry);
    expect(p.server.requests).toEqual([]);

    const r = await run({ graph: "stub", args: ["plan", plan("origin")], repo: p.w.repo.path, out: p.w.out, env, githubOrigin: p.origin });
    expect(r.errors).toEqual([]);
    expect(r.code).toBe(0);
    clean(r);
    expect(await p.w.repo.git("rev-parse", `${NS}/7/head`)).toBe(p.w.head);
    expect(await p.w.repo.git("rev-parse", `${NS}/7/base`)).toBe(p.w.base);
    // Every request the server saw carried the header.
    expect(p.server.requests.length).toBeGreaterThan(0);
    for (const request of p.server.requests) expect(request.authorization).toBe(`basic ${BASIC}`);
    // The token is in no argument, and in the environment of the two fetches alone, keyed to the remote's URL.
    const entries = (await readFile(log, "utf8")).split("ARGV ").filter((e) => e.trim() !== "");
    const isFetch = (argv: string): boolean => / fetch /.test(` ${argv} `);
    expect(entries.filter((e) => isFetch(e.split("\n")[0]!))).toHaveLength(2);
    for (const entry of entries) {
      const [argv, ...envLines] = entry.trim().split("\n");
      expect(argv).not.toContain(TOKEN);
      expect(argv).not.toContain(BASIC);
      const configured = envLines.filter((l) => /^GIT_CONFIG_(COUNT|KEY_|VALUE_)/.test(l));
      if (isFetch(argv!)) {
        expect(configured).toEqual(["GIT_CONFIG_COUNT=1", `GIT_CONFIG_KEY_0=http.${p.url}.extraheader`, `GIT_CONFIG_VALUE_0=AUTHORIZATION: basic ${BASIC}`]);
      } else {
        expect(configured, argv).toEqual([]);
      }
    }
    // Nothing the run wrote holds it either.
    expect(await readFile(path.join(p.w.out, "t", "task.yaml"), "utf8")).not.toContain(TOKEN);
    expect(await readFile(path.join(p.w.repo.path, ".git", "config"), "utf8")).not.toContain(BASIC);
  }, 120_000);

  it("without a token the failure says to set the runner config's read token; a wrong token is named but never shown", async () => {
    const p = await privateWorld();
    const noName = await run({ graph: "stub", args: ["plan", plan("origin")], repo: p.w.repo.path, out: p.w.out, githubOrigin: p.origin });
    expect(noName.code).toBe(1);
    expect(noName.errors.join("\n")).toMatch(/step 1 \(fetch\) failed.*if acme\/widgets is private, set the runner config's read token: name a variable in its github\.tokenEnv/);
    for (const request of p.server.requests) expect(request.authorization).toBeUndefined();

    const unset = await run({ graph: "stub", args: ["plan", plan("origin")], repo: p.w.repo.path, out: p.w.out, githubOrigin: p.origin, env: testEnv({ GRAPHLOOM_RUNNER_CONFIG: p.tokenConfig }) });
    expect(unset.code).toBe(1);
    expect(unset.errors.join("\n")).toContain(`set the runner config's read token: export ${TOKEN_ENV}=<token>`);

    const wrong = "ghp_wrongToken987654321";
    const bad = await run({ graph: "stub", args: ["plan", plan("origin")], repo: p.w.repo.path, out: p.w.out, githubOrigin: p.origin, env: testEnv({ GRAPHLOOM_RUNNER_CONFIG: p.tokenConfig, [TOKEN_ENV]: wrong }) });
    expect(bad.code).toBe(1);
    const said = bad.errors.join("\n");
    expect(said).toContain(`the fetch sent the read token in ${TOKEN_ENV}`);
    expect(said).not.toContain(wrong);
    expect(said).not.toContain(Buffer.from(`x-access-token:${wrong}`).toString("base64"));
    expect(await stat(path.join(p.w.out, "t", "task.yaml")).catch(() => undefined)).toBeUndefined();
  }, 120_000);

  it("no other host gets the header: not a remote outside GitHub's origin, nor a GitHub URL the repository rewrites elsewhere", async () => {
    const p = await privateWorld();
    const env = testEnv({ GRAPHLOOM_RUNNER_CONFIG: p.tokenConfig, [TOKEN_ENV]: TOKEN });
    // GitHub is github.com (the default origin): the local server is another host, so its fetch carries no token.
    const other = await run({ graph: "stub", args: ["plan", plan("origin")], repo: p.w.repo.path, out: p.w.out, env });
    expect(other.code).toBe(1);
    expect(other.errors.join("\n")).not.toMatch(/read token/);
    clean(other);
    // A literal GitHub URL the clone's own config rewrites to the local server: the header is keyed to github.com, which git never contacts.
    await p.w.repo.git("config", `url.${p.url}.insteadOf`, "https://github.com/acme/widgets.git");
    const rewritten = await run({ graph: "stub", args: ["plan", plan("https://github.com/acme/widgets.git")], repo: p.w.repo.path, out: p.w.out, env });
    expect(rewritten.code).toBe(1);
    clean(rewritten);
    expect(p.server.requests.length).toBeGreaterThan(0);
    for (const request of p.server.requests) expect(request.authorization).toBeUndefined();
  }, 120_000);

  it("a public GitHub repository keeps working with no runner config and no token", async () => {
    const w = await worldWithMain();
    await stubBundle(w.out, "stub");
    // The literal GitHub URL (the fixture's clone rewrites it to its public server) makes the CLI look for a runner config, and there is none.
    const literal = fetchPlan(w).replaceAll('"remote":"origin"', '"remote":"https://github.com/acme/widgets.git"');
    expect(literal).toContain("https://github.com/acme/widgets.git");
    const r = await run({ graph: "stub", args: ["plan", literal], repo: w.repo.path, out: w.out, env: testEnv({ GRAPHLOOM_RUNNER_CONFIG: undefined, HOME: w.dir }) });
    expect(r.errors).toEqual([]);
    expect(r.code).toBe(0);
    expect(await w.repo.git("rev-parse", `${NS}/7/head`)).toBe(w.head);
  }, 60_000);
});
