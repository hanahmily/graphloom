// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { chmod, copyFile, lstat, mkdir, rm, symlink } from "node:fs/promises";
import path from "node:path";
import { formatBytes, HubClosingError, HubContainmentUnavailable, type HubContainedResult, type HubContainedSpec } from "@graphloom/hub";
import { validInstant, type EvaluateOutcome, type Transcript } from "@graphloom/loop";
import { MAX_LOOP_SKIP_REASON, validateLoopNotices, type LoopCandidate, type LoopSkipped } from "@graphloom/sdk";
import { DEFAULT_LOOP_EVALUATOR_MEMORY, DEFAULT_LOOP_EVALUATORS, type HubServiceConfig } from "./hub-config.js";
import { hubRunEnvironment } from "./hub-environment.js";
import type { LoopEvaluationRequest } from "./hub-loops.js";
import { LOOP_EVALUATE_START_LINE } from "./loop-evaluate-child.js";
import { LOOP_EXIT } from "./loop-cli.js";
import { loadRunnerConfig } from "./runner-config.js";
import { installRoot } from "./version.js";

/**
 * The loop evaluator the hub runs for a tick (docs/design-loop.md sections 6.1 and 14.9): `graphloom __loop-evaluate` as a
 * one-shot child in its own cgroup (`runContained`), holding no run slot. This module prepares what the child is given (an
 * eval directory with a link to the pinned bundle and a copy of the profile), builds its environment, runs it, and turns how
 * it ended into the evaluator's outcome. A tick the evaluator could not complete is an exception (the tick records
 * `blocked: evaluator failed: <reason>`), except one the hub's own stop killed (`HubClosingError`: the tick is `interrupted`,
 * not blocked); a hook's refused, blocked or deferred answer is an outcome.
 */

export const EVALUATOR_TIMEOUT_MS = 6 * 60_000;
export const EVALUATOR_MAX_STDOUT = 8 * 1024 * 1024;
const EVALUATOR_STDERR_TAIL = 8 * 1024;
const MAX_CANDIDATES = 500;
const MAX_PROFILE_BYTES = 256 * 1024;

type RunContained = (spec: HubContainedSpec) => Promise<HubContainedResult>;

export interface ContainedEvaluatorOptions {
  /** The hub driver's `runContained`; absent, every tick is blocked: a host that cannot contain the child does not run it. */
  runContained: RunContained | undefined;
  /** The hub's own environment (the service's), from which the child's is derived. */
  environment: NodeJS.ProcessEnv;
  config: Pick<HubServiceConfig, "runnerConfig" | "supervisorConfig" | "loopEvaluatorMemory" | "loopEvaluators">;
  /** The command that runs this GraphLoom; defaults to this installation's node and main.js. */
  command?: () => { executable: string; args: string[] };
  timeoutMs?: number;
  maxStdoutBytes?: number;
}

/** A FIFO counting semaphore: `acquire` resolves, in request order, with the function that releases the slot. */
export class Semaphore {
  private free: number;
  private readonly waiting: Array<() => void> = [];
  constructor(capacity: number) { this.free = capacity; }
  acquire(): Promise<() => void> {
    const release = () => {
      const next = this.waiting.shift();
      if (next !== undefined) next(); else this.free += 1;
    };
    if (this.free > 0) { this.free -= 1; return Promise.resolve(release); }
    return new Promise((resolve) => { this.waiting.push(() => resolve(release)); });
  }
}

/**
 * The environment of the evaluator child: the hub's run environment (the runner config's path, and the read token that its
 * `github.tokenEnv` names, from the service environment) without the write, push, merge, approve, close and report tokens (`github.writeTokenEnv`, `github.pushTokenEnv`, `github.mergeTokenEnv`, `github.approveTokenEnv`, `github.closeTokenEnv`, `github.reportTokenEnv`: the evaluator never
 * writes) and without the hub's own socket and state variables. A runner config that cannot be read is an error here: the
 * name of the write token variable is then unknown, so nothing is run with an environment that might hold it.
 */
export async function evaluatorEnvironment(environment: NodeJS.ProcessEnv, config: Pick<HubServiceConfig, "runnerConfig" | "supervisorConfig">): Promise<NodeJS.ProcessEnv> {
  const base = hubRunEnvironment(environment, config);
  let runner;
  try { runner = await loadRunnerConfig(base); }
  catch (error) { throw new Error(`the runner config cannot be read, so the write token variable is unknown: ${error instanceof Error ? error.message : String(error)}`); }
  const env: NodeJS.ProcessEnv = { ...base };
  // Neither the write token nor the push token: the evaluator only reads.
  for (const name of [runner?.github?.writeTokenEnv, runner?.github?.pushTokenEnv, runner?.github?.mergeTokenEnv, runner?.github?.approveTokenEnv, runner?.github?.closeTokenEnv, runner?.github?.reportTokenEnv]) if (name !== undefined) delete env[name];
  delete env.GRAPHLOOM_HUB_SOCKET;
  delete env.GRAPHLOOM_HUB_STATE;
  return env;
}

