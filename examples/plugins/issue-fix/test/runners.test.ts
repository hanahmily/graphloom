// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Regression runners selected per test (docs/design-issue-fix-graph.md,
 * "Regression runners"): the profile's `regression.runners`, the legacy
 * single runner with `testing.integration` as its equivalent list, selection
 * by test-file path and test name, and a test no runner selects. The last
 * group runs the argvs a three-runner profile builds in a fixture repository
 * with a Go module and a ui/ Vitest package.
 */
import { execFile, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  createGraph,
  decisionProblems,
  parseProfile,
  regressionArgv,
  runnerGuidance,
  shippedProfile,
  testingGuidance,
  vitestArgv,
  type DecisionRecord,
  type RegressionTestRef,
} from "../src/index.js";
import { hasTestingRules } from "../src/proof-rules.js";

const execFileAsync = promisify(execFile);
const BANYANDB = shippedProfile("banyandb") as Record<string, unknown>;
const WRAPPER = ["sh", "-c", 'export IT_DB=up; "$@"', "it"];
const CONVENTION = "Integration tests are TestIT* functions; they read the database address from DB_URL.";
const UI = { runner: "vitest", paths: ["ui/**/*.test.ts"], convention: "UI behaviour is tested with Vitest beside the component, in ui/src." };
const IT = { runner: "go-test", paths: ["**/*_test.go"], names: "^TestIT", wrapper: WRAPPER, convention: CONVENTION };
const GO = { runner: "go-test", paths: ["**/*_test.go"] };
const withRunners = (regression: object, extra: object = {}) => ({
  ...BANYANDB,
  testPaths: { suffixes: ["_test.go", ".test.ts"], directories: ["testdata"] },
  regression,
  ...extra,
});
const THREE = withRunners({ timeoutMs: 600_000, runners: [UI, IT, GO] });

describe("regression.runners in the profile", () => {
  it("parses a list of runners with their selection, wrapper and convention", () => {
    const p = parseProfile(THREE);
    expect(p.runner.entries.map((e) => ({ index: e.index, kind: e.kind.id, paths: e.paths, names: e.names, wrapper: e.wrapper }))).toEqual([
      { index: 1, kind: "vitest", paths: ["ui/**/*.test.ts"], names: undefined, wrapper: undefined },
      { index: 2, kind: "go-test", paths: ["**/*_test.go"], names: "^TestIT", wrapper: WRAPPER },
      { index: 3, kind: "go-test", paths: ["**/*_test.go"], names: undefined, wrapper: undefined },
    ]);
    expect(p.runner.kinds.map((k) => k.id)).toEqual(["vitest", "go-test"]);
    expect(p.regressionTimeoutMs).toBe(600_000);
    expect(createGraph().describe(THREE)).toMatchObject({ graphId: "issue-fix" });
  });

  it("reads a legacy runner with testing.integration as the equivalent list: the same argv for every test", () => {
    const legacy = parseProfile({ ...BANYANDB, testing: { integration: { names: "^TestIT", wrapper: WRAPPER, convention: CONVENTION } } });
    const listed = parseProfile({ ...BANYANDB, regression: { timeoutMs: (BANYANDB.regression as { timeoutMs: number }).timeoutMs, runners: [{ runner: "go-test", names: "^TestIT", wrapper: WRAPPER, convention: CONVENTION }, { runner: "go-test" }] } });
    expect(legacy.runner.entries.map((e) => [e.kind.id, e.names, e.wrapper])).toEqual([
      ["go-test", "^TestIT", WRAPPER],
      ["go-test", undefined, undefined],
    ]);
    for (const test of [{ package: "./pkg/a", name: "TestITStore" }, { package: "./pkg/a", name: "TestStore" }, { package: "./pkg/a", name: "TestStore", focus: "a spec" }]) {
      expect(legacy.runner.argv(test)).toEqual(listed.runner.argv(test));
    }
    expect(legacy.runner.argv({ package: "./pkg/a", name: "TestITStore" })).toEqual([...WRAPPER, ...regressionArgv({ package: "./pkg/a", name: "TestITStore" })]);
    expect(legacy.runner.argv({ package: "./pkg/a", name: "TestStore" })).toEqual(regressionArgv({ package: "./pkg/a", name: "TestStore" }));
    // The reproduces statement and the requirements are those of the single runner.
    const statement = (config: unknown) => createGraph().describe(config).requirements.find((r) => r.id === "reproduces")!.statement;
    expect(statement({ ...BANYANDB, testing: { integration: { names: "^TestIT", wrapper: WRAPPER, convention: CONVENTION } } })).toBe(statement(BANYANDB));
    expect(statement(BANYANDB)).toContain("(go test -json reports it failed, and the package built)");
    expect(hasTestingRules(legacy)).toBe(true);
  });

  it("keeps a shipped single-runner profile's assignments: one runner and its own field help", () => {
    for (const name of ["banyandb", "graphloom", "canopy", "banyandb-ql"] as const) {
      const p = parseProfile(shippedProfile(name));
      expect(p.runner.entries).toHaveLength(1);
      expect(runnerGuidance(p)).toEqual([`The regression runner is ${p.runner.kinds[0]!.id}. ${p.runner.kinds[0]!.testFieldHelp}.`]);
      expect(hasTestingRules(p)).toBe(false);
    }
  });

  it("names the first problem of a runner list precisely", () => {
    const bad = (regression: object, extra: object = {}) => () => parseProfile(withRunners(regression, extra));
    expect(bad({ runner: "go-test", runners: [GO] })).toThrow("regression.runner and regression.runners cannot both be set: list every runner in regression.runners");
    expect(bad({ runners: [GO] }, { testing: { integration: { names: "^TestIT", wrapper: WRAPPER, convention: CONVENTION } } })).toThrow(
      "testing.integration cannot be combined with regression.runners: declare the integration tests as a regression.runners entry with names, wrapper and convention",
    );
    expect(bad({ runners: [] })).toThrow(/regression.runners must list 1 to 16 runners/);
    expect(bad({ runners: [{ runner: "pytest" }] })).toThrow("regression.runners[0].runner must be one of go-test, vitest");
    expect(bad({ runners: [UI, { ...GO, dir: "backend" }] })).toThrow("regression.runners[1].dir is not a runner field; they are runner, paths, names, wrapper and convention");
    expect(bad({ runners: [{ ...UI, paths: ["../ui/*.test.ts"] }] })).toThrow('regression.runners[0].paths glob "../ui/*.test.ts" must be repository-relative');
    expect(bad({ runners: [{ ...UI, paths: [] }] })).toThrow("regression.runners[0].paths must list 1 to 32 test-file globs");
    expect(bad({ runners: [{ ...IT, names: "(" }] })).toThrow('regression.runners[0].names "(" is not a regular expression');
    expect(bad({ runners: [{ ...IT, wrapper: [] }] })).toThrow("regression.runners[0].wrapper must be a non-empty list of strings");
    expect(bad({ runners: [{ ...IT, convention: "" }] })).toThrow("regression.runners[0].convention must be non-empty text");
    expect(bad({ runners: [{ runner: "go-test" }, UI] })).toThrow(
      "regression.runners[1] can never be selected: regression.runners[0] has neither paths nor names, so it selects every test; put it last",
    );
    expect(bad({})).toThrow("regression.runner must be one of go-test, vitest");
  });
});

