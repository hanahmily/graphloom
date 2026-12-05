// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, readdir, realpath, rename, symlink, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { MAX_TASK_CONFIG_BYTES, parseTaskYaml, readTaskIntake, resolveUnderBase } from "@graphloom/controller";
import { digestExecutorSource } from "@graphloom/runner";
import type { HubInput, HubRehearsal, HubStoredInput, RunBase } from "@graphloom/sdk";
import { stableHash } from "@graphloom/sdk";
import type { HubServiceConfig } from "./hub-config.js";
import { runnerConfigPath } from "./runner-config.js";
import { selfInstall } from "./ownership.js";
import { readRegularFile, UnreadableFileError } from "./safe-read.js";
import { MAX_MANIFEST_BYTES } from "./task-new.js";

const MAX_TASK_BYTES = 256 * 1024;

/** Read-only intake: no graph callback, worktree, rehearsal or provider is run here. */
export async function captureHubInput(taskPath: string, config: Pick<HubServiceConfig, "runnerConfig" | "supervisorConfig">, env: NodeJS.ProcessEnv = process.env, rehearsal?: HubRehearsal, options: { resolvedBase?: RunBase } = {}): Promise<HubInput> {
  const absolute = await realpath(taskPath);
  const task = await boundedText(absolute, MAX_TASK_BYTES);
  await refuseUnreadableInputs(absolute, task);
  // A hub submission (a loop's start included) starts from the remote's default branch as it is now, fetched here in the
  // hub's process (docs/design-run-hub.md §3.5), unless the task says baseSource: local or names its base:. A rehearsal
  // runs on stand-ins and may be offline, so it starts from the clone's HEAD unless its task asks for the remote.
  const intake = await readTaskIntake(absolute, { defaultBaseSource: rehearsal === undefined ? "remote" : "local", base: { env }, ...(options.resolvedBase !== undefined ? { resolvedBase: options.resolvedBase } : {}) });
  if (task !== await boundedText(absolute, MAX_TASK_BYTES) || JSON.stringify(parseTaskYaml(task)) !== JSON.stringify(intake.task)) throw new Error("task changed during submission; submit again");
  const self = selfInstall();
  const runnerPath = config.runnerConfig ?? runnerConfigPath(env).file;
  const supervisorPath = config.supervisorConfig ?? env.GRAPHLOOM_SUPERVISOR_CONFIG ?? path.join(env.HOME ?? os.homedir(), ".config", "graphloom", "supervisor.json");
  // A rehearsal runs on stand-ins: its runner config only tells B2 which real agent CLIs to probe,
  // and its supervisor is the scenario's script, so neither is required and no supervisor config is pinned.
  const runner = await configReference(runnerPath, rehearsal === undefined);
  const supervisor = rehearsal !== undefined ? undefined : await configReference(supervisorPath, config.supervisorConfig !== undefined || env.GRAPHLOOM_SUPERVISOR_CONFIG !== undefined);
  return {
    task, taskDigest: createHash("sha256").update(task).digest("hex"), taskPath: absolute,
    ...(intake.config !== undefined ? { config: intake.config.text, configDigest: intake.config.sha256 } : {}),
    // A graph that works without a repository has none to link: the run makes a private one in its own state
    // directory, so the submission records the task's directory and the commit that repository always pins.
    repoPath: await realpath(intake.repository.mode === "git" ? intake.repository.repoPath : path.dirname(absolute)), baseCommit: intake.repository.pinnedHead,
    ...(intake.repository.mode === "git" ? { base: intake.repository.base } : {}),
    bundlePath: await realpath(intake.bundle.bundlePath), bundleDigest: await digestExecutorSource(intake.bundle.bundlePath),
    // Unresolved, so a later --update-plugin follows the link to the plugin the task names then.
    pluginLink: intake.bundle.bundlePath,
    runtimePath: path.join(self.record.root, "apps", "graphloom", "dist", "main.js"),
    runtimeNode: await realpath(process.execPath), runtimeRoot: self.record.root, runtimeVersion: self.record.version,
    runtimeDigest: await runtimeDigest(self.record.root),
    runtimeConfig: { ...(runner !== undefined ? { runner } : {}), ...(supervisor !== undefined ? { supervisor } : {}) },
    ...(rehearsal !== undefined ? { rehearsal } : {}),
  };
}

/**
 * The controller's intake reads the task's config and the bundle's manifest with plain reads, which a FIFO would hold
 * forever; look at both first, bounded and without blocking, so a non-regular file is refused here. A missing or
 * unparsable file is left for intake to report in its own words.
 */
async function refuseUnreadableInputs(taskFile: string, taskText: string): Promise<void> {
  let parsed: ReturnType<typeof parseTaskYaml>;
  try { parsed = parseTaskYaml(taskText); } catch { return; }
  const directory = path.dirname(taskFile);
  const check = async (file: () => string, max: number, what: string) => {
    try { await readRegularFile(file(), max, { follow: true, what }); }
    catch (error) { if (error instanceof UnreadableFileError) throw error; }
  };
  if (parsed.config !== undefined && parsed.config !== "") await check(() => resolveUnderBase(directory, parsed.config!, "config"), MAX_TASK_CONFIG_BYTES, "task config");
  await check(() => path.join(resolveUnderBase(path.join(directory, "plugins"), parsed.graph, "graph bundle"), "graphloom.manifest.json"), MAX_MANIFEST_BYTES, "bundle manifest");
}

export function inputDigest(input: HubInput): string { return stableHash(input); }

export async function verifyHubInput(input: HubStoredInput, initial: boolean): Promise<void> {
  await verifyHubTaskInput(input, initial);
  if (input.runtimeRoot === undefined || await runtimeDigest(input.runtimeRoot) !== input.runtimeDigest) throw new Error("pinned runtime changed or is missing; restore its exact build before continuing");
}

