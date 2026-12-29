// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LEDGER_REF, ledgerReadCommand, ledgerWriteCommand, readLedger } from "../src/index.js";
import { recordCommand } from "../src/ledger.js";
import { commandEvidence } from "../src/samples.js";
import { windowAt } from "../src/window.js";

let repo = "";
beforeEach(() => {
  repo = mkdtempSync(path.join(tmpdir(), "ci-ledger-"));
  execFileSync("git", ["init", "-q", repo]);
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));

const w = (iso: string) => windowAt(Date.parse(iso));
const run = (argv: string[], env: Record<string, string> = {}) => spawnSync(argv[0]!, argv.slice(1), { cwd: repo, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", ...env } });
const read = (win: ReturnType<typeof w>) => run(ledgerReadCommand(win).argv);
const write = (win: ReturnType<typeof w>, entries: string[], retainDays = 14, hist: string[] = []) => run(ledgerWriteCommand(win, entries, hist, `headline of ${win.name}`, retainDays).argv);
const ledgerOf = (win: ReturnType<typeof w>) => {
  const r = read(win);
  return readLedger([commandEvidence("e1", "ledger-read", { exitCode: r.status ?? 1, stdout: r.stdout })]);
};

describe("the ledger ref", () => {
  it("is absent in a repository that has none, and reads as empty", () => {
    const r = read(w("2026-12-28T14:00:00Z"));
    expect(r.stdout).toBe("ledger absent\nend\n");
    const l = ledgerOf(w("2026-12-28T14:00:00Z"));
    expect(l).toMatchObject({ ok: true, value: { baseline: "absent" } });
  });

  it("holds the failed jobs a scan of a window read, and a read of that window finds them", () => {
    const win = w("2026-12-28T14:00:00Z");
    const r = write(win, ["100-1-1001", "101-2-1002"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/^advanced [0-9a-f]{40}\ncur absent\n$/);
    const l = ledgerOf(win);
    expect(l.ok && [...l.value.seen].sort()).toEqual(["100-1-1001", "101-2-1002"]);
    expect(l.ok && [...l.value.windows]).toEqual(["2026-12-28T14Z"]);
    // The next window's read sees them too (a job that failed while its run went on is taken by the window the run ended in, unless
    // the earlier scan already read it), and that the window was scanned; a window beyond the horizon sees neither.
    const next = ledgerOf(w("2026-12-28T15:00:00Z"));
    expect(next.ok && next.value.seen.size).toBe(2);
    expect(next.ok && next.value.windows.has("2026-12-28T14Z")).toBe(true);
    const far = ledgerOf(w("2026-12-29T03:00:00Z"));
    expect(far.ok && far.value.seen.size).toBe(0);
    // An earlier window scanned after a later one took what the run deferred sees it too, so it is not counted twice.
    const before = ledgerOf(w("2026-12-28T13:00:00Z"));
    expect(before.ok && before.value.seen.size).toBe(2);
  });

  it("adds to a window's entries when it is scanned again: a rescan's new failures join the ones already held", () => {
    const win = w("2026-12-28T14:00:00Z");
    write(win, ["1-1-1"]);
    write(win, ["2-1-2"]);
    write(win, []);
    const l = ledgerOf(win);
    expect(l.ok && [...l.value.seen].sort()).toEqual(["1-1-1", "2-1-2"]);
  });

  it("keeps earlier windows when a later one is written, and writes a window again without duplicating it", () => {
    write(w("2026-12-28T13:00:00Z"), ["1-1-1"]);
    write(w("2026-12-28T14:00:00Z"), ["2-1-2"]);
    write(w("2026-12-28T14:00:00Z"), ["2-1-2", "3-1-3"]);
    const tree = execFileSync("git", ["ls-tree", "-r", "--name-only", LEDGER_REF], { cwd: repo, encoding: "utf8" }).trim().split("\n").sort();
    expect(tree).toEqual(["seen/2026-12-28T13Z/1-1-1", "seen/2026-12-28T14Z/2-1-2", "seen/2026-12-28T14Z/3-1-3", "windows/2026-12-28T13Z", "windows/2026-12-28T14Z"]);
    expect(execFileSync("git", ["rev-list", "--count", LEDGER_REF], { cwd: repo, encoding: "utf8" }).trim()).toBe("3");
  });

  it("drops windows older than the retention", () => {
    write(w("2026-12-01T00:00:00Z"), ["1-1-1"]);
    write(w("2026-12-28T14:00:00Z"), ["2-1-2"], 14);
    const tree = execFileSync("git", ["ls-tree", "-r", "--name-only", LEDGER_REF], { cwd: repo, encoding: "utf8" });
    expect(tree).not.toContain("2026-12-01");
    expect(tree).toContain("2026-12-28T14Z");
  });

  it("writes an empty window (no entries) as a scanned window", () => {
    expect(write(w("2026-12-28T14:00:00Z"), []).status).toBe(0);
    const l = ledgerOf(w("2026-12-28T14:00:00Z"));
    expect(l.ok && l.value.windows.has("2026-12-28T14Z")).toBe(true);
  });

  it("leaves the working tree, the index and the branches alone, and runs no hook", () => {
    writeFileSync(path.join(repo, "f.txt"), "x");
    execFileSync("git", ["add", "f.txt"], { cwd: repo });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "c"], { cwd: repo });
    const hooks = path.join(repo, ".git", "hooks");
    writeFileSync(path.join(hooks, "post-commit"), "#!/bin/sh\ntouch /tmp/ci-ledger-hook-ran\n", { mode: 0o755 });
    const before = execFileSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" });
    write(w("2026-12-28T14:00:00Z"), ["1-1-1"]);
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" })).toBe(before);
    expect(readFileSync(path.join(repo, "f.txt"), "utf8")).toBe("x");
    expect(execFileSync("git", ["branch", "--list"], { cwd: repo, encoding: "utf8" }).trim().split("\n")).toHaveLength(1);
  });

  it("loses no entry when two scans write different windows from the same starting point", () => {
    // The CAS reloads and merges: write window A, then B on a stale view is the same as B after A.
    const a = write(w("2026-12-28T13:00:00Z"), ["1-1-1"]);
    const b = write(w("2026-12-28T14:00:00Z"), ["2-1-2"]);
    expect([a.status, b.status]).toEqual([0, 0]);
    const l = ledgerOf(w("2026-12-28T14:00:00Z"));
    expect(l.ok && l.value.windows.size).toBe(2);
  });
});

describe("the seen-set's reach", () => {
  it("follows the profile's margin: a failure deferred by up to the margin is found by a scan of the window it completed in", () => {
    // Held under 14:00 (the window its run ended in), completed a day earlier: a scan of that earlier window reads it only with the margin.
    write(w("2026-12-28T14:00:00Z"), ["5-1-5"]);
    const early = w("2026-12-27T14:00:00Z");
    const seenBy = (margin?: number) => {
      const r = run(ledgerReadCommand(early, margin).argv);
      const l = readLedger([commandEvidence("e1", "ledger-read", { exitCode: r.status ?? 1, stdout: r.stdout })]);
      return l.ok ? [...l.value.seen] : [];
    };
    expect(seenBy()).toEqual([]);
    expect(seenBy(24)).toEqual(["5-1-5"]);
  });
});

describe("the write command's arguments", () => {
  it("stay within the command executor's 64 arguments of 4,096 characters for the most a scan may read, and write every entry", () => {
    const win = w("2026-12-28T14:00:00Z");
    const entries = Array.from({ length: 200 }, (_, i) => `${100000000000 + i}-12-${90000000000 + i}`);
    const argv = ledgerWriteCommand(win, entries, [], "h".repeat(900), 14).argv;
    expect(argv.length).toBeLessThanOrEqual(64);
    expect(Math.max(...argv.map((a) => a.length))).toBeLessThanOrEqual(4096);
    expect(run(argv).status).toBe(0);
    const l = ledgerOf(win);
    expect(l.ok && l.value.seen.size).toBe(200);
  });
});

describe("a large seen-set", () => {
  it("is read whole up to the bound, and refused beyond it instead of cut", () => {
    const win = w("2026-12-28T14:00:00Z");
    const entries = Array.from({ length: 1500 }, (_, i) => `${100000 + i}-1-${900000 + i}`);
    expect(write(win, entries).status).toBe(0);
    const l = ledgerOf(win);
    expect(l.ok && l.value.seen.size).toBe(1500);
    // One more, from a rescan: the ledger holds it, the read says it cannot print them all.
    expect(write(win, ["1-1-1"]).status).toBe(0);
    const over = ledgerOf(win);
    expect(over).toMatchObject({ ok: false, failed: true });
    expect(!over.ok && over.reason).toContain("1501");
  });

  it("writes the read to the report file, which holds more than the output tail does", () => {
    const win = w("2026-12-28T14:00:00Z");
    write(win, Array.from({ length: 400 }, (_, i) => `${100000 + i}-1-${900000 + i}`));
    const file = path.join(repo, "read.txt");
    const r = run(ledgerReadCommand(win).argv, { GRAPHLOOM_REPORT_FILE: file });
    expect(r.status).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(r.stdout);
    expect(r.stdout.split("\n").filter((l) => l.startsWith("seen "))).toHaveLength(400);
  });
});

describe("the read output", () => {
  const read1 = (text: string, exitCode = 0) => readLedger([commandEvidence("e1", "ledger-read", { exitCode, stdout: text })]);

  it("is refused when it is cut, malformed or failed, rather than taken as empty", () => {
    expect(read1(`ledger ${"a".repeat(40)}\nseen 1-1-1\n`)).toMatchObject({ ok: false });
    expect(read1("hello\nend\n")).toMatchObject({ ok: false });
    expect(read1("ledger absent\nrm -rf\nend\n")).toMatchObject({ ok: false });
    expect(read1("ledger absent\nend\n", 1)).toMatchObject({ ok: false, failed: true });
    expect(readLedger([])).toMatchObject({ ok: false, failed: false });
  });
});

describe("the summary record command", () => {
  it("writes the text to the report file whole, whatever its characters", () => {
    const text = JSON.stringify({ a: "it's \"quoted\" $HOME `x` \\ \n \u{1F600}".repeat(400) });
    const file = path.join(repo, "report.txt");
    const r = run(recordCommand("summary-record", text).argv, { GRAPHLOOM_REPORT_FILE: file });
    expect(r.status).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(text);
  });
});
