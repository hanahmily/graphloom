// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface, type Interface } from "node:readline";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  PROTOCOL_VERSION,
  WireValidationError,
  assertWireResponse,
  parseJsonBounded,
  type GraphDecision,
  type GraphDefinition,
  type GraphRehearsal,
  type LoopCandidatesInput,
  type PrepareTaskInput,
  type PrepareTaskReply,
  type RunView,
  type ValidationInput,
  type ValidationResult,
  type WireRequest,
  type WireResponse,
} from "@graphloom/sdk";
import type {
  CallContext,
  ChildObservation,
  ChildPluginHostOptions,
  HostResult,
  PluginHost,
} from "./types.js";
import { sanitizedPluginEnv } from "./plugin-env.js";

const DEFAULT_TIMEOUT_MS = 10_000;

/** How long a call waits after the child exits for stdout lines it wrote just before. */
const TRAILING_OUTPUT_GRACE_MS = 250;

export async function createChildPluginHost(
  options: ChildPluginHostOptions,
): Promise<PluginHost> {
  const timeoutMs = options.callbackTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const workerModule =
    options.workerModule ?? fileURLToPath(new URL("./worker.js", import.meta.url));
  const entryModule = resolveEntryPath(options.entryModule);

  const worker = [process.execPath, workerModule, entryModule] as const;
  const launch = options.launcher?.(worker) ?? { command: worker[0], args: worker.slice(1) };
  const child = spawn(
    launch.command,
    [...launch.args],
    {
      stdio: ["pipe", "pipe", "pipe"],
      // Unset, the child gets the filtered plugin environment, never this process's own (its credentials included).
      env: options.env ?? sanitizedPluginEnv(options.cwd ?? process.cwd()),
      cwd: options.cwd ?? process.cwd(),
    },
  );

  const stderrChunks: string[] = [];
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderrChunks.push(chunk);
  });

  const stdout = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const session = new ChildSession({
    child,
    stdout,
    activeVersion: options.activeVersion,
    generation: options.generation,
    timeoutMs,
    stderrChunks,
    config: options.config,
  });

  // Fail fast if the worker dies or fails to spawn before any call.
  await session.waitUntilReady();
  return session;
}

class ChildSession implements PluginHost {
  /** The worker installs lazy getters over the run's evidence store (worker.ts). */
  readonly hydratesEvidence = true;
  readonly activeVersion: string;
  readonly generation: number;

  private readonly child: ChildProcessWithoutNullStreams;
  private readonly stdout: Interface;
  private readonly timeoutMs: number;
  private readonly stderrChunks: string[];
  /** The run's pinned task config; opaque, attached to every request. */
  private readonly config: unknown;
  /** A line the child wrote while no call was pending (its load failure), kept for the next call. */
  private unclaimedLine: string | undefined;
  private readonly pending = new Map<
    string,
    {
      resolve: (line: string) => void;
      reject: (err: Error) => void;
      generation: number;
    }
  >();
  private closed = false;
  private exitCode: number | null = null;
  private spawnError: Error | null = null;
  private readonly exitPromise: Promise<number | null>;
  /** Resolves after exit once the lines written before it were read, or a short grace passed. */
  private readonly drainedPromise: Promise<number | null>;
  private readonly spawnErrorPromise: Promise<Error>;

  constructor(args: {
    child: ChildProcessWithoutNullStreams;
    stdout: Interface;
    activeVersion: string;
    generation: number;
    timeoutMs: number;
    stderrChunks: string[];
    config?: unknown;
  }) {
    this.config = args.config;
    this.child = args.child;
    this.stdout = args.stdout;
    this.activeVersion = args.activeVersion;
    this.generation = args.generation;
    this.timeoutMs = args.timeoutMs;
    this.stderrChunks = args.stderrChunks;

    this.child.stdin.on("error", () => {
      /* Ignore EPIPE after the child exits; callers observe via exit/timeout. */
    });

    this.spawnErrorPromise = new Promise((resolve) => {
      this.child.on("error", (err) => {
        this.spawnError = err;
        this.stderrChunks.push(err.message);
        this.rejectAllPending(err);
        resolve(err);
      });
    });

    // Termination is the child's own exit: shutdown and the callback timeout
    // must not wait on a descendant that inherited the pipes. A call's
    // outcome, though, waits briefly for the stdout lines written just before
    // exit (a load failure), since "exit" can fire before they are read.
    let stdoutEnded = false;
    const stdoutDone = new Promise<void>((resolve) => {
      this.stdout.once("close", () => {
        stdoutEnded = true;
        resolve();
      });
    });
    this.exitPromise = new Promise((resolve) => {
      this.child.on("exit", (code) => {
        this.exitCode = code;
        resolve(code);
      });
    });
    this.drainedPromise = this.exitPromise.then(async (code) => {
      if (!stdoutEnded) await Promise.race([stdoutDone, sleep(TRAILING_OUTPUT_GRACE_MS)]);
      this.rejectAllPending(new Error(`plugin child exited during pending call`));
      return code;
    });

    this.stdout.on("line", (line) => {
      this.onLine(line);
    });
  }

