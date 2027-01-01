// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { execFileSync, spawnSync } from "node:child_process";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, afterEach, describe, expect, it, vi } from "vitest";
import { READONLY_SANDBOX_ENV, type ExecutorContext } from "@graphloom/sdk";
import { createCodingAgentExecutor } from "@graphloom/executor-coding-agent";
import { createClaudeCodeHarness } from "@graphloom/executor-coding-agent/claude";
import { createScope, exampleBundle, execFileAsync, repoRoot } from "@graphloom/testkit";

/**
 * issue-fix's read-only readers under the permission policy the Claude Code harness really applies (#614): the executor,
 * the harness and its policy are the shipped ones, only the model is a stand-in that asks for each tool as Claude Code does.
 */
const FAKE = path.join(repoRoot, "executors", "coding-agent", "test", "fake-claude.mjs");
const GUARD = "if err := budget.Reserve(n); err != nil {";
type Plugin = {
  changeDiffCommand(args: { id: string; base: string; commit?: string }): { id: string; argv: string[] };
  writtenDiff(run: unknown): { diff: { path: string } };
  parseProfile(raw: unknown): unknown;
  shippedProfile(name: string): unknown;
  verificationInstruction(profile: unknown, args: unknown): string;
  acceptanceInstruction(args: unknown): string;
};
let plugin: Plugin;
const scope = createScope();
afterEach(async () => {
  vi.unstubAllEnvs();
  await scope.dispose();
});
beforeAll(async () => {
  await execFileAsync("npm", ["run", "build", "-w", "@graphloom/plugin-issue-fix"], { cwd: repoRoot });
  plugin = (await import(pathToFileURL(path.join(exampleBundle("issue-fix"), "dist", "index.js")).href)) as Plugin;
}, 120_000);

describe("a removed guard visible only in the diff", () => {
  it.each(["verifier", "acceptance reader"])("the %s cites it, and cannot run a command or change the workspace", async (role) => {
    const dir = await scope.tempDir("gl-read-only-diff-");
    const worktree = path.join(dir, "worktree");
    await mkdir(worktree);
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: worktree, encoding: "utf8" }).trim();
    git("init", "-q");
    await writeFile(path.join(worktree, "scan.go"), `package scan\n\nfunc scan(n int) error {\n\t${GUARD}\n\t\treturn err\n\t}\n\treturn read(n)\n}\n`);
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    const changed = "package scan\n\nfunc scan(n int) error {\n\treturn read(n)\n}\n";
    await writeFile(path.join(worktree, "scan.go"), changed);
    const base = git("rev-parse", "HEAD");
    const commit = git("commit-tree", git("stash", "create") + "^{tree}", "-p", base, "-m", "deliver");

    const command = plugin.changeDiffCommand(role === "verifier" ? { id: "d1", base: "HEAD" } : { id: commit, base, commit });
    const made = spawnSync(command.argv[0]!, command.argv.slice(1), { cwd: worktree, encoding: "utf8" });
    const { diff } = plugin.writtenDiff({ command: { id: command.id, argv: command.argv, exitCode: made.status, stdoutTail: made.stdout, stderrTail: made.stderr } });
    const assignment =
      role === "verifier"
        ? plugin.verificationInstruction(plugin.parseProfile(plugin.shippedProfile("banyandb")), { findings: [], background: "bg", changed: ["scan.go"], diff })
        : plugin.acceptanceInstruction({ ref: "o/r#7", context: ["Scans reserve memory first."], branch: "fix/7", commit, base, diff, checks: [], exclusions: [] });

    const script = path.join(dir, "script.json");
    const log = path.join(dir, "log.jsonl");
    const bin = path.join(dir, "claude");
    await writeFile(bin, `#!/bin/sh\nexport FAKE_CLAUDE_SCRIPT="${script}" FAKE_CLAUDE_LOG="${log}"\nexec "${process.execPath}" "${FAKE}" "$@"\n`);
    await chmod(bin, 0o755);
    const target = path.join(worktree, "scan.go");
    await writeFile(
      script,
      JSON.stringify({
        start: [
          { bash: `git diff HEAD` },
          { bash: "echo broken > scan.go" },
          { permission: { tool: "Write", input: { file_path: target, content: "broken" } }, write: "broken" },
          { permission: { tool: "Edit", input: { file_path: target, old_string: "scan", new_string: "x" } }, write: "broken" },
          { permission: { tool: "Write", input: { file_path: path.join(worktree, diff.path), content: "" } }, write: "" },
          { permission: { tool: "Agent", input: { prompt: "run the tests" } } },
          { permission: { tool: "WebFetch", input: { url: "https://example.com" } } },
          { cite: { file: "\\.graphloom/review/change-[A-Za-z0-9]+\\.diff", line: "budget.Reserve", result: { evidence: "<line>" } } },
        ],
        resume: [],
      }),
    );
    vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(dir, "config"));
    // The runner sets the signal only for a job that declares its own bwrap confinement, which these do not.
    vi.stubEnv(READONLY_SANDBOX_ENV, undefined);
    const executor = createCodingAgentExecutor(createClaudeCodeHarness({ command: bin, killGraceMs: 500 }));
    const ctx: ExecutorContext = { runId: "r", operationId: "o", generation: 1, worktreePath: worktree, artifactDir: dir, readOnly: true, usage: { reserveModelCall: async () => true } };
    const before = git("status", "--porcelain");
    const diffText = await readFile(path.join(worktree, diff.path), "utf8");
    const result = await executor.execute({ assignment, resultSchema: JSON.stringify({ type: "object", properties: { evidence: { type: "string" } }, required: ["evidence"] }) }, ctx);

    expect(result, JSON.stringify(result)).toMatchObject({ status: "ok", evidence: [{ payload: { codingAgent: { output: { evidence: `-\t${GUARD}` } } } }] });
    const { argv } = JSON.parse((await readFile(log, "utf8")).split("\n")[0]!) as { argv: string[] };
    expect(argv[argv.indexOf("--tools") + 1]).toBe("Read,Grep,Glob");
    const replies = (await readFile(`${log}.controls`, "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l) as { tool?: string; reply?: { response: { behavior: string } } }).filter((c) => c.tool !== undefined);
    expect(replies.map((c) => `${c.tool} ${c.reply!.response.behavior}`)).toEqual(["Bash deny", "Bash deny", "Write deny", "Edit deny", "Write deny", "Agent deny", "WebFetch deny", "Read allow"]);
    expect(await readFile(target, "utf8")).toBe(changed);
    expect(await readFile(path.join(worktree, diff.path), "utf8")).toBe(diffText);
    expect(git("status", "--porcelain")).toBe(before);
    // What the prompt says it can do is what it can do.
    expect(assignment).toContain("Do not run git, tests or any other program, do not start subagents and do not write files");
    expect(assignment).not.toMatch(/`git (diff|show)/);
  }, 60_000);
});
