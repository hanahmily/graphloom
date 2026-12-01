// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * `graphloom doctor --task` (docs/design-release.md §4.4): the plugin's
 * environment checks, the supervisor selection `run` would make, and each
 * agent role the plugin declares in `GraphDefinition.agentRoles`, on a
 * fixture plugin and on issue-fix, with stub agents on a stubbed PATH.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { copyFile, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { createScope, copyBundle, HELLO_ACTIVE_VERSION, type TestScope } from "@graphloom/testkit";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { DoctorCheck, DoctorReport } from "../src/doctor.js";
import { STUB_SECRETS, makeDoctorEnv, removeDoctorBase, repoRoot, type DoctorEnv } from "./doctor-env.js";

afterAll(removeDoctorBase);
let scope: TestScope = createScope();
afterEach(async () => {
  await scope.dispose();
  scope = createScope();
});

const row = (report: DoctorReport, name: string): DoctorCheck => {
  const found = report.checks.find((c) => c.name === name);
  if (found === undefined) throw new Error(`no ${name} check in ${JSON.stringify(report.checks.map((c) => c.name))}`);
  return found;
};

async function repo(env: DoctorEnv): Promise<void> {
  const dir = path.join(env.root, "test-repo");
  await mkdir(dir);
  execFileSync("git", ["init", "-q"], { cwd: dir, env: env.env });
  execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "init"], { cwd: dir, env: env.env });
  await mkdir(path.join(env.root, "plugins"));
}

/** A copy of hello whose describe() declares `roles` and two environment checks, one failing, plus `extra` fields. */
async function fixturePlugin(roles: unknown[], extra: Record<string, unknown> = {}): Promise<string> {
  const bundle = await copyBundle(scope, path.join(repoRoot, "examples", "plugins", "hello"));
  await writeFile(
    path.join(bundle, "dist", "doctor-fixture.js"),
    `import { createGraph as base } from "./index.js";
export * from "./index.js";
export function createGraph() {
  const graph = base();
  const wrapped = Object.create(graph);
  wrapped.describe = async (config) => ({
    ...(await graph.describe(config)),
    environment: { checks: [{ id: "has-sh", argv: ["sh", "-c", "echo ok"] }, { id: "needs-docker", argv: ["sh", "-c", "echo docker is required >&2; exit 3"] }] },
    agentRoles: ${JSON.stringify(roles)},
    ...${JSON.stringify(extra)},
  });
  return wrapped;
}
`,
  );
  const manifestFile = path.join(bundle, "graphloom.manifest.json");
  const manifest = JSON.parse(await readFile(manifestFile, "utf8")) as { entryPoints: Record<string, string> };
  manifest.entryPoints.createGraph = "./dist/doctor-fixture.js";
  await writeFile(manifestFile, JSON.stringify(manifest, null, 2));
  return bundle;
}

async function doctorTask(env: DoctorEnv, task: string): Promise<{ report: DoctorReport; code: number; text: string }> {
  const json = await env.run(["doctor", "--task", task, "--json"]);
  const text = await env.run(["doctor", "--task", task]);
  for (const secret of Object.values(STUB_SECRETS)) expect(json.stdout + text.stdout).not.toContain(secret);
  expect(json.stdout, json.stderr).not.toBe("");
  return { report: JSON.parse(json.stdout) as DoctorReport, code: json.code, text: text.stdout };
}

