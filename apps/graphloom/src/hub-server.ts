// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { existsSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createConnection } from "node:net";
import { chmod, lstat, mkdir, open, readdir, realpath, unlink } from "node:fs/promises";
import path from "node:path";
import { checkHubStateFormat, HUB_SUBJECT_MAX_BYTES, HubSubjectHeldError, openHub, validSubject, type Hub, type HubDriver } from "@graphloom/hub";
import type { HubHealth, HubInput, HubPurgeReport, HubRehearsal, HubRehearsalVerdict, HubResumeRemedy, HubRetryPolicy, HubStatus, HubSubmission, MonitorSnapshot } from "@graphloom/sdk";
import { parseRehearsalSettings, readHubVerdict, rehearsalLine } from "./hub-rehearsal.js";
import { object, integer, type HubServiceConfig } from "./hub-config.js";
import { HubHttpError, readJson } from "./hub-client.js";
import { captureHubInput, inputDigest, writePrivateJsonOrText } from "./hub-input.js";
import { createHubRuntime, readSubmissionMonitor, cacheMonitor, type HubMonitorCache } from "./hub-runtime.js";
import { withHubSnapshot } from "./hub-observe.js";
import { HubInstallationRetention, inputReferences } from "./hub-retention.js";
import { bundleVersion, isLoopTaskPluginLink, operatorPluginLink, resolveOperatorPlugin, submissionGraph, unchangedPluginNotice, type ResolvedPlugin } from "./hub-plugin.js";
import { installHome, selfInstall, type SelfInstall } from "./ownership.js";
import { purgeRunFiles } from "./hub-purge.js";
import { HUB_WAIT_UNTIL, HubEvents, blockMarkText, loopOfKey, shellQuote, type HubEventScope, type HubWaitUntil } from "./hub-events.js";
import { parseListQuery, readLiveRequest, searchHub, type LiveRequest } from "./hub-history.js";
import { buildDigest, digestRunCost, HUB_DIGEST_DEFAULT_MS } from "./hub-digest.js";
import { hubRunEnvironment, runHubDoctor, summarizeHubEnvironment, type HubDoctorResult } from "./hub-environment.js";
import { environmentFingerprint, PreflightCache, preflightNote, preflightRefusal, preflightVerdict } from "./hub-preflight.js";
import { loadRunnerConfig, runnerConfigPath } from "./runner-config.js";
import { createCliRunner } from "./cli-runner.js";
import type { Runner } from "@graphloom/runner";
import { supervisorConfigPath } from "./supervisor-config.js";
import { toolchainsConfigPath } from "./toolchains.js";
import { createHubLoops, loopChecks, validLoopName, type HubLoopsOptions, type LoopReleaseReply, type LoopTickNotice } from "./hub-loops.js";
import { createContainedEvaluator } from "./loop-evaluator.js";
import { diskChecks, storageCheck } from "./hub-disk.js";
import { ensureLaunchesSlice, memoryChecks, readLaunchesSlice, summarizeHubMemory, withMemoryChecks } from "./hub-memory.js";
import { systemdCheck } from "./hub-systemd.js";
import type { DoctorCheck } from "./doctor.js";

export interface HubService {
  hub: Hub;
  socket: string;
  /** Stops the hub only: its launches are separate units and keep running. `drain: true` interrupts them first (tests; `hub drain`). */
  close(options?: { drain?: boolean; graceMs?: number }): Promise<void>;
}
export interface HubServiceOptions {
  config: HubServiceConfig;
  /** Tests replace the free-space reader of the launch gate and `hub doctor` (docs/design-run-hub.md §6.4). */
  freeDiskBytes?: (dir: string) => Promise<number | undefined>;
  /** Tests replace effects at the driver seam, never through a production CLI flag. */
  driver?: HubDriver;
  cache?: Map<string, HubMonitorCache>;
  captureInput?: (file: string, rehearsal?: HubRehearsal) => Promise<HubInput>;
  /** Tests replace how a `--update-plugin` resume resolves the operator's plugin link. */
  resolvePlugin?: (submission: HubSubmission, options: { link?: string }) => Promise<{ bundlePath: string; bundleDigest: string } & Partial<Pick<ResolvedPlugin, "link" | "version">>>;
  observe?: (submission: HubSubmission) => Promise<MonitorSnapshot>;
  /** The environment the hub's doctor and status summary see; production: the hub process's own, which its runs inherit. */
  environment?: NodeJS.ProcessEnv;
  /** Tests replace the doctor the hub runs (`hub doctor`, the submit preflight); production runs this installation's. */
  doctor?: (taskPath: string | undefined, baseSource?: "remote" | "local") => Promise<HubDoctorResult>;
  /**
   * Called once after `hub drain` has interrupted every launch (docs/design-hub-run-separation.md §3.4):
   * `hub serve` exits, so the drained runs are not resumed until the operator starts a hub again.
   */
  onDrained?: () => void;
  /** Tests replace the hub doctor's `systemd user units` check; production probes `systemd-run` and the user manager. */
  systemdCheck?: () => Promise<DoctorCheck>;
  /**
   * Install homes whose run ownership records `hub purge` removes (besides the one a run's
   * state names). Production: this installation's home; a test hub with a synthetic driver: none.
   */
  installHomes?: readonly string[];
  /**
   * The loop evaluator a tick asks (docs/design-loop.md section 6.1). Production passes none and gets the real one: the
   * contained `__loop-evaluate` child (section 14.9); tests inject a stand-in.
   */
  loopEvaluate?: HubLoopsOptions["evaluate"];
  /** Tests drive the loop scheduler: its timer, its jitter source and its clock. Production passes none (a 30 s interval, Math.random, the real time). */
  loopTimer?: HubLoopsOptions["timer"];
  loopJitter?: HubLoopsOptions["jitter"];
  loopNow?: HubLoopsOptions["now"];
}

/**
 * Directories a loop's task repository must not be inside, besides the hub's state directory: the runtime this hub runs from,
 * but only when it is identifiably this GraphLoom's own (an installed version, or a git checkout) and not a shared root. The
 * socket's directory is not added: it may be a shared one such as /tmp.
 */
export function runtimeProtectedDirectories(self: SelfInstall = selfInstall()): string[] {
  const root = path.resolve(self.record.root);
  if (path.dirname(root) === root || path.dirname(path.dirname(root)) === path.dirname(root)) return [];
  return self.home !== undefined || existsSync(path.join(root, ".git")) ? [root] : [];
}