describe("selecting a test's runner", () => {
  const p = parseProfile(THREE);
  const kindOf = (test: { package?: string; name?: string; file?: string }) => p.runner.select(test)?.index;

  it("selects by the test's file and its name, the first matching runner in declared order", () => {
    // A vitest test is named by its file.
    expect(kindOf({ package: "ui/src/receipt.test.ts", name: "receipt page keeps polling" })).toBe(1);
    expect(kindOf({ package: "ui/receipt.test.ts", name: "TestIT looks like Go" })).toBe(1);
    // A Go test named by its package is matched as <package>/_test.go: a Go test-file glob selects it.
    expect(kindOf({ package: "./pkg/store", name: "TestITStore" })).toBe(2);
    expect(kindOf({ package: "./pkg/store", name: "TestStore" })).toBe(3);
    expect(kindOf({ package: ".", name: "TestRoot" })).toBe(3);
    // A proof test or a reproduction is given by its file.
    expect(kindOf({ file: "pkg/store/store_it_test.go", name: "TestITStore" })).toBe(2);
    expect(kindOf({ file: "web/src/receipt.test.ts", name: "receipt polls" })).toBeUndefined();
  });

  it("builds a proof test's reference from its runner: a Go test's package is its directory, a vitest test's its file", () => {
    expect(p.runner.ref("pkg/store/store_it_test.go", "TestITStore")).toEqual({ package: "./pkg/store", name: "TestITStore", file: "pkg/store/store_it_test.go" });
    expect(p.runner.ref("ui/src/receipt.test.ts", "receipt polls")).toEqual({ package: "ui/src/receipt.test.ts", name: "receipt polls" });
    // A file outside the package it is said to be in does not select.
    expect(kindOf({ package: "./pkg/store", file: "ui/src/x.test.ts", name: "TestStore" })).toBe(3);
  });

  it("builds every test's argv with its own runner, the wrapper only for its entry", () => {
    expect(p.runner.argv({ package: "ui/src/receipt.test.ts", name: "receipt polls" })).toEqual(vitestArgv({ package: "ui/src/receipt.test.ts", name: "receipt polls" }));
    expect(p.runner.argv({ package: "./pkg/store", name: "TestITStore" })).toEqual([...WRAPPER, ...regressionArgv({ package: "./pkg/store", name: "TestITStore" })]);
    expect(p.runner.argv({ package: "./pkg/store", name: "TestStore" })).toEqual(regressionArgv({ package: "./pkg/store", name: "TestStore" }));
    // Switching a test from Go to vitest changes its argv, so no earlier run counts for it.
    expect(p.runner.argv({ package: "./ui/src", name: "TestStore" })).not.toEqual(p.runner.argv({ package: "ui/src/receipt.test.ts", name: "TestStore" }));
  });

  it("reads each report with the test's own runner", () => {
    const ui: RegressionTestRef = { package: "ui/src/receipt.test.ts", name: "receipt polls" };
    const vitestReport = JSON.stringify({ GraphLoomVitest: { target: { file: ui.package, name: ui.name }, files: [], tests: [{ fullName: ui.name, status: "failed", failure: "AssertionError: expected false to be true", scope: [] }] } });
    const goReport = [{ Action: "run", Test: "TestStore" }, { Action: "fail", Test: "TestStore" }].map((e) => JSON.stringify(e)).join("\n");
    expect(p.runner.outcome(vitestReport, ui)).toBe("failed");
    expect(p.runner.outcome(goReport, { package: "./pkg/store", name: "TestStore" })).toBe("failed");
    // A Go report says nothing about the vitest test, and the other way round.
    expect(p.runner.outcome(goReport, { ...ui, name: "TestStore" })).toBe("not-run");
    expect(p.runner.outcome(vitestReport, { package: "./pkg/store", name: ui.name })).toBe("not-run");
    expect(p.runner.label(ui)).toBe('"receipt polls"');
    expect(p.runner.label({ package: "./pkg/store", name: "TestStore" })).toBe("TestStore");
    expect(p.runner.reproducesEvidence).toBe(
      "for a vitest test, vitest reports it failed with an assertion error in its own body, its file loaded, and no hook, suite or file around it failed; for a go-test test, go test -json reports it failed, and the package built",
    );
  });

  it("makes a test no runner selects a correction: in the decision record, and a command that fails saying so", () => {
    const record: DecisionRecord = {
      status: "ready",
      summary: "s",
      test: { package: "web/src/receipt.test.ts", name: "receipt polls", expectedValueSource: "the issue" },
      productionCaller: "web/src/receipt.ts",
      decisions: [],
      openQuestions: [],
    };
    const problems = decisionProblems(record, p);
    expect(problems).toEqual([
      'test "receipt polls" (web/src/receipt.test.ts) matches no regression runner of the profile, so it cannot be run: runner 1 (vitest, tests in files matching `ui/**/*.test.ts`); runner 2 (go-test through its wrapper, tests in files matching `**/*_test.go` and named to match `^TestIT`); runner 3 (go-test, tests in files matching `**/*_test.go`). Write it where and as one of them selects it',
    ]);
    const test = { package: "web/src/receipt.test.ts", name: "receipt polls" };
    expect(p.runner.argv(test).slice(0, 4)).toEqual(["sh", "-c", 'echo "$1" >&2; exit 2', "regression"]);
    expect(p.runner.outcome("anything", test)).toBe("not-run");
    // A test its runner cannot run keeps that runner's own problem.
    expect(decisionProblems({ ...record, test: { package: "ui/src/receipt.test.ts", name: "receipt polls", focus: "x", expectedValueSource: "the issue" } }, p)).toEqual([
      "vitest selects a test by its full name alone; leave focus out",
    ]);
  });

  it("tells the agents every runner with its selection and convention, apart from the testing rules", () => {
    const lines = runnerGuidance(p);
    expect(lines[0]).toContain("with the first runner in this order whose selection matches the test's file and its name; a test no runner selects cannot be run");
    expect(lines[1]).toBe(`1. vitest for tests in files matching \`ui/**/*.test.ts\`. ${UI.convention} For this runner, ${p.runner.kinds[0]!.testFieldHelp}.`);
    expect(lines[2]).toContain("2. go-test for tests in files matching `**/*_test.go` and named to match `^TestIT`, run through the repository's wrapper, which starts the services such a test needs");
    expect(lines[2]).toContain(CONVENTION);
    expect(lines[3]).toMatch(/^3\. go-test for tests in files matching `\*\*\/\*_test\.go`\. For this runner, package is the Go package/);
    // The rules are the profile's own; the runner list adds none.
    expect(testingGuidance(p)).toEqual([]);
    expect(hasTestingRules(p)).toBe(true);
    expect(hasTestingRules(parseProfile(withRunners({ runners: [{ runner: "vitest", paths: ["ui/**/*.test.ts"] }, GO] })))).toBe(false);
  });
});

