// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { confinementUnsupported, createBuiltinExecutorRunner, hasPrivateTmp } from "@graphloom/runner";
import { boundedInputShape, jsonSchemaProblem, REHEARSAL_ONLY_ENV, type ExecutorContext } from "@graphloom/sdk";
import { COMMAND_INPUT_SHAPE, COMMAND_RUN_ID, commandInputProblem, commandSucceeded, createCommandExecutor, isCommandInput, type CommandOutcome } from "./run.js";

let dir: string;
let ctx: ExecutorContext;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "gl-command-"));
  ctx = { runId: "r1", operationId: "op-1", generation: 1, worktreePath: dir, artifactDir: path.join(dir, ".artifacts") };
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

function outcomes(result: unknown): CommandOutcome[] {
  const evidence = (result as { evidence: Array<{ kind: string; payload: { command: CommandOutcome } }> }).evidence;
  expect(evidence.every((e) => e.kind === "command")).toBe(true);
  return evidence.map((e) => e.payload.command);
}

const executor = createCommandExecutor();

describe("command executor", () => {
  it("runs commands in the workspace and records exit codes and output", async () => {
    await writeFile(path.join(dir, "marker.txt"), "here\n");
    const result = await executor.execute(
      { commands: [{ id: "cat", argv: ["cat", "marker.txt"] }, { id: "err", argv: ["sh", "-c", "echo oops >&2"] }] },
      ctx,
    );
    const [cat, err] = outcomes(result);
    expect(cat).toMatchObject({ id: "cat", exitCode: 0, stdoutTail: "here\n", timedOut: false });
    expect(err).toMatchObject({ exitCode: 0, stderrTail: "oops\n" });
    expect((result as { status: string }).status).toBe("ok");
  });

  it("reports a non-zero exit as an observation and skips the rest", async () => {
    const result = await executor.execute(
      { commands: [{ id: "fail", argv: ["sh", "-c", "exit 3"] }, { id: "never", argv: ["true"] }] },
      ctx,
    );
    const recorded = outcomes(result);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ id: "fail", exitCode: 3 });
    expect(commandSucceeded(recorded[0]!)).toBe(false);
    expect(result).toMatchObject({ status: "ok", summary: "fail exited 3; 1 not run" });
  });

  it("keeps going after a failure when asked", async () => {
    const result = await executor.execute(
      { commands: [{ id: "fail", argv: ["false"] }, { id: "after", argv: ["true"] }], continueOnFailure: true },
      ctx,
    );
    expect(outcomes(result).map((o) => [o.id, o.exitCode])).toEqual([["fail", 1], ["after", 0]]);
  });

  it("never hands a command the variables that configure a rehearsal's stand-ins (#187)", async () => {
    for (const name of REHEARSAL_ONLY_ENV) vi.stubEnv(name, "hostile");
    vi.stubEnv("GRAPHLOOM_CLAUDE_BIN", "/bin/claude");
    const [seen] = outcomes(await executor.execute({ commands: [{ id: "env", argv: ["env"] }], env: { GRAPHLOOM_CODEX_HOME: "/codex" } }, ctx));
    expect(seen!.stdoutTail).not.toMatch(/GRAPHLOOM_REHEARSAL/);
    // What environment checks legitimately read still arrives, from the host and from the binding.
    expect(seen!.stdoutTail).toContain("GRAPHLOOM_CLAUDE_BIN=/bin/claude");
    expect(seen!.stdoutTail).toContain("GRAPHLOOM_CODEX_HOME=/codex");
    expect(seen!.stdoutTail).toContain("GRAPHLOOM_REPORT_FILE=");
  });

  it("records a program that is not installed", async () => {
    const [missing] = outcomes(await executor.execute({ commands: [{ id: "go", argv: ["no-such-program-gl"] }] }, ctx));
    expect(missing!.spawnError).toMatch(/ENOENT/);
    expect(commandSucceeded(missing!)).toBe(false);
  });

  it("stops a command that outlives its timeout, including what it started", async () => {
    const pidFile = path.join(dir, "child.pid");
    const [slow] = outcomes(
      await executor.execute(
        { commands: [{ id: "slow", argv: ["sh", "-c", `sleep 30 & echo $! > ${pidFile}; wait`], timeoutMs: 300 }] },
        ctx,
      ),
    );
    expect(slow).toMatchObject({ timedOut: true, exitCode: null });
    const grandchild = Number(await readFile(pidFile, "utf8"));
    expect(() => process.kill(grandchild, 0)).toThrow();
  });

  it("does not settle a stop until a descendant that ignores SIGTERM is gone", async () => {
    const pidFile = path.join(dir, "stubborn.pid");
    const stubborn = `trap '' TERM; echo \\$\\$ > ${pidFile}; exec sleep 30`;
    const abort = new AbortController();
    const running = executor.execute(
      { commands: [{ id: "long", argv: ["sh", "-c", `sh -c "${stubborn}" >/dev/null 2>&1 </dev/null & wait`] }] },
      { ...ctx, signal: abort.signal },
    );
    while ((await readFile(pidFile, "utf8").catch(() => "")).trim() === "") await new Promise((r) => setTimeout(r, 20));
    abort.abort();
    const [long] = outcomes(await running);
    expect(long).toMatchObject({ aborted: true });
    const pid = Number(await readFile(pidFile, "utf8"));
    expect(() => process.kill(pid, 0)).toThrow();
  }, 20_000);

  it("stops what a command left running in the background once it exits", async () => {
    const pidFile = path.join(dir, "stray.pid");
    const [quick] = outcomes(
      await executor.execute(
        { commands: [{ id: "quick", argv: ["sh", "-c", `sh -c "echo \\$\\$ > ${pidFile}; exec sleep 30" >/dev/null 2>&1 & while [ ! -s ${pidFile} ]; do sleep 0.02; done`] }] },
        ctx,
      ),
    );
    expect(quick).toMatchObject({ exitCode: 0 });
    const pid = Number(await readFile(pidFile, "utf8"));
    expect(() => process.kill(pid, 0)).toThrow();
  }, 20_000);

  it("finishes a command whose background descendant still holds its output pipes", async () => {
    const pidFile = path.join(dir, "holder.pid");
    const started = Date.now();
    const [quick] = outcomes(
      await executor.execute(
        { commands: [{ id: "quick", argv: ["sh", "-c", `sleep 3 & echo $! > ${pidFile}; echo done; exit 0`], timeoutMs: 150 }] },
        ctx,
      ),
    );
    expect(quick).toMatchObject({ exitCode: 0, timedOut: false, stdoutTail: "done\n" });
    expect(commandSucceeded(quick!)).toBe(true);
    expect(Date.now() - started).toBeLessThan(2_500);
    const pid = Number(await readFile(pidFile, "utf8"));
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it("does not start a command when the job is aborted while it is being set up", async () => {
    const marker = path.join(dir, "started");
    const abort = new AbortController();
    const running = executor.execute({ commands: [{ id: "touch", argv: ["sh", "-c", `touch ${marker}`] }] }, { ...ctx, signal: abort.signal });
    abort.abort();
    const [touch] = outcomes(await running);
    expect(touch).toMatchObject({ aborted: true, exitCode: null });
    await expect(readFile(marker)).rejects.toThrow();
  });

  it("stops when the job is aborted", async () => {
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 200);
    const result = await executor.execute(
      { commands: [{ id: "long", argv: ["sleep", "30"] }, { id: "next", argv: ["true"] }] },
      { ...ctx, signal: abort.signal },
    );
    const recorded = outcomes(result);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ aborted: true });
  });

  it("keeps only the tail of long output and of the report file", async () => {
    const [big] = outcomes(
      await executor.execute(
        {
          commands: [
            {
              id: "big",
              argv: ["sh", "-c", 'head -c 20000 /dev/zero | tr "\\0" a; printf END; head -c 100000 /dev/zero | tr "\\0" b > "$GRAPHLOOM_REPORT_FILE"; printf REPORT_END >> "$GRAPHLOOM_REPORT_FILE"'],
            },
          ],
        },
        ctx,
      ),
    );
    expect(big!.stdoutTail.startsWith("…")).toBe(true);
    expect(big!.stdoutTail.endsWith("END")).toBe(true);
    expect(Buffer.byteLength(big!.stdoutTail)).toBeLessThanOrEqual(8_192 + 3);
    expect(big!.report!.truncated).toBe(true);
    expect(big!.report!.text.endsWith("REPORT_END")).toBe(true);
    expect(big!.report!.text.length).toBe(65_536);
  });

  it("passes extra environment variables and gives each command its own report file", async () => {
    const [first, second] = outcomes(
      await executor.execute(
        {
          env: { GL_GREETING: "hi" },
          commands: [
            { id: "one", argv: ["sh", "-c", 'echo "$GL_GREETING one" > "$GRAPHLOOM_REPORT_FILE"'] },
            { id: "two", argv: ["sh", "-c", "true"] },
          ],
        },
        ctx,
      ),
    );
    expect(first!.report).toEqual({ text: "hi one\n", truncated: false });
    expect(second!.report).toBeUndefined();
  });

  it("rejects malformed input", () => {
    const valid = executor.inputSchema!;
    expect(valid({ commands: [{ id: "a", argv: ["true"] }] })).toBe(true);
    expect(valid({ commands: [] })).toBe(false);
    expect(valid({ commands: [{ id: "a", argv: [] }] })).toBe(false);
    expect(valid({ commands: [{ id: "a", argv: ["true"] }, { id: "a", argv: ["true"] }] })).toBe(false);
    expect(valid({ commands: [{ id: "a b", argv: ["true"] }] })).toBe(false);
    expect(valid({ commands: [{ id: "a", argv: ["true"] }], env: { GRAPHLOOM_REPORT_FILE: "/etc/passwd" } })).toBe(false);
  });
});

