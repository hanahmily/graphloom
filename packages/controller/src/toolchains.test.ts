// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { createScriptedRunner } from "@graphloom/runner";
import { createController, IntakeError, loadRunState, parseTaskYaml, saveRunState } from "./index.js";
import { classifyStop } from "./stop-class.js";
import { declaredToolchains, intakeToolchains, resumeToolchains } from "./toolchains.js";

const execFileAsync = promisify(execFile);

const PLUGIN = `
export function createGraph() {
  return {
    describe(config) {
      return { graphId: "tc", version: "1.0.0", stages: [{ id: "s", name: "S", requirementIds: [] }], requirements: [], defaultValidators: [], ...(config && config.toolchains ? { toolchains: config.toolchains } : {}) };
    },
    advance() { return { action: { type: "stop", stop: { reason: "complete", blocker: "none" } }, reason: "nothing to do" }; },
  };
}
`;

const temps: string[] = [];
afterEach(async () => {
  while (temps.length > 0) await rm(temps.pop()!, { recursive: true, force: true });
});

async function makeEnv(toolchains: string, profile?: unknown) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gl-toolchains-"));
  temps.push(dir);
  const repo = path.join(dir, "repo");
  await mkdir(repo);
  const git = async (...args: string[]) => (await execFileAsync("git", args, { cwd: repo })).stdout.trim();
  await git("init", "-q", "-b", "main");
  await git("-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "--allow-empty", "-m", "init");
  const bundle = path.join(dir, "plugins", "tc");
  await mkdir(bundle, { recursive: true });
  await writeFile(path.join(bundle, "index.mjs"), PLUGIN);
  await writeFile(path.join(bundle, "graphloom.manifest.json"), JSON.stringify({ graphId: "tc", version: "1.0.0", sdkProtocol: 1, entryPoints: { createGraph: "./index.mjs" } }));
  const taskPath = path.join(dir, "task.yaml");
  if (profile !== undefined) await writeFile(path.join(dir, "profile.json"), JSON.stringify(profile));
  await writeFile(taskPath, `graph: tc\nrepo: ./repo\n${profile !== undefined ? "config: profile.json\n" : ""}${toolchains}request: Nothing.\n`);
  return { dir, taskPath, stateRoot: path.join(dir, "state") };
}

const go = (dir: string) => ({ name: "go", version: "1.27.4", dir });