/** Owner-only HTTP over Unix: no network listener or arbitrary command endpoint. */
export async function serveHub(options: HubServiceOptions): Promise<HubService> {
  const { config } = options;
  // A state format newer than this GraphLoom reads is refused before anything is written (§9.2).
  await checkHubStateFormat(config.directory);
  await privateDirectory(config.directory);
  await privateDirectory(path.dirname(config.socket));
  // Retention is a production process effect, like the real driver. Synthetic drivers
  // exercise queue/transport behavior without touching an operator installation.
  let hub: Hub | undefined;
  const retention = options.driver === undefined
    ? await HubInstallationRetention.open(config.directory, [selfInstall().record.root, process.execPath], () => hub?.list().submissions)
    : undefined;
  let retentionError: string | undefined;
  // Every launch unit runs in the launches slice, whose limits bound them together: they exist before the first launch (§6.2, §9.1).
  const sliceReader = options.driver === undefined ? readLaunchesSlice : undefined;
  if (options.driver === undefined) await ensureLaunchesSlice(config, { env: options.environment ?? process.env });
  const runtime = options.driver === undefined ? createHubRuntime(config, () => { void hub?.tick().catch(() => undefined); }) : undefined;
  const cache = options.cache ?? runtime?.cache ?? new Map<string, HubMonitorCache>();
  // Captured tasks are immutable, so what each one asked for is read once per submission.
  const requests = new Map<string, LiveRequest>();
  const liveRequest = async (submission: HubSubmission): Promise<LiveRequest> => {
    let found = requests.get(submission.id);
    if (!found) { found = await readLiveRequest(submission.input.taskFile); requests.set(submission.id, found); }
    return found;
  };
  const describeArchive = async (submission: HubSubmission) => {
    const { summary } = await liveRequest(submission);
    const verdict = submission.input.rehearsal !== undefined ? await readHubVerdict(config.directory, submission.runId) : undefined;
    return {
      ...(summary.graph !== undefined ? { graph: summary.graph } : {}), request: summary, stateDir: path.join(config.directory, "runs", submission.runId),
      ...(verdict !== undefined ? { rehearsalVerdict: verdict.verdict } : {}),
    };
  };
  /** A list reply with each rehearsal submission's recorded verdict (§12.3), read from beside its run. */
  const withRehearsals = async (status: HubStatus): Promise<HubStatus> => {
    const rehearsals: Record<string, HubRehearsalVerdict> = {};
    for (const item of status.submissions) {
      if (item.input.rehearsal === undefined) continue;
      const verdict = await readHubVerdict(config.directory, item.runId);
      if (verdict !== undefined) rehearsals[item.id] = verdict;
    }
    const blocks = events.blockMarks();
    const listed = Object.fromEntries(status.submissions.filter((item) => blocks[item.id] !== undefined).map((item) => [item.id, blocks[item.id]!]));
    return { ...status, ...(Object.keys(rehearsals).length > 0 ? { rehearsals } : {}), ...(Object.keys(listed).length > 0 ? { blocks: listed } : {}) };
  };
  try { hub = await openHub({ directory: config.directory, config, driver: options.driver ?? runtime!.driver, describeArchive, ...(options.freeDiskBytes !== undefined ? { freeDiskBytes: options.freeDiskBytes } : {}) }); }
  catch (error) { await retention?.close().catch(() => undefined); throw error; }
  const scheduler = hub;
  let events: HubEvents;
  let monitoringError: string | undefined;
  let historyError: string | undefined;
  try { events = await HubEvents.open(config.directory, scheduler.list().hubId); }
  catch (error) { historyError = `durable event history unavailable: ${String(error)}`; events = HubEvents.volatile(scheduler.list().hubId); }
  let capturing = false;
  const capture = async () => {
    if (capturing) return;
    capturing = true;
    try {
      try { await retention?.refresh(); retentionError = undefined; }
      catch (error) { retentionError = String(error); }
      const status = scheduler.list();
      // A success's next step depends on whether its task has a repository: read once per submission (cached), only for those.
      for (const item of status.submissions) if (item.state === "succeeded" && !requests.has(item.id)) await liveRequest(item);
      await events.capture(status, { repository: (item) => requests.get(item.id)?.repository, longBlockedMs: (config.longBlockedMinutes ?? 0) * 60_000 }); monitoringError = undefined;
    }
    catch (error) { monitoringError = error instanceof Error ? error.message : String(error); }
    finally { capturing = false; }
  };
  await capture();
  const timer = setInterval(() => { void capture(); }, Math.min(config.pollIntervalMs, 1000));
  timer.unref();
  const refreshes = new Map<string, Promise<void>>();
  const monitor = async (submission: HubSubmission): Promise<MonitorSnapshot> => {
    const cached = cache.get(submission.id);
    if (submission.generation > 0 && (!cached?.snapshot || !submission.launch || Date.now() - (cached.refreshedAt ?? 0) >= config.pollIntervalMs)) {
      let pending = refreshes.get(submission.id);
      if (!pending) {
        pending = (async () => {
          try {
            if (options.observe) cacheMonitor(cache, submission.id, { snapshot: await options.observe(submission) });
            else {
              const result = await (runtime?.monitor(submission) ?? readSubmissionMonitor(submission));
              if (result.snapshot) cacheMonitor(cache, submission.id, { snapshot: result.snapshot });
              else cacheMonitor(cache, submission.id, { ...cache.get(submission.id), error: result.monitoringError ?? "owning runtime did not provide a monitoring snapshot" });
            }
          } catch (error) { cacheMonitor(cache, submission.id, { ...cache.get(submission.id), error: error instanceof Error ? error.message : String(error) }); }
        })().finally(() => refreshes.delete(submission.id));
        refreshes.set(submission.id, pending);
      }
      await pending;
    }
    const current = cache.get(submission.id);
    // Before the run's state exists, its graph is the captured task's.
    const graph = current?.snapshot?.run.graph === undefined ? (await liveRequest(submission)).summary.graph : undefined;
    const snapshot = withHubSnapshot(current?.snapshot, submission, scheduler.list(), new Date().toISOString(), current?.error, graph !== undefined ? { graph } : {});
    if (submission.input.rehearsal !== undefined && snapshot.hub !== undefined) {
      snapshot.hub.rehearsal = rehearsalLine(submission.input.rehearsal, await readHubVerdict(config.directory, submission.runId));
    }
    const blocked = blockMarkText(events.blockMarks()[submission.id]).join("; ");
    if (blocked !== "" && snapshot.hub !== undefined) snapshot.hub.blocked = blocked;
    return snapshot;
  };
  let version: string | undefined;
  try { version = selfInstall().record.version; } catch { version = undefined; }
  let closing = false;
  // Aborted at close: a long wait answers at once (empty), so the server can stop; its client reconnects. A loop tick in flight starts nothing more.
  const shutdown = new AbortController();
  const environment = options.environment ?? process.env;
  let doctoring = false;
  // Doctor runs, the endpoint's and the submit preflight's, one at a time.
  let doctorQueue: Promise<unknown> = Promise.resolve();
  const serialDoctor = <T>(run: () => Promise<T>): Promise<T> => { const next = doctorQueue.then(run); doctorQueue = next.catch(() => undefined); return next; };
  // A task is read at the base a submission of it starts from (the remote's default branch unless the task says otherwise,
  // §3.5; a rehearsal's is the clone's HEAD), so its checks and `from:<file>` toolchains see what its run will.
  const doctor = options.doctor ?? ((taskPath: string | undefined, baseSource?: "remote" | "local") => runHubDoctor(environment, config, taskPath, undefined, baseSource));
  const preflights = new PreflightCache();
  /**
   * The submit preflight (§3.3): the hub's doctor for the task, answered as a verdict, before anything is captured. The
   * submit route turns a failure into its 422; a loop's live tick (hub-loops.ts) turns it into `blocked: preflight: ...`.
   */
  const checkPreflight = async (taskPath: string, rehearsal: HubRehearsal | undefined): Promise<{ ok: true; note: string } | { ok: false; verdict: ReturnType<typeof preflightVerdict>; message: string }> => {
    const runEnv = hubRunEnvironment(environment, config);
    // Recomputed each time: a changed runner, supervisor or toolchains config invalidates a cached pass.
    const fingerprint = await environmentFingerprint(environment, [runnerConfigPath(runEnv).file, supervisorConfigPath(runEnv).file, toolchainsConfigPath(runEnv).file]);
    const key = await preflights.key(taskPath, rehearsal, fingerprint);
    const known = key !== undefined ? preflights.get(key) : undefined;
    if (known !== undefined) return { ok: true, note: preflightNote(known, true) };
    const verdict = preflightVerdict((await serialDoctor(() => doctor(taskPath, rehearsal === undefined ? "remote" : "local"))).report, rehearsal);
    if (verdict.failures.length > 0) return { ok: false, verdict, message: preflightRefusal(verdict, taskPath, rehearsal !== undefined) };
    if (key !== undefined) preflights.remember(key, verdict);
    return { ok: true, note: preflightNote(verdict, false) };
  };
  const preflight = async (taskPath: string, rehearsal: HubRehearsal | undefined): Promise<string> => {
    const checked = await checkPreflight(taskPath, rehearsal);
    if (!checked.ok) throw new HubHttpError(checked.message, 422);
    return checked.note;
  };
  // `hub drain` (§3.4): the launches are asked to yield, and the hub takes no more work.
  let draining = false;
  // Purges in progress, by submission: a second purge of the same one is refused, not raced.
  const purging = new Set<string>();
  const installHomes = options.installHomes ?? (options.driver === undefined ? [installHome(selfInstall())] : []);
  /** The runner a purge runs a run's owed teardown with: the one the hub's runs use; undefined without a runner config. */
  const purgeTeardownRunner = async (): Promise<{ runner: Runner } | undefined> => {
    const runnerConfig = await loadRunnerConfig(hubRunEnvironment(environment, config)).catch(() => undefined);
    return runnerConfig === undefined ? undefined : { runner: createCliRunner(runnerConfig) };
  };
  /** The run ids that have a state directory. A directory that cannot be read is an error, never "nothing is left". */
  const runsOnDisk = async (): Promise<Set<string>> => new Set(await readdir(path.join(config.directory, "runs")).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  }));
  /** Why the hub refused the purge of a submission, remembered for the next look at a backlog; a hint, so a failure to write it is not the purge's. */
  const purgeRefused = (id: string, reason?: string): Promise<void> => scheduler.markPurgeRefused(id, reason).catch(() => undefined);
  /** `hub purge` (§4.3): an archived submission's run files, never a live submission's. */
  const purge = async (id: string, dryRun: boolean, force: boolean): Promise<HubPurgeReport> => {
    const archived = scheduler.archivedSubmission(id);
    if (!archived) {
      const live = scheduler.list().submissions.find((item) => item.id === id || item.runId === id);
      if (!live) throw new HubHttpError(`unknown hub submission ${id}`, 404);
      const next = ["succeeded", "failed", "canceled"].includes(live.state) && !live.launch ? `archive it first (graphloom hub archive ${live.id})` : "cancel it or let it finish, then archive it";
      throw new HubHttpError(`submission ${live.id} is ${live.state}, not archived: hub purge removes only archived submissions' run files; ${next}`, 409);
    }
    const { tombstone, entry } = archived;
    if (purging.has(tombstone.id)) throw new HubHttpError(`a purge of submission ${tombstone.id} is already running`, 409);
    purging.add(tombstone.id);
    try {
      // §4.3: the run-end teardown the run still owes runs before its files go; a rehearsal's ran on stand-ins.
      const teardown = dryRun ? undefined : entry?.rehearsal !== undefined ? ("skip" as const) : await purgeTeardownRunner();
      const report = await purgeRunFiles({ hubDirectory: config.directory, submissionId: tombstone.id, runId: tombstone.runId, ...(entry?.repoPath !== undefined ? { repoPath: entry.repoPath } : {}) }, { dryRun, force, installHomes, ...(teardown !== undefined ? { teardown } : {}) });
      // What a forced purge would do says nothing about an unforced one.
      if (!(dryRun && force)) await purgeRefused(tombstone.id);
      if (dryRun) return { ...report, ...(entry?.purgedAt !== undefined ? { purgedAt: entry.purgedAt } : {}) };
      let purgedAt: string | undefined;
      let indexError: string | undefined;
      try {
        purgedAt = (await scheduler.markPurged(tombstone.id))?.purgedAt;
        if (purgedAt === undefined) indexError = "the archive index no longer holds this submission's entry";
      } catch (error) { indexError = error instanceof Error ? error.message : String(error); }
      // Archived submissions hold no hub pins; refreshing keeps the markers current anyway.
      await capture();
      return { ...report, ...(purgedAt !== undefined ? { purgedAt } : {}), ...(indexError !== undefined ? { indexError } : {}) };
    } catch (error) {
      if (error instanceof HubHttpError) throw error;
      // The kind of refusal, without the run, the files it lists or the advice, so that refusals can be counted by it.
      await purgeRefused(tombstone.id, (error instanceof Error ? error.message : String(error)).replace(/^cannot delete run \S+: /, "").replaceAll(tombstone.runId, "<run>").split(/ \(|;/)[0]!);
      throw new HubHttpError(error instanceof Error ? error.message : String(error), 409);
    } finally { purging.delete(tombstone.id); }
  };
  /** Why an archived submission has no live record to show: archived, and maybe purged. */
  const archivedNotice = (id: string): HubHttpError | undefined => {
    const archived = scheduler.archivedSubmission(id);
    if (!archived) return undefined;
    const { tombstone, entry } = archived;
    if (entry?.purgedAt !== undefined) return new HubHttpError(`submission ${tombstone.id} (run ${tombstone.runId}) is archived and its run files were purged at ${entry.purgedAt}; hub list --archived shows its archive entry`, 410);
    return new HubHttpError(`submission ${tombstone.id} is archived; its run stays at ${path.join(config.directory, "runs", tombstone.runId)} (graphloom inspect ${tombstone.runId}); hub list --archived shows its archive entry`, 404);
  };
  // Loop definitions (docs/design-loop.md): captured, ticked on request, and live ticks submit their starts in process with the
  // loop's key; enabled loops tick on a schedule (a 30 s poll, started once recovery is done, stopped at close). The evaluator is
  // the contained child unless a test injects one.
  const driver = options.driver ?? runtime!.driver;
  const submitLoopRun = async (input: HubInput, key: string, subject?: string) => {
    const submit = () => scheduler.submit({ input, requestDigest: inputDigest(input), key, ...(subject !== undefined ? { subject } : {}) });
    const result = retention ? await retention.protect(inputReferences({ input }), submit) : await submit();
    await capture();
    return { id: result.id, runId: result.runId };
  };
  /** A live tick's events (docs/design-run-hub.md §8.1): each start, and a block or a hold only when it is new. */
  const tickEvents = async (tick: LoopTickNotice) => {
    if (!tick.live) return;
    const { name } = tick;
    const common = { loop: name, ...(tick.rehearsal ? { rehearsal: true as const } : {}) };
    const blockedNext = (reason: string) => [
      `graphloom loop status ${name}`,
      ...(/^preflight/.test(reason) ? ["graphloom hub doctor"] : []),
      ...(/^bundle (changed|missing)/.test(reason) ? [`graphloom loop add ${shellQuote(tick.source)} --replace`] : []),
      `graphloom loop tick ${name}`,
    ];
    if (tick.report === undefined) {
      const reason = `the tick failed: ${tick.error ?? "unknown error"}`;
      await events.loopMark(name, "blocked", reason, { ...common, type: "loop.blocked", severity: "attention", message: `loop ${name}: tick ${tick.tickId} blocked: ${reason}`.slice(0, 1500), next: blockedNext(reason) });
      return;
    }
    const report = tick.report;
    for (const started of report.submissions ?? []) {
      await events.record({ ...common, type: "loop.started", severity: "info", subject: started.subject, submissionId: started.submissionId, runId: started.runId,
        message: `loop ${name}: tick ${report.tickId} started ${started.submissionId} (run ${started.runId}) for ${started.subject}`.slice(0, 1500),
        next: [`graphloom hub wait --submission ${started.submissionId}`, `graphloom hub inspect ${started.submissionId}`] });
    }
    const reason = report.result.kind === "blocked" ? report.result.reason ?? "blocked" : undefined;
    // A tick the hub's own stop cut off says nothing about the loop: an earlier blocked mark is neither cleared nor replaced.
    if (report.result.kind !== "interrupted") await events.loopMark(name, "blocked", reason, reason === undefined ? undefined : { ...common, type: "loop.blocked", severity: "attention", message: `loop ${name}: tick ${report.tickId} blocked: ${reason}`.slice(0, 1500), next: blockedNext(reason) });
    // What the hook wants the operator to look at; a tick without an answer of the hook leaves the notices raised before as they are.
    // A rehearsal asks nothing of the operator: like a dry run, its tick only shows them.
    if (report.notices !== undefined && !tick.rehearsal) await events.loopNotices(name, report.notices);
    // A tick blocked before it read the hold and the blocked subjects says nothing about them: their marks (and open events) stay.
    if (report.holdRead !== true) return;
    const held = report.held;
    const holder = held === undefined ? undefined : scheduler.list().submissions.filter((item) => item.subject === held.subject && loopOfKey(item.key) === name).at(-1);
    await events.loopMark(name, "held", held === undefined ? undefined : `${held.subject}\n${held.outcome}`, held === undefined ? undefined : {
      ...common, type: "loop.held", severity: "attention", subject: held.subject, ...(holder !== undefined ? { submissionId: holder.id, runId: holder.runId } : {}),
      message: `loop ${name} is held (stop the line): ${held.subject} ended ${held.outcome}${holder?.blocker ? `: ${holder.blocker}` : ""}; it starts nothing until it is released, or the run succeeds or is canceled (the next tick lifts the hold)`.slice(0, 1500),
      next: [`graphloom loop status ${name}`, ...(holder !== undefined ? [`graphloom hub inspect ${holder.id}`] : []), `graphloom loop release ${name}`],
    });
    // A loop that holds by subject keeps going when a run blocks: the event says which subject waits, once per change of the set.
    const waiting = report.held === undefined ? report.blockedSubjects ?? [] : [];
    await events.loopMark(name, "subjects", waiting.length === 0 ? undefined : waiting.map((b) => b.submissionId ?? b.runId).sort().join("\n"), waiting.length === 0 ? undefined : {
      ...common, type: "loop.subject-blocked", severity: "attention", subject: waiting[0]!.subject, ...(waiting[0]!.submissionId !== undefined ? { submissionId: waiting[0]!.submissionId } : {}), runId: waiting[0]!.runId,
      message: `loop ${name}: ${waiting.length} subject(s) blocked, waiting for the operator: ${waiting.slice(0, 5).map((b) => b.subject).join(", ")}${waiting.length > 5 ? ", ..." : ""}; each is skipped until its run is resumed, canceled or archived; the loop goes on with the others`.slice(0, 1500),
      next: [`graphloom loop status ${name}`, ...(waiting[0]!.submissionId !== undefined ? [`graphloom hub inspect ${waiting[0]!.submissionId}`] : [])],
    });
  };
  const releaseEvents = async (reply: LoopReleaseReply) => {
    // One write: the hold mark cleared and the release recorded, so the hold's open event is resolved by the release.
    await events.release(reply.name, { type: "loop.released", severity: "info", loop: reply.name, subject: reply.released.subject,
      message: `loop ${reply.name} released by ${reply.by}: the hold of ${reply.released.subject} (${reply.released.outcome}) is lifted${reply.acknowledged.length > 0 ? `, with ${reply.acknowledged.length} more run(s) acknowledged` : ""}`.slice(0, 1500),
      next: [`graphloom loop status ${reply.name}`] });
  };
  /**
   * The loop's own plugin link for a loop's submission recorded before intake recorded it: its link is the materialized task
   * directory's, which names the version the tick resolved and never moves. Undefined otherwise (the recorded link is used).
   */
  const loopPluginSource = async (submission: HubSubmission): Promise<string | undefined> => {
    const loop = loopOfKey(submission.key);
    if (loop === undefined) return undefined;
    const recorded = operatorPluginLink(submission.input, await submissionGraph(submission.input).catch(() => ""));
    const hubs = [path.resolve(config.directory), await realpath(config.directory).catch(() => path.resolve(config.directory))];
    if (!isLoopTaskPluginLink(recorded, hubs, loop)) return undefined;
    return loops.pluginLink(loop).catch(() => undefined);
  };
  const loops = createHubLoops({
    directory: config.directory, hub: scheduler, onTick: tickEvents, onRelease: releaseEvents,
    protectedDirectories: runtimeProtectedDirectories(),
    evaluate: options.loopEvaluate ?? createContainedEvaluator({ runContained: driver.runContained?.bind(driver), environment, config }),
    submit: submitLoopRun,
    // The runner config the hub's runs use, read at each use so an edited map is seen by the next tick.
    repositories: async () => (await loadRunnerConfig(hubRunEnvironment(environment, config)))?.repositories ?? {},
    captureInput: (file, rehearsal) => options.captureInput?.(file, rehearsal) ?? captureHubInput(file, config, process.env, rehearsal),
    preflight: async (file, rehearsal) => {
      const checked = await checkPreflight(file, rehearsal);
      return checked.ok ? checked : { ok: false, failures: checked.verdict.failures.map((check) => `${check.name}: ${check.detail.replace(/\s+/g, " ").trim().slice(0, 200)}`) };
    },
    // No scheduled tick while the hub is closing or has a persistence fault.
    canTick: () => !closing && scheduler.list().fault === undefined,
    closing: shutdown.signal,
    ...(options.loopTimer !== undefined ? { timer: options.loopTimer } : {}),
    ...(options.loopJitter !== undefined ? { jitter: options.loopJitter } : {}),
    ...(options.loopNow !== undefined ? { now: options.loopNow } : {}),
  });
  // Unfinished intents of a hub that stopped mid-tick are settled before anything can tick: found in the hub, or abandoned. Never re-submitted.
  await loops.recover();
  // A release whose event was never written (the hub stopped between the loop's write and the log's) left the log's hold mark: the
  // loops' own state says which are held, so the hold events of the others are resolved now, not at a tick that may never come.
  await loops.listLoops().then((list) => events.reconcileHolds(new Map(list.loops.map((loop) => [loop.name, !loop.complete ? "unknown" as const : loop.held !== undefined ? "held" as const : "free" as const]))), () => undefined);
  const server = createServer((request, response) => {
    // While closing, every reply closes its connection: a client that reuses it (a wait reconnecting) cannot keep the server open.
    const closeAfter = () => { if (closing && !response.headersSent) response.setHeader("connection", "close"); };
    closeAfter();
    void (async () => {
      const url = new URL(request.url ?? "/", "http://hub.local");
      if (request.method === "GET" && url.pathname === "/v1/health") {
        const status = scheduler.list();
        const counts: HubHealth["counts"] = {};
        const rehearsalCounts: HubHealth["rehearsalCounts"] = {};
        for (const item of status.submissions) {
          counts[item.state] = (counts[item.state] ?? 0) + 1;
          if (item.input.rehearsal !== undefined) rehearsalCounts[item.state] = (rehearsalCounts[item.state] ?? 0) + 1;
        }
        const summary = await summarizeHubEnvironment(environment, config).catch((error: unknown) => ({ pathHead: [], pathEntries: 0, tools: [], variables: [], warnings: [], error: String(error).slice(0, 1024) }));
        const memory = await summarizeHubMemory(config, status.maxConcurrentRuns, status.submissions, scheduler.archived(), undefined, sliceReader);
        const health: HubHealth = {
          ...status, socket: config.socket, ...(version !== undefined ? { version } : {}), counts, rehearsalCounts, archivedEntries: scheduler.archived().length, environment: summary, memory,
          ...(scheduler.archiveIndexError ? { archiveIndexError: scheduler.archiveIndexError } : {}),
          ...((monitoringError || historyError) ? { monitoringError: (monitoringError ?? historyError)! } : {}), ...(retentionError ? { retentionError } : {}), closing,
          ...(await loops.health().then((summary) => ({ loops: summary }), () => ({}))),
          ...(draining ? { draining } : {}),
        };
        return respond(response, 200, health);
      }
      if (closing || draining) throw new HubHttpError(draining ? "hub is draining" : "hub is shutting down", 503);
      if (url.pathname === "/v1/submissions") {
        if (request.method === "GET") {
          const filter = parseListQuery(url.searchParams);
          const status = scheduler.list();
          if (filter === undefined) return respond(response, 200, await withRehearsals(status));
          const live = new Map<string, LiveRequest>();
          for (const item of status.submissions) live.set(item.id, await liveRequest(item));
          const found = await withRehearsals(searchHub(status, scheduler.archived(), live, filter));
          return respond(response, 200, filter.unpurged === true ? { ...found, unpurged: scheduler.unpurgedArchives(await runsOnDisk()) } : found);
        }
        if (request.method === "POST") {
          const body = await payload(request, ["taskPath", "key", "rehearsal", "preflight", "subject", "forceSubject"]);
          const file = text(body.taskPath, "taskPath");
          if (!path.isAbsolute(file)) throw new HubHttpError("taskPath must be absolute on the hub's machine", 400);
          const key = body.key === undefined ? undefined : text(body.key, "key", 256);
          if (body.preflight !== undefined && typeof body.preflight !== "boolean") throw new HubHttpError("preflight must be a boolean", 400);
          // The subject lock (§3.4): an opaque subject, one submission at a time unless the operator forces it.
          if (body.subject !== undefined && !validSubject(body.subject)) throw new HubHttpError(`subject must be one line of at most ${HUB_SUBJECT_MAX_BYTES} bytes with no control character`, 400);
          const subject = body.subject as string | undefined;
          if (body.forceSubject !== undefined && typeof body.forceSubject !== "boolean") throw new HubHttpError("forceSubject must be a boolean", 400);
          if (body.forceSubject === true && subject === undefined) throw new HubHttpError("forceSubject needs a subject", 400);
          // A rehearsal submission (§12): its settings are part of the captured input, so of its digest and key scope.
          let rehearsal: HubRehearsal | undefined;
          try { rehearsal = body.rehearsal === undefined ? undefined : parseRehearsalSettings(body.rehearsal); }
          catch (error) { throw new HubHttpError(error instanceof Error ? error.message : String(error), 400); }
          const retry = key !== undefined && scheduler.knowsKey(key, rehearsal !== undefined);
          // Refused before the preflight and the capture; the hub's submit checks again under its writer.
          if (subject !== undefined && body.forceSubject !== true && !retry) {
            const holder = scheduler.lookupSubject(subject, rehearsal !== undefined);
            if (holder !== undefined) throw new HubHttpError(new HubSubjectHeldError(subject, holder).message, 409);
          }
          // A key the hub already holds answers with its submission (or a conflict): no preflight for a retry.
          const preflightLine = body.preflight === true && !retry ? await preflight(file, rehearsal) : undefined;
          // A retry of a known key reuses the base its submission captured (docs/design-run-hub.md §3.5): it fetches nothing,
          // and stays the same request even when the remote moved since.
          const known = retry ? scheduler.list().submissions.find((item) => item.id === scheduler.lookupKey(key!, rehearsal !== undefined)?.id)?.input.base : undefined;
          const captured = await (options.captureInput?.(file, rehearsal) ?? captureHubInput(file, config, process.env, rehearsal, known !== undefined ? { resolvedBase: known } : {}));
          const input: HubInput = rehearsal !== undefined ? { ...captured, rehearsal } : captured;
          const submit = () => scheduler.submit({ input, requestDigest: inputDigest(input), ...(key !== undefined ? { key } : {}), ...(subject !== undefined ? { subject } : {}), ...(body.forceSubject === true ? { forceSubject: true } : {}) });
          let result;
          try { result = retention ? await retention.protect(inputReferences({ input }), submit) : await submit(); }
          catch (error) { if (error instanceof HubSubjectHeldError) throw new HubHttpError(error.message, 409); throw error; }
          await capture();
          return respond(response, 202, preflightLine !== undefined ? { ...result, preflight: preflightLine } : result);
        }
      }
      if (url.pathname === "/v1/doctor" && request.method === "POST") {
        // The doctor's checks in the hub's own environment: what its runs find, not what the caller's shell has.
        const body = await payload(request, ["taskPath"]);
        const taskPath = body.taskPath === undefined ? undefined : text(body.taskPath, "taskPath");
        if (taskPath !== undefined && !path.isAbsolute(taskPath)) throw new HubHttpError("taskPath must be absolute on the hub's machine", 400);
        if (doctoring) throw new HubHttpError("the hub is already running a doctor; try again when it finishes", 409);
        doctoring = true;
        try {
          const result = await serialDoctor(() => doctor(taskPath, taskPath !== undefined ? "remote" : undefined));
          // The doctor's child cannot see the hub's cgroups as the hub does: the memory checks are the hub's own (§9.1).
          const status = scheduler.list();
          result.report.checks = withMemoryChecks(result.report.checks, memoryChecks(await summarizeHubMemory(config, status.maxConcurrentRuns, status.submissions, [], undefined, sliceReader)));
          // Each launch is a systemd user unit (design-hub-run-separation §3.1): the hub's own host check, not the doctor child's.
          const systemd = await (options.systemdCheck ?? (() => systemdCheck(options.environment ?? process.env)))();
          result.report.checks = withMemoryChecks(result.report.checks, [systemd]);
          if (systemd.status === "fail") { result.exitCode = 1; result.report.ok = false; }
          result.report.checks = withMemoryChecks(result.report.checks, await loops.health().then(loopChecks, () => []));
          result.report.checks = withMemoryChecks(result.report.checks, await diskChecks(config, status.submissions, options.freeDiskBytes));
          const storage = storageCheck(status.storage!);
          result.report.checks = withMemoryChecks(result.report.checks, [storage]);
          if (storage.status === "fail") { result.exitCode = 1; result.report.ok = false; }
          return respond(response, 200, result);
        }
        finally { doctoring = false; }
      }
      if (url.pathname === "/v1/drain" && request.method === "POST") {
        // Today's service-interruption stop, on purpose (design-hub-run-separation §3.4): every launch yields at its next safe
        // point and records service-interruption; the hub then exits, and the next hub resumes the runs without spending retries.
        const body = await payload(request, ["timeoutMs"]);
        const timeoutMs = body.timeoutMs === undefined ? config.shutdownGraceMs : integer(body.timeoutMs, "timeoutMs", 0, 3_600_000);
        if (draining) throw new HubHttpError("the hub is already draining", 409);
        draining = true; scheduler.holdNewLaunches("hub drain"); loops.stopScheduler();
        const interrupted = scheduler.list().occupiedSlots;
        await scheduler.close({ graceMs: timeoutMs });
        respond(response, 200, { interrupted, remaining: scheduler.list().occupiedSlots });
        setImmediate(() => options.onDrained?.());
        return;
      }
      if (url.pathname === "/v1/limit" && request.method === "POST") {
        const body = await payload(request, ["limit"]);
        const result = await scheduler.setLimit(integer(body.limit, "limit", 0, 1024));
        await capture(); return respond(response, 200, result);
      }
      // The kill switch: every loop disabled (a tick in flight is not interrupted; its loop is `pending`). Not `/v1/loops/disable`, which is a loop named "disable".
      if (url.pathname === "/v1/loops-all/disable" && request.method === "POST") {
        await payload(request, []);
        return respond(response, 200, await loops.disableAll());
      }
      const loopMatch = /^\/v1\/loops(?:\/([^/]+)(?:\/(remove|tick|decisions|unpark|enable|disable|release)|\/ticks\/([^/]+))?)?$/.exec(url.pathname);
      if (loopMatch) {
        const name = loopMatch[1] === undefined ? undefined : decodeURIComponent(loopMatch[1]);
        const action = loopMatch[2];
        const tickId = loopMatch[3] === undefined ? undefined : decodeURIComponent(loopMatch[3]);
        if (name === undefined && request.method === "GET") return respond(response, 200, await loops.listLoops());
        if (name === undefined && request.method === "POST") {
          const body = await payload(request, ["definitionPath", "replace"]);
          const file = text(body.definitionPath, "definitionPath");
          if (!path.isAbsolute(file)) throw new HubHttpError("definitionPath must be absolute on the hub's machine", 400);
          if (body.replace !== undefined && typeof body.replace !== "boolean") throw new HubHttpError("replace must be a boolean", 400);
          const result = await loops.addLoop(file, { replace: body.replace === true });
          return respond(response, result.created ? 201 : 200, result);
        }
        if (name !== undefined && action === undefined && tickId === undefined && request.method === "GET") return respond(response, 200, await loops.loopStatus(name));
        if (name !== undefined && action === "remove" && request.method === "POST") {
          await payload(request, []);
          return respond(response, 200, await loops.removeLoop(name));
        }
        // A tick runs in the host and is read back by id: it can outlast the request's 30 s.
        if (name !== undefined && action === "tick" && request.method === "POST") {
          const body = await payload(request, ["dryRun"]);
          if (body.dryRun !== undefined && typeof body.dryRun !== "boolean") throw new HubHttpError("dryRun must be a boolean", 400);
          return respond(response, 202, await loops.startTick(name, { dryRun: body.dryRun === true }));
        }
        if (name !== undefined && action === "enable" && request.method === "POST") {
          const body = await payload(request, ["dryRun", "rehearsal"]);
          if (body.dryRun !== undefined && typeof body.dryRun !== "boolean") throw new HubHttpError("dryRun must be a boolean", 400);
          if (body.rehearsal !== undefined && typeof body.rehearsal !== "boolean") throw new HubHttpError("rehearsal must be a boolean", 400);
          return respond(response, 200, await loops.enableLoop(name, { dryRun: body.dryRun === true, rehearsal: body.rehearsal === true }));
        }
        if (name !== undefined && action === "disable" && request.method === "POST") {
          await payload(request, []);
          return respond(response, 200, await loops.disableLoop(name));
        }
        if (name !== undefined && tickId !== undefined && request.method === "GET") return respond(response, 200, await loops.tickStatus(name, tickId));
        if (name !== undefined && action === "decisions" && request.method === "GET") {
          const raw = url.searchParams.get("limit");
          const limit = raw === null ? 10 : /^\d{1,3}$/.test(raw) ? Number(raw) : 0;
          return respond(response, 200, await loops.decisions(name, limit));
        }
        if (name !== undefined && action === "unpark" && request.method === "POST") {
          const body = await payload(request, ["subject"]);
          return respond(response, 200, await loops.unpark(name, text(body.subject, "subject", 2048)));
        }
        // Stop the line (docs/design-loop.md section 8.1): only the operator lifts a hold.
        if (name !== undefined && action === "release" && request.method === "POST") {
          const body = await payload(request, ["by"]);
          return respond(response, 200, await loops.release(name, body.by === undefined ? undefined : text(body.by, "by", 128)));
        }
      }
      // Waiting in code (docs/design-run-hub.md §8.1): the reply comes when a matching event is appended, or empty at the timeout.
      if (url.pathname === "/v1/events/wait" && request.method === "GET") {
        await capture();
        const until = (url.searchParams.get("until") ?? "attention") as HubWaitUntil;
        if (!HUB_WAIT_UNTIL.includes(until)) throw new HubHttpError(`until must be one of ${HUB_WAIT_UNTIL.join(", ")}`, 400);
        const since = url.searchParams.has("since") ? integer(Number(url.searchParams.get("since")), "since") : undefined;
        const hubId = url.searchParams.get("hubId") ?? undefined;
        if (hubId !== undefined && (hubId.length === 0 || hubId.length > 128)) throw new HubHttpError("invalid hubId", 400);
        const timeoutMs = url.searchParams.has("timeoutMs") ? integer(Number(url.searchParams.get("timeoutMs")), "timeoutMs", 0, HUB_WAIT_MAX_MS) : HUB_WAIT_MAX_MS;
        const gone = new AbortController();
        response.once("close", () => gone.abort());
        const stop = AbortSignal.any([gone.signal, shutdown.signal]);
        const reply = await events.wait({ ...(since !== undefined ? { since } : {}), ...(hubId !== undefined ? { hubId } : {}), scope: eventScope(url.searchParams), until }, timeoutMs, stop);
        if (gone.signal.aborted) return;
        closeAfter();
        return respond(response, 200, reply);
      }
      if (url.pathname === "/v1/inbox" && request.method === "GET") {
        await capture();
        return respond(response, 200, events.inbox(eventScope(url.searchParams), url.searchParams.get("done") === "1", url.searchParams.get("resolved") === "1"));
      }
      // The digest of a window (docs/design-run-hub.md §8.2): from the submission history (live and the archive index), with the open events.
      if (url.pathname === "/v1/digest" && request.method === "GET") {
        await capture();
        const until = url.searchParams.has("until") ? isoTime(url.searchParams.get("until")!, "until") : new Date().toISOString();
        let since = url.searchParams.has("since") ? isoTime(url.searchParams.get("since")!, "since") : new Date(Date.parse(until) - HUB_DIGEST_DEFAULT_MS).toISOString();
        // A saved position slightly ahead of the hub's clock is an empty window up to now; two explicit bounds the wrong way round are refused.
        if (Date.parse(since) > Date.parse(until)) { if (url.searchParams.has("until")) throw new HubHttpError("since is after until", 400); since = until; }
        const status = scheduler.list();
        return respond(response, 200, buildDigest({ hubId: status.hubId, since, until, scope: eventScope(url.searchParams), submissions: status.submissions, archived: scheduler.archived(), ...events.history(), cost: digestRunCost }));
      }
      if (url.pathname === "/v1/inbox/ack" && request.method === "POST") {
        const body = await payload(request, ["ids", "all", "loops", "submissions", "done"]);
        if (body.ids !== undefined) {
          if (body.all !== undefined || body.loops !== undefined || body.submissions !== undefined || body.done !== undefined) throw new HubHttpError("ids acknowledges the events named; scope fields go with all", 400);
          return respond(response, 200, await events.acknowledge({ ids: texts(body.ids, "ids", 1, 256) }));
        }
        if (body.all !== true) throw new HubHttpError("acknowledge events by ids, or every one in a scope with all: true", 400);
        if (body.done !== undefined && typeof body.done !== "boolean") throw new HubHttpError("done must be a boolean", 400);
        const query = new URLSearchParams();
        for (const name of body.loops === undefined ? [] : texts(body.loops, "loops", 0, 64)) query.append("loop", name);
        for (const id of body.submissions === undefined ? [] : texts(body.submissions, "submissions", 0, 64)) query.append("submission", id);
        return respond(response, 200, await events.acknowledge({ scope: eventScope(query), done: body.done === true }));
      }
      if (url.pathname === "/v1/events" && request.method === "GET") {
        await capture();
        const since = url.searchParams.has("since") ? integer(Number(url.searchParams.get("since")), "since") : undefined;
        return respond(response, 200, events.read(since, url.searchParams.get("submission") ?? undefined));
      }
      const match = /^\/v1\/submissions\/([^/]+)(?:\/(snapshot|pause|resume|cancel|archive|policy|logs|purge))?$/.exec(url.pathname);
      if (match) {
        const id = decodeURIComponent(match[1]!);
        const action = match[2];
        if (request.method === "POST" && action === "archive") {
          const body = await payload(request, ["commandId"]);
          if (body.commandId !== undefined) text(body.commandId, "commandId", 256);
          const archived = await scheduler.archive(id);
          cache.delete(archived.id); requests.delete(archived.id);
          await capture(); return respond(response, 202, archived);
        }
        if (request.method === "POST" && action === "purge") {
          const body = await payload(request, ["dryRun", "force"]);
          for (const name of ["dryRun", "force"] as const) if (body[name] !== undefined && typeof body[name] !== "boolean") throw new HubHttpError(`${name} must be a boolean`, 400);
          return respond(response, 200, await purge(id, body.dryRun === true, body.force === true));
        }
        let submission: HubSubmission;
        try { submission = scheduler.inspect(id); }
        catch (error) { throw archivedNotice(id) ?? error; }
        if (request.method === "GET") {
          if (action === undefined) {
            const verdict = submission.input.rehearsal !== undefined ? await readHubVerdict(config.directory, submission.runId) : undefined;
            return respond(response, 200, verdict !== undefined ? { ...submission, rehearsalVerdict: verdict } : submission);
          }
          if (action === "snapshot") return respond(response, 200, await monitor(submission));
          if (action === "logs") return respond(response, 200, await readLogs(config.directory, submission.id, url.searchParams, submission.launch?.id));
        }
        if (request.method === "POST") {
          const body = await payload(request, action === "resume" ? ["commandId", "remedy"] : action === "policy" ? ["commandId", "retry", "renew"] : ["commandId"]);
          const commandId = body.commandId === undefined ? undefined : text(body.commandId, "commandId", 256);
          const command = commandId === undefined ? {} : { commandId };
          let result: unknown;
          if (action === "pause") result = await scheduler.pause(id, command);
          else if (action === "cancel") result = await scheduler.cancel(id, command);
          else if (action === "resume") {
            let remedy = body.remedy !== undefined ? object(body.remedy, "remedy") as HubResumeRemedy : undefined;
            if (remedy !== undefined && Object.hasOwn(remedy, "plugin")) throw new HubHttpError("remedy.plugin is set by the hub, not a client", 400);
            // An approve of a pending approval that leaves out a required input is refused here, as the run's controller
            // would refuse it, so nothing launches for it; an approval the observation does not list is the controller's to judge.
            const missing = remedy?.approve !== undefined ? missingApprovalInputs(submission, remedy.approve, remedy.inputs) : undefined;
            if (missing !== undefined) throw new HubHttpError(missing, 400);
            // --update-plugin follows the operator's task's plugin link to the bundle it names now (§4.2).
            // A retried command ID is answered from the hub's record, never resolved again.
            // A loop's run follows the loop's own link: recorded at intake, or for a submission made before that (whose link is
            // the task directory's, naming the version the tick resolved) the link of the loop as it is now.
            let notice: string | undefined;
            if (remedy?.updatePlugin === true && !(commandId !== undefined && await scheduler.knownCommand(id, commandId))) {
              const link = await loopPluginSource(submission);
              const resolved = await (options.resolvePlugin ?? resolveOperatorPlugin)(submission, link !== undefined ? { link } : {}).catch((error: unknown) => { throw new HubHttpError(error instanceof Error ? error.message : String(error), 400); });
              const { bundlePath, bundleDigest } = resolved;
              notice = unchangedPluginNotice(submission.input, await submissionGraph(submission.input).catch(() => "the graph"), { ...(link !== undefined ? { link } : {}), ...resolved });
              remedy = { ...remedy, plugin: { bundlePath, bundleDigest } };
            }
            const resume = () => scheduler.resume(id, { ...command, ...(remedy !== undefined ? { remedy } : {}) });
            result = retention && remedy?.plugin ? await retention.protect([remedy.plugin.bundlePath], resume) : await resume();
            // A retried command is answered from the record: its notice too, while the resume it accepted has not settled
            // (the record's bundle is still the one the run was pinned to when it was accepted).
            if (notice === undefined && remedy?.updatePlugin === true && commandId !== undefined) {
              const item = result as HubSubmission;
              const recorded = [item.pendingCommand, item.launch?.command].find((c) => c?.id === commandId)?.remedy?.plugin;
              const settled = item.lastResume?.commandId === commandId && !["pending", "launched"].includes(item.lastResume.status);
              if (recorded !== undefined && !settled) {
                const link = await loopPluginSource(item).catch(() => undefined);
                notice = unchangedPluginNotice(item.input, await submissionGraph(item.input).catch(() => "the graph"), { ...recorded, ...(link !== undefined ? { link } : {}), ...await bundleVersion(recorded.bundlePath).then((version) => version !== undefined ? { version } : {}) });
              }
            }
            if (notice !== undefined) result = { ...(result as object), notice };
          }
          else if (action === "archive") result = await scheduler.archive(id);
          else if (action === "policy") result = await scheduler.updatePolicy(id, object(body.retry, "retry") as unknown as HubRetryPolicy, { ...command, ...(body.renew === true ? { renew: true } : {}) });
          else throw new HubHttpError("unknown submission operation", 404);
          await capture(); return respond(response, 202, result);
        }
      }
      throw new HubHttpError("unknown hub endpoint", 404);
    })().catch((error: unknown) => {
      if (response.headersSent || response.destroyed) return;
      const message = error instanceof Error ? error.message : String(error);
      const status = error instanceof HubHttpError ? error.status : /conflict|already|owned/.test(message) ? 409 : /unknown hub submission/.test(message) ? 404 : 400;
      respond(response, status, { error: message.slice(0, 2048) });
    });
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  server.maxConnections = 64;
  try {
    await removeStaleSocket(config.socket);
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(config.socket, () => { server.off("error", reject); resolve(); }); });
    await chmod(config.socket, 0o600);
    await writePrivateJsonOrText(path.join(config.directory, "endpoint.json"), JSON.stringify({ protocolVersion: 1, hubId: scheduler.list().hubId, socket: config.socket }));
    // Recovery is done and the socket is up: enabled loops may now tick on their schedule.
    loops.startScheduler();
  } catch (error) {
    clearInterval(timer); loops.stopScheduler(); server.close(); await scheduler.close({ detach: true }); await retention?.close().catch(() => undefined); throw error;
  }
  return {
    hub: scheduler, socket: config.socket,
    async close(closeOptions: { drain?: boolean; graceMs?: number } = {}) {
      if (closing) return;
      closing = true; clearInterval(timer); loops.stopScheduler(); shutdown.abort();
      const stopped = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeIdleConnections();
      let failure: unknown;
      try { await scheduler.close({ detach: !closeOptions.drain, ...(closeOptions.graceMs !== undefined ? { graceMs: closeOptions.graceMs } : {}) }); } catch (error) { failure = error; }
      try { await retention?.close(); } catch (error) { failure ??= error; }
      await stopped;
      await unlink(config.socket).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
      if (failure !== undefined) throw failure;
    },
  };
}