/** `<loop dir>/eval`: a fresh private directory with `plugins/<graph>` linked to the pinned (resolved) bundle and the profile copied in. */
export async function prepareEvalDirectory(request: LoopEvaluationRequest): Promise<{ directory: string; profile: string }> {
  const directory = path.join(request.directory, "eval");
  const existing = await lstat(directory).catch(() => undefined);
  if (existing !== undefined) await rm(directory, { recursive: true, force: true });
  await mkdir(directory, { mode: 0o700 });
  await mkdir(path.join(directory, "plugins"), { mode: 0o700 });
  await symlink(request.bundle.path, path.join(directory, "plugins", request.definition.graph), "dir");
  const profile = path.join(directory, "profile.json");
  const source = await lstat(request.profileFile);
  if (!source.isFile() || source.size > MAX_PROFILE_BYTES) throw new Error("the captured profile is not a regular file within 256 KiB");
  await copyFile(request.profileFile, profile);
  await chmod(profile, 0o600);
  return { directory, profile };
}

function oneLine(text: string, max = 300): string { return text.replace(/\s+/g, " ").trim().slice(0, max); }

/** The candidates of a successful run, checked: a bounded list of keys and string arguments. */
function candidates(value: unknown): LoopCandidate[] {
  if (!Array.isArray(value) || value.length > MAX_CANDIDATES) throw new Error(`the evaluator reported ${Array.isArray(value) ? value.length : "no"} candidates (at most ${MAX_CANDIDATES})`);
  return value.map((item): LoopCandidate => {
    const c = item as { key?: unknown; taskArgs?: unknown; exclusive?: unknown; group?: unknown };
    if (typeof c !== "object" || c === null || typeof c.key !== "string" || c.key === "" || !Array.isArray(c.taskArgs) || c.taskArgs.some((a) => typeof a !== "string")) throw new Error("the evaluator reported a malformed candidate");
    if (c.exclusive !== undefined && (typeof c.exclusive !== "string" || c.exclusive === "")) throw new Error("the evaluator reported a malformed candidate");
    if (c.group !== undefined && (typeof c.group !== "string" || c.group === "")) throw new Error("the evaluator reported a malformed candidate");
    return { key: c.key, taskArgs: c.taskArgs as string[], ...(c.exclusive !== undefined ? { exclusive: c.exclusive } : {}), ...(c.group !== undefined ? { group: c.group } : {}) };
  });
}

/** The skipped subjects of a successful run, checked: absent, or a bounded list of keys with one-line reasons. */
function skippedOf(value: unknown): LoopSkipped[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_CANDIDATES) throw new Error(`the evaluator reported ${Array.isArray(value) ? value.length : "no"} skipped subjects (at most ${MAX_CANDIDATES})`);
  return value.map((item): LoopSkipped => {
    const s = item as { key?: unknown; reason?: unknown };
    if (typeof s !== "object" || s === null || typeof s.key !== "string" || s.key === "" || typeof s.reason !== "string" || s.reason === "" || s.reason.length > MAX_LOOP_SKIP_REASON || /[\r\n\0]/.test(s.reason)) throw new Error("the evaluator reported a malformed skipped subject");
    return { key: s.key, reason: s.reason };
  });
}