describe("a task's toolchains", () => {
  it("parses a toolchains block of exact versions", () => {
    const task = parseTaskYaml("graph: g\nrepo: r\ntoolchains:\n  go: 1.27.4\n  node: \"24.22.3\"\nrequest: go\n");
    expect(task.toolchains).toEqual({ go: "1.27.4", node: "24.22.3" });
    expect(task.request).toBe("go");
    expect(parseTaskYaml("graph: g\nrepo: r\nrequest: go\n").toolchains).toBeUndefined();
  });

  it("refuses a path, a range, a flow map, an empty block and a name given twice", () => {
    expect(() => parseTaskYaml("graph: g\ntoolchains:\n  go: ../../bin\nrequest: go\n")).toThrow(/not an exact version/);
    expect(() => parseTaskYaml("graph: g\ntoolchains:\n  go: \">=1.27\"\nrequest: go\n")).toThrow(/not an exact version/);
    expect(() => parseTaskYaml("graph: g\ntoolchains: {go: 1.27.4}\nrequest: go\n")).toThrow(/as a block/);
    // An entry that is not `name: version` is refused, never dropped with the rest of the block.
    expect(() => parseTaskYaml("graph: g\ntoolchains:\n  go: 1.27.4\n  node:\nrequest: go\n")).toThrow(/"node:" is not `name: version`/);
    expect(() => parseTaskYaml("graph: g\ntoolchains:\nrequest: go\n")).toThrow(/names none/);
    expect(() => parseTaskYaml("graph: g\ntoolchains:\n  go: 1.27.4\n  go: 1.26.9\nrequest: go\n")).toThrow(/declared twice/);
    expect(() => parseTaskYaml("graph: g\ntoolchains:\n  Go/x: 1.27.4\nrequest: go\n")).toThrow(IntakeError);
  });

  it("pins exactly the task's toolchains at intake, and refuses any other set", () => {
    const task = { toolchains: { go: "1.27.4" } };
    expect(intakeToolchains(task, [go("/opt/go1.27.4")])).toEqual([go("/opt/go1.27.4")]);
    expect(() => intakeToolchains(task, [])).toThrow(/declares toolchains go 1.27.4, but was given none/);
    expect(() => intakeToolchains(task, [{ ...go("/opt/go"), version: "1.27.0" }])).toThrow(IntakeError);
    expect(() => intakeToolchains({}, [go("/opt/go")])).toThrow(/declares toolchains none/);
    expect(intakeToolchains({}, [])).toBeUndefined();
  });

  it("merges the graph's declared toolchains under the task's: the task's version wins for a name both declare", () => {
    const definition = { toolchains: { go: "1.26.9", kind: "0.31.0" } };
    expect(declaredToolchains({ toolchains: { go: "1.27.4" } }, definition)).toEqual({ go: "1.27.4", kind: "0.31.0" });
    expect(declaredToolchains({}, definition)).toEqual({ go: "1.26.9", kind: "0.31.0" });
    expect(declaredToolchains({}, {})).toBeUndefined();
    const kind = { name: "kind", version: "0.31.0", dir: "/k" };
    expect(intakeToolchains({ toolchains: { go: "1.27.4" } }, [go("/g"), kind], definition)).toEqual([go("/g"), kind]);
    // The graph's own version of a name the task overrides is not what the run pins.
    expect(() => intakeToolchains({ toolchains: { go: "1.27.4" } }, [{ ...go("/g"), version: "1.26.9" }, kind], definition)).toThrow(/declares toolchains go 1.27.4, kind 0.31.0, but was given go 1.26.9, kind 0.31.0/);
    expect(() => intakeToolchains({}, [kind], definition)).toThrow(IntakeError);
  });

  it("pins a graph's declared toolchains (from its task config) at intake, merged under the task's", async () => {
    const env = await makeEnv("toolchains:\n  go: 1.27.4\n", { toolchains: { go: "1.26.9", helm: "4.1.1" } });
    const controller = createController();
    const runner = createScriptedRunner({ jobs: [] });
    const helm = { name: "helm", version: "4.1.1", dir: "/opt/helm" };
    await expect(controller.run({ taskPath: env.taskPath, stateRoot: env.stateRoot, runner, toolchains: [go("/opt/go1.27.4")] })).rejects.toThrow(/declares toolchains go 1.27.4, helm 4.1.1, but was given go 1.27.4/);
    const report = await controller.run({ taskPath: env.taskPath, stateRoot: env.stateRoot, runner, toolchains: [go("/opt/go1.27.4"), helm] });
    expect(report.status).toBe("succeeded");
    expect((await loadRunState(report.stateDir)).toolchains).toEqual([go("/opt/go1.27.4"), helm]);
  });

  it("authorizes only the toolchains a move names: another one's drift still stops the run", () => {
    const node = { name: "node", version: "24.22.3", dir: "/n" };
    const state = { toolchains: [go("/a"), node], generation: 2 };
    const drifted = resumeToolchains(state, { pins: [{ ...go("/c"), version: "1.27.5" }, { ...node, dir: "/elsewhere" }], moved: ["go"] });
    expect(drifted).toEqual({ blocker: expect.stringContaining("node is pinned to 24.22.3 at /n, but resolves to 24.22.3 at /elsewhere") });
    expect(resumeToolchains(state, { pins: [{ ...go("/c"), version: "1.27.5" }, node], moved: ["go"] })).toMatchObject({ transition: { from: [go("/a"), node] } });
  });

  it("on resume keeps an agreeing pin, stops on a difference nobody asked for, and records an operator's move", () => {
    const state = { toolchains: [go("/a")], generation: 3 };
    expect(resumeToolchains(state, undefined)).toEqual({ pins: [go("/a")] });
    expect(resumeToolchains(state, { pins: [go("/a")] })).toEqual({ pins: [go("/a")] });
    const stopped = resumeToolchains(state, { pins: [go("/b")] });
    expect(stopped).toEqual({ blocker: expect.stringContaining("go is pinned to 1.27.4 at /a, but resolves to 1.27.4 at /b") });
    expect((stopped as { blocker: string }).blocker).toContain("--toolchain go=1.27.4");
    expect(resumeToolchains(state, { pins: [], problems: ["pinned go 1.27.4 at /a: the directory does not exist"] })).toEqual({
      blocker: expect.stringMatching(/^pinned go 1.27.4 at \/a: the directory does not exist; restore it/),
    });
    const moved = resumeToolchains(state, { pins: [{ ...go("/c"), version: "1.27.5" }], moved: ["go"] });
    expect(moved).toMatchObject({ pins: [{ name: "go", version: "1.27.5", dir: "/c" }], transition: { from: [go("/a")], to: [{ name: "go", version: "1.27.5", dir: "/c" }], generation: 3 } });
  });

  it("records the pins on the run, and a resume on another directory stops as a toolchain pin mismatch until the operator moves it", async () => {
    const env = await makeEnv("toolchains:\n  go: 1.27.4\n");
    const controller = createController();
    const runner = createScriptedRunner({ jobs: [] });
    await expect(controller.run({ taskPath: env.taskPath, stateRoot: env.stateRoot, runner, toolchains: [] })).rejects.toThrow(/declares toolchains go 1.27.4/);
    const report = await controller.run({ taskPath: env.taskPath, stateRoot: env.stateRoot, runner, toolchains: [go("/opt/go1.27.4")] });
    expect(report.status).toBe("succeeded");
    const state = await loadRunState(report.stateDir);
    expect(state.toolchains).toEqual([go("/opt/go1.27.4")]);
    expect((await controller.inspect(report.stateDir)).toolchains).toEqual([go("/opt/go1.27.4")]);

    // Resume as if it had stopped: a different directory for the same version is not taken silently.
    await saveRunState({ ...state, status: "stopped", stopReason: "operator stop" });
    const mismatch = await controller.resume({ runRef: report.stateDir, runner, toolchains: { pins: [go("/elsewhere")] } });
    expect(mismatch.status).toBe("stopped");
    expect(mismatch.stopReason).toBe("toolchain pin mismatch");
    expect(mismatch.blocker).toContain("--toolchain go=1.27.4");
    expect(classifyStop(await loadRunState(report.stateDir))).toMatchObject({ retryable: true, kind: "rechecked on resume" });

    const moved = await controller.resume({ runRef: report.stateDir, runner, toolchains: { pins: [{ ...go("/opt/go1.27.5"), version: "1.27.5" }], moved: ["go"] } });
    expect(moved.status).toBe("succeeded");
    const after = await loadRunState(report.stateDir);
    expect(after.toolchains).toEqual([{ name: "go", version: "1.27.5", dir: "/opt/go1.27.5" }]);
    expect(after.toolchainTransitions).toEqual([expect.objectContaining({ from: [go("/opt/go1.27.4")], to: [{ name: "go", version: "1.27.5", dir: "/opt/go1.27.5" }] })]);
  });
});

