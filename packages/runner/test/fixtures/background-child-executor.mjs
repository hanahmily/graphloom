// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * Starts a background child in its own session (as `setsid nohup … &` would), which
 * outlives the executor unless the runner kills it, and records its pid.
 */
export const executors = [
  {
    id: "acme.bg/leave-child",
    version: "1",
    effect: "write",
    async execute(_input, ctx) {
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
      child.unref();
      await writeFile(path.join(ctx.artifactDir, "child.pid"), String(child.pid));
      return { status: "ok", summary: "left a background child" };
    },
  },
];