describe("command input problems and declared shape", () => {
  it("reports the first failing path and its rule", () => {
    expect(commandInputProblem({ commands: [{ id: "a", argv: ["true"] }] })).toBeUndefined();
    expect(commandInputProblem(null)).toBe("input: must be an object");
    expect(commandInputProblem({ argv: { item: ["go"] } })).toBe("commands: required, an array of 1-16 {id, argv} objects (got only: argv)");
    expect(commandInputProblem({ commands: [] })).toBe("commands: must be an array of 1-16 {id, argv} objects");
    expect(commandInputProblem({ commands: [{ argv: ["true"] }] })).toBe("commands[0].id: required string");
    expect(commandInputProblem({ commands: [{ id: "a", argv: { item: ["go"] } }] })).toBe(
      'commands[0].argv: must be an array of strings, e.g. ["go","env"] (got object)',
    );
    expect(commandInputProblem({ commands: [{ id: "a", argv: ["go", 1] }] })).toMatch(/^commands\[0\]\.argv\[1\]: must be a string/);
    expect(commandInputProblem({ commands: [{ id: "a", argv: ["x"] }, { id: "a", argv: ["x"] }] })).toMatch(/^commands\[1\]\.id: duplicate/);
    expect(commandInputProblem({ commands: [{ id: "a", argv: ["x"] }], env: { GRAPHLOOM_REPORT_FILE: "x" } })).toMatch(/^env\.GRAPHLOOM_REPORT_FILE: reserved/);
  });

  it("agrees with the predicate, which stays authoritative", () => {
    for (const v of [{}, { commands: [] }, { commands: [{ id: "a", argv: ["true"] }] }, { commands: "x" }]) {
      expect(isCommandInput(v)).toBe(commandInputProblem(v) === undefined);
    }
  });

  it("declares a schema and an example that the predicate accepts", () => {
    expect(isCommandInput(COMMAND_INPUT_SHAPE.example)).toBe(true);
    expect(COMMAND_INPUT_SHAPE.schema.required).toEqual(["commands"]);
    expect(boundedInputShape(COMMAND_INPUT_SHAPE)).toEqual(COMMAND_INPUT_SHAPE);
  });

  it("publishes the command-id pattern its validator applies: the same ids are accepted and rejected", () => {
    const pattern = COMMAND_INPUT_SHAPE.schema.properties.commands.items.properties.id.pattern;
    // A JSON Schema pattern carries no flags: read it as an agent or a guard would.
    const published = new RegExp(pattern, "u");
    const ids = ["a", "go-env", "search-S1", "Search", "S1", "metrics-diff-ab", "x.y_z", "0", "A".repeat(64), "a".repeat(65), "", "-a", ".a", "_a", "a b", "a/b", "é", "a:b"];
    for (const id of ids) {
      const valid = commandInputProblem({ commands: [{ id, argv: ["true"] }] }) === undefined;
      expect(published.test(id), id).toBe(valid);
      expect(jsonSchemaProblem(COMMAND_INPUT_SHAPE.schema as unknown as Record<string, unknown>, { commands: [{ id, argv: ["true"] }] }) === undefined, id).toBe(valid);
    }
    expect(published.test("search-S1")).toBe(true);
  });
});

