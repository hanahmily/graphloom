#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * GraphLoom CLI: run | inspect | stats | wait | watch | stop | resume | switch-model | delete | version | doctor | setup | skills
 */
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { createController, loadRunState, resolveStateDir, reconcileManagedRun } from "@graphloom/controller";
import type { GraphRehearsal, TeardownTrigger } from "@graphloom/sdk";
import type { RunReport } from "@graphloom/controller";
import { hubCommand, HUB_USAGE } from "./hub-cli.js";
import { assertManagedMode, launchEndLine, managedMain, routeManagedCommand, type ManagedExecution } from "./hub-managed.js";
import { HUB_REPORT_FILE, HUB_VERDICT_FILE, hubRehearsalRoot, readHubVerdict, recordHubVerdict } from "./hub-rehearsal.js";
import { observeOwnedRun } from "./hub-observe.js";
import { cleanupOwnedRun, teardownOwnedRun } from "./hub-runtime.js";
import { answerFlags, approvalFlags } from "./approval-flags.js";
import { createCliRunner } from "./cli-runner.js";
import { applyRehearsalToolchains, applyToolchains, describePins, resolveTaskToolchains, resumeToolchainRequest, toolchainFlags } from "./toolchains.js";
import { harnessRepairDeps, resolveBundlePath, resolveBundlePathForResume } from "./repair-config.js";
import { switchModelTarget } from "./switch-model.js";
import { check, evaluateKeptRehearsal, keptRehearsalRunner, probe, recordScenario, rehearse, rehearseManaged, rehearseStopAt, replay, resumeRehearsal } from "./rehearsal.js";
import { dispatchToOwner, installHome, recordOwnership, removeOwnershipRecord, selfInstall } from "./ownership.js";
import { loadRunnerConfig, requireRunnerConfig, runnerConfigPath } from "./runner-config.js";
import { discover, probeEnabledSupervisors } from "./discovery.js";
import { doctorReport, formatDoctor, taskProfile, type TaskInputs } from "./doctor.js";
import { declaredTaskToolchains, describeTask } from "./rehearsal.js";
import { SANDBOX_USAGE, sandboxCommand } from "./sandbox.js";
import { loopCommand, LOOP_USAGE } from "./loop-cli.js";
import { loopEvaluateChild } from "./loop-evaluate-child.js";
import { parseTaskNewArgs, taskNew, TASK_NEW_USAGE } from "./task-new.js";
import { SESSION_USAGE, sessionCommand } from "./session.js";
import { locateRun } from "./run-ref.js";
import { isInteractive, runSetup, terminalPrompter } from "./setup.js";
import { onceStopHook, parseDuration, waitForRun, type StopNotice } from "./notify.js";
import { formatRunStats, loadRunStats } from "./stats.js";
import { formatProgress, waitForProgress } from "./progress.js";
import { detachWatch, formatWatch, openWatch, recordWatchRefusal, watchRun, WatchDirRefusal, type WatchReport } from "./watch.js";
import { formatSkillsStatus, installSkills, parseSkillAgent, removeSkills, skillsStatus, updateSkills, type SkillAgent } from "./skills.js";
import { formatVersion, installRoot, versionInfo } from "./version.js";
import { JOB_TIMEOUT_MS, killActiveChildren, runAutoUpdate } from "./auto-update.js";
import {
  loadSupervisorConfig,
  resumeSupervisorPlan,
  type ResumeSupervisorPlan,
  supervisorChooser,
  supervisorFactoryFor,
  supervisorRestore,
} from "./supervisor-config.js";