describe("a toolchain whose version is read from the repository (from:<file>)", () => {
  const base = "a".repeat(40);
  const sourced = (dir: string, commit = base) => ({ name: "go", version: "1.27.5", dir, source: { file: "go.mod", commit } });

  it("accepts a pin of an exact version read from the declared file at the run's base, and refuses anything else", () => {
    const task = { toolchains: { go: "from:go.mod" } };
    expect(intakeToolchains(task, [sourced("/g")], undefined, base)).toEqual([sourced("/g")]);
    // A pin without a source, from another file, or a literal declaration given a sourced pin: not what the run declares.
    expect(() => intakeToolchains(task, [{ name: "go", version: "1.27.5", dir: "/g" }], undefined, base)).toThrow(/declares toolchains go from:go.mod, but was given go 1.27.5$/);
    expect(() => intakeToolchains(task, [{ ...sourced("/g"), source: { file: "sub/go.mod", commit: base } }], undefined, base)).toThrow(IntakeError);
    expect(() => intakeToolchains({ toolchains: { go: "1.27.5" } }, [sourced("/g")], undefined, base)).toThrow(/given go 1.27.5 \(from go.mod\)/);
    // Read at another commit than the run starts from (the base moved in between): refused, the run not started on it.
    expect(() => intakeToolchains(task, [sourced("/g", "b".repeat(40))], undefined, base)).toThrow(/was read from go.mod at bbbbbbbbbbbb, but the run starts from aaaaaaaaaaaa; start it again/);
    // A graph's from: declaration is the run's when the task does not override it.
    expect(intakeToolchains({}, [sourced("/g")], { toolchains: { go: "from:go.mod" } }, base)).toEqual([sourced("/g")]);
  });

  it("keeps an unmoved pin's source across a resume that moves another toolchain; a moved one is the operator's literal", () => {
    const node = { name: "node", version: "24.22.3", dir: "/n", source: { file: ".nvmrc", commit: base } };
    const state = { toolchains: [sourced("/g"), node], generation: 1 };
    expect(resumeToolchains(state, { pins: [{ name: "go", version: "1.27.5", dir: "/g" }, { name: "node", version: "24.22.3", dir: "/n" }] })).toEqual({ pins: state.toolchains });
    const moved = resumeToolchains(state, { pins: [{ name: "go", version: "1.27.6", dir: "/g6" }, { name: "node", version: "24.22.3", dir: "/n" }], moved: ["go"] });
    expect(moved).toMatchObject({ pins: [{ name: "go", version: "1.27.6", dir: "/g6" }, node] });
    expect((moved as { pins: Array<{ source?: unknown }> }).pins[0]!.source).toBeUndefined();
  });

  it("pins it at intake through the controller, checked against the commit intake pinned", async () => {
    const env = await makeEnv("toolchains:\n  go: from:go.mod\n");
    const head = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: path.join(env.dir, "repo") })).stdout.trim();
    const controller = createController();
    const runner = createScriptedRunner({ jobs: [] });
    await expect(controller.run({ taskPath: env.taskPath, stateRoot: env.stateRoot, runner, toolchains: [sourced("/g", "c".repeat(40))] })).rejects.toThrow(/but the run starts from/);
    const report = await controller.run({ taskPath: env.taskPath, stateRoot: env.stateRoot, runner, toolchains: [sourced("/g", head)] });
    expect(report.status).toBe("succeeded");
    expect((await controller.inspect(report.stateDir)).toolchains).toEqual([sourced("/g", head)]);
  });
});
