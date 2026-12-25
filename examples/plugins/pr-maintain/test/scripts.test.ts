// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { addedEntries, changelogWriteCommand, checkChangelog, settleChangelog } from "../src/kit/changelog.js";
import { APPLY_SCRIPT, COMPOSE_SCRIPT, parseApply, parseCompose, parseStatus, STATUS_SCRIPT } from "../src/scripts.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A repository with `main` and a pull request branch `fix` off it, each with its own commits. */
function repo(): { dir: string; git: (...args: string[]) => string; write: (files: Record<string, string>) => void; commit: (m: string) => string } {
  const dir = mkdtempSync(path.join(tmpdir(), "pr-maintain-scripts-"));
  dirs.push(dir);
  const git = (...args: string[]): string => execFileSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: dir } }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Dev");
  git("config", "user.email", "dev@example.com");
  const write = (files: Record<string, string>): void => {
    for (const [f, t] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      writeFileSync(path.join(dir, f), t);
    }
  };
  const commit = (m: string): string => {
    git("add", "-A");
    git("commit", "-q", "-m", m);
    return git("rev-parse", "HEAD");
  };
  return { dir, git, write, commit };
}

function run(dir: string, script: string, name: string, args: string[]): { report: string; code: number; stderr: string } {
  const report = path.join(dir, `.report-${name}`);
  try {
    execFileSync("sh", ["-c", script, name, ...args], { cwd: dir, env: { ...process.env, GRAPHLOOM_REPORT_FILE: report, HOME: dir }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { report: readFileSync(report, "utf8"), code: 0, stderr: "" };
  } catch (err) {
    const e = err as { status: number; stderr: string };
    let text = "";
    try { text = readFileSync(report, "utf8"); } catch { /* none */ }
    return { report: text, code: e.status, stderr: e.stderr };
  } finally {
    rmSync(report, { force: true });
  }
}

// Every test runs dozens of synchronous git and sh processes (a repository, its commits, the scripts): on a loaded CI runner the
// conflict test outran vitest's default 5 s although nothing was wrong (run 50051220497).
describe("the git scripts", { timeout: 60_000 }, () => {
  it("pr-status: a head that contains its base is not behind; one that does not is, with the files a rebase conflicts in", () => {
    const r = repo();
    r.write({ "a.txt": "one\ntwo\nthree\n", "b.txt": "b\n" });
    const root = r.commit("init");
    r.git("checkout", "-q", "-b", "fix");
    r.write({ "a.txt": "one\nTWO (fix)\nthree\n", "weird name\twith tab.txt": "x\n" });
    const head = r.commit("fix two");
    expect(parseStatus(run(r.dir, STATUS_SCRIPT, "pr-status", [root, head]).report)).toEqual({ kind: "status", mergeBase: root, behind: false, incoming: 0, conflicts: [], conflictTotal: 0 });
    r.git("checkout", "-q", "main");
    r.write({ "b.txt": "b changed\n" });
    const clean = r.commit("main: b");
    expect(parseStatus(run(r.dir, STATUS_SCRIPT, "pr-status", [clean, head]).report)).toMatchObject({ behind: true, incoming: 1, conflictTotal: 0, conflicts: [] });
    r.write({ "a.txt": "one\nTWO (main)\nthree\n" });
    const conflicting = r.commit("main: two");
    expect(parseStatus(run(r.dir, STATUS_SCRIPT, "pr-status", [conflicting, head]).report)).toMatchObject({ behind: true, incoming: 2, conflictTotal: 1, conflicts: ["a.txt"] });
    expect(parseStatus(run(r.dir, STATUS_SCRIPT, "pr-status", [conflicting, "0".repeat(40)]).report)).toEqual({ kind: "head-missing" });
  });

  it("pr-apply carries the change onto the base as an uncommitted change, markers in a conflicted file, both sides reported; pr-compose replays clean commits and squashes otherwise", () => {
    const r = repo();
    r.write({ "a.txt": "one\ntwo\nthree\n", "b.txt": "b\n" });
    r.commit("init");
    r.git("checkout", "-q", "-b", "fix");
    r.write({ "c_test.go": "package c\n\nfunc TestNew(t *testing.T) {}\n" });
    r.commit("fix: add a test");
    r.write({ "b.txt": "b fixed\n" });
    const head = r.commit("fix: b");
    r.git("checkout", "-q", "main");
    r.write({ "a.txt": "one\ntwo\nthree\nfour\n" });
    const base = r.commit("main: four");
    // Clean: both commits replay; the tree is the merge.
    const applied = run(r.dir, APPLY_SCRIPT, "pr-apply", [base, head, "16000", "", "--", "_test.go"]);
    expect(applied.code, applied.stderr).toBe(0);
    const a = parseApply(applied.report);
    expect(a).toMatchObject({ kind: "applied", incomingTotal: 1, prCommitTotal: 2, changedTotal: 2, conflictTotal: 0, conflicts: [], ignoredAdded: [] });
    expect(a!.kind === "applied" && a!.added).toEqual([{ path: "c_test.go", lines: "+package c\n+\n+func TestNew(t *testing.T) {}" }]);
    expect(readFileSync(path.join(r.dir, "b.txt"), "utf8")).toBe("b fixed\n");
    expect(readFileSync(path.join(r.dir, "a.txt"), "utf8")).toBe("one\ntwo\nthree\nfour\n");
    expect(r.git("rev-parse", "HEAD")).toBe(base);
    expect(r.git("status", "--porcelain")).toContain("b.txt");
    const composed = parseCompose(run(r.dir, COMPOSE_SCRIPT, "pr-compose", [base, head, "2026-12-01T00:00:00Z", "pr-maintain/7", "Fix b"]).report);
    expect(composed).toMatchObject({ kind: "composed", mode: "replayed", prCommits: 2 });
    const c = composed as Extract<typeof composed, { kind: "composed" }>;
    expect(c.commits.map((x) => x.subject)).toEqual(["fix: b", "fix: add a test"]);
    expect(r.git("rev-parse", `${c.commit}~2`)).toBe(base);
    expect(r.git("rev-parse", `pr-maintain/7-${c.commit.slice(0, 12)}`)).toBe(c.commit);
    // Deterministic: the same inputs compose the same commit.
    expect(parseCompose(run(r.dir, COMPOSE_SCRIPT, "pr-compose", [base, head, "2026-12-01T00:00:00Z", "pr-maintain/7", "Fix b"]).report)).toMatchObject({ commit: c.commit });
  });

  it("pr-apply keeps its report under the executor's 64 KiB tail however many test files the change adds, and the conflict stays in it (#1547: 127 files)", () => {
    const r = repo();
    const changes = "# Changes\n\n## 0.9.0\n\n### Bugs\n\n- Old fix.\n\n## 0.8.0\n\n- Older.\n";
    r.write({ "CHANGES.md": changes });
    r.commit("init");
    r.git("checkout", "-q", "-b", "big");
    const files: Record<string, string> = { "CHANGES.md": changes.replace("- Old fix.\n", "- Old fix.\n- The change's fix.\n") };
    for (let i = 0; i < 80; i++) files[`pkg${i}/a_test.go`] = Array.from({ length: 80 }, (_, j) => `func Test${i}_${j}(t *testing.T) { _ = "line ${j} of a long enough test body to count" }`).join("\n") + "\n";
    r.write(files);
    const head = r.commit("feat: big");
    r.git("checkout", "-q", "main");
    r.write({ "CHANGES.md": changes.replace("- Old fix.\n", "- Old fix.\n- The base's fix.\n") });
    const base = r.commit("main: entry");
    const out = run(r.dir, APPLY_SCRIPT, "pr-apply", [base, head, "16000", "CHANGES.md", "--", "_test.go"]);
    expect(Buffer.byteLength(out.report)).toBeLessThan(65_536);
    const a = parseApply(out.report.slice(-65_536));
    expect(a).toMatchObject({ kind: "applied", conflictTotal: 1, conflicts: [{ path: "CHANGES.md" }] });
  });

  it("pr-apply reports each side's diff of the changelog; the kit merges git's real conflict in it, and the write command writes it", () => {
    const r = repo();
    const changes = "# Changes\n\n## 0.9.0\n\n### Bugs\n\n- Old fix.\n\n## 0.8.0\n\n- Older.\n";
    r.write({ "CHANGES.md": changes });
    r.commit("init");
    r.git("checkout", "-q", "-b", "fix");
    r.write({ "CHANGES.md": changes.replace("- Old fix.\n", "- Old fix.\n- The change's fix,\n  over two lines.\n") });
    const head = r.commit("fix: entry");
    r.git("checkout", "-q", "main");
    r.write({ "CHANGES.md": changes.replace("- Old fix.\n", "- Old fix.\n- The base's fix.\n") });
    const base = r.commit("main: entry");
    const a = parseApply(run(r.dir, APPLY_SCRIPT, "pr-apply", [base, head, "16000", "CHANGES.md", "--", "_test.go"]).report);
    expect(a).toMatchObject({ kind: "applied", conflictTotal: 1, changelog: { oursComplete: true, theirsComplete: true } });
    const report = a as Extract<typeof a, { kind: "applied" }>;
    expect(addedEntries(report.changelog!.ours).entries.map((e) => e.key)).toEqual(["- The change's fix, over two lines."]);
    expect(addedEntries(report.changelog!.theirs).entries.map((e) => e.key)).toEqual(["- The base's fix."]);
    const left = readFileSync(path.join(r.dir, "CHANGES.md"), "utf8");
    const merged = settleChangelog({ text: left, change: addedEntries(report.changelog!.ours), base: addedEntries(report.changelog!.theirs) });
    expect(merged.kind).toBe("merged");
    const want = changes.replace("- Old fix.\n", "- Old fix.\n- The base's fix.\n- The change's fix,\n  over two lines.\n");
    expect((merged as { text: string }).text).toBe(want);
    const write = changelogWriteCommand("CHANGES.md", want);
    execFileSync(write.argv[0]!, write.argv.slice(1), { cwd: r.dir });
    expect(readFileSync(path.join(r.dir, "CHANGES.md"), "utf8")).toBe(want);
    expect(checkChangelog({ text: want, change: addedEntries(report.changelog!.ours), base: addedEntries(report.changelog!.theirs), baseline: left })).toMatchObject({ ok: true });
    // Without a changelog path, no changelog line.
    r.git("checkout", "-q", "--", ".");
    r.git("reset", "-q", "--hard", base);
    expect(parseApply(run(r.dir, APPLY_SCRIPT, "pr-apply", [base, head, "16000", "", "--", "_test.go"]).report)).not.toHaveProperty("changelog");
  });

  it("pr-apply reports a file the change adds that the repository ignores (a force-added fixture), so it is never dropped silently", () => {
    const r = repo();
    r.write({ ".gitignore": "*.bin\n", "a.txt": "a\n" });
    r.commit("init");
    r.git("checkout", "-q", "-b", "fix");
    r.write({ "fixture.bin": "data\n", "b.txt": "b\n" });
    r.git("add", "-f", "fixture.bin", "b.txt");
    r.git("commit", "-q", "-m", "fix: fixture");
    const head = r.git("rev-parse", "HEAD");
    r.git("checkout", "-q", "main");
    r.write({ "a.txt": "a2\n" });
    const base = r.commit("main: a");
    const a = parseApply(run(r.dir, APPLY_SCRIPT, "pr-apply", [base, head, "16000", "", "--", "_test.go"]).report);
    expect(a).toMatchObject({ kind: "applied", ignoredAdded: ["fixture.bin"] });
  });

  it("a conflict: pr-apply leaves markers and reports both sides; after a resolution pr-compose writes one commit with the head's message", () => {
    const r = repo();
    r.write({ "a.txt": "one\ntwo\nthree\n" });
    r.commit("init");
    r.git("checkout", "-q", "-b", "fix");
    r.write({ "a.txt": "one\nTWO (fix)\nthree\n" });
    const head = r.commit("fix: two\n\nThe body.");
    r.git("checkout", "-q", "main");
    r.write({ "a.txt": "one\nTWO (main)\nthree\n" });
    const base = r.commit("main: two");
    const a = parseApply(run(r.dir, APPLY_SCRIPT, "pr-apply", [base, head, "16000", "", "--", "_test.go"]).report);
    expect(a).toMatchObject({ kind: "applied", conflictTotal: 1, incoming: [{ commit: base, subject: "main: two" }], prCommits: [{ commit: head, subject: "fix: two" }] });
    const conflict = (a as Extract<typeof a, { kind: "applied" }>).conflicts[0]!;
    expect(conflict.path).toBe("a.txt");
    expect(conflict.ours).toContain("+TWO (fix)");
    expect(conflict.theirs).toContain("+TWO (main)");
    expect(readFileSync(path.join(r.dir, "a.txt"), "utf8")).toMatch(/^<{7} /m);
    writeFileSync(path.join(r.dir, "a.txt"), "one\nTWO (fix, main)\nthree\n");
    const c = parseCompose(run(r.dir, COMPOSE_SCRIPT, "pr-compose", [base, head, "2026-12-01T00:00:00Z", "pr-maintain/7", "Fix two"]).report);
    expect(c).toMatchObject({ kind: "composed", mode: "squashed", prCommits: 1 });
    const commit = (c as Extract<typeof c, { kind: "composed" }>).commit;
    expect(r.git("log", "-1", "--format=%B", commit)).toBe("fix: two\n\nThe body.");
    expect(r.git("show", `${commit}:a.txt`)).toBe("one\nTWO (fix, main)\nthree");
    expect(r.git("rev-parse", `${commit}^`)).toBe(base);
  });

  it("a squash of several commits keeps the head commit's author and adds a Co-authored-by trailer for every other distinct author", () => {
    const r = repo();
    r.write({ "a.txt": "one\ntwo\nthree\n" });
    r.commit("init");
    r.git("checkout", "-q", "-b", "fix");
    const as = (name: string, email: string, files: Record<string, string>, m: string): void => {
      r.write(files);
      r.git("add", "-A");
      r.git("-c", `user.name=${name}`, "-c", `user.email=${email}`, "commit", "-q", "-m", m);
    };
    as("Ann", "ann@example.com", { "a.txt": "one\nTWO (fix)\nthree\n" }, "fix: two");
    as("Bob", "bob@example.com", { "b.txt": "b\n" }, "fix: b");
    as("ANN again", "Ann@Example.com", { "c.txt": "c\n" }, "fix: c");
    as("Dev", "dev@example.com", { "d.txt": "d\n" }, "fix: d");
    const head = r.git("rev-parse", "HEAD");
    r.git("checkout", "-q", "main");
    r.write({ "a.txt": "one\nTWO (main)\nthree\n" });
    const base = r.commit("main: two");
    run(r.dir, APPLY_SCRIPT, "pr-apply", [base, head, "16000", "", "--", "_test.go"]);
    writeFileSync(path.join(r.dir, "a.txt"), "one\nTWO (fix, main)\nthree\n");
    const c = parseCompose(run(r.dir, COMPOSE_SCRIPT, "pr-compose", [base, head, "2026-12-01T00:00:00Z", "pr-maintain/7", "Fix two"]).report);
    expect(c).toMatchObject({ kind: "composed", mode: "squashed", prCommits: 4 });
    const commit = (c as Extract<typeof c, { kind: "composed" }>).commit;
    expect(r.git("log", "-1", "--format=%an <%ae>", commit)).toBe("Dev <dev@example.com>");
    const message = r.git("log", "-1", "--format=%B", commit);
    expect(message).toContain("- fix: two\n- fix: b\n- fix: c\n- fix: d\n\nCo-authored-by: Ann <ann@example.com>\nCo-authored-by: Bob <bob@example.com>");
    expect(message.match(/Co-authored-by:/g)).toHaveLength(2);
    expect(r.git("log", "-1", "--format=%(trailers:key=Co-authored-by,valueonly)", commit).split("\n").filter(Boolean)).toEqual(["Ann <ann@example.com>", "Bob <bob@example.com>"]);
  });
});
