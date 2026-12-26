// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { confineWorker } from "./confine.js";
import { cgroupMemoryLimit, goMemoryLimitValue } from "./go-memory-limit.js";

const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "gl-go-memlimit-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const GiB = 1024 ** 3;

/** A fake cgroup v2 tree: `levels` maps a cgroup path to its memory.high and memory.max, and /proc/self/cgroup names `own`. */
function fakeCgroups(name: string, own: string, levels: Record<string, { high?: string; max?: string }>): { procCgroup: string; root: string } {
  const base = path.join(root, name);
  const cgroupRoot = path.join(base, "sys");
  for (const [dir, files] of Object.entries(levels)) {
    mkdirSync(path.join(cgroupRoot, dir), { recursive: true });
    if (files.high !== undefined) writeFileSync(path.join(cgroupRoot, dir, "memory.high"), `${files.high}\n`);
    if (files.max !== undefined) writeFileSync(path.join(cgroupRoot, dir, "memory.max"), `${files.max}\n`);
  }
  const procCgroup = path.join(base, "proc-cgroup");
  writeFileSync(procCgroup, `12:memory:/ignored\n0::${own}\n`);
  return { procCgroup, root: cgroupRoot };
}

describe("cgroupMemoryLimit", () => {
  it("reads the throttle point (memory.high) of the launch's cgroup when it is below memory.max", () => {
    const fake = fakeCgroups("launch", "/user.slice/launch.scope", {
      "/user.slice/launch.scope": { high: String(Math.floor(2.7 * GiB)), max: String(4 * GiB) },
    });
    expect(cgroupMemoryLimit(fake)).toBe(Math.floor(2.7 * GiB));
  });

  it("takes the smallest limit among the cgroup and its ancestors, ignoring `max`", () => {
    const fake = fakeCgroups("ancestors", "/a/b/c", {
      "/": {},
      "/a": { high: "max", max: String(3 * GiB) },
      "/a/b": { high: "max", max: "max" },
      "/a/b/c": { high: String(5 * GiB), max: "max" },
    });
    expect(cgroupMemoryLimit(fake)).toBe(3 * GiB);
  });

  it("is undefined when nothing limits the group, and when cgroup v2 is not in use", () => {
    expect(cgroupMemoryLimit(fakeCgroups("free", "/free", { "/free": { high: "max", max: "max" } }))).toBeUndefined();
    const v1 = path.join(root, "v1-cgroup");
    writeFileSync(v1, "4:memory:/legacy\n");
    expect(cgroupMemoryLimit({ procCgroup: v1, root })).toBeUndefined();
    expect(cgroupMemoryLimit({ procCgroup: path.join(root, "missing"), root })).toBeUndefined();
  });
});

describe("goMemoryLimitValue", () => {
  it("defaults to three quarters of the cgroup limit, in MiB", () => {
    expect(goMemoryLimitValue(undefined, Math.floor(2.7 * GiB))).toBe("2073MiB");
    expect(goMemoryLimitValue({}, 4 * GiB)).toBe("3072MiB");
  });

  it("uses the configured fraction, or an explicit limit that wins over the cgroup", () => {
    expect(goMemoryLimitValue({ fraction: 0.5 }, 4 * GiB)).toBe("2048MiB");
    expect(goMemoryLimitValue({ limit: "1500MiB", fraction: 0.5 }, 4 * GiB)).toBe("1500MiB");
    expect(goMemoryLimitValue({ limit: "2GiB" }, undefined)).toBe("2GiB");
  });

  it("sets nothing when switched off, or when no limit is known; stays under a small cgroup's limit", () => {
    expect(goMemoryLimitValue(false, 4 * GiB)).toBeUndefined();
    expect(goMemoryLimitValue(undefined, undefined)).toBeUndefined();
    expect(goMemoryLimitValue(undefined, 100 * 1024 * 1024)).toBe("75MiB");
  });
});

describe("GOMEMLIMIT in a confined job", () => {
  const launch = (name: string, env: NodeJS.ProcessEnv, goMemoryLimit?: Parameters<typeof confineWorker>[0]["goMemoryLimit"]) => {
    const wt = path.join(root, `wt-${name}`);
    mkdirSync(wt, { recursive: true });
    return confineWorker({
      command: "true",
      args: [],
      env,
      cwd: wt,
      scratchDir: path.join(root, `scratch-${name}`),
      writable: [wt],
      keepUserState: false,
      ...(goMemoryLimit !== undefined ? { goMemoryLimit } : {}),
    });
  };

  it("carries the configured limit into the job", () => {
    expect(launch("limit", {}, { limit: "2GiB" }).env.GOMEMLIMIT).toBe("2GiB");
  });

  it("sets none when the operator turned it off", () => {
    expect(launch("off", {}, false).env.GOMEMLIMIT).toBeUndefined();
  });

  it("keeps a GOMEMLIMIT the job's own environment already carries", () => {
    expect(launch("own", { GOMEMLIMIT: "512MiB" }, { limit: "2GiB" }).env.GOMEMLIMIT).toBe("512MiB");
  });
});
