// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import type { CheckoutSpec, JobSpec } from "@graphloom/sdk";
import { checkoutWriteDigest, MAX_CHECKOUT_WRITE_BYTES, MAX_CHECKOUT_WRITE_FILES } from "@graphloom/sdk";
import { confinementUnsupported, createBuiltinExecutorRunner } from "@graphloom/runner";
import { commandBinding, commandExecutorPackage } from "@graphloom/executor-command";
import { revertPatchPaths, runInCheckout, type CheckoutRecord } from "./checkout.js";
import { checkoutSpecRefusal } from "./inadmissible.js";
import { matchFiles } from "./prepare-cache.js";

const execFileAsync = promisify(execFile);
const cleanup: string[] = [];

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const BEFORE = "package calc\n\nfunc Classify(x int) string {\n\treturn \"small\"\n}\n";
const CANDIDATE = [
  'package calc\n\nfunc Classify(x int, mode string) string {\n\tif mode == "strict" && x > 100 {\n\t\treturn "large"\n\t}\n\treturn "small"\n}\n',
].join("");

/** A real git repo pinned at `BEFORE`, with `CANDIDATE`'s edit sitting uncommitted in the worktree. */
async function candidateRepo(): Promise<{ dir: string; pinnedHead: string }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "graphloom-checkout-"));
  cleanup.push(dir);
  const git = (...args: string[]) => execFileAsync("git", args, { cwd: dir });
  await git("init", "-q");
  await git("config", "user.email", "test@example.com");
  await git("config", "user.name", "Test");
  await writeFile(path.join(dir, "calc.go"), BEFORE);
  await git("add", ".");
  await git("commit", "-q", "-m", "init");
  const pinnedHead = (await git("rev-parse", "HEAD")).stdout.trim();
  await writeFile(path.join(dir, "calc.go"), CANDIDATE);
  return { dir, pinnedHead };
}

function catJob(path_: string): JobSpec & { checkout: { from: "candidate"; revertPatch?: string } } {
  return {
    stageId: "fix",
    kind: "command",
    purpose: "check",
    instruction: "cat",
    readOnly: true,
    checkout: { from: "candidate" },
    input: { commands: [{ id: "cat", argv: ["cat", path_] }] },
  };
}

async function run(dir: string, pinnedHead: string, job: JobSpec & { checkout: CheckoutSpec }, repoPath = dir, scratchDir?: string) {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "graphloom-checkout-state-"));
  cleanup.push(stateDir);
  const runner = createBuiltinExecutorRunner({
    packages: [{ manifest: commandExecutorPackage, ...commandBinding() }],
    fallback: {
      runJob() {
        throw new Error("no non-command job expected in this test");
      },
    },
  });
  return runInCheckout({
    job,
    operationId: "op-1",
    generation: 1,
    runId: "run-1",
    repoPath,
    worktreePath: dir,
    pinnedHead,
    stateDir,
    artifactDir: stateDir,
    checks: [],
    prepare: [],
    bundlePath: stateDir,
    runner,
    signal: new AbortController().signal,
    ...(scratchDir !== undefined ? { scratchDir } : {}),
  });
}

function stdout(evidence: NonNullable<Awaited<ReturnType<typeof run>>["result"]["evidence"]>): string {
  const item = evidence.find((e) => e.kind === "command");
  const command = (item?.payload as { command?: { stdoutTail?: string } } | undefined)?.command;
  return command?.stdoutTail ?? "";
}

describe("revertPatchPaths", () => {
  it("collects both sides of every file header, deduplicated and sorted", () => {
    const patch = [
      "diff --git a/b.go b/b.go",
      "--- a/b.go",
      "+++ b/b.go",
      "@@ -1 +1 @@",
      "-old",
      "+new",
      "diff --git a/old-name.go b/a.go",
      "--- a/old-name.go",
      "+++ b/a.go",
      "@@ -1 +1 @@",
      "-x",
      "+y",
      "",
    ].join("\n");
    expect(revertPatchPaths(patch)).toEqual(["a.go", "b.go", "old-name.go"]);
  });

  it("finds nothing in an empty patch", () => {
    expect(revertPatchPaths("")).toEqual([]);
  });

  it("reads the ---/+++ headers of a patch written without diff --git, as git apply does", () => {
    expect(revertPatchPaths("--- a/internal/collector/aggregate.go\n+++ b/internal/collector/aggregate.go\n@@ -1,2 +1,3 @@\n func A() {\n+\tw = c\n }\n")).toEqual([
      "internal/collector/aggregate.go",
    ]);
    // A timestamp after a tab, and a new file's /dev/null side.
    expect(revertPatchPaths("--- /dev/null\t1970-01-01\n+++ b/new.sql\t2026-12-02\n@@ -0,0 +1 @@\n+x\n")).toEqual(["new.sql"]);
  });

  it("decodes the paths Git quotes, so a quoted test file is still seen", () => {
    expect(revertPatchPaths('--- "a/proof_test.go"\n+++ "b/proof_test.go"\n@@ -1 +1 @@\n-old\n+new\n')).toEqual(["proof_test.go"]);
    expect(revertPatchPaths('diff --git "a/sp ace\\"q\\303\\251.go" "b/sp ace\\"q\\303\\251.go"\nindex 1..2 100644\n')).toEqual(['sp ace"qé.go']);
  });

  it("never reads a hunk's removed `--` line as a file header", () => {
    const patch = ["--- a/m.sql", "+++ b/m.sql", "@@ -1,2 +1,2 @@", "--- a note", "+++ b/not-a-header", " keep", ""].join("\n");
    expect(revertPatchPaths(patch)).toEqual(["m.sql"]);
  });
});