/** The installed vitest package this suite runs on. */
function vitestPackage(): string {
  let dir = path.dirname(createRequire(import.meta.url).resolve("vitest"));
  while (!existsSync(path.join(dir, "vitest.mjs"))) {
    const up = path.dirname(dir);
    if (up === dir) throw new Error("vitest is not installed");
    dir = up;
  }
  return dir;
}

const REAL_GO = spawnSync("sh", ["-c", "command -v go"]).stdout.toString().trim();
const temps: string[] = [];
afterEach(async () => {
  while (temps.length > 0) await rm(temps.pop()!, { recursive: true, force: true });
});

/** A Go module with a plain test and an integration test that needs IT_DB, and a ui/ package with vitest installed. */
async function mixedRepository(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "issue-fix-runners-"));
  temps.push(root);
  await writeFile(path.join(root, "go.mod"), "module example.com/mixed\n\ngo 1.21\n");
  await mkdir(path.join(root, "pkg/store"), { recursive: true });
  await writeFile(path.join(root, "pkg/store/store.go"), "package store\n\nfunc Count() int { return 2 }\n");
  await writeFile(
    path.join(root, "pkg/store/store_test.go"),
    'package store\n\nimport (\n\t"os"\n\t"testing"\n)\n\nfunc TestCount(t *testing.T) {\n\tif Count() != 3 {\n\t\tt.Fatal("want 3")\n\t}\n}\n\nfunc TestITStore(t *testing.T) {\n\tif os.Getenv("IT_DB") != "up" {\n\t\tt.Fatal("no database")\n\t}\n}\n',
  );
  const vitest = vitestPackage();
  await mkdir(path.join(root, "ui/node_modules/.bin"), { recursive: true });
  await symlink(vitest, path.join(root, "ui/node_modules/vitest"));
  await symlink(path.join(vitest, "vitest.mjs"), path.join(root, "ui/node_modules/.bin/vitest"));
  await writeFile(path.join(root, "ui/package.json"), JSON.stringify({ name: "ui", type: "module" }));
  await mkdir(path.join(root, "ui/src"), { recursive: true });
  await writeFile(
    path.join(root, "ui/src/receipt.test.ts"),
    'import { describe, expect, it } from "vitest";\ndescribe("receipt page", () => {\n  it("keeps polling until the link shows", () => { expect("polling").toBe("link"); });\n  it("shows the link", () => { expect(1).toBe(1); });\n});\n',
  );
  return root;
}