describe("command executor package", () => {
  it("is served in its own executor process by the built-in runner", async () => {
    // The executor process loads the built entry module, so use the built manifest.
    const { commandBinding, commandExecutorPackage } = await import("../dist/package.js");
    const runner = createBuiltinExecutorRunner({
      packages: [{ manifest: commandExecutorPackage, ...commandBinding() }],
      fallback: { runJob: async () => { throw new Error("not served"); } },
    });
    const result = await runner.runJob(
      {
        stageId: "fix",
        kind: "command",
        purpose: "check",
        instruction: "print the working directory",
        readOnly: true,
        input: { commands: [{ id: "pwd", argv: ["pwd"] }] },
      },
      { runId: "r1", operationId: "op-2", generation: 1, worktreePath: dir, artifactDir: path.join(dir, ".artifacts") },
    );
    expect(result).toMatchObject({ status: "ok", summary: "1 command(s) succeeded" });
    const outcome = (result.evidence![0]!.payload as { command: CommandOutcome }).command;
    expect(outcome.stdoutTail.trim()).toBe(await realpath(dir));
    const described = await runner.describeExecutors!();
    expect(described.map((d) => d.id)).toContain(COMMAND_RUN_ID);
    // The input shape the executor process declared reaches the catalog as data.
    expect(described.find((d) => d.id === COMMAND_RUN_ID)?.inputShape).toEqual(COMMAND_INPUT_SHAPE);
  });

  it("gives every command the agent locations it is bound with, and nothing else", async () => {
    const { commandBinding, commandExecutorPackage } = await import("../dist/package.js");
    const env = { GRAPHLOOM_CODEX_BIN: "/opt/codex/bin/codex", GRAPHLOOM_CODEX_HOME: "/srv/codex-home" };
    const runner = createBuiltinExecutorRunner({
      packages: [{ manifest: commandExecutorPackage, ...commandBinding({ env }) }],
      fallback: { runJob: async () => { throw new Error("not served"); } },
    });
    const result = await runner.runJob(
      {
        stageId: "fix",
        kind: "command",
        purpose: "check",
        instruction: "print the Codex location",
        readOnly: true,
        input: { commands: [{ id: "where", argv: ["sh", "-c", 'printf "%s %s" "$GRAPHLOOM_CODEX_BIN" "$GRAPHLOOM_CODEX_HOME"'] }] },
      },
      { runId: "r1", operationId: "op-3", generation: 1, worktreePath: dir, artifactDir: path.join(dir, ".artifacts") },
    );
    expect((result.evidence![0]!.payload as { command: CommandOutcome }).command.stdoutTail).toBe("/opt/codex/bin/codex /srv/codex-home");
    expect(() => commandBinding({ env: { GITHUB_TOKEN: "t" } })).toThrow('does not accept configuration "GITHUB_TOKEN"');
  });
});

