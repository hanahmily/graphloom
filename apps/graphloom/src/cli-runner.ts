// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import os from "node:os";
import path from "node:path";
import { BUILTIN_AGENT_EXECUTOR_ID, BUILTIN_DIAGNOSE_EXECUTOR_ID, pinJobExecutor, type JobSpec } from "@graphloom/sdk";
import { createBuiltinExecutorRunner, createTrustedInProcessRunner, type ExecutorDescriptor, type JobResult, type Runner } from "@graphloom/runner";
import { createDiagnoseExecutor } from "./diagnose.js";
import {
  CLAUDE_BIN_ENV,
  CLAUDE_CONFIG_DIR_ENV,
  CODEX_BIN_ENV,
  CODEX_HOME_ENV,
  CODING_AGENT_RUN_ID,
  claudeCodeHarnessModule,
  codexHarnessModule,
  codingAgentBinding,
  codingAgentExecutorPackage,
  piHarnessModule,
} from "@graphloom/executor-coding-agent";
import { commandBinding, commandExecutorPackage, type CommandBindingOptions } from "@graphloom/executor-command";
import { GITHUB_MAX_JOB_TIMEOUT_MS, githubBinding, githubExecutorPackage, githubApproveBinding, githubApproveExecutorPackage, githubCloseBinding, githubCloseExecutorPackage, githubMergeBinding, githubMergeExecutorPackage, githubReportBinding, githubReportExecutorPackage, githubPushBinding, githubPushExecutorPackage } from "@graphloom/executor-github";
import { HUB_MAINTENANCE_READ_EXECUTOR_IDS, HUB_MAINTENANCE_WRITE_EXECUTOR_IDS, hubMaintenanceBinding, hubMaintenanceExecutorPackage } from "@graphloom/executor-hub-maintenance";
import { enabledHarnesses, withoutLauncher, WRITING_HARNESSES, type HarnessName, type RunnerConfig } from "./runner-config.js";
import { appliedToolchainDirs } from "./toolchains.js";

const INSTALLED_HARNESSES: Record<HarnessName, string> = {
  "claude-code": claudeCodeHarnessModule,
  codex: codexHarnessModule,
  pi: piHarnessModule,
};

/**
 * Keep the controller's executor pin, tools, budget port and session unchanged.
 * Agent jobs run on the configured harness, or the one `input.harness` names;
 * command jobs and GitHub reads run in their own built-in executor processes.
 */