  private configField(): { config?: unknown } {
    return this.config !== undefined ? { config: this.config } : {};
  }

  get childPid(): number | undefined {
    return this.child.pid ?? undefined;
  }

  async waitUntilReady(): Promise<void> {
    // Brief settle window; spawn `error` can win early without waiting on exit.
    await Promise.race([sleep(25), this.spawnErrorPromise.then(() => undefined)]);
    if (this.spawnError !== null && !this.closed) {
      throw new Error(`plugin child spawn failed: ${this.spawnError.message}`, {
        cause: this.spawnError,
      });
    }
    if (this.exitCode !== null && !this.closed) {
      throw new Error(
        `plugin child exited during startup (code=${String(this.exitCode)}): ${this.stderrChunks.join("")}`,
      );
    }
  }

  describe(ctx: CallContext): Promise<HostResult<GraphDefinition>> {
    return this.call(ctx, { kind: "describe", ...this.configField() }, (res) => {
      if (res.kind !== "describe_ok") {
        throw new WireValidationError("malformed", `expected describe_ok, got ${res.kind}`);
      }
      return res.definition;
    });
  }

  advance(ctx: CallContext, view: RunView): Promise<HostResult<GraphDecision>> {
    const sent = this.config !== undefined ? { ...view, config: this.config } : view;
    return this.call(ctx, { kind: "advance", view: sent }, (res) => {
      if (res.kind !== "advance_ok") {
        throw new WireValidationError("malformed", `expected advance_ok, got ${res.kind}`);
      }
      return res.decision;
    });
  }

  evaluate(
    ctx: CallContext,
    validatorId: string,
    input: ValidationInput,
  ): Promise<HostResult<ValidationResult>> {
    const sent = this.config !== undefined ? { ...input, config: this.config } : input;
    return this.call(ctx, { kind: "evaluate", validatorId, input: sent }, (res) => {
      if (res.kind !== "evaluate_ok") {
        throw new WireValidationError("malformed", `expected evaluate_ok, got ${res.kind}`);
      }
      return res.result;
    });
  }

  rehearsal(ctx: CallContext, entry: string): Promise<HostResult<GraphRehearsal | undefined>> {
    return this.call(ctx, { kind: "rehearsal", entry, ...this.configField() }, (res) => {
      if (res.kind !== "rehearsal_ok") {
        throw new WireValidationError("malformed", `expected rehearsal_ok, got ${res.kind}`);
      }
      return res.rehearsal;
    });
  }

  prepareTask(ctx: CallContext, input: PrepareTaskInput): Promise<HostResult<PrepareTaskReply | undefined>> {
    return this.call(ctx, { kind: "prepare_task", input }, (res) => {
      if (res.kind !== "prepare_task_ok") {
        throw new WireValidationError("malformed", `expected prepare_task_ok, got ${res.kind}`);
      }
      return res.reply;
    });
  }

  loopCandidates(ctx: CallContext, input: LoopCandidatesInput): Promise<HostResult<unknown>> {
    return this.call(ctx, { kind: "loop_candidates", input }, (res) => {
      if (res.kind !== "loop_candidates_ok") {
        throw new WireValidationError("malformed", `expected loop_candidates_ok, got ${res.kind}`);
      }
      return res.reply;
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.stdout.close();
    if (!this.child.killed) {
      this.child.kill("SIGKILL");
    }
    await this.exitPromise.catch(() => null);
  }

  private onLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = parseJsonBounded(line);
    } catch {
      this.deliverToSolePending(line);
      return;
    }

    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      this.deliverToSolePending(line);
      return;
    }
    const obj = parsed as { operationId?: unknown };
    const opId = typeof obj.operationId === "string" ? obj.operationId : undefined;
    if (opId) {
      const waiter = this.pending.get(opId);
      if (!waiter) {
        // Late/unknown operation — ignore (cannot apply).
        return;
      }
      this.pending.delete(opId);
      waiter.resolve(line);
      return;
    }