// Real confinement needs bubblewrap and unprivileged user namespaces; hosts without them refuse such jobs.
const confinementUnavailable = await confinementUnsupported();

describe("runInCheckout: revertPatch", () => {
  it("runs the full candidate unchanged when no revertPatch is given", async () => {
    const { dir, pinnedHead } = await candidateRepo();
    const { result } = await run(dir, pinnedHead, catJob("calc.go"));
    expect(result.status).toBe("ok");
    expect(stdout(result.evidence ?? [])).toBe(CANDIDATE);
  });

  it.skipIf(confinementUnavailable !== undefined)("lets a confined checkout job read the source repository's objects, with the repository under /tmp (#165)", async () => {
    const { dir, pinnedHead } = await candidateRepo();
    const scratch = await mkdtemp(path.join(os.tmpdir(), "graphloom-checkout-scratch-"));
    cleanup.push(scratch);
    const job = { ...catJob("calc.go"), input: { commands: [{ id: "log", argv: ["git", "log", "--oneline"] }] } };
    const { result } = await run(dir, pinnedHead, job, dir, scratch);
    expect(result.status, result.summary).toBe("ok");
    expect(stdout(result.evidence ?? [])).toContain("init");
  });

  it("commits a candidate whose objects the source repository already holds with those objects in the checkout's own store (go-git cannot read alternates)", async () => {
    const { dir, pinnedHead } = await candidateRepo();
    // An earlier candidate's worktree (it shares the source's object store) already wrote the candidate's blob there.
    await execFileAsync("git", ["hash-object", "-w", "calc.go"], { cwd: dir });
    const job = {
      ...catJob("calc.go"),
      // Cut the checkout off from the source's store, as a Git library that ignores alternates is.
      input: { commands: [{ id: "own", argv: ["sh", "-c", "rm .git/objects/info/alternates && git cat-file -p HEAD:calc.go && git cat-file -e HEAD^{tree}"] }] },
    };
    const first = await run(dir, pinnedHead, job);
    expect(first.result.status, first.result.summary).toBe("ok");
    expect(stdout(first.result.evidence ?? [])).toBe(CANDIDATE);
    // The second candidate of the run finds the first one's objects in the store too.
    const second = await run(dir, pinnedHead, job);
    expect(second.result.status, second.result.summary).toBe("ok");
    expect(stdout(second.result.evidence ?? [])).toBe(CANDIDATE);
  });

  it("clones the repository a run pinned as one of its subdirectories", async () => {
    const { dir, pinnedHead } = await candidateRepo();
    const sub = path.join(dir, "examples");
    await mkdir(sub);
    const { result } = await run(dir, pinnedHead, catJob("calc.go"), sub);
    expect(result.status).toBe("ok");
    expect(stdout(result.evidence ?? [])).toBe(CANDIDATE);
  });

  it("applies a revertPatch in reverse, keeping the rest of the candidate", async () => {
    const { dir, pinnedHead } = await candidateRepo();
    const git = (...args: string[]) => execFileAsync("git", args, { cwd: dir });
    // The patch undoing just the behavioral fix (the strict/large branch),
    // keeping the new `mode` parameter the fix itself does not own.
    const withoutFix = 'package calc\n\nfunc Classify(x int, mode string) string {\n\t_ = mode\n\treturn "small"\n}\n';
    // Commit `withoutFix` as a throwaway HEAD so `git diff` can express the
    // withoutFix -> CANDIDATE change as a patch, without touching `pinnedHead`
    // (already captured as a fixed sha) or the final on-disk candidate content
    // `runInCheckout` reads directly from the worktree.
    await writeFile(path.join(dir, "calc.go"), withoutFix);
    await git("commit", "-q", "-am", "throwaway: without the fix");
    await writeFile(path.join(dir, "calc.go"), CANDIDATE);
    const revertPatch = (await git("diff", "--no-color", "--", "calc.go")).stdout;

    const { result } = await run(dir, pinnedHead, { ...catJob("calc.go"), checkout: { from: "candidate", revertPatch } });
    expect(result.status, result.summary).toBe("ok");
    expect(stdout(result.evidence ?? [])).toBe(withoutFix);
    const item = (result.evidence ?? []).find((e) => e.kind === "command");
    const checkout = (item?.payload as { checkout?: { reverted?: boolean; revertedPaths?: string[] } } | undefined)?.checkout;
    expect(checkout?.reverted).toBe(true);
    expect(checkout?.revertedPaths).toEqual(["calc.go"]);
  });

  it("reverts a rule in a package the change adds, untracked, with or without diff --git headers", async () => {
    // The change adds a whole package with its test; nothing of it exists at the pinned commit.
    const { dir, pinnedHead } = await candidateRepo();
    const pkg = path.join(dir, "internal", "collector");
    await mkdir(pkg, { recursive: true });
    const WITH_RULE = "package collector\n\nfunc Window(w, complete int) int {\n\tif w < complete {\n\t\tw = complete\n\t}\n\treturn w\n}\n";
    const WITHOUT_RULE = "package collector\n\nfunc Window(w, complete int) int {\n\treturn w\n}\n";
    await writeFile(path.join(pkg, "aggregate.go"), WITH_RULE);
    await writeFile(path.join(pkg, "aggregate_test.go"), "package collector\n");
    const body = "@@ -1,5 +1,8 @@\n package collector\n \n func Window(w, complete int) int {\n+\tif w < complete {\n+\t\tw = complete\n+\t}\n \treturn w\n }\n";
    const bare = `--- a/internal/collector/aggregate.go\n+++ b/internal/collector/aggregate.go\n${body}`;
    for (const revertPatch of [bare, `diff --git a/internal/collector/aggregate.go b/internal/collector/aggregate.go\n${bare}`]) {
      const { result } = await run(dir, pinnedHead, { ...catJob("internal/collector/aggregate.go"), checkout: { from: "candidate", revertPatch } });
      expect(result.status, result.summary).toBe("ok");
      expect(stdout(result.evidence ?? [])).toBe(WITHOUT_RULE);
      const item = (result.evidence ?? []).find((e) => e.kind === "command");
      const checkout = (item?.payload as { checkout: CheckoutRecord }).checkout;
      expect(checkout.paths).toEqual(["calc.go", "internal/collector/aggregate.go", "internal/collector/aggregate_test.go"]);
      expect(checkout.reverted).toBe(true);
      expect(checkout.revertedPaths).toEqual(["internal/collector/aggregate.go"]);
    }
  });

  it("reports a revertPatch that does not apply as evidence, not a failed job", async () => {
    const { dir, pinnedHead } = await candidateRepo();
    const bogusPatch = [
      "diff --git a/calc.go b/calc.go",
      "--- a/calc.go",
      "+++ b/calc.go",
      "@@ -1,3 +1,3 @@",
      "-this line does not exist in calc.go",
      "+neither does this one",
      "",
    ].join("\n");
    const { result } = await run(dir, pinnedHead, { ...catJob("calc.go"), checkout: { from: "candidate", revertPatch: bogusPatch } });
    expect(result.status).toBe("ok");
    expect(result.summary).toContain("revertPatch does not apply");
    const checkout = (result.evidence?.[0]?.payload as { checkout?: { revertError?: string; revertPatch?: string; reverted?: boolean } }).checkout;
    expect(checkout?.revertError).toBeTruthy();
    expect(checkout?.reverted).toBeUndefined();
    expect(checkout?.revertPatch).toBe(bogusPatch);
    expect(result.evidence).toHaveLength(1);
  });
});

