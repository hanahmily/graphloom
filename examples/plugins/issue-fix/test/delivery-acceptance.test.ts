// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acceptanceFeedback, acceptanceInstruction, bodyCorrectionFeedback, bodyProblems, closingLine, deliveredCommit, deliveryCheckCommands, deliveryOptions, expectedClosing, onlyBodyMisses, parseAcceptance, unmet } from "../src/delivery-acceptance.js";
import { contextPart } from "../src/run-context.js";
import type { CommandRun } from "../src/evidence.js";
import { shippedProfile } from "../src/index.js";
import { parseProfile } from "../src/profile.js";
import { deliverCommands } from "../src/prompts.js";

/** The delivery and its check run for real, in a throwaway repository, as the run's worktree has them. */
describe("the delivery check and a delivery made again (real git)", () => {
  let repo: string;
  const git = (...args: string[]): string => {
    const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const run = (argv: string[]): { code: number; stdout: string; stderr: string; report: string } => {
    const report = path.join(repo, "..", `report-${path.basename(repo)}`);
    const r = spawnSync(argv[0]!, argv.slice(1), { cwd: repo, encoding: "utf8", env: { ...process.env, GRAPHLOOM_REPORT_FILE: report } });
    let text = "";
    try { text = readFileSync(report, "utf8"); } catch { /* no report */ }
    return { code: r.status ?? -1, stdout: r.stdout.trim(), stderr: r.stderr.trim(), report: text };
  };
  const deliver = (replace?: string, branch = "fix/7") => run(deliverCommands(branch, "Fix it\n\nFixes o/r#7", "body Fixes o/r#7", replace)[0]!.argv);
  const check = (commit: string, paths: string[], trailer = "Fixes o/r#7", branch = "fix/7") => run(deliveryCheckCommands({ branch, commit, trailer, paths })[0]!.argv);

  beforeEach(() => {
    repo = path.join(mkdtempSync(path.join(os.tmpdir(), "delivery-")), "repo");
    mkdirSync(repo);
    git("init", "-q", "-b", "main");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    writeFileSync(path.join(repo, "a.txt"), "one\n");
    writeFileSync(path.join(repo, "CHANGES.md"), "## 1\n");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    // The run's worktree: the change sits there uncommitted.
    writeFileSync(path.join(repo, "a.txt"), "two\n");
    writeFileSync(path.join(repo, "CHANGES.md"), "## 1\n- entry\n");
  });
  afterEach(() => rmSync(path.dirname(repo), { recursive: true, force: true }));

  it("passes for a delivery with a commit over the base holding the changed files, and keeps the pull request body as the report", () => {
    const d = deliver();
    expect(d.code, d.stderr).toBe(0);
    expect(d.report).toContain("body Fixes o/r#7");
    const c = check(d.stdout, ["a.txt", "CHANGES.md"]);
    expect(c.code, c.stderr).toBe(0);
    expect(c.stdout).toBe(`ok ${d.stdout}`);
  });

  it("accepts a rename, and checks a long list of paths within the executor's argument bound", () => {
    git("mv", "a.txt", "b.txt");
    const files: string[] = [];
    for (let i = 0; i < 150; i += 1) {
      const f = `gen/${"d".repeat(40)}/file-${i}.txt`;
      mkdirSync(path.join(repo, path.dirname(f)), { recursive: true });
      writeFileSync(path.join(repo, f), `${i}\n`);
      files.push(f);
    }
    const d = deliver();
    expect(d.code, d.stderr).toBe(0);
    const paths = ["a.txt", "b.txt", "CHANGES.md", ...files];
    const command = deliveryCheckCommands({ branch: "fix/7", commit: d.stdout, trailer: "Fixes o/r#7", paths })[0]!;
    expect(command.argv.length).toBeLessThanOrEqual(64);
    expect(command.argv.every((a) => a.length <= 4096)).toBe(true);
    const c = check(d.stdout, paths);
    expect(c.code, c.stderr).toBe(0);
    const missing = check(d.stdout, [...paths, "gen/nope.txt"]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("does not contain gen/nope.txt");
  });

  it("fails when the branch does not exist, naming it", () => {
    const c = check("0".repeat(40), ["a.txt"]);
    expect(c.code).toBe(1);
    expect(c.stderr).toContain("the branch fix/7 does not exist");
  });

  it("fails for a branch with no commit over the integrated base", () => {
    git("branch", "fix/7", "HEAD");
    const c = check(git("rev-parse", "HEAD"), ["a.txt"]);
    expect(c.code).toBe(1);
    expect(c.stderr).toContain("holds no commit over the integrated base");
    expect(c.stderr).toContain("the change is empty");
  });

  it("fails for a commit whose tree is the base's (an empty diff)", () => {
    const empty = git("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "empty\n\nFixes o/r#7");
    git("branch", "fix/7", empty);
    const c = check(empty, []);
    expect(c.code).toBe(1);
    expect(c.stderr).toContain("the delivered commit's tree is the integrated base's: the change is empty");
  });

  it("fails for a commit that holds .graphloom files", () => {
    mkdirSync(path.join(repo, ".graphloom"));
    writeFileSync(path.join(repo, ".graphloom", "issues.json"), "{}");
    git("add", "-f", "-A");
    const tree = git("write-tree");
    const bad = git("commit-tree", tree, "-p", "HEAD", "-m", "bad\n\nFixes o/r#7");
    git("branch", "fix/7", bad);
    git("reset", "-q");
    const c = check(bad, ["a.txt"]);
    expect(c.code).toBe(1);
    expect(c.stderr).toContain("contains .graphloom files, which belong to the run: .graphloom/issues.json");
  });

  it("never lets the delivery itself put .graphloom files in the commit", () => {
    mkdirSync(path.join(repo, ".graphloom"));
    writeFileSync(path.join(repo, ".graphloom", "issues.json"), "{}");
    const d = deliver();
    expect(d.code, d.stderr).toBe(0);
    expect(check(d.stdout, ["a.txt", ".graphloom/issues.json"]).code).toBe(0);
    expect(git("diff", "--name-only", "HEAD", d.stdout)).toBe("CHANGES.md\na.txt");
  });

  it("fails for a changed file the commit lacks, and for a commit message without its closing line", () => {
    const d = deliver();
    const missing = check(d.stdout, ["a.txt", "b.txt"]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("does not contain b.txt, which the change touches");
    const noTrailer = check(d.stdout, ["a.txt"], "Fixes o/r#99");
    expect(noTrailer.code).toBe(1);
    expect(noTrailer.stderr).toContain("the commit message lacks its closing line: Fixes o/r#99");
  });

  it("fails when the branch moved off the delivered commit", () => {
    const d = deliver();
    const other = git("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "other");
    git("update-ref", "refs/heads/fix/7", other);
    const c = check(d.stdout, ["a.txt"]);
    expect(c.code).toBe(1);
    expect(c.stderr).toContain("not at the delivered commit");
  });

  it("delivers again over the branch the run made, and only while the branch still stands there", () => {
    const first = deliver();
    // Without the earlier commit named, an existing branch is still refused, as before.
    const refused = deliver();
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("branch fix/7 already exists");
    writeFileSync(path.join(repo, "a.txt"), "three\n");
    const second = deliver(first.stdout);
    expect(second.code, second.stderr).toBe(0);
    expect(second.stdout).not.toBe(first.stdout);
    expect(git("rev-parse", "refs/heads/fix/7")).toBe(second.stdout);
    expect(git("show", `${second.stdout}:a.txt`)).toBe("three");
    // A branch someone else moved is not replaced.
    const moved = git("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "someone else");
    git("update-ref", "refs/heads/fix/7", moved);
    const stale = deliver(second.stdout);
    expect(stale.code).toBe(1);
    expect(stale.stderr).toContain("branch fix/7 already exists");
    expect(git("rev-parse", "refs/heads/fix/7")).toBe(moved);
  });
});

describe("delivery acceptance, pure parts", () => {
  const PROFILE = parseProfile(shippedProfile("banyandb"));
  const run = (over: Partial<CommandRun["command"]>): CommandRun => ({ record: { ref: "ev-1", kind: "command", generation: 1, payload: {} }, command: { id: "deliver", argv: [], exitCode: 0, stdoutTail: "", stderrTail: "", ...over } });

  it("reads the delivered commit from the deliver command's last line", () => {
    expect(deliveredCommit(run({ stdoutTail: "warning\n869712f09abc\n" }))).toBe("869712f09abc");
    expect(deliveredCommit(run({ stdoutTail: "not a commit id\n" }))).toBeUndefined();
  });

  it("takes the commit message's closing line", () => {
    expect(closingLine("Title\n\nBody\n\nFixes o/r#1\n")).toBe("Fixes o/r#1");
  });

  it("expects the closing reference the pull request settings imply", () => {
    expect(expectedClosing(PROFILE, 7)).toEqual([expect.stringContaining("Fixes apache/skywalking#7.")]);
    const keeps = parseProfile({ ...(shippedProfile("banyandb-ql") as Record<string, unknown>), pullRequest: { ...((shippedProfile("banyandb-ql") as { pullRequest: object }).pullRequest) } });
    expect(expectedClosing(keeps, 7)).toEqual([expect.stringMatching(/^Implements /)]);
    const plain = parseProfile({ ...(shippedProfile("banyandb") as Record<string, unknown>), pullRequest: { checklist: [], footer: ["Thanks."] } });
    expect(expectedClosing(plain, 7)).toEqual(["apache/skywalking#7"]);
  });

  it("finds a missing, empty or unreferenced pull request body", () => {
    const withBody = (text: string | undefined) => run(text === undefined ? {} : { report: { text, truncated: false } });
    expect(bodyProblems(PROFILE, 7, withBody(undefined))[0]).toContain("missing or empty");
    expect(bodyProblems(PROFILE, 7, withBody("  \n"))[0]).toContain("missing or empty");
    expect(bodyProblems(PROFILE, 7, withBody("no ref"))[0]).toContain("closing reference");
    expect(bodyProblems(PROFILE, 7, withBody(expectedClosing(PROFILE, 7).join("\n")))).toEqual([]);
    // A body longer than the report keeps only its tail: its non-empty tail is accepted, the closing line may lie before it.
    expect(bodyProblems(PROFILE, 7, run({ report: { text: "tail only", truncated: true } }))).toEqual([]);
  });

  it("defaults the reader on, and refuses a section it does not know", () => {
    expect(deliveryOptions(PROFILE)).toEqual({ options: { acceptanceCheck: true, openPullRequest: false } });
    expect(deliveryOptions({ ...PROFILE, delivery: { acceptanceCheck: false } } as never)).toEqual({ options: { acceptanceCheck: false, openPullRequest: false } });
    expect(deliveryOptions({ ...PROFILE, delivery: { openPullRequest: true, headRepository: "forker/x" } } as never)).toEqual({ options: { acceptanceCheck: true, openPullRequest: true, headRepository: "forker/x" } });
    expect(deliveryOptions({ ...PROFILE, delivery: { other: 1 } } as never)).toEqual({ problem: expect.stringContaining("delivery.other") });
  });

  it("reads a judgement only when every item has a requirement, a verdict and its evidence", () => {
    const ok = parseAcceptance({ items: [{ requirement: "a", verdict: "met", evidence: "x.go:1" }, { requirement: "b", verdict: "not-met", evidence: "y.go:2 missing" }] });
    expect("items" in ok && unmet(ok.items).map((i) => i.requirement)).toEqual(["b"]);
    for (const bad of [null, {}, { items: [] }, { items: [{ requirement: "a", verdict: "maybe", evidence: "x" }] }, { items: [{ requirement: "a", verdict: "met", evidence: "" }] }, { items: [{ verdict: "met", evidence: "x" }] }]) {
      expect(parseAcceptance(bad), JSON.stringify(bad)).toHaveProperty("problem");
    }
  });

  it("reads what a not-met item is about: the body's words alone, or (by default) the change", () => {
    const read = parseAcceptance({ items: [{ requirement: "a", verdict: "not-met", evidence: "x", about: "body" }, { requirement: "b", verdict: "not-met", evidence: "y" }] });
    expect("items" in read && read.items.map((i) => i.about)).toEqual(["body", "change"]);
    if (!("items" in read)) throw new Error("unreadable");
    expect(onlyBodyMisses(unmet(read.items))).toBe(false);
    expect(onlyBodyMisses(unmet(read.items).slice(0, 1))).toBe(true);
    expect(onlyBodyMisses([])).toBe(false);
    expect(bodyCorrectionFeedback(unmet(read.items).slice(0, 1)).join("\n")).toContain("do not change any file");
  });

  it("puts the operator's answers and the body in the reader's assignment only when there are any", () => {
    const args = { ref: "o/r#7", context: contextPart({ snapshot: "the issue" }).lines, branch: "fix/7", commit: "c0ffee", base: "b", diff: { path: "d.diff", lines: 1, files: 1, opaque: [], opaqueTotal: 0 }, checks: [], exclusions: [] };
    const plain = acceptanceInstruction(args);
    expect(plain).not.toContain("standing instructions");
    expect(plain).not.toContain("pull request body the run wrote");
    const full = acceptanceInstruction({ ...args, context: contextPart({ answers: [{ questionId: "q", question: "Which?", answer: "This one.", operator: "m" }] }).lines, answered: true, body: { text: "### Fix\nbody\n" } });
    expect(full).toContain("Answer (m): This one.");
    expect(full).toContain("```\n### Fix\nbody\n```");
    expect(full).toContain("`about`");
  });

  it("gives Fix the unmet items with their evidence, bounded", () => {
    const items = Array.from({ length: 30 }, (_, i) => ({ requirement: `item ${i}`, verdict: "not-met" as const, evidence: `file.go:${i}`, about: "change" as const }));
    const lines = acceptanceFeedback(items);
    expect(lines.join("\n")).toContain("item 0\n  Not met: file.go:0");
    expect(lines.at(-1)).toContain("10 more item(s) not met");
  });
});
