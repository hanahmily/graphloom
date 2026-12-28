// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { ExecutorEffect, ExecutorInputShape, ExecutorSession, JobSpec, ModelCallRefusal, ToolCallRequest, ToolCallResult } from "@graphloom/sdk";

/**
 * Controller services for a running job: admitted tool calls become child
 * operations, and model requests reserve the shared run budget.
 */
export interface ChildOperationPort {
  callTool(request: ToolCallRequest): Promise<ToolCallResult>;
  reserveModelCall(): Promise<boolean>;
  /** Why the latest `reserveModelCall` returned false (budget, fence, or a failed reservation). */
  modelCallRefusal?(): ModelCallRefusal | undefined;
}

/**
 * A run-local copy of an executor package that replaces the installed one
 * for this job, after qualified repair. The job's pin must carry the copy's
 * digest; the runner refuses to run it otherwise.
 */
export interface ExecutorSourceOverride {
  /** Package root of the copy. */
  root: string;
  /** Entry module inside `root` exporting `executors`. */
  entryModule: string;
}

/**
 * Where a confined job may write: these paths and nothing else on the host
 * (plus a private /tmp). Reads stay open so toolchains and their caches work.
 * The runner enforces it for executors that run with the user's permissions
 * and refuses the job where it cannot.
 */
export interface JobConfinement {
  /** Run-scoped temp and cache directory; user-level state (TMPDIR, GOCACHE, ...) points into it. */
  scratchDir: string;
  /** Other paths the job may write, e.g. its worktree. */
  writablePaths: readonly string[];
  /** Paths outside `writablePaths` the job still reads, such as a worktree's shared repository directory. */
  readPaths?: readonly string[];
  /**
   * The source repository the run works on (its absolute path): the identity that decides which jobs share
   * the runner's build caches (`sharedCaches`). Absent, a job shares none.
   */
  repository?: string;
}

export interface JobContext {
  runId: string;
  operationId: string;
  generation: number;
  worktreePath: string;
  /** Absolute path for immutable run artifacts (outside worktree). */
  artifactDir: string;
  /** The run's scratch directory, which a docker confinement's `@scratch/<dir>` mounts name. */
  scratchDir?: string;
  /** Aborted when the run stops; runners terminate the job's process. */
  signal?: AbortSignal;
  /** Present for jobs the controller can service tool calls and model usage for. */
  children?: ChildOperationPort;
  /** Present for a job that must not write outside the run's scope. */
  confinement?: JobConfinement;
  /** Serve the job's executor from a repaired run-local copy instead of the installed package. */
  executorSource?: ExecutorSourceOverride;
  /** Where the job's agent may keep a resumable session, and the session to continue. */
  session?: ExecutorSession;
  /**
   * The job's declared result contract, resolved by the controller from the
   * run's GraphDefinition.resultContracts (the name the controller was never
   * given by anyone but the plugin). Forwarded to ExecutorContext for a
   * coding-agent executor to constrain and validate structured output with;
   * a runner that has no opinion about it just passes it through.
   */
  resultContract?: {
    name: string;
    schema: Record<string, unknown>;
    references?: string[];
    knownReferences?: Record<string, import("@graphloom/sdk").ReferenceSet>;
  };
}

export interface JobEvidenceItem {
  kind: "file" | "command" | "workspace" | "review" | "other";
  payload?: unknown;
  fingerprint?: string;
}