describe("runInCheckout: write (CheckoutSpec.write)", () => {
  const PROOF = "package calc\n\nimport \"testing\"\n\nfunc TestStrictLarge(t *testing.T) {}\n";

  /** `candidateRepo` plus base files a write may collide with: a tracked file, a directory, a symlink out of the repo and an ignore rule. */
  async function writeRepo(): Promise<{ dir: string; pinnedHead: string; outside: string }> {
    const dir = await mkdtemp(path.join(os.tmpdir(), "graphloom-checkout-write-"));
    const outside = await mkdtemp(path.join(os.tmpdir(), "graphloom-checkout-outside-"));
    cleanup.push(dir, outside);
    const git = (...args: string[]) => execFileAsync("git", args, { cwd: dir });
    await git("init", "-q");
    await git("config", "user.email", "test@example.com");
    await git("config", "user.name", "Test");
    await writeFile(path.join(dir, "calc.go"), BEFORE);
    await writeFile(path.join(dir, "README.md"), "readme\n");
    await writeFile(path.join(dir, ".gitignore"), "*.log\n");
    await mkdir(path.join(dir, "pkg"));
    await writeFile(path.join(dir, "pkg", "util.go"), "package pkg\n");
    await symlink(outside, path.join(dir, "escape"));
    await git("add", ".");
    await git("commit", "-q", "-m", "init");
    const pinnedHead = (await git("rev-parse", "HEAD")).stdout.trim();
    await writeFile(path.join(dir, "calc.go"), CANDIDATE);
    return { dir, pinnedHead, outside };
  }

  /** A job that prints `file` and lists it in the checkout's commit, failing when the commit lacks it. */
  function showJob(checkout: CheckoutSpec, file: string): JobSpec & { checkout: CheckoutSpec } {
    return {
      stageId: "fix",
      kind: "command",
      purpose: "check",
      instruction: "show",
      readOnly: true,
      checkout,
      input: { commands: [{ id: "cat", argv: ["sh", "-c", 'cat "$1" && git ls-files --error-unmatch -- "$1" >/dev/null && git status --porcelain', "sh", file] }] },
    };
  }

  const recordOf = (evidence: NonNullable<Awaited<ReturnType<typeof run>>["result"]["evidence"]>): CheckoutRecord | undefined =>
    (evidence.find((e) => e.kind === "command")?.payload as { checkout?: CheckoutRecord } | undefined)?.checkout;

  it("adds the files to a candidate checkout's commit and records each with its digest, never touching the worktree", async () => {
    const { dir, pinnedHead } = await writeRepo();
    const write = [{ path: "proof/calc_proof_test.go", content: PROOF }];
    const { result } = await run(dir, pinnedHead, showJob({ from: "candidate", write }, "proof/calc_proof_test.go"));
    expect(result.status, result.summary).toBe("ok");
    // The file's bytes, then a clean status: committed, so the job sees a clean tree.
    expect(stdout(result.evidence ?? [])).toBe(PROOF);
    const record = recordOf(result.evidence ?? []);
    expect(record?.paths).toEqual(["calc.go"]);
    expect(record?.written).toEqual([{ path: "proof/calc_proof_test.go", digest: checkoutWriteDigest(PROOF), bytes: Buffer.byteLength(PROOF) }]);
    expect(record?.mutations).toEqual([]);
    await expect(readdir(dir)).resolves.not.toContain("proof");
  });

  it("adds the files to a base checkout with no changed path: the pinned base plus the supplied test alone", async () => {
    const { dir, pinnedHead } = await writeRepo();
    const write = [{ path: "calc_proof_test.go", content: PROOF }];
    const job = showJob({ from: "base", paths: [], write }, "calc_proof_test.go");
    const both = { ...job, input: { commands: [...(job.input as { commands: unknown[] }).commands, { id: "base", argv: ["cat", "calc.go"] }] } };
    const { result } = await run(dir, pinnedHead, both);
    expect(result.status, result.summary).toBe("ok");
    const outputs = (result.evidence ?? []).map((e) => (e.payload as { command?: { stdoutTail?: string } }).command?.stdoutTail);
    expect(outputs).toEqual([PROOF, BEFORE]);
    const record = recordOf(result.evidence ?? []);
    expect(record?.paths).toEqual([]);
    expect(record?.written?.map((w) => w.digest)).toEqual([checkoutWriteDigest(PROOF)]);
  });

  it("commits a supplied file the repository's ignore rules would leave out", async () => {
    const { dir, pinnedHead } = await writeRepo();
    const { result } = await run(dir, pinnedHead, showJob({ from: "candidate", write: [{ path: "proof.log", content: "x\n" }] }, "proof.log"));
    expect(result.status, result.summary).toBe("ok");
    expect(stdout(result.evidence ?? [])).toBe("x\n");
  });

  it("records nothing written for a checkout without write", async () => {
    const { dir, pinnedHead } = await writeRepo();
    const { result } = await run(dir, pinnedHead, catJob("calc.go"));
    expect(result.status, result.summary).toBe("ok");
    expect(recordOf(result.evidence ?? [])).not.toHaveProperty("written");
  });

  it("refuses a supplied file the revertPatch touches, so the checkout never runs bytes other than those it digests", async () => {
    const { dir, pinnedHead } = await writeRepo();
    const revertPatch = "diff --git a/proof_test.go b/proof_test.go\nnew file mode 100644\n--- /dev/null\n+++ b/proof_test.go\n@@ -0,0 +1 @@\n+package calc\n";
    const { result } = await run(dir, pinnedHead, showJob({ from: "candidate", revertPatch, write: [{ path: "proof_test.go", content: "package calc\n" }] }, "proof_test.go"));
    expect(result.status).toBe("failed");
    expect(result.summary).toBe("checkout failed: cannot write proof_test.go: the revertPatch touches it");
  });

  it("refuses a supplied file a revertPatch without git headers names in its ---/+++ headers", async () => {
    const { dir, pinnedHead } = await writeRepo();
    const revertPatch = "--- a/proof_test.go\n+++ b/proof_test.go\n@@ -1 +1 @@\n-old\n+new\n";
    const { result } = await run(dir, pinnedHead, showJob({ from: "candidate", revertPatch, write: [{ path: "proof_test.go", content: "new\n" }] }, "proof_test.go"));
    expect(result.status).toBe("failed");
    expect(result.summary).toBe("checkout failed: cannot write proof_test.go: the revertPatch touches it");
  });

  it("keeps a supplied file a revertPatch leaves alone", async () => {
    const { dir, pinnedHead } = await writeRepo();
    const git = (...args: string[]) => execFileAsync("git", args, { cwd: dir });
    const withoutFix = 'package calc\n\nfunc Classify(x int, mode string) string {\n\t_ = mode\n\treturn "small"\n}\n';
    await writeFile(path.join(dir, "calc.go"), withoutFix);
    await git("commit", "-q", "-am", "throwaway: without the fix");
    await writeFile(path.join(dir, "calc.go"), CANDIDATE);
    const revertPatch = (await git("diff", "--no-color", "--", "calc.go")).stdout;
    const { result } = await run(dir, pinnedHead, showJob({ from: "candidate", revertPatch, write: [{ path: "proof_test.go", content: PROOF }] }, "proof_test.go"));
    expect(result.status, result.summary).toBe("ok");
    expect(stdout(result.evidence ?? [])).toBe(PROOF);
    const record = recordOf(result.evidence ?? []);
    expect(record?.reverted).toBe(true);
    expect(record?.written?.map((w) => w.path)).toEqual(["proof_test.go"]);
  });

  it.each([
    ["a path the workspace change touches", "calc.go", /cannot write calc\.go: the workspace change touches it/],
    ["a file the base already has", "README.md", /cannot write README\.md: the checkout already has a file there/],
    ["a directory", "pkg", /cannot write pkg: the checkout already has a directory there/],
    ["a path below a file", "README.md/x_test.go", /cannot write README\.md\/x_test\.go: README\.md is not a directory/],
    ["a path through a symbolic link out of the checkout", "escape/x_test.go", /cannot write escape\/x_test\.go: escape is a symbolic link/],
    ["the symbolic link itself", "escape", /cannot write escape: the checkout already has a symbolic link there/],
  ])("refuses %s, with the reason, and runs nothing", async (_what, rel, reason) => {
    const { dir, pinnedHead, outside } = await writeRepo();
    for (const from of ["candidate", "base"] as const) {
      const checkout: CheckoutSpec = from === "candidate" ? { from, write: [{ path: rel, content: PROOF }] } : { from, paths: [], write: [{ path: rel, content: PROOF }] };
      const { result } = await run(dir, pinnedHead, showJob(checkout, rel));
      expect(result.status).toBe("failed");
      expect(result.summary).toMatch(/^checkout failed: /);
      expect(result.summary).toMatch(reason);
      expect((result.evidence ?? []).filter((e) => e.kind === "command")).toEqual([]);
    }
    await expect(readdir(outside)).resolves.toEqual([]);
  });

  it("refuses at admission what needs no checkout: absolute, .., .git, too many, too large, listed twice, another's directory", () => {
    const one = (p: string, content = "") => ({ from: "candidate" as const, write: [{ path: p, content }] });
    expect(checkoutSpecRefusal(one("/tmp/x_test.go"))).toMatch(/must be relative/);
    expect(checkoutSpecRefusal(one("../x_test.go"))).toMatch(/\. or \.\. segment/);
    expect(checkoutSpecRefusal(one(".git/hooks/post-checkout"))).toMatch(/outside \.git/);
    expect(checkoutSpecRefusal(one("big.txt", "x".repeat(MAX_CHECKOUT_WRITE_BYTES + 1)))).toMatch(/more than 65536/);
    const many = Array.from({ length: MAX_CHECKOUT_WRITE_FILES + 1 }, (_, i) => ({ path: `t${i}_test.go`, content: "" }));
    expect(checkoutSpecRefusal({ from: "base", paths: [], write: many })).toMatch(/more than 16/);
    expect(checkoutSpecRefusal({ from: "candidate", write: [{ path: "a.go", content: "" }, { path: "a.go", content: "" }] })).toMatch(/listed twice/);
    expect(checkoutSpecRefusal({ from: "candidate", write: [{ path: "d", content: "" }, { path: "d/a.go", content: "" }] })).toMatch(/is a directory of/);
    expect(checkoutSpecRefusal({ from: "candidate", write: "a.go" })).toMatch(/must be an array/);
    // A base checkout must take something: a changed path or a supplied file.
    expect(checkoutSpecRefusal({ from: "base", paths: [] })).toMatch(/must list the changed paths to apply or add files with write/);
    expect(checkoutSpecRefusal({ from: "base", paths: [], write: [] })).toMatch(/must list the changed paths/);
    expect(checkoutSpecRefusal({ from: "base", paths: [], write: [{ path: "a_test.go", content: "" }] })).toBeUndefined();
    expect(checkoutSpecRefusal({ from: "base", paths: ["calc.go"] })).toBeUndefined();
    expect(checkoutSpecRefusal({ from: "candidate" })).toBeUndefined();
  });
});

