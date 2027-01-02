// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

// What Claude Code would put in a session's context, for the canary tests: resolved from its command line,
// environment and files by the rules its documentation states (memory, settings, skills, plugins loading,
// CLI reference). `reads` names files the session reads, which bring in the instructions of their directories.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const text = (file) => (existsSync(file) ? readFileSync(file, "utf8").trim() : undefined);
const json = (file) => JSON.parse(text(file) ?? "{}");

export function claudeContext({ argv, env, cwd, reads = [] }) {
  const flag = (name, fallback) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : fallback);
  const configDir = env.CLAUDE_CONFIG_DIR;
  const sources = flag("--setting-sources", "user,project,local").split(",");
  const above = [];
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    above.unshift(dir);
    if (dir === path.dirname(dir)) break;
  }
  const checkout = above.findLast((dir) => existsSync(path.join(dir, ".git", "HEAD"))) ?? cwd;

  const layers = [
    ...(sources.includes("user") ? [json(path.join(configDir, "settings.json"))] : []),
    ...(sources.includes("project") ? [json(path.join(cwd, ".claude/settings.json"))] : []),
    ...(sources.includes("local") ? [json(path.join(checkout, ".claude/settings.local.json"))] : []),
    JSON.parse(flag("--settings", "{}")),
  ];
  const merged = (key) => Object.assign({}, ...layers.map((layer) => layer[key] ?? {}));
  const last = (key) => layers.findLast((layer) => layer[key] !== undefined)?.[key];

  // The environment variable outranks the key, in both directions.
  const vars = { ...env, ...merged("env") };
  const disabled = vars.CLAUDE_CODE_DISABLE_AUTO_MEMORY;
  const remembers = disabled === undefined ? last("autoMemoryEnabled") !== false : disabled !== "1";
  const memory = remembers ? text(path.join(configDir, "projects", checkout.replace(/[^A-Za-z0-9]/g, "-"), "memory/MEMORY.md")) : undefined;

  const excludes = layers.flatMap((layer) => layer.claudeMdExcludes ?? []);
  const instructions = [];
  const load = (file) => {
    const content = text(file);
    if (vars.CLAUDE_CODE_DISABLE_CLAUDE_MDS || content === undefined || instructions.some((seen) => seen.file === file)) return;
    if (!excludes.some((pattern) => path.matchesGlob(file, pattern))) instructions.push({ file, text: content });
  };
  const claudeMd = (dir) => [path.join(dir, "CLAUDE.md"), path.join(dir, ".claude/CLAUDE.md"), ...(sources.includes("local") ? [path.join(dir, "CLAUDE.local.md")] : [])];
  const plugins = merged("enabledPlugins");
  const mode = merged("pluginConfigs")["cc-plugin-agents-md@builtin"]?.options.instructionFiles ?? "claude-md-or-agents-md";
  // The documentation does not say whether an excluded CLAUDE.md still suppresses AGENTS.md; assume the worse, that it does.
  const agentsMd = plugins["cc-plugin-agents-md@builtin"] !== false && (mode === "claude-md-and-agents-md" || !above.flatMap(claudeMd).some((file) => existsSync(file)));
  const loadDir = (dir, agents) => {
    claudeMd(dir).forEach(load);
    if (agents) ["AGENTS.md", ".claude/AGENTS.md"].forEach((name) => load(path.join(dir, name)));
    const rules = path.join(dir, ".claude/rules");
    if (existsSync(rules)) readdirSync(rules).forEach((name) => load(path.join(rules, name)));
  };
  if (sources.includes("user")) {
    load(path.join(configDir, "CLAUDE.md"));
    const rules = path.join(configDir, "rules");
    if (existsSync(rules)) readdirSync(rules).forEach((name) => load(path.join(rules, name)));
  }
  if (sources.includes("project") && mode !== "managed-only") for (const dir of above) if (path.join(dir, ".claude") !== configDir) loadDir(dir, agentsMd);
  for (const file of reads) {
    let dir = cwd;
    for (const part of path.relative(cwd, path.dirname(path.resolve(cwd, file))).split(path.sep).filter(Boolean)) {
      dir = path.join(dir, part);
      loadDir(dir, agentsMd && !claudeMd(dir).some((candidate) => existsSync(candidate)));
    }
  }

  const skillsIn = (dir) => (existsSync(dir) ? readdirSync(dir).map((name) => text(path.join(dir, name, "SKILL.md"))).filter(Boolean) : []);
  const skills = argv.includes("--disable-slash-commands") ? [] : [...skillsIn(path.join(configDir, "skills")), ...above.flatMap((dir) => skillsIn(path.join(dir, ".claude/skills")))];
  return {
    memory: memory ?? null,
    instructions,
    skills,
    plugins: [
      ...Object.keys(plugins).filter((id) => plugins[id] && !id.endsWith("@builtin")),
      ...(vars.CLAUDE_CODE_PLUGIN_DIRS ?? "").split(path.delimiter).filter(Boolean),
    ],
    tools: flag("--tools", "default").split(","),
  };
}
