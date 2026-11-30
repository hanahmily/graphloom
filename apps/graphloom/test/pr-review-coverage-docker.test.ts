// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * pr-review's measured coverage under real Docker (design-pr-review-graph.md §12.2, §18 P1): the plugin's own
 * coverage state machine drives the real command executor and the real docker confinement, against a Go module
 * and a vitest project built as temporary fixtures. Skipped (with a warning) where Docker, an image, the Go
 * toolchain or npm is missing; nothing here pulls on its own initiative except test setup, which pulls the pinned
 * images once, as a run's Fetch does.
 *
 * With GRAPHLOOM_REQUIRE_DOCKER_TESTS=1 (set by CI) nothing is skipped: each of those conditions fails the file with
 * the message the skip would have warned. The offline Go module and npm caches are never a reason to skip: a fixture
 * they cannot build fails, naming what is missing (for npm, every package of the fixture's lockfile the container's
 * platform installs, native bindings included) and the fix, scripts/ci/warm-coverage-caches.sh, which CI runs first.
 */
import { spawnSync } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createBuiltinExecutorRunner, type JobContext, type Runner } from "@graphloom/runner";
import { commandBinding, commandExecutorPackage } from "@graphloom/executor-command";
import type { EvidenceRecord, JobSpec } from "@graphloom/sdk";
import { exampleBundle, repoRoot } from "@graphloom/testkit";
import { buildOnce } from "./build-once.js";
import { imageNpmPlatform, offlineLockfile, WARM_FIX, type NpmPlatform } from "./npm-offline-cache.js";

const bundle = exampleBundle("pr-review");

/** The plugin's built modules, as far as this test uses them. */
interface Plugin {
  coverage: { coverageState(input: Record<string, unknown>): unknown; DEFAULT_TS_IMAGE: string };
  graph: { coverageJob(plan: unknown, root: string): JobSpec; sandboxProbeJob(stageId: string, commands: unknown): JobSpec };
  profile: { parseProfile(config: unknown): unknown };
  banyandb: Record<string, unknown>;
  reproplan: { reproPlanFor(evidence: EvidenceRecord[], profile: unknown, path: string): Record<string, unknown>; reproJob(stageId: string, evidence: EvidenceRecord[], profile: unknown, run: unknown, root: string): JobSpec | { problem: string } };
  repro: { judgeRun(finding: { id: string; path: string }, repro: unknown, language: string, run: unknown, spec: string, image: string | undefined): { state: string; reason?: string; record?: Record<string, unknown> }; reproSpec(run: unknown): string; parseReproReport(text: string): Record<string, unknown> };
  review: { reproRunOf(finding: string, plan: unknown, repro: unknown, config: unknown): unknown };
}
let plugin: Plugin;
let tmp: string;
let runner: Runner;
let runs = 0;
const runId = `covtest-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

function dockerUp(): boolean {
  const info = spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], { encoding: "utf8", timeout: 30_000 });
  return info.error === undefined && info.status === 0;
}
/** Setup is the one place an image is pulled; a job never pulls. */
function haveImage(image: string): boolean {
  if (spawnSync("docker", ["image", "inspect", image], { stdio: "ignore" }).status === 0) return true;
  return spawnSync("docker", ["pull", image], { stdio: "ignore", timeout: 600_000 }).status === 0;
}

/** CI sets this: a prerequisite that is missing then fails the file instead of skipping its tests. */
const required = process.env.GRAPHLOOM_REQUIRE_DOCKER_TESTS === "1";
/** A skip that must not happen: fail with the message when required, warn with it otherwise. */
function skipOrFail(message: string): void {
  if (required) throw new Error(`${message} (GRAPHLOOM_REQUIRE_DOCKER_TESTS=1: this test must run, not skip)`);
  console.warn(message);
}
const dockerFound = dockerUp();
const goFound = spawnSync("go", ["version"], { encoding: "utf8" }).status === 0;
const npmFound = spawnSync("npm", ["--version"], { encoding: "utf8" }).status === 0;
// When required, the tests are never skipped by these; the setup below fails them with the reason instead.
const hasDocker = required || dockerFound;
const hasGo = required || goFound;
const hasNpm = required || npmFound;
let goImage: string | undefined;
let tsImage: string | undefined;
let goReady = false;
let tsReady = false;

beforeAll(async () => {
  await buildOnce("@graphloom/plugin-pr-review");
  const load = async <T>(rel: string): Promise<T> => (await import(pathToFileURL(path.join(bundle, "dist", rel)).href)) as T;
  const [coverage, graph, profile, reproplan, repro, review] = await Promise.all([load<Plugin["coverage"]>("kit/coverage.js"), load<Plugin["graph"]>("graph.js"), load<Plugin["profile"]>("kit/profile.js"), load<Plugin["reproplan"]>("reproplan.js"), load<Plugin["repro"]>("repro.js"), load<Plugin["review"]>("review.js")]);
  const banyandb = JSON.parse(await readFile(path.join(bundle, "profiles", "banyandb.json"), "utf8")) as Record<string, unknown>;
  plugin = { coverage, graph, profile, banyandb, reproplan, repro, review };
  tmp = await mkdtemp(path.join(os.tmpdir(), "gl-cover-docker-"));
  runner = createBuiltinExecutorRunner({
    packages: [{ manifest: commandExecutorPackage, ...commandBinding() }],
    fallback: { runJob: async () => { throw new Error("not served"); } },
    stopGraceMs: 3_000,
  });
  if (required && !dockerFound) skipOrFail("pr-review coverage docker tests skipped: Docker is not available");
  if (required && !goFound) skipOrFail("pr-review coverage docker tests: go skipped (no Go toolchain or image)");
  if (required && !npmFound) skipOrFail("pr-review coverage docker tests: typescript skipped (no npm or image)");
  if (dockerFound) {
    const missing = (name: string, image: string): void => skipOrFail(`pr-review coverage docker tests: ${name} skipped (image ${image} could not be pulled)`);
    goImage = (banyandb.metrics as { sandbox: { go: { image: string } } }).sandbox.go.image;
    tsImage = coverage.DEFAULT_TS_IMAGE;
    goReady = goFound && haveImage(goImage);
    if (goFound && !goReady) missing("go", goImage);
    tsReady = npmFound && haveImage(tsImage);
    if (npmFound && !tsReady) missing("typescript", tsImage);
  }
  if (!dockerFound) console.warn("pr-review coverage docker tests skipped: Docker is not available");
  else if (!goReady || !tsReady) console.warn(`pr-review coverage docker tests: go ${goReady ? "ready" : "skipped (no Go toolchain or image)"}, typescript ${tsReady ? "ready" : "skipped (no npm or image)"}`);
}, 900_000);

afterAll(async () => {
  spawnSync("sh", ["-c", `docker ps -aq --filter label=graphloom.run=${runId} | xargs -r docker rm -f`], { stdio: "ignore" });
  if (tmp !== undefined) await rm(tmp, { recursive: true, force: true });
  // The fixtures' installed node_modules make the removal slow on a busy disk.
}, 120_000);

// ---------------------------------------------------------------- the pull request's evidence, as the graph's loop gathers it

let n = 0;
const asRecord = (item: { kind: string; payload?: unknown }): EvidenceRecord => ({ ref: `e${(n += 1)}`, kind: item.kind as EvidenceRecord["kind"], candidateDigest: "d1", payload: item.payload } as EvidenceRecord);

function ctxFor(work: string, scratch: string): JobContext {
  runs += 1;
  return { runId, operationId: `op-${runs}`, generation: 1, worktreePath: work, artifactDir: path.join(tmp, "artifacts"), scratchDir: scratch };
}

interface Measured {
  /** The state the loop ended in. */
  state: { state: string; outcomes?: Map<string, { reason: string } | { source: string; covered: number; total: number }>; facts?: { runs: Array<{ language: string; ran: boolean; exit?: number; reason?: string; tests: string[]; changed: string[] }> } };
  evidence: EvidenceRecord[];
  /** Jobs the loop sent to the runner, by instruction. */
  jobs: JobSpec[];
}

/**
 * The loop of `measureAndWrite` for coverage, against a real checkout directory: the probe, observed files, and the
 * coverage job, until the state is done. The checkout of the controller is a disposable copy; here it is `work`.
 */
async function measure(input: { work: string; scratch: string; records: unknown[]; index: Map<string, unknown>; files: Array<{ path: string; language: "go" | "typescript" }>; profile: unknown; env?: Record<string, string> }): Promise<Measured> {
  const diff = asRecord({ kind: "command", payload: { command: { id: "metrics-diff", argv: [], exitCode: 0, stdoutTail: "", stderrTail: "" } } });
  const evidence: EvidenceRecord[] = [diff];
  const jobs: JobSpec[] = [];
  const saved = { ...process.env };
  Object.assign(process.env, input.env ?? {});
  try {
    for (let step = 0; step < 12; step += 1) {
      const state = plugin.coverage.coverageState({ evidence, records: input.records as never, index: input.index as never, files: input.files, profile: input.profile as never, afterRef: diff.ref }) as Measured["state"] & { commands?: Array<{ id: string; argv: string[] }>; paths?: string[]; plan?: unknown };
      if (state.state === "done" || state.state === "failed") return { state, evidence, jobs };
      let job: JobSpec;
      if (state.state === "observe") {
        for (const p of state.paths!) {
          const bytes = await readFile(path.join(input.work, p), "utf8").catch(() => undefined);
          evidence.push(asRecord({ kind: "file", payload: { path: p, bytes: bytes ?? "" } }));
          if (bytes === undefined) evidence[evidence.length - 1]!.fingerprint = "missing";
        }
        continue;
      }
      if (state.state === "probe") job = plugin.graph.sandboxProbeJob("fetch", state.commands as never);
      else {
        const { checkout: _checkout, ...sandboxed } = plugin.graph.coverageJob(state.plan as never, bundle);
        void _checkout;
        job = sandboxed;
      }
      jobs.push(job);
      const result = await runner.runJob(job, ctxFor(input.work, input.scratch));
      if (result.status !== "ok") {
        evidence.push(asRecord({ kind: "other", payload: { executorFailure: { summary: result.summary } } }));
        continue;
      }
      for (const item of result.evidence ?? []) evidence.push(asRecord(item));
    }
    throw new Error("the coverage loop did not settle");
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
}

const git = (cwd: string, ...args: string[]): string => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8" }).stdout;

async function write(root: string, files: Record<string, string>): Promise<void> {
  for (const [p, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, p)), { recursive: true });
    await writeFile(path.join(root, p), text);
  }
}

// ---------------------------------------------------------------- Go

const CALC = `package calc