/** Task/config pins survive an explicit runtime upgrade; verify them independently of the old installation. */
export async function verifyHubTaskInput(input: HubStoredInput, initial: boolean): Promise<void> {
  if (input.taskDigest === undefined || createHash("sha256").update(await boundedText(input.taskFile, MAX_TASK_BYTES)).digest("hex") !== input.taskDigest) throw new Error("captured task does not match its digest");
  if (initial && await digestExecutorSource(input.bundlePath) !== input.bundleDigest) throw new Error("queued plugin bundle changed; create a replacement submission with the intended bundle");
  for (const ref of Object.values(input.runtimeConfig ?? {})) {
    if (await fileDigest(ref.path) !== ref.digest) throw new Error(`pinned runtime configuration changed: ${ref.path}`);
  }
  if (input.configFile !== undefined && await fileDigest(input.configFile) !== input.configDigest) throw new Error("captured task config does not match its digest");
}

/** Private links make the controller's ordinary relative-path intake rules apply unchanged. */
export async function materializeHubTask(input: HubStoredInput): Promise<string> {
  const directory = path.dirname(input.taskFile);
  const captured = await boundedText(input.taskFile, MAX_TASK_BYTES);
  const task = parseTaskYaml(captured);
  await mkdir(path.join(directory, "plugins"), { recursive: true, mode: 0o700 });
  // A task without `repo:` (a graph that needs no repository) has no repository to link or pin.
  if (task.repo !== undefined) await checkedLink(input.repoPath, path.join(directory, "repo"));
  await checkedLink(input.bundlePath, path.join(directory, "plugins", task.graph));
  // Preserve the request's original representation, including indentation and tabs.
  // Intake accepts a deliberately small YAML subset; serializing its strings again
  // can change their meaning even when a general YAML serializer would round-trip.
  // An empty `repo:` names nothing (the parser reads it as absent), so it is left as the task wrote it.
  let text = task.repo !== undefined ? captured.replace(/^repo:.*$/gm, "repo: repo") : captured;
  const pin = (key: string, value: string) => {
    const field = new RegExp(`^${key}:.*$`, "gm");
    if (field.test(text)) text = text.replace(field, `${key}: ${value}`);
    else text = `${text.replace(/\n?$/, "\n")}${key}: ${value}\n`;
  };
  if (task.repo !== undefined) {
    pin("base", input.baseCommit);
    // The base is resolved: the launch pins that commit, and baseSource: (which base: refuses beside it) has nothing left to choose.
    text = text.replace(/^baseSource:.*\n?/gm, "");
  }
  if (input.configFile !== undefined) pin("config", path.basename(input.configFile));
  const rewritten = parseTaskYaml(text);
  if (rewritten.request !== task.request) throw new Error("captured request changed during materialization");
  const target = path.join(directory, "launch-task.yaml");
  try {
    if (await readFile(target, "utf8") !== text) throw new Error("captured launch task changed");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await writePrivateJsonOrText(target, text);
  }
  return target;
}

async function checkedLink(target: string, link: string): Promise<void> {
  try { await symlink(target, link, "dir"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  if (await realpath(link) !== await realpath(target)) throw new Error(`captured input link changed: ${link}`);
}

export async function boundedText(file: string, max: number): Promise<string> {
  // O_NONBLOCK: a FIFO with no writer must not hold a threadpool thread; it is refused as not a regular file.
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat();
    if (!opened.isFile()) throw new Error(`${file} is not a regular file`);
    if (opened.size > max) throw new Error(`${file} exceeds ${max} bytes`);
    const bytes = Buffer.alloc(max + 1);
    let size = 0;
    while (size <= max) {
      const got = await handle.read(bytes, size, bytes.length - size, null);
      if (got.bytesRead === 0) break;
      size += got.bytesRead;
      if (size > max) throw new Error(`${file} exceeds ${max} bytes`);
    }
    const content = bytes.subarray(0, size);
    const text = content.toString("utf8");
    if (!Buffer.from(text).equals(content)) throw new Error(`${file} must be UTF-8`);
    return text;
  } finally { await handle.close(); }
}

export async function writePrivateJsonOrText(file: string, text: string): Promise<void> {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, "wx", 0o600);
    try { await handle.writeFile(text); await handle.sync(); } finally { await handle.close(); }
    await rename(temporary, file);
    const dir = await open(path.dirname(file), "r");
    try { await dir.sync(); } finally { await dir.close(); }
  } finally { await unlink(temporary).catch(() => undefined); }
}

async function configReference(file: string, required: boolean): Promise<{ path: string; digest: string } | undefined> {
  try {
    const resolved = await realpath(file);
    return { path: resolved, digest: await fileDigest(resolved) };
  } catch (error) {
    if (!required && (error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function fileDigest(file: string): Promise<string> { return createHash("sha256").update(await readFile(file)).digest("hex"); }

/** Pin built modules and lockfile; source edits without rebuilding do not alter the executable. */
export async function runtimeDigest(root: string): Promise<string> {
  const hash = createHash("sha256");
  for (const file of ["package.json", "package-lock.json"]) hash.update(file).update(await readFile(path.join(root, file)));
  for (const parent of ["packages", "executors", "apps"]) {
    for (const name of (await readdir(path.join(root, parent))).sort()) {
      const dist = path.join(root, parent, name, "dist");
      try { if (!(await lstat(dist)).isDirectory()) continue; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
      hash.update(`${parent}/${name}`).update(await digestExecutorSource(dist));
    }
  }
  return hash.digest("hex");
}