describe("graphloom doctor --task", () => {
  it("on a fixture plugin: environment checks, the supervisor selection, and each role with its alternatives", async () => {
    const env = await makeDoctorEnv({ codex: "loggedout", piEnv: true });
    await repo(env);
    await mkdir(path.dirname(env.runnerFile), { recursive: true });
    await writeFile(env.runnerFile, JSON.stringify({ harness: "claude-code", harnesses: ["claude-code", "pi"], allowUnrestricted: true, pi: { provider: "minimax-cn", modelId: "MiniMax-M3" } }));
    await writeFile(env.supervisorFile, JSON.stringify({ provider: "minimax-cn", modelId: "MiniMax-M3" }));
    const bundle = await fixturePlugin([
      { role: "writer", harness: "codex", access: "write", setting: "roles.writer" },
      { role: "grader", harness: "codex", access: "read", setting: "roles.grader" },
      { role: "checker", harness: "claude-code", access: "read", setting: "roles.checker" },
      { role: "auditor", harness: "claude-code", access: "read", distinctFrom: ["checker"], setting: "roles.auditor" },
      { role: "builder", harness: "pi", access: "write" },
    ]);
    await symlink(bundle, path.join(env.root, "plugins", "hello"));
    await writeFile(path.join(env.root, "task.yaml"), `graph: hello\nrepo: ./test-repo\nrequest: "Create GREETING.txt"\n`);

    const { report, code, text } = await doctorTask(env, "task.yaml");
    expect(code).toBe(1);
    expect(row(report, "plugin")).toMatchObject({ status: "pass", detail: HELLO_ACTIVE_VERSION });
    expect(row(report, "environment has-sh")).toMatchObject({ status: "pass", detail: "ok" });
    expect(row(report, "environment needs-docker")).toMatchObject({ status: "fail", detail: expect.stringContaining("docker is required"), fix: expect.stringContaining("graphloom check") });
    expect(row(report, "supervisor selection")).toMatchObject({ status: "pass", detail: expect.stringContaining("pi (minimax-cn/MiniMax-M3") });

    // A read-only harness on a write role.
    expect(row(report, "role writer")).toMatchObject({
      status: "fail",
      detail: "writer: codex (write): codex serves read-only jobs only; alternatives: claude-code, pi",
      fix: `set roles.writer to "claude-code" or "pi" in the task's config`,
    });
    // An unavailable role harness.
    expect(row(report, "role grader")).toMatchObject({
      status: "fail",
      detail: expect.stringContaining("codex is not available: not logged in (codex login status); alternatives: claude-code, pi"),
      fix: `set roles.grader to "claude-code" or "pi" in the task's config, or codex login`,
    });
    expect(row(report, "role checker").status).toBe("pass");
    // A distinctFrom conflict.
    expect(row(report, "role auditor")).toMatchObject({
      status: "fail",
      detail: "auditor: claude-code (read): it must not share its harness with checker; alternatives: pi",
      fix: `set roles.auditor to "pi" in the task's config`,
    });
    expect(row(report, "role builder")).toMatchObject({ status: "pass", detail: "builder: pi (write); enabled and available; alternatives: claude-code" });
    expect(text).toMatch(/^Task$/m);
    expect(text).toContain('fix: set roles.auditor to "pi" in the task\'s config');
  });

  it("probes the supervisor on the model the plugin's hint makes run start on, as run does", async () => {
    // MiniMax has a credential, DeepSeek none; the operator lists MiniMax first, the plugin hints DeepSeek.
    const env = await makeDoctorEnv({ claude: "missing", codex: "missing", piEnv: true });
    await repo(env);
    await mkdir(path.dirname(env.runnerFile), { recursive: true });
    await writeFile(env.runnerFile, JSON.stringify({ harness: "pi", allowUnrestricted: true, pi: { provider: "minimax-cn", modelId: "MiniMax-M3" } }));
    await writeFile(env.supervisorFile, JSON.stringify({ harnesses: ["pi"], pi: { provider: "minimax-cn", modelId: "MiniMax-M3", models: ["deepseek/deepseek-v4-pro"] } }));
    const bundle = await fixturePlugin([], { supervisor: { harnesses: ["pi"], models: { pi: ["deepseek/deepseek-v4-pro"] } } });
    await symlink(bundle, path.join(env.root, "plugins", "hello"));
    await writeFile(path.join(env.root, "task.yaml"), `graph: hello\nrepo: ./test-repo\nrequest: "Create GREETING.txt"\n`);

    const { report } = await doctorTask(env, "task.yaml");
    // Without the task, the operator's own first model: available.
    expect(row(report, "supervisor pi")).toMatchObject({ status: "pass", detail: expect.stringContaining("minimax-cn/MiniMax-M3") });
    // For the task, run would start on the hinted DeepSeek model and refuse it for want of a credential.
    expect(row(report, "supervisor selection")).toMatchObject({
      status: "warn",
      detail: expect.stringMatching(/^none: no enabled harness is available \(pi: credential unavailable for provider deepseek/),
      fix: expect.stringContaining("export DEEPSEEK_API_KEY=<key>"),
    });
  });

  it("on issue-fix on a host with only Claude Code: the reviewer needs Codex (codex login) or a profile change", async () => {
    const env = await makeDoctorEnv({ codex: "loggedout" });
    await repo(env);
    await symlink(path.join(repoRoot, "examples", "plugins", "issue-fix"), path.join(env.root, "plugins", "issue-fix"));
    await mkdir(path.join(env.root, "profiles"));
    await copyFile(path.join(repoRoot, "examples", "plugins", "issue-fix", "profiles", "graphloom.json"), path.join(env.root, "profiles", "graphloom.json"));
    await writeFile(path.join(env.root, "issue-fix-task.yaml"), `graph: issue-fix\nrepo: ./test-repo\nconfig: profiles/graphloom.json\nrequest: "Fix hanahmily/graphloom#1"\n`);
    await mkdir(path.dirname(env.runnerFile), { recursive: true });
    await writeFile(env.runnerFile, JSON.stringify({ harness: "claude-code", allowUnrestricted: true }));

    const issueFixVersion = (JSON.parse(readFileSync(path.join(repoRoot, "examples", "plugins", "issue-fix", "graphloom.manifest.json"), "utf8")) as { version: string }).version;
    const { report, code } = await doctorTask(env, "issue-fix-task.yaml");
    expect(code).toBe(1);
    expect(row(report, "plugin").detail).toBe(`issue-fix@${issueFixVersion}`);
    // The plugin's own checks: GraphLoom runs on its bundled Node, but this target repository needs one.
    expect(row(report, "environment node")).toMatchObject({ status: "fail", detail: expect.stringContaining("Node.js >= 22 is required") });
    expect(row(report, "environment ocr").status).toBe("pass");
    expect(row(report, "environment claude").status).toBe("pass");
    expect(row(report, "environment codex")).toMatchObject({ status: "fail", detail: expect.stringContaining("Codex is not logged in") });
    expect(row(report, "supervisor selection")).toMatchObject({ status: "warn", fix: "graphloom setup" });
    expect(row(report, "role implementer")).toMatchObject({ status: "pass" });
    expect(row(report, "role reviewer")).toMatchObject({
      status: "fail",
      detail: "reviewer: codex (read): codex is not available: not logged in (codex login status); alternatives: none",
      fix: "codex login",
    });
    expect(row(report, "role verifier")).toMatchObject({ status: "pass" });
    // issue-fix 0.17.0: the arbiter's harness (harnesses.arbiter, Codex in every shipped profile) is checked too.
    // It names no distinctFrom, so Claude Code is an alternative, unlike for the reviewer's verifier pairing.
    expect(row(report, "role arbiter")).toMatchObject({
      status: "fail",
      detail: "arbiter: codex (read): codex is not available: not logged in (codex login status); alternatives: claude-code",
      fix: expect.stringMatching(/^set harnesses\.arbiter to "claude-code" in .*profiles\/graphloom\.json, or codex login$/),
    });
  });

  it("on issue-fix: a context document the repository no longer has at the base commit fails doctor --task and check, by name", async () => {
    const env = await makeDoctorEnv({});
    const dir = path.join(env.root, "test-repo");
    await mkdir(path.join(dir, "docs"), { recursive: true });
    await mkdir(path.join(dir, ".claude", "skills", "build"), { recursive: true });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, env: env.env, encoding: "utf8" }).trim();
    git("init", "-q");
    await writeFile(path.join(dir, "docs", "design.md"), "design\n");
    await writeFile(path.join(dir, ".claude", "skills", "build", "SKILL.md"), "build\n");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    const withSkill = git("rev-parse", "HEAD");
    // The repository removes the skill the profile still names.
    git("rm", "-q", ".claude/skills/build/SKILL.md");
    git("commit", "-q", "-m", "drop the build skill");
    const base = git("rev-parse", "HEAD");
    await mkdir(path.join(env.root, "plugins"));
    await symlink(path.join(repoRoot, "examples", "plugins", "issue-fix"), path.join(env.root, "plugins", "issue-fix"));
    await mkdir(path.join(env.root, "profiles"));
    const profile = JSON.parse(await readFile(path.join(repoRoot, "examples", "plugins", "issue-fix", "profiles", "graphloom.json"), "utf8")) as { issues: Record<string, unknown> };
    profile.issues.context = [{ path: "docs/design.md" }, { path: ".claude/skills/build/SKILL.md" }];
    await writeFile(path.join(env.root, "profiles", "graphloom.json"), JSON.stringify(profile));
    await writeFile(path.join(env.root, "task.yaml"), `graph: issue-fix\nrepo: ./test-repo\nconfig: profiles/graphloom.json\nrequest: "Fix hanahmily/graphloom#1"\n`);
    const missing = `context documents missing at the base commit ${base}: .claude/skills/build/SKILL.md (`;

    const { report, code } = await doctorTask(env, "task.yaml");
    expect(code).toBe(1);
    expect(row(report, "environment context-documents")).toMatchObject({ status: "fail", detail: expect.stringContaining(missing) });
    // The reason leads the detail, so the hub preflight's one line names the document.
    expect(row(report, "environment context-documents").detail.startsWith(missing)).toBe(true);
    const checked = await env.run(["check", "task.yaml"]);
    expect(checked.code).toBe(1);
    expect((JSON.parse(checked.stdout) as { problems: string[] }).problems).toContainEqual(expect.stringContaining(`environment check context-documents failed: ${missing}`));

    // A task based on the commit that still has the skill passes the check, whatever HEAD holds.
    await writeFile(path.join(env.root, "based.yaml"), `graph: issue-fix\nrepo: ./test-repo\nbase: ${withSkill}\nconfig: profiles/graphloom.json\nrequest: "Fix hanahmily/graphloom#1"\n`);
    expect(row((await doctorTask(env, "based.yaml")).report, "environment context-documents").status).toBe("pass");
  });

  it("names a plugin that cannot be loaded", async () => {
    const env = await makeDoctorEnv({});
    await repo(env);
    await writeFile(path.join(env.root, "task.yaml"), `graph: nowhere\nrepo: ./test-repo\nrequest: "x"\n`);
    const { report, code } = await doctorTask(env, "task.yaml");
    expect(code).toBe(1);
    expect(row(report, "plugin")).toMatchObject({ status: "fail", fix: expect.stringContaining("graphloom check") });
  });
});
