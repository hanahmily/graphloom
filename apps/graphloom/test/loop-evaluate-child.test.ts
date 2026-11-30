// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { confinementUnsupported } from "@graphloom/runner";
import { LOOP_EVALUATE_START_LINE, loopEvaluateChild, readStartLine, watchParent } from "../src/loop-evaluate-child.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const main = path.resolve(here, "../dist/main.js");
const janitor = path.resolve(here, "../../../examples/plugins/hub-janitor");
const unsupported = await confinementUnsupported();
const sha = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");

const cleanups: Array<() => Promise<void>> = [];
const children = new Set<ChildProcess>();
afterEach(async () => {
  for (const child of children) child.kill("SIGKILL");
  children.clear();
  while (cleanups.length) await cleanups.pop()!().catch(() => undefined);
});

describe("readStartLine", () => {
  it("returns the first line and stops listening", async () => {
    const stream = new PassThrough();
    const pending = readStartLine(stream, 1000);
    stream.write("hel");
    stream.write("lo\nrest");
    expect(await pending).toBe("hello");
    expect(stream.listenerCount("data")).toBe(0);
  });
  it("rejects on end without a line, on an overlong line and on silence", async () => {
    const ended = new PassThrough();
    const a = readStartLine(ended, 1000);
    ended.end("no newline");
    await expect(a).rejects.toThrow(/stdin ended before the start line/);
    const long = new PassThrough();
    const b = readStartLine(long, 1000);
    long.write("x".repeat(2000));
    await expect(b).rejects.toThrow(/too long/);
    await expect(readStartLine(new PassThrough(), 30)).rejects.toThrow(/no start line within 30 ms/);
  });
});

describe("the child's usage and start gate (in process)", () => {
  const good = ["g", "--out", "/o", "--profile", "/p.json", "--now", "2026-11-30T10:00:00Z", "--bundle", "/b", "--bundle-digest", "a".repeat(64), "--loop-name", "n", "--json"];
  const run = async (argv: string[], stdin?: PassThrough) => {
    const out: string[] = [], err: string[] = [];
    const code = await loopEvaluateChild(argv, { out: (l) => out.push(l), err: (l) => err.push(l), ...(stdin ? { stdin } : {}), startWaitMs: 100 });
    return { code, out, err };
  };
  it.each([
    [[], /needs a graph/],
    [good.filter((a) => a !== "--json"), /needs a graph/],
    [good.slice(0, 5), /needs a graph/],
    [["g", ...good.slice(1).map((a) => (a === "2026-11-30T10:00:00Z" ? "yesterday" : a))], /--now must be a UTC instant/],
    [["g", ...good.slice(1).map((a) => (a === "a".repeat(64) ? "abc" : a))], /--bundle-digest must be a sha256/],
    [["g", ...good.slice(1).map((a) => (a === "/b" ? "b" : a))], /must be absolute paths/],
    [[...good, "--extra"], /Unknown option|unknown/i],
  ])("refuses %j before reading stdin", async (argv, message) => {
    const stdin = new PassThrough();
    const r = await run(argv as string[], stdin);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out[0]!)).toEqual({ error: expect.stringMatching(message) });
    expect(stdin.listenerCount("data")).toBe(0);
  });
  it("does no work without the start line: a wrong line, EOF and silence all end with an error, never an evaluation", async () => {
    const wrong = new PassThrough();
    const a = run(good, wrong);
    wrong.write("go\n");
    expect(await a).toMatchObject({ code: 1, out: [expect.stringContaining("not the expected one")] });
    const eof = new PassThrough();
    const b = run(good, eof);
    eof.end();
    expect(await b).toMatchObject({ code: 1, out: [expect.stringContaining("stdin ended")] });
    expect(await run(good, new PassThrough())).toMatchObject({ code: 1, out: [expect.stringContaining("no start line")] });
  });
});

/** An out dir with plugins/hub-janitor linked to `target`, and the janitor's default profile. */
async function evalDir(target = janitor) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gl-loop-child-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, "plugins"));
  await symlink(target, path.join(dir, "plugins", "hub-janitor"));
  const profile = path.join(dir, "profile.json");
  await writeFile(profile, await readFile(path.join(janitor, "profiles", "default.json")));
  return { dir, profile };
}
function runChild(argv: string[], startLine: string | undefined, over: { env?: NodeJS.ProcessEnv } = {}): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; pid: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [main, "__loop-evaluate", ...argv], { env: over.env ?? { PATH: process.env.PATH }, stdio: ["pipe", "pipe", "pipe"] });
    children.add(child);
    let stdout = "", stderr = "";
    child.stdout.on("data", (c: Buffer) => { stdout += c.toString(); });
    child.stderr.on("data", (c: Buffer) => { stderr += c.toString(); });
    child.once("error", reject);
    child.once("close", (code, signal) => { children.delete(child); resolve({ code, signal, stdout, stderr, pid: child.pid! }); });
    if (startLine !== undefined) child.stdin.write(`${startLine}\n`);
    child.stdin.end();
  });
}
const argv = (e: { dir: string; profile: string }, over: Record<string, string> = {}) => {
  const o = { out: e.dir, profile: e.profile, now: "2026-11-30T10:00:00Z", bundle: janitor, "bundle-digest": "", "loop-name": "hub-housekeeping", ...over };
  return ["hub-janitor", "--out", o.out, "--profile", o.profile, "--now", o.now, "--bundle", o.bundle, "--bundle-digest", o["bundle-digest"], "--loop-name", o["loop-name"], "--json"];
};

