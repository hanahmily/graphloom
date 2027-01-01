// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/** From an issue-fix profile's role settings to the command line of `claude` and `codex`, both stubs, and the job's evidence. */
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { parseProfile, roleInput, type FixRole } from "@graphloom/plugin-issue-fix";
import { createCliRunner } from "../dist/cli-runner.js";
import { parseRunnerConfig } from "../src/runner-config.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const dirs: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

it("launches each role's harness with the profile's model and effort, and records them", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gl-roles-"));
  dirs.push(dir);
  vi.stubEnv("HOME", dir);
  vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(dir, "claude-config"));
  vi.stubEnv("CODEX_HOME", path.join(dir, "codex-home"));
  const repo = path.join(dir, "repo");
  await mkdir(repo);
  execFileSync("git", ["init", "-q"], { cwd: repo });
  const stub = async (name: string, script: unknown): Promise<string> => {
    const upper = name.toUpperCase();
    await writeFile(path.join(dir, `${name}.json`), JSON.stringify(script));
    const bin = path.join(dir, name);
    await writeFile(bin, `#!/bin/sh\nexport FAKE_${upper}_SCRIPT="${dir}/${name}.json" FAKE_${upper}_LOG="${dir}/${name}.log"\nexec "${process.execPath}" "${root}/executors/coding-agent/test/fake-${name}.mjs" "$@"\n`);
    await chmod(bin, 0o755);
    return bin;
  };
  const claude = await stub("claude", { start: [{ text: "done" }], resume: [] });
  const codex = await stub("codex", [{ event: { type: "turn.completed", usage: {} } }, { last: "done" }]);
  const runner = createCliRunner(parseRunnerConfig({ harness: "claude-code", harnesses: ["claude-code", "codex"], allowUnrestricted: true, claude: { command: claude }, codex: { command: codex } }), {});

  const shipped = JSON.parse(await readFile(path.join(root, "examples/plugins/issue-fix/profiles/banyandb.json"), "utf8")) as object;
  const launch = async (profile: ReturnType<typeof parseProfile>, role: FixRole) => {
    const result = await runner.runJob(
      { stageId: "s", kind: "agent", purpose: "review", readOnly: true, instruction: "unused", executor: { id: "graphloom.coding-agent/run", version: "1" }, input: roleInput(profile, role, "work") },
      { runId: "r", operationId: `op-${role}`, generation: 1, worktreePath: repo, artifactDir: dir, children: { callTool: async () => ({ status: "failed" as const, summary: "no tools" }), reserveModelCall: async () => true } },
    );
    expect(result.status, result.summary).toBe("ok");
    const recorded = result.evidence!.map((e) => (e.payload as { codingAgent?: { harness: string; settings: unknown } }).codingAgent).find(Boolean)!;
    const log = (await readFile(path.join(dir, `${recorded.harness === "codex" ? "codex" : "claude"}.log`), "utf8")).trim().split("\n");
    const { argv } = JSON.parse(log.at(-1)!) as { argv: string[] };
    const flag = (name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
    return { model: flag("--model"), effort: flag(recorded.harness === "codex" ? "--config" : "--effort"), settings: recorded.settings };
  };
  const set = (model: string, effort: string) => ({ model: { value: model, source: "job" }, effort: { value: effort, source: "job" } });

  const roles = parseProfile({
    ...shipped,
    harnesses: {
      implementer: { harness: "claude-code", model: "claude-sonnet-5-6", effort: "high" },
      verifier: { harness: "claude-code", model: "claude-sonnet-5-6", effort: "medium" },
      reviewer: { harness: "codex", model: "gpt-6.3-astra", effort: "medium" },
      arbiter: { harness: "codex", model: "gpt-6.3-astra", effort: "medium" },
    },
  });
  expect(await launch(roles, "implementer")).toEqual({ model: "claude-sonnet-5-6", effort: "high", settings: set("claude-sonnet-5-6", "high") });
  expect(await launch(roles, "verifier")).toEqual({ model: "claude-sonnet-5-6", effort: "medium", settings: set("claude-sonnet-5-6", "medium") });
  for (const role of ["reviewer", "arbiter"] as const) {
    expect(await launch(roles, role)).toEqual({ model: "gpt-6.3-astra", effort: 'model_reasoning_effort="medium"', settings: set("gpt-6.3-astra", "medium") });
  }

  // A profile of harness names launches as before: nothing but the arbiter's model and effort.
  const legacy = parseProfile(shipped);
  expect(await launch(legacy, "implementer")).toMatchObject({ model: undefined, effort: undefined, settings: { model: { source: "inherited" }, effort: { value: null, source: "inherited" } } });
  expect(await launch(legacy, "reviewer")).toMatchObject({ model: undefined, effort: undefined });
  expect(await launch(legacy, "arbiter")).toMatchObject({ model: "gpt-6-astra", effort: 'model_reasoning_effort="high"' });
});