function respond(response: ServerResponse, status: number, value: unknown): void {
  const bytes = JSON.stringify(value);
  if (Buffer.byteLength(bytes) > 16 * 1024 * 1024) throw new HubHttpError("response exceeds the hub size limit; request fewer details", 413);
  response.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(bytes), "cache-control": "no-store" });
  response.end(bytes);
}
async function payload(request: IncomingMessage, keys: string[]): Promise<Record<string, unknown>> {
  const value = object(await readJson(request, 64 * 1024), "request");
  for (const key of Object.keys(value)) if (!keys.includes(key)) throw new HubHttpError(`unknown request field: ${key}`, 400);
  return value;
}
/** The longest one wait request is held open; the client asks again, from the cursor it was given. */
export const HUB_WAIT_MAX_MS = 25_000;
/**
 * Why an approve of `approvalId` would be refused for a missing required input, from the approvals the run's
 * last observation lists as pending (their declarations), or undefined. Matches the controller's own refusal
 * (`approvalRefusal`); an approval the observation does not list is left to it.
 */
export function missingApprovalInputs(submission: HubSubmission, approvalId: string, inputs: Record<string, string> | undefined): string | undefined {
  const approval = submission.observation?.approvals?.find((a) => a.id === approvalId);
  const missing = (approval?.inputs ?? []).filter((i) => i.required === true && !Object.hasOwn(inputs ?? {}, i.name));
  if (approval === undefined || missing.length === 0) return undefined;
  return `approval ${JSON.stringify(approvalId)} needs ${missing.length === 1 ? "input" : "inputs"} ${missing.map((i) => i.name).join(", ")}: ${missing.map((i) => `--input ${i.name}=<${i.pattern ?? "value"}>${i.description !== undefined ? ` (${i.description})` : ""}`).join("; ")}; nothing was recorded (graphloom hub inspect ${submission.id} lists every input)`;
}