describe("links a job planted in the artifact directory", () => {
  it("are never followed: nothing is created, read or removed outside it, at any level", async () => {
    const outside = path.join(dir, "host");
    for (const level of [["reports"], ["reports", "op-1"]]) {
      await rm(ctx.artifactDir, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
      await mkdir(path.join(outside, "e2e.artifacts"), { recursive: true });
      await writeFile(path.join(outside, "e2e.artifacts", "host-file"), "the operator's");
      await mkdir(path.join(ctx.artifactDir, ...level.slice(0, -1)), { recursive: true });
      // An earlier confined job left a link where the executor creates its directories.
      await symlink(outside, path.join(ctx.artifactDir, ...level));
      const run = executor.execute({ commands: [{ id: "e2e", argv: ["sh", "-c", "echo hi > \"$GRAPHLOOM_ARTIFACT_DIR/x\""] }] }, ctx);
      await expect(run).rejects.toThrow(/is not a real directory/);
      expect((await readdir(outside)).sort()).toEqual(["e2e.artifacts"]);
      expect(await readdir(path.join(outside, "e2e.artifacts"))).toEqual(["host-file"]);
    }
  });

  it("never blocks on a FIFO a command left as its report", async () => {
    const [out] = outcomes(await executor.execute({ commands: [{ id: "fifo", argv: ["sh", "-c", 'rm -f "$GRAPHLOOM_REPORT_FILE"; mkfifo "$GRAPHLOOM_REPORT_FILE"'] }] }, ctx));
    expect(out).toMatchObject({ exitCode: 0 });
    expect(out!.report).toBeUndefined();
  }, 10_000);

  it("keeps nothing and removes nothing when the command swaps its directories for a link", async () => {
    const outside = path.join(dir, "host");
    await mkdir(path.join(outside, "e2e.artifacts"), { recursive: true });
    await writeFile(path.join(outside, "e2e.artifacts", "host-file"), "the operator's");
    // The command moves its own operation directory away and leaves a link to a host directory in its place.
    const swap = `d=$(dirname "$GRAPHLOOM_ARTIFACT_DIR"); mv "$d" "$d.moved"; ln -s "${outside}" "$d"; exit 1`;
    const [e2e] = outcomes(await executor.execute({ commands: [{ id: "e2e", argv: ["sh", "-c", swap] }] }, ctx));
    expect(e2e!.artifacts).toMatchObject({ files: [], unreadable: expect.stringMatching(/is not a real directory/) });
    expect(await readFile(path.join(outside, "e2e.artifacts", "host-file"), "utf8")).toBe("the operator's");
  });
});

describe("a failing check's output and artifacts", () => {
  // The shape of an e2e check: it saves what a person would read, prints, fails, and its cleanup trap deletes the rest.
  const failingCheck = [
    'mkdir -p "$PWD/cluster"; echo pod-log > "$PWD/cluster/pod.log"',
    'trap \'rm -rf "$PWD/cluster"; echo cleaned >&2\' EXIT',
    'mkdir -p "$GRAPHLOOM_ARTIFACT_DIR/kubectl"',
    'printf "NAME READY\\nagent-0 0/1 CrashLoopBackOff\\n" > "$GRAPHLOOM_ARTIFACT_DIR/kubectl/pods.txt"',
    'cp "$PWD/cluster/pod.log" "$GRAPHLOOM_ARTIFACT_DIR/agent.log"',
    'head -c 5000 /dev/zero | tr "\\0" x > "$GRAPHLOOM_ARTIFACT_DIR/zz-big.txt"',
    "ln -s /etc/passwd \"$GRAPHLOOM_ARTIFACT_DIR/link\"",
    "echo building; echo 'error: timed out waiting for the condition' >&2; exit 2",
  ].join("\n");

  it("records the output tails and cites the saved artifacts, which stay in the run's state", async () => {
    const result = await executor.execute({ commands: [{ id: "e2e", argv: ["sh", "-c", failingCheck] }] }, ctx);
    const [e2e] = outcomes(result);
    expect(e2e).toMatchObject({ exitCode: 2, stdoutTail: "building\n" });
    expect(e2e!.stderrTail).toBe("error: timed out waiting for the condition\ncleaned\n");
    const artifacts = e2e!.artifacts!;
    expect(artifacts.dir).toBe(path.join(ctx.artifactDir, "reports", "op-1", "e2e.artifacts"));
    // Regular files in path order, each with its size, digest and a bounded text tail; the link is removed, not followed.
    expect(artifacts.files.map((f) => f.path)).toEqual(["agent.log", "kubectl/pods.txt", "zz-big.txt"]);
    expect(artifacts.dropped).toBe(1);
    const pods = artifacts.files[1]!;
    const content = "NAME READY\nagent-0 0/1 CrashLoopBackOff\n";
    expect(pods).toEqual({
      path: "kubectl/pods.txt",
      bytes: Buffer.byteLength(content),
      sha256: createHash("sha256").update(content).digest("hex"),
      tail: content,
    });
    expect(artifacts.files[0]).toMatchObject({ tail: "pod-log\n" });
    expect(artifacts.files[2]).toMatchObject({ bytes: 5000, truncated: true });
    expect(artifacts.files[2]!.tail).toHaveLength(2048);
    // Kept after the job, though the check's own cleanup removed the cluster's files.
    expect(await readFile(path.join(artifacts.dir, "kubectl", "pods.txt"), "utf8")).toBe(content);
    await expect(lstat(path.join(artifacts.dir, "link"))).rejects.toThrow();
    // The outcome, the artifacts and the output come before the long argv in the record.
    const keys = Object.keys(e2e!);
    expect(keys.indexOf("artifacts")).toBeLessThan(keys.indexOf("stderrTail"));
    expect(keys.indexOf("stdoutTail")).toBeLessThan(keys.indexOf("argv"));
  });

  it("starts each command with an empty artifact directory and cites none when it saved nothing", async () => {
    const stale = path.join(ctx.artifactDir, "reports", "op-1", "quiet.artifacts");
    await mkdir(stale, { recursive: true });
    await writeFile(path.join(stale, "old.txt"), "from an earlier attempt\n");
    const [quiet] = outcomes(await executor.execute({ commands: [{ id: "quiet", argv: ["sh", "-c", 'ls -A "$GRAPHLOOM_ARTIFACT_DIR"; exit 1'] }] }, ctx));
    expect(quiet).toMatchObject({ exitCode: 1, stdoutTail: "" });
    expect(quiet!.artifacts).toBeUndefined();
  });

  it("reads and removes nothing through an artifact directory the command replaced with a link", async () => {
    const victim = path.join(dir, "victim");
    await mkdir(victim);
    await writeFile(path.join(victim, "keep.txt"), "important\n");
    await symlink("keep.txt", path.join(victim, "keep-link"));
    const [swap] = outcomes(
      await executor.execute({ commands: [{ id: "swap", argv: ["sh", "-c", `rmdir "$GRAPHLOOM_ARTIFACT_DIR"; ln -s ${victim} "$GRAPHLOOM_ARTIFACT_DIR"`] }] }, ctx),
    );
    expect(swap!.artifacts).toMatchObject({ files: [], unreadable: expect.stringContaining("symbolic link") });
    expect(await readFile(path.join(victim, "keep.txt"), "utf8")).toBe("important\n");
    expect((await lstat(path.join(victim, "keep-link"))).isSymbolicLink()).toBe(true);
    await expect(lstat(swap!.artifacts!.dir)).rejects.toThrow();
  });

  it("keeps the readable artifacts when one cannot be read, and still enforces the size limit", async () => {
    const [mixed] = outcomes(
      await executor.execute(
        {
          commands: [
            {
              id: "mixed",
              argv: ["sh", "-c", 'cd "$GRAPHLOOM_ARTIFACT_DIR"; echo useful > a.txt; echo private > b.txt; chmod 000 b.txt; truncate -s 70000000 z.bin; exit 1'],
            },
          ],
        },
        ctx,
      ),
    );
    // Root reads a mode-000 file.
    const root = process.getuid?.() === 0;
    expect(mixed!.artifacts!.files.map((f) => f.path)).toEqual(root ? ["a.txt", "b.txt"] : ["a.txt"]);
    expect(mixed!.artifacts!.files[0]).toMatchObject({ tail: "useful\n" });
    expect(mixed!.artifacts!.dropped).toBe(root ? 1 : 2);
    await expect(lstat(path.join(mixed!.artifacts!.dir, "z.bin"))).rejects.toThrow();
    if (!root) await expect(lstat(path.join(mixed!.artifacts!.dir, "b.txt"))).rejects.toThrow();
  });

  it("refuses an input that sets the artifact directory itself", () => {
    expect(commandInputProblem({ commands: [{ id: "a", argv: ["x"] }], env: { GRAPHLOOM_ARTIFACT_DIR: "/tmp" } })).toMatch(/^env\.GRAPHLOOM_ARTIFACT_DIR: reserved/);
  });

  it("keeps the tails and artifacts of a command that times out", async () => {
    const [slow] = outcomes(
      await executor.execute(
        { commands: [{ id: "slow", argv: ["sh", "-c", 'echo saved > "$GRAPHLOOM_ARTIFACT_DIR/state.txt"; echo started; echo waiting >&2; exec sleep 30'], timeoutMs: 500 }] },
        ctx,
      ),
    );
    expect(slow).toMatchObject({ timedOut: true, stdoutTail: "started\n", stderrTail: "waiting\n" });
    expect(slow!.artifacts!.files).toEqual([expect.objectContaining({ path: "state.txt", tail: "saved\n" })]);
  });

  it("reports a stopped command's tails in time, though its cleanup trap outlasts the stop, and fails the job", async () => {
    const abort = new AbortController();
    const started = path.join(dir, "started");
    const holder = path.join(dir, "holder.pid");
    const running = executor.execute(
      {
        commands: [
          {
            id: "e2e",
            // The trap keeps running on TERM (a long cleanup) until SIGKILL, and a descendant in its own session
            // (as a cluster tool's daemon would be) survives the group kill and keeps the output pipes open.
            argv: [
              "sh",
              "-c",
              `setsid sh -c 'echo $$ > ${holder}; exec sleep 60' & trap 'echo cleaning >&2; sleep 60' TERM; echo progress; echo saved > "$GRAPHLOOM_ARTIFACT_DIR/a.txt"; while [ ! -s ${holder} ]; do sleep 0.02; done; touch ${started}; while :; do sleep 0.1; done`,
            ],
          },
        ],
      },
      { ...ctx, signal: abort.signal },
    );
    while (!(await lstat(started).then(() => true, () => false))) await new Promise((r) => setTimeout(r, 20));
    const stoppedAt = Date.now();
    abort.abort();
    const result = await Promise.resolve(running).finally(async () => {
      const pid = Number(await readFile(holder, "utf8").catch(() => "0"));
      if (pid > 0) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* gone */
        }
      }
    });
    // Within the runner's stop grace (10 s), though the pipes stay open.
    expect(Date.now() - stoppedAt).toBeLessThan(9_500);
    expect(result).toMatchObject({ status: "failed", summary: "e2e stopped" });
    const [e2e] = outcomes(result);
    expect(e2e).toMatchObject({ aborted: true, stdoutTail: "progress\n" });
    expect(e2e!.stderrTail).toContain("cleaning");
    expect(e2e!.artifacts!.files.map((f) => f.path)).toEqual(["a.txt"]);
  }, 20_000);

  it("keeps the evidence of a job its runner stops at the job's wall clock", async () => {
    const { commandBinding, commandExecutorPackage } = await import("../dist/package.js");
    const runner = createBuiltinExecutorRunner({
      packages: [{ manifest: commandExecutorPackage, ...commandBinding({ timeoutMs: 1_500 }) }],
      fallback: { runJob: async () => { throw new Error("not served"); } },
    });
    const result = await runner.runJob(
      {
        stageId: "review",
        kind: "command",
        purpose: "check",
        instruction: "a check that outlives its job",
        readOnly: true,
        input: { commands: [{ id: "e2e", argv: ["sh", "-c", 'echo saved > "$GRAPHLOOM_ARTIFACT_DIR/jobs.txt"; echo deploying; echo pods pending >&2; exec sleep 60'] }] },
      },
      { runId: "r1", operationId: "op-4", generation: 1, worktreePath: dir, artifactDir: path.join(dir, ".artifacts") },
    );
    expect(result).toMatchObject({ status: "failed", failureKind: "timeout" });
    const outcome = (result.evidence![0]!.payload as { command: CommandOutcome }).command;
    expect(outcome).toMatchObject({ id: "e2e", aborted: true, stdoutTail: "deploying\n", stderrTail: "pods pending\n" });
    expect(outcome.artifacts!.files).toEqual([expect.objectContaining({ path: "jobs.txt", tail: "saved\n" })]);
  }, 30_000);
});

