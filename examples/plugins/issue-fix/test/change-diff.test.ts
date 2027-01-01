// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { changeDiffCommand, writtenDiff } from "../src/change-diff.js";
import type { CommandRun } from "../src/evidence.js";

/** The command run for real, in a throwaway repository as the run's worktree has it: the change uncommitted over HEAD. */
describe("the exact change as a file for the read-only readers (real git)", () => {
  let repo: string;
  const git = (...args: string[]): string => {
    const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const put = (file: string, text: string | Buffer) => {
    mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    writeFileSync(path.join(repo, file), text);
  };
  const write = (args: { base?: string; commit?: string } = {}) => {
    const command = changeDiffCommand({ id: args.commit ?? "sha256:0a1b2c3d4e5f", base: args.base ?? "HEAD", ...(args.commit !== undefined ? { commit: args.commit } : {}) });
    const r = spawnSync(command.argv[0]!, command.argv.slice(1), { cwd: repo, encoding: "utf8" });
    return writtenDiff({ command: { id: command.id, argv: command.argv, exitCode: r.status, stdoutTail: r.stdout, stderrTail: r.stderr } } as unknown as CommandRun);
  };
  const diffOf = (written: ReturnType<typeof write>) => {
    if ("problem" in written) throw new Error(written.problem);
    return { ...written.diff, text: readFileSync(path.join(repo, written.diff.path), "utf8") };
  };

  beforeEach(() => {
    repo = mkdtempSync(path.join(os.tmpdir(), "change-diff-"));
    git("init", "-q");
    git("config", "user.name", "t");
    git("config", "user.email", "t@example.com");
    put("scan.go", "func scan(n int) error {\n\tif err := budget.Reserve(n); err != nil {\n\t\treturn err\n\t}\n\treturn read(n)\n}\n");
    put("old/name.go", Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n"));
    put("gone.go", "package gone\n");
    put("gen.pb.go", "generated 1\n");
    put(".gitattributes", "*.pb.go -diff\n");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  const change = () => {
    put("scan.go", "func scan(n int) error {\n\treturn read(n)\n}\n");
    put("new.go", "package fresh\n");
    put("logo.png", Buffer.from([0, 1, 2, 0]));
    put("gen.pb.go", "generated 2\n");
    mkdirSync(path.join(repo, "new"));
    renameSync(path.join(repo, "old/name.go"), path.join(repo, "new/name.go"));
    rmSync(path.join(repo, "gone.go"));
    put(".graphloom/.gitignore", "*\n");
    put(".graphloom/issues.json", "{}");
  };

  it("holds the worktree's additions, deletions, renames and untracked files, and names what it shows no content for", () => {
    change();
    const status = git("status", "--porcelain", "-uall");
    const objects = git("count-objects");
    const diff = diffOf(write());
    expect(diff.text).toContain("-\tif err := budget.Reserve(n); err != nil {");
    expect(diff.text).toContain("new file mode 100644\nindex 0000000..");
    expect(diff.text).toContain("+package fresh");
    expect(diff.text).toContain("rename from old/name.go\nrename to new/name.go");
    expect(diff.text).toContain("deleted file mode 100644");
    expect(diff.text).not.toContain(".graphloom");
    expect(diff).toMatchObject({ files: 6, lines: diff.text.split("\n").length - 1, opaque: ["gen.pb.go", "logo.png"], opaqueTotal: 2 });
    // The worktree, its index and its objects are as they were: the written file is ignored by Git.
    expect(git("status", "--porcelain", "-uall")).toBe(status);
    expect(git("count-objects")).toBe(objects);
  });

  it("holds a delivered commit against its base, whatever the worktree has", () => {
    const base = git("rev-parse", "HEAD");
    put("scan.go", "func scan(n int) error {\n\treturn read(n)\n}\n");
    git("commit", "-q", "-am", "deliver");
    const commit = git("rev-parse", "HEAD");
    put("new.go", "package later\n");
    const diff = diffOf(write({ base, commit }));
    expect(diff.path).toBe(`.graphloom/review/change-${commit.slice(0, 16)}.diff`);
    expect(diff.text).toContain("-\tif err := budget.Reserve(n); err != nil {");
    expect(diff.text).not.toContain("later");
  });

  it("is a problem, never an empty diff, when the change is empty, the commit is unknown or the output is not its own", () => {
    expect(write()).toEqual({ problem: "the change is empty" });
    expect(write({ commit: "c0ffee" })).toHaveProperty("problem");
    expect(writtenDiff({ command: { id: "change-diff", argv: [], exitCode: 0, stdoutTail: "lines=3\n", stderrTail: "" } } as unknown as CommandRun)).toEqual({ problem: "its output does not say what it wrote" });
  });
});
