// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import os from "node:os";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { createInterface, type Interface } from "node:readline";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  BUILTIN_COMMAND_EXECUTOR_ID,
  MAX_SESSION_REF_CHARS,
  READONLY_SANDBOX_ENV,
  boundedInputShape,
  parseJsonBounded,
  pinJobExecutor,
  tokenUsageOf,
  validateExecutorInput,
  type ExecutorContext,
  type ExecutorDefinition,
  type ExecutorEffect,
  type ExecutorInputShape,
  type ExecutorPin,
  type JobSpec,
  type ModelCallRefusal,
  type ToolCallResult,
} from "@graphloom/sdk";
import {
  BwrapStatus,
  confineWorker,
  confinementUnsupported,
  findSandboxWorker,
  hasPrivateTmp,
  operatorGoSettings,
  rehearsalWritable,
  sharedCacheDirFor,
  SANDBOX_SETUP_ATTEMPTS,
  sandboxSetupBackoffMs,
  sandboxSetupHitTransientMount,
} from "./confine.js";
import { digestExecutorSource } from "./digest.js";
import type { HostSocketGroup } from "./host-sockets.js";
import type { GoMemoryLimitSetting } from "./go-memory-limit.js";
import { withDockerConfinement, type DockerSandboxOptions } from "./sandbox-docker.js";
import { assertSandboxSupported, packageClosure, packageRootOf, sandboxNodeArgs } from "./sandbox.js";
import { LAUNCH_CGROUP_ENV, openJobContainment, usableLaunchCgroup } from "./job-containment.js";
import type { ExecutorDescriptor, ExecutorSourceOverride, JobContext, JobEvidenceItem, JobResult, Runner } from "./types.js";

/** Qualified ids under this namespace belong to GraphLoom built-in packages. */
export const BUILTIN_EXECUTOR_NAMESPACE = "graphloom.";

/** Check the envelope before accessing fields received from an executor process. */
function parseExecutorReply(line: string): Record<string, unknown> & { kind: string; message?: string } {
  const value = parseJsonBounded(line);
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("malformed executor reply: expected an object");
  }
  const reply = value as Record<string, unknown>;
  if (typeof reply.kind !== "string" || reply.kind.length === 0) {
    throw new Error("malformed executor reply: expected a kind");
  }
  if (reply.message !== undefined && typeof reply.message !== "string") {
    throw new Error("malformed executor reply: message must be a string");
  }
  return reply as Record<string, unknown> & { kind: string; message?: string };
}

/** A custom registration must never shadow a built-in qualified id. */
export function assertNoBuiltinShadowing(ids: Iterable<string>, builtin: boolean): void {
  if (builtin) return;
  for (const id of ids) {
    if (id.startsWith(BUILTIN_EXECUTOR_NAMESPACE)) {
      throw new Error(
        `custom executor cannot claim built-in id ${id}; register it under your own namespace`,
      );
    }
  }
}

export interface TrustedInProcessRunnerOptions {
  /**
   * Executors run in-process. Only for trusted CI/scripted code — never for
   * untrusted plugin packages. Prefer `createChildExecutorRunner`.
   */
  executors: ExecutorDefinition[];
  fallback: Runner;
  /** Registering `graphloom.*` ids requires declaring the executors built-in. */
  builtin?: boolean;
}

/** @deprecated Alias of TrustedInProcessRunnerOptions. */
export type RegistryRunnerOptions = TrustedInProcessRunnerOptions;

export interface ChildExecutorRunnerOptions {
  /** Trusted composition root assertion: this package uses only contained processes or registered Docker jobs. */
  managedProcessOnly?: boolean;
  /** Absolute path to a module exporting `executors: ExecutorDefinition[]`. */
  entryModule: string;
  /** Ids served by the child; others fall through to `fallback`. */
  executorIds: string[];
  fallback: Runner;
  /** Per-call timeout (ms). Default 30_000. */
  timeoutMs?: number;
  /**
   * Most wall clock (ms) a job may ask for with `JobSpec.timeoutMs`; longer
   * requests are clamped to it. Default `timeoutMs`.
   */
  maxTimeoutMs?: number;
  /**
   * After a timeout or stop, how long the executor gets to stop what it
   * started (its abort signal fires) before its process is killed. The job
   * settles only once the process is gone. Default 10_000.
   */
  stopGraceMs?: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Override worker entry (tests). */
  workerModule?: string;
  /** Serving `graphloom.*` ids requires declaring the package built-in. */
  builtin?: boolean;
  /**
   * Operator-bound credentials, delivered over stdin (never argv or env) and
   * exposed as `ctx.credentials`. Their values are redacted from job results.
   */
  credentials?: Record<string, string>;
  /** Effects the operator granted; executors declaring any other effect are refused. */
  allowedEffects?: readonly ExecutorEffect[];
  /** The operator's limits on the built-in command executor's docker-confined jobs (runner config `docker`). */
  docker?: DockerSandboxOptions;
  /** Host control socket groups a bwrap-confined job may reach (runner config `confinement.exposeHostSockets`); default none. */
  exposeHostSockets?: readonly HostSocketGroup[];
  /**
   * Share the Go build and module caches and golangci-lint's cache between the confined jobs of one repository
   * (runner config `confinement.sharedCaches`): `dir` holds one private directory per repository, bound
   * read-write. Off by default here; the CLI turns it on.
   */
  sharedCaches?: { dir: string };
  /** GOMEMLIMIT for confined jobs (runner config `confinement.goMemoryLimit`); default 75% of the runner's cgroup memory limit, `false` sets none. */
  goMemoryLimit?: false | GoMemoryLimitSetting;
  /**
   * The run's toolchain directories (docs/design-toolchains.md): a confined job reads them, read-only, even
   * under a sandbox that hides the home directory, and they keep /tmp shared when they live under it.
   */
  toolchainDirs?: readonly string[];
  /**
   * Run the executor under Node's permission model: it may read only its own
   * package and dependencies, and cannot write files, spawn processes or
   * workers, or load native addons. Network access is not restricted.
   */
  sandbox?: boolean;
  /**
   * Package root the executor digest covers, which also makes the package
   * repairable from a run-local copy. Default: the entry module file alone.
   */
  sourceRoot?: string;
  /**
   * State the executor keeps writing even when a job is confined to the run
   * (see `ExecutorPackageManifest.ownState`).
   */
  ownState?: { env: readonly string[]; homeRelative: readonly string[] };
}

