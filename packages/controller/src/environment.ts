// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import type { EnvironmentDeclaration, JobSpec } from "@graphloom/sdk";
import { builtinPinForKind } from "@graphloom/sdk";
import type { JobEvidenceItem, Runner } from "@graphloom/runner";
import { commandOutcome, describeFailure, identityMismatch } from "./checkout.js";
import { environmentInput } from "./prepare-cache.js";
import { resolveExecutorPin } from "./executor-catalog.js";
import type { DurableRunState } from "./state.js";
import { changedPaths, worktreeChangeFingerprints } from "./worktree.js";
import { runBaseCommit, runCandidateChange } from "./run-base-move.js";

const execFileAsync = promisify(execFile);

export type EnvironmentOutcome =
  | { kind: "ready"; operationId: string; evidence: JobEvidenceItem[] }
  /** A tool is missing or preparation failed: the run stops, naming it. */
  | { kind: "failed"; operationId: string; evidence: JobEvidenceItem[]; stopReason: string; blocker: string }
  /** A pinned file changed: the declaration may be stale and needs a qualified repair. */
  | { kind: "changed"; operationId: string; evidence: JobEvidenceItem[]; reason: string };

export function declaresEnvironment(env: EnvironmentDeclaration | undefined): env is EnvironmentDeclaration {
  return env !== undefined && ((env.checks?.length ?? 0) > 0 || (env.prepare?.length ?? 0) > 0 || (env.pinnedFiles?.length ?? 0) > 0);
}

/**
 * Check the run's environment against the graph's declaration: pinned files
 * first (at the pinned base commit), then the tool checks and preparation in
 * the worktree through the built-in command executor. The controller never
 * installs anything; a failure names what is missing.
 */
export async function checkEnvironment(args: {
  state: DurableRunState;
  env: EnvironmentDeclaration;
  runner: Runner;
  signal: AbortSignal;
}): Promise<EnvironmentOutcome> {
  const { state, env } = args;
  const operationId = `env-${state.stateRevision}-${randomUUID().slice(0, 8)}`;
  const evidence: JobEvidenceItem[] = [];

  const pinned = await pinnedFileDrift(state.worktreePath, runBaseCommit(state), env.pinnedFiles ?? []);
  if (pinned.length > 0) {
    evidence.push({ kind: "other", payload: { environment: { pinnedFiles: pinned } } });
    const changed = pinned.filter((p) => p.actual !== p.expected);
    if (changed.length > 0) {
      const names = changed.map((p) => (p.actual === "missing" ? `${p.path} (missing)` : p.path)).join(", ");
      return {
        kind: "changed",
        operationId,
        evidence,
        reason: `${names} changed since the graph's environment declaration was written; update the declaration through a qualified repair (target environment re-pins drift in the base)`,
      };
    }
  }

  const checks = env.checks ?? [];
  const prepare = env.prepare ?? [];
  if (checks.length + prepare.length === 0) return { kind: "ready", operationId, evidence };

  const resolved = resolveExecutorPin(state, builtinPinForKind("command"));
  if ("error" in resolved) {
    return { kind: "failed", operationId, evidence, stopReason: "environment check failed", blocker: resolved.error };
  }
  const job: JobSpec = {
    stageId: state.current.stageId,
    kind: "command",
    purpose: "diagnostic",
    instruction: "Check the environment the graph declares",
    readOnly: true,
    executor: resolved.pin,
    input: environmentInput([...checks, ...prepare], state.intake.bundle.bundlePath, runBaseCommit(state)),
  };
  const before = await worktreeChangeFingerprints(state.worktreePath);
  const expected = { runId: state.runId, operationId, generation: state.generation };
  const result = await args.runner.runJob(job, {
    ...expected,
    worktreePath: state.worktreePath,
    artifactDir: state.artifactDir,
    signal: args.signal,
    ...(resolved.source !== undefined ? { executorSource: resolved.source } : {}),
  });
  const mismatch = identityMismatch(result, expected);
  if (mismatch !== undefined) return { kind: "failed", operationId, evidence, stopReason: "stale job result identity", blocker: mismatch };
  evidence.push(...(result.evidence ?? []).map((item) => withEnvironment(item)));
  if (result.status !== "ok") {
    return { kind: "failed", operationId, evidence, stopReason: "environment check failed", blocker: `${result.status}: ${result.summary}` };
  }
  const checkIds = new Set(checks.map((c) => c.id));
  for (const item of result.evidence ?? []) {
    const command = commandOutcome(item);
    if (command === undefined) continue;
    if (command.exitCode === 0 && command.timedOut !== true && command.aborted !== true && command.spawnError === undefined) continue;
    return {
      kind: "failed",
      operationId,
      evidence,
      stopReason: checkIds.has(command.id) ? "environment check failed" : "environment preparation failed",
      blocker: describeFailure(command),
    };
  }
  const ran = new Set((result.evidence ?? []).map((item) => commandOutcome(item)?.id).filter((id) => id !== undefined));
  const skipped = [...checks, ...prepare].filter((c) => !ran.has(c.id)).map((c) => c.id);
  if (skipped.length > 0) {
    return { kind: "failed", operationId, evidence, stopReason: "environment check failed", blocker: `no result for ${skipped.join(", ")}` };
  }
  const changed = changedPaths(before, await worktreeChangeFingerprints(state.worktreePath));
  if (changed.length > 0) {
    return {
      kind: "failed",
      operationId,
      evidence,
      stopReason: "environment preparation failed",
      blocker: `preparation changed files Git tracks or does not ignore: ${changed.slice(0, 10).join(", ")}`,
    };
  }
  return { kind: "ready", operationId, evidence };
}