export function createCliRunner(
  config: RunnerConfig | undefined,
  env: NodeJS.ProcessEnv = process.env,
  /** Harness adapter modules to load instead of the installed ones (tests). */
  harnessModules: Partial<Record<HarnessName, string>> = {},
  /** Command executor module to load instead of the installed one (quick mode's stand-in; tests). */
  commandModule?: string,
  /**
   * The graph's own `environment.checks`/`.prepare` declarations, by id.
   * Quick mode (§3.2) never stubs these: not just the once-per-run preflight,
   * but every checkout's own re-preparation of them (`runInCheckout`, which
   * dispatches the identical id set under the *checkout job's own*
   * instruction — "RED check", "Candidate checks" — not a recognizable
   * environment-check one), so matching by instruction text alone misses it.
   * Matched by complete declaration (id and argv), not id alone: a graph's own
   * command job could otherwise reuse the environment's ids with different
   * argv and reach the real executor instead of quick mode's stub.
   */
  environmentCommands?: ReadonlyMap<string, readonly string[]>,
  /** GitHub executor module to load instead of the installed one (`--offline`'s stand-in; tests). */
  githubModule?: string,
  /**
   * Hub maintenance stand-in module (a rehearsal's, always): serves the package from the scenario's
   * recorded reads, touches no host, and needs no `hubMaintenance` grant (tests too).
   */
  hubMaintenanceModule?: string,
  /**
   * The run's toolchain directories (docs/design-toolchains.md), which confined jobs and agents read even under a
   * sandbox that hides the home directory. Their `PATH` and variables are the process environment's, set before this;
   * the default is what `applyToolchains` put there (a rehearsal's runners included).
   */
  toolchainDirs: readonly string[] = appliedToolchainDirs(),
): Runner {
  const fallback: Runner = {
    managed: {
      async check() { return undefined; },
      async drain() { return { drained: true, resources: [] }; },
    },
    async runJob(job, ctx) {
      return failure(
        ctx,
        config === undefined
          ? "CLI agent runner is not configured; set GRAPHLOOM_RUNNER_CONFIG or ~/.config/graphloom/runner.json with a harness and allowUnrestricted: true"
          : `CLI runner does not serve executor ${job.executor?.id ?? job.kind}${unservedHint(job.executor?.id, config)}`,
      );
    },
  };
  if (config === undefined) return fallback;
  if (config.allowUnrestricted !== true) throw new Error("CLI runner requires allowUnrestricted: true");
  // The push token reaches the push package through its binding alone: no other unrestricted package (the command
  // executor, which runs the repository's own checks, and the coding agents) inherits it from the environment, and the
  // push package inherits neither the read nor the write token.
  const pushTokenName = config.github?.pushTokenEnv;
  // The merge token likewise reaches the merge package alone.
  const mergeTokenName = config.github?.mergeTokenEnv;
  const approveTokenName = config.github?.approveTokenEnv;
  const closeTokenName = config.github?.closeTokenEnv;
  const reportTokenName = config.github?.reportTokenEnv;
  const notPush = [pushTokenName, mergeTokenName, approveTokenName, closeTokenName, reportTokenName].filter((n): n is string => n !== undefined);
  const notOthers = [config.github?.tokenEnv, config.github?.writeTokenEnv, "GITHUB_TOKEN", "GH_TOKEN"].filter((n): n is string => n !== undefined && !notPush.includes(n));
  const sharedCaches = sharedCachesOf(config, env);
  // The host sockets bwrap-confined jobs and agents may still reach; none unless the operator listed them.
  const hostSocketOptions = {
    ...(config.confinement?.exposeHostSockets !== undefined ? { exposeHostSockets: config.confinement.exposeHostSockets } : {}),
    ...(toolchainDirs.length > 0 ? { toolchainDirs } : {}),
    ...(sharedCaches !== undefined ? { sharedCaches } : {}),
    ...(config.confinement?.goMemoryLimit !== undefined ? { goMemoryLimit: config.confinement.goMemoryLimit } : {}),
  };
  const agents = new Map<HarnessName, Runner>(
    enabledHarnesses(config).map((harness) => [
      harness,
      createBuiltinExecutorRunner({
        managedProcessOnly: true,
        ...hostSocketOptions,
        packages: [{
          withoutEnv: notPush,
          manifest: {
            ...codingAgentExecutorPackage,
            entryModule: path.join(path.dirname(codingAgentExecutorPackage.entryModule), "legacy-executors.js"),
            executorIds: [CODING_AGENT_RUN_ID, BUILTIN_AGENT_EXECUTOR_ID],
          },
          ...codingAgentBinding({
            harness: harnessModules[harness] ?? INSTALLED_HARNESSES[harness],
            ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
            ...(config.maxTimeoutMs !== undefined ? { maxTimeoutMs: config.maxTimeoutMs } : {}),
            // Default watchdogs are fitted inside each job's own wall clock by the harness.
            ...(harness === "claude-code" ? { claude: withoutLauncher({ ...config.claude }) } : {}),
            ...(harness === "codex" ? { codex: withoutLauncher({ ...config.codex }) } : {}),
            ...(config.pi !== undefined ? { pi: config.pi } : {}),
          }),
        }],
        fallback,
      }),
    ]),
  );
  const tokenEnv = config.github?.tokenEnv;
  // A set `writeTokenEnv` is the operator's grant of writes: its token is the one the executors get, and the write executors are allowed.
  const writeToken = config.github?.writeTokenEnv !== undefined ? env[config.github.writeTokenEnv] : undefined;
  const allowWrites = writeToken !== undefined && writeToken !== "";
  const token = allowWrites ? writeToken : tokenEnv !== undefined ? env[tokenEnv] : undefined;
  const githubPackages = config.github !== undefined
    ? [{
        // The real package is sandboxed (read-only closure, no writes); the
        // --offline stand-in is shipped code, not plugin-authored, that
        // writes nothing but its own cursor sidecars beside the scenario
        // file (packages/sdk/src/rehearsal-client.ts) — the same trust and
        // isolation already given to the command and coding-agent stand-ins,
        // and the only way it can read the scenario file at all (a sandbox
        // has no path to grant an arbitrary rehearsal scratch directory).
        manifest: githubModule !== undefined
          ? { ...githubExecutorPackage, entryModule: githubModule, isolation: "unrestricted" as const }
          : githubExecutorPackage,
        ...githubBinding({
          maxTimeoutMs: GITHUB_MAX_JOB_TIMEOUT_MS,
          ...(token !== undefined && token !== "" ? { token } : {}),
          ...(allowWrites ? { allowWrites: true } : {}),
          ...(config.github.baseUrl !== undefined ? { baseUrl: config.github.baseUrl } : {}),
        }),
        ...(githubModule !== undefined ? { allowUnrestricted: true as const } : {}),
      }]
    : [];
  // The push package (`graphloom.github/push-branch`, `graphloom.github/update-pull-branch`) runs git, so it is unrestricted and its own package. It is served
  // whenever GitHub is, so a graph sees it in the run view; only `pushTokenEnv`'s token grants its write effect, and that
  // token reaches this package alone (never the read/write token, and the push token never reaches the main package).
  const pushToken = config.github?.pushTokenEnv !== undefined ? env[config.github.pushTokenEnv] : undefined;
  const githubPushPackages = config.github !== undefined
    ? [{
        manifest: githubModule !== undefined ? { ...githubPushExecutorPackage, entryModule: githubModule } : githubPushExecutorPackage,
        withoutEnv: [...notOthers, ...notPush],
        ...githubPushBinding({
          // A rehearsal's stand-in is bound as the real package would be; its push-branch fails without writing.
          ...(pushToken !== undefined && pushToken !== "" ? { token: pushToken } : {}),
          ...(config.github.baseUrl !== undefined ? { baseUrl: config.github.baseUrl } : {}),
        }),
      }]
    : [];
  // The merge package (`graphloom.github/merge-pull-request`, a squash merge, and `graphloom.github/enqueue-pull-request`, the
  // merge queue) is its own package on its own token, which reaches no other package; it is served whenever GitHub is, and only `mergeTokenEnv`'s token grants its write effect.
  const mergeToken = config.github?.mergeTokenEnv !== undefined ? env[config.github.mergeTokenEnv] : undefined;
  const githubMergePackages = config.github !== undefined
    ? [{
        manifest: githubModule !== undefined ? { ...githubMergeExecutorPackage, entryModule: githubModule } : githubMergeExecutorPackage,
        withoutEnv: [...notOthers, ...notPush],
        ...githubMergeBinding({
          ...(mergeToken !== undefined && mergeToken !== "" ? { token: mergeToken } : {}),
          ...(config.github.baseUrl !== undefined ? { baseUrl: config.github.baseUrl } : {}),
        }),
      }]
    : [];
  // The approve package (`graphloom.github/approve-pull`, the automatic re-approval of §14.6) is likewise its own package on its own
  // token, and only `approveTokenEnv`'s token grants its write effect.
  const approveToken = config.github?.approveTokenEnv !== undefined ? env[config.github.approveTokenEnv] : undefined;
  const githubApprovePackages = config.github !== undefined
    ? [{
        manifest: githubModule !== undefined ? { ...githubApproveExecutorPackage, entryModule: githubModule } : githubApproveExecutorPackage,
        withoutEnv: [...notOthers, ...notPush],
        ...githubApproveBinding({
          ...(approveToken !== undefined && approveToken !== "" ? { token: approveToken } : {}),
          ...(config.github.baseUrl !== undefined ? { baseUrl: config.github.baseUrl } : {}),
        }),
      }]
    : [];
  // The close package (`graphloom.github/close-pull`, the intake review closing a pull request the maintainer judged invalid) is
  // likewise its own package on its own token, and only `closeTokenEnv`'s token grants its write effect.
  const closeToken = config.github?.closeTokenEnv !== undefined ? env[config.github.closeTokenEnv] : undefined;
  const githubClosePackages = config.github !== undefined
    ? [{
        manifest: githubModule !== undefined ? { ...githubCloseExecutorPackage, entryModule: githubModule } : githubCloseExecutorPackage,
        withoutEnv: [...notOthers, ...notPush],
        ...githubCloseBinding({
          ...(closeToken !== undefined && closeToken !== "" ? { token: closeToken } : {}),
          ...(config.github.baseUrl !== undefined ? { baseUrl: config.github.baseUrl } : {}),
        }),
      }]
    : [];
  // The report package (`graphloom.github/publish-report`, one commit of report pages to a Pages repository) is likewise its own
  // package on its own token, and only `reportTokenEnv`'s token grants its write effect.
  const reportToken = config.github?.reportTokenEnv !== undefined ? env[config.github.reportTokenEnv] : undefined;
  const githubReportPackages = config.github !== undefined
    ? [{
        manifest: githubModule !== undefined ? { ...githubReportExecutorPackage, entryModule: githubModule } : githubReportExecutorPackage,
        withoutEnv: [...notOthers, ...notPush],
        ...githubReportBinding({
          ...(reportToken !== undefined && reportToken !== "" ? { token: reportToken } : {}),
          ...(config.github.baseUrl !== undefined ? { baseUrl: config.github.baseUrl } : {}),
        }),
      }]
    : [];
  // The hub maintenance package reaches the host's Docker and the hub's socket, so it runs unrestricted
  // and is built into the runner ONLY on the operator's grant (`hubMaintenance.allowUnrestricted`): the
  // builtin runner refuses an unrestricted package without consent at build time, and without the grant
  // its ids are simply unserved (a job for one fails, and its message names `hubMaintenance.allowUnrestricted` in the runner config).
  // Its write executors (hub-archive, hub-purge, docker-remove) are a second grant, `hubMaintenance.allowWrites`:
  // without it their ids are not served either (the message names `hubMaintenance.allowWrites`) and the binding
  // grants the read effect alone. A rehearsal's stand-in is shipped code that only reads the scenario file, so it
  // needs no grant and serves every id.
  const hubMaintenance = config.hubMaintenance;
  const hubMaintenanceWrites = hubMaintenanceModule !== undefined || hubMaintenance?.allowWrites === true;
  const hubMaintenancePackages =
    hubMaintenanceModule !== undefined || hubMaintenance?.allowUnrestricted === true
      ? [{
          manifest: {
            ...hubMaintenanceExecutorPackage,
            ...(hubMaintenanceModule !== undefined ? { entryModule: hubMaintenanceModule } : {}),
            executorIds: hubMaintenanceWrites ? [...HUB_MAINTENANCE_READ_EXECUTOR_IDS, ...HUB_MAINTENANCE_WRITE_EXECUTOR_IDS] : [...HUB_MAINTENANCE_READ_EXECUTOR_IDS],
          },
          ...hubMaintenanceBinding({
            ...(hubMaintenanceWrites ? { allowWrites: true } : {}),
            ...(hubMaintenance?.timeoutMs !== undefined ? { timeoutMs: hubMaintenance.timeoutMs } : {}),
          }),
        }]
      : [];
  // The operator's ceiling on docker-confined containers, which run outside the hub's launch cgroup.
  const dockerOptions = {
    ...(config.docker?.maxMemory !== undefined ? { docker: { maxMemory: config.docker.maxMemory } } : {}),
    ...hostSocketOptions,
  };
  const commandPackage = (module: string) => ({
    withoutEnv: notPush,
    manifest: { ...commandExecutorPackage, entryModule: module },
    ...commandBinding(commandOptions(config)),
  });
  const others =
    commandModule === undefined
      ? createBuiltinExecutorRunner({ managedProcessOnly: true, ...dockerOptions, packages: [commandPackage(commandExecutorPackage.entryModule), ...githubPackages, ...githubPushPackages, ...githubMergePackages, ...githubApprovePackages, ...githubClosePackages, ...githubReportPackages, ...hubMaintenancePackages], fallback })
      : routeEnvironmentChecks(
          createBuiltinExecutorRunner({ managedProcessOnly: true, ...dockerOptions, packages: [commandPackage(commandExecutorPackage.entryModule), ...githubPackages, ...githubPushPackages, ...githubMergePackages, ...githubApprovePackages, ...githubClosePackages, ...githubReportPackages, ...hubMaintenancePackages], fallback }),
          createBuiltinExecutorRunner({ managedProcessOnly: true, ...dockerOptions, packages: [commandPackage(commandModule), ...githubPackages, ...githubPushPackages, ...githubMergePackages, ...githubApprovePackages, ...githubClosePackages, ...githubReportPackages, ...hubMaintenancePackages], fallback }),
          environmentCommands ?? new Map(),
        );
  // The read-only diagnostic executor is GraphLoom's own fixed allowlist, run in this process where Docker is
  // reachable (docs/design-typescript-core.md §6): served for real runs unless the operator turned it off; a
  // rehearsal's stand-ins (a command module given) never reach the host.
  const diagnosed =
    commandModule === undefined && config.diagnose?.enabled !== false
      ? createTrustedInProcessRunner({ executors: [createDiagnoseExecutor()], builtin: true, fallback: others })
      : others;
  const defaultAgent = agents.get(config.harness)!;
  /** The runner a job goes to and the job as its executor sees it, or why no runner serves it. */
  const route = (job: JobSpec): { runner: Runner; job: JobSpec } | { refusal: string } => {
    const pinned = pinJobExecutor(job);
    const id = pinned.executor!.id;
    if (id === BUILTIN_DIAGNOSE_EXECUTOR_ID) return { runner: diagnosed, job: pinned };
    if (id !== BUILTIN_AGENT_EXECUTOR_ID && id !== CODING_AGENT_RUN_ID) return { runner: others, job: pinned };
    const legacy = id === BUILTIN_AGENT_EXECUTOR_ID;
    // The schema a plugin's resultSchema names (if any) reaches the
    // executor through ctx.resultContract, resolved by the controller from
    // the run's own declared contracts; this runner forwards only the
    // harness choice and the assignment text.
    const { harness: chosen, ...input } = legacy ? { assignment: pinned.instruction } : (object(pinned.input) ?? {});
    const agent = chosen === undefined ? defaultAgent : agents.get(chosen as HarnessName);
    if (agent === undefined) {
      return { refusal: `agent job asks for harness ${JSON.stringify(chosen)}, which the runner config does not enable (harnesses: ${[...agents.keys()].join(", ")})` };
    }
    // A harness that runs read-only jobs only (Codex) would refuse a writing job when its session opens; refused here
    // instead, before the job is admitted, so a supervisor's dispatch is corrected in its turn.
    const harnessName = (chosen ?? config.harness) as HarnessName;
    if (job.readOnly !== true && !WRITING_HARNESSES.includes(harnessName)) {
      const writers = WRITING_HARNESSES.filter((h) => agents.has(h));
      return { refusal: `agent job runs on harness ${harnessName}, which runs read-only jobs only, but the job is not readOnly: set readOnly true for a job that changes nothing${writers.length > 0 ? `, or name a harness that writes (${writers.join(", ")})` : ""}` };
    }
    // stageId/purpose travel only as far as the job's own identity for B3's
    // provenance check (docs/design-graph-rehearsal.md §4.1, §4.7); a
    // plugin never declares either itself, and the legacy executor has no
    // use for them.
    const finalInput = legacy ? input : { ...input, stageId: job.stageId, purpose: job.purpose };
    return { runner: agent, job: { ...pinned, input: finalInput } };
  };
  return {
    managed: combinedManaged([...agents.values(), others]),
    ...(config.maxConcurrentAgentJobs !== undefined ? { maxConcurrentJobs: config.maxConcurrentAgentJobs } : {}),
    async describeExecutors() {
      // The shape shown for the coding agent is what a job's input must carry; route() takes
      // the harness choice out of it before the executor sees it, so it is added here.
      const withHarness = (d: ExecutorDescriptor): ExecutorDescriptor => {
        const schema = d.inputShape?.schema;
        const properties = schema?.["properties"];
        if (d.id !== CODING_AGENT_RUN_ID || d.inputShape === undefined || schema === undefined || properties === null || typeof properties !== "object") return d;
        const harness = { type: "string", enum: [...agents.keys()], description: `Optional; default ${config.harness}.` };
        return { ...d, inputShape: { ...d.inputShape, schema: { ...schema, properties: { ...properties, harness } } } };
      };
      return [...(await defaultAgent.describeExecutors!()).map(withHarness), ...(await diagnosed.describeExecutors!())];
    },
    // The same routing and input shaping runJob applies, so the executor checks
    // exactly the input it would be given.
    async checkJob(job, ctx) {
      const routed = route(job);
      return "refusal" in routed ? routed.refusal : routed.runner.checkJob?.(routed.job, ctx);
    },
    async runJob(job, ctx) {
      const routed = route(job);
      return "refusal" in routed ? failure(ctx, routed.refusal) : routed.runner.runJob(routed.job, ctx);
    },
    // What a stopped controller left (a docker confinement's containers) is removed by whichever runner owns it.
    async releaseRun(runId) {
      await Promise.all([...agents.values(), others].map((runner) => runner.releaseRun?.(runId)));
    },
  };
}

