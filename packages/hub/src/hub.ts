// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { mkdir, readFile, rm } from "node:fs/promises";
import { HUB_OBSERVATION_BYTES, HUB_REHEARSAL_KEY_PREFIX, HUB_REHEARSAL_STOP_AT, STOP_OUTCOME, hubStopBlocker, isRunDelivery } from "@graphloom/sdk";
import type { HubArchiveEntry, HubArchivedSubmission, HubCommand, HubConfig, HubLaunchWatchdog, HubWatchdogConfig, HubContinuation, HubKeyLookup, HubLaunchReport, HubObservation, HubRehearsal, HubResumeRemedy, HubRetryPolicy, HubRunCost, HubStatus, HubStorage, HubSubjectHolder, HubSubmission, HubUnindexedArchive, HubUnpurgedArchives, RunOutcome } from "@graphloom/sdk";
import { acquireHubLock } from "./lock.js";
import { diskHoldReason, freeDiskBytes, launchDiskPaths, lowFreeDisk } from "./disk.js";
import { formatBytes, latestLaunchMemoryRecord, launchMemoryEnd, launchMemoryRecord, validLaunchMemory, type HubLaunchMemory } from "./memory.js";
import { HubArchiveIndex, HubPurgeRefusals } from "./archive.js";
import { newLaunchUnit } from "./unit.js";
import { assertAdmission, durableWrite, finished, HubStore, RECORD_LIMIT, serializeSnapshot, STATE_BOUNDS, storageUse, syncDirectory, validateConfig } from "./store.js";
import type { HubSnapshot } from "./store.js";
import { HUB_SUBJECT_MAX_BYTES, HubClosingError, HubSubjectHeldError, validSubject, type HubDriver, type HubSubmitRequest, type OpenHubOptions } from "./types.js";

export const DEFAULT_HUB_CONFIG: HubConfig = {
  maxConcurrentRuns: 2,
  retry: { automatic: true, maxAutomaticResumes: 5, maxElapsedMs: 86400000, baseDelayMs: 30000, maxDelayMs: 1800000 },
  pollIntervalMs: 5000,
  shutdownGraceMs: 60000,
};
/**
 * The watchdog's defaults (docs/design-run-hub.md §6.3). The owner-exit grace is short: a controller's exit scan is
 * bounded at 30 s, so a launch whose run has been final for 2 minutes is stuck.
 */
export const DEFAULT_HUB_WATCHDOG: HubWatchdogConfig = { ownerExitGraceMs: 120_000, memoryPressureMs: 600_000, memoryPressureFullPercent: 50 };
/** A run status after which its controller has nothing left to do but exit. */
const finalRunStatuses = new Set(["stopped", "succeeded", "failed"]);
/** Most archived submissions listed that the archive index no longer holds; the oldest are kept. */
const UNINDEXED_LIMIT = 10_000;
const automaticCauses = new Set(["provider-cooldown", "executor-retry", "transient-provider", "transient-launch", "controller-crash", "service-interruption", "initialization-failed"]);
const operatorCauses = new Set(["approval", "authority", "budget", "pin-drift", "question", "reconciliation", "unknown", "operator-stop", "plugin-defect", "environment", "possible-defect", "decision"]);
const copy = <T>(value: T): T => structuredClone(value);
const message = (error: unknown): string => String(error instanceof Error ? error.message : error).slice(0, 1024);
const terminal = (s: HubSubmission): boolean => ["succeeded", "failed", "canceled"].includes(s.state);
const incompleteInitialization = (s: HubSubmission): boolean => s.observation?.continuation?.kind === "automatic" && s.observation.continuation.cause === "initialization-failed";
const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export async function openHub(options: OpenHubOptions): Promise<Hub> {
  let lockLost = false;
  let handleLoss = () => { lockLost = true; };
  const lock = await acquireHubLock(options.directory, () => handleLoss());
  const release = lock.release;
  try {
    const store = new HubStore(path.resolve(options.directory));
    let snapshot = await store.load();
    if (snapshot && options.config) {
      const config = { ...snapshot.config, ...options.config, maxConcurrentRuns: snapshot.config.maxConcurrentRuns, retry: { ...snapshot.config.retry, ...options.config.retry } };
      validateConfig(config);
      snapshot = { ...snapshot, config };
      await store.save(snapshot);
    }
    if (!snapshot) {
      const config = { ...DEFAULT_HUB_CONFIG, ...options.config, retry: { ...DEFAULT_HUB_CONFIG.retry, ...options.config?.retry } };
      validateConfig(config);
      snapshot = { schemaVersion: 1, hubId: `h-${randomUUID()}`, config, sequence: 0, submissions: {}, tombstones: [] };
      await store.save(snapshot);
    }
    for (const submission of Object.values(snapshot.submissions)) await store.command(submission, "");
    // Submissions settled before the hub kept each launch's memory record with them read the newest one on disk (§6.2).
    const backfilled: Record<string, HubSubmission["lastLaunchMemory"]> = {};
    for (const submission of Object.values(snapshot.submissions)) {
      if (submission.lastLaunchMemory !== undefined || submission.generation === 0) continue;
      const record = await latestLaunchMemoryRecord(path.join(path.resolve(options.directory), "submissions", submission.id, "launches"));
      if (record !== undefined && record.launchId !== submission.launch?.id) backfilled[submission.id] = record;
    }
    if (Object.keys(backfilled).length > 0) {
      const next: HubSnapshot = { ...snapshot, submissions: Object.fromEntries(Object.entries(snapshot.submissions).map(([id, s]) => [id, backfilled[id] !== undefined ? { ...s, lastLaunchMemory: backfilled[id] } : s])) };
      // Observability only: a snapshot near its capacity starts without the records rather than not at all.
      let fits = true;
      try { assertAdmission(next); } catch { fits = false; }
      if (fits) { await store.save(next); snapshot = next; }
    }
    await options.driver.probe({ lockPid: lock.pid });
    if (lockLost) throw new Error("kernel hub lock lost during startup");
    // §3.5: units this hub started with no record, or whose record never reached a grant, are stopped before anything is admitted.
    await options.driver.reconcile?.(snapshot.hubId, Object.values(snapshot.submissions).filter((s) => s.launch !== undefined).map((s) => ({ launch: copy(s.launch!), submission: copy(s) })));
    await rm(path.join(path.resolve(options.directory), "shutdown.json"), { force: true });
    const archiveIndex = await HubArchiveIndex.open(path.resolve(options.directory), snapshot.hubId, options.archiveIndexBounds);
    const hub = new Hub(store, snapshot, options, release, archiveIndex, await HubPurgeRefusals.open(path.resolve(options.directory), snapshot.hubId));
    handleLoss = () => hub.lockLost();
    // Startup reconciliation is complete before the caller can accept work.
    await hub.tick();
    hub.startPolling();
    return hub;
  } catch (error) { await release(); throw error; }
}