describe.skipIf(unsupported !== undefined)("the real __loop-evaluate child against the hub-janitor bundle", () => {
  it("prints exactly one JSON line { outcome, transcript } with the day candidate, and exits 0", async () => {
    const e = await evalDir();
    const digest = sha(await readFile(path.join(janitor, "graphloom.manifest.json")));
    const r = await runChild(argv(e, { "bundle-digest": digest }), LOOP_EVALUATE_START_LINE);
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(r.stdout.endsWith("\n")).toBe(true);
    expect(r.stdout.trimEnd().split("\n")).toHaveLength(1);
    const reply = JSON.parse(r.stdout) as { outcome: { kind: string; candidates: unknown[] }; transcript: { protocol: number; now: string; rounds: unknown[] } };
    expect(reply.outcome).toEqual({ kind: "candidates", candidates: [{ key: "day:2026-11-30", taskArgs: [] }] });
    expect(reply.transcript).toMatchObject({ protocol: 1, now: "2026-11-30T10:00:00Z" });
  }, 60_000);

  it("refuses to start when the manifest digest differs from the pinned one: exit 1, an error line, no hook run", async () => {
    const e = await evalDir();
    const r = await runChild(argv(e, { "bundle-digest": "0".repeat(64) }), LOOP_EVALUATE_START_LINE);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.stdout)).toEqual({ error: expect.stringMatching(/manifest digest [0-9a-f]{12} differs from the pinned 000000000000/) });
    expect(r.stdout.trimEnd().split("\n")).toHaveLength(1);
  }, 60_000);

  it("refuses to evaluate a bundle other than the pinned path, even one with the same manifest (the link is never followed elsewhere)", async () => {
    const copy = await mkdtemp(path.join(os.tmpdir(), "gl-loop-child-copy-"));
    cleanups.push(() => rm(copy, { recursive: true, force: true }));
    await writeFile(path.join(copy, "graphloom.manifest.json"), await readFile(path.join(janitor, "graphloom.manifest.json")));
    const e = await evalDir(copy);
    const digest = sha(await readFile(path.join(janitor, "graphloom.manifest.json")));
    const r = await runChild(argv(e, { "bundle-digest": digest }), LOOP_EVALUATE_START_LINE);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.stdout)).toEqual({ error: expect.stringMatching(/is not the pinned bundle/) });
  }, 60_000);

  it("exits 1 at once without a start line (stdin ends) and with a wrong one; neither evaluates", async () => {
    const e = await evalDir();
    const digest = sha(await readFile(path.join(janitor, "graphloom.manifest.json")));
    const none = await runChild(argv(e, { "bundle-digest": digest }), undefined);
    expect(none.code).toBe(1);
    expect(JSON.parse(none.stdout)).toEqual({ error: expect.stringMatching(/stdin ended before the start line/) });
    const wrong = await runChild(argv(e, { "bundle-digest": digest }), "start");
    expect(wrong.code).toBe(1);
    expect(JSON.parse(wrong.stdout)).toEqual({ error: expect.stringMatching(/not the expected one/) });
  }, 60_000);

  it("exits 2 with a refused outcome when the profile has no loop section", async () => {
    const e = await evalDir();
    const profile = JSON.parse(await readFile(e.profile, "utf8")) as Record<string, unknown>;
    delete profile.loop;
    await writeFile(e.profile, JSON.stringify(profile));
    const digest = sha(await readFile(path.join(janitor, "graphloom.manifest.json")));
    const r = await runChild(argv(e, { "bundle-digest": digest }), LOOP_EVALUATE_START_LINE);
    expect(r.code).toBe(2);
    expect(JSON.parse(r.stdout).outcome).toMatchObject({ kind: "refused", reason: expect.stringMatching(/loop/) });
  }, 60_000);
});

describe("watchParent", () => {
  it("exits with the failed code when the parent id changes, and not before", () => {
    vi.useFakeTimers();
    try {
      let parent = 100;
      const exits: number[] = [];
      watchParent(() => parent, (code) => exits.push(code), 1000);
      vi.advanceTimersByTime(5000);
      expect(exits).toEqual([]);
      parent = 1; // re-parented: the hub died
      vi.advanceTimersByTime(1000);
      expect(exits).toHaveLength(1);
      expect(exits[0]).not.toBe(0);
      vi.advanceTimersByTime(5000);
      expect(exits).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });
});