/** What to add to "does not serve executor X" so the operator knows which runner-config grant is missing. */
function unservedHint(id: string | undefined, config: RunnerConfig): string {
  if (id === BUILTIN_DIAGNOSE_EXECUTOR_ID) {
    return config.diagnose?.enabled === false ? ": the runner config turns it off (diagnose.enabled is false)" : ": a rehearsal's stand-ins never reach the host";
  }
  if (id === undefined || !id.startsWith("graphloom.hub-maintenance/")) return "";
  // The write ids need the read grant first, then their own.
  if ((HUB_MAINTENANCE_WRITE_EXECUTOR_IDS as readonly string[]).includes(id) && config.hubMaintenance?.allowUnrestricted === true) {
    return ": set hubMaintenance.allowWrites to true in the runner config to serve the hub maintenance write executors (hub-archive, hub-purge, docker-remove)";
  }
  return ": set hubMaintenance.allowUnrestricted to true in the runner config to serve the hub maintenance executors";
}

function failure(ctx: { runId: string; operationId: string; generation: number }, summary: string): JobResult {
  return { status: "failed", summary, runId: ctx.runId, operationId: ctx.operationId, generation: ctx.generation };
}

/**
 * A command job dispatches only the environment's own declared checks and
 * preparation in two places (packages/controller/src/{environment,checkout}.ts):
 * the once-per-run preflight (`checkEnvironment`), and every checkout's own
 * re-preparation of them in its own directory (`runInCheckout`, which
 * dispatches the identical id set under the *checkout job's own* instruction
 * — "RED check", "Candidate checks" — not a recognizable one). Neither case
 * is visible to an executor itself (the protocol hands it only `input`+
 * context, never `instruction`/`purpose`/`stageId`), so the router — which
 * does see the full job — tells them apart by matching the exact declarations
 * instead: only the environment's own checks and prepare commands are ever
 * dispatched together, on their own, with no graph command mixed in. Id
 * alone is not enough: a graph's own command job could reuse the
 * environment's ids with different argv and reach the real executor instead
 * of quick mode's stub, so argv must match too.
 */
