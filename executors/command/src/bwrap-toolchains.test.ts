// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * A run's toolchain directories under a job's own bwrap sandbox (docs/design-toolchains.md): the sandbox hides
 * the home directory, and gives back a toolchain installed there only when the runner was given it, read-only.
 */
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { confinementUnsupported, createBuiltinExecutorRunner, type JobContext, type Runner } from "@graphloom/runner";
import type { JobSpec } from "@graphloom/sdk";
import type { CommandOutcome } from "./run.js";

const unsupported = await confinementUnsupported();

let dir: string;
let work: string;
let toolchain: string;
let jdk: string;
let kind: string;
let realHome: string | undefined;
let withToolchain: Runner;
let without: Runner;

beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "gl-bwrap-toolchain-"));
  work = path.join(dir, "work");
  await mkdir(work);
  // The operator's home, which the job's own sandbox hides; the toolchain is installed in it, as ~/go1.27.4 is.
  const home = path.join(dir, "home");
  toolchain = path.join(home, "go1.27.4");
  await mkdir(path.join(toolchain, "bin"), { recursive: true });
  await writeFile(path.join(toolchain, "bin", "go"), "#!/bin/sh\necho go version go1.27.4 linux/amd64\n");
  await chmod(path.join(toolchain, "bin", "go"), 0o755);
  // A JDK installed there too, as ~/graalvm-jdk-25 is; `java -version` writes to stderr.
  jdk = path.join(home, "graalvm-jdk-25");
  await mkdir(path.join(jdk, "bin"), { recursive: true });
  await writeFile(path.join(jdk, "bin", "java"), '#!/bin/sh\necho \'java version "25.0.4" 2026-10-20 LTS\' >&2\n');
  await chmod(path.join(jdk, "bin", "java"), 0o755);
  // A kind binary there too, as ~/kind-0.31.0/bin/kind is: the other kinds (helm, kubectl) are given back the same way.
  kind = path.join(home, "kind-0.31.0");
  await mkdir(path.join(kind, "bin"), { recursive: true });
  await writeFile(path.join(kind, "bin", "kind"), "#!/bin/sh\necho kind v0.31.0 go1.25.5 linux/amd64\n");
  await chmod(path.join(kind, "bin", "kind"), 0o755);
  realHome = process.env.HOME;
  process.env.HOME = home;
  const { commandBinding, commandExecutorPackage } = await import("../dist/package.js");
  const options = { packages: [{ manifest: commandExecutorPackage, ...commandBinding() }], fallback: { runJob: async () => { throw new Error("not served"); } } };
  withToolchain = createBuiltinExecutorRunner({ ...options, toolchainDirs: [toolchain, jdk, kind] });
  without = createBuiltinExecutorRunner(options);
});

afterAll(async () => {
  if (realHome === undefined) delete process.env.HOME;
  else process.env.HOME = realHome;
  await rm(dir, { recursive: true, force: true });
});

const job = (script: string): JobSpec => ({
  stageId: "s",
  kind: "command",
  purpose: "check",
  instruction: "x",
  writeScope: ["."],
  input: { commands: [{ id: "c", argv: ["sh", "-c", script] }] },
  confinement: { kind: "bwrap", network: true, mask: [], binds: [] },
});

let op = 0;
const ctx = (): JobContext => ({
  runId: "r1",
  operationId: `op-${(op += 1)}`,
  generation: 1,
  worktreePath: work,
  artifactDir: path.join(dir, "artifacts"),
  confinement: { scratchDir: path.join(dir, "scratch"), writablePaths: [work] },
});

async function stdout(runner: Runner, script: string): Promise<string> {
  const result = await runner.runJob(job(script), ctx());
  expect(result.status, result.summary).toBe("ok");
  return (result.evidence![0]!.payload as { command: CommandOutcome }).command.stdoutTail;
}

describe.skipIf(unsupported !== undefined)("a toolchain under a hidden home", () => {
  it("is visible to the job's commands only when it is the run's, and only read-only", async () => {
    const script = `"${toolchain}/bin/go" version || echo MISSING; if echo x > "${toolchain}/planted" 2>/dev/null; then echo WROTE; else echo READ_ONLY; fi`;
    const given = await stdout(withToolchain, script);
    expect(given).toContain("go version go1.27.4");
    expect(given).toContain("READ_ONLY");
    expect(given).not.toContain("WROTE");
    // Nothing else of the hidden home came back with it.
    expect(await stdout(withToolchain, `ls -A "${path.dirname(toolchain)}"`)).toBe("go1.27.4\ngraalvm-jdk-25\nkind-0.31.0\n");
    const hidden = await stdout(without, script);
    expect(hidden).toContain("MISSING");
    expect(hidden).not.toContain("go version");
  });

  it("gives a JDK back the same way: java runs, its directory stays read-only", async () => {
    const script = `"${jdk}/bin/java" -version 2>&1 || echo MISSING; if echo x > "${jdk}/planted" 2>/dev/null; then echo WROTE; else echo READ_ONLY; fi`;
    const given = await stdout(withToolchain, script);
    expect(given).toContain('java version "25.0.4"');
    expect(given).toContain("READ_ONLY");
    expect(given).not.toContain("WROTE");
    const hidden = await stdout(without, script);
    expect(hidden).toContain("MISSING");
    expect(hidden).not.toContain("java version");
  });

  it("gives a kind binary back the same way: it runs, its directory stays read-only", async () => {
    const script = `"${kind}/bin/kind" version || echo MISSING; if echo x > "${kind}/planted" 2>/dev/null; then echo WROTE; else echo READ_ONLY; fi`;
    const given = await stdout(withToolchain, script);
    expect(given).toContain("kind v0.31.0");
    expect(given).toContain("READ_ONLY");
    expect(given).not.toContain("WROTE");
    const hidden = await stdout(without, script);
    expect(hidden).toContain("MISSING");
  });
});