/** One serialized durable writer owns every slot transition. Views are immutable copies. */
export class Hub {
  private serial: Promise<unknown> = Promise.resolve();
  private timer: NodeJS.Timeout | undefined;
  private polling: Promise<void> | undefined;
  private fault: string | undefined;
  private closing = false;
  private closed = false;
  /** Why no new launch starts (docs/design-run-hub.md §9.2): a restart waits for the running launches to finish. */
  private held: string | undefined;
  /** The grace a `hub drain` asked for, which also bounds the stop-request kill in polling. */
  private drainGraceMs: number | undefined;
  private readonly now: () => number;
  private readonly monotonic: () => number;
  private readonly random: () => number;
  private readonly deadlines = new Map<string, number>();
  /**
   * What the memory-pressure watchdog has seen of each live launch, by launch id (monotonic times; not durable: a
   * restart starts over). The owner-exit watchdog counts from the launch's durable `runEndedAt` instead.
   */
  private readonly watched = new Map<string, { pressureSince?: number; highEvents?: number }>();
  private readonly driver: HubDriver;
  /** The snapshot file as this hub last wrote it. */
  private written: string | undefined;
  private measured: { snapshot: HubSnapshot; use: HubStorage } | undefined;
  constructor(private readonly store: HubStore, private snapshot: HubSnapshot, private readonly options: OpenHubOptions, private readonly release: () => Promise<void>, private readonly archiveIndex: HubArchiveIndex, private readonly purgeRefusals: HubPurgeRefusals) {
    this.now = options.now ?? Date.now;
    this.monotonic = options.monotonic ?? (() => performance.now());
    this.random = options.random ?? Math.random;
    this.driver = options.driver;
    for (const submission of Object.values(snapshot.submissions)) this.rememberDeadline(submission);
  }
  lockLost(): void {
    // The launches are separate units that outlive the hub: the hub that holds the lock re-attaches to them (design-hub-run-separation §4).
    this.fault = "kernel hub lock lost; admission disabled and the launches left running for the hub that holds the lock";
    this.closing = true;
    if (this.timer) clearInterval(this.timer);
    void this.driver.close?.();
  }
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new HubClosingError("hub is closed"));
    const result = this.serial.then(fn);
    this.serial = result.catch(() => undefined);
    return result;
  }
  private async commit(change: (next: HubSnapshot) => void): Promise<void> {
    if (this.fault) throw new Error(`hub persistence fault: ${this.fault}`);
    // Only what `change` touches is copied: the other records are the ones the current snapshot holds, which nothing edits in place.
    const submissions = { ...this.snapshot.submissions };
    const copied = new Set<string>();
    const next: HubSnapshot = { ...this.snapshot, config: copy(this.snapshot.config), submissions: new Proxy(submissions, {
      get(target, id: string) {
        if (Object.hasOwn(target, id) && !copied.has(id)) { copied.add(id); target[id] = copy(target[id]!); }
        return target[id];
      },
    }) };
    change(next);
    next.submissions = submissions;
    // Never the admission bound: a change of a submission the hub holds is not refused because others took the room (§4.4).
    const bytes = serializeSnapshot(next);
    // A poll that saw nothing new leaves the stored snapshot as it is (each live launch reads it again whenever it is replaced).
    try { if (bytes !== this.written) await this.store.write(bytes); } catch (error) {
      this.fault = message(error);
      throw error;
    }
    this.written = bytes;
    this.snapshot = next;
  }
  private get(id: string): HubSubmission {
    const submission = (Object.hasOwn(this.snapshot.submissions, id) ? this.snapshot.submissions[id] : undefined) ?? Object.values(this.snapshot.submissions).find((s) => s.runId === id);
    if (!submission) throw new Error(`unknown hub submission ${id}`);
    return submission;
  }
  /** How full the hub's state is, measured once per snapshot. */
  private storage(): HubStorage {
    if (this.measured?.snapshot !== this.snapshot) this.measured = { snapshot: this.snapshot, use: storageUse(this.snapshot) };
    return this.measured.use;
  }
  private stamp(): string { return new Date(this.now()).toISOString(); }
  private occupied(): number { return Object.values(this.snapshot.submissions).filter((s) => s.launch).length; }
  list(): HubStatus {
    return copy({ hubId: this.snapshot.hubId, maxConcurrentRuns: this.snapshot.config.maxConcurrentRuns, occupiedSlots: this.occupied(), submissions: Object.values(this.snapshot.submissions).sort((a, b) => a.queueSequence - b.queueSequence), storage: this.storage(), ...(this.fault ? { fault: this.fault } : {}), ...(this.held !== undefined ? { launchesHeld: this.held } : {}) });
  }
  /**
   * Starts no new launch from now on, for this process's lifetime: running launches
   * continue and settle, submissions are still accepted and queued, waiting ones still
   * become ready. A hub that restarts when idle (§9.2) holds launches so it gets idle;
   * nothing persists, so the restarted hub admits as usual.
   */
  holdNewLaunches(reason: string): void {
    this.held = reason.slice(0, 1024);
  }
  /** Whether a submit with this key (scoped as `submit` scopes it) would return an existing submission or conflict. */
  knowsKey(key: string, rehearsal: boolean): boolean { return this.lookupKey(key, rehearsal) !== undefined; }
  /**
   * What `submit` would return for this key, scoped as `submit` scopes it (a rehearsal's key lives apart): a live
   * submission's state, or an archived one's tombstone (its final state while the archive index holds the entry, and
   * `purged` once its run files were purged). Undefined when no submission or tombstone holds the key.
   */
  lookupKey(key: string, rehearsal: boolean): HubKeyLookup | undefined {
    const scoped = rehearsal ? `${HUB_REHEARSAL_KEY_PREFIX}${key}` : key;
    const live = Object.values(this.snapshot.submissions).find((s) => s.key === scoped);
    if (live) {
      const label = submissionOutcome(live)?.label;
      return { id: live.id, runId: live.runId, state: live.state, archived: false, ...(label !== undefined ? { outcome: label } : {}), ...((live.lastLaunchMemory?.oomKills ?? 0) > 0 ? { memoryKilled: true as const } : {}), ...(live.state === "canceled" && live.canceledWhileBlocked === true ? { canceledWhileBlocked: true as const } : {}) };
    }
    const tombstone = this.snapshot.tombstones.find((s) => s.key === scoped);
    if (!tombstone) return undefined;
    const entry = this.archiveIndex.get(tombstone.id);
    return {
      id: tombstone.id, runId: tombstone.runId, archived: true, ...(entry ? { state: entry.state } : {}), ...(entry?.purgedAt !== undefined ? { purged: true as const } : {}),
      ...(entry?.outcome !== undefined ? { outcome: entry.outcome.label } : {}), ...((entry?.lastLaunchMemory?.oomKills ?? 0) > 0 ? { memoryKilled: true as const } : {}),
      ...(entry?.state === "canceled" && entry.canceledWhileBlocked === true ? { canceledWhileBlocked: true as const } : {}),
    };
  }
  /**
   * The submission holding a subject (docs/design-run-hub.md §3.4), scoped as keys are (a rehearsal's subject lives apart from
   * a real one's): one that is live (any state but failed, canceled and succeeded) or succeeded and not yet archived. A failed
   * or canceled submission, and an archived one, releases its subject. Undefined when none holds it.
   */
  lookupSubject(subject: string, rehearsal: boolean): HubSubjectHolder | undefined {
    const holder = Object.values(this.snapshot.submissions)
      .filter((s) => s.subject === subject && (s.input.rehearsal !== undefined) === rehearsal && s.state !== "failed" && s.state !== "canceled")
      .sort((a, b) => a.queueSequence - b.queueSequence)[0];
    return holder === undefined ? undefined : { id: holder.id, runId: holder.runId, state: holder.state, ...(holder.key !== undefined ? { key: holder.key } : {}) };
  }
  /**
   * How many live (not yet succeeded, failed or canceled) submissions have a key starting with `prefix`, scoped as
   * `submit` scopes keys. A blocked, paused or waiting submission is live: it still needs someone. Archived
   * submissions are terminal and never counted.
   */
  countLive(prefix: string, rehearsal = false, options: { excludeBlocked?: boolean } = {}): number {
    const scoped = rehearsal ? `${HUB_REHEARSAL_KEY_PREFIX}${prefix}` : prefix;
    const final = options.excludeBlocked === true ? ["succeeded", "failed", "canceled", "blocked"] : ["succeeded", "failed", "canceled"];
    return Object.values(this.snapshot.submissions).filter((s) => s.key !== undefined && s.key.startsWith(scoped) && !final.includes(s.state)).length;
  }
  /** The ids of the blocked submissions, keyed as `prefix` says (as `countLive`), whose run stopped final as its plugin's defect (continuation cause `plugin-defect`). */
  pluginDefects(prefix: string, rehearsal = false): string[] {
    const scoped = rehearsal ? `${HUB_REHEARSAL_KEY_PREFIX}${prefix}` : prefix;
    return Object.values(this.snapshot.submissions)
      .filter((s) => s.state === "blocked" && s.key !== undefined && s.key.startsWith(scoped) && s.observation?.continuation?.kind === "operator" && s.observation.continuation.cause === "plugin-defect")
      .map((s) => s.id);
  }
  inspect(id: string): HubSubmission { return copy(this.get(id)); }
  /**
   * An archived submission, by submission or run id: its tombstone and, while the
   * bounded index keeps it, its index entry. Undefined for a live or unknown one.
   */
  archivedSubmission(id: string): { tombstone: HubArchivedSubmission; entry?: HubArchiveEntry } | undefined {
    const tombstone = this.snapshot.tombstones.find((item) => item.id === id || item.runId === id);
    if (!tombstone) return undefined;
    const entry = this.archiveIndex.get(tombstone.id);
    return { tombstone: copy(tombstone), ...(entry ? { entry } : {}) };
  }
  /**
   * Records in the archive index that an archived submission's run files were purged
   * (docs/design-run-hub.md §4.3); a repeat keeps the first time. Refuses a live
   * submission. Undefined when the index no longer holds the submission's entry.
   */
  async markPurged(id: string): Promise<HubArchiveEntry | undefined> {
    return this.enqueue(async () => {
      const archived = this.archivedSubmission(id);
      if (!archived) {
        const live = Object.values(this.snapshot.submissions).find((s) => s.id === id || s.runId === id);
        throw new Error(live ? `hub submission ${live.id} is ${live.state}, not archived` : `unknown hub submission ${id}`);
      }
      if (this.fault) throw new Error(`hub persistence fault: ${this.fault}`);
      await this.archiveIndex.markPurged(archived.tombstone.id, this.stamp());
      return this.archiveIndex.get(archived.tombstone.id);
    });
  }
  /** Remembers why the hub refused an archived submission's purge, or a dry run of one; without a `reason`, that it no longer does. */
  async markPurgeRefused(id: string, reason: string | undefined): Promise<void> {
    return this.enqueue(async () => {
      if (reason === undefined || this.snapshot.tombstones.some((item) => item.id === id)) await this.purgeRefusals.set(id, reason);
    });
  }
  /**
   * The archived submissions not purged yet, given the run ids that still have a state directory. The index drops its oldest
   * entries whether or not their files are gone; the tombstones stay, in archive order, so nothing is lost sight of.
   */
  unpurgedArchives(runsOnDisk: ReadonlySet<string>): HubUnpurgedArchives {
    const indexed = new Map(this.archiveIndex.list().map((entry) => [entry.id, entry]));
    const refused: HubUnpurgedArchives["refused"] = [];
    const unindexed: HubUnindexedArchive[] = [];
    const unindexedRefused: HubUnindexedArchive[] = [];
    let total = 0;
    let archivedBy = this.stamp();
    for (const tombstone of [...this.snapshot.tombstones].reverse()) {
      const entry = indexed.get(tombstone.id);
      archivedBy = tombstone.archivedAt ?? entry?.archivedAt ?? archivedBy;
      if (entry !== undefined ? entry.purgedAt !== undefined : !runsOnDisk.has(tombstone.runId)) continue;
      total++;
      const reason = this.purgeRefusals.reason(tombstone.id);
      if (reason !== undefined) refused.push({ id: tombstone.id, reason });
      if (entry === undefined) (reason === undefined ? unindexed : unindexedRefused).push({ id: tombstone.id, runId: tombstone.runId, archivedBy });
    }
    // However many refused ones pile up, they never keep the others out of a bounded answer.
    const named = [...unindexed.reverse(), ...unindexedRefused.reverse()].slice(0, UNINDEXED_LIMIT);
    return { total, refused, unindexed: named.sort((a, b) => Date.parse(a.archivedBy) - Date.parse(b.archivedBy)) };
  }
  /** The bounded archive index, oldest first (docs/design-run-hub.md §4.1). */
  archived(): HubArchiveEntry[] { return this.archiveIndex.list(); }
  /** Why the archive index started empty, when its file was unreadable. */
  get archiveIndexError(): string | undefined { return this.archiveIndex.loadError; }
  startPolling(): void {
    if (this.options.autoPoll === false || this.timer) return;
    this.timer = setInterval(() => { void this.tick().catch(() => undefined); }, this.snapshot.config.pollIntervalMs);
    this.timer.unref();
  }
  async submit(request: HubSubmitRequest): Promise<HubSubmission | HubArchivedSubmission> {
    request = copy(request);
    return this.enqueue(async () => {
      if (this.closing) throw new HubClosingError("hub is shutting down");
      validateSubmit(request);
      // A rehearsal's key lives in its own scope: a rehearsal and a real submission of one task never meet.
      if (request.key !== undefined && request.input.rehearsal !== undefined) request.key = `${HUB_REHEARSAL_KEY_PREFIX}${request.key}`;
      if (request.key !== undefined) {
        const existing = Object.values(this.snapshot.submissions).find((s) => s.key === request.key) ?? this.snapshot.tombstones.find((s) => s.key === request.key);
        if (existing) {
          if (existing.requestDigest !== request.requestDigest || existing.contentDigest !== canonicalDigest(request.input)) throw new Error("idempotency key conflicts with a different request");
          return copy(existing);
        }
      }
      // One submission per subject (§3.4), checked after the key: a retried submit returns its submission whatever holds the subject.
      if (request.subject !== undefined && request.forceSubject !== true) {
        const holder = this.lookupSubject(request.subject, request.input.rehearsal !== undefined);
        if (holder) throw new HubSubjectHeldError(request.subject, holder);
      }
      const id = `s-${randomUUID()}`;
      const directory = path.join(this.store.directory, "submissions", id);
      const { task, config, ...metadata } = request.input;
      const stored = { ...metadata, taskFile: path.join(directory, "task.yaml"), ...(config === undefined ? {} : { configFile: path.join(directory, "config.json") }) };
      const submission: HubSubmission = {
        // A rehearsal's run carries the rehearsal run-ID prefix, so a plugin keeps its refs in the rehearsal namespace.
        id, runId: `${request.input.rehearsal !== undefined ? "rehearsal-" : ""}hub-${randomUUID()}`, hubId: this.snapshot.hubId, acceptedAt: this.stamp(), updatedAt: this.stamp(), requestDigest: request.requestDigest, contentDigest: canonicalDigest(request.input),
        ...(request.key === undefined ? {} : { key: request.key }), ...(request.subject === undefined ? {} : { subject: request.subject }), input: stored, desiredAction: "execute", state: "queued", queueSequence: this.snapshot.sequence + 1,
        generation: 0, automaticResumes: 0, retry: copy(this.snapshot.config.retry), failureRepeats: 0, progressRevision: 0, journalBytes: 0,
        stateBounds: STATE_BOUNDS,
      };
      // Capacity rejection is an ordinary admission error, not a store fault.
      assertAdmission({ ...this.snapshot, submissions: { ...this.snapshot.submissions, [id]: submission } });
      await mkdir(directory, { recursive: true, mode: 0o700 });
      // File fsync alone does not persist this new submission directory's entry.
      await syncDirectory(path.dirname(directory));
      await durableWrite(stored.taskFile, task);
      if (config !== undefined && stored.configFile) await durableWrite(stored.configFile, config);
      await this.commit((next) => { next.sequence++; next.submissions[id] = submission; });
      // Acceptance does not wait for execution. The serialized scheduler runs afterward.
      this.wake();
      return copy(submission);
    });
  }
  private wake(): void { if (!this.closing && this.options.autoPoll !== false) queueMicrotask(() => { void this.tick().catch(() => undefined); }); }
  async setLimit(limit: number): Promise<HubStatus> {
    return this.enqueue(async () => {
      validateConfig({ ...this.snapshot.config, maxConcurrentRuns: limit });
      await this.commit((next) => { next.config.maxConcurrentRuns = limit; });
      this.wake();
      return this.list();
    });
  }
  pause(id: string, options: { commandId?: string } = {}): Promise<HubSubmission> { return this.command(id, "pause", options.commandId); }
  cancel(id: string, options: { commandId?: string } = {}): Promise<HubSubmission> { return this.command(id, "cancel", options.commandId); }
  /**
   * Whether this submission already recorded `commandId` and answers a retry from the
   * record. A resume the run never applied (withdrawn, or held by a pause) is not
   * answered from the record: its retry applies it (docs/design-run-hub.md §3.2).
   */
  knownCommand(id: string, commandId: string): Promise<boolean> {
    return this.enqueue(async () => {
      const submission = this.get(id);
      return (await this.store.command(submission, commandId)) !== undefined && !reapplicable(submission, commandId);
    });
  }
  resume(id: string, options: { commandId?: string; remedy?: HubResumeRemedy } = {}): Promise<HubSubmission> { return this.command(id, "resume", options.commandId, options.remedy); }
  private command(id: string, kind: "pause" | "cancel" | "resume", commandId: string = randomUUID(), remedy?: HubResumeRemedy): Promise<HubSubmission> {
    return this.enqueue(async () => {
      bounded(commandId, "command id", 256);
      validateRemedy(remedy);
      const submission = this.get(id);
      // The hub-resolved plugin bundle is not part of the client's request: a retried command ID matches without it.
      const { plugin: _plugin, ...requested } = remedy ?? {};
      const requestDigest = canonicalDigest({ kind, remedy: remedy === undefined ? undefined : requested });
      const previous = await this.store.command(submission, commandId);
      // A retried command is answered from the record, unless it is a resume the run never
      // applied: then the retry applies it, never reporting success for nothing (§3.2).
      let retried = false;
      if (previous) {
        if (previous.digest !== requestDigest) throw new Error("command ID conflicts with a different command");
        if (kind !== "resume" || !reapplicable(submission, commandId)) return this.inspect(id);
        retried = true;
      }
      if (submission.desiredAction === "cancel") throw new Error("canceled submissions cannot be resumed or changed");
      if (submission.state === "succeeded") throw new Error("completed submissions cannot be restarted");
      // A failed submission released its subject (§3.4): resumed or paused (which makes it a holder again), it takes it back
      // only when no other submission has it since.
      if (kind !== "cancel" && submission.state === "failed" && submission.subject !== undefined) {
        const holder = this.lookupSubject(submission.subject, submission.input.rehearsal !== undefined);
        if (holder && holder.id !== submission.id) throw new HubSubjectHeldError(submission.subject, holder, `cancel or archive ${holder.id} before ${kind === "pause" ? "pausing" : "resuming"} ${submission.id}`);
      }
      // A rehearsal's supervisor is the scenario's script: there is no harness to move it to.
      if (kind === "resume" && remedy?.supervisor !== undefined && submission.input.rehearsal !== undefined) throw new Error("a rehearsal submission's supervisor is its scenario's script; --supervisor applies to real submissions only");
      if (kind === "resume" && remedy?.answer !== undefined && submission.input.rehearsal !== undefined) throw new Error("a rehearsal submission's supervisor is its scenario's script; --answer applies to real submissions only");
      if (kind === "resume" && remedy?.recheck !== undefined && submission.input.rehearsal !== undefined) throw new Error("a rehearsal submission replays its scenario; --recheck applies to real submissions only");
      if (kind === "resume" && remedy && incompleteInitialization(submission)) throw new Error("resume remedies cannot be applied before initialization; retry without a remedy");
      // A resume held by a pause is replaced by a new remedy; any other pending command is not.
      const held = submission.desiredAction === "hold" && !submission.launch ? submission.pendingCommand : undefined;
      if (kind === "resume" && remedy && (submission.launch || (submission.pendingCommand && submission.pendingCommand !== held))) throw new Error("a remedy needs a drained submission with no pending command");
      // A finished submission made live again takes a live one's room: admitted like a new one, before anything is recorded (§4.4).
      if (kind !== "cancel" && finished(submission)) {
        const again: HubSubmission = { ...submission, state: "queued", pendingCommand: { id: commandId, kind, acceptedAt: this.stamp(), ...(remedy ? { remedy } : {}) } };
        assertAdmission({ ...this.snapshot, submissions: { ...this.snapshot.submissions, [submission.id]: again } });
      }
      // A retried held command keeps its identity; its remedy is the retry's (the same request,
      // with the plugin bundle the hub resolved again for an --update-plugin).
      const command: HubCommand = retried && submission.pendingCommand?.id === commandId
        ? { ...copy(submission.pendingCommand), ...(remedy ? { remedy: copy(remedy) } : {}) }
        : { id: commandId, kind, acceptedAt: this.stamp(), ...(remedy ? { remedy: copy(remedy) } : {}) };
      const cursor = retried ? submission.journalBytes : await this.store.journal(submission, { commandId, digest: requestDigest, acceptedAt: command.acceptedAt });
      await this.commit((next) => {
        const s = next.submissions[submission.id]!;
        s.journalBytes = cursor;
        s.updatedAt = this.stamp();
        s.desiredAction = kind === "pause" ? "hold" : kind === "cancel" ? "cancel" : "execute";
        // A cancel of a blocked submission (no launch to drain) resolves what the operator was asked; loops read this (design-loop §8.1).
        if (kind === "cancel" && s.state === "blocked" && !s.launch) s.canceledWhileBlocked = true;
        delete s.blocker;
        if (kind === "resume") {
          delete s.canceledWhileBlocked;
          if (!s.launch && s.state !== "queued") {
            s.queueSequence = ++next.sequence;
            s.state = "queued";
          }
          if (!s.launch) {
            delete s.eligibleAt;
            delete s.automaticPending;
          }
          // A plain resume releases a held remedy rather than replacing it: the next launch applies it.
          const keepsHeld = !remedy && !retried && s.pendingCommand?.kind === "resume" && s.pendingCommand.remedy !== undefined;
          // Nor does it displace the remedy a draining launch carries: if the run did not
          // apply it, settlement puts it back in place of this plain resume.
          const draining = s.launch?.stopRequestedAt !== undefined && s.launch.command?.kind === "resume" && s.launch.command.remedy !== undefined;
          if ((!s.launch || s.launch.stopRequestedAt) && !keepsHeld) {
            s.pendingCommand = command;
            if (!(draining && !remedy)) s.lastResume = { commandId, status: "pending", at: this.stamp() };
          }
        } else {
          // A pause keeps an accepted resume for the next resume; a cancel withdraws it.
          if (kind === "cancel" || s.pendingCommand?.kind !== "resume") {
            if (s.pendingCommand?.kind === "resume" && s.lastResume?.commandId === s.pendingCommand.id) s.lastResume = { commandId: s.pendingCommand.id, status: "withdrawn", reason: "the submission was canceled before a launch applied it", at: this.stamp() };
            delete s.pendingCommand;
          }
          delete s.automaticPending;
          delete s.eligibleAt;
          if (s.launch) {
            s.launch.stopRequestedAt = this.stamp();
            s.launch.stopReason = kind;
            s.launch.stopCommandId = commandId;
            s.state = "stopping";
          } else s.state = kind === "pause" ? "paused" : "canceled";
        }
      });
      this.rememberDeadline(this.get(id));
      // A cancel with no launch to drain ends the submission now.
      if (kind === "cancel" && this.get(submission.id).state === "canceled") this.notifyEnded(submission.id);
      // The desired state is durable before signalling; failures leave a held reservation.
      if (kind !== "resume") await this.signalStop(submission.id);
      this.wake();
      return this.inspect(id);
    });
  }
  async updatePolicy(id: string, policy: HubRetryPolicy, options: { commandId?: string; renew?: boolean } = {}): Promise<HubSubmission> {
    return this.enqueue(async () => {
      validateConfig({ ...this.snapshot.config, retry: policy });
      const s = this.get(id);
      if (s.launch) throw new Error("policy changes require a drained submission");
      const commandId = options.commandId ?? randomUUID();
      bounded(commandId, "command id", 256);
      const requestDigest = canonicalDigest({ policy, renew: options.renew === true });
      const previous = await this.store.command(s, commandId);
      if (previous) {
        if (previous.digest !== requestDigest) throw new Error("command ID conflicts with a different command");
        return this.inspect(id);
      }
      const cursor = await this.store.journal(s, { commandId, digest: requestDigest, acceptedAt: this.stamp() });
      await this.commit((next) => {
        const item = next.submissions[s.id]!;
        item.retry = copy(policy); item.journalBytes = cursor;
        if (options.renew) { item.automaticResumes = 0; item.failureRepeats = 0; delete item.retryStartedAt; delete item.failureFingerprint; }
      });
      return this.inspect(id);
    });
  }
  async archive(id: string): Promise<HubArchivedSubmission> {
    return this.enqueue(async () => {
      const archived = this.snapshot.tombstones.find((entry) => entry.id === id || entry.runId === id);
      if (archived) return copy(archived);
      const s = this.get(id);
      if (!terminal(s) || s.launch) throw new Error("only terminal drained submissions can be archived");
      const tombstone: HubArchivedSubmission = { archived: true, id: s.id, runId: s.runId, requestDigest: s.requestDigest, contentDigest: s.contentDigest, ...(s.key ? { key: s.key } : {}), archivedAt: this.stamp() };
      if (this.fault) throw new Error(`hub persistence fault: ${this.fault}`);
      // History first: a crash before the snapshot commits leaves an index entry for a
      // still-live submission, which searches skip; the reverse would lose the entry.
      let described: Pick<HubArchiveEntry, "graph" | "request" | "stateDir" | "rehearsalVerdict"> = {};
      try { described = await this.options.describeArchive?.(copy(s)) ?? {}; } catch { described = {}; }
      const blocker = submissionBlocker(s);
      await this.archiveIndex.add({
        archived: true, id: s.id, runId: s.runId, ...(s.key ? { key: s.key } : {}),
        ...(described.graph !== undefined ? { graph: described.graph } : {}),
        repoPath: s.input.repoPath, taskPath: s.input.taskPath, requestDigest: s.requestDigest,
        ...(described.request !== undefined ? { request: described.request } : {}),
        acceptedAt: s.acceptedAt, settledAt: s.updatedAt, archivedAt: tombstone.archivedAt!, state: s.state as HubArchiveEntry["state"],
        ...(described.stateDir !== undefined ? { stateDir: described.stateDir } : {}),
        ...(blocker ? { blocker } : {}),
        ...(submissionOutcome(s) !== undefined ? { outcome: submissionOutcome(s)! } : {}),
        // What the run cost, kept from its last observation so a digest of an archived window still sums it.
        ...(s.observation?.cost !== undefined ? { cost: s.observation.cost } : {}),
        ...(s.input.rehearsal !== undefined ? { rehearsal: s.input.rehearsal } : {}),
        ...(described.rehearsalVerdict !== undefined ? { rehearsalVerdict: described.rehearsalVerdict } : {}),
        ...(s.lastLaunchMemory !== undefined ? { lastLaunchMemory: s.lastLaunchMemory } : {}),
        ...(s.state === "canceled" && s.canceledWhileBlocked === true ? { canceledWhileBlocked: true as const } : {}),
      });
      await this.commit((next) => { delete next.submissions[s.id]; next.tombstones = [...next.tombstones, tombstone]; });
      return tombstone;
    });
  }
  tick(): Promise<void> {
    if (this.polling) return this.polling;
    // Potentially slow owning-runtime reads never occupy the mutation writer. Polls coalesce.
    const active = Object.values(this.snapshot.submissions).filter((s) => s.launch).map(copy);
    const results: { submission: HubSubmission; result?: Awaited<ReturnType<HubDriver["inspect"]>>; error?: string }[] = [];
    let cursor = 0;
    const inspect = async () => {
      while (cursor < active.length) {
        const submission = active[cursor++]!;
        try { results.push({ submission, result: await this.driver.inspect(submission.launch!, submission) }); }
        catch (error) { results.push({ submission, error: message(error) }); }
      }
    };
    this.polling = Promise.all(Array.from({ length: Math.min(4, active.length) }, inspect))
      .then(() => this.enqueue(() => this.tickInside(results)))
      .finally(() => { this.polling = undefined; });
    return this.polling;
  }
  private async tickInside(observed: { submission: HubSubmission; result?: Awaited<ReturnType<HubDriver["inspect"]>>; error?: string }[]): Promise<void> {
    if (this.fault) return;
    for (const item of observed) {
      const s = this.snapshot.submissions[item.submission.id];
      if (!s?.launch || s.launch.id !== item.submission.launch?.id || s.launch.generation !== item.submission.launch.generation) continue;
      const result = item.result;
      if (!result) { await this.blockLaunch(s.id, `execution inspection failed: ${item.error}`); continue; }
      if (result.observation && !validObservation(result.observation)) {
        await this.blockLaunch(s.id, "owning runtime returned an invalid continuation observation");
        continue;
      }
      const observation = result.observation;
      if (result.execution === "drained" && result.ownerGone && result.externalStopped) {
        await this.settle(s.id, observation, validReport(result.report, s) ? result.report : undefined, validLaunchMemory(result.memory) ? result.memory : undefined);
      } else {
        await this.commit((next) => {
          const current = next.submissions[s.id]!;
          const launch = current.launch!;
          if (observation && observation.stateRevision >= (current.observation?.stateRevision ?? 0)) current.observation = observation;
          // §6.3: the first poll that sees this launch's run final while the launch has not drained records when,
          // durably (the owner-exit watchdog counts from it, across hub restarts). A final status at or below the
          // revision the run had when the launch was reserved is its earlier stop: a resumed run reads it until its first save.
          if (launch.phase === "granted" && observation && observation.stateRevision > (launch.priorStateRevision ?? -1)) {
            if (finalRunStatuses.has(observation.status)) launch.runEndedAt ??= this.stamp();
            else delete launch.runEndedAt;
          }
          // The run ended and its controller exited, but what it ran outside the launch is not confirmed stopped:
          // the operator is needed (the slot stays held), and the next poll that confirms the cleanup settles it.
          const leftovers = launch.runEndedAt !== undefined && result.ownerGone && !result.externalStopped && result.execution !== "live";
          if (launch.failure) {
            current.state = "blocked";
            current.blocker = launch.failure.message;
          } else if (leftovers) {
            current.state = "blocked";
            current.blocker = `the run is ${current.observation?.status ?? "final"} and its controller exited, but cleanup outside the launch is not confirmed, so the launch keeps its slot: ${result.reason ?? "external execution remains unverified"}`.slice(0, 1024);
          } else if (result.execution === "uncertain" || !result.externalStopped && result.execution === "drained") {
            current.blocker = (result.reason ?? "execution drainage is not verified").slice(0, 1024);
          } else if (!launch.stopRequestedAt) {
            current.state = launch.phase !== "granted" ? "starting" : launch.runEndedAt !== undefined ? "exiting" : "running";
            delete current.blocker;
          }
        });
        await this.watchdog(s.id, result);
        const current = this.get(s.id);
        if (current.launch?.stopRequestedAt) {
          await this.signalStop(s.id);
          // A launch whose run is final and whose controller outlived the grace has nothing left to save: killed now (§6.3).
          if (current.launch.watchdog?.kind === "owner-outlived-run" || this.now() - Date.parse(current.launch.stopRequestedAt) >= (this.drainGraceMs ?? this.snapshot.config.shutdownGraceMs)) {
            try { await this.driver.kill(copy(current.launch), copy(current)); }
            catch (error) { await this.blockLaunch(s.id, `forced cleanup failed: ${message(error)}`); }
          }
        }
      }
    }
    if (this.closing || this.fault) return;
    await this.promoteReady();
    // Checked before each admission: a hold that lands while a launch prepares stops the next one.
    const lowDisk = new Set<string>();
    while (this.held === undefined && this.occupied() < this.snapshot.config.maxConcurrentRuns) {
      const candidate = Object.values(this.snapshot.submissions).filter((s) => s.state === "queued" && s.desiredAction === "execute" && !s.launch && this.ready(s) && !lowDisk.has(s.id)).sort((a, b) => a.queueSequence - b.queueSequence)[0];
      if (!candidate) break;
      // Free disk is checked where this launch writes; a held submission stays queued and is looked at again on the next poll (§6.4).
      // It comes before the retry allowance: time spent held does not count against an automatic retry's window.
      if (await this.holdForDisk(candidate)) { lowDisk.add(candidate.id); continue; }
      const current = this.get(candidate.id);
      if (current.automaticPending && !this.retryAllowed(current)) {
        await this.commit((next) => { const s = next.submissions[candidate.id]!; s.state = "blocked"; s.blocker = this.exhausted(s); });
        continue;
      }
      await this.launch(candidate.id);
    }
    const stale = Object.values(this.snapshot.submissions).filter((s) => s.diskHold !== undefined && (s.state !== "queued" || s.desiredAction !== "execute"));
    if (stale.length > 0) await this.commit((next) => { for (const item of stale) { const s = next.submissions[item.id]!; delete s.diskHold; if (s.state === "queued") delete s.blocker; } });
  }
  /**
   * Whether `candidate`'s launch is held for low free disk (docs/design-run-hub.md §6.4). The hold is recorded on the
   * submission (its blocker and `diskHold`) when it begins, when the volume changes and when the free space moves by a GiB,
   * so a long hold does not rewrite the snapshot on every poll or raise an event for every change.
   */
  private async holdForDisk(candidate: HubSubmission): Promise<boolean> {
    const min = this.snapshot.config.minFreeDiskGiB ?? 0;
    if (!(min > 0)) return this.releaseDiskHold(candidate);
    // A loop's key is `loop:<name>:<subject>:<generation>`; a loop the operator listed is never held (it may be what frees the space).
    const loop = /^loop:([A-Za-z0-9][A-Za-z0-9._-]{0,63}):/.exec(candidate.key ?? "")?.[1];
    if (loop !== undefined && this.snapshot.config.diskGateExemptLoops?.includes(loop) === true) return this.releaseDiskHold(candidate);
    const low = await lowFreeDisk(launchDiskPaths(this.options.directory, candidate), min, this.options.freeDiskBytes ?? freeDiskBytes);
    if (low === undefined) return this.releaseDiskHold(candidate);
    const prior = candidate.diskHold;
    if (prior === undefined || candidate.blocker === undefined || prior.path !== low.path || prior.minFreeGiB !== low.minFreeGiB || Math.abs(prior.freeGiB - low.freeGiB) >= 1) {
      await this.commit((next) => {
        const s = next.submissions[candidate.id]!;
        s.diskHold = { ...low, since: prior?.since ?? this.stamp() };
        s.blocker = diskHoldReason(low);
      });
    }
    return true;
  }
  /** Ends a hold: the held time is not counted against an automatic retry's elapsed window. Never holds, so false. */
  private async releaseDiskHold(candidate: HubSubmission): Promise<false> {
    const hold = candidate.diskHold;
    if (hold === undefined) return false;
    const held = Math.max(0, this.now() - Date.parse(hold.since));
    await this.commit((next) => {
      const s = next.submissions[candidate.id]!;
      delete s.diskHold; delete s.blocker;
      if (s.retryStartedAt !== undefined) s.retryStartedAt = new Date(Date.parse(s.retryStartedAt) + held).toISOString();
    });
    return false;
  }
  /**
   * Stops a launch that will not end by itself (docs/design-run-hub.md §6.3): its run's
   * state is final but its processes are still running `ownerExitGraceMs` after the
   * launch's durable `runEndedAt`, or its cgroup stayed under memory pressure for
   * `memoryPressureMs`. The stop goes through the ordinary drain path (a stop request,
   * then `cgroup.kill`: at once for a run already final, else after shutdownGraceMs);
   * the record on the launch says why, and settling decides what follows.
   */
  private async watchdog(id: string, result: Awaited<ReturnType<HubDriver["inspect"]>>): Promise<void> {
    const s = this.get(id);
    const launch = s.launch;
    if (!launch || launch.phase !== "granted" || launch.stopRequestedAt || launch.failure || result.execution === "drained") return;
    const config = { ...DEFAULT_HUB_WATCHDOG, ...this.snapshot.config.watchdog };
    const now = this.monotonic();
    const seen = this.watched.get(launch.id) ?? {};
    this.watched.set(launch.id, seen);
    let trip: Omit<HubLaunchWatchdog, "detectedAt"> | undefined;
    // Counted on the wall clock from the durable record, so a hub restart does not start it over. A launch with nothing
    // left running (its owner gone, its cgroup empty) has nothing to stop, only its cleanup, which blocks it instead
    // (tickInside). A cleared owner claim alone is not that: its process may still be alive.
    if (config.ownerExitGraceMs > 0 && launch.runEndedAt !== undefined && !(result.ownerGone && result.execution !== "live") && this.now() - Date.parse(launch.runEndedAt) >= config.ownerExitGraceMs) {
      trip = { kind: "owner-outlived-run", detail: `the run is ${s.observation?.status ?? "final"} since ${launch.runEndedAt}, but its launch was still running ${duration(config.ownerExitGraceMs)} later (its controller did not exit); the hub killed the launch` };
    }
    const pressure = result.pressure;
    if (config.memoryPressureMs > 0 && pressure !== undefined) {
      const throttled = pressure.high !== undefined && pressure.high !== null && pressure.current !== undefined && pressure.current >= pressure.high
        && seen.highEvents !== undefined && pressure.highEvents > seen.highEvents;
      const stalled = pressure.fullAvg60 !== undefined && pressure.fullAvg60 >= config.memoryPressureFullPercent;
      seen.highEvents = pressure.highEvents;
      if (throttled || stalled) {
        seen.pressureSince ??= now;
        if (trip === undefined && now - seen.pressureSince >= config.memoryPressureMs) {
          const what = [
            throttled ? `memory ${formatBytes(pressure.current)} above its memory.high ${formatBytes(pressure.high)}, throttled on every poll` : undefined,
            pressure.fullAvg60 !== undefined ? `memory pressure full avg60 ${pressure.fullAvg60}%` : undefined,
          ].filter(Boolean).join(", ");
          trip = { kind: "memory-pressure", detail: `the launch stayed under memory pressure for ${duration(config.memoryPressureMs)} (${what}); the hub stopped the launch` };
        }
      } else delete seen.pressureSince;
    } else {
      // A poll without a sample breaks the run of consecutive ones: an unobserved interval is never counted as pressure.
      delete seen.pressureSince;
      delete seen.highEvents;
    }
    if (trip === undefined) return;
    const commandId = randomUUID();
    await this.commit((next) => {
      const item = next.submissions[id]!;
      const current = item.launch!;
      current.watchdog = { ...trip, detail: trip.detail.slice(0, 1024), detectedAt: this.stamp() };
      // A service interruption, as the managed protocol knows it: a running controller yields at
      // its next safe point and records nothing the operator must answer. Settling reads the watchdog.
      current.stopRequestedAt = this.stamp();
      current.stopReason = "service-interruption";
      current.stopCommandId = commandId;
      item.state = "stopping";
      item.updatedAt = this.stamp();
    });
    await this.driver.appendLog?.(copy(launch), copy(this.get(id)), `graphloom: hub watchdog: ${trip.detail}`).catch(() => undefined);
  }
  private ready(s: HubSubmission): boolean {
    return (!s.eligibleAt || Date.parse(s.eligibleAt) <= this.now()) && (!this.deadlines.has(s.id) || this.deadlines.get(s.id)! <= this.monotonic());
  }
  private rememberDeadline(s: HubSubmission): void {
    if (s.eligibleAt) this.deadlines.set(s.id, this.monotonic() + Math.max(0, Date.parse(s.eligibleAt) - this.now()));
    else this.deadlines.delete(s.id);
  }
  private async promoteReady(): Promise<void> {
    const ready = Object.values(this.snapshot.submissions).filter((s) => s.state === "waiting" && s.desiredAction === "execute" && this.ready(s));
    if (!ready.length) return;
    await this.commit((next) => { for (const item of ready) { const s = next.submissions[item.id]!; s.state = "queued"; s.queueSequence = ++next.sequence; } });
  }
  private async blockLaunch(id: string, reason: string): Promise<void> {
    await this.commit((next) => { const s = next.submissions[id]!; s.state = "blocked"; s.blocker = reason.slice(0, 1024); });
  }
  /** A launch settled, or a submission was canceled with none: the driver runs its run's owed teardown (§20), in the background. */
  private notifyEnded(id: string): void {
    const s = this.get(id);
    if (s.launch || !this.driver.settled) return;
    void this.driver.settled(copy(s)).catch(() => undefined);
  }
  private async signalStop(id: string): Promise<void> {
    const s = this.get(id);
    if (!s.launch?.stopReason || !s.launch.stopCommandId) return;
    try { await this.driver.stop(copy(s.launch), copy(s), s.launch.stopReason, s.launch.stopCommandId); }
    catch (error) { await this.blockLaunch(id, `stop request failed; reservation retained: ${message(error)}`); }
  }
  private retryAllowed(s: HubSubmission): boolean {
    return this.retryLimit(s) === undefined;
  }
  /** Which automatic-retry limit `s` has reached, in words, or undefined while retries remain. */
  private retryLimit(s: HubSubmission): string | undefined {
    if (!s.retry.automatic) return "automatic retry is off for this submission";
    if (s.automaticResumes >= s.retry.maxAutomaticResumes) return `retry allowance used (${s.automaticResumes}/${s.retry.maxAutomaticResumes} automatic resumes)`;
    if (s.failureRepeats >= 3) return `the same failure repeated ${s.failureRepeats} times without accepted progress`;
    if (s.retryStartedAt && this.now() >= Date.parse(s.retryStartedAt) + s.retry.maxElapsedMs) return `retry window of ${duration(s.retry.maxElapsedMs)} since ${s.retryStartedAt} elapsed`;
    return undefined;
  }
  /** The blocker of a submission whose automatic retries stopped: the limit reached and the last cause. */
  private exhausted(s: HubSubmission, limit = this.retryLimit(s) ?? "automatic retry stopped"): string {
    return `automatic retry stopped: ${limit}${s.lastFailure ? `; last cause: ${s.lastFailure}` : ""}`.slice(0, 1024);
  }
  private async settle(id: string, observation?: HubObservation, report?: HubLaunchReport, memory?: HubLaunchMemory): Promise<void> {
    const before = this.get(id);
    // A granted launch that wrote no report and whose cgroup records an OOM kill ended on memory (§6.2);
    // a launch that reported its end survived whatever its cgroup recorded.
    const memoryEnd = before.launch!.phase === "granted" && report === undefined ? launchMemoryEnd(memory) : undefined;
    // The driver reconciles input it changed for this launch (a plugin update) before the record settles.
    let inputUpdate: { bundlePath: string; bundleDigest: string } | undefined;
    let inputFailure: string | undefined;
    if (this.driver.settleInput) {
      try {
        inputUpdate = await this.driver.settleInput(copy(before.launch!), copy(before));
        if (inputUpdate !== undefined && !validPluginBundle(inputUpdate)) throw new Error("driver returned an invalid plugin bundle");
      } catch (error) { inputUpdate = undefined; inputFailure = `plugin reconciliation failed: ${message(error)}`.slice(0, 1024); }
    }
    const cursor = await this.store.journal(before, { commandId: `launch:${before.launch!.id}`, digest: digest(before.launch), acceptedAt: this.stamp(), event: "settled", launch: before.launch!, ...(observation ? { observation } : {}) });
    // What the run stopped on before this launch: a refused remedy leaves it in force (§3.2).
    // Captured when the launch was reserved: polling has since replaced the observation with
    // the launch's own (a pin mismatch, say). Launches reserved before that field existed fall
    // back to the observation, which is right when no poll saw the launch's own stop.
    const earlier = before.launch!.priorBlocker ?? (before.observation?.status !== "succeeded" ? before.observation?.blocker : undefined);
    await this.commit((next) => {
      const s = next.submissions[id]!;
      const launch = s.launch!;
      const launchFailure = launch.failure?.message;
      const granted = launch.phase === "granted";
      const refusal = granted && report?.outcome === "refused" ? report.refusal : undefined;
      // The operator resume this launch carried, and whether the run applied it (§3.2).
      const resume = launch.command?.kind === "resume" ? launch.command : undefined;
      const applied = resume !== undefined && report?.command?.id === resume.id && report.command.applied;
      // A plugin update the run refused: it ran to the pin check and stopped on the mismatch.
      // The command did not take effect, whatever the launch reported.
      const pluginRefused = granted && resume?.remedy?.updatePlugin === true && observation?.continuation?.kind === "operator" && observation.continuation.cause === "pin-drift"
        ? (observation.blocker ?? "the run refused the plugin update") : undefined;
      s.journalBytes = cursor;
      // What its cgroup recorded at its end stays with the submission once the cgroup is gone (§6.2).
      if (memory !== undefined) s.lastLaunchMemory = launchMemoryRecord(launch.id, this.stamp(), memory);
      delete s.launch;
      delete s.blocker;
      s.updatedAt = this.stamp();
      if (observation) s.observation = observation;
      // An applied --upgrade moved the run to this GraphLoom, whose launches read the hub's state by its size (§4.4).
      if (applied && resume?.remedy?.upgrade === true) s.stateBounds = STATE_BOUNDS;
      if (inputUpdate) { s.input.bundlePath = inputUpdate.bundlePath; s.input.bundleDigest = inputUpdate.bundleDigest; }
      if (resume !== undefined && s.lastResume?.commandId === resume.id) {
        if (refusal) s.lastResume = { commandId: resume.id, status: "refused", reason: refusal.reason.slice(0, 512), at: this.stamp() };
        else if (pluginRefused) s.lastResume = { commandId: resume.id, status: "refused", reason: `plugin update refused: ${pluginRefused}`.slice(0, 512), at: this.stamp() };
        else if (applied) s.lastResume = { commandId: resume.id, status: "applied", at: this.stamp() };
        // Not applied: a pause keeps it for the next resume, and so do a plain resume accepted
        // while this launch drained and a launch that never started its run. Anything else
        // withdraws it, and resending its command ID applies it. Never dropped silently.
        else if (s.desiredAction === "hold" || (s.desiredAction === "execute" && !inputFailure && ((!granted && !launchFailure) || (s.pendingCommand?.kind === "resume" && s.pendingCommand.remedy === undefined)))) {
          s.pendingCommand = resume;
          s.lastResume = { commandId: resume.id, status: "pending", reason: s.desiredAction === "hold" ? "the launch was withdrawn before the run applied it; held by the pause, it applies on the next resume" : "the launch ended before the run applied it; the next launch applies it", at: this.stamp() };
        } else {
          const why = s.desiredAction === "cancel" ? "the submission was canceled" : inputFailure ?? launchFailure ?? report?.error ?? "the launch ended";
          s.lastResume = { commandId: resume.id, status: "withdrawn", reason: `not applied: ${why}; resend the same command ID to apply it`.slice(0, 512), at: this.stamp() };
        }
      }
      if (s.desiredAction !== "execute") { s.state = s.desiredAction === "hold" ? "paused" : "canceled"; return; }
      // An unreconciled plugin input admits no further launch, not even an already accepted resume; only a completed run ignores it.
      if (inputFailure && !(observation?.continuation?.kind === "complete" && observation.status === "succeeded")) {
        delete s.pendingCommand; s.state = "blocked"; s.blocker = inputFailure; return;
      }
      // A refusal is deterministic: the same request is refused again, so it blocks at once with
      // the reason, and the run stays as it was (a corrected resume still applies).
      if (refusal) {
        delete s.pendingCommand;
        s.state = "blocked";
        s.blocker = `${resume ? "resume" : "launch"} refused: ${refusal.reason.slice(0, 600)}${earlier && earlier !== refusal.reason ? `; the run still stops on: ${earlier}` : ""}`.slice(0, 1024);
        return;
      }
      if (s.pendingCommand?.kind === "resume") { s.state = "queued"; s.queueSequence = ++next.sequence; return; }
      if (!granted && launchFailure) { s.state = "blocked"; s.blocker = launchFailure; return; }
      if (!granted) { s.state = "queued"; s.queueSequence = ++next.sequence; return; }
      const continuation = observation?.continuation;
      if (continuation?.kind === "complete" && observation?.status === "succeeded") { s.state = "succeeded"; return; }
      if (continuation?.kind === "terminal") { s.state = "failed"; s.blocker = continuation.cause; return; }
      // Stopped by the watchdog (§6.3): a stop the run recorded for the operator stands; otherwise the watchdog's cause decides.
      if (launch.watchdog !== undefined && !(continuation?.kind === "operator" && continuation.cause !== "reconciliation")) {
        this.settleWatchdog(s, launch.watchdog, launch.stopCommandId, observation);
        return;
      }
      const interruptionId = launch.stopReason === "service-interruption" ? launch.stopCommandId : launch.command?.kind === "service-interruption" ? launch.command.id : undefined;
      if (interruptionId && launch.mode !== "reconcile" && continuation?.kind === "operator" && continuation.cause === "reconciliation") {
        s.state = "queued"; s.queueSequence = ++next.sequence; s.reconciliationPending = true;
        s.pendingCommand = { id: interruptionId, kind: "service-interruption", acceptedAt: this.stamp() };
        delete s.automaticPending;
        return;
      }
      if (continuation?.kind === "operator") {
        s.state = "blocked";
        const stop = observation?.blocker ?? continuation.cause;
        const blocker = memoryEnd !== undefined ? `the launch was ${memoryEnd.kind === "limit" ? "killed: " : ""}${memoryEnd.text}; the run stops on: ${stop}` : stop;
        // A refused plugin update replaces the run's stop with the pin mismatch; the stop it
        // answered (an approval it waits on, say) is still in force, so both are shown.
        // The run's own stop is kept whole up to its bound, cut only at a line boundary, so a command
        // the blocker names (an approval's, say) is never cut in the middle.
        s.blocker = pluginRefused !== undefined
          ? `plugin update refused: ${blocker.slice(0, 500)}${earlier && earlier !== blocker ? `; the run still stops on: ${earlier}` : ""}`.slice(0, 1024)
          : hubStopBlocker(s.id, blocker);
        // The hub's copy never pushes the submission's record past its bound: it gives way to the observation, which keeps the run's text.
        const over = Buffer.byteLength(JSON.stringify(s)) - (RECORD_LIMIT - 512);
        if (over > 0 && pluginRefused === undefined) s.blocker = hubStopBlocker(s.id, blocker, Math.max(256, Buffer.byteLength(JSON.stringify(s.blocker)) - over));
        return;
      }
      const planned = interruptionId && continuation?.kind === "automatic" && continuation.cause === "service-interruption" && continuation.interruptionCommandId === interruptionId;
      if (planned) {
        s.state = "queued"; s.queueSequence = ++next.sequence;
        if (launch.mode === "reconcile") delete s.reconciliationPending; else s.reconciliationPending = true;
        s.pendingCommand = { id: interruptionId, kind: "service-interruption", acceptedAt: this.stamp() };
        delete s.automaticPending;
        return;
      }
      if (memoryEnd !== undefined && (!continuation || continuation.kind === "automatic")) {
        this.settleMemory(s, memoryEnd, observation);
        return;
      }
      // Without a report and without a recorded stop, the launch was killed or crashed.
      const unreported = !report && (!continuation || (continuation.kind === "automatic" && ["controller-crash", "initialization-failed"].includes(continuation.cause))) ? "the launch ended without reporting its end (killed or crashed)" : undefined;
      if (!continuation || continuation.kind !== "automatic" || continuation.cause === "service-interruption") {
        // Read-only inspection cannot establish crash safety. Reconciliation stays inside a slot.
        if (!observation) {
          s.reconciliationPending = true;
          this.scheduleRetry(s, { kind: "automatic", cause: "controller-crash", fingerprint: `unobserved:${s.runId}`, stateRevision: s.observation?.stateRevision ?? 0 }, observation, report?.error ?? unreported);
        } else { s.state = "blocked"; s.blocker = "owning controller did not authorize automatic continuation"; }
        return;
      }
      this.scheduleRetry(s, continuation, observation, report?.error ?? unreported);
    });
    this.watched.delete(before.launch!.id);
    this.rememberDeadline(this.get(id));
    this.notifyEnded(id);
    // A launch that ended without reporting its end (killed, or crashed) gets its log's closing line from the hub (§8).
    if (before.launch!.phase === "granted" && report === undefined && this.driver.appendLog) {
      const after = this.get(id);
      const line = `graphloom: run ${after.runId} ${after.state}: ${before.launch!.watchdog !== undefined ? before.launch!.watchdog.detail : memoryEnd !== undefined ? `the launch was ${memoryEnd.kind === "limit" ? "killed: " : ""}${memoryEnd.text}` : "the launch ended without reporting its end"}; the hub settled it${after.blocker ? `; blocker: ${after.blocker}` : after.eligibleAt ? `; next attempt at ${after.eligibleAt}` : ""}`;
      await this.driver.appendLog(copy(before.launch!), copy(after), line).catch(() => undefined);
    }
  }
  /**
   * A launch the OOM killer ended (§6.2). Killed at its own memory limit: one automatic
   * retry, since the run resumes from its last accepted state and a coincidence of
   * concurrent jobs need not recur; reached again with no accepted progress between,
   * the working set does not fit the limit and the operator decides. Killed outside its
   * own limit (the service's or the host's memory): an ordinary crash under the normal
   * retry allowance.
   */
  private settleMemory(s: HubSubmission, end: { kind: "limit" | "outside"; text: string }, observation?: HubObservation): void {
    if (!observation) s.reconciliationPending = true;
    const fingerprint = `${end.kind === "limit" ? "memory-limit" : "memory-outside"}:${s.runId}`;
    const progressed = observation !== undefined && observation.progressRevision > s.progressRevision;
    if (end.kind === "limit" && s.failureFingerprint === fingerprint && !progressed) {
      s.failureRepeats++;
      s.lastFailure = `memory-limit: ${end.text}`.slice(0, 512);
      s.state = "blocked";
      s.blocker = `${end.text}; reached again on its automatic retry with no accepted progress, so the hub does not retry it: raise launchMemoryMax in hub.json and restart the hub (or lower the run's parallel jobs), then graphloom hub resume ${s.id}`.slice(0, 1024);
      return;
    }
    const continuation = observation?.continuation?.kind === "automatic" ? observation.continuation : undefined;
    this.scheduleRetry(s, {
      kind: "automatic", cause: "controller-crash", fingerprint, stateRevision: observation?.stateRevision ?? s.observation?.stateRevision ?? 0,
      ...(continuation?.notBefore ? { notBefore: continuation.notBefore } : {}),
    }, observation, end.text);
  }
  /**
   * A launch the watchdog stopped (§6.3). One whose run had already stopped retryably
   * continues as that stop says. Otherwise it is retried like a crash, from its last
   * accepted state (resumed directly, as after a kill at the memory limit); stopped again for the same cause with no accepted progress between,
   * it blocks for the operator, as a second kill at the memory limit does.
   */
  private settleWatchdog(s: HubSubmission, watchdog: HubLaunchWatchdog, stopCommandId: string | undefined, observation?: HubObservation): void {
    const continuation = observation?.continuation;
    const own = continuation?.kind === "automatic" && !(continuation.cause === "service-interruption" && continuation.interruptionCommandId === stopCommandId) ? continuation : undefined;
    if (watchdog.kind === "owner-outlived-run" && own !== undefined) { this.scheduleRetry(s, own, observation, watchdog.detail); return; }
    // As after a kill at the memory limit (settleMemory): the run's state says how it stopped (a yield it recorded,
    // or `running` for a killed controller, which resumes as from a crash). Only a run the hub could not observe, or
    // one killed with effects in flight (its stop asks for reconciliation), reconciles first: a reconcile-only launch
    // replaces the watchdog's fingerprint before it could repeat, so no other run gets one.
    if (!observation || (continuation?.kind === "operator" && continuation.cause === "reconciliation")) s.reconciliationPending = true;
    const fingerprint = `${watchdog.kind}:${s.runId}`;
    const progressed = observation !== undefined && observation.progressRevision > s.progressRevision;
    if (s.failureFingerprint === fingerprint && !progressed) {
      s.failureRepeats++;
      s.lastFailure = `${watchdog.kind}: ${watchdog.detail}`.slice(0, 512);
      s.state = "blocked";
      const advice = watchdog.kind === "memory-pressure"
        ? "find what holds the memory (graphloom hub inspect --panel usage), raise launchMemoryHigh in hub.json or lower the run's parallel jobs"
        : "find why its controller does not exit (graphloom hub logs)";
      s.blocker = `${watchdog.detail}; it happened again on its automatic retry with no accepted progress, so the hub does not retry it: ${advice}, then graphloom hub resume ${s.id}`.slice(0, 1024);
      return;
    }
    this.scheduleRetry(s, { kind: "automatic", cause: "controller-crash", fingerprint, stateRevision: observation?.stateRevision ?? s.observation?.stateRevision ?? 0 }, observation, watchdog.detail);
  }
  private scheduleRetry(s: HubSubmission, continuation: Extract<HubContinuation, { kind: "automatic" }>, observation?: HubObservation, detail?: string): void {
    if (observation && observation.progressRevision > s.progressRevision) { s.failureRepeats = 0; delete s.failureFingerprint; s.progressRevision = observation.progressRevision; }
    s.failureRepeats = s.failureFingerprint === continuation.fingerprint ? s.failureRepeats + 1 : 1;
    s.failureFingerprint = continuation.fingerprint;
    s.retryStartedAt ??= this.stamp();
    const cause = detail ?? observation?.blocker;
    s.lastFailure = `${continuation.cause}${cause ? `: ${cause}` : ""}`.replace(/\s+/g, " ").slice(0, 512);
    if (!this.retryAllowed(s)) { s.state = "blocked"; s.blocker = this.exhausted(s); return; }
    const delay = Math.min(s.retry.maxDelayMs, s.retry.baseDelayMs * 2 ** Math.min(s.automaticResumes, 30));
    const jitter = delay * Math.min(1, Math.max(0, this.random())) * 0.2;
    const notBefore = continuation.notBefore ? Date.parse(continuation.notBefore) : 0;
    const eligible = Math.max(this.now() + delay + jitter, notBefore + (notBefore ? 1000 + 1000 * Math.max(0, Math.min(1, this.random())) : 0));
    if (eligible >= Date.parse(s.retryStartedAt) + s.retry.maxElapsedMs) { s.state = "blocked"; s.blocker = this.exhausted(s, `the next attempt (${new Date(eligible).toISOString()}) falls after the retry window of ${duration(s.retry.maxElapsedMs)} since ${s.retryStartedAt}`); return; }
    s.eligibleAt = new Date(eligible).toISOString();
    s.state = "waiting";
    s.automaticPending = true;
  }
  private async launch(id: string): Promise<void> {
    await this.commit((next) => {
      const s = next.submissions[id]!;
      const failureDriven = s.automaticPending === true;
      const automatic = failureDriven || s.pendingCommand?.kind === "service-interruption";
      // An explicit resume must carry its one-use remedy to normal controller admission.
      // The controller still reconciles existing effects before applying that remedy.
      const mode = incompleteInitialization(s) ? "initial" : s.reconciliationPending ? s.pendingCommand?.kind === "resume" ? "resume" : "reconcile" : s.observation ? "resume" : "initial";
      s.generation++;
      const launchId = `l-${randomUUID()}`;
      const priorBlocker = s.observation?.status !== "succeeded" ? s.observation?.blocker : undefined;
      s.launch = {
        id: launchId, unit: newLaunchUnit(this.options.directory, s.hubId, launchId), generation: s.generation, mode,
        phase: "reserved", reservedAt: this.stamp(), automatic,
        ...(s.observation !== undefined ? { priorStateRevision: s.observation.stateRevision } : {}),
        ...(s.pendingCommand ? { command: s.pendingCommand } : {}),
        ...(priorBlocker ? { priorBlocker: priorBlocker.slice(0, 1024) } : {}),
        ...(automatic && s.observation?.continuation?.kind === "automatic" ? { continuationFingerprint: s.observation.continuation.fingerprint } : automatic && s.failureFingerprint ? { continuationFingerprint: s.failureFingerprint } : {}),
      };
      if (failureDriven) s.automaticResumes++;
      if (s.pendingCommand?.kind === "resume" && s.lastResume?.commandId === s.pendingCommand.id) s.lastResume = { commandId: s.pendingCommand.id, status: "launched", at: this.stamp() };
      if (s.diskHold !== undefined) { delete s.diskHold; delete s.blocker; }
      delete s.pendingCommand; delete s.automaticPending; delete s.reconciliationPending; delete s.eligibleAt;
      s.state = "starting";
    });
    this.deadlines.delete(id);
    try {
      let s = this.get(id);
      const { unit: started, ...identity } = await this.driver.prepare(copy(s.launch!), copy(s));
      if (!identity.bootId || !Number.isSafeInteger(identity.pid) || identity.pid < 1 || !/^\d+$/.test(identity.startTime)) throw new Error("driver returned invalid Linux process identity");
      await this.commit((next) => { const launch = next.submissions[id]!.launch!; launch.identity = identity; launch.phase = "prepared"; if (started !== undefined && launch.unit !== undefined) { launch.unit.invocationId = started.invocationId; if (started.cgroup !== undefined) launch.unit.cgroup = started.cgroup; } });
      await this.commit((next) => { const launch = next.submissions[id]!.launch!; launch.phase = "granted"; launch.grantedAt = this.stamp(); });
      s = this.get(id);
      await this.driver.grant(copy(s.launch!), copy(s));
      await this.commit((next) => { next.submissions[id]!.state = "running"; });
    } catch (error) {
      // No speculative replacement: even a rejected spawn can have created descendants.
      if (!this.fault) await this.commit((next) => {
        const s = next.submissions[id]!;
        const reason = `launch failed; containment must be reconciled: ${message(error)}`.slice(0, 1024);
        s.launch!.failure = { occurredAt: this.stamp(), message: reason };
        s.state = "blocked";
        s.blocker = reason;
      });
    }
  }
  /**
   * Closes the hub. By default (`detach` false) every launch is asked to yield (`service-interruption`) and drained, then
   * killed past the grace: today's service-interruption stop, which `graphloom hub drain` asks for. With `detach` the hub only
   * stops its timers and releases its lock: launches are separate units that keep running, and the next hub re-attaches
   * (docs/design-hub-run-separation.md §3.4).
   */
  async close(options: { graceMs?: number; detach?: boolean } = {}): Promise<void> {
    if (this.closed) return;
    if (this.timer) clearInterval(this.timer);
    this.closing = true;
    try {
      if (options.detach) {
        // Let a write in progress finish, then leave every launch exactly as it is.
        await this.serial.catch(() => undefined);
        await durableWrite(path.join(path.resolve(this.options.directory), "shutdown.json"), JSON.stringify({ at: this.stamp(), reason: "hub stopped; launches left running" })).catch(() => undefined);
        return;
      }
      await this.drainLaunches(options.graceMs);
    } finally {
      await this.driver.close?.();
      this.closed = true;
      await this.release();
    }
  }
  private async drainLaunches(graceMs?: number): Promise<void> {
    await this.enqueue(async () => {
      for (const item of Object.values(this.snapshot.submissions)) {
        if (!item.launch || item.launch.stopReason) continue;
        const commandId = randomUUID();
        await this.commit((next) => {
          const s = next.submissions[item.id]!;
          s.launch!.stopReason = "service-interruption"; s.launch!.stopCommandId = commandId; s.launch!.stopRequestedAt = this.stamp(); s.state = "stopping";
        });
        await this.signalStop(item.id);
      }
    });
    this.drainGraceMs = graceMs;
    const until = performance.now() + (graceMs ?? this.snapshot.config.shutdownGraceMs);
    while (this.occupied() && performance.now() < until && !this.fault) { await this.tick(); await new Promise((resolve) => setTimeout(resolve, Math.min(100, Math.max(0, until - performance.now())))); }
    // After a lost lock another hub owns the launches: nothing is killed (design-hub-run-separation §4).
    if (!this.fault) for (const s of Object.values(this.snapshot.submissions)) if (s.launch) {
      try { await this.driver.kill(copy(s.launch), copy(s)); } catch { /* Reservation persists for restart reconciliation. */ }
    }
    if (!this.fault) await this.tick();
  }
}

