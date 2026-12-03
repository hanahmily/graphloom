// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { holdDirBelow, removeIn, writeNewFileIn } from "./no-follow-dir.js";

const temps: string[] = [];
afterEach(async () => {
  while (temps.length > 0) await rm(temps.pop()!, { recursive: true, force: true });
});

async function dirs() {
  const base = await mkdtemp(path.join(os.tmpdir(), "gl-nofollow-"));
  temps.push(base);
  const root = path.join(base, "artifacts");
  const outside = path.join(base, "host");
  await mkdir(root);
  await mkdir(outside);
  return { root, outside };
}

describe("creating below a job-writable directory without following links", () => {
  it("creates each component and a new file, held through its own handle", async () => {
    const { root } = await dirs();
    const held = await holdDirBelow(root, ["reports", "op-1"], { create: true });
    try {
      expect(held.dir).toBe(path.join(root, "reports", "op-1"));
      await writeNewFileIn(held, "out.txt", "kept");
      await expect(writeNewFileIn(held, "out.txt", "again")).rejects.toThrow(/EEXIST/);
    } finally {
      await held.close();
    }
    expect(await readFile(path.join(root, "reports", "op-1", "out.txt"), "utf8")).toBe("kept");
  });

  it("refuses a link a job planted at any level, and writes nothing outside", async () => {
    for (const level of [["reports"], ["reports", "op-1"]]) {
      const { root, outside } = await dirs();
      if (level.length === 2) await mkdir(path.join(root, "reports"));
      await symlink(outside, path.join(root, ...level));
      await expect(holdDirBelow(root, ["reports", "op-1", "x"], { create: true })).rejects.toThrow(/is not a real directory/);
      expect(await readdir(outside)).toEqual([]);
    }
    // A link in place of the file is never written through.
    const { root, outside } = await dirs();
    const held = await holdDirBelow(root, ["reports"], { create: true });
    try {
      await symlink(path.join(outside, "target"), path.join(root, "reports", "out.txt"));
      await expect(writeNewFileIn(held, "out.txt", "x")).rejects.toThrow();
      // Removing a link removes the link, never what it points at.
      await writeFile(path.join(outside, "keep"), "host");
      await symlink(outside, path.join(root, "reports", "dir"));
      await removeIn(held, "dir");
    } finally {
      await held.close();
    }
    expect(await readdir(outside)).toEqual(["keep"]);
  });

  it("writes into the directory it opened even when its path is swapped for a link afterwards", async () => {
    const { root, outside } = await dirs();
    const held = await holdDirBelow(root, ["reports"], { create: true });
    try {
      await rm(path.join(root, "reports"), { recursive: true });
      await symlink(outside, path.join(root, "reports"));
      await writeNewFileIn(held, "out.txt", "x").catch(() => undefined);
    } finally {
      await held.close();
    }
    expect(await readdir(outside)).toEqual([]);
  });
});