export interface JobResult {
  status: "ok" | "failed" | "conflict";
  summary: string;
  /** Must echo the JobContext identity so late results cannot be applied fresh. */
  runId: string;
  operationId: string;
  generation: number;
  /** Optional evidence payloads for the controller to record (e.g. review verdict). */
  evidence?: JobEvidenceItem[];
  /** A failed executor's requested wait before retrying it (e.g. a rate limit). */
  retryAfterMs?: number;
  /**
   * The executor declares this failure transient: the controller may run the
   * same job again, unchanged, up to this many consecutive times (waiting
   * `retryAfterMs`, or an exponential backoff, between tries) before the
   * failure reaches recovery. Omitted means the failure is not retryable.
   */
  retryLimit?: number;
  /** The job's agent session, which a later job may continue. */
  sessionRef?: string;
  /**
   * Token usage the executor reported for the job (its harness's totals over
   * every model request, `costUsd` only when the harness reported one); the
   * controller books it in the run's cost ledger. Absent: not reported.
   */
  usage?: import("@graphloom/sdk").ExecutorTokenUsage;
  /**
   * Coarse reason category a recovery trigger can read instead of parsing
   * `summary`. "contract_violation": the job failed after its agent could
   * not produce a result satisfying its declared contract within the
   * in-turn correction bound. "quota": the executor's harness refused the
   * work until its usage allowance renews (`resetAt`, when it said when). A
   * waiting condition of the environment, not something recovery can fix.
   * "timeout": the job ran out of its wall clock and was stopped; a
   * `sessionRef` it still reported while stopping lets a later job continue it.
   */
  failureKind?: "contract_violation" | "quota" | "timeout";
  /** With `failureKind: "quota"`: the absolute time (ISO 8601) the allowance renews, when the executor knows it. */
  resetAt?: string;
  /**
   * A failed or conflicting try's effects, as the executor itself declared
   * them: whether it may have had effects (graph tool calls, native tool use,
   * worktree changes, remote writes) a re-run would repeat. Absent means
   * unknown. Only the executor's own output carries it; a failure the runner
   * produces (a crash, a launch or confinement failure, an executor not
   * served) never does. With `failureKind: "quota"` it decides whether the
   * try may simply run again; without a failure category, `none` makes the
   * failure definite, which a job with `onFailure: "return"` hands back to
   * its graph.
   */
  effects?: "none" | "some" | "unknown";
}

/** An executor a runner serves, identified by the digest of the code it would run. */
export interface ExecutorDescriptor {
  id: string;
  digest: string;
  /** Package root, module file, or `in-process` the digest covers. */
  source: string;
  /** Entry module, when `source` is a package root that can be copied for repair. */
  entryModule?: string;
  isolation: "sandbox" | "unrestricted" | "in-process";
  builtin: boolean;
  /** The executor's declared input shape, passed through as data; absent when it declares none or could not be read. */
  inputShape?: ExecutorInputShape;
  /** The effect the executor declares; absent when it could not be read. */
  effect?: ExecutorEffect;
  /**
   * Whether the operator's grants allow that effect now: a runner refuses the
   * executor's jobs when false. Not part of the executor's identity (a grant
   * can change between resumes, its code cannot).
   */
  effectGranted?: boolean;
}

export interface Runner {
  /** Explicit external-execution accounting for daemon-managed runs. No contract means unknown. */
  managed?: {
    check(stateDir?: string): Promise<string | undefined>;
    drain(runId: string, stateDir?: string): Promise<{ drained: boolean; resources: string[] }>;
  };
  runJob(job: JobSpec, ctx: JobContext): Promise<JobResult>;
  /**
   * Most jobs of one run this runner may have running at once, for the jobs of
   * a `dispatch_batch`. Absent means 1: a batch then runs one job at a time.
   * It bounds a batch whatever limit the graph asks for.
   */
  maxConcurrentJobs?: number;
  /** Executors this runner (and its fallbacks) serve, for pinning at intake and checking on resume. */
  describeExecutors?(): Promise<ExecutorDescriptor[]>;
  /**
   * Remove what a stopped controller left running for this run, such as the
   * labelled containers of a docker confinement. Called on resume, before the
   * run dispatches anything; best effort and idempotent.
   */
  releaseRun?(runId: string): Promise<void>;
  /**
   * Whether the job's executor would refuse the job before running it: its
   * pinned version, declared effect, or input schema, exactly as the executor
   * would check them at run time. Returns the executor's refusal, or
   * undefined when it would accept the job or this runner cannot tell (an
   * executor it does not serve, a check that could not be made). With
   * `confinement`, it also refuses a job this runner cannot confine, or whose
   * input names a change outside the confinement. Runs no
   * executor code beyond the executor's own declared schema, and no job.
   */
  checkJob?(job: JobSpec, ctx?: Pick<JobContext, "executorSource" | "confinement">): Promise<string | undefined>;
}
