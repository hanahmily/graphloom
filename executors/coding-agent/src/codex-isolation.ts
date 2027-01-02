// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { execFile } from "node:child_process";
import { realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { Launch } from "#agent-harness/launch";

/** The operator's personal instructions in a Codex home. Codex reads them into every session and has no setting against it. */
const PERSONAL_INSTRUCTIONS = ["AGENTS.override.md", "AGENTS.md"];

/**
 * A launch under which the operator's personal instructions read as empty, so that a job's result depends on its
 * repository's; undefined when there are none, or when this machine has no working bubblewrap. Only those files are
 * mounted over, in the process's own mount namespace: the home itself stays the operator's, since Codex renews its login
 * there.
 */
export async function withoutPersonalInstructions(home: string, scratch: string): Promise<Launch | undefined> {
  const files = new Set<string>();
  for (const name of PERSONAL_INSTRUCTIONS) {
    // bubblewrap cannot mount over a link, so a linked file is hidden where it really is.
    const file = await realpath(path.join(home, name)).catch(() => undefined);
    if (file !== undefined && (await stat(file)).isFile()) files.add(file);
  }
  if (files.size === 0) return undefined;
  const empty = path.join(scratch, "no-instructions");
  await writeFile(empty, "", { mode: 0o400 });
  const mounts = ["--dev-bind", "/", "/", ...[...files].flatMap((file) => ["--ro-bind", empty, file]), "--"];
  const works = await promisify(execFile)("bwrap", [...mounts, "true"], { timeout: 10_000 }).then(
    () => true,
    () => false,
  );
  return works ? (command, args, env) => ({ command: "bwrap", args: [...mounts, command, ...args], env }) : undefined;
}