function catOut(evidence: NonNullable<Awaited<ReturnType<typeof run>>["result"]["evidence"]>): string {
  return stdout(evidence.filter((e) => (e.payload as { command?: { id?: string } }).command?.id === "cat"));
}

describe("runInCheckout: prepare cache (#174)", () => {
  /** A repo whose preparation copies `in.txt` to the ignored `gen/out.txt` and counts its runs. */
  async function prepRepo() {
    const dir = await mkdtemp(path.join(os.tmpdir(), "graphloom-prep-"));
    const counter = path.join(dir, "..", `${path.basename(dir)}.count`);
    cleanup.push(dir, counter);
    const sh = (...args: string[]) => execFileAsync("git", args, { cwd: dir });
    await sh("init", "-q");
    await sh("config", "user.email", "test@example.com");
    await sh("config", "user.name", "Test");
    await writeFile(path.join(dir, ".gitignore"), "gen/\n");
    await writeFile(path.join(dir, "in.txt"), "one\n");
    await sh("add", ".");
    await sh("commit", "-q", "-m", "init");
    const pinnedHead = (await sh("rev-parse", "HEAD")).stdout.trim();
    const stateDir = await mkdtemp(path.join(os.tmpdir(), "graphloom-prep-state-"));
    cleanup.push(stateDir);
    const script = `echo run >> ${counter}; mkdir -p gen && cp in.txt gen/out.txt`;
    const declared = { id: "generate", argv: ["sh", "-c", script], inputs: ["in.txt"], outputs: ["gen/**"] };
    const runner = createBuiltinExecutorRunner({
      packages: [{ manifest: commandExecutorPackage, ...commandBinding() }],
      fallback: {
        runJob() {
          throw new Error("no non-command job expected in this test");
        },
      },
    });
    let n = 0;
    const checkout = async (prepare: Array<Record<string, unknown>>, command = ["cat", "gen/out.txt"]) => {
      n += 1;
      const job: JobSpec & { checkout: { from: "candidate" } } = {
        stageId: "fix",
        kind: "command",
        purpose: "check",
        instruction: "cat",
        readOnly: true,
        checkout: { from: "candidate" },
        input: { commands: [{ id: "cat", argv: command }] },
      };
      return runInCheckout({
        job,
        operationId: `op-${n}`,
        generation: 1,
        runId: "run-1",
        repoPath: dir,
        worktreePath: dir,
        pinnedHead,
        stateDir,
        artifactDir: stateDir,
        checks: [],
        prepare: prepare as never,
        bundlePath: stateDir,
        runner,
        signal: new AbortController().signal,
      });
    };
    const runs = async () => ((await readFile(counter, "utf8").catch(() => "")).match(/run/g) ?? []).length;
    const restoredKeys = (r: Awaited<ReturnType<typeof checkout>>) =>
      (r.result.evidence ?? []).flatMap((e) => {
        const tail = (e.payload as { command?: { stdoutTail?: string } }).command?.stdoutTail ?? "";
        return tail.startsWith("restored from cache ") ? [tail.slice("restored from cache ".length)] : [];
      });
    return { dir, stateDir, script, declared, checkout, runs, restoredKeys, pinnedHead };
  }

  it("runs the command once and restores it for a second checkout with unchanged inputs", async () => {
    const t = await prepRepo();
    const first = await t.checkout([t.declared]);
    const second = await t.checkout([t.declared]);
    expect(first.result.status, first.result.summary).toBe("ok");
    expect(second.result.status, second.result.summary).toBe("ok");
    expect(await t.runs()).toBe(1);
    expect(t.restoredKeys(first)).toEqual([]);
    expect(t.restoredKeys(second)).toHaveLength(1);
    expect(t.restoredKeys(second)[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(catOut(second.result.evidence ?? [])).toBe("one\n");
  });

  it("re-runs when a declared input changed, and refreshes the cache", async () => {
    const t = await prepRepo();
    await t.checkout([t.declared]);
    await writeFile(path.join(t.dir, "in.txt"), "two\n");
    const changed = await t.checkout([t.declared]);
    expect(await t.runs()).toBe(2);
    expect(t.restoredKeys(changed)).toEqual([]);
    expect(catOut(changed.result.evidence ?? [])).toBe("two\n");
    const again = await t.checkout([t.declared]);
    expect(await t.runs()).toBe(2);
    expect(t.restoredKeys(again)).toHaveLength(1);
    expect(catOut(again.result.evidence ?? [])).toBe("two\n");
  });

  it("caches nothing when the command fails", async () => {
    const t = await prepRepo();
    const failing = { ...t.declared, argv: ["sh", "-c", `${t.script}; exit 3`] };
    const first = await t.checkout([failing]);
    const second = await t.checkout([failing]);
    expect(first.result.status).toBe("failed");
    expect(second.result.status).toBe("failed");
    expect(await t.runs()).toBe(2);
    expect(t.restoredKeys(second)).toEqual([]);
    expect(await readdir(path.join(t.stateDir, "prepare-cache")).catch(() => [])).toEqual([]);
  });

  it("gives preparation the graph bundle's root as $GRAPHLOOM_PLUGIN_ROOT", async () => {
    const t = await prepRepo();
    const probe = { id: "plugin-root", argv: ["sh", "-c", `[ "$GRAPHLOOM_PLUGIN_ROOT" = '${t.stateDir}' ]`] };
    const result = await t.checkout([probe], ["true"]);
    expect(result.result.status, result.result.summary).toBe("ok");
  });

  it("gives preparation the run's pinned base commit as $GRAPHLOOM_BASE_COMMIT", async () => {
    const t = await prepRepo();
    const probe = { id: "base-commit", argv: ["sh", "-c", `[ "$GRAPHLOOM_BASE_COMMIT" = '${t.pinnedHead}' ] && git cat-file -e "$GRAPHLOOM_BASE_COMMIT:in.txt"`] };
    const result = await t.checkout([probe], ["true"]);
    expect(result.result.status, result.result.summary).toBe("ok");
  });

  it("always runs a prepare command that declares no inputs and outputs", async () => {
    const t = await prepRepo();
    const plain = { id: "generate", argv: t.declared.argv };
    await t.checkout([plain]);
    await t.checkout([plain]);
    expect(await t.runs()).toBe(2);
    await expect(readdir(path.join(t.stateDir, "prepare-cache"))).rejects.toThrow();
  });

  it("restores by copying: a job that edits restored output cannot change the cache", async () => {
    const t = await prepRepo();
    await t.checkout([t.declared]);
    const tamper = await t.checkout([t.declared], ["sh", "-c", "echo tampered >> gen/out.txt"]);
    expect(tamper.result.status, tamper.result.summary).toBe("ok");
    const third = await t.checkout([t.declared]);
    expect(await t.runs()).toBe(1);
    expect(catOut(third.result.evidence ?? [])).toBe("one\n");
  });

  it("treats a cache entry whose content no longer matches its digest as a miss", async () => {
    const t = await prepRepo();
    await t.checkout([t.declared]);
    const cache = path.join(t.stateDir, "prepare-cache", "generate");
    const [key] = await readdir(cache);
    await writeFile(path.join(cache, key!, "files", "0"), "corrupt\n");
    const again = await t.checkout([t.declared]);
    expect(await t.runs()).toBe(2);
    expect(catOut(again.result.evidence ?? [])).toBe("one\n");
  });
});

describe("matchFiles", () => {
  it("selects by ** / * / ? globs, honours ! exclusions and never enters a symlinked directory", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "graphloom-glob-"));
    cleanup.push(root);
    const outside = await mkdtemp(path.join(os.tmpdir(), "graphloom-glob-out-"));
    cleanup.push(outside);
    await mkdir(path.join(root, "a", "b"), { recursive: true });
    await writeFile(path.join(root, "a", "x.go"), "");
    await writeFile(path.join(root, "a", "x_test.go"), "");
    await writeFile(path.join(root, "a", "b", "y.go"), "");
    await writeFile(path.join(root, "top.go"), "");
    await writeFile(path.join(outside, "z.go"), "");
    await symlink(outside, path.join(root, "a", "link"));
    expect(await matchFiles(root, ["a/**/*.go", "!**/*_test.go"])).toEqual(["a/b/y.go", "a/x.go"]);
    expect(await matchFiles(root, ["**/*.go"])).toContain("top.go");
    expect(await matchFiles(root, ["a/?.go"])).toEqual(["a/x.go"]);
    expect(await matchFiles(root, ["a/link/z.go"])).toEqual([]);
    expect(await matchFiles(root, ["a/link/**"])).toEqual([]);
  });
});