export function isEnvironmentDispatch(job: { input?: unknown }, environmentCommands: ReadonlyMap<string, readonly string[]>): boolean {
  const commands = (job.input as { commands?: Array<{ id?: unknown; argv?: unknown }> } | undefined)?.commands;
  if (!Array.isArray(commands) || commands.length === 0 || commands.length !== environmentCommands.size) return false;
  return commands.every((c) => {
    const argv = c.argv;
    if (typeof c.id !== "string" || !Array.isArray(argv)) return false;
    const declared = environmentCommands.get(c.id);
    return declared !== undefined && declared.length === argv.length && declared.every((arg, i) => arg === argv[i]);
  });
}

/** Routes a job dispatching exactly the environment's own declared commands to `real`; everything else to `standIn`. */
function routeEnvironmentChecks(real: Runner, standIn: Runner, environmentCommands: ReadonlyMap<string, readonly string[]>): Runner {
  return {
    managed: combinedManaged([real, standIn]),
    async describeExecutors() {
      return standIn.describeExecutors!();
    },
    async runJob(job, ctx) {
      return (isEnvironmentDispatch(job, environmentCommands) ? real : standIn).runJob(job, ctx);
    },
    async checkJob(job, ctx) {
      return (isEnvironmentDispatch(job, environmentCommands) ? real : standIn).checkJob?.(job, ctx);
    },
    async releaseRun(runId) {
      await Promise.all([real.releaseRun?.(runId), standIn.releaseRun?.(runId)]);
    },
  };
}

