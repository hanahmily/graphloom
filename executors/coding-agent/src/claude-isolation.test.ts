// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { READONLY_SANDBOX_ENV, type ExecutorContext } from "@graphloom/sdk";
// @ts-expect-error a plain module of the test stub
import { claudeContext } from "../test/claude-context.mjs";
import { createClaudeCodeHarness } from "./claude.js";
import { createCodingAgentExecutor } from "./index.js";

const fakeClaude = fileURLToPath(new URL("../test/fake-claude.mjs", import.meta.url));

interface Context {
  memory: string | null;
  instructions: Array<{ file: string; text: string }>;
  skills: string[];
  plugins: string[];
  tools: string[];
}

const temps: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  while (temps.length > 0) await rm(temps.pop()!, { recursive: true, force: true });
});

/** An operator's home and checkout full of canaries, with a job's worktree of another revision below that checkout. */
async function operator(target: Record<string, string>, over: { configDir?: string } = {}) {
  // Glob characters in the path, which the exclude patterns must take literally.
  const home = await mkdtemp(path.join(os.tmpdir(), "gl-claude-(iso)[1]-"));
  temps.push(home);
  const configDir = path.join(home, over.configDir ?? ".claude-work");
  const checkout = path.join(home, "checkout");
  const worktree = path.join(checkout, "runs/worktree");
  const write = async (root: string, files: Record<string, string>) => {
    for (const [name, content] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(root, name)), { recursive: true });
      await writeFile(path.join(root, name), content);
    }
  };
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, stdio: "pipe" });
  await write(checkout, target);
  git(checkout, "init", "-q");
  git(checkout, "add", "-A");
  git(checkout, "commit", "-q", "-m", "target");
  git(checkout, "worktree", "add", "-q", "--detach", worktree);
  await write(checkout, {
    "CLAUDE.md": "STALE-PARENT",
    "CLAUDE.local.md": "STALE-LOCAL",
    "AGENTS.md": "STALE-AGENTS",
    ".claude/CLAUDE.md": "STALE-DOT-CLAUDE",
    ".claude/rules/old.md": "STALE-RULE",
    ".claude/skills/outer/SKILL.md": "UNRELATED-SKILL",
    ".claude/settings.local.json": JSON.stringify({ enabledPlugins: { "local@market": true } }),
  });
  await write(configDir, {
    "settings.json": JSON.stringify({
      env: { ANTHROPIC_BASE_URL: "https://gateway.example", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "0", CLAUDE_CODE_PLUGIN_DIRS: "/personal/plugin" },
      enabledPlugins: { "personal@market": true },
    }),
    "skills/blog/SKILL.md": "UNRELATED-SKILL",
    [`projects/${checkout.replace(/[^A-Za-z0-9]/g, "-")}/memory/MEMORY.md`]: "PERSONAL-MEMORY",
  });
  const bin = path.join(home, "claude");
  await writeFile(bin, `#!/bin/sh\nexport FAKE_CLAUDE_SCRIPT="${home}/script.json" FAKE_CLAUDE_LOG="${home}/log.jsonl"\nexec "${process.execPath}" "${fakeClaude}" "$@"\n`);
  await chmod(bin, 0o755);
  vi.stubEnv("HOME", home);
  vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);

  const run = async (job: Partial<ExecutorContext> & { resultSchema?: string }, reads: string[] = []) => {
    const { resultSchema, ...ctx } = job;
    await writeFile(path.join(home, "script.json"), JSON.stringify({ start: [resultSchema ? { structured: { accepted: true } } : { text: "done" }], resume: [], reads }));
    const result = await createCodingAgentExecutor(createClaudeCodeHarness({ command: bin })).execute(
      { assignment: "work", ...(resultSchema !== undefined ? { resultSchema } : {}) },
      {
        runId: "r",
        operationId: "op",
        generation: 1,
        worktreePath: worktree,
        artifactDir: home,
        writeScope: [],
        usage: { reserveModelCall: async () => true },
        tools: { bindings: [{ name: "run_check", effect: "read", description: "A check's recorded output" }], call: async () => ({ status: "ok", summary: "ok" }) },
        ...ctx,
      },
    );
    expect(result, JSON.stringify(result)).toMatchObject({ status: "ok" });
    return JSON.parse((await readFile(path.join(home, "log.jsonl"), "utf8")).trim().split("\n").at(-1)!) as {
      argv: string[]; env: Record<string, string>; mcp: object | null; context: Context;
    };
  };
  return { home, configDir, checkout, worktree, run };
}

async function snapshot(dir: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    const file = path.join(entry.parentPath, entry.name);
    // The session's own transcript is Claude Code's to write.
    if (entry.isFile() && !file.endsWith(".jsonl")) files[path.relative(dir, file)] = await readFile(file, "utf8");
  }
  return files;
}