describe("command host effect (#165)", () => {
  const scope = { writablePaths: ["/runs/w", "/runs/state/scratch"] };
  const effect = (...argv: string[]) => executor.hostEffect?.({ commands: [{ id: "c", argv }] }, scope);

  it("names a global configuration write and a mutation aimed outside the scope", () => {
    expect(effect("go", "env", "-w", "GOCACHE=/x")).toContain("global Go configuration");
    expect(effect("git", "config", "--global", "user.name", "x")).toContain("global git configuration");
    expect(effect("npm", "config", "set", "cache", "/x", "-g")).toContain("global npm configuration");
    expect(effect("rm", "-rf", "/home/u/.cache/go-build")).toContain("/home/u/.cache/go-build");
    expect(effect("mkdir", "-p", "~/x")).toContain("~/x");
    expect(effect("cp", "/runs/w/a", "/etc/a")).toContain("/etc/a");
    expect(effect("mv", "/runs/w/a", "/var/a")).toContain("/var/a");
    expect(effect("cp", "-t", "/etc", "/runs/w/a")).toContain("/etc");
    expect(effect("sh", "-c", "echo x > /etc/motd")).toContain("/etc/motd");
    expect(effect("sh", "-c", "echo x >>/etc/motd")).toContain("/etc/motd");
    expect(effect("sh", "-c", "echo '>' && echo x > '/etc/quoted'")).toContain("/etc/quoted");
    expect(effect("bash", "-c", "cd /runs/w && true; rm -rf /var/cache/x")).toContain("/var/cache/x");
  });

  it("leaves commands that stay in scope, or only read, alone", () => {
    expect(effect("go", "env", "GOCACHE")).toBeUndefined();
    expect(effect("rm", "-rf", "/runs/w/build")).toBeUndefined();
    expect(effect("rm", "build/out")).toBeUndefined();
    expect(effect("cat", "/etc/hosts")).toBeUndefined();
    // Reads are not writes, whatever the paths.
    expect(effect("cp", "/etc/hosts", "/runs/w/hosts")).toBeUndefined();
    expect(effect("git", "config", "--global", "--get", "user.name")).toBeUndefined();
    expect(effect("git", "config", "--global", "--list")).toBeUndefined();
    expect(effect("npm", "config", "get", "cache", "-g")).toBeUndefined();
    // A path that merely appears as an argument is not a command or a destination.
    expect(effect("cat", "/tmp/rm", "/etc/hosts")).toBeUndefined();
    expect(effect("sh", "-c", "cat /etc/hosts | grep x > /runs/w/out; ls /var")).toBeUndefined();
    expect(effect("sh", "-c", "cp /etc/hosts /runs/w/hosts && grep -q rm /etc/hosts")).toBeUndefined();
    // `>` is a literal argument in a plain argv, and stays literal inside quotes in a script.
    expect(effect("echo", ">", "/etc/hosts")).toBeUndefined();
    expect(effect("echo", ">>", "/etc/hosts")).toBeUndefined();
    expect(effect("sh", "-c", "echo '> /etc/hosts' \"a > /etc/b\"")).toBeUndefined();
    expect(effect("sh", "-c", "echo hi >/runs/w/out 2>&1")).toBeUndefined();
    expect(effect("sh", "-c", "echo x > /runs/state/scratch/out")).toBeUndefined();
  });
});