/** Replace every bound credential value in a value before it can become durable. */
function redactCredentials<T>(result: T, credentials: Record<string, string> | undefined): T {
  // Longest first, so a secret containing another is removed whole.
  const secrets = Object.values(credentials ?? {})
    .filter((s) => s.length > 0)
    .sort((a, b) => b.length - a.length);
  if (secrets.length === 0) return result;
  const scrub = (s: string) => secrets.reduce((text, secret) => text.split(secret).join("[REDACTED]"), s);
  const walk = (value: unknown): unknown => {
    if (typeof value === "string") return scrub(value);
    if (Array.isArray(value)) return value.map(walk);
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [scrub(k), walk(v)]));
    }
    return value;
  };
  return walk(result) as T;
}

function resultFromOutput(
  output: unknown,
  ctx: JobContext,
  status: "ok" | "failed" = "ok",
): JobResult {
  if (
    output !== null &&
    typeof output === "object" &&
    "status" in output &&
    "summary" in output
  ) {
    const o = output as Partial<JobResult> & {
      status?: string;
      summary?: string;
      evidence?: JobEvidenceItem[];
      retryAfterMs?: unknown;
      retryLimit?: unknown;
      sessionRef?: unknown;
      failureKind?: unknown;
      resetAt?: unknown;
      effects?: unknown;
      usage?: unknown;
    };
    const resultStatus = o.status === "failed" || o.status === "conflict" ? o.status : status;
    const retryAfterMs =
      resultStatus !== "ok" && typeof o.retryAfterMs === "number" && Number.isFinite(o.retryAfterMs) && o.retryAfterMs >= 0
        ? Math.ceil(o.retryAfterMs)
        : undefined;
    const retryLimit =
      resultStatus === "failed" && typeof o.retryLimit === "number" && Number.isInteger(o.retryLimit) && o.retryLimit > 0
        ? o.retryLimit
        : undefined;
    // Only a job the controller gave a session directory can name a continuable session.
    const sessionRef =
      ctx.session !== undefined &&
      typeof o.sessionRef === "string" &&
      o.sessionRef.length > 0 &&
      o.sessionRef.length <= MAX_SESSION_REF_CHARS
        ? o.sessionRef
        : undefined;
    const failureKind =
      resultStatus !== "ok" && (o.failureKind === "contract_violation" || o.failureKind === "quota" || o.failureKind === "timeout") ? o.failureKind : undefined;
    const resetAt =
      failureKind === "quota" && typeof o.resetAt === "string" && Number.isFinite(Date.parse(o.resetAt))
        ? new Date(o.resetAt).toISOString()
        : undefined;
    // The executor's own word on a failed try's effects: a quota stop's, or a definite failure's (`none`).
    const effects =
      resultStatus !== "ok" && (o.effects === "none" || o.effects === "some" || o.effects === "unknown") ? o.effects : undefined;
    const usage = tokenUsageOf(o.usage);
    return {
      status: resultStatus,
      summary: typeof o.summary === "string" ? o.summary : "executor completed",
      runId: ctx.runId,
      operationId: ctx.operationId,
      generation: ctx.generation,
      ...(o.evidence !== undefined ? { evidence: o.evidence } : {}),
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      ...(retryLimit !== undefined ? { retryLimit } : {}),
      ...(sessionRef !== undefined ? { sessionRef } : {}),
      ...(failureKind !== undefined ? { failureKind } : {}),
      ...(resetAt !== undefined ? { resetAt } : {}),
      ...(effects !== undefined ? { effects } : {}),
      // The executor's own report of what its model requests used, whatever the status: a failed try cost tokens too.
      ...(usage !== undefined ? { usage } : {}),
    };
  }
  return {
    status,
    summary: "executor completed",
    runId: ctx.runId,
    operationId: ctx.operationId,
    generation: ctx.generation,
    evidence: [{ kind: "other", payload: { executorOutput: output } }],
  };
}

/** Serializable context fields sent to an executor process. */
function executorCtx(job: JobSpec, ctx: JobContext, timeoutMs?: number) {
  return {
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    runId: ctx.runId,
    operationId: ctx.operationId,
    generation: ctx.generation,
    worktreePath: ctx.worktreePath,
    artifactDir: ctx.artifactDir,
    ...(job.writeScope !== undefined ? { writeScope: job.writeScope } : {}),
    ...(job.readOnly !== undefined ? { readOnly: job.readOnly } : {}),
    ...(ctx.session !== undefined ? { session: { ...ctx.session } } : {}),
    ...(ctx.resultContract !== undefined ? { resultContract: ctx.resultContract } : {}),
  };
}

/** Tool bindings visible to the executor: names and effects, never pins. */
function toolView(job: JobSpec) {
  return (job.tools ?? []).map((t) => ({
    name: t.name,
    effect: t.effect,
    ...(t.description !== undefined ? { description: t.description } : {}),
  }));
}

function inProcessCtx(job: JobSpec, ctx: JobContext): ExecutorContext {
  const children = ctx.children;
  return {
    ...executorCtx(job, ctx),
    ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    ...(children !== undefined && job.tools !== undefined
      ? { tools: { bindings: toolView(job), call: (req) => children.callTool(req) } }
      : {}),
    ...(children !== undefined ? { usage: inProcessUsage(children) } : {}),
  };
}

/** The run budget for in-process code: a reservation that throws is refused as unavailable, never as a spent budget. */
function inProcessUsage(children: NonNullable<JobContext["children"]>): NonNullable<ExecutorContext["usage"]> {
  let refusal: ModelCallRefusal | undefined;
  return {
    async reserveModelCall() {
      try {
        const granted = await children.reserveModelCall();
        refusal = granted ? undefined : children.modelCallRefusal?.();
        return granted;
      } catch (err) {
        refusal = { cause: "unavailable", detail: err instanceof Error ? err.message : String(err) };
        return false;
      }
    },
    refusal: () => refusal,
  };
}

/** In-process code has no files to hash; its identity and implementation text stand in. */
function inProcessDigest(def: ExecutorDefinition): string {
  return createHash("sha256")
    .update(`${def.id}\0${def.version ?? ""}\0${def.effect}\0${def.execute.toString()}`)
    .digest("hex");
}

