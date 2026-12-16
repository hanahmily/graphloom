// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * `graphloom check` (L0), `graphloom rehearse` (L1), `graphloom replay` (L2)
 * and `graphloom probe` (L3), per docs/design-graph-rehearsal.md. All four
 * read a real task.yaml and a real plugin bundle; `rehearse` and `probe` run
 * the real controller (or the real CLI runner directly) end to end.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  applyGraphDefaultBudgets,
  checkB3,
  defaultRecoveryReserve,
  classifyAgentResult,
  createController,
  createPrivateRepository,
  declaredToolchains,
  sanitizedPluginEnv,
  evaluateRehearsal,
  PRIVATE_REPOSITORY_COMMIT,
  readTaskIntake,
  gitWithCheckoutUmask,
  isClaimStale,
  loadRunState,
  readOwnerClaim,
  producerOf,
  replayRun,
  resolveBundleEntry,
  resolveBundleEntryFromManifest,
  resolveBundleRehearsalEntry,
  resolveStateDir,
  taskConfigValue,
  type ApprovalRequest,
  type BoundaryResult,
  type ContractOutcome,
  type DurableRunState,
  type InstallRecord,
  type IntakePin,
  type TaskIntakeRead,
  type ManagedRunGrant,
  type RehearsalReport,
  type ReplayReport,
  type RunReport,
  type UpgradeRequest,
  hydrateEvidence,
  livePath,
  nodeAccepted,
  runTopology,
} from "@graphloom/controller";
import { createChildPluginHost } from "@graphloom/plugin-host";
import { createScriptedSupervisor, scriptedDecisionsConsumed, SUPERVISOR_HARNESS_NAMES, type SupervisorEpisodeRecord } from "@graphloom/supervisor";
import { loadSupervisorConfig, parseSupervisorConfig, resolveSupervisorSelection, supervisorSelectionOutcome } from "./supervisor-config.js";
import {
  BASE_COMMIT_ENV,
  checkContract,
  isSupervisorOnly,
  PLUGIN_ROOT_ENV,
  readCallLog,
  readUnverifiedReads,
  REHEARSAL_ADVERSARIAL_ENV,
  REHEARSAL_GITHUB_TOKEN_ENV,
  REHEARSAL_RUN_ID_PREFIX,
  rehearsalBranchScope,
  successors,
  REHEARSAL_SYNTHESIZED_ENV,
  unsupportedSchemaKeywords,
  validateResultShape,
  type ContractCheck,
  type EvidenceRecord,
  type GraphDefinition,
  type GraphRehearsal,
  type GraphDecision,
  type JobSpec,
  type ReferenceSet,
  type RecordedCall,
  type RehearsalCommandResult,
  type RehearsalExpectation,
  type RehearsalAnswer,
  type RehearsalReply,
  type RehearsalScenario,
} from "@graphloom/sdk";
import { continueRehearsalScenario, matchRehearsalAnswer, RequestRefusedError, restartReplies, type RunBase } from "@graphloom/sdk";
import {
  claudeRehearsalStandIn,
  CODING_AGENT_RUN_ID,
  codexRehearsalStandIn,
  writeStandInLauncher,
  piRehearsalModule,
  readRecordedAssignment,
  REHEARSAL_HOME_ENV,
  REHEARSAL_SCENARIO_ENV,
} from "@graphloom/executor-coding-agent";
import { commandRehearsalModule } from "@graphloom/executor-command";
import { GITHUB_API_URL_ENV, githubRehearsalModule } from "@graphloom/executor-github";
import { hubMaintenanceRehearsalModule } from "@graphloom/executor-hub-maintenance";
import type { Runner } from "@graphloom/runner";
import { probeHarnessCapabilities, type CapabilityProbeResult } from "./capability-probe.js";
import { createCliRunner } from "./cli-runner.js";
import { applyRehearsalToolchains, describePins, describeSource, resolveDeclaredToolchains, toolchainEnvironment, type ToolchainRepository, type ToolchainResolution } from "./toolchains.js";
import { loadRunnerConfig, requireRunnerConfig } from "./runner-config.js";
import type { RunnerConfig } from "./runner-config.js";

const execFileAsync = promisify(execFile);

/** Default rehearsal budgets (§3.2): small enough that a non-converging graph surfaces in seconds, not minutes. */
const DEFAULT_REHEARSAL_BUDGETS = { agentInvocations: 24, jobs: 64, decisions: 256, corrections: 4 };

/**
 * The budgets a rehearsal's generated task names: the defaults above, the
 * scenario's own over them, and a `recoveryReserve` that fits the
 * rehearsal's own agent allowance when the scenario sets none. Without it
 * the run would inherit the reserve a graph declares for live runs (such as
 * 90 of 1,800) and the final check would refuse 24 calls with a reserve of
 * 90 before anything ran. The reserve follows the controller's own rule,
 * kept below the allowance; an explicit scenario reserve is used as is.
 */
export function rehearsalBudgets(scenarioBudgets?: RehearsalScenario["budgets"]): Record<string, number> {
  const budgets: Record<string, number> = { ...DEFAULT_REHEARSAL_BUDGETS, ...scenarioBudgets };
  if (budgets.recoveryReserve === undefined) {
    const allowance = budgets.agentInvocations!;
    const reserve = Math.min(defaultRecoveryReserve(allowance), allowance - 1);
    if (reserve >= 1) budgets.recoveryReserve = reserve;
  }
  return budgets;
}
/**
 * §3.4: a probe spends at most this many real provider calls. Not "one
 * assignment in, one result out, plus a little correction room" for every
 * contract: a tool-heavy assignment (a code review running open-code-review's
 * own multi-step delegation workflow, each round trip its own reservation)
 * needs several just to finish reading the change, before it can answer at
 * all. Found live: a real Codex probe of the former banyandb-fix graph's
 * code-review-v2 was terminated mid-workflow at the old bound of 3, never producing a result.
 */
const MAX_PROBE_MODEL_CALLS = 10;
/**
 * A rehearsal enables the GitHub executor unconditionally, same as the three
 * coding harnesses: a graph that never dispatches to it pays nothing, and one
 * that does (its token here, never a real one) needs no separate opt-in. A
 * real GitHub base URL still answers unless the caller also points
 * GRAPHLOOM_GITHUB_API_URL at a fake one.
 */
export { REHEARSAL_GITHUB_TOKEN_ENV };

export interface CheckReport {
  ok: boolean;
  problems: string[];
  definition?: GraphDefinition;
  rehearsal?: GraphRehearsal;
  /** B2 (§3.1): each enabled spawned-CLI harness's own --help names every flag its adapter passes it. */
  capabilities?: CapabilityProbeResult;
  /** The gate in `run` (§3.5): each environment check's own stdout, fingerprint input — a changed tool version re-rehearses. */
  environmentOutputs: Record<string, string>;
  /** The supervisor selection `run` would make here (design-supervisor-harnesses.md §7.3). */
  supervisor: SupervisorCheck;
  /**
   * What each declared toolchain resolves to now (docs/design-toolchains.md), one line each: a `from:<file>` one names
   * the version it read and the commit (`go 1.27.5 from go.mod at 0123456789ab (/home/me/go1.27.5)`). Absent when none is declared.
   */
  toolchains?: string[];
}

/**
 * `check`'s supervisor report: the harness `run` would pin from the
 * operator's supervisor config and the plugin's `GraphDefinition.supervisor`
 * (no `--supervisor`), or why there is none, or why `run` would refuse.
 */
export interface SupervisorCheck {
  status: "selected" | "none" | "refused";
  harness?: string;
  source?: string;
  reason: string;
  /** Things `run` tolerates but the operator should see, such as an unconfigured model hint. */
  warnings: string[];
}

/** The supervisor selection for `check`, through the same resolution `run` uses; a refusal is the run's. */
export async function checkSupervisorSelection(definition: GraphDefinition, env: NodeJS.ProcessEnv = process.env): Promise<SupervisorCheck> {
  let config: Awaited<ReturnType<typeof loadSupervisorConfig>>;
  try {
    config = await loadSupervisorConfig(env);
  } catch (err) {
    return { status: "refused", reason: err instanceof Error ? err.message : String(err), warnings: [] };
  }
  const preference = definition.supervisor;
  if (config === undefined) {
    return {
      status: "none",
      reason: `no operator supervisor config, so the run has no automatic recovery${preference !== undefined ? ` (the plugin prefers ${preference.harnesses.join(", ")})` : ""}`,
      warnings: [],
    };
  }
  try {
    const outcome = await supervisorSelectionOutcome(config, preference !== undefined ? { preference } : {});
    if (outcome.selection === undefined) return { status: "none", reason: `${outcome.none ?? "no enabled harness is available"}, so the run has no automatic recovery`, warnings: outcome.warnings };
    const { harness, source, reason } = outcome.selection;
    return { status: "selected", harness, source, reason, warnings: outcome.warnings };
  } catch (err) {
    return { status: "refused", reason: err instanceof Error ? err.message : String(err), warnings: [] };
  }
}

/**
 * A rehearsal's stand-in operator: every supervisor harness enabled in the
 * built-in order and available, so the plugin's own preference decides, and
 * a scripted supervisor answers for whichever harness it picks.
 */
const REHEARSAL_SUPERVISOR_CONFIG = parseSupervisorConfig({ harnesses: [...SUPERVISOR_HARNESS_NAMES], pi: {}, claude: {}, codex: {} }, "the rehearsal's stand-in supervisor config");

/** The task's pinned config for a plugin host, so check, rehearse and replay describe the same graph a run would. */
function configOption(intake: Pick<DurableRunState["intake"], "config">): { config?: unknown } {
  const config = taskConfigValue(intake);
  return config !== undefined ? { config } : {};
}

async function describeBundle(intake: Pick<IntakePin, "bundle" | "config">): Promise<GraphDefinition> {
  const host = await createChildPluginHost({
    entryModule: resolveBundleEntry(intake),
    activeVersion: `${intake.bundle.graphId}@${intake.bundle.version}`,
    generation: 1,
    cwd: intake.bundle.bundlePath,
    // The environment the run's own plugin host gets: no credential reaches bundle code (`run` describes before intake).
    env: sanitizedPluginEnv(intake.bundle.bundlePath),
    ...configOption(intake),
  });
  try {
    const result = await host.describe({ runId: "check", operationId: `op-${randomUUID().slice(0, 8)}`, expectedStateRevision: 0 });
    if (!result.ok) {
      throw new Error(`plugin describe() failed: ${JSON.stringify(result.observation)}`);
    }
    return result.value;
  } finally {
    await host.close();
  }
}