/** A wait's or the inbox's scope from its query: `loop` and `submission` (repeatable), else the whole hub. */
function eventScope(query: URLSearchParams): HubEventScope {
  const loops = query.getAll("loop");
  const submissions = query.getAll("submission");
  if (loops.length + submissions.length > 64) throw new HubHttpError("at most 64 loops and submissions per scope", 400);
  for (const name of loops) if (!validLoopName(name)) throw new HubHttpError(`invalid loop name ${JSON.stringify(String(name).slice(0, 80))}`, 400);
  for (const id of submissions) if (id.length === 0 || id.length > 256 || /[\u0000-\u001f]/.test(id)) throw new HubHttpError("invalid submission", 400);
  if (query.get("all") === "1" || loops.length + submissions.length === 0) return { all: true };
  return { loops, submissions };
}
function isoTime(value: string, name: string): string {
  if (!/^\d{4}-\d{2}-\d{2}/.test(value) || !Number.isFinite(Date.parse(value))) throw new HubHttpError(`${name} must be an ISO time`, 400);
  return new Date(Date.parse(value)).toISOString();
}
function texts(value: unknown, name: string, min: number, max: number): string[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) throw new HubHttpError(`${name} must be a list of ${min} to ${max} strings`, 400);
  return value.map((item) => text(item, name, 256));
}
function text(value: unknown, name: string, max = 4096): string {
  if (typeof value !== "string" || !value || value.includes("\0") || Buffer.byteLength(value) > max) throw new HubHttpError(`invalid ${name}`, 400);
  return value;
}
async function privateDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())) throw new Error(`hub directory must be owned by this user with mode 0700: ${directory}`);
}
async function removeStaleSocket(socket: string): Promise<void> {
  try {
    const stat = await lstat(socket);
    if (!stat.isSocket() || (process.getuid && stat.uid !== process.getuid())) throw new Error(`refusing to replace non-owned socket path ${socket}`);
  } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  const active = await new Promise<boolean>((resolve, reject) => {
    const client = createConnection(socket);
    client.setTimeout(1000, () => client.destroy(new Error("existing hub socket did not respond")));
    client.once("connect", () => { client.destroy(); resolve(true); });
    client.once("error", (error: NodeJS.ErrnoException) => ["ECONNREFUSED", "ENOENT"].includes(error.code ?? "") ? resolve(false) : reject(error));
  });
  if (active) throw new Error(`another service is listening at ${socket}`);
  await unlink(socket);
}