const confinementUnavailable = await confinementUnsupported();

describe.skipIf(confinementUnavailable !== undefined)("stopping a confined command job (#165)", () => {
  const detachedWriter = (file: string, marker: string) => ({
    stageId: "s",
    kind: "command" as const,
    purpose: "work" as const,
    instruction: "start a detached writer and wait",
    writeScope: ["grow.txt"],
    executor: { id: COMMAND_RUN_ID },
    input: {
      commands: [
        {
          id: "grow",
          // The writer leaves the command's process group (setsid) and ignores hangup, as a daemon would.
          argv: ["sh", "-c", `setsid nohup sh -c 'while true; do echo x >> ${file}; sleep 0.05; done # ${marker}' >/dev/null 2>&1 & sleep 60`],
        },
      ],
    },
  });
  const sizeOf = async (file: string) => (await readFile(file, "utf8").catch(() => "")).length;
  const alive = (marker: string) => spawnSync("pgrep", ["-f", marker], { encoding: "utf8" }).stdout.trim() !== "";

  it.each([
    ["the run stops", { stop: true }],
    ["the job times out", { stop: false }],
  ])("leaves no descendant writing to the worktree after %s", async (_name, { stop }) => {
    const { commandBinding, commandExecutorPackage } = await import("../dist/package.js");
    const marker = `gl-detached-${Date.now()}-${stop ? "stop" : "timeout"}`;
    const scratch = path.join(dir, "scratch");
    const worktree = path.join(dir, "wt");
    await mkdir(worktree, { recursive: true });
    const file = path.join(worktree, "grow.txt");
    const runner = createBuiltinExecutorRunner({
      packages: [{ manifest: commandExecutorPackage, ...commandBinding({ timeoutMs: 1_500 }) }],
      fallback: { runJob: async () => Promise.reject(new Error("fallback must not run")) },
      timeoutMs: 1_500,
    });
    const abort = new AbortController();
    const running = runner.runJob(detachedWriter(file, marker) as never, {
      runId: "r",
      operationId: "op-1",
      generation: 1,
      worktreePath: worktree,
      artifactDir: path.join(dir, "artifacts"),
      signal: abort.signal,
      confinement: { scratchDir: scratch, writablePaths: [worktree] },
    });
    // Wait until the detached writer is really writing.
    for (let i = 0; i < 100 && (await sizeOf(file)) === 0; i += 1) await new Promise((r) => setTimeout(r, 50));
    expect(await sizeOf(file)).toBeGreaterThan(0);
    if (stop) abort.abort();
    const result = await running;
    expect(result.status).toBe("failed");
    const settledSize = await sizeOf(file);
    await new Promise((r) => setTimeout(r, 600));
    expect(await sizeOf(file)).toBe(settledSize);
    await new Promise((r) => setTimeout(r, 600));
    expect(await sizeOf(file)).toBe(settledSize);
    expect(alive(marker)).toBe(false);
  }, 30_000);
});