/**
 * A bundle's rehearsal entry is the same untrusted bundle code as its graph
 * entry, so it loads inside the same isolated child host `describeBundle`
 * uses for `createGraph`/`describe()` — never a bare `import()` into this
 * CLI process, which would run arbitrary bundle code with the CLI's own
 * full environment and filesystem access.
 */
async function loadRehearsal(intake: Pick<IntakePin, "bundle" | "config">): Promise<GraphRehearsal | undefined> {
  const entry = resolveBundleRehearsalEntry(intake);
  if (entry === undefined) return undefined;
  const host = await createChildPluginHost({
    entryModule: resolveBundleEntry(intake),
    activeVersion: `${intake.bundle.graphId}@${intake.bundle.version}`,
    generation: 1,
    cwd: intake.bundle.bundlePath,
    env: sanitizedPluginEnv(intake.bundle.bundlePath),
    ...configOption(intake),
  });
  try {
    const result = await host.rehearsal!({ runId: "check", operationId: `op-${randomUUID().slice(0, 8)}`, expectedStateRevision: 0 }, entry);
    if (!result.ok) {
      throw new Error(`rehearsal entry failed: ${JSON.stringify(result.observation)}`);
    }
    if (result.value === undefined) {
      throw new Error(`${entry} does not export \`rehearsal\``);
    }
    return result.value;
  } finally {
    await host.close();
  }
}

/**
 * A scenario reply, staged as the one piece of evidence a real dispatch for
 * `contractName` would have left behind (classifyAgentResult, the same
 * function a real run's recordJobEvidence calls) — a synthetic ref and a
 * best-effort producer, since L0 has no real dispatch to read one from:
 * `advance()`'s own choice of purpose/readOnly for this contract is plugin
 * code (§3.1), not something a static check can see, so a review-kind
 * contract is assumed read-only review and anything else a work dispatch.
 */
function syntheticEvidenceRecord(
  definition: GraphDefinition,
  stageId: string,
  contractName: string,
  evidenceKind: "file" | "command" | "workspace" | "review" | "other",
  output: unknown,
): EvidenceRecord {
  const purpose = evidenceKind === "review" ? "review" : "work";
  const job: JobSpec = {
    stageId,
    kind: "agent",
    purpose,
    instruction: "L0 static check",
    resultSchema: contractName,
    ...(purpose === "review" ? { readOnly: true } : {}),
  };
  const item = { kind: "other" as const, payload: { codingAgent: { status: "completed", output } } };
  const outcome: ContractOutcome | undefined = classifyAgentResult(definition, job, item);
  const producer = { operationId: "op-l0-synthetic", stageId, purpose, readOnly: purpose === "review", kind: "agent" };
  const attach = (payload: unknown) =>
    payload !== null && typeof payload === "object" && !Array.isArray(payload) ? { ...payload, producer } : { value: payload, producer };
  const base = { ref: "l0-synthetic", generation: 1, resultSchema: contractName };
  if (outcome === undefined) {
    return { ...base, kind: "other", payload: attach(item.payload) };
  }
  return { ...base, kind: outcome.kind, contract: outcome.contract, payload: attach(outcome.payload) };
}

/** One environment check of the graph, run as `check` runs it. */
export interface EnvironmentCheckResult {
  id: string;
  argv: string[];
  stdout?: string;
  error?: string;
}

/**
 * Run `fn` with a repository for the task: the one it names, or (for a graph
 * that works without one) a private repository made in a temporary directory,
 * removed afterwards. Environment checks and probes use it; a run makes its own.
 */