/** The digest covers `root`, so the module that runs must really live inside it. */
async function containedIn(root: string, file: string): Promise<boolean> {
  try {
    const rel = path.relative(await realpath(root), await realpath(file));
    return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

function digestMismatch(pin: ExecutorPin, serving: string): string | undefined {
  if (pin.digest === undefined || pin.digest === serving) return undefined;
  return `executor ${pin.id} digest ${serving.slice(0, 12)} does not match pinned ${pin.digest.slice(0, 12)}`;
}

/** What a descriptor says of an executor's declared effect: the effect and whether the operator's grants allow it (no grant list: all are allowed). */
function declaredAttributes(
  declared: { inputShape?: ExecutorInputShape; effect: ExecutorEffect },
  allowed: readonly ExecutorEffect[] | undefined,
): Pick<ExecutorDescriptor, "inputShape" | "effect" | "effectGranted"> {
  return {
    effect: declared.effect,
    effectGranted: allowed === undefined || allowed.includes(declared.effect),
    ...(declared.inputShape !== undefined ? { inputShape: declared.inputShape } : {}),
  };
}

async function describeFallback(fallback: Runner, served: { has(id: string): boolean }): Promise<ExecutorDescriptor[]> {
  return ((await fallback.describeExecutors?.()) ?? []).filter((d) => !served.has(d.id));
}

function effectMismatch(def: ExecutorDefinition, job: JobSpec): string | undefined {
  if (job.effect !== undefined && job.effect !== def.effect) {
    return `executor ${def.id} effect ${def.effect} does not match declared ${job.effect}`;
  }
  return undefined;
}

/**
 * @deprecated Use createTrustedInProcessRunner — alias retained for call sites.
 * In-process only; does not isolate untrusted executor code.
 */
export const createRegistryRunner = createTrustedInProcessRunner;

/**
 * Trusted in-process executor registry for CI/scripted tests.
 * Untrusted plugin executors must use `createChildExecutorRunner`.
 */
export function createTrustedInProcessRunner(
  options: TrustedInProcessRunnerOptions,
): Runner {
  assertNoBuiltinShadowing(
    options.executors.map((def) => def.id),
    options.builtin === true,
  );
  const byId = new Map<string, ExecutorDefinition>();
  for (const def of options.executors) {
    if (byId.has(def.id)) {
      throw new Error(`duplicate executor registration: ${def.id}`);
    }
    byId.set(def.id, def);
  }
  const digests = new Map([...byId.values()].map((def) => [def.id, inProcessDigest(def)]));

  return {
    async describeExecutors() {
      const own = [...byId.values()].map((def) => {
        const inputShape = boundedInputShape(def.inputShape);
        return {
          id: def.id,
          digest: digests.get(def.id)!,
          source: "in-process",
          isolation: "in-process" as const,
          builtin: options.builtin === true,
          effect: def.effect,
          // An in-process registry has no grant to withhold: whatever it serves runs.
          effectGranted: true,
          ...(inputShape !== undefined ? { inputShape } : {}),
        };
      });
      return [...own, ...(await describeFallback(options.fallback, byId))];
    },
    async checkJob(job, ctx) {
      const pinned = pinJobExecutor(job);
      const pin = pinned.executor as ExecutorPin;
      const def = byId.get(pin.id);
      if (!def) return options.fallback.checkJob?.(pinned, ctx);
      // The refusals runJob gives, in its order.
      if (pinned.confinement !== undefined) return inProcessConfinementRefusal(def.id);
      if (ctx?.executorSource !== undefined) return `executor ${def.id} runs in-process and cannot be served from a run-local copy`;
      if (pin.version !== undefined && pin.version !== def.version) {
        return `executor ${def.id} pinned version ${pin.version} but installed ${def.version ?? "(unversioned)"}`;
      }
      const digestError = digestMismatch(pin, digests.get(def.id)!);
      if (digestError) return digestError;
      const mismatch = effectMismatch(def, pinned);
      if (mismatch) return mismatch;
      try {
        validateExecutorInput(def, pinned.input);
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
      return undefined;
    },
    async runJob(job: JobSpec, ctx: JobContext): Promise<JobResult> {
      const pinned = pinJobExecutor(job);
      const pin = pinned.executor as ExecutorPin;
      const def = byId.get(pin.id);
      if (!def) {
        return options.fallback.runJob(pinned, ctx);
      }
      try {
        if (pinned.confinement !== undefined) throw new Error(inProcessConfinementRefusal(def.id));
        if (ctx.executorSource !== undefined) {
          throw new Error(`executor ${def.id} runs in-process and cannot be served from a run-local copy`);
        }
        if (pin.version !== undefined && pin.version !== def.version) {
          throw new Error(`executor ${def.id} pinned version ${pin.version} but installed ${def.version ?? "(unversioned)"}`);
        }
        const digestError = digestMismatch(pin, digests.get(def.id)!);
        if (digestError) throw new Error(digestError);
        const mismatch = effectMismatch(def, pinned);
        if (mismatch) throw new Error(mismatch);
        validateExecutorInput(def, pinned.input);
      } catch (err) {
        return {
          status: "failed",
          summary: err instanceof Error ? err.message : String(err),
          runId: ctx.runId,
          operationId: ctx.operationId,
          generation: ctx.generation,
        };
      }
      try {
        const output = await def.execute(pinned.input, inProcessCtx(pinned, ctx));
        if (def.outputSchema && !def.outputSchema(output)) {
          return {
            status: "failed",
            summary: `executor ${def.id}: output failed schema validation`,
            runId: ctx.runId,
            operationId: ctx.operationId,
            generation: ctx.generation,
          };
        }
        return resultFromOutput(output, ctx);
      } catch (err) {
        return {
          status: "failed",
          summary: err instanceof Error ? err.message : String(err),
          runId: ctx.runId,
          operationId: ctx.operationId,
          generation: ctx.generation,
        };
      }
    },
  };
}

function inProcessConfinementRefusal(id: string): string {
  return `executor ${id} runs in-process and cannot be confined as the job asks, so the job was not run`;
}

/** The agent CLIs a harness finds by name when the operator named no location. */
const AGENT_COMMANDS = ["claude", "codex"];

/**
 * The agent CLIs a job may start, found on the host the way the harnesses find them (an absolute
 * `GRAPHLOOM_*_BIN` the operator set, else the name on PATH), with their real targets and, for an
 * npm-style install, the package they run from: a hidden home must still show them. A package
 * directory that contains the home itself is never exposed.
 */
/**
 * The state paths (directories, or files such as `~/.claude.json`) an executor
 * keeps when its job runs with a hidden home: each `ownState.env` variable set in
 * the environment the worker inherits, then each `homeRelative` path under the
 * home. Only paths that exist are returned. The worker inherits the runner's
 * `env` option, or the runner's own environment when none is given, so callers
 * pass that same environment: a harness that falls back to `CLAUDE_CONFIG_DIR`
 * must find its login visible inside the confinement.
 */
export function resolveOwnStateDirs(
  own: { env: readonly string[]; homeRelative: readonly string[] } | undefined,
  env: NodeJS.ProcessEnv,
  home: string = os.homedir(),
): string[] {
  if (own === undefined) return [];
  const configured = own.env.map((name) => env[name]).filter((v): v is string => typeof v === "string" && v.length > 0);
  return [...new Set([...configured, ...own.homeRelative.map((rel) => path.join(home, rel))])].filter((p) => existsSync(p));
}

export function agentExecutables(env: NodeJS.ProcessEnv, home: string = os.homedir()): string[] {
  const configured = Object.entries(env)
    .filter(([name, value]) => /^GRAPHLOOM_.*_BIN$/.test(name) && typeof value === "string" && path.isAbsolute(value))
    .map(([, value]) => value as string);
  const named = AGENT_COMMANDS.filter((name) => !configured.some((c) => path.basename(c) === name)).flatMap((name) =>
    (env.PATH ?? "")
      .split(path.delimiter)
      .filter((dir) => dir !== "")
      .map((dir) => path.join(dir, name))
      .filter((candidate) => existsSync(candidate))
      .slice(0, 1),
  );
  const found = new Set<string>();
  for (const bin of [...configured, ...named]) {
    found.add(bin);
    let real: string;
    try {
      real = realpathSync(bin);
    } catch {
      continue;
    }
    found.add(real);
    const root = packageRootOf(real);
    if (path.dirname(real) !== root || existsSync(path.join(root, "package.json"))) {
      for (const dir of packageClosure([real])) found.add(dir);
    }
  }
  const home1 = path.resolve(home);
  return [...found].filter((p) => !(home1 === p || home1.startsWith(p.endsWith(path.sep) ? p : p + path.sep)));
}

/**
 * Runs registered custom executor pins in a child Node process loaded from
 * `entryModule`. Built-in / unknown pins use `fallback` (still the caller's
 * runner — typically scripted or agent — which may itself be in-process).
 */
export function createChildExecutorRunner(
  options: ChildExecutorRunnerOptions,
): Runner {
  assertNoBuiltinShadowing(options.executorIds, options.builtin === true);
  const served = new Set(options.executorIds);
  const timeoutMs = options.timeoutMs ?? 30_000;
  const maxTimeoutMs = options.maxTimeoutMs ?? timeoutMs;
  if (!(maxTimeoutMs >= timeoutMs)) throw new Error(`maxTimeoutMs (${maxTimeoutMs} ms) must be at least the default timeout (${timeoutMs} ms)`);
  const stopGraceMs = options.stopGraceMs ?? 10_000;
  const workerModule =
    options.workerModule ??
    fileURLToPath(new URL("./executor-worker.js", import.meta.url));
  const entryModule = path.resolve(options.entryModule);
  for (const [name, value] of Object.entries(options.credentials ?? {})) {
    if (value.length === 0) throw new Error(`credential "${name}" is empty`);
  }
  const sourceRoot = options.sourceRoot !== undefined ? path.resolve(options.sourceRoot) : undefined;
  const extraCa = options.env?.NODE_EXTRA_CA_CERTS;
  const sandboxArgs = (entry: string) =>
    options.sandbox === true ? sandboxNodeArgs([workerModule, entry], extraCa ? [extraCa] : []) : [];
  if (options.sandbox === true) assertSandboxSupported();
  const nodeArgs = sandboxArgs(entryModule);
  /**
   * The entry module a job's pin may load, or why it may not: a run-local copy
   * needs a pinned digest and must stay inside its root, and pinned bytes must
   * still match. Read before any executor code is imported.
   */
  const servingSource = async (pin: ExecutorPin, override: ExecutorSourceOverride | undefined): Promise<{ entry: string } | { refusal: string }> => {
    if (override !== undefined && pin.digest === undefined) {
      return { refusal: `executor ${pin.id}: a run-local copy runs only under a pinned digest` };
    }
    const entry = override !== undefined ? path.resolve(override.entryModule) : entryModule;
    if (override !== undefined && !(await containedIn(override.root, entry))) {
      return { refusal: `executor ${pin.id}: run-local entry module ${entry} is outside its root ${override.root}` };
    }
    if (pin.digest !== undefined) {
      let serving: string;
      try {
        serving = await digestExecutorSource(override !== undefined ? override.root : (sourceRoot ?? entryModule));
      } catch (err) {
        return { refusal: `executor ${pin.id} source unreadable: ${err instanceof Error ? err.message : String(err)}` };
      }
      const mismatch = digestMismatch(pin, serving);
      if (mismatch) return { refusal: mismatch };
    }
    return { entry };
  };

  // Declared input shapes by the digest of the code that declares them: the module is
  // loaded in an executor process once per digest, and a failed read is retried later.
  const shapeCache = new Map<string, Map<string, { inputShape?: ExecutorInputShape; effect: ExecutorEffect }>>();
  const declaredShapes = async (digest: string): Promise<Map<string, { inputShape?: ExecutorInputShape; effect: ExecutorEffect }>> => {
    const known = shapeCache.get(digest);
    if (known !== undefined) return known;
    try {
      const described = await describeExecutorModule({
        entryModule,
        ...(options.sandbox === true ? { sandbox: true } : {}),
        workerModule,
        // The scoped environment and sandbox every other worker of this runner gets.
        env: options.env ?? process.env,
        ...(extraCa ? { readPaths: [extraCa] } : {}),
      });
      const shapes = new Map<string, { inputShape?: ExecutorInputShape; effect: ExecutorEffect }>();
      for (const d of described) {
        const shape = boundedInputShape(d.inputShape);
        shapes.set(d.id, { effect: d.effect, ...(shape !== undefined ? { inputShape: shape } : {}) });
      }
      shapeCache.set(digest, shapes);
      return shapes;
    } catch {
      return new Map();
    }
  };

  /** Directories the executor keeps its own state in (an agent's login and history), which stay writable when confined. */
  const ownStateDirs = (): string[] => resolveOwnStateDirs(options.ownState, options.env ?? process.env);

  const runner: Runner = {
    managed: {
      async check(stateDir) {
        if (options.managedProcessOnly !== true) return `executor package ${entryModule} has no managed external cleanup contract`;
        if (options.fallback.managed === undefined) return "fallback runner has no managed cleanup contract";
        return options.fallback.managed.check(stateDir);
      },
      async drain(runId, stateDir) {
        if (options.managedProcessOnly !== true || options.fallback.managed === undefined) return { drained: false, resources: [entryModule] };
        return options.fallback.managed.drain(runId, stateDir);
      },
    },
    async releaseRun(runId) {
      await options.fallback.releaseRun?.(runId);
    },
    async describeExecutors() {
      const digest = await digestExecutorSource(sourceRoot ?? entryModule);
      const shapes = await declaredShapes(digest);
      const own: ExecutorDescriptor[] = options.executorIds.map((id) => ({
        id,
        digest,
        source: sourceRoot ?? entryModule,
        ...(sourceRoot !== undefined ? { entryModule } : {}),
        isolation: options.sandbox === true ? "sandbox" : "unrestricted",
        builtin: options.builtin === true,
        ...(shapes.has(id) ? declaredAttributes(shapes.get(id)!, options.allowedEffects) : {}),
      }));
      return [...own, ...(await describeFallback(options.fallback, served))];
    },
    async checkJob(job, ctx) {
      const pinned = pinJobExecutor(job);
      const pin = pinned.executor as ExecutorPin;
      if (!served.has(pin.id)) return options.fallback.checkJob?.(pinned, ctx);
      // A sandboxed executor cannot write at all, so it is confined already.
      const confinement = options.sandbox === true ? undefined : ctx?.confinement;
      if (confinement !== undefined) {
        const unsupported = await confinementUnsupported();
        if (unsupported !== undefined) return `executor ${pin.id} runs with the user's permissions and cannot be confined to the run: ${unsupported}`;
      }
      if (pinned.confinement?.kind === "bwrap") {
        if (options.sandbox === true) return `executor ${pin.id} runs under Node's permission model, which a bwrap confinement cannot narrow`;
        const unsupported = await confinementUnsupported();
        if (unsupported !== undefined) return `executor ${pin.id} cannot be confined as the job asks: ${unsupported}`;
      }
      if (pinned.confinement?.kind === "docker") {
        return `executor ${pin.id} cannot run in a docker confinement; only the built-in command executor runs its commands in a container`;
      }
      const override = ctx?.executorSource;
      // The same source-pin checks runJob makes, before any module is loaded:
      // bytes that no longer match the pin are refused, never imported.
      const source = await servingSource(pin, override);
      if ("refusal" in source) return source.refusal;
      const { entry } = source;
      const checkCwd = options.cwd ?? path.dirname(entry);
      // The same launch scope runJob will use: whether the job's /tmp is private decides what admission accepts there.
      const operatorGo = confinement !== undefined ? operatorGoSettings(options.env ?? process.env) : undefined;
      const privateTmp =
        confinement !== undefined &&
        hasPrivateTmp([
          ...(confinement.readPaths ?? []),
          process.execPath,
          workerModule,
          entry,
          ...(sourceRoot !== undefined ? [sourceRoot] : []),
          ...(override !== undefined ? [override.root] : []),
          checkCwd,
          ...(operatorGo !== undefined ? [operatorGo.modCache] : []),
          ...(options.toolchainDirs ?? []),
        ]);
      return checkInWorker({
        args: override !== undefined ? sandboxArgs(entry) : nodeArgs,
        workerModule,
        entry,
        cwd: checkCwd,
        env: options.env ?? process.env,
        timeoutMs: Math.min(timeoutMs, CHECK_TIMEOUT_MS),
        request: {
          kind: "check",
          id: pin.id,
          ...(pin.version !== undefined ? { version: pin.version } : {}),
          ...(pinned.effect !== undefined ? { effect: pinned.effect } : {}),
          input: pinned.input,
          ...(options.allowedEffects !== undefined ? { allowedEffects: [...options.allowedEffects] } : {}),
          ...(confinement !== undefined ? { scope: { writablePaths: [...confinement.writablePaths, confinement.scratchDir], privateTmp } } : {}),
        },
      });
    },
    async runJob(job: JobSpec, ctx: JobContext): Promise<JobResult> {
      const pinned = pinJobExecutor(job);
      const pin = pinned.executor as ExecutorPin;
      if (!served.has(pin.id)) {
        return options.fallback.runJob(pinned, ctx);
      }
      const failed = (summary: string): JobResult => ({
        status: "failed",
        summary,
        runId: ctx.runId,
        operationId: ctx.operationId,
        generation: ctx.generation,
      });
      if (options.sandbox === true && ctx.session !== undefined) {
        // A sandboxed executor cannot write, so it cannot keep a session, and must not silently start over.
        if (ctx.session.resume !== undefined) {
          return failed(`executor ${pin.id} runs sandboxed and cannot continue agent session ${ctx.session.resume}`);
        }
        const { session: _unusable, ...withoutSession } = ctx;
        void _unusable;
        ctx = withoutSession;
      }
      const own = pinned.confinement;
      if (own?.kind === "docker") {
        return failed(`executor ${pin.id} cannot run in a docker confinement; only the built-in command executor runs its commands in a container`);
      }
      if (own?.kind === "bwrap" && options.sandbox === true) {
        return failed(`executor ${pin.id} runs under Node's permission model, which a bwrap confinement cannot narrow, so the job was not run`);
      }
      if (own?.kind === "bwrap" && ctx.confinement === undefined) {
        return failed(`executor ${pin.id}: a bwrap confinement needs the run's scope (scratch directory and workspace), and the job was given none`);
      }
      const override = ctx.executorSource;
      const source = await servingSource(pin, override);
      if ("refusal" in source) return failed(source.refusal);
      const { entry } = source;
      const args = override !== undefined ? sandboxArgs(entry) : nodeArgs;

      const cwd = options.cwd ?? path.dirname(entry);
      // The read-only-sandbox signal is the runner's alone: an operator's or a parent's value never reaches an executor.
      const { [READONLY_SANDBOX_ENV]: _inherited, ...inheritedEnv } = options.env ?? process.env;
      void _inherited;
      let launch = { command: process.execPath, args: [...args, workerModule, entry], env: inheritedEnv as NodeJS.ProcessEnv };
      if (ctx.confinement !== undefined && options.sandbox !== true) {
        const unsupported = await confinementUnsupported();
        if (unsupported !== undefined) {
          return failed(`executor ${pin.id} runs with the user's permissions and cannot be confined to the run, so the job was not run: ${unsupported}`);
        }
        try {
          // Run-owned directories the job writes (a fresh agent session, the artifacts) must exist to be mounted,
          // and must be real directories: a link there would mount whatever it points at.
          for (const dir of [ctx.artifactDir, ...(ctx.session !== undefined ? [ctx.session.dir] : [])]) {
            if (!(await lstat(dir).catch(() => undefined))) await mkdir(dir, { recursive: true });
          }
          const goSettings = operatorGoSettings(launch.env);
          const sharedCacheDir =
            options.sharedCaches !== undefined && ctx.confinement.repository !== undefined
              ? sharedCacheDirFor(options.sharedCaches.dir, ctx.confinement.repository)
              : undefined;
          // A read-only job under its own sandbox writes nothing of the run's but its artifacts and session.
          const readOnlySandbox = own?.kind === "bwrap" && pinned.readOnly === true;
          launch = confineWorker({
            ...launch,
            cwd,
            scratchDir: ctx.confinement.scratchDir,
            writable: [
              ...(readOnlySandbox ? [] : ctx.confinement.writablePaths),
              ctx.artifactDir,
              ...(ctx.session !== undefined ? [ctx.session.dir] : []),
              // A rehearsal's stand-in records beside its scenario file; a real run names no scenario.
              ...(rehearsalWritable(launch.env) !== undefined ? [rehearsalWritable(launch.env)!] : []),
            ],
            trustedWritable: ownStateDirs(),
            readPaths: [
              ...(ctx.confinement.readPaths ?? []),
              ...(readOnlySandbox ? ctx.confinement.writablePaths : []),
              // A hidden home must still show the executor's packages and what they import, and the agent CLIs it starts.
              ...(own?.kind === "bwrap" ? [...packageClosure([workerModule, entry]), ...agentExecutables(launch.env)] : []),
              process.execPath, workerModule, entry, ...(sourceRoot !== undefined ? [sourceRoot] : []), ...(override !== undefined ? [override.root] : []), cwd,
              ...(options.toolchainDirs ?? []),
            ],
            ...(own?.kind === "bwrap" ? { sandbox: own } : {}),
            keepUserState: options.ownState !== undefined,
            ...(goSettings !== undefined ? { operatorGo: goSettings } : {}),
            ...(sharedCacheDir !== undefined ? { sharedCacheDir } : {}),
            ...(options.goMemoryLimit !== undefined ? { goMemoryLimit: options.goMemoryLimit } : {}),
            ...(options.exposeHostSockets !== undefined ? { exposeHostSockets: options.exposeHostSockets } : {}),
          });
          // Set only here, where the workspace really was mounted read-only under the job's own bwrap sandbox, and
          // the sandbox adds no writable bind of its own (a declared read-write bind could reopen the workspace).
          if (readOnlySandbox && own?.kind === "bwrap" && own.binds.every((bind) => bind.readOnly)) launch.env[READONLY_SANDBOX_ENV] = "1";
        } catch (err) {
          return failed(`executor ${pin.id} cannot be confined to the run, so the job was not run: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      // A job may ask for its own wall clock, up to the operator's ceiling.
      const jobTimeoutMs = pinned.timeoutMs !== undefined ? Math.min(pinned.timeoutMs, maxTimeoutMs) : timeoutMs;
      const timeoutSummary =
        `executor child timed out after ${jobTimeoutMs}ms` +
        (pinned.timeoutMs !== undefined && pinned.timeoutMs > maxTimeoutMs
          ? ` (the job asked for ${pinned.timeoutMs}ms; the operator allows at most ${maxTimeoutMs}ms)`
          : "");
      // The newest session the executor reported saved while it ran (`ctx.keepSession`):
      // what a timed-out job keeps when the executor is killed before it reports one.
      let keptSessionRef: string | undefined;
      /**
       * A timed-out job, with what the executor still reported while it
       * stopped: its session (or the one it reported earlier) and the
       * evidence of its failed try. Never success: a late "ok" keeps its
       * session but not its evidence, which claims a result the job's wall
       * clock did not cover.
       */
      const timedOutResult = (late?: JobResult): JobResult => {
        const reported =
          late === undefined || late.summary === ""
            ? ""
            : late.status === "ok"
              ? `; the executor finished only after its wall clock ran out, which is not accepted: ${late.summary}`
              : `; while stopping, the executor reported: ${late.summary}`;
        const sessionRef = late?.sessionRef ?? keptSessionRef;
        return {
          ...failed(`${timeoutSummary}${reported}`),
          failureKind: "timeout",
          ...(sessionRef !== undefined ? { sessionRef } : {}),
          ...(late?.evidence !== undefined && late.status !== "ok" ? { evidence: late.evidence } : {}),
        };
      };
      // Everything the job starts, background shells in their own sessions included, ends when it settles.
      const containment = await openJobContainment(ctx.runId, { cgroupParent: await usableLaunchCgroup() });
      {
        const { [LAUNCH_CGROUP_ENV]: _launchCgroup, ...jobEnv } = launch.env;
        void _launchCgroup;
        launch = { ...launch, ...containment.wrap(launch.command, launch.args), env: { ...jobEnv, ...containment.env } };
      }
      return await new Promise<JobResult>((resolve) => {
        if (ctx.signal?.aborted) {
          void containment.end().then(() => resolve(failed("executor cancelled before start")));
          return;
        }
        const confinedLaunch = "infoFd" in launch;
        // The current start of the executor child. A confined launch whose sandbox setup failed on a host
        // mount that changed under it (the command never ran) is started again; see `start` below.
        let child!: ChildProcessWithoutNullStreams;
        let rl!: Interface;
        let attempt = 0;
        let retryTimer: NodeJS.Timeout | undefined;
        // bubblewrap's init is pid 1 of the sandbox and reaps what the worker leaves behind; the worker is its child.
        let sandboxInit: number | undefined;
        let stderr: string[] = [];
        let settled = false;
        let timedOut = false;
        let graceTimer: NodeJS.Timeout | undefined;
        const onAbort = () => finish(failed("executor cancelled: run stopped"));
        /** SIGTERM aborts the executor's signal, so it can stop processes it started in their own groups. */
        const signalWorker = () => {
          // bubblewrap does not forward signals, so a confined worker is signalled directly.
          try {
            const worker = sandboxInit !== undefined ? findSandboxWorker(sandboxInit, workerModule) : undefined;
            if (worker !== undefined) process.kill(worker, "SIGTERM");
            else child.kill("SIGTERM");
          } catch {
            child.kill("SIGTERM");
          }
        };
        const gone = () => child.exitCode !== null || child.signalCode !== null;
        /** `executing`: the executor may still be running, so it gets the stop grace to clean up. */
        const finish = (result: JobResult, executing = true) => {
          if (settled) return;
          settled = true;
          rl.close();
          clearTimeout(timer);
          clearTimeout(retryTimer);
          clearTimeout(graceTimer);
          ctx.signal?.removeEventListener("abort", onAbort);
          child.stdin.end();
          const settle = () => {
            void containment.end().then(() => resolve(redactCredentials(result, options.credentials)));
          };
          if (!executing || gone()) {
            child.kill("SIGKILL");
            // Killing the sandbox kills its whole pid namespace; settle only once it has gone.
            if (confinedLaunch && !gone()) {
              const cap = setTimeout(settle, stopGraceMs);
              child.once("exit", () => {
                clearTimeout(cap);
                settle();
              });
              return;
            }
            settle();
            return;
          }
          const kill = setTimeout(() => child.kill("SIGKILL"), stopGraceMs);
          child.once("exit", () => {
            clearTimeout(kill);
            settle();
          });
          signalWorker();
        };
        ctx.signal?.addEventListener("abort", onAbort, { once: true });

        // Out of time, the executor is stopped like a cancelled one, but keeps
        // the stop grace to report what it kept (a resumable agent session):
        // the job still settles as a timeout, whatever it reports.
        const timer = setTimeout(() => {
          if (settled) return;
          timedOut = true;
          graceTimer = setTimeout(() => finish(timedOutResult(), false), stopGraceMs);
          signalWorker();
        }, jobTimeoutMs);

        const send = (message: unknown) => {
          if (!settled) child.stdin.write(`${JSON.stringify(message)}\n`);
        };
        const children = ctx.children;
        const toolNames = new Set((pinned.tools ?? []).map((t) => t.name));

        const onLine = (line: string) => {
          // Lines buffered before the job settled must not start work after it.
          if (settled) return;
          let msg: {
            kind?: string;
            seq?: number;
            output?: unknown;
            message?: string;
            toolCallId?: unknown;
            tool?: unknown;
            input?: unknown;
          };
          try {
            msg = parseExecutorReply(line) as typeof msg;
          } catch (err) {
            finish(failed(err instanceof Error ? err.message : String(err)));
            return;
          }
          if ((msg.kind === "tool_call" || msg.kind === "model_call") && !(Number.isSafeInteger(msg.seq) && msg.seq! > 0)) {
            finish(failed(`executor sent ${msg.kind} without a positive integer seq`));
            return;
          }
          // Of a worker that has exited only what it reports still counts: a request it left must not start work nobody waits for.
          if ((msg.kind === "tool_call" || msg.kind === "model_call") && gone()) return;
          if (msg.kind === "tool_call") {
            const seq = msg.seq;
            const answer = (result: ToolCallResult) =>
              send({ kind: "tool_result", seq, result: redactCredentials(result, options.credentials) });
            if (timedOut) {
              answer({ status: "failed", summary: "the job ran out of time; no further tool calls are admitted" });
              return;
            }
            if (!children || typeof msg.toolCallId !== "string" || typeof msg.tool !== "string" || !toolNames.has(msg.tool)) {
              answer({ status: "failed", summary: `tool ${String(msg.tool)} is not admitted for this job` });
              return;
            }
            children
              .callTool({
                toolCallId: msg.toolCallId,
                tool: msg.tool,
                input: redactCredentials(msg.input, options.credentials),
              })
              .then(answer, (err: unknown) =>
                answer({ status: "failed", summary: err instanceof Error ? err.message : String(err) }),
              );
            return;
          }
          if (msg.kind === "model_call") {
            const seq = msg.seq;
            const grant = (granted: boolean, refusal?: ModelCallRefusal) =>
              send({ kind: "model_call_result", seq, granted, ...(!granted && refusal !== undefined ? { refusal } : {}) });
            if (!children) {
              grant(false);
              return;
            }
            if (timedOut) {
              grant(false, { cause: "fenced", detail: "the job ran out of time" });
              return;
            }
            // Why a reservation was refused travels with it: a lock timeout or a failed state write is
            // not a spent budget, and the executor must not report it as one.
            children.reserveModelCall().then(
              (granted) => grant(granted, granted ? undefined : children.modelCallRefusal?.()),
              (err: unknown) => grant(false, { cause: "unavailable", detail: err instanceof Error ? err.message : String(err) }),
            );
            return;
          }
          if (msg.kind === "session") {
            // Only a job the controller gave a session directory can name a continuable session.
            const ref = (msg as { sessionRef?: unknown }).sessionRef;
            if (ctx.session !== undefined && typeof ref === "string" && ref.length > 0 && ref.length <= MAX_SESSION_REF_CHARS) {
              keptSessionRef = ref;
            }
            return;
          }
          if (msg.kind === "ok") {
            const result = resultFromOutput(msg.output, ctx);
            finish(timedOut ? timedOutResult(result) : result, false);
            return;
          }
          if (timedOut) {
            finish(timedOutResult(), false);
            return;
          }
          finish(failed(msg.message ?? "executor child error"), msg.kind !== "error");
        };

        const req = {
          kind: "execute",
          id: pin.id,
          ...(pin.version !== undefined ? { version: pin.version } : {}),
          ...(pinned.effect !== undefined ? { effect: pinned.effect } : {}),
          input: pinned.input,
          ctx: executorCtx(pinned, ctx, jobTimeoutMs),
          ...(options.credentials !== undefined ? { credentials: options.credentials } : {}),
          ...(options.allowedEffects !== undefined
            ? { allowedEffects: [...options.allowedEffects] }
            : {}),
          ...(children !== undefined && pinned.tools !== undefined ? { tools: toolView(pinned) } : {}),
          ...(children !== undefined ? { usage: true } : {}),
        };
        const exited = (code: number | null) => {
          const restarts =
            attempt > 1
              ? ` (the sandbox was started ${attempt} times; the earlier starts failed in setup on a host mount that changed under them, before the executor ran)`
              : "";
          finish(timedOut ? timedOutResult() : failed(`executor child exited (code=${String(code)})${restarts}: ${stderr.join("")}`), false);
        };
        const start = () => {
          attempt += 1;
          sandboxInit = undefined;
          const ownStderr: string[] = [];
          stderr = ownStderr;
          const status = new BwrapStatus();
          const current = spawn(launch.command, launch.args, {
            stdio: confinedLaunch ? ["pipe", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
            cwd,
            env: launch.env,
          }) as ChildProcessWithoutNullStreams;
          child = current;
          if (confinedLaunch) {
            status.read(current.stdio[3] as NodeJS.ReadableStream | null, (pid) => {
              if (child === current) sandboxInit = pid;
            });
          }
          current.stderr.setEncoding("utf8");
          current.stderr.on("data", (c: string) => {
            ownStderr.push(c);
          });
          current.stdin.on("error", () => undefined);
          rl = createInterface({ input: current.stdout, crlfDelay: Infinity });
          rl.on("line", onLine);
          current.on("error", (err) => {
            finish(failed(`executor child spawn failed: ${err.message}`), false);
          });
          onceDrained(current, () => settled, (code, closed) => {
            // The executor's reply may have been the last thing read: it is the job's result, whatever the exit code.
            if (settled) return;
            // Whether the command ran is read from bubblewrap's status and standard error; a launch that did not close is not started again.
            const neverRan = confinedLaunch && code !== 0 && attempt < SANDBOX_SETUP_ATTEMPTS && closed && sandboxSetupHitTransientMount(ownStderr.join(""), status);
            if (!neverRan || timedOut || ctx.signal?.aborted) {
              exited(code);
              return;
            }
            retryTimer = setTimeout(() => {
              retryTimer = undefined;
              if (!settled && !timedOut) start();
            }, sandboxSetupBackoffMs(attempt));
          });
          send(req);
          // Without a controller port nothing more is sent; closing stdin lets the worker exit.
          if (children === undefined) current.stdin.end();
        };
        start();
      });
    },
  };
  // The built-in command executor runs a job's commands in containers when the job asks for it.
  return options.sandbox !== true && served.has(BUILTIN_COMMAND_EXECUTOR_ID) ? withDockerConfinement(runner, options.docker) : runner;
}

/** How long an exited worker's output may take to close before it is judged without the rest (a process it left behind may hold it open). */
const CLOSE_WAIT_MS = 2_000;

/**
 * Call `decide` once, after `child` exited and its output was read to the end. Node may report the exit before it has read what the
 * child wrote last, so deciding on `exit` alone can lose a reply that was sent. `closed`: false when the output did not close in time.
 * Nothing is waited for once `settled`: nobody reads the output any more, so it may not close.
 */
function onceDrained(child: ChildProcess, settled: () => boolean, decide: (code: number | null, closed: boolean) => void): void {
  child.once("exit", (code) => {
    if (settled()) return;
    const closed = () => {
      clearTimeout(cap);
      decide(code, true);
    };
    const cap = setTimeout(() => {
      child.removeListener("close", closed);
      decide(code, false);
    }, CLOSE_WAIT_MS);
    child.once("close", closed);
  });
}

/** Bound on a pre-admission check; it loads the module and runs only the schema. */
const CHECK_TIMEOUT_MS = 10_000;

/**
 * Ask a worker for the refusal its executor would give a job, without running
 * it. A check that cannot be made answers undefined: the executor still
 * enforces its schema when the job runs.
 */
async function checkInWorker(options: {
  args: string[];
  workerModule: string;
  entry: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  request: Record<string, unknown>;
}): Promise<string | undefined> {
  return await new Promise<string | undefined>((resolve) => {
    let settled = false;
    const child = spawn(process.execPath, [...options.args, options.workerModule, options.entry], {
      stdio: ["pipe", "pipe", "ignore"],
      cwd: options.cwd,
      env: options.env,
    });
    const done = (refusal: string | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rl.close();
      child.kill("SIGKILL");
      resolve(refusal);
    };
    const timer = setTimeout(() => done(undefined), options.timeoutMs);
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      let msg: Record<string, unknown> & { kind: string };
      try {
        msg = parseExecutorReply(line);
      } catch {
        done(undefined);
        return;
      }
      done(msg.kind === "checked" && typeof msg.refusal === "string" ? msg.refusal : undefined);
    });
    child.on("error", () => done(undefined));
    onceDrained(child, () => settled, () => done(undefined));
    child.stdin.on("error", () => undefined);
    child.stdin.end(`${JSON.stringify(options.request)}\n`);
  });
}

export interface DescribedExecutor {
  id: string;
  version?: string;
  effect: ExecutorEffect;
  /** Unvalidated: whatever the executor process declared. */
  inputShape?: unknown;
}

/**
 * Load an executor module in a worker process and list the executors it
 * defines, without running any. Used to check a repaired copy still serves
 * the pinned identities.
 */
export async function describeExecutorModule(options: {
  entryModule: string;
  sandbox?: boolean;
  workerModule?: string;
  timeoutMs?: number;
  /** The worker's environment. Default: the caller's, as for check and execute workers. */
  env?: NodeJS.ProcessEnv;
  /** Extra paths the sandboxed worker may read, e.g. a CA bundle. */
  readPaths?: string[];
}): Promise<DescribedExecutor[]> {
  const workerModule = options.workerModule ?? fileURLToPath(new URL("./executor-worker.js", import.meta.url));
  const entry = path.resolve(options.entryModule);
  if (options.sandbox === true) assertSandboxSupported();
  const args = options.sandbox === true ? sandboxNodeArgs([workerModule, entry], options.readPaths ?? []) : [];
  const child = spawn(process.execPath, [...args, workerModule, entry], {
    stdio: ["pipe", "pipe", "pipe"],
    cwd: path.dirname(entry),
    ...(options.env !== undefined ? { env: options.env } : {}),
  });
  const stderr: string[] = [];
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (c: string) => stderr.push(c));
  child.stdin.on("error", () => undefined);
  return await new Promise<DescribedExecutor[]>((resolve, reject) => {
    let answered = false;
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`describing ${entry} timed out`));
    }, options.timeoutMs ?? 10_000);
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      answered = true;
      let msg: { kind?: string; executors?: DescribedExecutor[]; message?: string };
      try {
        msg = parseExecutorReply(line) as typeof msg;
      } catch (err) {
        clearTimeout(timer);
        child.kill("SIGKILL");
        reject(err);
        return;
      }
      clearTimeout(timer);
      child.kill("SIGKILL");
      if (msg.kind === "described" && Array.isArray(msg.executors)) resolve(msg.executors);
      else reject(new Error(msg.message ?? `unexpected describe reply from ${entry}`));
    });
    onceDrained(child, () => answered, (code) => {
      clearTimeout(timer);
      reject(new Error(`executor module ${entry} exited (code=${String(code)}): ${stderr.join("").trim()}`));
    });
    child.stdin.end(`${JSON.stringify({ kind: "describe" })}\n`);
  });
}