describe("runInCheckout: prepare cache ordering and symlinks (#174)", () => {
  async function repo() {
    const dir = await mkdtemp(path.join(os.tmpdir(), "graphloom-prep2-"));
    const counter = path.join(dir, "..", `${path.basename(dir)}.count`);
    cleanup.push(dir, counter);
    const sh = (...args: string[]) => execFileAsync("git", args, { cwd: dir });
    await sh("init", "-q");
    await sh("config", "user.email", "test@example.com");
    await sh("config", "user.name", "Test");
    await writeFile(path.join(dir, ".gitignore"), "gen/\n");
    await writeFile(path.join(dir, "in.txt"), "one\n");
    await sh("add", ".");
    await sh("commit", "-q", "-m", "init");
    const pinnedHead = (await sh("rev-parse", "HEAD")).stdout.trim();
    const stateDir = await mkdtemp(path.join(os.tmpdir(), "graphloom-prep2-state-"));
    cleanup.push(stateDir);
    const runner = createBuiltinExecutorRunner({
      packages: [{ manifest: commandExecutorPackage, ...commandBinding() }],
      fallback: {
        runJob() {
          throw new Error("no non-command job expected in this test");
        },
      },
    });
    let n = 0;
    const checkout = async (prepare: Array<Record<string, unknown>>) => {
      n += 1;
      const job: JobSpec & { checkout: { from: "candidate" } } = {
        stageId: "fix",
        kind: "command",
        purpose: "check",
        instruction: "cat",
        readOnly: true,
        checkout: { from: "candidate" },
        input: { commands: [{ id: "cat", argv: ["cat", "gen/out.txt"] }] },
      };
      return runInCheckout({
        job,
        operationId: `op-${n}`,
        generation: 1,
        runId: "run-1",
        repoPath: dir,
        worktreePath: dir,
        pinnedHead,
        stateDir,
        artifactDir: stateDir,
        checks: [],
        prepare: prepare as never,
        bundlePath: stateDir,
        runner,
        signal: new AbortController().signal,
      });
    };
    const runs = async () => ((await readFile(counter, "utf8").catch(() => "")).match(/run/g) ?? []).length;
    return { dir, counter, stateDir, checkout, runs };
  }

  it("processes prepare commands in declaration order: an uncached cleanup before a cached generator does not delete what was restored", async () => {
    const t = await repo();
    const clean = { id: "clean", argv: ["sh", "-c", "rm -rf gen"] };
    const generate = {
      id: "generate",
      argv: ["sh", "-c", `echo run >> ${t.counter}; mkdir -p gen && cp in.txt gen/out.txt`],
      inputs: ["in.txt"],
      outputs: ["gen/**"],
    };
    const first = await t.checkout([clean, generate]);
    const second = await t.checkout([clean, generate]);
    expect(first.result.status, first.result.summary).toBe("ok");
    expect(second.result.status, second.result.summary).toBe("ok");
    expect(await t.runs()).toBe(1);
    expect(catOut(second.result.evidence ?? [])).toBe("one\n");
    const ids = (second.result.evidence ?? []).map((e) => (e.payload as { command?: { id?: string } }).command?.id);
    expect(ids.indexOf("clean")).toBeLessThan(ids.indexOf("generate"));
  });

  it("bypasses the cache when a declared input is a symbolic link, and says why", async () => {
    const t = await repo();
    await symlink("in.txt", path.join(t.dir, "link.txt"));
    const generate = {
      id: "generate",
      argv: ["sh", "-c", `echo run >> ${t.counter}; mkdir -p gen && cp link.txt gen/out.txt`],
      inputs: ["link.txt"],
      outputs: ["gen/**"],
    };
    const first = await t.checkout([generate]);
    await writeFile(path.join(t.dir, "in.txt"), "two\n");
    const second = await t.checkout([generate]);
    expect(await t.runs()).toBe(2);
    expect(catOut(first.result.evidence ?? [])).toBe("one\n");
    expect(catOut(second.result.evidence ?? [])).toBe("two\n");
    const bypass = (second.result.evidence ?? []).map((e) => (e.payload as { cache?: { reason?: string } }).cache?.reason);
    expect(bypass.find((r) => r !== undefined)).toMatch(/link\.txt is a symbolic link/);
  });
  it("saves a cached command's outputs before a later uncached command modifies them", async () => {
    const t = await repo();
    const generate = {
      id: "generate",
      argv: ["sh", "-c", `echo run >> ${t.counter}; mkdir -p gen && cp in.txt gen/out.txt`],
      inputs: ["in.txt"],
      outputs: ["gen/**"],
    };
    const append = { id: "append", argv: ["sh", "-c", "echo extra >> gen/out.txt"] };
    const first = await t.checkout([generate, append]);
    const second = await t.checkout([generate, append]);
    expect(first.result.status, first.result.summary).toBe("ok");
    expect(second.result.status, second.result.summary).toBe("ok");
    expect(await t.runs()).toBe(1);
    expect(catOut(first.result.evidence ?? [])).toBe("one\nextra\n");
    expect(catOut(second.result.evidence ?? [])).toBe("one\nextra\n");
  });

  it("bypasses the cache when a declared input lies behind a symbolic-link directory", async () => {
    const t = await repo();
    await mkdir(path.join(t.dir, "real"));
    await writeFile(path.join(t.dir, "real", "input"), "a\n");
    await symlink("real", path.join(t.dir, "linked"));
    const generate = {
      id: "generate",
      argv: ["sh", "-c", `echo run >> ${t.counter}; mkdir -p gen && cat in.txt linked/input > gen/out.txt`],
      inputs: ["in.txt", "linked/input"],
      outputs: ["gen/**"],
    };
    const first = await t.checkout([generate]);
    await writeFile(path.join(t.dir, "real", "input"), "b\n");
    const second = await t.checkout([generate]);
    expect(await t.runs()).toBe(2);
    expect(catOut(first.result.evidence ?? [])).toBe("one\na\n");
    expect(catOut(second.result.evidence ?? [])).toBe("one\nb\n");
    const reasons = (second.result.evidence ?? []).map((e) => (e.payload as { cache?: { reason?: string } }).cache?.reason);
    expect(reasons.find((r) => r !== undefined)).toMatch(/linked is a symbolic link/);
  });
  it("does not cache outputs when a symbolic-link directory hides part of an output glob", async () => {
    const t = await repo();
    await mkdir(path.join(t.dir, "real"));
    await symlink("real", path.join(t.dir, "linked"));
    const generate = {
      id: "generate",
      argv: ["sh", "-c", `echo run >> ${t.counter}; mkdir -p gen && cp in.txt gen/out.txt`],
      inputs: ["in.txt"],
      outputs: ["gen/out.txt", "linked/**"],
    };
    const first = await t.checkout([generate]);
    const second = await t.checkout([generate]);
    expect(first.result.status, first.result.summary).toBe("ok");
    expect(second.result.status, second.result.summary).toBe("ok");
    expect(await t.runs()).toBe(2);
    expect(await readdir(path.join(t.stateDir, "prepare-cache")).catch(() => [])).toEqual([]);
    const reasons = (second.result.evidence ?? []).map((e) => (e.payload as { cache?: { reason?: string } }).cache?.reason);
    expect(reasons.find((r) => r !== undefined)).toMatch(/linked is behind a symbolic link/);
  });

  it("leaves exactly the snapshot on a hit: a stale file matching an output glob is removed", async () => {
    const t = await repo();
    const listing = `${t.counter}.ls`;
    cleanup.push(listing);
    const generate = {
      id: "generate",
      argv: ["sh", "-c", `echo run >> ${t.counter}; mkdir -p gen && cp in.txt gen/out.txt`],
      inputs: ["in.txt"],
      outputs: ["gen/**"],
    };
    const stale = { id: "stale", argv: ["sh", "-c", "mkdir -p gen && echo old > gen/stale.txt"] };
    const list = { id: "list", argv: ["sh", "-c", `ls gen >> ${listing}`] };
    await t.checkout([generate]);
    const second = await t.checkout([stale, generate, list]);
    expect(second.result.status, second.result.summary).toBe("ok");
    expect(await t.runs()).toBe(1);
    expect((await readFile(listing, "utf8")).trim()).toBe("out.txt");
  });

  it("treats a cached file whose destination is now a directory as a miss, and removes nothing under it", async () => {
    const t = await repo();
    const listing = `${t.counter}.ls`;
    cleanup.push(listing);
    const generate = {
      id: "generate",
      argv: ["sh", "-c", `echo run >> ${t.counter}; mkdir -p gen; [ -d gen/out ] || cp in.txt gen/out`],
      inputs: ["in.txt"],
      outputs: ["gen/out"],
    };
    const dir = { id: "dir", argv: ["sh", "-c", "mkdir -p gen/out && echo keep > gen/out/keep.txt"] };
    const list = { id: "list", argv: ["sh", "-c", `ls gen/out >> ${listing}`] };
    await t.checkout([generate]);
    const second = await t.checkout([dir, generate, list]);
    expect(second.result.status, second.result.summary).toBe("ok");
    expect(await t.runs()).toBe(2);
    expect((await readFile(listing, "utf8")).trim()).toBe("keep.txt");
  });

  it("treats a declared output that the repository tracks as uncacheable", async () => {
    const t = await repo();
    const generate = {
      id: "generate",
      argv: ["sh", "-c", `echo run >> ${t.counter}; mkdir -p gen && cp in.txt gen/out.txt`],
      inputs: ["in.txt"],
      outputs: ["in.txt", "gen/**"],
    };
    await t.checkout([generate]);
    const second = await t.checkout([generate]);
    expect(await t.runs()).toBe(2);
    const reasons = (second.result.evidence ?? []).map((e) => (e.payload as { cache?: { reason?: string } }).cache?.reason);
    expect(reasons.find((r) => r !== undefined)).toMatch(/in\.txt is tracked/);
  });
});

