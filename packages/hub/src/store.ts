// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { randomUUID } from "node:crypto";
import { open, mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { HubArchivedSubmission, HubConfig, HubLaunch, HubObservation, HubStorage, HubSubmission } from "@graphloom/sdk";

export const SNAPSHOT_LIMIT = 16 * 1024 * 1024;
/**
 * The hub state format this GraphLoom reads and writes: `scheduler.json`'s
 * `schemaVersion` (docs/design-run-hub.md §9.2). A hub refuses to start on a
 * newer one, before it writes anything; an older one it would migrate forward.
 */
export const HUB_STATE_FORMAT = 1;

/** A hub state directory written by a GraphLoom whose state format this one does not read. */
export class HubStateFormatError extends Error {
  constructor(readonly directory: string, readonly format: unknown) {
    super(`the hub state at ${directory} has format ${JSON.stringify(format)} (scheduler.json schemaVersion), but this GraphLoom reads format ${HUB_STATE_FORMAT}: a newer GraphLoom wrote it. `
      + "Nothing was changed. Start the hub with that newer version (graphloom self list; graphloom self use <version>), never with this one");
    this.name = "HubStateFormatError";
  }
}

/**
 * Reads only `scheduler.json`'s format, before the hub takes its lock or writes
 * anything: a format newer than `HUB_STATE_FORMAT` (or none this GraphLoom
 * knows) throws `HubStateFormatError`. A missing store is a new hub; an
 * unreadable one is left to the full load, which refuses it as corrupt.
 */
export async function checkHubStateFormat(directory: string): Promise<void> {
  let bytes: string;
  try {
    if ((await stat(path.join(directory, "scheduler.json"))).size > SNAPSHOT_LIMIT) return;
    bytes = await readFile(path.join(directory, "scheduler.json"), "utf8");
  } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  let format: unknown;
  try { format = (JSON.parse(bytes) as { schemaVersion?: unknown }).schemaVersion; } catch { return; }
  if (format === HUB_STATE_FORMAT) return;
  if (typeof format === "number" && Number.isSafeInteger(format) && format > HUB_STATE_FORMAT) throw new HubStateFormatError(directory, format);
}
/** The part of the snapshot admission never hands out, so whatever an accepted submission still writes fits (§4.4). */
const LIFECYCLE_RESERVE = 2 * 1024 * 1024;
/** What admission sets aside for a submission that can still change on its own: a whole record, its key in the snapshot and its tombstone. */
export const RECORD_RESERVE = 20 * 1024;
export const RECORD_LIMIT = 16 * 1024;
/** What admission sets aside beside a finished submission's record: its key in the snapshot, and what the hub may still note on it (a policy, a memory record). */
export const FINISHED_HEADROOM = 1024;
/** The most submissions the hub retains, whatever their size. */
export const RETAINED_LIMIT = 10_000;
/** What admission may reserve in all. */
export const ADMISSION_LIMIT = SNAPSHOT_LIMIT - LIFECYCLE_RESERVE;
/** The bounds on the hub's state this GraphLoom's launches read by (`HubSubmission.stateBounds`): its size alone. */
export const STATE_BOUNDS = 2;
export interface HubSnapshot {
  schemaVersion: 1;
  hubId: string;
  config: HubConfig;
  sequence: number;
  submissions: Record<string, HubSubmission>;
  tombstones: HubArchivedSubmission[];
}
export interface JournalEntry { commandId: string; digest: string; acceptedAt: string; event?: "settled"; launch?: HubLaunch; observation?: HubObservation; }
export async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}
export async function durableWrite(file: string, bytes: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
  try {
    await rename(temporary, file);
    await syncDirectory(path.dirname(file));
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}
/** A submission that ended and has no launch: it changes again only when the operator resumes, pauses or archives it. */
export function finished(s: HubSubmission): boolean { return ["succeeded", "failed", "canceled"].includes(s.state) && !s.launch; }

/**
 * Whether the launches of a live submission's run read a state of any admitted size. A `--upgrade` that is queued or running does
 * not count: it can still be replaced or fail, and the next launch is then the older GraphLoom's. It counts once the run applied it.
 */
function readsBySize(s: HubSubmission): boolean { return s.stateBounds === STATE_BOUNDS; }
/**
 * A record's (or the tombstone list's) JSON and its size, kept with the object: the hub replaces what it changes and never edits
 * it in place, so a commit serializes only what it changed however much the hub holds.
 */
const stored = new WeakMap<object, { text: string; bytes: number }>();
function storedJson(value: object): { text: string; bytes: number } {
  let found = stored.get(value);
  if (found === undefined) { const text = JSON.stringify(value); found = { text, bytes: Buffer.byteLength(text) }; stored.set(value, found); }
  return found;
}
function assertRecords(snapshot: HubSnapshot): void {
  for (const record of Object.values(snapshot.submissions)) {
    if (storedJson(record).bytes > RECORD_LIMIT) throw new Error("hub operational record exceeds its bounded reservation");
  }
}
/**
 * The snapshot as it is stored, within the bounds every change must meet, whatever admission decided: a record within
 * `RECORD_LIMIT` and the whole within `SNAPSHOT_LIMIT`. Admission (`assertAdmission`) leaves enough room that a change of a
 * submission the hub already holds always meets the second.
 */
export function serializeSnapshot(snapshot: HubSnapshot): string {
  assertRecords(snapshot);
  const { submissions, tombstones, ...own } = snapshot;
  const records = Object.entries(submissions).map(([id, record]) => `${JSON.stringify(id)}:${storedJson(record).text}`);
  const bytes = `${JSON.stringify(own).slice(0, -1)},"submissions":{${records.join(",")}},"tombstones":${storedJson(tombstones).text}}\n`;
  if (Buffer.byteLength(bytes) > SNAPSHOT_LIMIT) throw new Error("hub snapshot exceeds 16 MiB");
  return bytes;
}

/**
 * How much of the hub's state is taken, as admission counts it (docs/design-run-hub.md §4.4): the full `RECORD_RESERVE` for a
 * submission that can still change on its own, a finished one's record and `FINISHED_HEADROOM`, and everything else (the
 * configuration and the archived submissions' tombstones) as it is.
 */
export function storageUse(snapshot: HubSnapshot): HubStorage {
  const records = Object.values(snapshot.submissions);
  const archivedBytes = storedJson(snapshot.tombstones).bytes;
  const other = Buffer.byteLength(JSON.stringify({ ...snapshot, submissions: {}, tombstones: [] })) + archivedBytes;
  let reservedBytes = other;
  let live = 0;
  let olderReaders = 0;
  for (const record of records) {
    if (finished(record)) { reservedBytes += storedJson(record).bytes + FINISHED_HEADROOM; continue; }
    reservedBytes += RECORD_RESERVE;
    live++;
    if (!readsBySize(record)) olderReaders++;
  }
  // Each bound: what is taken of it, what it holds, and what one more submission takes.
  const bounds: [used: number, limit: number, each: number][] = [[reservedBytes, ADMISSION_LIMIT, RECORD_RESERVE], [records.length, RETAINED_LIMIT, 1]];
  // The launches of a GraphLoom before `STATE_BOUNDS` refuse a state past its bounds: a whole reserve for every retained submission,
  // finished or not, and 2 MiB for the tombstones and 1 KiB per retained submission. They hold while such a submission is live.
  const olderOther = other + OLDER_DRIFT;
  if (olderReaders > 0) bounds.push([olderOther + records.length * RECORD_RESERVE, ADMISSION_LIMIT, RECORD_RESERVE], [olderOther + records.length * 1024, LIFECYCLE_RESERVE, 1024]);
  return {
    reservedBytes, limitBytes: ADMISSION_LIMIT, usedPercent: Math.floor(Math.max(...bounds.map(([used, limit]) => used / limit)) * 100),
    room: Math.min(...bounds.map(([used, limit, each]) => Math.floor((limit - used) / each))),
    live, finished: records.length - live, archived: snapshot.tombstones.length, archivedBytes,
    ...(olderReaders > 0 ? { olderReaders } : {}),
  };
}
/** What the hub's own fields (the queue sequence, a changed limit) may still grow by after an admission within the older bounds. */
const OLDER_DRIFT = 1024;

/** Refuses a snapshot that takes a submission in (a new one, or a finished one made live again) when its reserves do not fit. */
export function assertAdmission(snapshot: HubSnapshot): void {
  const use = storageUse(snapshot);
  if (use.room >= 0) return;
  const oldest = Object.values(snapshot.submissions).filter(finished).sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt))[0];
  throw new Error([
    `hub durable capacity reached (${describeStorage(use)})`,
    oldest !== undefined ? `make room by archiving terminal submissions: graphloom hub archive ${oldest.id} (the oldest; graphloom hub list lists them)` : "no finished submission is left to archive: let live ones end, or cancel one (graphloom hub cancel <submission>)",
    ...olderReaderAdvice(use),
  ].join("; "));
}
/** Why the hub holds fewer submissions than it could, while an older GraphLoom's are live; empty otherwise. */
export function olderReaderAdvice(use: HubStorage): string[] {
  return use.olderReaders === undefined ? [] : [`${use.olderReaders} live submission${use.olderReaders === 1 ? " belongs" : "s belong"} to an older GraphLoom, whose launches refuse a hub state of more than about 700 retained submissions, so the hub holds no more until they end or move to this version (graphloom hub resume <submission> --upgrade)`];
}
/** `2,310 finished and 12 live submissions retained, 8,000 archived`. */
export function describeStorage(use: HubStorage): string {
  const n = (value: number) => value.toLocaleString("en-US");
  return `${n(use.finished)} finished and ${n(use.live)} live submissions retained, ${n(use.archived)} archived`;
}
export class HubStore {
  constructor(readonly directory: string) {}
  async load(): Promise<HubSnapshot | undefined> {
    const file = path.join(this.directory, "scheduler.json");
    let bytes: string;
    try {
      if ((await stat(file)).size > SNAPSHOT_LIMIT) throw new Error("hub snapshot exceeds 16 MiB");
      bytes = await readFile(file, "utf8");
    } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    const result: unknown = JSON.parse(bytes);
    validateSnapshot(result, this.directory);
    // Never the admission bound: a state that takes no more submissions is still read (a hub starts, a launch checks its grant).
    assertRecords(result);
    for (const s of Object.values(result.submissions)) {
      const expected = path.join(this.directory, "submissions", s.id);
      if (s.input.taskFile !== path.join(expected, "task.yaml") || s.input.configFile !== undefined && s.input.configFile !== path.join(expected, "config.json")) throw new Error("hub immutable input path escapes its submission");
    }
    return result;
  }
  async save(snapshot: HubSnapshot): Promise<void> { await this.write(serializeSnapshot(snapshot)); }
  /** Writes what `serializeSnapshot` returned. */
  async write(bytes: string): Promise<void> { await durableWrite(path.join(this.directory, "scheduler.json"), bytes); }
  async journal(submission: HubSubmission, entry: JournalEntry): Promise<number> {
    const file = path.join(this.directory, "submissions", submission.id, "commands.ndjson");
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const handle = await open(file, "a+", 0o600);
    try {
      // A prior failed snapshot may leave an uncommitted suffix. It has no authority.
      if ((await handle.stat()).size < submission.journalBytes) throw new Error("hub command journal shorter than committed cursor");
      await handle.truncate(submission.journalBytes);
      const bytes = `${JSON.stringify(entry)}\n`;
      await handle.writeFile(bytes);
      await handle.sync();
      // Persist a newly created journal's directory entry before its cursor can commit.
      await syncDirectory(path.dirname(file));
      return submission.journalBytes + Buffer.byteLength(bytes);
    } finally { await handle.close(); }
  }
  async command(submission: HubSubmission, commandId: string): Promise<JournalEntry | undefined> {
    if (submission.journalBytes === 0) return;
    const handle = await open(path.join(this.directory, "submissions", submission.id, "commands.ndjson"), "r");
    try {
      let position = 0;
      let pending = "";
      const decoder = new StringDecoder("utf8");
      while (position < submission.journalBytes) {
        const buffer = Buffer.alloc(Math.min(64 * 1024, submission.journalBytes - position));
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
        if (!bytesRead) throw new Error("hub command journal shorter than committed cursor");
        position += bytesRead;
        pending += decoder.write(buffer.subarray(0, bytesRead));
        let newline: number;
        while ((newline = pending.indexOf("\n")) >= 0) {
          const entry = JSON.parse(pending.slice(0, newline)) as JournalEntry;
          pending = pending.slice(newline + 1);
          if (!entry.event && entry.commandId === commandId) return entry;
        }
        if (pending.length > 8192) throw new Error("invalid oversized hub journal entry");
      }
      if (pending) throw new Error("hub journal cursor is not a complete record");
    } finally { await handle.close(); }
    return;
  }
}
function object(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }
export function validateConfig(value: unknown): asserts value is HubConfig {
  if (!object(value) || !object(value.retry)) throw new Error("invalid hub configuration");
  for (const [key, min, max] of [["maxConcurrentRuns", 0, 10000], ["pollIntervalMs", 10, 3600000], ["shutdownGraceMs", 0, 3600000]] as const) {
    if (!Number.isSafeInteger(value[key]) || Number(value[key]) < min || Number(value[key]) > max) throw new Error(`invalid hub ${key}`);
  }
  if (typeof value.retry.automatic !== "boolean") throw new Error("invalid automatic retry policy");
  for (const key of ["maxAutomaticResumes", "maxElapsedMs", "baseDelayMs", "maxDelayMs"]) {
    if (!Number.isSafeInteger(value.retry[key]) || Number(value.retry[key]) < 0 || Number(value.retry[key]) > 365 * 86400000) throw new Error(`invalid retry ${key}`);
  }
  if (Number(value.retry.baseDelayMs) > Number(value.retry.maxDelayMs)) throw new Error("retry base delay exceeds maximum delay");
  if (value.minFreeDiskGiB !== undefined && (typeof value.minFreeDiskGiB !== "number" || !Number.isFinite(value.minFreeDiskGiB) || value.minFreeDiskGiB < 0 || value.minFreeDiskGiB > 1_000_000)) throw new Error("invalid hub minFreeDiskGiB");
  if (value.diskGateExemptLoops !== undefined && (!Array.isArray(value.diskGateExemptLoops) || value.diskGateExemptLoops.some((name) => typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)))) throw new Error("invalid hub diskGateExemptLoops");
  if (value.watchdog !== undefined) {
    if (!object(value.watchdog)) throw new Error("invalid hub watchdog");
    for (const [key, max] of [["ownerExitGraceMs", 7 * 86400000], ["memoryPressureMs", 7 * 86400000], ["memoryPressureFullPercent", 100]] as const) {
      if (!Number.isSafeInteger(value.watchdog[key]) || Number(value.watchdog[key]) < 0 || Number(value.watchdog[key]) > max) throw new Error(`invalid hub watchdog ${key}`);
    }
  }
}
function validateSnapshot(value: unknown, directory: string): asserts value is HubSnapshot {
  if (object(value) && typeof value.schemaVersion === "number" && value.schemaVersion > HUB_STATE_FORMAT) throw new HubStateFormatError(directory, value.schemaVersion);
  if (!object(value) || value.schemaVersion !== HUB_STATE_FORMAT || typeof value.hubId !== "string" || !object(value.submissions) || !Array.isArray(value.tombstones) || !Number.isSafeInteger(value.sequence)) {
    throw new Error("invalid or unsupported hub snapshot schema");
  }
  validateConfig(value.config);
  const runIds = new Set<string>();
  for (const [key, item] of Object.entries(value.submissions)) {
    if (!object(item) || item.id !== key || !/^s-[a-f0-9-]{36}$/.test(key) || typeof item.runId !== "string" || runIds.has(item.runId) || item.hubId !== value.hubId || !object(item.input)) throw new Error("invalid or duplicate hub submission binding");
    runIds.add(item.runId);
    if (!["execute", "hold", "cancel"].includes(String(item.desiredAction)) || !["queued", "starting", "running", "exiting", "stopping", "waiting", "paused", "blocked", "succeeded", "failed", "canceled"].includes(String(item.state))) throw new Error("invalid hub submission state");
    for (const key of ["queueSequence", "generation", "automaticResumes", "failureRepeats", "progressRevision", "journalBytes"]) {
      if (!Number.isSafeInteger(item[key]) || Number(item[key]) < 0) throw new Error(`invalid hub record ${key}`);
    }
    for (const key of ["acceptedAt", "updatedAt"]) if (typeof item[key] !== "string" || !Number.isFinite(Date.parse(String(item[key])))) throw new Error(`invalid hub timestamp ${key}`);
    if (typeof item.requestDigest !== "string" || !/^[a-f0-9]{64}$/.test(item.requestDigest)) throw new Error("invalid hub request digest");
    if (typeof item.contentDigest !== "string" || !/^[a-f0-9]{64}$/.test(item.contentDigest)) throw new Error("invalid hub content digest");
    if (item.key !== undefined && (typeof item.key !== "string" || Buffer.byteLength(item.key) > 256)) throw new Error("invalid idempotency key");
    if (item.subject !== undefined && (typeof item.subject !== "string" || item.subject === "" || Buffer.byteLength(item.subject) > 256)) throw new Error("invalid hub submission subject");
    for (const field of ["eligibleAt", "retryStartedAt"]) if (item[field] !== undefined && (typeof item[field] !== "string" || !Number.isFinite(Date.parse(String(item[field]))))) throw new Error("invalid hub deadline");
    for (const field of ["taskFile", "taskPath", "repoPath", "bundlePath", "runtimePath"]) if (typeof item.input[field] !== "string" || !path.isAbsolute(String(item.input[field]))) throw new Error("invalid hub input path");
    if (item.input.pluginLink !== undefined && (typeof item.input.pluginLink !== "string" || !path.isAbsolute(item.input.pluginLink))) throw new Error("invalid hub input path");
    validateConfig({ ...(value.config as object), retry: item.retry });
    if (item.launch !== undefined) {
      const launch = item.launch;
      if (!object(launch) || typeof launch.id !== "string" || !/^l-[a-f0-9-]{36}$/.test(launch.id) || launch.generation !== item.generation || !["reserved", "prepared", "granted"].includes(String(launch.phase)) || !["initial", "resume", "reconcile"].includes(String(launch.mode))) throw new Error("invalid hub launch reservation");
      if (launch.failure !== undefined && (!object(launch.failure) || typeof launch.failure.occurredAt !== "string" || !Number.isFinite(Date.parse(launch.failure.occurredAt)) || typeof launch.failure.message !== "string" || launch.failure.message.length === 0 || launch.failure.message.length > 1024)) throw new Error("invalid hub launch failure");
      if (launch.priorBlocker !== undefined && (typeof launch.priorBlocker !== "string" || launch.priorBlocker.length > 1024)) throw new Error("invalid hub launch prior blocker");
      if (launch.priorStateRevision !== undefined && (!Number.isSafeInteger(launch.priorStateRevision) || Number(launch.priorStateRevision) < 0)) throw new Error("invalid hub launch prior state revision");
      if (launch.runEndedAt !== undefined && (typeof launch.runEndedAt !== "string" || !Number.isFinite(Date.parse(launch.runEndedAt)))) throw new Error("invalid hub launch run end");
    }
  }
  for (const tombstone of value.tombstones) if (!object(tombstone) || tombstone.archived !== true || typeof tombstone.id !== "string" || typeof tombstone.runId !== "string" || typeof tombstone.requestDigest !== "string") throw new Error("invalid hub archive tombstone");
}