    // Malformed but parseable objects may omit operationId — still observe them.
    this.deliverToSolePending(line);
  }

  private deliverToSolePending(line: string): void {
    if (this.pending.size === 0) {
      // The worker writes a load failure as soon as it starts, before any
      // request reaches it; keep it for the first call instead of dropping it.
      this.unclaimedLine ??= line;
      return;
    }
    if (this.pending.size !== 1) {
      return;
    }
    const [opId, waiter] = this.pending.entries().next().value as [
      string,
      { resolve: (line: string) => void; reject: (err: Error) => void; generation: number },
    ];
    this.pending.delete(opId);
    waiter.resolve(line);
  }

  private rejectAllPending(err: Error): void {
    for (const [opId, waiter] of this.pending) {
      this.pending.delete(opId);
      waiter.reject(err);
    }
  }

  private async call<T>(
    ctx: CallContext,
    body:
      | { kind: "describe"; config?: unknown }
      | { kind: "advance"; view: RunView }
      | { kind: "evaluate"; validatorId: string; input: ValidationInput }
      | { kind: "rehearsal"; entry: string; config?: unknown }
      | { kind: "prepare_task"; input: PrepareTaskInput }
      | { kind: "loop_candidates"; input: LoopCandidatesInput },
    extract: (res: WireResponse) => T,
  ): Promise<HostResult<T>> {
    // A child that already exited may have left the reason it failed (a load
    // error written before any request); report that instead of "not running".
    // An exited child's last lines may still be in flight; wait the short,
    // bounded grace for them before deciding it left nothing to report.
    if (this.exitCode !== null && this.unclaimedLine === undefined) await this.drainedPromise.catch(() => null);
    const early = this.unclaimedLine;
    if (this.closed || this.spawnError !== null || (this.exitCode !== null && early === undefined)) {
      return {
        ok: false,
        observation: {
          kind: "child_observation",
          code: "crash",
          message:
            this.spawnError !== null
              ? `plugin child spawn failed: ${this.spawnError.message}`
              : `plugin child is not running (exit=${String(this.exitCode)})`,
          exitCode: this.exitCode,
        },
      };
    }

    const request: WireRequest = {
      protocolVersion: PROTOCOL_VERSION,
      runId: ctx.runId,
      operationId: ctx.operationId,
      generation: this.generation,
      expectedStateRevision: ctx.expectedStateRevision,
      activeVersion: this.activeVersion,
      ...(ctx.recoveryEpisodeId !== undefined
        ? { recoveryEpisodeId: ctx.recoveryEpisodeId }
        : {}),
      ...body,
    };

    const linePromise = new Promise<string>((resolve, reject) => {
      this.pending.set(ctx.operationId, {
        resolve,
        reject,
        generation: this.generation,
      });
    });
    if (early !== undefined) {
      this.unclaimedLine = undefined;
      this.deliverToSolePending(early);
    }

    try {
      if (this.exitCode === null) this.child.stdin.write(`${JSON.stringify(request)}\n`);
    } catch (err) {
      this.pending.delete(ctx.operationId);
      return {
        ok: false,
        observation: {
          kind: "child_observation",
          code: "crash",
          message: err instanceof Error ? err.message : String(err),
          exitCode: this.exitCode,
        },
      };
    }

    let line: string;
    // Cleared once the race settles: a callback timer left pending would hold the event
    // loop open for up to timeoutMs after the last call, delaying the CLI's exit.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      line = await Promise.race([
        linePromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new TimeoutError(`plugin callback timed out after ${this.timeoutMs}ms`)), this.timeoutMs);
        }),
        this.drainedPromise.then((code) => {
          throw new CrashError(
            `plugin child exited (code=${String(code)})`,
            code,
          );
        }),
        this.spawnErrorPromise.then((err) => {
          throw new CrashError(`plugin child spawn failed: ${err.message}`, null);
        }),
      ]);
    } catch (err) {
      this.pending.delete(ctx.operationId);
      if (err instanceof TimeoutError) {
        await this.killForObservation();
        return {
          ok: false,
          observation: {
            kind: "child_observation",
            code: "timeout",
            message: err.message,
            exitCode: this.exitCode,
          },
        };
      }
      if (err instanceof CrashError) {
        return {
          ok: false,
          observation: {
            kind: "child_observation",
            code: "crash",
            message: err.message,
            exitCode: err.exitCode,
          },
        };
      }
      return {
        ok: false,
        observation: {
          kind: "child_observation",
          code: "crash",
          message: err instanceof Error ? err.message : String(err),
          exitCode: this.exitCode,
        },
      };
    } finally {
      clearTimeout(timer);
    }

    return this.decodeResult(line, ctx, extract);
  }

  private decodeResult<T>(
    line: string,
    ctx: CallContext,
    extract: (res: WireResponse) => T,
  ): HostResult<T> {
    let response: WireResponse;
    let raw: unknown;
    try {
      raw = parseJsonBounded(line);
      response = assertWireResponse(raw);
    } catch (err) {
      return { ok: false, observation: startupFailure(raw) ?? wireErrorToObservation(err) };
    }

    if (response.operationId !== ctx.operationId) {
      return {
        ok: false,
        observation: {
          kind: "child_observation",
          code: "stale",
          message: `operationId mismatch: expected ${ctx.operationId}, got ${response.operationId}`,
        },
      };
    }
    if (response.runId !== ctx.runId) {
      return {
        ok: false,
        observation: {
          kind: "child_observation",
          code: "stale",
          message: `runId mismatch: expected ${ctx.runId}, got ${response.runId}`,
        },
      };
    }
    if (response.expectedStateRevision !== ctx.expectedStateRevision) {
      return {
        ok: false,
        observation: {
          kind: "child_observation",
          code: "stale",
          message: `expectedStateRevision mismatch: expected ${ctx.expectedStateRevision}, got ${response.expectedStateRevision}`,
        },
      };
    }
    const reqEpisode = ctx.recoveryEpisodeId;
    const resEpisode = response.recoveryEpisodeId;
    if (reqEpisode !== resEpisode) {
      return {
        ok: false,
        observation: {
          kind: "child_observation",
          code: "stale",
          message: `recoveryEpisodeId mismatch: expected ${String(reqEpisode)}, got ${String(resEpisode)}`,
        },
      };
    }
    if (response.generation !== this.generation) {
      return {
        ok: false,
        observation: {
          kind: "child_observation",
          code: "stale",
          message: `generation mismatch: expected ${this.generation}, got ${response.generation}`,
        },
      };
    }
    if (response.activeVersion !== this.activeVersion) {
      return {
        ok: false,
        observation: {
          kind: "child_observation",
          code: "stale",
          message: `activeVersion mismatch: expected ${this.activeVersion}, got ${response.activeVersion}`,
        },
      };
    }

    if (response.kind === "error") {
      return {
        ok: false,
        observation: {
          kind: "child_observation",
          code: mapWireErrorCode(response.code),
          message: response.message,
        },
      };
    }

    try {
      return { ok: true, value: extract(response) };
    } catch (err) {
      return { ok: false, observation: wireErrorToObservation(err) };
    }
  }

  private async killForObservation(): Promise<void> {
    if (!this.child.killed) {
      this.child.kill("SIGKILL");
    }
    await this.exitPromise.catch(() => null);
  }
}

class TimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TimeoutError";
  }
}

class CrashError extends Error {
  readonly exitCode: number | null;
  constructor(message: string, exitCode: number | null) {
    super(message);
    this.name = "CrashError";
    this.exitCode = exitCode;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Resolve filesystem paths; keep bare tokens (test worker modes) intact. */
function resolveEntryPath(entry: string): string {
  if (path.isAbsolute(entry) || entry.includes("/") || entry.includes("\\")) {
    return path.resolve(entry);
  }
  return entry;
}

/**
 * A child that failed before it read any request (it could not load the
 * plugin entry) answers with an error whose envelope has no run id. That
 * envelope fails wire validation, which would otherwise hide the child's own
 * reason behind "runId must be a non-empty string".
 */
function startupFailure(raw: unknown): ChildObservation | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  if (obj.kind !== "error" || obj.runId !== "" || typeof obj.message !== "string" || obj.message === "") return undefined;
  return {
    kind: "child_observation",
    code: typeof obj.code === "string" ? mapWireErrorCode(obj.code) : "internal",
    message: obj.message,
  };
}

function wireErrorToObservation(err: unknown): ChildObservation {
  if (isWireValidationError(err)) {
    return {
      kind: "child_observation",
      code: mapWireErrorCode(err.code),
      message: err.message,
    };
  }
  return {
    kind: "child_observation",
    code: "internal",
    message: errorMessage(err),
  };
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

function isWireValidationError(err: unknown): err is WireValidationError {
  return err instanceof WireValidationError;
}

function mapWireErrorCode(
  code: string,
): ChildObservation["code"] {
  switch (code) {
    case "malformed":
    case "stale":
    case "oversized":
    case "unknown":
    case "internal":
    case "evidence_unavailable":
      return code;
    default:
      return "unknown";
  }
}