describe("command host effect and the job's /tmp (#171)", () => {
  const effectIn = (scope: { writablePaths: string[]; privateTmp?: boolean }, ...argv: string[]) => executor.hostEffect?.({ commands: [{ id: "c", argv }] }, scope);
  const writes: string[][] = [
    ["sh", "-c", "echo x > /tmp/f"],
    ["mkdir", "-p", "/tmp/x"],
    ["cp", "/runs/w/a", "/tmp/b"],
  ];

  it("accepts writes under /tmp when the launch mounts a private /tmp, but still refuses the rest of the host", () => {
    for (const argv of writes) expect(effectIn({ writablePaths: ["/runs/w"], privateTmp: true }, ...argv)).toBeUndefined();
    expect(effectIn({ writablePaths: ["/runs/w"], privateTmp: true }, "sh", "-c", "echo x > /etc/motd")).toContain("/etc/motd");
    expect(effectIn({ writablePaths: ["/runs/w"], privateTmp: true }, "mkdir", "/var/tmp/x")).toContain("/var/tmp/x");
  });

  it("refuses writes under /tmp when the host's /tmp stays read-only", () => {
    for (const argv of writes) expect(effectIn({ writablePaths: ["/runs/w"], privateTmp: false }, ...argv)).toContain("/tmp");
    for (const argv of writes) expect(effectIn({ writablePaths: ["/runs/w"] }, ...argv)).toContain("/tmp");
  });

  describe.skipIf(confinementUnavailable !== undefined)("as admitted by the runner", () => {
    const job = {
      stageId: "s",
      kind: "command" as const,
      purpose: "work" as const,
      instruction: "write a temp file",
      writeScope: ["x"],
      executor: { id: COMMAND_RUN_ID },
      input: { commands: [{ id: "t", argv: ["sh", "-c", "echo x > /tmp/f"] }] },
    };
    const makeRunner = async () => {
      const { commandBinding, commandExecutorPackage } = await import("../dist/package.js");
      return createBuiltinExecutorRunner({
        packages: [{ manifest: commandExecutorPackage, ...commandBinding({}) }],
        fallback: { runJob: async () => Promise.reject(new Error("fallback must not run")) },
      });
    };

    it("takes the write while /tmp is private, and refuses it when something the job reads lives under /tmp", async () => {
      const runner = await makeRunner();
      const base = { scratchDir: path.join(dir, "scratch"), writablePaths: [path.join(dir, "wt")] };
      // The launch keeps /tmp read-only when the executor's own code lives under it (a checkout in /tmp,
      // as a rehearsal's is), so what this run's launch can promise depends on where the repository is.
      const here = path.dirname(fileURLToPath(import.meta.url));
      const privateHere = hasPrivateTmp([process.execPath, here, path.dirname(here), path.dirname(path.dirname(here))]);
      const taken = await runner.checkJob!(job as never, { confinement: base });
      if (privateHere) expect(taken).toBeUndefined();
      else expect(taken).toMatch(/\/tmp\/f, outside the run's worktree/);
      expect(await runner.checkJob!(job as never, { confinement: { ...base, readPaths: [path.join(dir, "shared-git")] } })).toMatch(/\/tmp\/f, outside the run's worktree/);
    });
  });
});

describe.skipIf(confinementUnavailable !== undefined || spawnSync("go", ["version"]).status !== 0)("a confined job's Go module cache (#171)", () => {
  const version = "v1.0.0";
  const mod = "example.com/hello";
  const saved = { ...process.env };
  let proxy: string;
  let operatorCache: string;

  const listing = (root: string): string[] => {
    const out = spawnSync("find", [root, "-mindepth", "1"], { encoding: "utf8" }).stdout.trim();
    return out === "" ? [] : out.split("\n").sort();
  };
  const sh = (cmd: string, cwd: string) => {
    const res = spawnSync("sh", ["-c", cmd], { cwd, encoding: "utf8" });
    expect(res.status, res.stderr).toBe(0);
  };

  beforeEach(async () => {
    // A local module proxy, so no network is needed.
    proxy = path.join(dir, "proxy");
    const vdir = path.join(proxy, mod, "@v");
    const src = path.join(dir, "src", `${mod}@${version}`);
    await mkdir(vdir, { recursive: true });
    await mkdir(src, { recursive: true });
    await writeFile(path.join(src, "go.mod"), `module ${mod}\n\ngo 1.20\n`);
    await writeFile(path.join(src, "hello.go"), 'package hello\n\nfunc Hi() string { return "hi" }\n');
    await writeFile(path.join(vdir, "list"), `${version}\n`);
    await writeFile(path.join(vdir, `${version}.info`), JSON.stringify({ Version: version, Time: "2024-01-01T00:00:00Z" }));
    await writeFile(path.join(vdir, `${version}.mod`), `module ${mod}\n\ngo 1.20\n`);
    sh(`zip -qrD ${path.join(vdir, `${version}.zip`)} example.com`, path.join(dir, "src"));
    operatorCache = path.join(dir, "operator-cache");
    await mkdir(operatorCache, { recursive: true });
    process.env.GOMODCACHE = operatorCache;
    process.env.GOSUMDB = "off";
    process.env.GOFLAGS = "-mod=mod";
    process.env.GOENV = "off";
    process.env.GOTOOLCHAIN = "local";
  });
  afterEach(() => {
    for (const name of ["GOMODCACHE", "GOSUMDB", "GOFLAGS", "GOENV", "GOPROXY", "GOTOOLCHAIN", "GOPRIVATE"]) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    // Module caches are read-only trees; the directory must be removable.
    spawnSync("chmod", ["-R", "u+w", dir]);
  });

  const confinedGo = async (script: string) => {
    const { commandBinding, commandExecutorPackage } = await import("../dist/package.js");
    const runner = createBuiltinExecutorRunner({
      packages: [{ manifest: commandExecutorPackage, ...commandBinding({}) }],
      fallback: { runJob: async () => Promise.reject(new Error("fallback must not run")) },
      timeoutMs: 60_000,
    });
    const scratch = path.join(dir, "scratch");
    const worktree = path.join(dir, "wt");
    await mkdir(worktree, { recursive: true });
    const result = await runner.runJob(
      {
        stageId: "s",
        kind: "command",
        purpose: "work",
        instruction: "use a module",
        writeScope: ["x"],
        executor: { id: COMMAND_RUN_ID },
        input: { commands: [{ id: "go", argv: ["sh", "-c", script] }] },
      } as never,
      { runId: "r", operationId: "op-go", generation: 1, worktreePath: worktree, artifactDir: path.join(dir, "artifacts"), confinement: { scratchDir: scratch, writablePaths: [worktree] } },
    );
    const outcome = (result.evidence![0]!.payload as { command: CommandOutcome }).command;
    return { scratch, outcome };
  };

  it("downloads an uncached module into run scratch and leaves the operator's cache untouched", async () => {
    process.env.GOPROXY = pathToFileURL(proxy).href;
    const before = listing(operatorCache);
    const { scratch, outcome } = await confinedGo(`go mod download ${mod}@${version}`);
    expect(outcome.exitCode, outcome.stderrTail).toBe(0);
    expect(listing(path.join(scratch, "go", "mod")).some((p) => p.endsWith(`${mod}@${version}/hello.go`))).toBe(true);
    expect(listing(operatorCache)).toEqual(before);
  }, 60_000);

  it("copies a module the operator already cached, reading it through the operator's cache", async () => {
    process.env.GOPROXY = pathToFileURL(proxy).href;
    sh(`go mod download ${mod}@${version}`, dir);
    const before = listing(operatorCache);
    expect(before.length).toBeGreaterThan(0);
    // The real proxy is gone: only the operator's cache can supply the module.
    process.env.GOPROXY = "off";
    const { scratch, outcome } = await confinedGo(`go mod download ${mod}@${version}`);
    expect(outcome.exitCode, outcome.stderrTail).toBe(0);
    expect(listing(path.join(scratch, "go", "mod")).some((p) => p.endsWith(`${mod}@${version}/hello.go`))).toBe(true);
    expect(listing(operatorCache)).toEqual(before);
  }, 60_000);

  it("leaves the operator's cache as it was when GOPRIVATE is set, so a cached private module still resolves", async () => {
    // The consumer's go.mod and go.sum come from a host-side build while the module is still reachable.
    // The worktree is where the confined job reads them from, and /tmp may be private to the job.
    const app = path.join(dir, "wt");
    await mkdir(app, { recursive: true });
    await writeFile(path.join(app, "go.mod"), `module example.com/app\n\ngo 1.20\n\nrequire ${mod} ${version}\n`);
    await writeFile(path.join(app, "main.go"), `package main\n\nimport hello "${mod}"\n\nfunc main() { _ = hello.Hi() }\n`);
    process.env.GOPROXY = pathToFileURL(proxy).href;
    sh("go build -buildvcs=false ./...", app);
    const before = listing(operatorCache);
    process.env.GOPRIVATE = "example.com/*";
    process.env.GOPROXY = "off";
    const { scratch, outcome } = await confinedGo(`go build -buildvcs=false ./... && go env GOMODCACHE GOPROXY`);
    expect(outcome.exitCode, outcome.stderrTail).toBe(0);
    // No proxy was put in front of the private path, and the run's cache was not used.
    expect(outcome.stdoutTail).toContain(operatorCache);
    expect(outcome.stdoutTail).not.toContain("file://");
    expect(listing(path.join(scratch, "go", "mod"))).toEqual([]);
    expect(listing(operatorCache)).toEqual(before);
  }, 60_000);
});
