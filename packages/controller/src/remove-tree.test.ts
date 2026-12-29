// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { removeTree } from "./remove-tree.js";

it("removes a tree with a read-only directory beside others every time, though a refused removal still runs on for a moment", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "gl-remove-tree-"));
  try {
    // One attempt in eight failed when the walk met an entry the first removal had just taken.
    for (let i = 0; i < 80; i += 1) {
      const dir = path.join(root, `run-${i}`);
      for (let k = 0; k < 6; k += 1) {
        await mkdir(path.join(dir, `cache-${k}`, "ab"), { recursive: true });
        await writeFile(path.join(dir, `cache-${k}`, "ab", "entry"), "x");
      }
      await mkdir(path.join(dir, "mod", "m@v1"), { recursive: true });
      await writeFile(path.join(dir, "mod", "m@v1", "go.mod"), "module m\n");
      await chmod(path.join(dir, "mod", "m@v1"), 0o555);
      await removeTree(dir);
      expect(existsSync(dir), `case ${i}`).toBe(false);
    }
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});