/**
 * A submission's blocker: the hub's own, else the run's last recorded one. A succeeded
 * submission has none, whatever its completion stop recorded (plugins often say "none").
 */
export function submissionBlocker(s: HubSubmission): string | undefined {
  if (s.state === "succeeded") return undefined;
  return s.blocker ?? (s.observation?.status === "succeeded" ? undefined : s.observation?.blocker);
}
/**
 * What an `exiting` submission shows (docs/design-run-hub.md §6.3): when its run reached its final state, and that
 * its launch still holds the slot while its processes exit. Undefined for any other state.
 */
export function submissionExiting(s: HubSubmission): string | undefined {
  if (s.state !== "exiting" || s.launch?.runEndedAt === undefined) return undefined;
  return `run ${s.observation?.status ?? "ended"} at ${s.launch.runEndedAt}; launch still exiting`;
}
/**
 * A succeeded submission's plugin-defined outcome (`skipped`, say) and its result, from the run's last
 * observation; undefined for any other state. The hub shows it and never reads it.
 */
export function submissionOutcome(s: HubSubmission): RunOutcome | undefined {
  return s.state === "succeeded" && s.observation?.status === "succeeded" ? s.observation.outcome : undefined;
}
/** Whether a retried resume `commandId` was never applied, so its retry applies it (§3.2). */
function reapplicable(s: HubSubmission, commandId: string): boolean {
  const last = s.lastResume;
  return last?.commandId === commandId && (last.status === "withdrawn" || (last.status === "pending" && s.desiredAction === "hold"));
}
/** A launch report the driver returned for this exact launch, bounded; anything else is ignored. */
function validReport(report: HubLaunchReport | undefined, s: HubSubmission): report is HubLaunchReport {
  if (report === undefined || !s.launch || report.launchId !== s.launch.id || report.generation !== s.launch.generation) return false;
  if (!["completed", "refused", "error"].includes(report.outcome) || Buffer.byteLength(JSON.stringify(report)) > 4096) return false;
  return report.outcome !== "refused" || (typeof report.refusal?.reason === "string" && report.refusal.reason.length > 0);
}
function duration(ms: number): string {
  if (ms % 86400000 === 0) return `${ms / 86400000}d`;
  if (ms % 3600000 === 0) return `${ms / 3600000}h`;
  if (ms % 60000 === 0) return `${ms / 60000}m`;
  return `${Math.round(ms / 1000)}s`;
}
function bounded(value: unknown, label: string, limit: number): asserts value is string {
  if (typeof value !== "string" || value.length === 0 || Buffer.byteLength(value) > limit || value.includes("\0")) throw new Error(`invalid ${label}`);
}
function validateSubmit(request: HubSubmitRequest): void {
  if (!/^[a-f0-9]{64}$/.test(request.requestDigest)) throw new Error("requestDigest must be SHA-256");
  if (request.key !== undefined) bounded(request.key, "idempotency key", 256);
  if (request.key !== undefined && request.input?.rehearsal === undefined && request.key.startsWith(HUB_REHEARSAL_KEY_PREFIX)) throw new Error(`idempotency key prefix ${HUB_REHEARSAL_KEY_PREFIX} is reserved for rehearsal submissions`);
  if (request.subject !== undefined && !validSubject(request.subject)) throw new Error(`invalid subject: one line of at most ${HUB_SUBJECT_MAX_BYTES} bytes with no control character`);
  if (request.forceSubject !== undefined && (typeof request.forceSubject !== "boolean" || (request.forceSubject && request.subject === undefined))) throw new Error("forceSubject is a boolean and needs a subject");
  if (!request.input || typeof request.input !== "object") throw new Error("submission input is required");
  bounded(request.input.task, "task bytes", 2 * 1024 * 1024);
  if (request.input.config !== undefined) bounded(request.input.config, "config bytes", 2 * 1024 * 1024);
  for (const key of ["taskPath", "repoPath", "bundlePath", "runtimePath"] as const) {
    bounded(request.input[key], key, 1024);
    if (!path.isAbsolute(request.input[key])) throw new Error(`${key} must be absolute`);
  }
  if (request.input.pluginLink !== undefined) {
    bounded(request.input.pluginLink, "pluginLink", 1024);
    if (!path.isAbsolute(request.input.pluginLink)) throw new Error("pluginLink must be absolute");
  }
  for (const key of ["baseCommit", "bundleDigest", "runtimeDigest"] as const) bounded(request.input[key], key, 256);
  if (request.input.rehearsal !== undefined) validateRehearsal(request.input.rehearsal);
  if (request.input.base !== undefined) validateBase(request.input.base, request.input.baseCommit);
  const { task: _task, config: _config, ...metadata } = request.input;
  if (Buffer.byteLength(JSON.stringify(metadata)) > 4096) throw new Error("submission metadata exceeds 4 KiB");
}
/** A submission's recorded base (docs/design-run-hub.md §3.5): its source, the base commit itself, and short strings. */
function validateBase(value: unknown, baseCommit: string): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("base must be an object");
  const base = value as Record<string, unknown>;
  if (base.source !== "remote" && base.source !== "local" && base.source !== "task") throw new Error("base.source must be remote, local or task");
  if (base.commit !== baseCommit) throw new Error("base.commit must be the submission's baseCommit");
  for (const [key, item] of Object.entries(base)) {
    if (key === "source" || key === "commit") continue;
    if (!["remote", "branch", "fetchedAt", "requested", "note"].includes(key)) throw new Error(`unknown base field ${key}`);
    if (typeof item !== "string") throw new Error(`base.${key} must be a string`);
    bounded(item, `base.${key}`, key === "note" ? 512 : 256);
  }
}
function validateRehearsal(value: unknown): asserts value is HubRehearsal {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("rehearsal settings must be an object");
  for (const [key, item] of Object.entries(value)) {
    if (key === "scenario" && typeof item === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(item)) continue;
    if (key === "commands" && (item === "stub" || item === "run")) continue;
    if (key === "offline" && item === true) continue;
    if (key === "stopAt" && typeof item === "string" && HUB_REHEARSAL_STOP_AT.test(item)) continue;
    throw new Error(`unknown or invalid rehearsal setting ${key}`);
  }
}
function validateRemedy(remedy: HubResumeRemedy | undefined): void {
  if (!remedy) return;
  // An answer's text (at most 2,000 characters) fits in 8 KiB with the rest.
  if (typeof remedy !== "object" || Array.isArray(remedy) || Buffer.byteLength(JSON.stringify(remedy)) > 8192) throw new Error("resume remedy exceeds its 8 KiB bound");
  const booleanKeys = new Set(["reconciled", "updateExecutors", "updatePlugin", "upgrade"]);
  const stringKeys = new Set(["approve", "decline", "supervisor", "reason", "answer", "text", "recheck"]);
  for (const [key, value] of Object.entries(remedy)) {
    if (booleanKeys.has(key) && typeof value === "boolean") continue;
    if (stringKeys.has(key) && typeof value === "string" && value.length > 0) continue;
    if (key === "inputs" && value && typeof value === "object" && !Array.isArray(value) && Object.values(value).every((v) => typeof v === "string")) continue;
    if (key === "toolchains" && value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length > 0
      && Object.entries(value).every(([name, v]) => /^[a-z][a-z0-9-]{0,31}$/.test(name) && typeof v === "string" && /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/.test(v))) continue;
    if (key === "plugin" && validPluginBundle(value)) continue;
    throw new Error(`unknown or invalid resume remedy ${key}`);
  }
  if (remedy.approve && remedy.decline) throw new Error("cannot approve and decline the same resume");
  if ((remedy.answer === undefined) !== (remedy.text === undefined)) throw new Error("an answer needs both the question id and its text");
  if (remedy.answer && (remedy.approve || remedy.decline)) throw new Error("an answer is one decision; approve or decline in another resume");
  if (remedy.plugin && remedy.updatePlugin !== true) throw new Error("a resume plugin bundle needs updatePlugin");
  if (remedy.recheck !== undefined && (remedy.recheck === "" || remedy.recheck.length > 256 || /[\u0000-\u001f\u007f]/.test(remedy.recheck))) throw new Error("a recheck names one requirement id");
  if (remedy.recheck !== undefined && remedy.decline !== undefined) throw new Error("a recheck runs the run again and a decline leaves it stopped; resume once for each");
}
function validPluginBundle(value: unknown): value is { bundlePath: string; bundleDigest: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return entries.length === 2 && entries.every(([key, item]) => (key === "bundlePath" || key === "bundleDigest") && typeof item === "string" && item.length > 0 && Buffer.byteLength(item) <= 1024 && !item.includes("\0"))
    && path.isAbsolute((value as { bundlePath: string }).bundlePath);
}
function validObservation(observation: HubObservation): boolean {
  // The run's cost is reporting, never scheduling input: kept as its declared fields only, and a malformed one is dropped,
  // not a reason to block the launch.
  if (observation.cost !== undefined) {
    const cost = projectRunCost(observation.cost);
    if (cost === undefined) delete observation.cost;
    else observation.cost = cost;
  }
  if (observation.protocolVersion !== 1 || !Number.isSafeInteger(observation.stateRevision) || observation.stateRevision < 0 || !Number.isSafeInteger(observation.progressRevision) || observation.progressRevision < 0 || !Number.isFinite(Date.parse(observation.observedAt)) || typeof observation.status !== "string" || Buffer.byteLength(JSON.stringify(observation)) > HUB_OBSERVATION_BYTES) return false;
  if (observation.blocker !== undefined && typeof observation.blocker !== "string") return false;
  if (observation.approvals !== undefined && !validApprovals(observation.approvals)) return false;
  const o = observation.outcome;
  if (o !== undefined && (observation.status !== "succeeded" || typeof o !== "object" || o === null || typeof o.label !== "string" || !STOP_OUTCOME.test(o.label) || typeof o.summary !== "string" || (o.nothingToDeliver !== undefined && o.nothingToDeliver !== true) || (o.delivery !== undefined && !isRunDelivery(o.delivery)))) return false;
  if (observation.runBase !== undefined && (typeof observation.runBase !== "string" || !/^[0-9a-f]{40,64}$/.test(observation.runBase))) return false;
  const c = observation.continuation;
  if (!c) return true;
  if (c.kind === "complete") return observation.status === "succeeded";
  if (c.kind === "terminal") return ["failed", "initialization-failed"].includes(c.cause);
  if (c.kind === "operator") return operatorCauses.has(c.cause) && Array.isArray(c.evidenceRefs) && c.evidenceRefs.every((e) => typeof e === "string");
  if (c.kind === "automatic" && c.cause === "initialization-failed" && (observation.status !== "initialization-failed" || observation.stateRevision !== 0 || observation.progressRevision !== 0)) return false;
  return c.kind === "automatic" && automaticCauses.has(c.cause) && typeof c.fingerprint === "string" && c.fingerprint.length > 0 && c.fingerprint.length <= 512 && c.stateRevision === observation.stateRevision && (!c.notBefore || Number.isFinite(Date.parse(c.notBefore)));
}