async function main(args = process.argv.slice(2), launch?: ManagedExecution): Promise<void> {
  const cmd = args[0];
  // The operator resumes a hub run through its hub, so the blockers its graph writes name that command (RunView.resumeCommand).
  const managed = launch === undefined ? undefined : { ...launch, grant: { ...launch.grant, resumeCommand: `graphloom hub resume ${launch.grant.submissionId}` } };
  if (cmd === "hub") { process.exitCode = await hubCommand(args.slice(1)); return; }
  // Internal, not in --help: the hub runs it contained in its own cgroup (docs/design-loop.md section 14.9).
  if (cmd === "__loop-evaluate") { process.exitCode = await loopEvaluateChild(args.slice(1)); return; }
  if (cmd === "__hub-capabilities") { console.log(JSON.stringify({ managedProtocol: 2, executionObservation: 1, monitorSchema: 1, runtime: selfInstall().record })); return; }
  if (cmd === "__hub-managed") { await managedMain(args.slice(1), main); return; }
  if (cmd === "__hub-observe") {
    if ((args.length !== 2 && !(args.length === 3 && args[2] === "--execution-only")) || !path.isAbsolute(args[1]!)) throw new Error("invalid owning-runtime observation request");
    console.log(JSON.stringify(await observeOwnedRun(args[1]!, args[2] === "--execution-only"))); return;
  }
  if (cmd === "__hub-cleanup") {
    if ((args.length !== 4 && !(args.length === 5 && args[4] === "--rehearsal")) || !path.isAbsolute(args[1]!)) throw new Error("invalid owning-runtime cleanup request");
    console.log(JSON.stringify(await cleanupOwnedRun(args[1]!, args[2]!, args[3]!, args[4] === "--rehearsal"))); return;
  }
  if (cmd === "__hub-teardown") {
    const triggers = ["canceled", "run-end"];
    if ((args.length !== 5 && !(args.length === 6 && args[5] === "--rehearsal")) || !path.isAbsolute(args[1]!) || !triggers.includes(args[4]!)) throw new Error("invalid owning-runtime teardown request");
    // A hub rehearsal's run tears down on the runner its launches ran on, kept in its rehearsal root.
    const kept = args[5] === "--rehearsal" ? await keptRehearsalRunner(args[1]!, hubRehearsalRoot(path.dirname(path.dirname(args[1]!)), args[2]!)) : undefined;
    try {
      console.log(JSON.stringify(await teardownOwnedRun(args[1]!, args[2]!, args[3]!, args[4] as TeardownTrigger | "run-end", kept?.runner)));
    } finally { kept?.restore(); }
    return;
  }
  if (cmd === "__hub-reconcile") {
    if (!managed || (args.length !== 2 && !(args.length === 3 && args[2] === "--rehearsal"))) throw new Error("reconciliation requires a managed launch grant");
    const rehearsal = args[2] === "--rehearsal";
    await assertManagedMode(managed.grant, rehearsal);
    // A rehearsal's reconciliation pass drains on the stand-ins its launches ran on, never the operator's harnesses.
    const kept = rehearsal ? await keptRehearsalRunner(args[1]!, hubRehearsalRoot(managed.grant.hubStateDir, managed.grant.runId)) : undefined;
    try {
      const runner = kept?.runner ?? createCliRunner(await requireRunnerConfig());
      console.log(JSON.stringify(await reconcileManagedRun(args[1]!, managed.grant, runner)));
    } finally { kept?.restore(); }
    return;
  }

  // `graphloom <command> --help` (or -h) prints that command's usage and runs nothing.
  if (cmd !== undefined && !OWN_HELP.has(cmd) && args.slice(1).some((a) => a === "--help" || a === "-h")) {
    const usage = commandUsage(cmd);
    if (usage !== undefined) {
      console.log(usage);
      process.exitCode = 0;
      return;
    }
  }

  if (cmd === "version" || cmd === "--version" || cmd === "-V") {
    console.log(formatVersion(installRoot(), args.slice(1)));
    return;
  }

  // The detached daily update check the shim starts (docs/design-release.md §5.4); hidden from help.
  if (cmd === "__auto-update") {
    setTimeout(() => {
      console.log(`${new Date().toISOString()} auto-update: stopped after ${JOB_TIMEOUT_MS} ms`);
      killActiveChildren();
      process.exit(1);
    }, JOB_TIMEOUT_MS).unref();
    await runAutoUpdate();
    return;
  }

  if (cmd === "upgrade" || cmd === "self") {
    console.error(`graphloom ${cmd} is handled by the installed shim (~/.local/bin/graphloom), which runs install.sh in sh; this tree was started directly`);
    process.exitCode = 2;
    return;
  }

  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    printHelp();
    process.exitCode = cmd ? 0 : 1;
    return;
  }

  if (cmd === "doctor") {
    const taskFlag = flagValue(args, "--task");
    if (args.includes("--task") && (taskFlag === undefined || taskFlag.startsWith("--"))) throw new Error("--task needs a task file");
    // The base the task's repository is read at when the task names none: the hub's preflight asks for `remote`, where its
    // submission will start (docs/design-run-hub.md §3.5); otherwise the clone's HEAD, as `graphloom run` starts.
    const baseSource = flagValue(args, "--base-source");
    if (args.includes("--base-source") && baseSource !== "remote" && baseSource !== "local") throw new Error("--base-source needs remote or local");
    if (baseSource !== undefined && taskFlag === undefined) throw new Error("--base-source applies to --task");
    const discovery = await discover();
    let task: TaskInputs | undefined;
    if (taskFlag !== undefined) {
      const taskPath = path.resolve(taskFlag);
      task = await describeTask(taskPath, baseSource === "remote" || baseSource === "local" ? { baseSource } : {}).then(
        (t) => ({ taskPath, definition: t.definition, environment: t.environment, toolchains: t.toolchains, ...(t.config !== undefined ? { profile: taskProfile(taskPath, t.config)! } : {}) }),
        (err: unknown) => ({ taskPath, environment: [], error: err instanceof Error ? err.message : String(err) }),
      );
      // Probe the enabled supervisors as run would for this task: on the models its plugin's hints put first.
      const preference = task.definition?.supervisor;
      if (preference?.models !== undefined && discovery.supervisor.config !== undefined) {
        task.supervisorEnabled = await probeEnabledSupervisors(discovery.supervisor.config, discovery.pi, discovery.env, preference);
      }
    }
    const report = doctorReport(discovery, task);
    console.log(args.includes("--json") ? JSON.stringify(report, null, 2) : formatDoctor(report));
    process.exitCode = report.ok ? 0 : 1;
    return;
  }

  if (cmd === "setup") {
    const yes = args.includes("--yes") || args.includes("-y");
    if (!yes && !isInteractive(args)) {
      console.error("graphloom setup asks its questions on a terminal; in scripts, run graphloom setup --yes to accept the recommendations");
      process.exitCode = 1;
      return;
    }
    const prompter = yes ? undefined : terminalPrompter();
    try {
      const result = await runSetup({ yes, ...(prompter !== undefined ? { prompter } : {}) });
      process.exitCode = result.exitCode;
    } finally {
      prompter?.close();
    }
    return;
  }

  if (cmd === "skills") {
    process.exitCode = await skillsCommand(args.slice(1));
    return;
  }

  if (cmd === "session") {
    process.exitCode = await sessionCommand(args.slice(1), { out: console.log, err: console.error });
    return;
  }

  if (cmd === "task") {
    if (args[1] !== "new") {
      console.error(`usage: ${TASK_NEW_USAGE}`);
      process.exitCode = 2;
      return;
    }
    const parsed = parseTaskNewArgs(args.slice(2));
    if (parsed.error !== undefined) {
      console.error(`graphloom task new: ${parsed.error}\nusage: ${TASK_NEW_USAGE}`);
      process.exitCode = 2;
      return;
    }
    process.exitCode = await taskNew(parsed.options);
    return;
  }

  if (cmd === "loop") {
    process.exitCode = await loopCommand(args.slice(1));
    return;
  }

  if (cmd === "sandbox") {
    process.exitCode = await sandboxCommand(args.slice(1));
    return;
  }

  // A run-scoped command on a run another installed version owns runs there (docs/design-release.md §5.1).
  const self = selfInstall();
  if (!managed && await routeManagedCommand(cmd, args)) return;
  const dispatched = managed ? undefined : await dispatchToOwner(cmd, args, self);
  if (dispatched !== undefined) {
    process.exitCode = dispatched;
    return;
  }

  if (!managed) await firstRunSetup(cmd, args);

  const controller = createController();

  if (cmd === "run") {
    if (managed) await assertManagedMode(managed.grant, false);
    const taskPath = path.resolve(args[1] ?? "task.yaml");
    const stateRootFlag = flagValue(args, "--state-root");
    const stateRoot = stateRootFlag ? path.resolve(stateRootFlag) : undefined;
    const stopHook = armStopHook(args);
    const runnerConfig = await requireRunnerConfig(process.env, (loaded) => stopHook.useConfig(loaded.notify));
    // docs/design-toolchains.md: the graph's declared toolchains with the task's over them, resolved and put on this process's PATH
    // before anything starts, so every process of the run inherits them; the controller pins exactly these at intake.
    // A `from:<file>` toolchain is read at the base intake picks for the task; the controller is handed that base, so the run
    // starts from the very commit the version was read at.
    const declared = await declaredTaskToolchains(taskPath);
    const toolchains = await resolveTaskToolchains(declared.declared, process.env, declared.repository);
    const readBase = toolchains.some((t) => t.source !== undefined) && managed?.base === undefined ? declared.base : undefined;
    applyToolchains(toolchains);
    if (toolchains.length > 0) console.error(`toolchains: ${describePins(toolchains)}`);
    const runner = createCliRunner(runnerConfig);
    const config = managed && process.env.GRAPHLOOM_HUB_NO_SUPERVISOR === "1" ? undefined : await loadSupervisorConfig();
    // design-supervisor-harnesses.md §7.3: --supervisor, then the operator's select, then the plugin's
    // preference, then the operator's order; resolved once the plugin described itself, and pinned at intake.
    const supervisorFlag = flagValue(args, "--supervisor");
    if (args.includes("--supervisor") && (supervisorFlag === undefined || supervisorFlag.startsWith("--"))) throw new Error("--supervisor needs a harness");
    if (supervisorFlag !== undefined && config === undefined) {
      throw new Error(`--supervisor ${supervisorFlag} needs an operator supervisor config that enables it ($GRAPHLOOM_SUPERVISOR_CONFIG or ~/.config/graphloom/supervisor.json)`);
    }
    const bundlePath = await resolveBundlePath(taskPath).catch(() => undefined);
    const report = await controller.run({
      ...hostBuildField(),
      taskPath,
      ...(managed ? { managed: managed.grant, runId: managed.grant.runId } : {}),
      ...(managed?.base !== undefined ? { base: managed.base } : {}),
      ...(readBase !== undefined ? { base: readBase } : {}),
      install: self.record,
      toolchains,
      onRunCreated: async ({ runId, stateDir }) => {
        crashContext = { runId, stateDir };
        // A run started in the background is found by this line (wait, stats and inspect take either).
        console.error(`graphloom: run ${runId} started; state ${stateDir}`);
        await recordOwnership(self, { runId, stateDir, ...(bundlePath !== undefined ? { plugin: bundlePath } : {}) });
        await managed?.created({ runId, stateDir });
      },
      runner,
      ...(stateRoot !== undefined ? { stateRoot } : {}),
      ...(config !== undefined
        ? {
            selectSupervisor: supervisorChooser(config, {
              ...(supervisorFlag !== undefined ? { flag: supervisorFlag } : {}),
              bundlePath: async () => bundlePath ?? (await resolveBundlePath(taskPath)),
              onSelected: (selection, warnings) => {
                console.error(`supervisor: ${selection.harness} (${selection.source}: ${selection.reason})`);
                for (const w of warnings) console.error(`supervisor: ${w}`);
              },
            }),
          }
        : {}),
    });
    console.log(JSON.stringify(report, null, 2));
    if (managed) console.error(launchEndLine(report));
    process.exitCode = report.status === "succeeded" ? 0 : 1;
    await stopHook.fire(stopNotice(report));
    return;
  }

  if (cmd === "inspect") {
    const runRef = await requireRunRef(args[1], "inspect <stateDir|runId>", flagValue(args, "--state-root"));
    const stateRoot = flagValue(args, "--state-root");
    const report = await controller.inspect(
      runRef,
      stateRoot ? { stateRoot: path.resolve(stateRoot) } : undefined,
    );
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (cmd === "stats") {
    const runRef = await requireRunRef(args[1], "stats <stateDir|runId> [--state-root <dir>] [--json]", flagValue(args, "--state-root"));
    const stateRoot = flagValue(args, "--state-root");
    const stats = await loadRunStats(runRef, stateRoot ? path.resolve(stateRoot) : undefined);
    console.log(args.includes("--json") ? JSON.stringify(stats, null, 2) : formatRunStats(stats));
    return;
  }

  if (cmd === "wait") {
    const usage = "wait <stateDir|runId> [--state-root <dir>] [--until stop|progress] [--since <cursor>] [--timeout <dur>] [--json]";
    const runRef = await requireRunRef(args[1], usage, flagValue(args, "--state-root"));
    const stateRootFlag = flagValue(args, "--state-root");
    const stateRoot = stateRootFlag ? path.resolve(stateRootFlag) : undefined;
    const timeout = flagValue(args, "--timeout");
    const until = flagValue(args, "--until") ?? "stop";
    if (until !== "stop" && until !== "progress") throw new Error(`--until must be "stop" or "progress", not ${JSON.stringify(until)}`);
    // An empty cursor (a watcher's first wait, `--since "$(cat cursor)"`) is no cursor.
    const sinceFlag = flagValue(args, "--since");
    if (args.includes("--since") && (sinceFlag === undefined || sinceFlag.startsWith("--"))) throw new Error("--since needs a cursor");
    const since = sinceFlag === "" ? undefined : sinceFlag;
    if (since !== undefined && until !== "progress") throw new Error("--since needs --until progress");
    if (until === "progress") {
      const progress = await waitForProgress(runRef, {
        ...(stateRoot !== undefined ? { stateRoot } : {}),
        ...(timeout !== undefined ? { timeoutMs: parseDuration(timeout) } : {}),
        ...(since !== undefined ? { since } : {}),
      });
      console.log(args.includes("--json") ? JSON.stringify(progress, null, 2) : formatProgress(progress));
      if (progress.outcome === "timeout") process.exitCode = 2;
      if (progress.outcome === "orphaned") {
        console.error(`run is recorded as running but ${progress.detail}; the controller died without recording a stop. \`graphloom resume\` takes it over.`);
        process.exitCode = 3;
      }
      return;
    }
    const result = await waitForRun(runRef, {
      ...(stateRoot !== undefined ? { stateRoot } : {}),
      ...(timeout !== undefined ? { timeoutMs: parseDuration(timeout) } : {}),
    });
    if (result.outcome === "timeout") {
      console.error(`timed out: run is still running (${result.stateDir})`);
      process.exitCode = 2;
      return;
    }
    const stats = await loadRunStats(result.stateDir);
    console.log(args.includes("--json") ? JSON.stringify(stats, null, 2) : formatRunStats(stats));
    if (result.outcome === "orphaned") {
      console.error(`run is recorded as running but ${result.detail}; the controller died without recording a stop. \`graphloom resume\` takes it over.`);
      process.exitCode = 3;
    }
    return;
  }

  if (cmd === "watch") {
    const usage = "watch <stateDir|runId> [--state-root <dir>] [--dir <path>] [--until report|stop] [--timeout <dur>] [--heartbeat <dur>] [--notify <command>] [--json] [--detach]";
    const runRef = await requireRunRef(args[1], usage, flagValue(args, "--state-root"));
    const stateRootFlag = flagValue(args, "--state-root");
    const until = flagValue(args, "--until") ?? "report";
    if (until !== "report" && until !== "stop") throw new Error(`--until must be "report" or "stop", not ${JSON.stringify(until)}`);
    const timeout = flagValue(args, "--timeout");
    const heartbeat = flagValue(args, "--heartbeat");
    // Parsed here, before a detach, so a bad duration fails in the foreground.
    const timeoutMs = timeout !== undefined ? parseDuration(timeout) : undefined;
    const heartbeatMs = heartbeat !== undefined ? parseDuration(heartbeat) : undefined;
    const notify = flagValue(args, "--notify");
    if (args.includes("--notify") && (notify === undefined || notify === "")) throw new Error("--notify needs a shell command");
    const json = args.includes("--json");
    const dirFlag = flagValue(args, "--dir");
    const where = { ...(stateRootFlag ? { stateRoot: path.resolve(stateRootFlag) } : {}), ...(dirFlag !== undefined ? { dir: dirFlag } : {}) };
    // A refusal (another run's watch in the directory) is said here, on stderr with exit 1, and kept in that
    // directory's watch.log, so a watch started in the background leaves it somewhere to be read.
    const refused = async (err: unknown): Promise<never> => {
      if (err instanceof WatchDirRefusal) await recordWatchRefusal(err);
      throw err;
    };
    if (args.includes("--detach")) {
      // Everything that can refuse is checked before anything is detached, so the starting command sees it.
      const opened = await openWatch(runRef, where).catch(refused);
      const detached = await detachWatch(opened.dir, [...args.filter((a) => a !== "--detach"), ...(dirFlag === undefined ? ["--dir", opened.dir] : [])]);
      console.log(`watching run ${opened.state.runId} in the background (pid ${detached.pid}); its files and output are in ${opened.dir} (watch.log)`);
      return;
    }
    const show = (r: WatchReport): void => console.log(json ? JSON.stringify(r) : `${r.message}\n`);
    const result = await watchRun(runRef, {
      ...where,
      until,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(heartbeatMs !== undefined ? { heartbeatMs } : {}),
      ...(notify !== undefined ? { notify } : {}),
      // A detached watch streams each report; a one-shot one prints its result.
      ...(until === "stop" ? { onReport: show } : {}),
    }).catch(refused);
    if (until === "report" || result.reports.length === 0) {
      console.log(json ? JSON.stringify({ outcome: result.outcome, reports: result.reports, summary: result.summary }, null, 2) : formatWatch(result));
    }
    if (result.outcome === "timeout") process.exitCode = 2;
    if (result.outcome === "orphaned") process.exitCode = 3;
    return;
  }

  if (cmd === "stop") {
    const runRef = await requireRunRef(args[1], "stop <stateDir|runId>", flagValue(args, "--state-root"));
    const stateRoot = flagValue(args, "--state-root");
    const report = await controller.stop(
      runRef,
      stateRoot ? { stateRoot: path.resolve(stateRoot) } : undefined,
    );
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (cmd === "resume") {
    const usage = "resume <stateDir|runId> [--state-root <dir>] [--supervisor <harness> [--reason <text>]] [--upgrade] [--update-plugin] [--update-executors] [--toolchain <name>=<version> ...] [--reconciled] [--approve <id> [--input <name>=<value> ...] | --decline <id> [--reason <text>] | --answer <question-id> --text <answer>] [--recheck <requirement>] [--rehearsal] [--on-stop <command>]";
    if (!args[1] || args[1].startsWith("--")) await requireRunRef(args[1], usage, undefined);
    // Looked up now, awaited where the run is needed: a run that is not found still fires the stop hook as a crash.
    const located = requireRunRef(args[1], usage, flagValue(args, "--state-root"));
    located.catch(() => undefined);
    const stateRoot = flagValue(args, "--state-root");
    const approval = approvalFlags(args);
    const answer = answerFlags(args);
    // `--upgrade` moves the run to this GraphLoom first (§5.2), and moves its ownership record with it.
    const upgrade = args.includes("--upgrade")
      ? {
          install: self.record,
          onMoved: async (moved: { runId: string; stateDir: string; bundlePath: string }) => {
            if (self.home !== undefined) await recordOwnership(self, { runId: moved.runId, stateDir: moved.stateDir, plugin: moved.bundlePath });
            else await removeOwnershipRecord(installHome(self), moved.runId, moved.stateDir).catch(() => undefined);
          },
        }
      : undefined;
    if (managed) await assertManagedMode(managed.grant, args.includes("--rehearsal"));
    if (args.includes("--rehearsal") && answer !== undefined) throw new Error("--answer answers a real run's supervisor; a rehearsal's supervisor is its scenario's script");
    const recheckFlag = flagValue(args, "--recheck");
    if (args.includes("--recheck") && (recheckFlag === undefined || recheckFlag.startsWith("--") || recheckFlag === "")) throw new Error("--recheck needs a requirement id");
    if (args.includes("--rehearsal") && recheckFlag !== undefined) throw new Error("--recheck runs a real run's check again; a rehearsal replays its scenario");
    if (args.includes("--rehearsal")) {
      // A rehearsal's kept run continues on its own stand-ins (docs/design-release.md §6 step 8.7); no runner config is read.
      // A hub rehearsal submission's scratch lives under its hub (docs/design-run-hub.md §12).
      const runRef = await located;
      const rehearsalRoot = managed ? hubRehearsalRoot(managed.grant.hubStateDir, managed.grant.runId) : undefined;
      // An answer the scenario rehearses continues it (docs/design-graph-rehearsal.md §4.4): its verdict is judged anew,
      // so the hub's recorded one is superseded (and pending until the continuation stops on its own).
      let answered = false;
      const report = await resumeRehearsal(runRef, {
        onAnswer: () => { answered = true; },
        ...(rehearsalRoot !== undefined ? { supersedes: [path.join(rehearsalRoot, HUB_VERDICT_FILE), path.join(rehearsalRoot, HUB_REPORT_FILE)] } : {}),
        ...(stateRoot ? { stateRoot: path.resolve(stateRoot) } : {}),
        ...(upgrade !== undefined ? { upgrade } : {}),
        ...(args.includes("--update-plugin") ? { updatePlugin: true } : {}),
        ...(args.includes("--update-executors") ? { updateExecutors: true } : {}),
        ...(args.includes("--reconciled") ? { reconciled: true } : {}),
        ...(approval !== undefined ? { approval } : {}),
        ...(managed && rehearsalRoot !== undefined ? { managed: { grant: managed.grant, rehearsalRoot } } : {}),
      });
      console.log(JSON.stringify(report, null, 2));
      if (!managed && answered) {
        // The scenario continued with the answer: its verdict now, judged against the answer's expectation.
        const kept = await evaluateKeptRehearsal(report.stateDir, path.dirname(path.dirname(report.stateDir)));
        console.error(`graphloom: rehearsal verdict ${kept.report.verdict}${kept.report.blocker !== undefined ? `: ${kept.report.blocker.boundary} ${kept.report.blocker.reason.replace(/\s+/g, " ").slice(0, 300)}` : ""}`);
      }
      if (managed && rehearsalRoot !== undefined) {
        // A rehearsal interrupted before its run stopped on its own gets its verdict now; a recorded one stays.
        if (await readHubVerdict(managed.grant.hubStateDir, managed.grant.runId) === undefined) {
          const kept = await evaluateKeptRehearsal(report.stateDir, rehearsalRoot);
          const verdict = await recordHubVerdict(rehearsalRoot, kept.report, kept.state, managed.grant.launchId);
          if (verdict !== undefined) console.error(`graphloom: rehearsal verdict ${verdict.verdict}`);
        }
        console.error(launchEndLine(report));
      }
      process.exitCode = report.status === "succeeded" ? 0 : 1;
      return;
    }
    const stopHook = armStopHook(args, {
      runId: path.basename(args[1]!),
      stateDir: located.catch(() => ""),
    });
    const runnerConfig = await requireRunnerConfig(process.env, (loaded) => stopHook.useConfig(loaded.notify));
    const runRef = await located;
    const toolchainMoves = toolchainFlags(args);
    const pinnedState = await loadRunState(await resolveStateDir(runRef, stateRoot ? path.resolve(stateRoot) : undefined));
    // A finished run only reports itself; an unfinished one runs on its pinned toolchains (docs/design-toolchains.md).
    const toolchainRequest = pinnedState.status === "succeeded" || pinnedState.status === "failed"
      ? undefined
      : await resumeToolchainRequest(pinnedState.toolchains ?? [], toolchainMoves);
    applyToolchains(toolchainRequest?.pins ?? []);
    if (toolchainRequest !== undefined && toolchainRequest.pins.length > 0) console.error(`toolchains: ${describePins(toolchainRequest.pins)}`);
    const runner = createCliRunner(runnerConfig);
    const config = managed && process.env.GRAPHLOOM_HUB_NO_SUPERVISOR === "1" ? undefined : await loadSupervisorConfig();
    const resolvedRoot = stateRoot ? path.resolve(stateRoot) : undefined;
    const supervisorFlag = flagValue(args, "--supervisor");
    if (args.includes("--supervisor") && (supervisorFlag === undefined || supervisorFlag.startsWith("--"))) throw new Error("--supervisor needs a harness");
    // --reason belongs to a supervisor transition or to a decline, never both.
    if (approval !== undefined && args.includes("--supervisor") && args.includes("--reason")) {
      throw new Error("--reason answers either --supervisor or --decline, not both in one resume; resume once for each");
    }
    const transitionReason = approval !== undefined ? undefined : flagValue(args, "--reason");
    // The supervisor and its repair reviewer run on the harness the run is pinned to (§7.4, §7.5);
    // --supervisor moves the pin, recorded as a transition.
    const current = await loadRunState(await resolveStateDir(runRef, resolvedRoot));
    // A finished run only reports itself on resume; its supervisor is not consulted.
    const finished = current.status === "succeeded" || current.status === "failed";
    const plan: ResumeSupervisorPlan = finished
      ? {}
      : await resumeSupervisorPlan(config, current, {
          ...(supervisorFlag !== undefined ? { flag: supervisorFlag } : {}),
          ...(transitionReason !== undefined ? { reason: transitionReason } : {}),
        });
    if (plan.pin?.transition !== undefined) console.error(`supervisor: ${plan.pin.transition.from} -> ${plan.pin.transition.to} (${plan.pin.transition.reason})`);
    const report = await controller.resume({
      ...(managed ? { managed: managed.grant } : {}),
      runRef,
      runner,
      ...hostBuildField(),
      ...(stateRoot ? { stateRoot: path.resolve(stateRoot) } : {}),
      ...(args.includes("--update-plugin") ? { updatePlugin: true } : {}),
      ...(args.includes("--update-executors") || upgrade !== undefined ? { updateExecutors: true } : {}),
      ...(upgrade !== undefined ? { upgrade } : {}),
      ...(args.includes("--reconciled") ? { reconciled: true } : {}),
      ...(approval !== undefined ? { approval } : {}),
      ...(answer !== undefined ? { answer } : {}),
      ...(recheckFlag !== undefined ? { recheck: { requirementId: recheckFlag } } : {}),
      ...(toolchainRequest !== undefined ? { toolchains: toolchainRequest } : {}),
      // The controller has no restore of its own: a run's supervisor binding
      // is restored on the harness it is pinned to, with or without a config.
      restoreSupervisor: supervisorRestore(plan.config ?? config),
      ...(plan.pin !== undefined && managed?.grant.automatic !== true ? { supervisorPin: plan.pin } : {}),
      ...(plan.config !== undefined && plan.harness !== undefined
        ? {
            supervisorFactory: supervisorFactoryFor(plan.config, plan.harness),
            repair: harnessRepairDeps(plan.harness, plan.config, await resolveBundlePathForResume(runRef, resolvedRoot)),
          }
        : {}),
    });
    console.log(JSON.stringify(report, null, 2));
    if (managed) console.error(launchEndLine(report));
    process.exitCode = report.status === "succeeded" ? 0 : 1;
    await stopHook.fire(stopNotice(report));
    return;
  }

  if (cmd === "delete") {
    const runRef = await requireRunRef(args[1], "delete <stateDir|runId> [--state-root <dir>] [--force]", flagValue(args, "--state-root"));
    const stateRoot = flagValue(args, "--state-root");
    // The run-end teardown a run still owes (docs §20) runs with the operator's runner before anything is removed.
    const runnerConfig = await loadRunnerConfig().catch(() => undefined);
    const report = await controller.delete(runRef, {
      ...(stateRoot ? { stateRoot: path.resolve(stateRoot) } : {}),
      force: args.includes("--force"),
      ...(runnerConfig !== undefined ? { teardown: { runner: createCliRunner(runnerConfig) } } : {}),
    });
    await removeOwnershipRecord(installHome(self), report.runId, report.stateDir).catch(() => undefined);
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (cmd === "switch-model") {
    const usage = "switch-model <stateDir|runId> <model> --reason <text> [--state-root <dir>]";
    const runRef = await requireRunRef(args[1], usage, flagValue(args, "--state-root"));
    const reason = flagValue(args, "--reason");
    if (!args[2] || !reason) {
      console.error(`usage: graphloom ${usage}`);
      process.exitCode = 1;
      return;
    }
    const stateRoot = flagValue(args, "--state-root");
    const resolvedRoot = stateRoot ? path.resolve(stateRoot) : undefined;
    // Only a model of the harness the run is pinned to (design-supervisor-harnesses.md §4.4).
    const target = switchModelTarget(args[2], await loadSupervisorConfig(), await loadRunState(await resolveStateDir(runRef, resolvedRoot)));
    await controller.switchModel(runRef, { ...target, reason }, resolvedRoot !== undefined ? { stateRoot: resolvedRoot } : undefined);
    console.log(`switch to ${target.provider}/${target.modelId} requested; applied before the run's next supervisor prompt`);
    return;
  }

  if (cmd === "check") {
    const taskPath = path.resolve(args[1] ?? "task.yaml");
    const report = await check(taskPath);
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.ok ? 0 : 1;
    return;
  }

  if (cmd === "rehearse" && managed) {
    // The initial launch of a hub rehearsal submission (docs/design-run-hub.md §12): the settings are the
    // captured input's, the run ID and grant the hub's, and the scratch stays under the hub with the run.
    const settings = (await assertManagedMode(managed.grant, true))!;
    const stateRootFlag = flagValue(args, "--state-root");
    if (args[1] === undefined || stateRootFlag === undefined) throw new Error("a managed rehearsal needs its task and --state-root");
    const rehearsalRoot = hubRehearsalRoot(managed.grant.hubStateDir, managed.grant.runId);
    await rehearsalToolchains(path.resolve(args[1]), settings.commands);
    const { report, runReport, state, stopped } = await rehearseManaged(path.resolve(args[1]), {
      ...(settings.scenario !== undefined ? { scenario: settings.scenario } : {}),
      ...(settings.commands !== undefined ? { commands: settings.commands } : {}),
      ...(settings.offline === true ? { offline: true } : {}),
      ...(settings.stopAt !== undefined ? { stopAt: settings.stopAt } : {}),
      managed: { grant: managed.grant, rehearsalRoot, stateRoot: path.resolve(stateRootFlag) },
      install: self.record,
      onRunCreated: async ({ runId, stateDir }) => {
        crashContext = { runId, stateDir };
        console.error(`graphloom: rehearsal run ${runId} started; state ${stateDir}`);
        await recordOwnership(self, { runId, stateDir });
        await managed.created({ runId, stateDir });
      },
    });
    const verdict = await recordHubVerdict(rehearsalRoot, report, state, managed.grant.launchId, stopped);
    console.log(JSON.stringify(stopped ?? report, null, 2));
    console.error(verdict !== undefined ? `graphloom: rehearsal verdict ${verdict.verdict}` : "graphloom: rehearsal verdict pending: the run was interrupted before it stopped on its own");
    console.error(launchEndLine(runReport));
    process.exitCode = runReport.status === "succeeded" ? 0 : 1;
    return;
  }

  if (cmd === "rehearse") {
    const recordFrom = flagValue(args, "--record-from");
    if (recordFrom !== undefined) {
      const stateRoot = flagValue(args, "--state-root");
      const recorded = await recordScenario(recordFrom, stateRoot ? { stateRoot: path.resolve(stateRoot) } : {});
      const name = flagValue(args, "--name") ?? recorded.name;
      const rehearsal: GraphRehearsal = { scenarios: { [name]: recorded.scenario } };
      const out = JSON.stringify(rehearsal, null, 2);
      const outPath = flagValue(args, "--out");
      if (outPath !== undefined) await writeFile(path.resolve(outPath), `${out}\n`, "utf8");
      console.log(out);
      return;
    }
    const taskPath = path.resolve(args[1] ?? "task.yaml");
    const scenario = flagValue(args, "--scenario");
    const commands = requireCommandsMode(args);
    await rehearsalToolchains(taskPath, commands);
    const stopAt = flagValue(args, "--stop-at");
    if (args.includes("--stop-at")) {
      if (stopAt === undefined || stopAt.startsWith("--")) throw new Error("--stop-at needs a stage name or id");
      const plugin = await resolveBundlePath(taskPath).catch(() => undefined);
      const stopped = await rehearseStopAt(taskPath, stopAt, {
        ...(scenario !== undefined ? { scenario } : {}),
        ...(commands !== undefined ? { commands } : {}),
        offline: args.includes("--offline"),
        synthesized: args.includes("--synthesized"),
        adversarial: args.includes("--adversarial"),
        install: self.record,
        onRunCreated: ({ runId, stateDir }) => recordOwnership(self, { runId, stateDir, ...(plugin !== undefined ? { plugin } : {}) }),
      });
      console.log(JSON.stringify(stopped, null, 2));
      process.exitCode = stopped.ok ? 0 : 1;
      return;
    }
    const report = await rehearse(taskPath, {
      ...(scenario !== undefined ? { scenario } : {}),
      ...(commands !== undefined ? { commands } : {}),
      keep: args.includes("--keep"),
      offline: args.includes("--offline"),
      synthesized: args.includes("--synthesized"),
      adversarial: args.includes("--adversarial"),
    });
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.verdict === "not-ready" ? 1 : 0;
    return;
  }

  if (cmd === "replay") {
    const runRef = await requireRunRef(args[1], "replay <stateDir|runId> [--state-root <dir>]", flagValue(args, "--state-root"));
    const stateRoot = flagValue(args, "--state-root");
    const report = await replay(runRef, stateRoot ? { stateRoot: path.resolve(stateRoot) } : {});
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (cmd === "probe") {
    const usage = "probe <task.yaml> --contract <name> [--scenario <name>] [--commands <stub|run>]";
    const taskPath = path.resolve(args[1] ?? "task.yaml");
    const contract = flagValue(args, "--contract");
    if (!contract) {
      console.error(`usage: graphloom ${usage}`);
      process.exitCode = 1;
      return;
    }
    const scenario = flagValue(args, "--scenario");
    const commands = requireCommandsMode(args);
    await rehearsalToolchains(taskPath, commands);
    const report = await probe(taskPath, {
      contract,
      ...(scenario !== undefined ? { scenario } : {}),
      ...(commands !== undefined ? { commands } : {}),
      offline: args.includes("--offline"),
    });
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.status === "ok" && report.check?.status !== "invalid" ? 0 : 1;
    return;
  }

  console.error(`unknown command: ${cmd}`);
  printHelp();
  process.exitCode = 1;
}

/** The commands that look for the runner config first (docs/design-release.md §4.5). */
const FIRST_RUN_COMMANDS: ReadonlySet<string> = new Set(["run", "resume", "probe", "check", "rehearse"]);

/**
 * Automatic first run (§4.5): with no runner config at the default path, an
 * interactive invocation starts the guided setup and then continues with the
 * new configuration; if setup is declined or fails, the command continues as
 * it would with none. A non-interactive one never prompts: `check` and
 * `rehearse` say so on stderr and continue, and `run`, `resume`, and `probe`
 * refuse when they read the config. A missing file named by
 * `GRAPHLOOM_RUNNER_CONFIG` is an error and never starts setup.
 */
async function firstRunSetup(cmd: string, args: string[]): Promise<void> {
  if (!FIRST_RUN_COMMANDS.has(cmd)) return;
  // These forms read no runner config.
  if (cmd === "resume" && args.includes("--rehearsal")) return;
  if (cmd === "rehearse" && args.includes("--record-from")) return;
  const { file, explicit } = runnerConfigPath();
  if (explicit || existsSync(file)) return;
  if (!isInteractive(args)) {
    if (cmd === "check" || cmd === "rehearse") {
      console.error(`graphloom: no runner config at ${file}; harness capabilities are not checked. Run graphloom setup (graphloom setup --yes in scripts).`);
    }
    return;
  }
  console.log(`graphloom: no runner config at ${file}; starting graphloom setup, then ${cmd} continues.`);
  const prompter = terminalPrompter();
  try {
    const result = await runSetup({ prompter });
    console.log(result.exitCode === 0 && existsSync(file) ? `graphloom: setup done; continuing with ${cmd}.` : `graphloom: setup did not write a runner config; ${cmd} continues without one.`);
  } catch (err) {
    console.error(`graphloom: setup failed (${err instanceof Error ? err.message : String(err)}); ${cmd} continues without a runner config.`);
  } finally {
    prompter.close();
  }
}

interface CrashContext {
  runId: string;
  stateDir: string | Promise<string>;
}

let crashHook: ReturnType<typeof onceStopHook> | undefined;
let crashContext: CrashContext | undefined;

/**
 * The hook for this `run`/`resume`, armed before any config is read so an
 * explicit `--on-stop` also covers a config failure; `notify.onStop` fills in
 * through `useConfig` once the config validates. Also armed for a crash.
 */
function armStopHook(args: string[], context?: CrashContext): ReturnType<typeof onceStopHook> {
  const flag = flagValue(args, "--on-stop");
  if (args.includes("--on-stop") && (flag === undefined || flag.startsWith("--") || flag.trim() === "")) {
    throw new Error("--on-stop needs a command");
  }
  const hook = onceStopHook(flag);
  crashHook = hook;
  crashContext = context;
  return hook;
}

function stopNotice(report: RunReport): StopNotice {
  return {
    runId: report.runId,
    status: report.status,
    ...(report.stopReason !== undefined ? { stopReason: report.stopReason } : report.blocker !== undefined ? { stopReason: report.blocker } : {}),
    ...(report.stopRetryable !== undefined ? { stopRetryable: report.stopRetryable } : {}),
    stateDir: report.stateDir,
    report,
  };
}

/** Best effort: tell the on-stop hook the CLI died. Never throws. */
async function notifyCrash(err: unknown): Promise<void> {
  if (crashHook === undefined) return;
  const message = err instanceof Error ? err.message : String(err);
  const stateDir = (await Promise.resolve(crashContext?.stateDir).catch(() => "")) ?? "";
  const runId = crashContext?.runId ?? "";
  await crashHook.fire({
    runId,
    status: "crashed",
    stopReason: message,
    stateDir,
    report: { runId, status: "crashed", stopReason: message, ...(stateDir ? { stateDir } : {}) },
  });
}

/**
 * The state directory a run-scoped command's `<stateDir|runId>` names: a run ID under --state-root when given, else
 * under the default state root, then the run hub's runs (run-ref.ts); an operator-facing error when it is nowhere.
 */
async function requireRunRef(value: string | undefined, usage: string, stateRoot: string | undefined): Promise<string> {
  if (!value || value.startsWith("--")) {
    console.error(`usage: graphloom ${usage}`);
    process.exitCode = 1;
    throw new Error(`usage: graphloom ${usage}`);
  }
  return locateRun(value, stateRoot);
}

/** `graphloom skills list|install|update|remove` (docs/design-agent-skills.md §3). */
async function skillsCommand(args: string[]): Promise<number> {
  const usage = "usage: graphloom skills list|install|update|remove [<name>...] [--agent claude-code|codex|opencode] [--dir <dir>] [--force] [--quiet] [--json]";
  const sub = args[0];
  const valued = new Set(["--agent", "--dir"]);
  const agents: SkillAgent[] = [];
  const names: string[] = [];
  let dir: string | undefined;
  for (let i = 1; i < args.length; i++) {
    const a = args[i]!;
    if (valued.has(a)) {
      const v = args[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value`);
      if (a === "--agent") agents.push(parseSkillAgent(v));
      else dir = v;
    } else if (a === "--force" || a === "--quiet" || a === "--json") {
      continue;
    } else if (a.startsWith("-")) {
      throw new Error(`unknown option ${a}; ${usage}`);
    } else {
      names.push(a);
    }
  }
  const options = { agents, ...(dir !== undefined ? { dir } : {}), names, force: args.includes("--force") };
  if (sub === "list") {
    const status = await skillsStatus(options);
    console.log(args.includes("--json") ? JSON.stringify(status, null, 2) : formatSkillsStatus(status));
    return 0;
  }
  if (sub === "install") {
    await installSkills(options);
    return 0;
  }
  if (sub === "update") {
    if (names.length > 0) throw new Error("graphloom skills update refreshes every installed copy; it takes no names");
    await updateSkills({ ...options, quiet: args.includes("--quiet") });
    return 0;
  }
  if (sub === "remove") {
    await removeSkills(options);
    return 0;
  }
  console.error(usage);
  return 1;
}

/** A rehearsal's toolchains: its graph's declared ones with its task file's over them (docs/design-toolchains.md). */
async function rehearsalToolchains(taskPath: string, commands: "stub" | "run" | undefined): Promise<void> {
  const { declared, repository } = await declaredTaskToolchains(taskPath);
  await applyRehearsalToolchains(declared, commands, repository);
}

function requireCommandsMode(args: string[]): "stub" | "run" | undefined {
  const value = flagValue(args, "--commands");
  if (value === undefined) return undefined;
  if (value !== "stub" && value !== "run") throw new Error(`--commands must be "stub" or "run", not ${JSON.stringify(value)}`);
  return value;
}

function flagValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  return args[i + 1];
}

function printHelp(): void {
  console.log(helpText());
}

/** Commands whose own handler answers `--help` (`graphloom hub <command> --help` describes one hub command). */
const OWN_HELP: ReadonlySet<string> = new Set(["hub"]);

/**
 * `graphloom <command> --help` (or `-h`) for a command `graphloom --help`
 * lists: that command's usage lines from the help, or undefined when the
 * command is not one of them (an unknown command still says so).
 */
function commandUsage(cmd: string): string | undefined {
  // The usage blocks only ("Usage:", "Run hub (...):", ...): a heading line ending in ":" through the next blank line.
  const usageLines: string[] = [];
  let inBlock = false;
  for (const line of helpText().split("\n")) {
    if (line.trim() === "") inBlock = false;
    else if (!line.startsWith(" ") && line.endsWith(":")) inBlock = true;
    else if (inBlock) usageLines.push(line.trim());
  }
  const lines = usageLines.filter((line) => line === `graphloom ${cmd}` || line.startsWith(`graphloom ${cmd} `));
  return lines.length > 0 ? `Usage:\n${lines.map((line) => `  ${line}`).join("\n")}` : undefined;
}

function helpText(): string {
  return `graphloom — TypeScript harness

Usage:
  graphloom run <task.yaml> [--state-root <dir>] [--supervisor <harness>] [--on-stop <command>]
  graphloom check <task.yaml>
  ${TASK_NEW_USAGE}
  ${LOOP_USAGE.join("\n  ")}
  ${SESSION_USAGE.join("\n  ")}
  graphloom rehearse <task.yaml> [--scenario <name>] [--commands <stub|run>] [--offline] [--synthesized] [--adversarial] [--keep] [--stop-at <stage>]
  graphloom rehearse --record-from <stateDir|runId> [--state-root <dir>] [--name <name>] [--out <path>]
  graphloom replay <stateDir|runId> [--state-root <dir>]
  graphloom probe <task.yaml> --contract <name> [--scenario <name>] [--commands <stub|run>] [--offline]
  graphloom inspect <stateDir|runId> [--state-root <dir>]
  graphloom stats <stateDir|runId> [--state-root <dir>] [--json]
  graphloom wait <stateDir|runId> [--state-root <dir>] [--until stop|progress] [--since <cursor>] [--timeout <dur>] [--json]
  graphloom watch <stateDir|runId> [--state-root <dir>] [--dir <path>] [--until report|stop] [--timeout <dur>] [--heartbeat <dur>] [--notify <command>] [--json] [--detach]
  graphloom stop <stateDir|runId> [--state-root <dir>]
  graphloom resume <stateDir|runId> [--state-root <dir>] [--supervisor <harness> [--reason <text>]] [--upgrade] [--update-plugin] [--update-executors] [--toolchain <name>=<version> ...] [--reconciled] [--approve <id> [--input <name>=<value> ...] | --decline <id> [--reason <text>] | --answer <question-id> --text <answer>] [--recheck <requirement>] [--rehearsal] [--on-stop <command>]
  graphloom switch-model <stateDir|runId> <model> --reason <text> [--state-root <dir>]
  graphloom delete <stateDir|runId> [--state-root <dir>] [--force]
  graphloom version [--json | --root]
  graphloom doctor [--task <task.yaml> [--base-source remote|local]] [--json]
  graphloom setup [--yes]
  ${SANDBOX_USAGE}
  graphloom skills list [--agent <claude-code|codex|opencode>] [--dir <dir>] [--json]
  graphloom skills install [<name>...] [--agent <claude-code|codex|opencode>] [--dir <dir>] [--force]
  graphloom skills update [--agent <claude-code|codex|opencode>] [--dir <dir>] [--quiet]
  graphloom skills remove [<name>...] [--agent <claude-code|codex|opencode>] [--dir <dir>] [--force]

Run hub (docs/design-run-hub.md; graphloom hub <command> --help describes one command):
  ${HUB_USAGE.join("\n  ")}

hub submit --rehearsal makes a rehearsal submission (docs/design-run-hub.md §12): the hub queues, launches,
contains, continues, stops and retains it like any submission, but its run runs on rehearse's stand-ins (scripted
agents and supervisor, stubbed commands; --scenario, --commands stub|run and --offline as for rehearse), with no
provider calls. hub resume continues it as a rehearsal, at the script's next decision; hub list --json and hub
inspect show its verdict. A real submission refuses the rehearsal settings, and never resumes as a rehearsal.

session list shows a run's recorded agent sessions; session open forks one in your own terminal (Claude Code or
Codex, under the job's confinement with the checkout read-only) and records the conversation when the agent
exits, as an operator conversation a later open continues (--from-original starts again from the job's session).

resume --approve <id> records the operator's decision on an approval the graph declared; an approval that declares inputs takes
one --input <name>=<value> for each value it asks for (pr-review: --approve review-layer --input areas=A3,A17), which the
controller checks against the declared name and pattern and records with the approval for the graph to read; an approve that
leaves out an input the approval declares required is refused and records nothing. inspect lists a stop's pending approvals
(pendingApprovals: each input's name, pattern, description and whether it is required); graphloom hub inspect <submission>
shows them for a hub run. --decline <id> [--reason <text>] takes no input.

resume --answer <question-id> --text <answer> answers the question a stop asked, the supervisor's or the graph's
(inspect shows it as openQuestion, with both commands): the answer is recorded as evidence and the run continues from its state, worktree and accepted receipts
in a supervisor episode that starts with the question and the answer. --decline <question-id> [--reason <text>] records the
decline and leaves the run stopped. A final supervisor stop that asks no question of its own is answered as question stop.

resume --recheck <requirement> runs the requirement's check again on the current candidate before the graph or the
supervisor is asked anything: the read-only command job of its stage that last produced its evidence, unchanged and
charged as a job, then validates the stage (after an environment fix, say; inspect lists the checks it can run again
as recheckable, and what each recheck did under rechecks). hub resume <submission> --recheck <requirement> does the
same for a hub run. The supervisor asks for the same with validate and rerun.

task new asks the graph's own prepareTask hook what its arguments mean (for pr-review, a pull
request: pr-review owner/repo#N --repo <clone> --profile <name>), validates the plan it returns, fetches
the refs under refs/graphloom/<graph>/ over https with no hook or user configuration, and writes the task.
--dry-run prints the plan and the task and changes nothing; --force replaces an existing task file.

loop add|list|status|rm|enable|disable|tick|decisions|unpark keep a loop's definition in the run hub (they talk to its socket; --socket names another). add captures a
JSON definition file: the definition, a copy of its profile, and the manifest digest and version of the bundle at <the file's
directory>/plugins/<graph>, which must declare a loop key and repository "none". A new loop is disabled, so nothing ticks it until it is enabled.
The same file again changes nothing; a different one for the same name needs --replace, which also repairs an add that did not
finish. status shows the definition digest, whether the bundle is unchanged, changed or missing since the capture, today's starts, live runs, the subjects' generations and their latest decision. rm keeps the loop's state.json, so a loop added again does not reuse a generation.
enable [--dry-run|--rehearsal] and disable set a loop's flag, and an enabled loop ticks on its schedule (the hub checks every 30 s; the next
tick is the last start plus the interval plus up to 10% jitter; enable makes it live, --dry-run records decisions only, --rehearsal
runs it as live on a separate store with rehearsal submissions). disable --all is the kill switch for every loop (a tick in flight
is not interrupted; its loop is disabled when it finishes). tick --dry-run evaluates a loop
once and prints what it would start or skip, writing no intent and submitting nothing; tick (live, for a loop enabled live)
settles unfinished intents, evaluates in the hub's contained child, preflights, and submits each start to the hub under its loop key;
decisions prints the hub's decision log; unpark bumps a subject's generation. --json prints the hub's reply. See graphloom loop --help.

loop evaluate runs a graph's loopCandidates hook (the manifest's loop key names the reads it may ask for, run with the runner
config's read token) in a bubblewrap sandbox (no network, no home, no credentials; it refuses where bubblewrap is not usable)
and prints the candidates it found. Exits 0 candidates (or a replay that reproduced), 1 the evaluator could
not run (usage, a bundle that cannot be looped, a replay that differs), 2 the hook refused the profile, 3 blocked (hook error or
limit), 4 deferred (a read asked to wait; the output names the time). --json prints { outcome, transcript } (a replay verdict, or a failure, as one JSON object); --replay <file>
re-runs the hook on a recorded transcript with no reads and checks its replies are the same.

sandbox pull puts a docker sandbox image, pinned by digest, in the local image
store before a run; a graph's environment check calls it for the image its
profile names, since a sandboxed job runs with --pull never and never pulls.
--check only reports whether the image is present (exit 1 when it is not).
graphloom doctor reports the docker CLI, the daemon, and whether it is rootless.

Installed releases (handled by the shim in ~/.local/bin, docs/design-release.md §4.3):
  graphloom upgrade [<version>] [--no-switch]
  graphloom self list | use <version> | rollback | prune [--dry-run] [--force] | uninstall [--purge-config]

check, rehearse, replay and probe verify a graph can run before spending a
live run's budget (docs/design-graph-rehearsal.md): check is a static check
of the declared data and the environment's tools, for free; rehearse runs the
real controller and harness adapters against stand-in models (Pi, Claude Code
and Codex all have one) answering from the bundle's declared rehearsal
scenario (default "happy"), for zero provider calls; replay re-checks a
recorded run's real evidence against the bundle's *current* code
(reclassifying it, re-running its validators, and asking what advance()
would do next), also for zero provider calls; probe spends real (but
bounded, at most 10) provider calls on the real configured harness, judging
its result against the contract with the real assignment a rehearsal's own
dispatch rendered. check, rehearse and replay need no
$GRAPHLOOM_RUNNER_CONFIG; probe does, same as run.

rehearse and probe default to quick mode (--commands stub): command jobs
answer from the scenario's own stubs instead of actually running (so
make test-ci and friends never execute); environment checks always run for
real in both modes, since they are the graph's own statement of what the
machine must have. --commands run executes every command job for real
instead, verifying the toolchain, build and tests too — slower, but the
full verdict. A plugin whose validators need the same command id to behave
differently per checkout (RED failing, GREEN passing) cannot be fully
rehearsed in quick mode; run it with --commands run. Commands a rehearsal runs
never see the variables that configure its stand-ins (GRAPHLOOM_REHEARSAL_*).

A rehearsal's scratch directory is /tmp/graphloom-rehearsal-<random> (under
$TMPDIR): the scenario, the stand-ins' home, and the rehearsal run's state
(<dir>/state/rehearsal-<id>, with its git worktree on the repository). --keep
leaves it after a ready verdict; not-ready and inconclusive verdicts leave it
too, for inspection. Remove one with
  graphloom delete <dir>/state/rehearsal-<id> --force && rm -rf <dir>
(delete also removes the worktree; plain rm leaves it registered, and
git worktree prune clears that). To clear every kept rehearsal:
  for d in "\${TMPDIR:-/tmp}"/graphloom-rehearsal-*; do
    graphloom delete "$d"/state/rehearsal-* --force; rm -rf "$d"; done

Delete removes a run's worktree, branch and state directory. When its graph
declares a run-end teardown (environment.teardown) the run still owes, delete
runs it first, with the runner config's runner; a teardown that fails, or no
runner config, refuses the delete unless --force. A run that ended (succeeded,
or a final stop) ran its teardown already; inspect shows teardown and
teardownOwed.

Stats reports what a run used, per stage and in total: agent calls, jobs,
budgets (used, left, the run's budget with operator raises, and intake's),
generations, supervisor episodes and remedies. Runs saved before the usage
ledger existed are estimated, and say so (docs/budgets.md).

Notifications: run and resume --on-stop <command> (or "notify": { "onStop":
"<command>", "timeoutMs": 60000 } in the runner config; the flag wins) run the
command through sh -c once, when the run leaves running (succeeded, stopped or
failed), or with status "crashed" when the CLI itself dies with an error. It
gets GRAPHLOOM_RUN_ID, GRAPHLOOM_STATUS, GRAPHLOOM_STOP_REASON,
GRAPHLOOM_STOP_RETRYABLE ("true", "false", or empty) and GRAPHLOOM_STATE_DIR in
its environment and the report JSON on stdin; its stdout goes to stderr. It is
killed after 60s. Its failure is logged to stderr and never changes the run
or the exit code. A SIGKILLed or power-lost CLI cannot fire it.

Wait blocks until the run's durable state is no longer running (it reads the
state and the controller's owner claim, never the process table), then prints
what stats prints. --timeout takes 90s, 10m, 2h (bare numbers are seconds).
Exit 0: the run left running, whatever it became (read the status line). Exit
2: timed out, still running. Exit 3: the state says running but its controller
died without recording a stop (resume takes it over).

Wait --until progress (docs/design-agent-skills.md §2) also returns when
something meaningful happens: a stage entered, receipts accepted or
invalidated, a supervisor episode started or ended (with its one-line reason),
a quota or usage-limit pause (with resetAt), a budget reaching 80% of the run's
budget, a resume, or the stop. --json prints the events, a summary of the run
(status, stage, budgets, waiting states) and a cursor; wait --since <cursor>
reports only what happened after it, so nothing is reported twice or lost.
Exit 0: events, or the run is not running. Exit 2: the timeout elapsed with
nothing to report (--json still prints the unchanged cursor). Exit 3: orphaned,
as above. Exit 1: an error, such as another run's cursor.

Watch (docs/design-agent-skills.md §2.1) is wait --until progress for an agent
that should be woken only when there is something to say: it keeps its cursor
and snapshot in --dir (default .graphloom-watch/<run id>, one per run; a
directory holding another run's watch is refused, exit 1, and the refusal is
also appended to that directory's watch.log) and raises three kinds of
report. move: a stage entered or accepted, a supervisor episode started or
ended, a quota pause started or ended, a resume (moves within 60 seconds are
one report). heartbeat: nothing reported for --heartbeat (default 15m) while
running. attention: the run stopped (reason, retryable or final, blocker), a
reconciliation waits for a human, no new evidence for 45 minutes outside a
quota wait, a budget over 80%, a repeated identical failure, or the controller
died. Each report is a message under 1 KB whose first line is
"[graphloom watch] <kind> · run <id> · <status> · <stage>#<attempt>". --until
report (the default) returns at the first report; --until stop keeps reporting
until the run is no longer running. --notify runs a shell command for each
report with the message on stdin and GRAPHLOOM_WATCH_KIND, GRAPHLOOM_RUN_ID and
GRAPHLOOM_STATUS in its environment; its failure is logged to <dir>/watch.log
and never stops the watch. --json prints { outcome, reports, summary } (one
report per line with --until stop). --detach (with --until stop and --notify)
checks the run and the directory in the foreground, so a refusal reaches the
starting command's stderr with exit 1, then starts the watch in the background
with its output in <dir>/watch.log and exits 0, printing the pid. Exit 0: a
report was printed, or the run stopped. Exit 2: --timeout elapsed with nothing
to report. Exit 3: the controller died with the state still running. Exit 1:
an error.

Version prints the product version: an installed release's version and commit
from its release.json, or <version>-dev+<short sha> in a clone. --json prints
the whole release.json; --root prints the real path of the installation.

Delete removes a stopped or finished run's worktree, graphloom/<runId> branch, and
state directory. --force also discards uncommitted changes and branch commits.

Resume --update-plugin pins the installed plugin bundle when its bytes changed
since the run started, including a new version of the same graph (the run's
active version moves with it). It is refused unless the graph keeps its id, stages,
topology (nodes, edges, start, terminal, each node's entry and visit cap),
sdkProtocol level, requirements, validator bindings and private-state schema.
Each accepted receipt is rechecked with the updated validators on the evidence it
was accepted on, along the live path; the first that no longer passes sends the
run back to its node, and one off the live path is invalidated in place.

Resume --update-executors pins the installed executors whose bytes changed since
the run started (a GraphLoom upgrade that touches a built-in executor, say),
recording each old -> new digest and the generation in the run (graphloom inspect
shows executorTransitions). It is refused, naming the executor, when one is no
longer installed, its isolation or built-in status changed, or the installed bytes
moved past an active run-local repair of it. Accepted receipts and evidence are
not changed. Without it, a changed executor stops the run with "executor pin
mismatch". It combines with --update-plugin.

A task may name the toolchains its run needs, by exact version, in a block:
"toolchains:" then "  go: 1.27.4", "  java: 25.0.4", "  node: 24.22.3",
"  kind: 0.31.0", "  helm: 4.1.1" or "  kubectl: 1.35.0" (go, helm, java, kind,
kubectl and node are the toolchains it knows; versions without a leading v). A
graph may declare them too, for its task config (GraphDefinition.toolchains);
the task's block wins per name. Each is resolved through the operator's
toolchains config (~/.config/graphloom/toolchains.json, or
$GRAPHLOOM_TOOLCHAINS_CONFIG: {"go": {"1.27.4": "~/go1.27.4"}, "kind":
{"0.31.0": "~/kind-0.31.0"}}, each directory holding bin/<name>), whose binary
must report that version (go version, java -version, node --version,
kind version, helm version --template {{.Version}}, kubectl version --client -o
json), and pinned on the run; every process of the run gets its bin first on
PATH (Go also GOROOT and GOTOOLCHAIN=local, Java JAVA_HOME, Node
COREPACK_ENABLE_DOWNLOAD_PROMPT=0). check and doctor --task resolve them; an
unconfigured version refuses the run, naming the configured ones. A resume runs
on the pin: a directory that changed stops it with "toolchain pin mismatch".
Resume --toolchain <name>=<version> (repeatable) moves the pin, recorded in the
run as a transition (docs/design-toolchains.md).

A toolchain may instead take its version from the repository: "  go: from:go.mod"
(the go directive), "  node: from:.nvmrc" (or .node-version, or package.json
when its engines.node is one exact version), "  java: from:.java-version", or
from:.tool-versions for any of them; a path in the repository such as
from:web/.nvmrc works too. The file is read at the run's base commit, never the
working tree, and the version it names is resolved and pinned like a literal
one (inspect: toolchains[].source); a file that names no exact version, or a
version the toolchains config does not map, refuses the run naming the file.
The same form works in a graph's profile and a loop's task.toolchains, so a
version bump in the repository needs no edit and no loop add --replace. check
shows what each resolves to at the base run would start from (the clone's HEAD
unless the task says baseSource: remote or base:); doctor --task --base-source
remote reads the remote's default branch as a hub submission does (the hub's
preflight passes it). Both run the environment checks at that base: in the
clone's working tree when its HEAD is the base, else in a temporary checkout of
the base that leaves the clone untouched.

Installed releases own their runs (docs/design-release.md §5): a run belongs to
the version that created it. resume, stop, wait, inspect, stats, replay,
switch-model and delete on a run another installed version owns run on that
version, saying so on stderr; one whose owner was pruned is refused until
graphloom upgrade <v> --no-switch restores it. A run from a clone has no
installed owner and runs where it is invoked, under its executor pins.

Resume --upgrade moves a stopped run to this GraphLoom: it migrates the run's
state format (keeping the original files under <stateDir>/migrations/), re-pins
its executors as --update-executors does, and moves its owner, all recorded in
the run (inspect: install, installHistory, stateMigrations). It is refused, with
the run unchanged, for a downgrade, a different major version (0.x to 1.0
included), an unknown state format, a missing migrator, an unsettled repair, a
run that is not stopped, a plugin protocol change without --update-plugin, and
an executor re-pin --update-executors would refuse.

Rehearse --stop-at <stage> keeps the rehearsal's run stopped once that stage (a
node, by id or name) is accepted on the live path and prints how to continue it;
a supervisor-only node is refused. Resume <stateDir> --rehearsal continues a kept
rehearsal run on its own stand-ins (with --upgrade, on this version). Both are
hooks for the release upgrade matrix (docs/design-release.md §6). A hub rehearsal
submission's run resumes through its hub: resume <run> --rehearsal routes there, and a
hub run resumes as a rehearsal only when it is a rehearsal submission.

For a graph that declares nodes and edges (docs/design-graph-topology.md §8),
inspect shows the topology, the live path and its tail, every visit and an open
side visit of a supervisor-only node; stats adds each node's visits; wait
--until progress and watch add the path and two moves, the supervisor entering
a supervisor-only node (node_entered_by_supervisor) and that node settling
(node_settled). A graph without edges is a chain and reads as before.

Resume --reconciled acknowledges a job a harness usage limit cut off after possible
effects whose agent session could not be continued. With a supervisor, a plain
resume opens a quota_partial recovery episode for it; without one, a plain resume
stops again ("harness quota hit after possible effects; reconcile before resuming")
until you have reconciled the worktree and external state yourself and pass
--reconciled, which lets the graph run again.

Doctor reports what this machine can run (docs/design-release.md §4.4): git,
flock, bubblewrap confinement and install integrity; Claude Code, Codex, Pi and
gh, each found, probed and logged in or not (presence only, never a secret, no
model call); the runner and supervisor configs as run reads them; automatic
updates; and the setups the available harnesses allow. Every warn and fail
carries a "fix:" line with the next command; it exits 1 on any fail. --task
<task.yaml> adds the plugin's environment checks, the supervisor selection run
would make, and each agent role the plugin declares (GraphDefinition.agentRoles).

Setup writes the runner config and supervisor.json from what doctor finds,
offering only choices that work here, each with a recommendation, and asks for
your consent to allowUnrestricted. Files are mode 0600; a rerun offers each
change and keeps the old file as <name>.bak-<UTC time>. It never asks for or
writes a token. --yes accepts the recommendations (and counts as consent) and
leaves existing files unchanged. run, resume, probe, check and rehearse start
it on a terminal when no runner config exists at the default path.

Skills (docs/design-agent-skills.md §3): GraphLoom ships agent skills for
driving it from Claude Code ($CLAUDE_CONFIG_DIR/skills, default ~/.claude/skills),
Codex ($CODEX_HOME/skills, default ~/.codex/skills) or opencode
($XDG_CONFIG_HOME/opencode/skills, default ~/.config/opencode/skills);
GRAPHLOOM_CLAUDE_SKILLS_DIR, GRAPHLOOM_CODEX_SKILLS_DIR and
GRAPHLOOM_OPENCODE_SKILLS_DIR override them, --dir names one directory. Each
copy carries .graphloom-skill.json (version and digest). install writes missing
and outdated copies for the agents found here (or --agent); an edited copy only
with --force, and never a directory GraphLoom did not write. update refreshes
the copies GraphLoom installed, skipping edited ones; upgrade and automatic
updates run it. remove deletes unedited copies (edited ones with --force); self
uninstall runs it. setup offers to install them; doctor reports them, and
warns when copies in a shared directory an agent also reads (~/.agents/skills
for Codex and opencode, ~/.claude/skills for opencode) duplicate its own.

Agent runner: run and resume refuse to start without $GRAPHLOOM_RUNNER_CONFIG or
~/.config/graphloom/runner.json (graphloom setup writes it):
  { "harness": "claude-code", "allowUnrestricted": true }
Use "pi" for the Pi harness, or "codex" for Codex, which runs read-only jobs
only. The agent runs with your user permissions; credentials come from the
harness login. Optional claude/codex/pi settings select the executable, model,
provider, agent or Codex home directory, and environment names. "timeoutMs"
bounds one agent job (default 1h); "maxTimeoutMs" is the most a job may ask for
with its own timeoutMs (default 4h). "maxConcurrentAgentJobs" (1 to 8, default 1)
is how many jobs of one graph batch (verifications, say) run at once; each is an
agent session, so raising it multiplies the run's memory.
"harnesses": ["claude-code", "pi", "codex"] lets a job choose any of them with
input.harness. Command jobs run as you in the job's workspace ("command":
{ "timeoutMs": ... } bounds one job). "github": { "tokenEnv": "GITHUB_TOKEN" }
serves read-only GitHub executors with the token from that variable;
"writeTokenEnv" names a variable whose token also allows the write executors
(pr-review posts its review with it); "pushTokenEnv" names a variable whose
token only the push executor gets (pr-maintain force-pushes a pull request's
own head branch with a lease); "mergeTokenEnv" names a variable whose token
only the merge executor gets (pr-maintain squash-merges a pull request the
maintainer approved); "approveTokenEnv" names a variable whose token only the
approve executor gets (pr-maintain re-approves a pull request whose approval a
push dismissed, when its profile asks for it); "closeTokenEnv" names a variable whose token only the
close executor gets (pr-intake-review closes a pull request the maintainer judged invalid);
"reportTokenEnv" names a variable whose token only the
report executor gets (a review's HTML report published to a Pages repository);
the graph never sees a token.

Supervisor: run and resume use a supervisor on Pi, Claude Code, or Codex when an
operator config exists at $GRAPHLOOM_SUPERVISOR_CONFIG or
~/.config/graphloom/supervisor.json. The flat form is Pi alone; its model is
any <provider>/<modelId> Pi knows (anthropic, openai, google, deepseek,
moonshotai, minimax-cn, ..., or a custom provider in Pi's models.json):
  { "provider": "deepseek", "modelId": "deepseek-v4-pro",
    "models": ["anthropic/claude-sonnet-5"], "agentDir": "~/.pi/agent" }
Credentials come from Pi's agent dir or the provider's environment variable
(DEEPSEEK_API_KEY, ANTHROPIC_API_KEY, ...); graphloom doctor lists them.
The per-harness form enables Claude Code and Codex too, each with your own CLI
login (never an API key: OpenAI by key is the Pi route), confined by bwrap:
  { "harnesses": ["pi", "claude-code", "codex"], "pi": { "provider": "deepseek", "modelId": "deepseek-v4-pro" },
    "claude": { "models": ["opus", "sonnet"], "configDir": "~/.claude" },
    "codex": { "models": [{ "modelId": "gpt-5-codex", "thinkingLevel": "high" }], "codexHome": "~/.codex" } }
A run uses --supervisor <harness>, else "select", else the first harness in
the plugin's preference (GraphDefinition.supervisor) that is enabled and
available, else the first enabled harness that is available (a plugin that
sets "required" refuses instead); check and doctor --task report the choice.
The harness is pinned when the run starts (inspect: supervisorSelection), and
the repair reviewer uses the same one. resume keeps the pin and refuses when
the pinned harness is no longer enabled or available; resume --supervisor
<harness> [--reason <text>] moves the run to another enabled, available
harness, keeping its logical session, budgets, and case file (inspect:
supervisorTransitions). switch-model takes a model of the pinned harness:
provider/model for Pi, the model name (or claude-code/<name>, codex/<name>)
for Claude Code and Codex, each one the operator configured. doctor probes
each enabled harness; stats shows supervisor use (episodes, turns, provider
calls, tokens where the harness reports them) per harness.
`;
}

function crash(err: unknown): void {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
  void notifyCrash(err).finally(() => process.exit(1));
}

process.on("uncaughtException", crash);
process.on("unhandledRejection", crash);

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
  return notifyCrash(err);
});

/**
 * This GraphLoom build (product version and commit), recorded on a run so a final
 * stop can tell a fix to GraphLoom itself from nothing changing. Unknown builds
 * record nothing.
 */
function hostBuildField(): { hostBuild?: string } {
  try {
    const info = versionInfo(installRoot());
    return { hostBuild: info.commit !== undefined && !info.version.includes(info.commit.slice(0, 7)) ? `${info.version} (${info.commit.slice(0, 7)})` : info.version };
  } catch {
    return {};
  }
}
