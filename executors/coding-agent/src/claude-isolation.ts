// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { existsSync } from "node:fs";
import { readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";

/** The built-in plugin with which Claude Code reads `AGENTS.md`. */
const AGENTS_MD_PLUGIN = "cc-plugin-agents-md@builtin";

/** The built-in tools a job gets: those `evaluateClaudePermission` can admit for it, and no other. */
export function claudeTools(job: { readOnly: boolean; readOnlySandboxed?: boolean }): string[] {
  const read = ["Read", "Grep", "Glob"];
  if (!job.readOnly) return [...read, "Edit", "Write", "NotebookEdit", "Bash", "Agent"];
  return job.readOnlySandboxed === true ? [...read, "Bash"] : read;
}

/**
 * The `--settings` that keep the operator's own context out of a job: no auto memory, no plugins, no user `CLAUDE.md`
 * or rules, and no project instructions from above the worktree. Claude Code merges them over the config dir's settings for this process only;
 * nothing is written there, and its login and gateway settings still apply.
 */
export async function claudeIsolationSettings(cwd: string, configDir: string): Promise<Record<string, unknown>> {
  const plugins: Record<string, boolean> = {};
  for (const id of [...(await enabledPlugins(configDir)), ...(await enabledPlugins(path.join(cwd, ".claude")))]) plugins[id] = false;
  plugins[AGENTS_MD_PLUGIN] = true;
  return {
    autoMemoryEnabled: false,
    // Set here so that the operator's settings cannot: the first outranks the key above, the second names
    // plugins to load, and the third would drop the worktree's instructions.
    env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", CLAUDE_CODE_PLUGIN_DIRS: "", CLAUDE_CODE_DISABLE_CLAUDE_MDS: "" },
    claudeMdExcludes: [...(await userInstructions(configDir)), ...(await outerInstructions(cwd, configDir))],
    enabledPlugins: plugins,
    syncClaudeAiPlugins: false,
    // By default Claude Code reads AGENTS.md only when no CLAUDE.md lies in the working directory or above it. Only the
    // worktree's own may decide that, so without one AGENTS.md is asked for.
    pluginConfigs: { [AGENTS_MD_PLUGIN]: { options: { instructionFiles: hasClaudeMd(cwd) ? "claude-md-or-agents-md" : "claude-md-and-agents-md" } } },
  };
}

function hasClaudeMd(dir: string): boolean {
  return existsSync(path.join(dir, "CLAUDE.md")) || existsSync(path.join(dir, ".claude", "CLAUDE.md"));
}

/** `?` matches a glob character in the path under any matcher's escaping rules. */
const literalPath = (dir: string) => dir.replace(/[\\*?[\]{}()!+@|]/g, "?");

/** The operator's own `CLAUDE.md` and rules, by the config dir's path given and by the real one. */
async function userInstructions(configDir: string): Promise<string[]> {
  return [...new Set([path.resolve(configDir), await real(configDir)])].flatMap((dir) => ["CLAUDE.md", "rules/**"].map((name) => path.join(literalPath(dir), name)));
}

/** Patterns for every project instruction file in a directory above `cwd`, by the path given and by the real one. */
async function outerInstructions(cwd: string, configDir: string): Promise<string[]> {
  const operator = await real(configDir);
  const patterns = new Set<string>();
  for (const start of new Set([path.resolve(cwd), await real(cwd)])) {
    for (let dir = path.dirname(start); ; dir = path.dirname(dir)) {
      const literal = literalPath(dir);
      const at = (name: string) => patterns.add(path.join(literal, name));
      for (const name of ["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md"]) at(name);
      // Above a worktree in the operator's home, `.claude` can be the config dir itself: that is not a project's, and userInstructions covers it.
      if ((await real(path.join(dir, ".claude"))) !== operator) {
        for (const name of ["CLAUDE.md", "AGENTS.md", "rules/**"]) at(`.claude/${name}`);
      }
      if (dir === path.dirname(dir)) break;
    }
  }
  return [...patterns];
}

/** Plugins a `.claude` directory turns on: in its settings, and those saved under its skills. */
async function enabledPlugins(dir: string): Promise<string[]> {
  const settings = await json(path.join(dir, "settings.json"));
  const ids = Object.keys((settings.enabledPlugins as object | undefined) ?? {});
  for (const name of await readdir(path.join(dir, "skills")).catch(() => [])) {
    const plugin = (await json(path.join(dir, "skills", name, ".claude-plugin", "plugin.json"))).name;
    if (typeof plugin === "string") ids.push(`${plugin}@skills-dir`);
  }
  return ids;
}

/** A JSON object file; anything unreadable is empty, as Claude Code would load nothing from it either. */
async function json(file: string): Promise<Record<string, unknown>> {
  try {
    const value: unknown = JSON.parse(await readFile(file, "utf8"));
    return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const real = (file: string) => realpath(file).catch(() => path.resolve(file));