/**
 * An observation's `cost` (docs/design-run-hub.md §8.3) as HubRunCost declares it, its declared fields only
 * (finite, non-negative numbers or null); undefined for a malformed one.
 */
function projectRunCost(value: unknown): HubRunCost | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const c = value as Record<string, unknown>;
  const count = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
  const countOrNull = (v: unknown): v is number | null => v === null || count(v);
  const t = c.tokens as Record<string, unknown> | null | undefined;
  if (t !== null && (typeof t !== "object" || Array.isArray(t) || !count(t.input) || !count(t.output) || !count(t.cacheRead) || !count(t.cacheWrite) || !count(t.total))) return undefined;
  if (typeof c.tokensComplete !== "boolean" || typeof c.costComplete !== "boolean") return undefined;
  if (!countOrNull(c.costUsd) || !countOrNull(c.interventions) || !countOrNull(c.wallMs) || !countOrNull(c.runningMs)) return undefined;
  if (c.since !== null && (typeof c.since !== "string" || c.since.length > 64)) return undefined;
  return {
    tokens: t === null ? null : { input: t.input as number, output: t.output as number, cacheRead: t.cacheRead as number, cacheWrite: t.cacheWrite as number, total: t.total as number },
    tokensComplete: c.tokensComplete, costUsd: c.costUsd, costComplete: c.costComplete,
    interventions: c.interventions, wallMs: c.wallMs, runningMs: c.runningMs, since: c.since as string | null,
  };
}