describe("checkout file modes", () => {
  it("checks out with a developer's clone's modes under a private umask, and the state directory stays private", async () => {
    const previous = process.umask(0o077);
    try {
      const { dir } = await candidateRepo();
      // The base holds an executable script; the worktree adds a file in a new directory, both written under
      // umask 077, as a coding agent under the hub (UMask=0077) writes them.
      await writeFile(path.join(dir, "run.sh"), "#!/bin/sh\n", { mode: 0o700 });
      await execFileAsync("git", ["add", "run.sh"], { cwd: dir });
      await execFileAsync("git", ["commit", "-q", "-m", "script"], { cwd: dir });
      const head = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: dir })).stdout.trim();
      await mkdir(path.join(dir, "agents", "mock"), { recursive: true });
      await writeFile(path.join(dir, "agents", "mock", "agent.py"), "print('hi')\n");
      // A name that starts with two dots is still inside the checkout.
      await mkdir(path.join(dir, "..cache"));
      await writeFile(path.join(dir, "..cache", "entry"), "x\n");
      const job: JobSpec & { checkout: CheckoutSpec } = {
        stageId: "fix",
        kind: "command",
        purpose: "check",
        instruction: "list modes",
        readOnly: true,
        checkout: { from: "candidate", write: [{ path: "supplied/deep/proof.txt", content: "x\n" }] },
        input: {
          commands: [
            {
              id: "modes",
              argv: ["sh", "-c", "find . -path ./.git -prune -o -printf '%m %p\\n'; printf '%s parent\\n' \"$(stat -c %a ..)\"; printf '%s state\\n' \"$(stat -c %a ../..)\""],
            },
          ],
        },
      };
      const { result } = await run(dir, head, job);
      expect(result.status).toBe("ok");
      const modes = new Map(
        stdout(result.evidence ?? [])
          .trim()
          .split("\n")
          .map((line) => {
            const [mode, name] = line.split(" ");
            return [name!, mode!] as const;
          }),
      );
      expect(modes.get(".")).toBe("755");
      expect(modes.get("./calc.go")).toBe("644");
      expect(modes.get("./run.sh")).toBe("755");
      expect(modes.get("./agents")).toBe("755");
      expect(modes.get("./agents/mock")).toBe("755");
      expect(modes.get("./agents/mock/agent.py")).toBe("644");
      expect(modes.get("./..cache")).toBe("755");
      expect(modes.get("./..cache/entry")).toBe("644");
      expect(modes.get("./supplied/deep")).toBe("755");
      expect(modes.get("./supplied/deep/proof.txt")).toBe("644");
      // Only the checkout is opened up: the run's checkouts directory and its state directory keep mode 0700.
      expect(modes.get("parent")).toBe("700");
      expect(modes.get("state")).toBe("700");
    } finally {
      process.umask(previous);
    }
  });
});