import "github.com/google/uuid"

// Classify names the sign of n.
func Classify(n int) string {
	if n < 0 {
		return "negative"
	}
	if n == 0 {
		return "zero"
	}
	return "positive"
}

// Apply calls f on each item, through a closure.
func Apply(items []int, f func(int) int) []int {
	out := make([]int, 0, len(items))
	add := func(v int) {
		out = append(out, f(v))
	}
	for _, it := range items {
		add(it)
	}
	return out
}

// Unused is never called by a test.
func Unused(n int) int {
	if n > 10 {
		return n * 2
	}
	return n
}

// ID is the nil UUID, from a dependency in the module cache.
func ID() string { return uuid.Nil.String() }
`;

const CALC_TEST = `package calc

import (
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestClassify(t *testing.T) {
	if Classify(-1) != "negative" || Classify(0) != "zero" {
		t.Fatal("wrong")
	}
}

func TestApply(t *testing.T) {
	got := Apply([]int{1, 2}, func(v int) int { return v + 1 })
	if len(got) != 2 || got[1] != 3 {
		t.Fatal("wrong")
	}
	if ID() != "00000000-0000-0000-0000-000000000000" {
		t.Fatal("id")
	}
}

// The sandbox has no network: dialing out must fail.
func TestNetworkIsOff(t *testing.T) {
	c, err := net.DialTimeout("tcp", "1.1.1.1:53", 2*time.Second)
	if err == nil {
		c.Close()
		t.Fatal("the sandbox reached the network")
	}
}

// The module cache is read-only, the build cache writable (in the run's scratch), the root read-only, /tmp and the checkout writable.
func TestMounts(t *testing.T) {
	if err := os.WriteFile(filepath.Join(os.Getenv("GOMODCACHE"), "x"), []byte("x"), 0o600); err == nil {
		t.Fatal("the module cache is writable")
	}
	if err := os.WriteFile("/usr/local/go/x", []byte("x"), 0o600); err == nil {
		t.Fatal("the root filesystem is writable")
	}
	if err := os.WriteFile(filepath.Join(os.Getenv("GOCACHE"), "probe"), []byte("x"), 0o600); err != nil {
		t.Fatalf("the build cache is not writable: %v", err)
	}
	if err := os.WriteFile("/tmp/probe", []byte("x"), 0o600); err != nil {
		t.Fatalf("/tmp is not writable: %v", err)
	}
	if err := os.WriteFile("../../probe", []byte("x"), 0o600); err != nil {
		t.Fatalf("the checkout is not writable: %v", err)
	}
	os.Remove("../../probe")
}
`;

const BAD = `package bad

// Half returns half of n; its test fails.
func Half(n int) int {
	if n%2 == 0 {
		return n / 2
	}
	return n / 2
}
`;

const GO_FILES: Record<string, string> = {
  "go.mod": "module example.com/fx\n\ngo 1.25\n\nrequire github.com/google/uuid v1.2.0\n",
  "pkg/calc/calc.go": CALC,
  "pkg/calc/calc_test.go": CALC_TEST,
  "pkg/bad/bad.go": BAD,
  "pkg/bad/bad_test.go": 'package bad\n\nimport "testing"\n\nfunc TestHalf(t *testing.T) {\n\tif Half(4) != 3 {\n\t\tt.Fatal("a failing test")\n\t}\n}\n',
  "pkg/broken/broken.go": 'package broken\n\nimport "github.com/not/in/the/cache"\n\n// Name needs a module that is not in the cache.\nfunc Name() string { return cache.Name() }\n',
  "pkg/broken/broken_test.go": 'package broken\n\nimport "testing"\n\nfunc TestName(t *testing.T) { _ = Name() }\n',
};

type Fn = [string, number, number];
const GO_INDEX: Record<string, Fn[]> = {
  "pkg/calc/calc.go": [["calc.Classify", 6, 14], ["calc.Apply", 17, 26], ["calc.Apply.func1", 19, 21], ["calc.Unused", 29, 35], ["calc.ID", 37, 37]],
  "pkg/bad/bad.go": [["bad.Half", 4, 9]],
  "pkg/broken/broken.go": [["broken.Name", 6, 6]],
};

const recordsOf = (index: Record<string, Fn[]>): unknown[] =>
  Object.entries(index).flatMap(([p, fns]) => fns.map(([name, startLine, endLine]) => ({ path: p, function: name, startLine, endLine, change: "added", test: false, complexity: 2, decisions: [], nesting: 0, nestingPath: [] })));

function profileWith(over: Record<string, unknown>): unknown {
  return plugin.profile.parseProfile({ ...plugin.banyandb, ...over });
}

describe("measured coverage, Go, under real Docker", () => {
  let work: string;
  let scratch: string;
  let result: Measured;

  beforeAll(async () => {
    if (!goReady) return;
    work = path.join(tmp, "go-work");
    scratch = path.join(tmp, "go-scratch");
    await mkdir(scratch, { recursive: true });
    // go.sum comes from the module cache (offline); `pkg/broken`, which needs a module that is not cached, is added after.
    const { "pkg/broken/broken.go": brokenSource, "pkg/broken/broken_test.go": brokenTest, ...buildable } = GO_FILES;
    await write(work, buildable);
    const tidy = spawnSync("go", ["mod", "tidy"], { cwd: work, encoding: "utf8", env: { ...process.env, GOFLAGS: "-mod=mod", GOPROXY: "off", GOTOOLCHAIN: "local" } });
    if (tidy.status !== 0) {
      goReady = false;
      throw new Error(`pr-review coverage docker tests: the go fixture cannot be built from the Go module cache offline (go mod tidy: ${tidy.stderr.split("\n")[0]}); ${WARM_FIX}`);
    }
    await write(work, { "pkg/broken/broken.go": brokenSource!, "pkg/broken/broken_test.go": brokenTest! });
    git(work, "init", "-q");
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "fixture");
    const profile = profileWith({ metrics: { generated: [], sandbox: { go: { image: goImage, cpus: 2, memory: "2g", pids: 256, tmp: "256m", wallClockMs: 300_000 } } } });
    const files = Object.keys(GO_INDEX).flatMap((p) => [{ path: p, language: "go" as const }, { path: p.replace(/\.go$/, "_test.go"), language: "go" as const }]);
    result = await measure({ work, scratch, records: recordsOf(GO_INDEX), index: new Map(Object.entries(GO_INDEX)), files, profile });
  }, 900_000);

  const key = (p: string, name: string): string => `${p}\u0000${name}\u0000${GO_INDEX[p]!.find((f) => f[0] === name)![1]}`;
  const outcome = (p: string, name: string): unknown => result.state.outcomes!.get(key(p, name));

  it.skipIf(!hasDocker || !hasGo)("checks the image and the module cache first, then runs one Docker job with the plugin's own scripts", () => {
    if (!goReady) return;
    expect(result.state.state).toBe("done");
    expect(result.jobs.map((j) => j.instruction.split(" ").slice(0, 3).join(" "))).toEqual(["Check the Docker", "Measure the changed"]);
    expect(result.jobs[1]!.confinement).toMatchObject({ kind: "docker", image: goImage });
  });

  it.skipIf(!hasDocker || !hasGo)("attributes the coverprofile by line range, the closure apart from its enclosing function, and keeps a failing test's coverage", () => {
    if (!goReady) return;
    expect(outcome("pkg/calc/calc.go", "calc.Classify")).toMatchObject({ source: "measured", covered: 4, total: 5 });
    expect(outcome("pkg/calc/calc.go", "calc.Apply")).toMatchObject({ source: "measured", covered: 5, total: 5 });
    expect(outcome("pkg/calc/calc.go", "calc.Apply.func1")).toMatchObject({ source: "measured", covered: 1, total: 1 });
    expect(outcome("pkg/calc/calc.go", "calc.Unused")).toMatchObject({ source: "measured", covered: 0, total: 3 });
    expect(outcome("pkg/calc/calc.go", "calc.ID")).toMatchObject({ source: "measured", covered: 1, total: 1 });
    // The package whose test fails still reports what ran.
    expect(outcome("pkg/bad/bad.go", "bad.Half")).toMatchObject({ source: "measured", covered: 2, total: 3 });
    expect(result.state.facts!.runs[0]).toMatchObject({ language: "go", ran: true, exit: 1 });
  });

  it.skipIf(!hasDocker || !hasGo)("records a package that does not build offline as not run, naming the package, and only that package", () => {
    if (!goReady) return;
    expect(outcome("pkg/broken/broken.go", "broken.Name")).toEqual({ reason: "package pkg/broken did not build offline" });
  });

  it.skipIf(!hasDocker || !hasGo)("ran with no network, a read-only module cache, a root that cannot be written and a build cache only in the run's scratch: the fixture's own tests assert each, and pass", () => {
    if (!goReady) return;
    const run = result.evidence.map((e) => (e.payload as { command?: { id: string; report?: { text: string } } }).command).find((c) => c?.id === "cover-go")!;
    const tests = run.report!.text.split("\n").filter((l) => l.startsWith("test "));
    // calc's tests include TestNetworkIsOff (a dial out fails) and TestMounts; the package passing means they all held.
    expect(tests.some((l) => /^test ok\s+example\.com\/fx\/pkg\/calc\b/.test(l))).toBe(true);
    expect(tests.some((l) => /^test FAIL\s+example\.com\/fx\/pkg\/bad\b/.test(l))).toBe(true);
  });

  it.skipIf(!hasDocker || !hasGo)("leaves the checkout exactly as it was: no file changed, none added, and the build cache is in the scratch directory only", async () => {
    if (!goReady) return;
    expect(git(work, "status", "--porcelain")).toBe("");
    expect(await readdir(path.join(scratch, "gocache"))).not.toEqual([]);
    expect((await readdir(work)).sort()).toEqual([".git", "go.mod", "go.sum", "pkg"]);
  });

  it.skipIf(!hasDocker || !hasGo)("leaves no container behind", () => {
    if (!goReady) return;
    expect(spawnSync("docker", ["ps", "-aq", "--filter", `label=graphloom.run=${runId}`], { encoding: "utf8" }).stdout.trim()).toBe("");
  });
});

describe("measured coverage, Go, a go.work workspace of two modules, under real Docker", () => {
  it.skipIf(!hasDocker || !hasGo)("attributes the second module's blocks by its own module path, not the workspace's first", async () => {
    if (!goReady) return;
    const work = path.join(tmp, "go-work-space");
    const scratch = path.join(tmp, "go-work-space-scratch");
    await mkdir(scratch, { recursive: true });
    await write(work, {
      "go.work": "go 1.25\n\nuse (\n\t./a\n\t./b\n)\n",
      "a/go.mod": "module example.com/a\n\ngo 1.25\n",
      "a/f.go": "package a\n\nfunc A() int { return 1 }\n",
      "a/f_test.go": 'package a\n\nimport "testing"\n\nfunc TestA(t *testing.T) {\n\tif A() != 1 {\n\t\tt.Fatal("a")\n\t}\n}\n',
      "b/go.mod": "module example.com/b\n\ngo 1.25\n",
      "b/f.go": "package b\n\nfunc B(n int) int {\n\tif n > 0 {\n\t\treturn n\n\t}\n\treturn -n\n}\n",
      "b/f_test.go": 'package b\n\nimport "testing"\n\nfunc TestB(t *testing.T) {\n\tif B(1) != 1 {\n\t\tt.Fatal("b")\n\t}\n}\n',
    });
    const index: Record<string, Fn[]> = { "a/f.go": [["a.A", 3, 3]], "b/f.go": [["b.B", 3, 8]] };
    const files = Object.keys(index).flatMap((p) => [{ path: p, language: "go" as const }, { path: p.replace(/\.go$/, "_test.go"), language: "go" as const }]);
    const m = await measure({ work, scratch, records: recordsOf(index), index: new Map(Object.entries(index)), files, profile: profileWith({ metrics: { generated: [], sandbox: { go: { image: goImage, cpus: 2, memory: "2g", pids: 256, wallClockMs: 300_000 } } } }) });
    expect(m.state.outcomes!.get("a/f.go\u0000a.A\u00003")).toMatchObject({ source: "measured", covered: 1, total: 1 });
    expect(m.state.outcomes!.get("b/f.go\u0000b.B\u00003")).toMatchObject({ source: "measured", covered: 2, total: 3 });
    expect(m.state.facts!.runs[0]).toMatchObject({ ran: true, exit: 0 });
  }, 300_000);
});

describe.skipIf(!hasDocker)("the sandbox is never fallen back from, under real Docker", () => {
  const files = [{ path: "pkg/calc/calc.go", language: "go" as const }];
  const idx = { "pkg/calc/calc.go": GO_INDEX["pkg/calc/calc.go"]! };

  it("records a missing image as not run, with the reason, after trying to pull it by digest, and runs no coverage job", async () => {
    const ghost = `golang@sha256:${"0".repeat(64)}`;
    const m = await measure({ work: tmp, scratch: path.join(tmp, "ghost-scratch"), records: recordsOf(idx), index: new Map(Object.entries(idx)), files, profile: profileWith({ metrics: { generated: [], sandbox: { go: { image: ghost, wallClockMs: 60_000 } } } }) });
    expect(m.state.state).toBe("done");
    expect(m.jobs.map((j) => j.instruction.split(" ").slice(0, 3).join(" "))).toEqual(["Check the Docker"]);
    const reason = (m.state.outcomes!.get(`pkg/calc/calc.go\u0000calc.Classify\u00006`) as { reason: string }).reason;
    expect(reason).toMatch(/^docker unavailable: /);
  }, 300_000);

  it("records an unreachable daemon as not run, with the reason", async () => {
    const m = await measure({ work: tmp, scratch: path.join(tmp, "down-scratch"), records: recordsOf(idx), index: new Map(Object.entries(idx)), files, profile: profileWith({ metrics: { generated: [] , sandbox: { go: { image: `golang@sha256:${"1".repeat(64)}` } } } }), env: { DOCKER_HOST: "unix:///nonexistent/docker.sock" } });
    const reason = (m.state.outcomes!.get(`pkg/calc/calc.go\u0000calc.Classify\u00006`) as { reason: string }).reason;
    expect(reason).toMatch(/^docker unavailable: .*(Cannot connect|nonexistent|daemon)/i);
    expect(m.jobs.map((j) => j.instruction.split(" ").slice(0, 3).join(" "))).toEqual(["Check the Docker"]);
  }, 120_000);

  it("refuses an image that is a tag, at the runner as well as in the profile", async () => {
    const job: JobSpec = {
      stageId: "report",
      kind: "command",
      purpose: "diagnostic",
      readOnly: true,
      instruction: "x",
      input: { commands: [{ id: "x", argv: ["true"] }] },
      confinement: { kind: "docker", image: "golang:1.26", cpus: 1, memory: "256m", pids: 64, tmp: "16m", wallClockMs: 10_000, writable: ["."], readOnly: [], env: {} },
    };
    const outcome = await runner.runJob(job, ctxFor(tmp, path.join(tmp, "tag-scratch"))).then(
      (r) => (r.status === "ok" ? "ran" : r.summary),
      (e: unknown) => String(e),
    );
    expect(outcome).toMatch(/pinned by digest/);
    expect(() => profileWith({ metrics: { sandbox: { go: { image: "golang:1.26" } } } })).toThrow(/pinned by digest/);
  });
});

// ---------------------------------------------------------------- TypeScript

describe("measured coverage, TypeScript, under real Docker", () => {
  let work: string;
  let scratch: string;
  let ok = false;
  let result: Measured;
  let vitestVersion: string;
  /** The platform the sandbox image's `npm ci` installs for, which the npm cache must hold every package of. */
  let platform: NpmPlatform | undefined;
  const MATH = "export function classify(n: number): string {\n  if (n < 0) {\n    return \"negative\";\n  }\n  if (n === 0) {\n    return \"zero\";\n  }\n  return \"positive\";\n}\n\nexport function unused(n: number): number {\n  return n * 2;\n}\n";
  const TEST = "import { expect, it } from \"vitest\";\nimport { classify } from \"./math\";\n\nit(\"classifies\", () => {\n  expect(classify(-1)).toBe(\"negative\");\n  expect(classify(5)).toBe(\"positive\");\n});\n";
  const INDEX: Record<string, Fn[]> = { "src/math.ts": [["src/math.classify", 1, 9], ["src/math.unused", 11, 13]] };
  const files = [{ path: "src/math.ts", language: "typescript" as const }];

  const fixture = async (name: string, packageJson: unknown, lock: boolean, extra: Record<string, string> = {}): Promise<string> => {
    const dir = path.join(tmp, name);
    await write(dir, { "package.json": `${JSON.stringify(packageJson)}\n`, "src/math.ts": MATH, "src/math.test.ts": TEST, ".gitignore": "node_modules\n", ...extra });
    if (lock) offlineLockfile(dir, (platform ??= imageNpmPlatform(tsImage!)));
    git(dir, "init", "-q");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "fixture");
    return dir;
  };

  beforeAll(async () => {
    if (!tsReady) return;
    vitestVersion = (JSON.parse(await readFile(path.join(repoRoot, "node_modules/vitest/package.json"), "utf8")) as { version: string }).version;
    // Fails, naming the missing packages, when the npm cache cannot install the fixture offline in the container.
    work = await fixture("ts-work", { name: "fx", private: true, type: "module", devDependencies: { vitest: vitestVersion, "@vitest/coverage-v8": vitestVersion } }, true);
    ok = true;
    scratch = path.join(tmp, "ts-scratch");
    await mkdir(scratch, { recursive: true });
    const profile = profileWith({ metrics: { generated: [], sandbox: { typescript: { image: tsImage, cpus: 2, memory: "2g", pids: 512, tmp: "512m", wallClockMs: 300_000 } } } });
    result = await measure({ work, scratch, records: recordsOf(INDEX), index: new Map(Object.entries(INDEX)), files, profile });
  }, 900_000);

  const row = (name: string): unknown => result.state.outcomes!.get(`src/math.ts\u0000${name}\u0000${INDEX["src/math.ts"]!.find((f) => f[0] === name)![1]}`);

  it.skipIf(!hasDocker || !hasNpm)("reads the workspace's package.json first, then runs vitest with the repository's own provider, offline, in the sandbox", () => {
    if (!ok) return;
    expect(result.state.state).toBe("done");
    expect(result.jobs.map((j) => j.instruction.split(" ").slice(0, 3).join(" "))).toEqual(["Check the Docker", "Measure the changed"]);
    expect(result.jobs[1]!.confinement).toMatchObject({ kind: "docker", image: tsImage, writable: ["."] });
  });

  it.skipIf(!hasDocker || !hasNpm)("attributes coverage-final.json statements by function line range, with the provider's version", () => {
    if (!ok) return;
    expect(row("src/math.classify")).toMatchObject({ source: "measured", covered: 4, total: 5, unit: "line-statement", provider: `@vitest/coverage-v8@${vitestVersion}` });
    // Vitest 4's v8 provider maps coverage to statements (the AST), not whole lines: classify has five statements, four ran;
    // the one statement of unused, in a body that never ran, is not covered.
    expect(row("src/math.unused")).toMatchObject({ source: "measured", covered: 0, total: 1 });
  });

  it.skipIf(!hasDocker || !hasNpm)("changes no tracked file of the checkout: dependencies land in its ignored node_modules only", () => {
    if (!ok) return;
    expect(git(work, "status", "--porcelain")).toBe("");
    expect(spawnSync("docker", ["ps", "-aq", "--filter", `label=graphloom.run=${runId}`], { encoding: "utf8" }).stdout.trim()).toBe("");
  });

  it.skipIf(!hasDocker || !hasNpm)("keeps the coverage of the tests that ran when another test fails", async () => {
    if (!ok) return;
    const dir = await fixture("ts-fail", { name: "fx", private: true, type: "module", devDependencies: { vitest: vitestVersion, "@vitest/coverage-v8": vitestVersion } }, true, { "src/fails.test.ts": 'import { expect, it } from "vitest";\n\nit("fails", () => {\n  expect(1).toBe(2);\n});\n' });
    const m = await measure({ work: dir, scratch: path.join(tmp, "fail-scratch"), records: recordsOf(INDEX), index: new Map(Object.entries(INDEX)), files, profile: profileWith({ metrics: { generated: [], sandbox: { typescript: { image: tsImage, cpus: 2, memory: "2g", wallClockMs: 300_000 } } } }) });
    expect(m.state.facts!.runs[0]).toMatchObject({ language: "typescript", ran: true, exit: 1 });
    expect(m.state.outcomes!.get(`src/math.ts\u0000src/math.classify\u00001`)).toMatchObject({ source: "measured", covered: 4, total: 5 });
  }, 300_000);

  it.skipIf(!hasDocker || !hasNpm)("installs an independent nested project from its own lockfile, with no root package.json", async () => {
    if (!ok) return;
    const dir = path.join(tmp, "ts-nested");
    await write(dir, { "frontend/package.json": `${JSON.stringify({ name: "fx", private: true, type: "module", devDependencies: { vitest: vitestVersion, "@vitest/coverage-v8": vitestVersion } })}\n`, "frontend/src/math.ts": MATH, "frontend/src/math.test.ts": TEST, ".gitignore": "node_modules\n" });
    offlineLockfile(path.join(dir, "frontend"), (platform ??= imageNpmPlatform(tsImage!)));
    git(dir, "init", "-q");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "fixture");
    const nested = { "frontend/src/math.ts": INDEX["src/math.ts"]! };
    const m = await measure({ work: dir, scratch: path.join(tmp, "nested-scratch"), records: recordsOf(nested), index: new Map(Object.entries(nested)), files: [{ path: "frontend/src/math.ts", language: "typescript" }], profile: profileWith({ metrics: { generated: [], sandbox: { typescript: { image: tsImage, cpus: 2, memory: "2g", wallClockMs: 300_000 } } } }) });
    expect(m.state.outcomes!.get("frontend/src/math.ts\u0000src/math.classify\u00001")).toMatchObject({ source: "measured", covered: 4, total: 5 });
    expect(git(dir, "status", "--porcelain")).toBe("");
  }, 300_000);

  it.skipIf(!hasDocker || !hasNpm)("does not start vitest, nor any container, when the repository declares no coverage provider", async () => {
    const dir = await fixture("ts-none", { name: "fx", private: true, devDependencies: { vitest: "3.2.7" } }, false);
    const m = await measure({ work: dir, scratch: path.join(tmp, "none-scratch"), records: recordsOf(INDEX), index: new Map(Object.entries(INDEX)), files, profile: profileWith({ metrics: { generated: [], sandbox: { typescript: { image: tsImage } } } }) });
    expect(m.state.state).toBe("done");
    expect(m.jobs.map((j) => j.instruction.split(" ").slice(0, 3).join(" "))).toEqual(["Check the Docker"]);
    expect((m.state.outcomes!.get(`src/math.ts\u0000src/math.classify\u00001`) as { reason: string }).reason).toBe("no vitest coverage provider in the repository");
  }, 300_000);

  it.skipIf(!hasDocker || !hasNpm)("does not start vitest when the provider's major does not match vitest's, and names both", async () => {
    const dir = await fixture("ts-mismatch", { name: "fx", private: true, devDependencies: { vitest: "^3.2.4", "@vitest/coverage-v8": "^2.1.0" } }, false);
    const m = await measure({ work: dir, scratch: path.join(tmp, "mismatch-scratch"), records: recordsOf(INDEX), index: new Map(Object.entries(INDEX)), files, profile: profileWith({ metrics: { generated: [], sandbox: { typescript: { image: tsImage } } } }) });
    expect(m.jobs.map((j) => j.instruction.split(" ").slice(0, 3).join(" "))).toEqual(["Check the Docker"]);
    expect((m.state.outcomes!.get(`src/math.ts\u0000src/math.classify\u00001`) as { reason: string }).reason).toBe("@vitest/coverage-v8 ^2.1.0 does not match vitest ^3.2.4");
  }, 300_000);
});

// ---------------------------------------------------------------- sandboxed setup and read-only mounts

describe("measured coverage, Go, sandboxed setup from a read-only mounted tool, under real Docker", () => {
  const GEN_SH = `#!/bin/sh
# A trusted generator the operator keeps outside any checkout: it writes the Go file the package needs.
set -eu
writable=false
if touch "$GRAPHLOOM_MOUNT_TOOLS/probe" 2>/dev/null; then writable=true; fi
nets=$(ls /sys/class/net | tr '\\n' ',')
printf 'package gen\\n\\nconst Greeting = "%s"\\nconst Interfaces = "%s"\\nconst ToolsWritable = %s\\n' "$1" "$nets" "$writable"
`;
  const LIB = `package gen

// Greet says what the generated file says.
func Greet() string {
	if Greeting == "" {
		return "empty"
	}
	return Greeting
}
`;
  const LIB_TEST = `package gen

import "testing"

func TestGenerated(t *testing.T) {
	if Greet() != "hello with spaces and 'quotes'" {
		t.Fatalf("generated file wrong: %q", Greet())
	}
	if Interfaces != "lo," {
		t.Fatalf("the setup had a network: %q", Interfaces)
	}
	if ToolsWritable {
		t.Fatal("the mounted tools were writable")
	}
}
`;
  const index: Record<string, Fn[]> = { "gen/lib.go": [["gen.Greet", 4, 9]] };
  const filesOf = [{ path: "gen/lib.go", language: "go" as const }, { path: "gen/lib_test.go", language: "go" as const }];
  const GREET = "gen/lib.go\u0000gen.Greet\u00004";

  async function setupFixture(name: string): Promise<{ work: string; scratch: string; tools: string }> {
    const work = path.join(tmp, `${name}-work`);
    const scratch = path.join(tmp, `${name}-scratch`);
    const tools = path.join(tmp, `${name}-tools`);
    await mkdir(scratch, { recursive: true });
    await write(tools, { "gen.sh": GEN_SH });
    await chmod(path.join(tools, "gen.sh"), 0o755);
    await write(work, { "go.mod": "module example.com/setupfx\n\ngo 1.25\n", ".gitignore": "gen/generated.go\n", "gen/lib.go": LIB, "gen/lib_test.go": LIB_TEST });
    git(work, "init", "-q");
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "fixture");
    return { work, scratch, tools };
  }

  const profileFor = (tools: string, setup: unknown): unknown =>
    profileWith({ metrics: { generated: [], sandbox: { go: { image: goImage, cpus: 2, memory: "2g", pids: 256, tmp: "256m", wallClockMs: 300_000, readOnly: [{ name: "tools", path: tools }], setup } } } });

  it.skipIf(!hasDocker || !hasGo)("runs the setup in the sandbox, with no network and a read-only tool, then measures coverage of what it generated", async () => {
    if (!goReady) return;
    const { work, scratch, tools } = await setupFixture("setup-ok");
    const m = await measure({
      work,
      scratch,
      records: recordsOf(index),
      index: new Map(Object.entries(index)),
      files: filesOf,
      profile: profileFor(tools, [{ id: "gen", argv: ["sh", "-c", '"$GRAPHLOOM_MOUNT_TOOLS/gen.sh" "hello with spaces and \'quotes\'" > gen/generated.go'] }]),
    });
    expect(m.state.state).toBe("done");
    expect(m.state.outcomes!.get(GREET)).toMatchObject({ source: "measured", covered: 2, total: 3 });
    expect(m.state.facts!.runs[0]).toMatchObject({ language: "go", ran: true, exit: 0, setup: ["gen"] });
    // The tools directory was read-only, and the generated file is the checkout's own (ignored) output.
    expect(await readdir(tools)).toEqual(["gen.sh"]);
    expect(git(work, "status", "--porcelain")).toBe("");
    expect(await readFile(path.join(work, "gen", "generated.go"), "utf8")).toContain('const Interfaces = "lo,"');
    expect(m.jobs[1]!.confinement).toMatchObject({ kind: "docker", env: { GRAPHLOOM_MOUNT_TOOLS: tools } });
    expect(spawnSync("docker", ["ps", "-aq", "--filter", `label=graphloom.run=${runId}`], { encoding: "utf8" }).stdout.trim()).toBe("");
  }, 600_000);

  it.skipIf(!hasDocker || !hasGo)("a failing setup command stops the run before any test and says why, in the record's reason", async () => {
    if (!goReady) return;
    const { work, scratch, tools } = await setupFixture("setup-fail");
    const m = await measure({
      work,
      scratch,
      records: recordsOf(index),
      index: new Map(Object.entries(index)),
      files: filesOf,
      profile: profileFor(tools, [
        { id: "first", argv: ["sh", "-c", "echo one > first.txt"] },
        { id: "broken", argv: ["sh", "-c", "echo 'generator exploded' >&2; exit 3"] },
        { id: "never", argv: ["sh", "-c", "echo three > never.txt"] },
      ]),
    });
    expect(m.state.state).toBe("done");
    expect(m.state.outcomes!.get(GREET)).toEqual({ reason: "setup failed: broken exited 3 (generator exploded)" });
    expect((await readdir(work)).sort()).toEqual([".git", ".gitignore", "first.txt", "gen", "go.mod"]);
    expect(m.state.facts!.runs[0]).toMatchObject({ ran: false, reason: "setup failed: broken exited 3 (generator exploded)" });
  }, 600_000);

  it.skipIf(!hasDocker || !hasGo)("a mount that is missing on the host, or inside the checkout, runs no container and says so", async () => {
    if (!goReady) return;
    const { work, scratch, tools } = await setupFixture("setup-mounts");
    const ask = (dir: string) => measure({ work, scratch, records: recordsOf(index), index: new Map(Object.entries(index)), files: filesOf, profile: profileFor(dir, [{ id: "gen", argv: ["true"] }]) });
    const missing = await ask(path.join(tools, "nope"));
    expect(missing.jobs.map((j) => j.instruction.split(" ").slice(0, 3).join(" "))).toEqual(["Check the Docker"]);
    expect((missing.state.outcomes!.get(GREET) as { reason: string }).reason).toMatch(/^sandbox mount tools \(.*nope\): .*is not a directory on this host/);
    // A directory of the pull request's own checkout is refused when the job is prepared.
    await mkdir(path.join(work, "bin"), { recursive: true });
    const inside = await ask(path.join(work, "bin"));
    expect((inside.state.outcomes!.get(GREET) as { reason: string }).reason).toMatch(/read-only mount .* is inside the workspace or holds it/);
  }, 600_000);

  // ---------------------------------------------------------------- reproducing tests (design §8.2) need the same setup

  /** A reviewer's test of the package that needs the generated file: it fails at its own assertion once the package builds. */
  const REPRO = { dir: "gen", name: "TestGreetRepro", expect: "assertion", oracle: "the PR text says the greeting is bye", text: 'package gen\n\nimport "testing"\n\nfunc TestGreetRepro(t *testing.T) {\n\tif got := Greet(); got != "bye" {\n\t\tt.Fatalf("Greet() = %q, want bye", got)\n\t}\n}\n' };

  /** One finding's reproducing test as the graph dispatches it, in a fresh checkout of the head (a clone of `work`) and the given scratch. */
  async function reproRun(evidence: EvidenceRecord[], profile: unknown, work: string, scratch: string, finding: string): Promise<{ report: Record<string, unknown>; proof: { state: string; reason?: string; record?: Record<string, unknown> }; job: JobSpec; checkout: string }> {
    const checkout = path.join(tmp, `${path.basename(work)}-${finding}`);
    spawnSync("git", ["clone", "-q", work, checkout]);
    const plan = plugin.reproplan.reproPlanFor(evidence, profile, "gen/lib.go");
    expect(plan.reason).toBeUndefined();
    const run = plugin.review.reproRunOf(finding, plan, REPRO, (profile as { review: { repro: unknown } }).review.repro);
    const spec = plugin.reproplan.reproJob("review", evidence, profile, run, bundle);
    if ("problem" in spec) throw new Error(spec.problem);
    const { checkout: _checkout, ...job } = spec;
    void _checkout;
    const result = await runner.runJob(job, ctxFor(checkout, scratch));
    expect(result.status, result.status === "ok" ? "" : result.summary).toBe("ok");
    const item = (result.evidence ?? []).find((e) => (e.payload as { command?: { id: string } } | undefined)?.command?.id === `repro-${finding}`)!;
    const record = asRecord(item);
    const command = (record.payload as { command: { report?: { text: string } } }).command;
    const proof = plugin.repro.judgeRun({ id: finding, path: "gen/lib.go" }, REPRO, "go", { record, command }, plugin.repro.reproSpec(run), goImage);
    return { report: plugin.repro.parseReproReport(command.report?.text ?? ""), proof, job: spec, checkout };
  }

  it.skipIf(!hasDocker || !hasGo)("a reproducing test runs the profile's setup before it builds: copied from what coverage generated on the head, or run in its own job, and a failing step is named", async () => {
    if (!goReady) return;
    const gen = { id: "gen", argv: ["sh", "-c", '"$GRAPHLOOM_MOUNT_TOOLS/gen.sh" "hello" > gen/generated.go'] };
    const { work, scratch, tools } = await setupFixture("repro-setup");
    const profile = profileFor(tools, [gen]);
    // Coverage first, as the run does: it runs the setup and keeps its outcome in the run's scratch.
    const m = await measure({ work, scratch, records: recordsOf(index), index: new Map(Object.entries(index)), files: filesOf, profile });
    expect(m.state.facts!.runs[0]).toMatchObject({ ran: true, setup: ["gen"] });
    expect((await readdir(path.join(scratch, "go-setup"))).filter((d) => !d.startsWith("."))).toHaveLength(1);
    // A test's job has its own fresh checkout, without the generated file: it copies coverage's output, builds and runs.
    const restored = await reproRun(m.evidence, profile, work, scratch, "F1");
    expect(restored.job.confinement).toMatchObject({ kind: "docker", writable: [".", "@scratch/gocache", "@scratch/go-setup"], env: { GRAPHLOOM_SETUP_CACHE: "@scratch/go-setup" } });
    expect(restored.report).toMatchObject({ setup: ["gen"], setupRestored: true });
    expect(restored.proof).toMatchObject({ state: "proven", record: { runs: ["failed", "failed"], failure: expect.stringContaining('Greet() = "hello", want bye') } });
    // The test itself never lands in the checkout; only the setup's (ignored) output does.
    expect(git(restored.checkout, "status", "--porcelain")).toBe("");
    expect((await readdir(path.join(restored.checkout, "gen"))).sort()).toEqual(["generated.go", "lib.go", "lib_test.go"]);
    // With no coverage on the head (another run's scratch), the test's own job runs the setup, in the sandbox.
    const fresh = path.join(tmp, "repro-setup-fresh-scratch");
    await mkdir(fresh, { recursive: true });
    const own = await reproRun(m.evidence, profile, work, fresh, "F2");
    expect(own.report).toMatchObject({ setup: ["gen"], setupRestored: false });
    expect(own.proof).toMatchObject({ state: "proven" });
    // A failing step: the finding names it and its first error line, never a build failure.
    const broken = profileFor(tools, [{ id: "broken", argv: ["sh", "-c", "echo 'generator exploded: error 7' >&2; exit 3"] }]);
    const failedScratch = path.join(tmp, "repro-setup-fail-scratch");
    await mkdir(failedScratch, { recursive: true });
    const failed = await reproRun(m.evidence, broken, work, failedScratch, "F3");
    expect(failed.proof).toMatchObject({ state: "unproven", reason: "the sandbox setup failed (broken: generator exploded: error 7)" });
    // Without a setup in the profile the package does not build: the generated file is missing (the bug this fixes).
    const noneScratch = path.join(tmp, "repro-setup-none-scratch");
    await mkdir(noneScratch, { recursive: true });
    const none = await reproRun(m.evidence, profileWith({ metrics: { generated: [], sandbox: { go: { image: goImage, cpus: 2, memory: "2g", pids: 256, tmp: "256m", wallClockMs: 300_000, readOnly: [{ name: "tools", path: tools }] } } } }), work, noneScratch, "F4");
    expect(none.proof).toMatchObject({ state: "unproven", reason: "inconclusive (build failed)" });
    expect(spawnSync("docker", ["ps", "-aq", "--filter", `label=graphloom.run=${runId}`], { encoding: "utf8" }).stdout.trim()).toBe("");
  }, 900_000);
});

// ---------------------------------------------------------------- opt-in: the real BanyanDB clone, generated offline

/**
 * Not part of `npm test`: set GRAPHLOOM_BANYANDB_CLONE to a BanyanDB checkout whose `bin/` holds the buf and protoc-gen-*
 * tools (the operator's review clone), and optionally GRAPHLOOM_BUF_CACHE (default ~/.cache/buf) to a buf module cache that
 * holds the dependencies of api/proto/buf.lock. The test copies the clone's sources (never its `bin/` or generated files) into a
 * temporary checkout, names the profile's two read-only mounts by absolute paths (in a profile `~/…` is the operator's home), and runs the
 * banyandb profile's own setup in the sandbox: protobuf and mock code generated offline, then coverage of a package whose
 * tests need both.
 */
const cloneDir = process.env.GRAPHLOOM_BANYANDB_CLONE;
describe.skipIf(cloneDir === undefined || !hasDocker || !hasGo)("the banyandb profile's setup against the real BanyanDB clone (opt-in)", () => {
  it("generates the protobuf and mock code offline, in the sandbox, and measures coverage of pkg/node", async () => {
    if (!goReady || cloneDir === undefined) return;
    const work = path.join(tmp, "bdb-work");
    const scratch = path.join(tmp, "bdb-scratch");
    await mkdir(scratch, { recursive: true });
    await mkdir(path.join(work), { recursive: true });
    for (const d of ["api", "banyand", "pkg", "scripts", "test", "bydbctl", "fodc", "mcp", "plugins", "cmd", "docs"]) {
      await cp(path.join(cloneDir, d), path.join(work, d), { recursive: true }).catch(() => undefined);
    }
    for (const f of ["go.mod", "go.sum"]) await cp(path.join(cloneDir, f), path.join(work, f));
    const shipped = (): unknown => {
      const sandbox = (plugin.banyandb.metrics as { sandbox: { go: Record<string, unknown> } }).sandbox;
      const mounts = [{ name: "tools", path: path.join(cloneDir, "bin") }, { name: "buf-cache", path: process.env.GRAPHLOOM_BUF_CACHE ?? path.join(os.homedir(), ".cache", "buf") }];
      return profileWith({ metrics: { generated: [], sandbox: { go: { ...sandbox.go, readOnly: mounts } } } });
    };
    const index: Record<string, Fn[]> = { "pkg/node/round_robin.go": [["node.roundRobinSelector.Name", 86, 88]] };
    const m = await measure({
      work,
      scratch,
      records: recordsOf(index),
      index: new Map(Object.entries(index)),
      files: [{ path: "pkg/node/round_robin.go", language: "go" }, { path: "pkg/node/round_robin_test.go", language: "go" }],
      // The banyandb profile as shipped (its setup, its image), with its two `~/…` mounts named by the absolute paths of this machine.
      profile: shipped(),
    });
    const outcome = m.state.outcomes!.get("pkg/node/round_robin.go\u0000node.roundRobinSelector.Name\u000086");
    expect(outcome, JSON.stringify(m.state.facts)).toMatchObject({ source: "measured" });
    expect(m.state.facts!.runs[0]).toMatchObject({ ran: true, setup: ["proto", "mocks"] });
    expect(await readdir(path.join(work, "api", "proto", "banyandb", "bydbql", "v1"))).toContain("query.pb.go");
  }, 1_800_000);
});