/** The declared approvals an observation names: ids, inputs and texts as an SDK declaration has them. */
function validApprovals(value: unknown): boolean {
  if (!Array.isArray(value) || value.length > 8) return false;
  const text = (v: unknown) => v === undefined || (typeof v === "string" && v.length <= 1024);
  return value.every((a) => a !== null && typeof a === "object" && typeof a.id === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(a.id)
    && text(a.stageId) && text(a.description) && text(a.unavailable)
    && (a.inputs === undefined || (Array.isArray(a.inputs) && a.inputs.length <= 8 && a.inputs.every((i: unknown) => {
      const input = i as Record<string, unknown> | null;
      return input !== null && typeof input === "object" && typeof input.name === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(input.name)
        && text(input.description) && text(input.pattern) && (input.required === undefined || typeof input.required === "boolean");
    }))));
}

/** Used under the controller lock immediately before managed side effects. */
export async function assertHubGrant(directory: string, grant: { hubId: string; submissionId: string; runId: string; generation: number; launchId: string }, options: { allowStopping?: boolean } = {}): Promise<void> {
  const snapshot = await new HubStore(directory).load();
  const s = snapshot?.submissions[grant.submissionId];
  if (!s || s.hubId !== grant.hubId || s.runId !== grant.runId || s.launch?.id !== grant.launchId || s.launch.generation !== grant.generation || s.launch.phase !== "granted" || (!options.allowStopping && (s.desiredAction !== "execute" || s.launch.stopRequestedAt))) throw new Error("managed launch grant is absent, stale, or withdrawn");
  // Reading the captured files here also rejects removed/corrupt intake directories.
  await readFile(s.input.taskFile);
}

function canonicalDigest(value: unknown): string {
  const ordered = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(ordered);
    if (v !== null && typeof v === "object") return Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => [key, ordered(child)]));
    return v;
  };
  return digest(ordered(value));
}