describe("a three-runner profile in a Go and ui/ Vitest repository", () => {
  const p = parseProfile(THREE);
  async function run(root: string, test: RegressionTestRef) {
    const report = path.join(root, `report-${Math.random().toString(36).slice(2)}`);
    const [cmd, ...args] = p.runner.argv(test);
    const env = { PATH: process.env.PATH ?? "", HOME: root, GOCACHE: path.join(root, ".gocache"), GOFLAGS: "", GOTOOLCHAIN: "local", GOPATH: path.join(root, ".gopath"), GRAPHLOOM_REPORT_FILE: report };
    const exit = await execFileAsync(cmd!, args, { cwd: root, env }).then(
      () => 0,
      (err: { code: number }) => err.code,
    );
    const text = await readFile(report, "utf8").catch(() => "");
    return { exit, outcome: p.runner.outcome(text, test) };
  }

  it("runs a ui/ test with vitest from its package", async () => {
    const root = await mixedRepository();
    const red = await run(root, { package: "ui/src/receipt.test.ts", name: "receipt page keeps polling until the link shows" });
    expect(red.outcome).toBe("failed");
    expect(red.exit).not.toBe(0);
    expect(await run(root, { package: "ui/src/receipt.test.ts", name: "receipt page shows the link" })).toEqual({ exit: 0, outcome: "passed" });
  }, 120_000);

  it.skipIf(REAL_GO === "")("runs a TestIT test through the wrapper and another Go test plainly", async () => {
    const root = await mixedRepository();
    // The wrapper provides the database: the integration test passes only through it.
    expect(await run(root, { package: "./pkg/store", name: "TestITStore" })).toEqual({ exit: 0, outcome: "passed" });
    const plain = await run(root, { package: "./pkg/store", name: "TestCount" });
    expect(plain.outcome).toBe("failed");
    expect(plain.exit).not.toBe(0);
  }, 180_000);
});