/** A pinned file's declared digest and the digest it has at the pinned base commit. */
export interface PinnedFileRepin {
  path: string;
  from: string;
  to: string;
}

/**
 * The re-pins `qualify_repair` target `environment` would make: every pinned
 * file whose digest at the pinned base commit differs from the declaration,
 * or why there is none to make. A file missing at the base, or one the run's
 * own change touches, is refused: only drift in the base itself is re-pinned.
 */
export async function planEnvironmentRepin(state: DurableRunState): Promise<{ repins: PinnedFileRepin[] } | { refusal: string }> {
  const files = state.definition.environment?.pinnedFiles ?? [];
  if (files.length === 0) return { refusal: "the environment declaration pins no files" };
  const drift = (await pinnedFileDrift(state.worktreePath, runBaseCommit(state), files)).filter((p) => p.actual !== p.expected);
  if (drift.length === 0) return { refusal: "every pinned file matches its declared digest at the pinned base commit; there is nothing to re-pin" };
  const outside = drift.filter((p) => p.repoPath === undefined).map((p) => p.path);
  if (outside.length > 0) return { refusal: `${outside.join(", ")} is not a path inside the repository; only a repository file can be re-pinned` };
  const missing = drift.filter((p) => p.actual === "missing").map((p) => p.path);
  if (missing.length > 0) return { refusal: `${missing.join(", ")} is missing at the pinned base commit; only a file that exists can be re-pinned` };
  const { fingerprints } = await runCandidateChange(state);
  // Git's keys are normalized repository paths; compare each pin in that form (`./README.md` is `README.md`).
  const touched = drift.filter((p) => fingerprints.has(p.repoPath!)).map((p) => p.path);
  if (touched.length > 0) {
    return { refusal: `${touched.join(", ")} is part of the run's own change; a re-pin covers only drift in the pinned base, not what the run edits` };
  }
  return { repins: drift.map((p) => ({ path: p.path, from: p.expected, to: p.actual })) };
}

/**
 * The declaration with each re-pinned file's digest replaced, where it still
 * declares the digest the re-pin replaced; any other pin is left as declared.
 */
export function withEnvironmentRepins(env: EnvironmentDeclaration, repins: readonly PinnedFileRepin[] | undefined): EnvironmentDeclaration {
  if (env.pinnedFiles === undefined || repins === undefined || repins.length === 0) return env;
  return {
    ...env,
    pinnedFiles: env.pinnedFiles.map((file) => {
      let sha256 = file.sha256;
      for (const r of repins) if (r.path === file.path && r.from === sha256) sha256 = r.to;
      return sha256 === file.sha256 ? file : { ...file, sha256 };
    }),
  };
}

/**
 * A pinned path as Git names it in the repository (POSIX-normalized, no
 * leading `./`), or undefined when it is absolute or escapes the repository.
 */
export function repoRelativePinPath(declared: string): string | undefined {
  if (declared.includes("\\") || path.posix.isAbsolute(declared)) return undefined;
  const normalized = path.posix.normalize(declared).replace(/^(\.\/)+/, "");
  if (normalized === "" || normalized === "." || normalized === ".." || normalized.startsWith("../") || normalized.endsWith("/")) return undefined;
  return normalized;
}

/** Each pin's declared path, its repository path (undefined when it escapes), and its digest as declared and at the base. */
async function pinnedFileDrift(
  worktreePath: string,
  pinnedHead: string,
  files: NonNullable<EnvironmentDeclaration["pinnedFiles"]>,
): Promise<Array<{ path: string; repoPath: string | undefined; expected: string; actual: string }>> {
  const out: Array<{ path: string; repoPath: string | undefined; expected: string; actual: string }> = [];
  for (const file of files) {
    // Read once in the normalized form, so drift and a re-pin's own-change check name the same file.
    const repoPath = repoRelativePinPath(file.path);
    let actual: string;
    try {
      if (repoPath === undefined) throw new Error(`${file.path} is outside the repository`);
      const { stdout } = await execFileAsync("git", ["show", `${pinnedHead}:${repoPath}`], {
        cwd: worktreePath,
        encoding: "buffer",
        maxBuffer: 64 * 1024 * 1024,
      });
      actual = createHash("sha256").update(stdout).digest("hex");
    } catch {
      actual = "missing";
    }
    out.push({ path: file.path, repoPath, expected: file.sha256, actual });
  }
  return out;
}

function withEnvironment(item: JobEvidenceItem): JobEvidenceItem {
  const payload = item.payload;
  const base = payload !== null && typeof payload === "object" && !Array.isArray(payload) ? (payload as Record<string, unknown>) : { value: payload ?? null };
  return { ...item, payload: { ...base, environment: { phase: "preflight" } } };
}
