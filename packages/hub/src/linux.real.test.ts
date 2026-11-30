// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { mkdir, readFile, readdir, rmdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLinuxHubDriver } from "./linux.js";

/**
 * runContained against the real cgroup v2 filesystem. It needs a cgroup this user may create children in, with the memory
 * controller to give them: a delegated systemd user slice has both. Elsewhere (a plain service cgroup, CI containers,
 * WSL) the test says why it is skipped and does nothing.
 */
async function realRoot(): Promise<{ root: string } | { skip: string }> {
  if (process.platform !== "linux") return { skip: "not Linux" };
  let own: string;
  try { own = (await readFile("/proc/self/cgroup", "utf8")).split("\n").find((line) => line.startsWith("0::"))!.slice(3); }
  catch { return { skip: "no cgroup v2 (/proc/self/cgroup has no unified hierarchy)" }; }
  // GRAPHLOOM_TEST_CGROUP_BASE names a prepared delegated cgroup with no processes in it and the memory controller enabled for its
  // children (cgroup v2 forbids enabling controllers in a cgroup that holds processes): scripts/test-real-cgroup.sh prepares one in a
  // transient delegated systemd scope. Without it, this process's own cgroup is tried (a delegated service whose processes already live in leaves).
  const base = process.env.GRAPHLOOM_TEST_CGROUP_BASE ?? path.join("/sys/fs/cgroup", own);
  const root = path.join(base, `graphloom-test-${process.pid}`);
  try { await mkdir(root); } catch (error) { return { skip: `cannot create a child of ${base}: ${(error as NodeJS.ErrnoException).code} (no delegated cgroup)` }; }
  try { await writeFile(path.join(root, "cgroup.subtree_control"), "+memory"); }
  catch (error) { await rmdir(root).catch(() => undefined); return { skip: `the memory controller is not delegated to ${base}: ${(error as NodeJS.ErrnoException).code}` }; }
  return { root };
}

let made: string | undefined;
afterEach(async () => { if (made !== undefined) { for (const e of await readdir(made).catch(() => [] as string[])) await rmdir(path.join(made, e)).catch(() => undefined); await rmdir(made).catch(() => undefined); made = undefined; } });

describe("runContained in a real cgroup", () => {
  it("runs a child in its own cgroup with the memory limit, kills it at the timeout and removes the cgroup", async (context) => {
    const found = await realRoot();
    if ("skip" in found) { console.warn(`skipped: ${found.skip}`); context.skip(); return; }
    made = found.root;
    const driver = createLinuxHubDriver({ cgroupRoot: found.root, directory: found.root, command: async () => { throw new Error("unused"); }, observe: async () => { throw new Error("unused"); }, cleanup: async () => { throw new Error("unused"); } });
    const script = "process.stdin.once('data',()=>{const fs=require('fs');const own=fs.readFileSync('/proc/self/cgroup','utf8').trim().split('\\n').find(l=>l.startsWith('0::')).slice(3);const dir='/sys/fs/cgroup'+own;console.log(JSON.stringify({own,max:fs.readFileSync(dir+'/memory.max','utf8').trim(),group:fs.readFileSync(dir+'/memory.oom.group','utf8').trim()}))});";
    const ok = await driver.runContained!({ executable: process.execPath, args: ["-e", script], env: { PATH: process.env.PATH }, startLine: "go", memoryMax: 512 * 1024 * 1024, timeoutMs: 20_000, maxStdoutBytes: 100_000, maxStderrBytes: 1000 });
    const seen = JSON.parse(ok.stdout) as { own: string; max: string; group: string };
    expect(ok).toMatchObject({ exitCode: 0, timedOut: false, oomKilled: false });
    expect(seen.max).toBe(String(512 * 1024 * 1024));
    expect(seen.group).toBe("1");
    expect(path.basename(seen.own)).toMatch(/^e-/);
    const slow = await driver.runContained!({ executable: process.execPath, args: ["-e", "process.stdin.once('data',()=>setInterval(()=>{},1000))"], env: { PATH: process.env.PATH }, startLine: "go", memoryMax: null, timeoutMs: 500, maxStdoutBytes: 100_000, maxStderrBytes: 1000 });
    expect(slow.timedOut).toBe(true);
    expect((await readdir(found.root)).filter((name) => name.startsWith("e-"))).toEqual([]);
  });
});