/** Every routed executor must explicitly account for execution outside its process tree. */
function combinedManaged(runners: Runner[]): NonNullable<Runner["managed"]> {
  return {
    async check(stateDir) {
      for (const runner of runners) {
        if (runner.managed === undefined) return "a routed executor has no managed cleanup contract";
        const problem = await runner.managed.check(stateDir);
        if (problem !== undefined) return problem;
      }
      return undefined;
    },
    async drain(runId, stateDir) {
      const results = await Promise.all(runners.map(async (runner) => runner.managed === undefined
        ? { drained: false, resources: ["a routed executor has no managed cleanup contract"] }
        : runner.managed.drain(runId, stateDir)));
      return { drained: results.every((result) => result.drained), resources: [...new Set(results.flatMap((result) => result.resources))] };
    },
  };
}

/**
 * Command job settings. Commands see the command and login directory each
 * enabled harness is configured with, so an environment check finds the agent
 * its jobs will run on.
 */
export function commandOptions(config: RunnerConfig): CommandBindingOptions {
  const harnesses = enabledHarnesses(config);
  const env: Record<string, string> = {};
  if (harnesses.includes("claude-code")) {
    if (config.claude?.command !== undefined) env[CLAUDE_BIN_ENV] = config.claude.command;
    if (config.claude?.configDir !== undefined) env[CLAUDE_CONFIG_DIR_ENV] = config.claude.configDir;
  }
  if (harnesses.includes("codex")) {
    if (config.codex?.command !== undefined) env[CODEX_BIN_ENV] = config.codex.command;
    if (config.codex?.codexHome !== undefined) env[CODEX_HOME_ENV] = config.codex.codexHome;
  }
  return {
    ...(config.command?.timeoutMs !== undefined ? { timeoutMs: config.command.timeoutMs } : {}),
    ...(Object.keys(env).length > 0 ? { env } : {}),
  };
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/**
 * Where the confined jobs of one repository share Go's build and module caches and golangci-lint's cache
 * (docs/design-typescript-core.md, shared build caches): on unless `confinement.sharedCaches` is `false`, in
 * `confinement.sharedCaches.dir`, else beside the hub's runs (`$GRAPHLOOM_HUB_STATE/caches`, so on the volume
 * that holds them), else `$XDG_STATE_HOME/graphloom/caches`.
 */
export function sharedCachesOf(config: RunnerConfig, env: NodeJS.ProcessEnv): { dir: string } | undefined {
  const setting = config.confinement?.sharedCaches;
  if (setting === false) return undefined;
  const home = env.HOME ?? os.homedir();
  if (setting?.dir !== undefined) return { dir: setting.dir.startsWith("~/") ? path.join(home, setting.dir.slice(2)) : setting.dir };
  if (env.GRAPHLOOM_HUB_STATE) return { dir: path.join(path.resolve(env.GRAPHLOOM_HUB_STATE), "caches") };
  return { dir: path.join(env.XDG_STATE_HOME || path.join(home, ".local", "state"), "graphloom", "caches") };
}