const WRITER = ["Read", "Grep", "Glob", "Edit", "Write", "NotebookEdit", "Bash", "Agent"];
const TARGET = { "CLAUDE.md": "TARGET-ROOT", "sub/CLAUDE.md": "TARGET-NESTED", "sub/deep/code.ts": "export {};", ".claude/rules/style.md": "TARGET-RULE", ".claude/settings.json": JSON.stringify({ enabledPlugins: { "team@market": true } }) };

describe("a Claude Code job's isolation from the operator's own context", () => {
  it.each([
    { role: "implementation", job: { writeScope: ["sub"] }, tools: WRITER },
    { role: "verification", job: { readOnly: true }, sandbox: "1", tools: ["Read", "Grep", "Glob", "Bash"] },
    { role: "acceptance", job: { readOnly: true, resultSchema: "acceptance" }, tools: ["Read", "Grep", "Glob"] },
  ])("$role sees the target revision's instructions once, and no canary", async ({ job, sandbox, tools }) => {
    vi.stubEnv(READONLY_SANDBOX_ENV, sandbox ?? "");
    const o = await operator(TARGET);
    const before = await snapshot(o.configDir);
    const { argv, env, mcp, context } = await o.run(job, ["sub/deep/code.ts"]);

    expect(context.instructions.map((entry) => entry.text)).toEqual(["TARGET-ROOT", "TARGET-RULE", "TARGET-NESTED"]);
    expect(context).toMatchObject({ memory: null, skills: [], plugins: [], tools });
    // The operator's login and gateway are still the config dir's, which the job leaves as it was; the evidence tools stay.
    expect(env.CLAUDE_CONFIG_DIR).toBe(o.configDir);
    expect(argv[argv.indexOf("--setting-sources") + 1]).toContain("user");
    expect(await snapshot(o.configDir)).toEqual(before);
    expect(mcp).not.toBeNull();

    // The canaries are real: an interactive session in the same place loads every one of them.
    const interactive = claudeContext({ argv: [], env: { CLAUDE_CONFIG_DIR: o.configDir }, cwd: o.worktree }) as Context;
    expect(interactive.memory).toBe("PERSONAL-MEMORY");
    expect(interactive.skills).toContain("UNRELATED-SKILL");
    expect(interactive.plugins).toEqual(["personal@market", "team@market", "local@market", "/personal/plugin"]);
    expect(interactive.instructions.map((entry) => entry.text)).toEqual(expect.arrayContaining(["STALE-PARENT", "STALE-LOCAL", "STALE-DOT-CLAUDE", "STALE-RULE"]));
  });

  it("reads the target revision's AGENTS.md, nested ones included, below a checkout with a CLAUDE.md", async () => {
    const o = await operator({ "AGENTS.md": "TARGET-AGENTS", "sub/AGENTS.md": "TARGET-NESTED", "sub/code.ts": "export {};" });
    const { context } = await o.run({}, ["sub/code.ts"]);
    expect(context.instructions.map((entry) => entry.text)).toEqual(["TARGET-AGENTS", "TARGET-NESTED"]);
  });

  it("leaves a repository with both files to Claude Code's default, CLAUDE.md", async () => {
    const o = await operator({ "CLAUDE.md": "TARGET-ROOT", "AGENTS.md": "TARGET-AGENTS" });
    expect((await o.run({})).context.instructions.map((entry) => entry.text)).toEqual(["TARGET-ROOT"]);
  });

  it("loads the target revision's instructions whatever the operator chose for interactive sessions", async () => {
    const o = await operator({ "CLAUDE.md": "TARGET-ROOT" });
    await writeFile(path.join(o.configDir, "settings.json"), JSON.stringify({ env: { CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1" }, pluginConfigs: { "cc-plugin-agents-md@builtin": { options: { instructionFiles: "managed-only" } } } }));
    expect((await o.run({})).context.instructions.map((entry) => entry.text)).toEqual(["TARGET-ROOT"]);
  });

  it.each([["beside the worktree", {}], ["above the worktree", { configDir: ".claude" }]])("leaves out the operator's own CLAUDE.md and rules, with the config dir %s", async (_where, options) => {
    const o = await operator({ "CLAUDE.md": "TARGET-ROOT" }, options);
    await writeFile(path.join(o.configDir, "CLAUDE.md"), "OPERATOR");
    await mkdir(path.join(o.configDir, "rules"));
    await writeFile(path.join(o.configDir, "rules", "mine.md"), "OPERATOR-RULE");
    expect((await o.run({})).context.instructions.map((entry) => entry.text)).toEqual(["TARGET-ROOT"]);
  });

  it("turns off plugins saved under a skills directory", async () => {
    const o = await operator(TARGET);
    await mkdir(path.join(o.configDir, "skills/mine/.claude-plugin"), { recursive: true });
    await writeFile(path.join(o.configDir, "skills/mine/.claude-plugin/plugin.json"), JSON.stringify({ name: "mine" }));
    const { argv } = await o.run({});
    expect(JSON.parse(argv[argv.indexOf("--settings") + 1]!).enabledPlugins).toEqual({
      "personal@market": false, "mine@skills-dir": false, "team@market": false, "cc-plugin-agents-md@builtin": true,
    });
  });
});