async function withTaskRepository<T>(intake: Pick<TaskIntakeRead, "repository">, fn: (repoPath: string, pinnedHead: string) => Promise<T>): Promise<T> {
  const { repository } = intake;
  if (repository.mode === "git") return fn(repository.repoPath, repository.pinnedHead);
  const scratch = await mkdtemp(path.join(os.tmpdir(), "graphloom-private-repository-"));
  try {
    const repoPath = path.join(scratch, "repository");
    await createPrivateRepository(repoPath);
    return await fn(repoPath, PRIVATE_REPOSITORY_COMMIT);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** Git configuration for the base checkout: no hook, fsmonitor, gc or maintenance runs, and no template is copied. */
const QUIET_CHECKOUT_GIT = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "gc.auto=0", "-c", "maintenance.auto=false", "-c", "advice.detachedHead=false"];

/** Variables that would point git at another repository, index or object store than the one named. */
const GIT_LOCATION_VARIABLES = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_PREFIX"];

/** Quiet git with umask 022 (a run's worktree has a developer's clone's modes even under the hub's `UMask=0077`). */
function quietGit(cwd: string, args: string[]): Promise<string> {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  for (const name of GIT_LOCATION_VARIABLES) delete env[name];
  const command = gitWithCheckoutUmask([...QUIET_CHECKOUT_GIT, ...args]);
  return execFileAsync(command.file, command.args, { cwd, env, maxBuffer: 1024 * 1024 }).then((r) => r.stdout.trim());
}

const BASE_CHECKOUT_PREFIX = "graphloom-base-checkout-";
const BASE_CHECKOUT_OWNER = "owner.pid";

/**
 * Remove the base checkouts a killed process left behind (the hub's doctor child is ended by its timeout, an operator
 * interrupts `check`): each records its process's pid, and one whose process is gone is removed. Only this user's
 * directories, never through a link; one without a readable owner pid (not ours, or killed before it wrote one) is kept.
 */
export async function sweepStaleBaseCheckouts(tmp = os.tmpdir()): Promise<void> {
  const names = await readdir(tmp).catch(() => [] as string[]);
  for (const name of names) {
    if (!name.startsWith(BASE_CHECKOUT_PREFIX)) continue;
    const dir = path.join(tmp, name);
    const stat = await lstat(dir).catch(() => undefined);
    if (stat === undefined || !stat.isDirectory() || (process.getuid !== undefined && stat.uid !== process.getuid())) continue;
    const owner = Number.parseInt(await readFile(path.join(dir, BASE_CHECKOUT_OWNER), "utf8").catch(() => ""), 10);
    if (Number.isSafeInteger(owner) && owner > 0 && !processAlive(owner)) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/**
 * Run `fn` in a working tree at the task's base, where its run's environment checks will run (the run's worktree is
 * made at that commit): the task's repository itself when its checked-out `HEAD` is the base (a `local` base, or a
 * remote one the clone is already at), so the checks see the operator's tree as they always did; otherwise a temporary
 * checkout of the base (a `--shared` clone, detached, removed afterwards). The temporary checkout reads the clone's
 * objects and writes nothing to it: its `HEAD`, index, branches, worktrees and working tree stay as they were.
 */
async function withTaskBaseTree<T>(intake: Pick<TaskIntakeRead, "repository">, fn: (cwd: string, baseCommit: string) => Promise<T>): Promise<T> {
  return withTaskRepository(intake, async (repoPath, base) => {
    if (intake.repository.mode !== "git") return fn(repoPath, base);
    const head = await quietGit(repoPath, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).catch(() => undefined);
    if (head === base) return fn(repoPath, base);
    await sweepStaleBaseCheckouts();
    const scratch = await mkdtemp(path.join(os.tmpdir(), BASE_CHECKOUT_PREFIX));
    try {
      await writeFile(path.join(scratch, BASE_CHECKOUT_OWNER), `${process.pid}\n`);
      const checkout = path.join(scratch, "repository");
      await quietGit(scratch, ["clone", "--quiet", "--no-checkout", "--shared", "--template=", repoPath, checkout]);
      await quietGit(checkout, ["checkout", "--quiet", "--detach", base]);
      return await fn(checkout, base);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });
}

/**
 * The graph's environment checks in `cwd` (a working tree at the task's base, `withTaskBaseTree`), with the bundle
 * root and the base commit a run's checks get.
 */
export async function runEnvironmentChecks(intake: Pick<IntakePin, "bundle">, definition: GraphDefinition, cwd: string, baseCommit: string, env: NodeJS.ProcessEnv = process.env): Promise<EnvironmentCheckResult[]> {
  const results: EnvironmentCheckResult[] = [];
  for (const c of definition.environment?.checks ?? []) {
    const [cmd, ...args] = c.argv;
    if (cmd === undefined) {
      results.push({ id: c.id, argv: [], error: "empty argv" });
      continue;
    }
    try {
      // The same `$GRAPHLOOM_PLUGIN_ROOT` a run's checks get (packages/controller/src/prepare-cache.ts).
      const { stdout } = await execFileAsync(cmd, args, {
        cwd,
        timeout: c.timeoutMs ?? 10_000,
        env: { ...env, [PLUGIN_ROOT_ENV]: path.resolve(intake.bundle.bundlePath), [BASE_COMMIT_ENV]: baseCommit },
      });
      results.push({ id: c.id, argv: c.argv, stdout });
    } catch (err) {
      results.push({ id: c.id, argv: c.argv, error: checkFailure(err) });
    }
  }
  return results;
}

/**
 * Why a check failed, as it said: its stderr and exit status when it wrote one (the command line, which `doctor`
 * shows beside it, would otherwise come first and crowd out the reason), else the error's own message.
 */
function checkFailure(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const e = err as Error & { stderr?: unknown; code?: unknown; signal?: unknown };
  const stderr = typeof e.stderr === "string" ? e.stderr.trim() : "";
  if (stderr === "") return e.message;
  const status = typeof e.code === "number" ? ` (exit ${e.code})` : typeof e.signal === "string" ? ` (${e.signal})` : "";
  return `${stderr}${status}`;
}

/**
 * What `doctor --task` needs of a task (docs/design-release.md §4.4): its plugin loaded as `check` loads it, its
 * toolchains resolved as `run` resolves them (docs/design-toolchains.md), and its environment checks, run on the
 * toolchains that resolved, as the run's own would be.
 */
export async function describeTask(taskPath: string, options: { baseSource?: "remote" | "local" } = {}): Promise<{ definition: GraphDefinition; config?: string; environment: EnvironmentCheckResult[]; toolchains: ToolchainResolution[] }> {
  // The hub's preflight asks for the base its submission will start from (the remote's default branch, run-hub §3.5), so a
  // `from:<file>` toolchain and the checks are read where the run will read them, not at a clone's stale HEAD.
  const intake = await readTaskIntake(taskPath, options.baseSource !== undefined ? { defaultBaseSource: options.baseSource } : {});
  const definition = await describeBundle(intake);
  // The run's toolchains: the graph's declared ones (from its task config) with the task's own block over them.
  const toolchains = await taskToolchainResolutions(declaredToolchains(intake.task, definition), process.env, taskToolchainRepository(intake));
  const pins = toolchains.flatMap((r) => ("pin" in r ? [r.pin] : []));
  const environment = await withTaskBaseTree(intake, (repoPath, base) => runEnvironmentChecks(intake, definition, repoPath, base, toolchainEnvironment(pins, process.env)));
  return { definition, ...(intake.task.config !== undefined ? { config: intake.task.config } : {}), environment, toolchains };
}

/**
 * The toolchains a run of this task declares (docs/design-toolchains.md §2): the graph's `toolchains`, as its
 * `describe(config)` returns them for the task's config (a profile's versions), with the task file's own block over
 * them. Described as `check` describes the bundle; undefined when neither declares any. A task that cannot be read or
 * a bundle that does not describe gives the task's own block, and the run's intake then reports why.
 */
export async function declaredTaskToolchains(taskPath: string): Promise<{ declared?: Record<string, string>; repository?: ToolchainRepository; base?: RunBase }> {
  let intake: Awaited<ReturnType<typeof readTaskIntake>>;
  try {
    intake = await readTaskIntake(taskPath);
  } catch {
    return {};
  }
  const definition = await describeBundle(intake).catch(() => undefined);
  const declared = declaredToolchains(intake.task, definition);
  const repository = taskToolchainRepository(intake);
  return {
    ...(declared !== undefined ? { declared } : {}),
    ...(repository !== undefined ? { repository } : {}),
    // The base intake picked here: `run` hands it to the controller so the run starts from the commit a `from:<file>` was read at.
    ...(intake.repository.mode === "git" ? { base: intake.repository.base } : {}),
  };
}

/** Where a task's `from:<file>` toolchains are read: its repository at the base commit intake picked; none for a graph without one. */
export function taskToolchainRepository(intake: Pick<TaskIntakeRead, "repository">): ToolchainRepository | undefined {
  return intake.repository.mode === "git" ? { repoPath: intake.repository.repoPath, commit: intake.repository.pinnedHead } : undefined;
}

/**
 * Each of the task's toolchains resolved against the operator's config, or why it does not resolve; a `from:<file>` one
 * read at `repository`'s commit first.
 */
export async function taskToolchainResolutions(requested: Readonly<Record<string, string>> | undefined, env: NodeJS.ProcessEnv = process.env, repository?: ToolchainRepository): Promise<ToolchainResolution[]> {
  if (requested === undefined) return [];
  return resolveDeclaredToolchains(requested, repository, env);
}

/** One resolution as `check` reports it: `go 1.27.5 from go.mod at 0123456789ab (/home/me/go1.27.5)`, or why it does not resolve. */
function describeResolution(r: ToolchainResolution): string {
  if ("pin" in r) return describePins([r.pin]);
  return `${r.name} ${r.version}${r.source !== undefined ? ` from ${describeSource(r.source)}` : ""}: does not resolve`;
}

/**
 * L0 over the topology (docs/design-graph-topology.md §9): a scenario's
 * scripted supervisor `enter` and `reenter` decisions against the nodes and
 * the declared (or implicit) edges, `expect.path` against the topology, and a
 * scenario that expects a supervisor-only node to settle scripts an `enter`.
 *
 * The decisions are read in order, as the scripted supervisor gives them: an
 * `enter` opens a side visit, the next `reenter` leaves it along one of its
 * out-edges, and an `activate_repair` closes it. What only a run knows (the
 * live path a `reenter` names a node of) is the controller's to judge.
 */
export function scenarioTopologyProblems(definition: GraphDefinition, name: string, scenario: RehearsalScenario): string[] {
  const problems: string[] = [];
  const topology = runTopology(definition);
  const byId = new Map(definition.stages.map((s) => [s.id, s]));
  const supervisorOnly = definition.stages.filter((s) => isSupervisorOnly(s)).map((s) => s.id);
  const label = `scenario ${name}`;
  const decisions: GraphDecision[] = scenario.supervisor ?? [];
  const entered = new Map<string, number>();
  let open: string | undefined;
  decisions.forEach((decision, i) => {
    const at = `${label}: supervisor[${i}]`;
    const action = decision.action;
    if (action.type === "enter") {
      const id = action.enter.stageId;
      const node = byId.get(id);
      if (node === undefined) problems.push(`${at} enters ${id}, which the graph does not declare`);
      else if (!isSupervisorOnly(node)) {
        problems.push(
          `${at} enters ${id}, which is graph-entered; enter opens only a supervisor-only node (${supervisorOnly.length > 0 ? supervisorOnly.join(", ") : "the graph declares none"})`,
        );
      } else if (open !== undefined) problems.push(`${at} enters ${id} while the side visit of ${open} is open; leave it with reenter first`);
      else {
        const count = (entered.get(id) ?? 0) + 1;
        entered.set(id, count);
        if (node.maxVisits !== undefined && count > node.maxVisits) problems.push(`${at} enters ${id} more often than its maxVisits (${node.maxVisits}) allows`);
        open = id;
      }
    } else if (action.type === "reenter") {
      const id = action.reenter.stageId;
      const node = byId.get(id);
      if (node === undefined) problems.push(`${at} reenters ${id}, which the graph does not declare`);
      else if (isSupervisorOnly(node)) problems.push(`${at} reenters ${id}, which is supervisor-only; the supervisor opens it with enter`);
      else if (open !== undefined) {
        const exits = successors(topology, open);
        if (!exits.includes(id)) {
          problems.push(`${at} leaves ${open} to ${id} along no declared edge; out-edges of ${open}: ${exits.map((to) => `${open} → ${to}`).join(", ") || "none"}`);
        }
        open = undefined;
      }
    } else if (action.type === "activate_repair") {
      open = undefined;
    }
  });

  const expectsSettle = (scenario.expect.recovery ?? []).includes("supervisor_node_settled");
  if (expectsSettle && entered.size === 0) problems.push(`${label}: expects supervisor_node_settled but scripts no enter`);
  for (const id of scenario.expect.receipts ?? []) {
    if (supervisorOnly.includes(id) && !entered.has(id)) problems.push(`${label}: expects a receipt of supervisor-only node ${id} but scripts no enter of it`);
  }

  const path = scenario.expect.path;
  if (path !== undefined) {
    const where = `${label}: expect.path`;
    if (path.length === 0) problems.push(`${where} is empty; a live path starts at ${topology.start}`);
    for (const id of path) {
      const node = byId.get(id);
      if (node === undefined) problems.push(`${where} names ${id}, which the graph does not declare`);
      else if (isSupervisorOnly(node)) problems.push(`${where} names ${id}, which is supervisor-only and never on the live path`);
    }
    if (new Set(path).size !== path.length) problems.push(`${where} names a node twice; the live path never does`);
    if (path.length > 0 && path[0] !== topology.start) problems.push(`${where} starts at ${path[0]}, not at the start node ${topology.start}`);
    for (let i = 1; i < path.length; i++) {
      if (!successors(topology, path[i - 1]!).includes(path[i]!)) problems.push(`${where} steps ${path[i - 1]} → ${path[i]} along no declared edge`);
    }
    const last = path.at(-1);
    if (scenario.expect.status === "succeeded" && last !== undefined && !topology.terminal.includes(last)) {
      problems.push(`${where} ends at ${last}, which is not terminal (${topology.terminal.join(", ")}); a run succeeds only at a terminal node`);
    }
  }
  // Each operator answer the scenario rehearses: its decisions follow the scenario's, its expectation replaces the scenario's.
  const seen = new Set(problems);
  for (const [i, answer] of (scenario.answers ?? []).entries()) {
    const continued: RehearsalScenario = { results: scenario.results, supervisor: [...decisions, ...(answer.supervisor ?? [])], expect: answer.expect };
    for (const problem of scenarioTopologyProblems(definition, `${name} (answers[${i}]: --${answer.decision} ${answer.approval})`, continued)) {
      if (!seen.has(problem)) { seen.add(problem); problems.push(problem); }
    }
  }
  return problems;
}

/** L0 (§3.1): the declared data agrees with itself and the environment's tools are present, for zero provider calls. */
export async function check(taskPath: string): Promise<CheckReport> {
  const intake = await readTaskIntake(taskPath);
  const problems: string[] = [];
  const definition = await describeBundle(intake);
  // The run resolves the same toolchains before it starts (docs/design-toolchains.md): the graph's declared ones with the
  // task's block over them; one that does not resolve refuses it.
  const toolchains = await taskToolchainResolutions(declaredToolchains(intake.task, definition), process.env, taskToolchainRepository(intake));
  for (const r of toolchains) if ("problem" in r) problems.push(`toolchains: ${r.problem}`);
  const toolchainEnv = toolchainEnvironment(toolchains.flatMap((r) => ("pin" in r ? [r.pin] : [])), process.env);
  // The run's final budgets: the graph's defaultBudgets under the task's, checked across budgets.
  try {
    applyGraphDefaultBudgets(intake, definition);
  } catch (err) {
    problems.push(`budgets: ${err instanceof Error ? err.message : String(err)}`);
  }

  const contracts = definition.resultContracts ?? [];
  const byName = new Map(contracts.map((c) => [c.name, c]));
  const bindingByRequirement = new Map(definition.defaultValidators.map((b) => [b.requirementId, b]));
  for (const requirement of definition.requirements) {
    const contract = byName.get(requirement.evidenceSchema);
    if (contract === undefined) continue; // not every evidenceSchema names a result contract (file/workspace/command evidence).
    if (!["file", "command", "workspace", "review", "other"].includes(contract.evidenceKind)) {
      problems.push(`contract ${contract.name}: evidenceKind ${JSON.stringify(contract.evidenceKind)} is not a recognized kind`);
    }
    if (!bindingByRequirement.has(requirement.id)) {
      problems.push(`requirement ${requirement.id}: names contract ${contract.name} but has no validator binding`);
    }
  }
  for (const contract of contracts) {
    for (const keyword of unsupportedSchemaKeywords(contract.schema)) {
      problems.push(`contract ${contract.name}: schema uses ${keyword}, which validateResultShape does not enforce`);
    }
  }

  let rehearsal: GraphRehearsal | undefined;
  try {
    rehearsal = await loadRehearsal(intake);
  } catch (err) {
    problems.push(`rehearsal entry: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (rehearsal !== undefined) {
    for (const [scenarioName, scenario] of Object.entries(rehearsal.scenarios)) {
      problems.push(...scenarioTopologyProblems(definition, scenarioName, scenario));
    }
    // The contract-versus-parser check (B5, §3.1): a reply that validates
    // against its own declared schema is then classified exactly as a real
    // dispatch's evidence would be (classifyAgentResult, the same function
    // recordJobEvidence calls) and walked through the requirement's own
    // validator, read-only, in the plugin host — a scenario can be green
    // under a plugin's unit simulation and still assert a journey the real
    // validators would refuse.
    const requirementByContract = new Map(
      definition.requirements.filter((r) => bindingByRequirement.has(r.id)).map((r) => [r.evidenceSchema, r]),
    );
    const host = await createChildPluginHost({
      entryModule: resolveBundleEntry(intake),
      activeVersion: `${intake.bundle.graphId}@${intake.bundle.version}`,
      generation: 1,
      cwd: intake.bundle.bundlePath,
      env: sanitizedPluginEnv(intake.bundle.bundlePath),
      ...configOption(intake),
    });
    try {
      for (const [scenarioName, scenario] of Object.entries(rehearsal.scenarios)) {
        for (const [contractName, replies] of Object.entries(scenario.results)) {
          const contract = byName.get(contractName);
          if (contract === undefined) {
            problems.push(`scenario ${scenarioName}: names contract ${contractName}, which the plugin did not declare`);
            continue;
          }
          const requirement = requirementByContract.get(contractName);
          const binding = requirement !== undefined ? bindingByRequirement.get(requirement.id) : undefined;
          const stage = requirement !== undefined ? definition.stages.find((s) => s.requirementIds.includes(requirement.id)) : undefined;
          for (const [i, reply] of replies.entries()) {
            if (reply.output === undefined) continue;
            const violations = validateResultShape(reply.output, contract.schema);
            if (violations.length > 0) {
              problems.push(`scenario ${scenarioName}: ${contractName}[${i}] does not validate against its own contract: ${violations.join("; ")}`);
              continue;
            }
            if (requirement === undefined || binding === undefined || stage === undefined) continue; // no bound requirement to walk its validator; already flagged above if that is itself the problem.
            // Only the last reply (§4.4: "the last reply repeats") is the
            // steady state a requirement's validator should see — an earlier
            // one can legitimately be a mid-sequence draft a different part of
            // the same contract's own dispatch history produced (the former
            // banyandb-fix graph's planner draft under decision-record-v1,
            // before the implementer's confirmation settles it), not evidence
            // that requirement ever saw on its own.
            if (i !== replies.length - 1) continue;
            const label = `scenario ${scenarioName}: ${contractName}[${i}] against ${requirement.id}'s validator`;
            try {
              const record = syntheticEvidenceRecord(definition, stage.id, contractName, contract.evidenceKind, reply.output);
              const result = await host.evaluate!(
                { runId: "check", operationId: `op-${randomUUID().slice(0, 8)}`, expectedStateRevision: 0 },
                binding.validatorId,
                { requirementId: requirement.id, statement: requirement.statement, evidence: [record] },
              );
              if (!result.ok) {
                problems.push(`${label}: ${JSON.stringify(result.observation)}`);
              } else if (result.value.status === "failed") {
                problems.push(`${label}: ${result.value.reason}`);
              }
              // "inconclusive" (missing command/file evidence quick mode never
              // stages) and "passed" are both fine: only a real refusal, not an
              // under-informed validator, is this check's business.
            } catch (err) {
              problems.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
        }
      }
    } finally {
      await host.close();
    }
  }

  const environmentOutputs: Record<string, string> = {};
  for (const result of await withTaskBaseTree(intake, (repoPath, base) => runEnvironmentChecks(intake, definition, repoPath, base, toolchainEnv))) {
    if (result.error !== undefined) problems.push(result.argv.length === 0 ? `environment check ${result.id}: empty argv` : `environment check ${result.id} failed: ${result.error}`);
    else environmentOutputs[result.id] = result.stdout ?? "";
  }

  // B2: optional, since check (like rehearse) needs no $GRAPHLOOM_RUNNER_CONFIG —
  // without one (or a malformed one), capabilities stays unverified rather
  // than blocking check's own verdict on a problem that is runner config's
  // to report, not check's.
  const runnerConfig = await loadRunnerConfig().catch(() => undefined);
  const capabilities = await probeHarnessCapabilities(runnerConfig);
  if (capabilities.status === "failed") problems.push(...capabilities.notes.map((n) => `harness capability: ${n}`));

  const supervisor = await checkSupervisorSelection(definition);
  if (supervisor.status === "refused") problems.push(`supervisor: run would refuse: ${supervisor.reason}`);

  return { ok: problems.length === 0, problems, definition, capabilities, environmentOutputs, supervisor, ...(rehearsal !== undefined ? { rehearsal } : {}), ...(toolchains.length > 0 ? { toolchains: toolchains.map(describeResolution) } : {}) };
}

interface RehearsalRun {
  report: RehearsalReport;
  rehearsalRoot: string;
  scenarioPath: string;
  stateDir?: string;
  runReport?: RunReport;
}

/**
 * B3's own call-log cross-check (§4.1, §4.7): every stand-in logs the
 * contract it was given alongside the dispatching job's own `operationId`;
 * this reads that log back and compares it against the evidence producer the
 * controller itself recorded for the same `operationId`. A mismatch means a
 * reply landed under a different job than the one that asked — a continued
 * session mixing turns, a stale result applied fresh — and names both
 * contract identities. A rehearsal with nothing logged for an operation (a
 * replay; a dispatch the stand-in never instrumented) has nothing to
 * cross-check and is not itself a finding.
 */
export function checkProvenance(state: DurableRunState, calls: RecordedCall[]): BoundaryResult {
  const byOperation = new Map(calls.filter((c) => c.operationId !== undefined).map((c) => [c.operationId!, c]));
  const notes: string[] = [];
  for (const record of state.evidence) {
    if (record.resultSchema === undefined) continue;
    const operationId = producerOf(record)?.operationId;
    if (operationId === undefined) continue;
    const call = byOperation.get(operationId);
    if (call?.contractName === undefined || call.contractName === record.resultSchema) continue;
    notes.push(
      `${record.ref}: operation ${operationId} asked for ${record.resultSchema}, but the stand-in logged answering ${call.contractName}`,
    );
  }
  return notes.length > 0 ? { status: "failed", notes } : { status: "passed", notes: [] };
}

/**
 * Does the actual rehearsal (§3.2): real controller, real plugin host, the
 * stand-in models. Leaves the rehearsal's scratch directory and its worktree
 * in place; the caller decides what to do with them (`rehearse` cleans up on
 * `ready`, `probe` always cleans up since the rehearsal itself is only a
 * means to a real assignment).
 */
async function performRehearsal(
  taskPath: string,
  options: RehearsalHarnessOptions & { scenario?: string; stopAt?: string; install?: InstallRecord; onRunCreated?: (run: { runId: string; stateDir: string }) => void | Promise<void>; managed?: ManagedRehearsal } = {},
): Promise<RehearsalRun> {
  const managed = options.managed;
  const absoluteTaskPath = path.resolve(taskPath);
  const taskDir = path.dirname(absoluteTaskPath);
  const intake = await readTaskIntake(absoluteTaskPath);
  const rehearsalData = await loadRehearsal(intake);
  const definition = await describeBundle(intake);
  const scenarioName = options.scenario ?? "happy";
  const scenario: RehearsalScenario = rehearsalData?.scenarios[scenarioName] ?? {
    results: {},
    expect: { status: "succeeded" },
  };
  if (rehearsalData !== undefined && rehearsalData.scenarios[scenarioName] === undefined) {
    throw new RequestRefusedError(`no scenario named ${JSON.stringify(scenarioName)}; this bundle declares: ${Object.keys(rehearsalData.scenarios).join(", ") || "(none)"}`, "invalid-scenario");
  }

  // A hub launch keeps its scratch beside the hub's runs, for the submission's lifetime; `rehearse` makes a temporary one.
  const rehearsalRoot = managed !== undefined
    ? (await mkdir(managed.rehearsalRoot, { recursive: true, mode: 0o700 }), managed.rehearsalRoot)
    : await mkdtemp(path.join(os.tmpdir(), "graphloom-rehearsal-"));
  const scenarioPath = path.join(rehearsalRoot, "scenario.json");
  const stateRoot = managed?.stateRoot ?? path.join(rehearsalRoot, "state");
  await writeFile(scenarioPath, JSON.stringify(scenario), "utf8");
  // What `resume --rehearsal` needs to continue this run on the same stand-ins.
  const harnessOptions: RehearsalHarnessOptions = {
    ...(options.commands !== undefined ? { commands: options.commands } : {}),
    ...(options.offline === true ? { offline: true } : {}),
    ...(options.synthesized === true ? { synthesized: true } : {}),
    ...(options.adversarial === true ? { adversarial: true } : {}),
  };
  await writeFile(path.join(rehearsalRoot, REHEARSAL_OPTIONS_FILE), JSON.stringify({ scenario: scenarioName, ...harnessOptions }, null, 2), "utf8");

  const tempTaskPath = path.join(taskDir, managed !== undefined ? HUB_REHEARSAL_TASK : `.graphloom-rehearsal-${randomUUID().slice(0, 8)}.yaml`);
  const budgets = rehearsalBudgets(scenario.budgets);
  const budgetLines = Object.entries(budgets).map(([k, v]) => `  ${k}: ${v}`).join("\n");
  // The graph's own request text, verbatim (as a block scalar: a plugin may
  // read it for compatibility checks or prompt content) — never synthesized,
  // so the real graph logic sees the same task it would on a live run.
  const requestBody = intake.task.request.split("\n").map((line) => `  ${line}`).join("\n");
  await writeFile(
    tempTaskPath,
    // The task's own config path: the temporary task sits beside it, so the
    // rehearsal intakes the same config (and digest) a live run would.
    `graph: ${intake.task.graph}\n${intake.task.repo !== undefined ? `repo: ${intake.task.repo}\n` : ""}${intake.task.base !== undefined ? `base: ${JSON.stringify(intake.task.base)}\n` : ""}${intake.task.config !== undefined ? `config: ${JSON.stringify(intake.task.config)}\n` : ""}request: |\n${requestBody}\nbudgets:\n${budgetLines}\n`,
    "utf8",
  );

  const harness = await rehearsalHarness(rehearsalRoot, environmentCommandsOf(definition), harnessOptions);
  try {
    const report = await createController().run({
      taskPath: tempTaskPath,
      runner: harness.runner,
      stateRoot,
      runId: managed?.grant.runId ?? `${REHEARSAL_RUN_ID_PREFIX}${randomUUID().slice(0, 8)}`,
      ...(managed !== undefined ? { managed: managed.grant } : {}),
      // The harness the plugin's preference picks among stand-ins for all three, pinned as a live run pins it.
      selectSupervisor: async (preference) => {
        const { selection } = resolveSupervisorSelection(REHEARSAL_SUPERVISOR_CONFIG, () => ({ ok: true }), preference !== undefined ? { preference } : {});
        return {
          selection: { harness: selection!.harness, source: selection!.source, reason: `${selection!.reason}; a scripted stand-in answers for it` },
          supervisorFactory: async () => createScriptedSupervisor({ decisions: scenario.supervisor ?? [] }),
        };
      },
      ...(options.stopAt !== undefined ? { stopAfterStage: options.stopAt } : {}),
      ...(options.install !== undefined ? { install: options.install } : {}),
      ...(options.onRunCreated !== undefined ? { onRunCreated: options.onRunCreated } : {}),
    });
    const state = await loadRunState(report.stateDir);
    const evaluated = await evaluateRehearsalState(state, scenario, scenarioPath, harness);
    return { report: evaluated, rehearsalRoot, scenarioPath, stateDir: report.stateDir, runReport: report };
  } finally {
    harness.restore();
    // A hub launch keeps its task: a retried initial launch intakes the same bytes.
    if (managed === undefined) await rm(tempTaskPath, { force: true });
  }
}

/** The rehearsal's verdict over its run's state: the controller's boundary checks with the CLI's B2 and B3 merged in. */
async function evaluateRehearsalState(
  state: DurableRunState,
  scenario: RehearsalScenario,
  scenarioPath: string,
  harness: { substituted: string[]; stubCommands: boolean; offline: boolean },
): Promise<RehearsalReport> {
  // B2 probes the operator's real, configured binaries (not this rehearsal's
  // own stand-in runnerConfig above): the question is whether a live run
  // would find what its adapters need, same as the gate in `run` (§3.5).
  // Offline reads with nothing recorded fold into the same boundary: a seam
  // this rehearsal could not fully verify, same spirit as an unreadable
  // --help (§4.6: never a fabricated payload, the gap is reported instead).
  const realConfig = await loadRunnerConfig().catch(() => undefined);
  const capabilities = await probeHarnessCapabilities(realConfig);
  const unverifiedReads = harness.offline ? readUnverifiedReads(scenarioPath) : [];
  const B2 = unverifiedReads.length === 0
    ? capabilities
    : {
        status: capabilities.status === "failed" ? "failed" as const : "unverified" as const,
        notes: [...capabilities.notes, ...unverifiedReads.map((id) => `offline: no recorded read for ${id}`)],
      };
  // B3's own default (malformed agent evidence) stays canonical in the
  // controller; the call-log cross-check needs the scenario's own sidecar
  // file, a CLI concern, so it is computed here and merged in.
  const baseline = checkB3(state);
  const provenance = checkProvenance(state, readCallLog(scenarioPath));
  const B3: BoundaryResult = {
    status: baseline.status === "failed" || provenance.status === "failed" ? "failed" : baseline.status,
    notes: [...baseline.notes, ...provenance.notes],
  };
  return evaluateRehearsal(state, scenario, { B2, B3 }, {
    substituted: harness.substituted,
    notCovered: harness.stubCommands
      ? ["the toolchain, build and tests: command jobs answered from the scenario's stubs (quick mode); rerun with --commands run for the full verdict"]
      : [],
  });
}

/**
 * Whether a run stopped at `stopAt` (a node id or name; docs/design-graph-topology.md §9): stopped, with that node
 * accepted on the live path and no node after it on the path accepted. On a chain the path is a prefix of the list,
 * so this is "complete, and the next stage not".
 */
export function stopOutcome(state: DurableRunState, stopAt: string): { stage: string; path: string[]; ok: boolean } {
  const stage = state.definition.stages.find((s) => s.id === stopAt) ?? state.definition.stages.find((s) => s.name === stopAt);
  const path = livePath(state).map((v) => v.stageId);
  if (stage === undefined) return { stage: stopAt, path, ok: false };
  const index = path.indexOf(stage.id);
  const later = index < 0 ? [] : path.slice(index + 1);
  return { stage: stage.name, path, ok: state.status === "stopped" && index >= 0 && nodeAccepted(state, stage.id) && !later.some((id) => nodeAccepted(state, id)) };
}

/** The options a rehearsal's stand-in harness is built with, kept in its scratch directory for `resume --rehearsal`. */
export interface RehearsalHarnessOptions {
  commands?: "stub" | "run";
  offline?: boolean;
  synthesized?: boolean;
  adversarial?: boolean;
}

/** Beside `scenario.json` in a rehearsal's scratch directory: the scenario name and harness options it ran with. */
const REHEARSAL_OPTIONS_FILE = "rehearsal.json";

/** What a rehearsal with `options` stands in for, as its report names it. */
function standInSubstitutions(options: RehearsalHarnessOptions): { substituted: string[]; stubCommands: boolean; offline: boolean } {
  const stubCommands = options.commands !== "run";
  const offline = options.offline === true;
  const substituted = [
    `pi: rehearsal stand-in (${piRehearsalModule})`,
    `claude-code: rehearsal stand-in (${claudeRehearsalStandIn})`,
    `codex: rehearsal stand-in (${codexRehearsalStandIn})`,
    ...(stubCommands ? [`command: rehearsal stand-in (${commandRehearsalModule}), quick mode's default`] : []),
    `hub-maintenance: rehearsal stand-in (${hubMaintenanceRehearsalModule}), replaying recorded reads; the host, Docker and the hub are never touched`,
    ...(offline ? [`github: rehearsal stand-in (${githubRehearsalModule}), replaying recorded reads (--offline)`] : []),
    ...(options.synthesized === true ? ["every agent reply: schema-synthesized, ignoring the scenario's own scripted replies (--synthesized)"] : []),
    ...(options.adversarial === true ? ["every agent reply: adversarially corrupted before submission, to prove the robustness machinery is wired (--adversarial)"] : []),
  ];
  return { substituted, stubCommands, offline };
}

/**
 * A hub launch of a rehearsal submission (docs/design-run-hub.md §12): the
 * hub's grant, the submission's scratch directory under the hub
 * (`<hub>/rehearsals/<runId>`) and the hub's state root (`<hub>/runs`).
 */
export interface ManagedRehearsal {
  grant: ManagedRunGrant;
  rehearsalRoot: string;
  stateRoot: string;
}

/** The rehearsal's task, beside the hub's materialized launch task, kept so a retried initial launch intakes the same bytes. */
export const HUB_REHEARSAL_TASK = "rehearsal-task.yaml";

/**
 * The initial launch of a hub rehearsal submission: `rehearse` on the hub's
 * reserved run ID and grant, its scratch kept under the hub. Returns the
 * rehearsal's report and the run's.
 */
export async function rehearseManaged(
  taskPath: string,
  options: RehearsalHarnessOptions & { scenario?: string; stopAt?: string; managed: ManagedRehearsal; install: InstallRecord; onRunCreated: (run: { runId: string; stateDir: string }) => void | Promise<void> },
): Promise<{ report: RehearsalReport; runReport: RunReport; state: DurableRunState; stopped?: RehearsalStopReport }> {
  const run = await performRehearsal(taskPath, options);
  const state = await loadRunState(run.stateDir!);
  // Under the submission's --stop-at, also the stop report `rehearse --stop-at` prints: its verdict is the stop's.
  return { report: run.report, runReport: run.runReport!, state, ...(options.stopAt !== undefined ? { stopped: stopReport(state, options.stopAt) } : {}) };
}

/** A kept rehearsal run's verdict now, from the scenario and options in its scratch directory. */
export async function evaluateKeptRehearsal(stateDir: string, rehearsalRoot: string): Promise<{ report: RehearsalReport; state: DurableRunState }> {
  const scenarioPath = path.join(rehearsalRoot, "scenario.json");
  const scenario = JSON.parse(await readFile(scenarioPath, "utf8")) as RehearsalScenario;
  const saved = JSON.parse(await readFile(path.join(rehearsalRoot, REHEARSAL_OPTIONS_FILE), "utf8").catch(() => "{}")) as RehearsalHarnessOptions;
  const state = await loadRunState(stateDir);
  return { report: await evaluateRehearsalState(state, scenario, scenarioPath, standInSubstitutions(saved)), state };
}

/** The graph's own environment declarations, by id: quick mode never stubs these. */
function environmentCommandsOf(definition: GraphDefinition): Map<string, readonly string[]> {
  return new Map(
    [...(definition.environment?.checks ?? []), ...(definition.environment?.prepare ?? [])].map((c) => [c.id, c.argv] as const),
  );
}

/**
 * The stand-in harness of the rehearsal in `rehearsalRoot`: launchers for the
 * stand-ins on this process's Node, the stand-in variables set for this
 * process (restored by `restore`), and a runner with every harness a plugin
 * might dispatch to enabled on its stand-in.
 */
async function rehearsalHarness(
  rehearsalRoot: string,
  environmentCommands: ReadonlyMap<string, readonly string[]>,
  options: RehearsalHarnessOptions,
): Promise<{ runner: Runner; substituted: string[]; stubCommands: boolean; offline: boolean; restore: () => void }> {
  const scenarioPath = path.join(rehearsalRoot, "scenario.json");
  const standInHome = path.join(rehearsalRoot, "stand-in-home");
  // Stand-ins run on this process's Node through launchers in the scratch directory (§2.7 of the release design).
  // A resume rewrites them, so a run moved to another installed version runs that version's Node.
  const claudeStandIn = await writeStandInLauncher(path.join(rehearsalRoot, "bin"), "claude", claudeRehearsalStandIn);
  const codexStandIn = await writeStandInLauncher(path.join(rehearsalRoot, "bin"), "codex", codexRehearsalStandIn);
  const previous = {
    [REHEARSAL_SCENARIO_ENV]: process.env[REHEARSAL_SCENARIO_ENV],
    [REHEARSAL_HOME_ENV]: process.env[REHEARSAL_HOME_ENV],
    [REHEARSAL_SYNTHESIZED_ENV]: process.env[REHEARSAL_SYNTHESIZED_ENV],
    [REHEARSAL_ADVERSARIAL_ENV]: process.env[REHEARSAL_ADVERSARIAL_ENV],
  };
  process.env[REHEARSAL_SCENARIO_ENV] = scenarioPath;
  process.env[REHEARSAL_HOME_ENV] = standInHome;
  if (options.synthesized === true) process.env[REHEARSAL_SYNTHESIZED_ENV] = "1";
  else delete process.env[REHEARSAL_SYNTHESIZED_ENV];
  if (options.adversarial === true) process.env[REHEARSAL_ADVERSARIAL_ENV] = "1";
  else delete process.env[REHEARSAL_ADVERSARIAL_ENV];
  const restore = () => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  try {
    // Every harness a plugin might dispatch to gets its stand-in enabled
    // unconditionally; createCliRunner's own per-job `input.harness` routing
    // (apps/graphloom/src/cli-runner.ts) sends each dispatch to the right one.
    const standInPassEnv = [REHEARSAL_SCENARIO_ENV, REHEARSAL_HOME_ENV, REHEARSAL_SYNTHESIZED_ENV, REHEARSAL_ADVERSARIAL_ENV];
    const runnerConfig: RunnerConfig = {
      harness: "pi",
      harnesses: ["pi", "claude-code", "codex"],
      allowUnrestricted: true,
      claude: { command: claudeStandIn, passEnv: standInPassEnv },
      codex: { command: codexStandIn, passEnv: standInPassEnv },
      github: {
        tokenEnv: REHEARSAL_GITHUB_TOKEN_ENV,
        // The real GitHub executor is sandboxed (not allowUnrestricted) and
        // runs in its own child process, which inherits none of this
        // process's environment — only what its binding explicitly carries.
        // A live base-url override must travel that way too, not as an env
        // mutation this function's caller expects to just be inherited.
        ...(process.env[GITHUB_API_URL_ENV] !== undefined ? { baseUrl: process.env[GITHUB_API_URL_ENV] } : {}),
      },
    };
    const stubCommands = options.commands !== "run";
    const offline = options.offline === true;
    const runner = createCliRunner(
      runnerConfig,
      process.env,
      { pi: piRehearsalModule },
      stubCommands ? commandRehearsalModule : undefined,
      environmentCommands,
      offline ? githubRehearsalModule : undefined,
      // Unconditional: a rehearsal never reads the host it runs on, so the hub maintenance ids are always the stand-in's.
      hubMaintenanceRehearsalModule,
    );
    return { runner, ...standInSubstitutions(options), restore };
  } catch (err) {
    restore();
    throw err;
  }
}

export interface RehearsalStopReport {
  /** The stage `--stop-at` named, as the graph names it. */
  stoppedAt: string;
  /** The live path's node ids when it stopped, start first. */
  path: string[];
  /** Whether the run stopped there: stopped, with that node accepted on the live path and no node after it on the path accepted. */
  ok: boolean;
  runId: string;
  stateDir: string;
  status: DurableRunState["status"];
  stopReason?: string;
  blocker?: string;
  /** How to continue it on the stand-ins, on this or a later installed version. */
  resume: string;
}

/**
 * `rehearse --stop-at <stage>` (docs/design-release.md §6 step 8.7): a
 * rehearsal that keeps a durable run stopped once `<stage>` (its id or name)
 * is accepted on the live path (docs/design-graph-topology.md §9; a
 * supervisor-only node is refused as a stop point), for `resume --rehearsal`
 * to finish, possibly on a later installed version after `--upgrade`. Its scratch directory is always kept.
 */
export async function rehearseStopAt(
  taskPath: string,
  stopAt: string,
  options: RehearseOptions & { install?: InstallRecord; onRunCreated?: (run: { runId: string; stateDir: string }) => void | Promise<void> } = {},
): Promise<RehearsalStopReport> {
  const { keep: _keep, ...rest } = options;
  void _keep;
  const run = await performRehearsal(taskPath, { ...rest, stopAt });
  return stopReport(await loadRunState(run.stateDir!), stopAt);
}

/** The report of a run rehearsed with `--stop-at <stopAt>`: where it stopped, and whether that is where it should have. */
export function stopReport(state: DurableRunState, stopAt: string): RehearsalStopReport {
  const { stage, path, ok } = stopOutcome(state, stopAt);
  return {
    stoppedAt: stage,
    path,
    ok,
    runId: state.runId,
    stateDir: state.stateDir,
    status: state.status,
    ...(state.stopReason !== undefined ? { stopReason: state.stopReason } : {}),
    ...(state.blocker !== undefined ? { blocker: state.blocker } : {}),
    resume: `graphloom resume ${state.stateDir} --rehearsal`,
  };
}

/**
 * `resume <run> --rehearsal`: continue a rehearsal's kept run on the same
 * stand-ins and scripted supervisor it started with, from its scratch
 * directory. The run must be a rehearsal's (`rehearsal-` id, under
 * `<scratch>/state/`). The scripted supervisor answers from its next
 * unconsumed decision, counted from the run's recorded episodes, so a resumed
 * rehearsal is deterministic. Returns the run's report; with `upgrade`, the run first
 * moves to this GraphLoom (`resume --upgrade`).
 */
export async function resumeRehearsal(
  runRef: string,
  options: {
    stateRoot?: string; upgrade?: UpgradeRequest; updatePlugin?: boolean; updateExecutors?: boolean; reconciled?: boolean; approval?: ApprovalRequest;
    /** A hub launch: its grant, and the submission's scratch directory under the hub instead of `<scratch>/state/..`. */
    managed?: { grant: ManagedRunGrant; rehearsalRoot: string };
    /** Called once the run recorded an approval the scenario rehearses, and the scenario continued with it. */
    onAnswer?: (answer: RehearsalAnswer) => void;
    /**
     * Files an answer supersedes (a hub's recorded verdict, judged against the scenario before it): removed when the
     * scenario continues with the answer, so a later launch judges the continuation, and restored if the run did not record it.
     */
    supersedes?: string[];
  } = {},
): Promise<RunReport> {
  const stateDir = await resolveStateDir(runRef, options.stateRoot);
  const raw = JSON.parse(await readFile(path.join(stateDir, "state.json"), "utf8")) as { runId?: string; definition?: GraphDefinition; supervisorEpisodes?: SupervisorEpisodeRecord[] };
  const rehearsalRoot = options.managed?.rehearsalRoot ?? path.dirname(path.dirname(stateDir));
  const scenarioPath = path.join(rehearsalRoot, "scenario.json");
  if (raw.runId === undefined || !raw.runId.startsWith(REHEARSAL_RUN_ID_PREFIX) || (options.managed === undefined && path.basename(path.dirname(stateDir)) !== "state") || !existsSync(scenarioPath)) {
    throw new Error(`${stateDir} is not a kept rehearsal run (a ${REHEARSAL_RUN_ID_PREFIX}* run under <scratch>/state/ beside scenario.json, or a hub rehearsal submission's run); resume --rehearsal continues only those`);
  }
  const scenarioText = await readFile(scenarioPath, "utf8");
  let scenario = JSON.parse(scenarioText) as RehearsalScenario;
  const saved = JSON.parse(await readFile(path.join(rehearsalRoot, REHEARSAL_OPTIONS_FILE), "utf8").catch(() => "{}")) as RehearsalHarnessOptions & { scenario?: string };
  // The run's toolchains, as the rehearsal started with them (the graph's declared ones with the task's over them), for the
  // commands its continuation runs for real.
  const kept = (raw as { intake?: { task?: { toolchains?: Record<string, string> }; repoPath?: string; pinnedHead?: string } }).intake;
  await applyRehearsalToolchains(
    declaredToolchains(kept?.task ?? {}, raw.definition),
    saved.commands,
    kept?.repoPath !== undefined && kept.pinnedHead !== undefined ? { repoPath: kept.repoPath, commit: kept.pinnedHead } : undefined,
  );
  // The script continues where the run left it: one decision per decide() call the run recorded, never from the first again.
  const start = scriptedDecisionsConsumed(raw.supervisorEpisodes);
  // An operator's answer the scenario rehearses continues it as the answer scripts (§4.4); the scenario file
  // the stand-ins and the verdict read becomes the continued one, so both follow the answer.
  const cursorsPath = `${scenarioPath}.cursors.json`;
  const cursorsText = await readFile(cursorsPath, "utf8").catch(() => undefined);
  let continued = false;
  // What the answer supersedes (a hub's recorded verdict), moved aside with the scenario's continuation and restored with it.
  const superseded = new Map<string, string>();
  const restoreScenario = async () => {
    await writeFile(scenarioPath, scenarioText, "utf8");
    if (cursorsText !== undefined) await writeFile(cursorsPath, cursorsText, "utf8");
    else await rm(cursorsPath, { force: true });
    for (const [file, text] of superseded) await writeFile(file, text, { encoding: "utf8", mode: 0o600 });
  };
  // The run's operator decisions on the approval before this resume (its raw evidence when its format is an older one).
  const approvalsBefore = options.approval === undefined ? 0
    : approvalsOf(await loadRunState(stateDir).then((s) => s.evidence, () => (raw as { evidence?: EvidenceRecord[] }).evidence ?? []), options.approval.approvalId);
  if (options.approval !== undefined && (scenario.answers ?? []).some((a) => a.approval === options.approval!.approvalId)) {
    const answer = matchRehearsalAnswer(scenario, options.approval);
    if (answer === undefined) {
      const rehearsed = (scenario.answers ?? []).filter((a) => a.approval === options.approval!.approvalId)
        .map((a) => `--${a.decision} ${a.approval}${Object.entries(a.inputs ?? {}).map(([name, value]) => ` --input ${name}=${value}`).join("")}`);
      throw new RequestRefusedError(`scenario ${JSON.stringify(saved.scenario ?? "?")} rehearses no such answer to ${options.approval.approvalId}; it rehearses: ${rehearsed.join("; ")}`, "invalid-remedy");
    }
    // Only a run no live controller owns: a resume the controller would refuse must not touch a running rehearsal's inputs.
    const owner = await readOwnerClaim(stateDir).catch(() => undefined);
    if (owner !== undefined && !isClaimStale(owner)) throw new Error(`run already owned by controller pid ${owner.controllerPid} (owner ${owner.ownerId}); its rehearsal scenario is left as it is`);
    scenario = continueRehearsalScenario(scenario, answer, start);
    for (const file of options.supersedes ?? []) {
      const text = await readFile(file, "utf8").catch(() => undefined);
      if (text !== undefined) { superseded.set(file, text); await rm(file, { force: true }); }
    }
    await writeFile(scenarioPath, JSON.stringify(scenario), "utf8");
    restartReplies(scenarioPath, Object.keys(answer.results ?? {}));
    continued = true;
  }
  const decisions = scenario.supervisor ?? [];
  const scripted = async () => createScriptedSupervisor({ decisions, start });
  const harness = await rehearsalHarness(rehearsalRoot, raw.definition !== undefined ? environmentCommandsOf(raw.definition) : new Map(), saved);
  try {
    const report = await createController().resume({
      ...(options.managed !== undefined ? { managed: options.managed.grant } : {}),
      runRef: stateDir,
      runner: harness.runner,
      supervisorFactory: scripted,
      restoreSupervisor: scripted,
      ...(options.upgrade !== undefined ? { upgrade: options.upgrade, updateExecutors: true } : {}),
      ...(options.updateExecutors === true ? { updateExecutors: true } : {}),
      ...(options.updatePlugin === true ? { updatePlugin: true } : {}),
      ...(options.reconciled === true ? { reconciled: true } : {}),
      ...(options.approval !== undefined ? { approval: options.approval } : {}),
    });
    if (continued) {
      // The answer continues the scenario only once the run recorded it: a resume that stopped before applying it
      // (a pin or worktree mismatch) leaves the run, and so the scenario, as they were.
      const answered = approvalsOf((await loadRunState(report.stateDir)).evidence, options.approval!.approvalId) > approvalsBefore;
      if (answered) options.onAnswer?.(matchRehearsalAnswer(JSON.parse(scenarioText) as RehearsalScenario, options.approval!)!);
      else await restoreScenario();
    }
    return report;
  } catch (error) {
    // A resume that failed before the run recorded the answer leaves the run as it was, and so the scenario it rehearses.
    if (continued) {
      const recorded = await loadRunState(stateDir).then((s) => approvalsOf(s.evidence, options.approval!.approvalId), () => approvalsBefore);
      if (recorded <= approvalsBefore) await restoreScenario();
    }
    throw error;
  } finally {
    harness.restore();
  }
}

/** How many operator decisions on `approvalId` `evidence` records. */
function approvalsOf(evidence: readonly EvidenceRecord[], approvalId: string): number {
  return evidence.filter((e) => {
    const p = e.payload as { type?: unknown; approvalId?: unknown } | undefined;
    return p?.type === "operator-approval" && p.approvalId === approvalId;
  }).length;
}

/**
 * The stand-in runner of a hub rehearsal submission's run, for its managed
 * reconciliation pass: the same stand-ins its launches run on, never the
 * operator's real harnesses. `restore` puts this process's environment back.
 */
export async function keptRehearsalRunner(stateDir: string, rehearsalRoot: string): Promise<{ runner: Runner; restore: () => void }> {
  const raw = JSON.parse(await readFile(path.join(stateDir, "state.json"), "utf8")) as { definition?: GraphDefinition };
  const saved = JSON.parse(await readFile(path.join(rehearsalRoot, REHEARSAL_OPTIONS_FILE), "utf8")) as RehearsalHarnessOptions;
  const harness = await rehearsalHarness(rehearsalRoot, raw.definition !== undefined ? environmentCommandsOf(raw.definition) : new Map(), saved);
  return { runner: harness.runner, restore: harness.restore };
}

/** A rehearsal's worktree/branch live in the real repo, not its scratch root; both are removed together. */
async function cleanUpRehearsal(run: RehearsalRun): Promise<void> {
  if (run.stateDir !== undefined) {
    const state = await loadRunState(run.stateDir).catch(() => undefined);
    await createController().delete(run.stateDir, { force: true, teardown: "skip" }).catch(() => undefined);
    if (state !== undefined) await removeRehearsalBranches(state.intake.repoPath, state.runId);
  }
  await rm(run.rehearsalRoot, { recursive: true, force: true });
}

/** The branches the rehearsal's run made under its own namespace (a plugin's delivery), which the run's delete does not know. */
export async function removeRehearsalBranches(repoPath: string, runId: string): Promise<void> {
  const scope = `refs/heads/${rehearsalBranchScope(runId)}/`;
  const listed = await execFileAsync("git", ["for-each-ref", "--format=%(refname)", scope], { cwd: repoPath }).catch(() => undefined);
  for (const ref of (listed?.stdout ?? "").split("\n").filter((line) => line.startsWith(scope))) {
    await execFileAsync("git", ["update-ref", "-d", ref], { cwd: repoPath }).catch(() => undefined);
  }
}

export interface RehearseOptions {
  scenario?: string;
  keep?: boolean;
  /** Quick mode (default, "stub") answers command jobs from the scenario; "run" executes them for real, same as `check`'s environment checks always do. */
  commands?: "stub" | "run";
  /** GitHub reads are real by default (§4.6); `true` replays the scenario's own `reads` instead, reporting an unrecorded one as unverified rather than asking GitHub. */
  offline?: boolean;
  /** Ignores every scripted reply and always synthesizes from the contract's own schema (§4.4), the contract-versus-parser check of §4.1 with no scenario data at all. */
  synthesized?: boolean;
  /** Corrupts every agent reply before submission (§4.4), to prove the robustness machinery itself — not any one plugin's own logic — is wired on this machine. */
  adversarial?: boolean;
}

/** L1 (§3.2): the real controller, plugin host and harness adapters, with a stand-in model and no provider calls. */
export async function rehearse(taskPath: string, options: RehearseOptions = {}): Promise<RehearsalReport> {
  const run = await performRehearsal(taskPath, options);
  // `not-ready`, `inconclusive`, or an uncaught error leave the worktree and
  // scratch root for inspection, same as `--keep`; only `ready` cleans up.
  if (!options.keep && run.report.verdict === "ready") await cleanUpRehearsal(run);
  return run.report;
}

/**
 * L2 (§3.3): would a recorded run's real outputs be accepted under the
 * bundle's current code? Reads only; no provider calls.
 *
 * `bundlePath` overrides the recorded run's own `intake.bundle.bundlePath`,
 * an absolute path frozen at record time on whatever machine recorded it —
 * replaying "the bundle's current code" means wherever it is installed now,
 * which is only ever the same path by coincidence (found running this
 * design's own committed fixture in CI, on a different machine than the one
 * that recorded it).
 */
export async function replay(runRef: string, options: { stateRoot?: string; bundlePath?: string } = {}): Promise<ReplayReport> {
  const stateDir = await resolveStateDir(runRef, options.stateRoot);
  const recorded = await loadRunState(stateDir);
  const bundlePath = options.bundlePath ?? recorded.intake.bundle.bundlePath;
  const host = await createChildPluginHost({
    entryModule: resolveBundleEntryFromManifest(bundlePath, recorded.intake.bundle.manifestRaw),
    activeVersion: recorded.activeVersion,
    generation: recorded.generation,
    cwd: bundlePath,
    env: sanitizedPluginEnv(bundlePath),
    ...configOption(recorded.intake),
  });
  try {
    return await replayRun(recorded, host);
  } finally {
    await host.close();
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export interface RecordedScenario {
  /** `"happy"` for a succeeded run; the run's own id otherwise, so a regression keeps a traceable name. */
  name: string;
  scenario: RehearsalScenario;
}

/**
 * §4.5: extracts a `RehearsalScenario` from a recorded run's durable state —
 * every agent result (`codingAgent.output`, grouped by its stamped
 * `resultSchema`, in order), every command result (environment checks
 * excluded — they are never stubbed, §3.2), and every GitHub read payload
 * (by executor id) — so a real model's own replies become a rehearsal's
 * stand-in data at no further cost than the run already spent. A failed
 * agent result pairs with its `executorFailure` evidence (same
 * `operationId`) for the fail reply's summary.
 */
export async function recordScenario(runRef: string, options: { stateRoot?: string } = {}): Promise<RecordedScenario> {
  const stateDir = await resolveStateDir(runRef, options.stateRoot);
  const loaded = await loadRunState(stateDir);
  // The recorded scenario carries agent outputs and command results whole: read the externalized parts back in.
  const state = { ...loaded, evidence: hydrateEvidence(stateDir, loaded.evidence) };

  const failureSummaries = new Map<string, string>();
  for (const record of state.evidence) {
    const failure = asRecord(asRecord(record.payload)?.executorFailure);
    if (typeof failure?.operationId === "string" && typeof failure.summary === "string") {
      failureSummaries.set(failure.operationId, failure.summary);
    }
  }

  const results: Record<string, RehearsalReply[]> = {};
  const commands: Record<string, RehearsalCommandResult> = {};
  const reads: Record<string, unknown[]> = {};
  // The file-kind evidence a work dispatch's own effects left behind carries
  // no producer at all (the workspace diff that creates it is not itself a
  // job), but it is always recorded immediately after that dispatch's own
  // agent evidence, before the next dispatch's (dispatches are sequential,
  // §4.6) — so it attaches to whichever reply this loop pushed most recently,
  // reset the moment anything else is seen. A supervisor's own diagnostic
  // `observe` during recovery records file evidence the same shape, but never
  // in the same generation as the stale reply it would otherwise attach to
  // (found live: a reenter's own recovery observe of the already-written fix
  // files landed on the prior generation's unrelated review reply) — gate on
  // generation too, not just "most recent," since a dispatch's own effects
  // never cross a generation boundary but a later observe can share one.
  let activeReply: RehearsalReply | undefined;
  let activeReplyGeneration: number | undefined;
  for (const record of state.evidence) {
    const payload = asRecord(record.payload);
    if (payload === undefined) {
      activeReply = undefined;
      continue;
    }
    if (activeReply !== undefined && record.generation !== activeReplyGeneration) {
      activeReply = undefined;
    }
    const producer = asRecord(payload.producer);
    const operationId = typeof producer?.operationId === "string" ? producer.operationId : undefined;

    const codingAgent = asRecord(payload.codingAgent);
    if (record.resultSchema !== undefined && codingAgent !== undefined) {
      const reply: RehearsalReply = codingAgent.status === "completed"
        ? { output: codingAgent.output }
        : { fail: { kind: "exit", summary: (operationId !== undefined ? failureSummaries.get(operationId) : undefined) ?? "recorded failure" } };
      (results[record.resultSchema] ??= []).push(reply);
      activeReply = reply;
      activeReplyGeneration = record.generation;
      continue;
    }
    // A valid/repaired "review"-kind result flattens to its own validated
    // output, producer-stripped — the same shape classifyAgentResult leaves
    // behind (packages/controller/src/loop.ts) and agentRuns()-style lookups
    // already read; a failed review never reaches this flattened shape (it
    // keeps its codingAgent wrapper, handled above), so there is no fail
    // case to recover here.
    if (record.resultSchema !== undefined && record.kind === "review") {
      const { producer: _producer, ...output } = payload;
      const reply: RehearsalReply = { output };
      (results[record.resultSchema] ??= []).push(reply);
      activeReply = reply;
      activeReplyGeneration = record.generation;
      continue;
    }

    if (record.kind === "file" && typeof payload.path === "string" && typeof payload.bytes === "string") {
      if (activeReply !== undefined) (activeReply.effects ??= []).push({ path: payload.path, bytes: payload.bytes });
      continue; // not a reset: more than one file may follow the same dispatch
    }
    if (record.kind === "workspace") continue; // a changed-paths summary of the same effects; nothing new to record

    // The once-per-run preflight and every checkout's own re-preparation both
    // stamp `environment` onto their command evidence (environment.ts); those
    // commands are never stubbed (§3.2), so recording them as replies would
    // only be noise a rehearsal never reads.
    const command = asRecord(payload.command);
    if (command !== undefined && payload.environment === undefined && typeof command.id === "string" && typeof command.exitCode === "number") {
      commands[command.id] = {
        exitCode: command.exitCode,
        stdout: typeof command.stdoutTail === "string" ? command.stdoutTail : "",
        stderr: typeof command.stderrTail === "string" ? command.stderrTail : "",
      };
      activeReply = undefined;
      continue;
    }

    if (payload.github !== undefined && typeof producer?.executorId === "string") {
      (reads[producer.executorId] ??= []).push(payload.github);
    }
    activeReply = undefined;
  }

  const expect: RehearsalExpectation = {
    status: state.status === "succeeded" ? "succeeded" : "stopped",
    receipts: [...new Set(state.receipts.filter((r) => r.valid).map((r) => r.stageId))],
    ...(state.stopReason !== undefined ? { stopReason: state.stopReason } : {}),
    ...(state.recoveryTrigger !== undefined ? { recovery: [state.recoveryTrigger.code] } : {}),
  };

  const scenario: RehearsalScenario = {
    results,
    ...(Object.keys(commands).length > 0 ? { commands } : {}),
    ...(Object.keys(reads).length > 0 ? { reads } : {}),
    expect,
  };
  return { name: state.status === "succeeded" ? "happy" : state.runId, scenario };
}

export interface ProbeReport {
  contract: string;
  assignment: string;
  status: "ok" | "failed";
  summary: string;
  providerCalls: number;
  check?: ContractCheck;
}

/**
 * A throwaway `git worktree` off the task's own pinned commit, outside the
 * operator's real checkout entirely and always force-removed: `probe`
 * dispatches directly to the real runner, with none of a controller run's
 * own post-job scope diff to catch a stray write, and the Pi harness exposes
 * its write/bash tools regardless of `job.readOnly` (prompt guidance there,
 * not an enforced restriction) — so a real model's probe turn must never run
 * against a path the operator actually cares about.
 */
async function withDisposableWorktree<T>(repoPath: string, pinnedHead: string, fn: (worktreePath: string) => Promise<T>): Promise<T> {
  const branch = `graphloom/probe-${randomUUID().slice(0, 8)}`;
  const worktreePath = path.join(os.tmpdir(), `graphloom-probe-worktree-${randomUUID().slice(0, 8)}`);
  await execFileAsync("git", ["worktree", "add", "-b", branch, worktreePath, pinnedHead], { cwd: repoPath });
  try {
    return await fn(worktreePath);
  } finally {
    await execFileAsync("git", ["worktree", "remove", "--force", worktreePath], { cwd: repoPath }).catch(() => undefined);
    await execFileAsync("git", ["worktree", "prune"], { cwd: repoPath }).catch(() => undefined);
    await execFileAsync("git", ["branch", "-D", branch], { cwd: repoPath }).catch(() => undefined);
  }
}

/**
 * L3 (§3.4): does the real model on the real configured harness produce
 * what this contract demands? The only rung that spends provider calls,
 * bounded to `MAX_PROBE_MODEL_CALLS`. The assignment is the real text a
 * rehearsal's own dispatch rendered for this contract, not a guess — a
 * quick rehearsal runs first (stand-in, zero cost) purely to capture it.
 */
export async function probe(
  taskPath: string,
  options: { contract: string; scenario?: string; commands?: "stub" | "run"; offline?: boolean },
  /** Test seam: a runner in place of the real configured one (never used by the CLI). */
  overrideRunner?: Runner,
): Promise<ProbeReport> {
  // A probe cannot work without the runner config: refuse before the rehearsal it starts with (docs/design-release.md §4.5).
  const runnerConfig = overrideRunner === undefined ? await requireRunnerConfig() : undefined;
  const intake = await readTaskIntake(path.resolve(taskPath));
  const definition = await describeBundle(intake);
  const contract = definition.resultContracts?.find((c) => c.name === options.contract);
  if (contract === undefined) {
    const names = (definition.resultContracts ?? []).map((c) => c.name).join(", ") || "(none)";
    throw new Error(`no contract named ${JSON.stringify(options.contract)}; this bundle declares: ${names}`);
  }

  const run = await performRehearsal(taskPath, {
    ...(options.scenario !== undefined ? { scenario: options.scenario } : {}),
    ...(options.commands !== undefined ? { commands: options.commands } : {}),
    ...(options.offline !== undefined ? { offline: options.offline } : {}),
  });
  let recorded: { assignment: string; harness: string; knownReferences?: Record<string, ReferenceSet> } | undefined;
  try {
    recorded = readRecordedAssignment(run.scenarioPath, options.contract);
  } finally {
    await cleanUpRehearsal(run);
  }
  if (recorded === undefined) {
    throw new Error(
      `the rehearsal never dispatched a job naming contract ${JSON.stringify(options.contract)}; is it reached on the ${JSON.stringify(options.scenario ?? "happy")} scenario path?`,
    );
  }
  const { assignment, harness, knownReferences } = recorded;

  const runner = overrideRunner ?? createCliRunner(runnerConfig!);
  let providerCalls = 0;
  const probeDir = await mkdtemp(path.join(os.tmpdir(), "graphloom-probe-"));
  try {
    return await withTaskRepository(intake, (repoPath, pinnedHead) => withDisposableWorktree(repoPath, pinnedHead, async (worktreePath) => {
      const result = await runner.runJob(
        {
          stageId: "probe",
          kind: "agent",
          purpose: "diagnostic",
          readOnly: true,
          instruction: assignment,
          resultSchema: contract.name,
          executor: { id: CODING_AGENT_RUN_ID },
          input: { assignment, harness },
          ...(knownReferences !== undefined ? { knownReferences } : {}),
        },
        {
          runId: "probe",
          operationId: `op-${randomUUID().slice(0, 8)}`,
          generation: 1,
          worktreePath,
          artifactDir: probeDir,
          resultContract: {
            name: contract.name,
            schema: contract.schema,
            ...(contract.references !== undefined ? { references: contract.references } : {}),
            ...(knownReferences !== undefined ? { knownReferences } : {}),
          },
          children: {
            callTool: async () => ({ status: "failed", summary: "probe admits no tools" }),
            reserveModelCall: async () => {
              providerCalls += 1;
              return providerCalls <= MAX_PROBE_MODEL_CALLS;
            },
          },
        },
      );
      const output = result.evidence
        ?.map((e) => (e.payload as { codingAgent?: { output?: unknown } } | undefined)?.codingAgent?.output)
        .find((v) => v !== undefined);
      return {
        contract: contract.name,
        assignment,
        status: result.status === "ok" ? "ok" : "failed",
        summary: result.summary,
        providerCalls,
        ...(output !== undefined ? { check: checkContract(output, contract, knownReferences) } : {}),
      };
    }));
  } finally {
    await rm(probeDir, { recursive: true, force: true });
  }
}