/** What the child printed, as the evaluator's outcome. Throws when it is not one line of the protocol, or disagrees with its exit code. */
export function parseEvaluatorResult(result: Pick<HubContainedResult, "exitCode" | "stdout" | "stderrTail">): EvaluateOutcome {
  const lines = result.stdout.split("\n").filter((line) => line.trim() !== "");
  if (lines.length !== 1) {
    if (result.exitCode === LOOP_EXIT.failed) throw new Error(oneLine(result.stderrTail) || "the evaluator could not run");
    throw new Error(`the evaluator printed ${lines.length} lines, expected one JSON line`);
  }
  let value: unknown;
  try { value = JSON.parse(lines[0]!); } catch { throw new Error("the evaluator's output is not JSON"); }
  if (typeof value !== "object" || value === null) throw new Error("the evaluator's output is not an object");
  const record = value as { outcome?: unknown; transcript?: unknown; error?: unknown };
  if (result.exitCode === LOOP_EXIT.failed) throw new Error(oneLine(typeof record.error === "string" ? record.error : result.stderrTail) || "the evaluator could not run");
  const outcome = record.outcome as { kind?: unknown; candidates?: unknown; skipped?: unknown; notices?: unknown; reason?: unknown; until?: unknown } | undefined;
  const transcript = record.transcript as Transcript | undefined;
  if (typeof outcome !== "object" || outcome === null || typeof transcript !== "object" || transcript === null || transcript.protocol !== 1 || !Array.isArray(transcript.rounds)) throw new Error("the evaluator's output has no outcome and transcript");
  const expected = result.exitCode === LOOP_EXIT.ok ? "candidates" : result.exitCode === LOOP_EXIT.refused ? "refused" : result.exitCode === LOOP_EXIT.blocked ? "blocked" : result.exitCode === LOOP_EXIT.deferred ? "deferred" : undefined;
  if (expected === undefined) throw new Error(`the evaluator exited with ${result.exitCode}${result.stderrTail.trim() !== "" ? `: ${oneLine(result.stderrTail)}` : ""}`);
  if (outcome.kind !== expected) throw new Error(`the evaluator's outcome (${String(outcome.kind)}) does not match its exit code ${result.exitCode}`);
  const reason = typeof outcome.reason === "string" ? outcome.reason : "";
  if (expected === "candidates") {
    const skipped = skippedOf(outcome.skipped);
    const notices = outcome.notices === undefined ? [] : validateLoopNotices(outcome.notices);
    return { kind: "candidates", candidates: candidates(outcome.candidates), ...(skipped !== undefined && skipped.length > 0 ? { skipped } : {}), ...(notices.length > 0 ? { notices } : {}), transcript };
  }
  if (expected === "deferred") {
    if (typeof outcome.until !== "string" || !validInstant(outcome.until)) throw new Error("the evaluator's deferred outcome has no valid until");
    return { kind: "deferred", until: outcome.until, reason, transcript };
  }
  return { kind: expected, reason, transcript };
}

/** The production evaluator for the hub's loops: the contained child, at most `loopEvaluators` at a time. */
export function createContainedEvaluator(options: ContainedEvaluatorOptions): (request: LoopEvaluationRequest, now: string) => Promise<EvaluateOutcome> {
  const slots = new Semaphore(options.config.loopEvaluators ?? DEFAULT_LOOP_EVALUATORS);
  const timeoutMs = options.timeoutMs ?? EVALUATOR_TIMEOUT_MS;
  const maxStdoutBytes = options.maxStdoutBytes ?? EVALUATOR_MAX_STDOUT;
  const command = options.command ?? (() => ({ executable: process.execPath, args: [path.join(installRoot(), "apps", "graphloom", "dist", "main.js")] }));
  const memoryMax = options.config.loopEvaluatorMemory === undefined ? DEFAULT_LOOP_EVALUATOR_MEMORY : options.config.loopEvaluatorMemory;
  return async (request, now) => {
    if (options.runContained === undefined) throw new HubContainmentUnavailable("this hub's driver cannot run a contained child");
    const release = await slots.acquire();
    try {
      const env = await evaluatorEnvironment(options.environment, options.config);
      const evalDir = await prepareEvalDirectory(request);
      const { executable, args } = command();
      let result: HubContainedResult;
      try {
        result = await options.runContained({
          executable, cwd: evalDir.directory, env, startLine: LOOP_EVALUATE_START_LINE, memoryMax, timeoutMs, maxStdoutBytes, maxStderrBytes: EVALUATOR_STDERR_TAIL,
          args: [...args, "__loop-evaluate", request.definition.graph, "--out", evalDir.directory, "--profile", evalDir.profile, "--now", now, "--bundle", request.bundle.path, "--bundle-digest", request.bundle.manifestDigest, "--loop-name", request.name, "--json"],
        });
      } catch (error) {
        if (error instanceof HubContainmentUnavailable || error instanceof HubClosingError) throw error;
        throw new Error(`the contained child did not complete: ${oneLine(error instanceof Error ? error.message : String(error))}`);
      }
      if (result.timedOut) throw new Error(`timed out after ${Math.round(timeoutMs / 1000)} s (its cgroup was killed)`);
      if (result.outputTooLarge) throw new Error(`its output was more than ${formatBytes(maxStdoutBytes)} (its cgroup was killed)`);
      if (result.oomKilled) throw new Error(`out of memory (its cgroup's memory.max is ${formatBytes(memoryMax)}; hub.json loopEvaluatorMemory)`);
      if (result.signal !== null) throw new Error(`killed by ${result.signal}${result.stderrTail.trim() !== "" ? `: ${oneLine(result.stderrTail)}` : ""}`);
      return parseEvaluatorResult(result);
    } finally { release(); }
  };
}
