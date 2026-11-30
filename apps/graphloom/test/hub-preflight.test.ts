// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PreflightCache } from "../src/hub-preflight.js";

describe("the preflight cache key", () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(path.join(os.tmpdir(), "preflight-key-")); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it("changes when the task's repo link is retargeted, and is stable otherwise", async () => {
    const a = path.join(dir, "a");
    const b = path.join(dir, "b");
    await mkdir(a); await mkdir(b);
    const task = path.join(dir, "task.yaml");
    await writeFile(task, "graph: g\nrepo: repo\n");
    const cache = new PreflightCache();
    const none = await cache.key(task, undefined, "f");
    await symlink(a, path.join(dir, "repo"));
    const first = await cache.key(task, undefined, "f");
    expect(first).not.toBe(none);
    expect(await cache.key(task, undefined, "f")).toBe(first);
    await rm(path.join(dir, "repo"));
    await symlink(b, path.join(dir, "repo"));
    expect(await cache.key(task, undefined, "f")).not.toBe(first);
  });
});