export interface HubLogPage { launchId: string | null; stream: string; offset: number; nextOffset: number; text: string; capped: boolean; }
/** A launch's log page: the requested launch's, else the active launch's, else the latest one written. */
async function readLogs(directory: string, id: string, query: URLSearchParams, active?: string): Promise<HubLogPage> {
  const stream = query.get("stream") ?? "stderr";
  if (!["stdout", "stderr"].includes(stream)) throw new Error("log stream must be stdout or stderr");
  const offset = integer(Number(query.get("offset") ?? 0), "offset");
  const logs = path.join(directory, "submissions", id, "logs");
  const entries = await readdir(logs).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return []; throw error; });
  const candidates = await Promise.all(entries.filter((name) => /^l-[a-f0-9-]{36}\.(stdout|stderr)\.log$/.test(name) && name.endsWith(`.${stream}.log`)).map(async (name) => ({ name, at: (await lstat(path.join(logs, name))).mtimeMs })));
  candidates.sort((a, b) => b.at - a.at || a.name.localeCompare(b.name));
  const requested = query.get("launch");
  if (requested !== null && !/^l-[a-f0-9-]{36}$/.test(requested)) throw new Error("invalid launch ID");
  const current = active !== undefined && candidates.some((item) => item.name === `${active}.${stream}.log`) ? active : undefined;
  const launchId = requested ?? current ?? candidates[0]?.name.split(".")[0] ?? null;
  if (launchId === null) return { launchId, stream, offset, nextOffset: offset, text: "", capped: false };
  const handle = await open(path.join(logs, `${launchId}.${stream}.log`), "r");
  try {
    const size = (await handle.stat()).size;
    const buffer = Buffer.alloc(Math.min(32 * 1024, Math.max(0, size - offset)));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
    return { launchId, stream, offset, nextOffset: offset + bytesRead, text: buffer.subarray(0, bytesRead).toString("utf8"), capped: size >= 1024 * 1024 };
  } finally { await handle.close(); }
}
