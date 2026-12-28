// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, rename, rm } from "node:fs/promises";
import path from "node:path";
import { acquireFileLock, type FileLock } from "./lock.js";
import { DAY, INSTANT, realDay, validInstant } from "./instant.js";

export const LOOP_STATE_SCHEMA = "graphloom-loop-v1";

export interface LoopSubmissionRecord {
  subject: string;
  key: string;
  generation: number;
  /** UTC instant the intent was written (the caller's clock). */
  intentAt: string;
  runId?: string;
  /** The candidate's group (`LoopCandidate.group`), recorded with the intent so a later tick can count the group's live runs. */
  group?: string;
  /**
   * Set when recovery found that the submit for this intent never landed in the hub (and so never will): the intent is
   * finished without a run. A later `intent` for the same key (a new attempt) clears it.
   */
  abandonedAt?: string;
  /**
   * What the loop saw this run's submission become, recorded once (docs/design-loop.md section 8.1): a final state
   * (`succeeded`, `succeeded (skipped)`, `failed`, `canceled`, an archived one's) or `blocked`. A record with it is not
   * looked at again, so one bad outcome stops the line once.
   */
  settled?: { outcome: string; bad: boolean; at: string };
}

/** Why a loop is held (stop the line, docs/design-loop.md section 8.1): the first of its runs that ended other than in success. */
export interface LoopHold {
  subject: string;
  key: string;
  runId: string;
  submissionId?: string;
  /** `blocked`, `failed` or `canceled`, with what is known of it (`blocked (killed for memory)`). */
  outcome: string;
  /** When the loop recorded the hold. */
  at: string;
}

/** The operator's last `loop release`: who, when, and the hold it lifted. */
export interface LoopRelease { at: string; by: string; hold: LoopHold }

export interface LoopState {
  schema: typeof LOOP_STATE_SCHEMA;
  /** Current generation per subject; absent means 0. */
  generations: Record<string, number>;
  /** By run key. */
  submissions: Record<string, LoopSubmissionRecord>;
  /** Present while the loop is held: it starts nothing until the operator releases it. */
  hold?: LoopHold;
  lastRelease?: LoopRelease;
}

export class LoopStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LoopStoreError";
  }
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}

/** Write temp, fsync, rename, fsync the parent. */
export async function atomicWrite(file: string, bytes: string): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  try {
    await rename(temporary, file);
    await syncDirectory(path.dirname(file));
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/** The largest state.json a store reads. */
const MAX_STATE_BYTES = 16 * 1024 * 1024;

/**
 * state.json's text, or undefined when it is absent. Opened O_NONBLOCK and O_NOFOLLOW and checked on the open
 * descriptor, so a FIFO (which would hold a threadpool thread forever), a device, a link or an oversized file is
 * refused before anything is read or allocated.
 */
async function readStateFile(file: string): Promise<string | undefined> {
  let handle;
  try { handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    if (code === "ELOOP") throw new LoopStoreError("state.json is a symbolic link; refusing to read it");
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new LoopStoreError("state.json is not a regular file");
    if (stat.size > MAX_STATE_BYTES) throw new LoopStoreError(`state.json is ${stat.size} bytes, more than ${MAX_STATE_BYTES}`);
    const buffer = Buffer.alloc(stat.size + 1);
    let length = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
      if (length > stat.size) throw new LoopStoreError("state.json grew while it was read");
    }
    return buffer.toString("utf8", 0, length);
  } finally { await handle.close(); }
}

function requireInstant(now: string, what: string): void {
  if (!validInstant(now)) {
    throw new LoopStoreError(`${what} must be a UTC instant ending in Z, such as 2026-03-04T05:06:07Z`);
  }
}

function plainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

interface Data {
  generations: Map<string, number>;
  submissions: Map<string, LoopSubmissionRecord>;
  hold?: LoopHold;
  lastRelease?: LoopRelease;
}

function emptyData(): Data {
  return { generations: new Map(), submissions: new Map() };
}

const copyRecord = (r: LoopSubmissionRecord): LoopSubmissionRecord => ({ ...r, ...(r.settled !== undefined ? { settled: { ...r.settled } } : {}) });
const copyRelease = (r: LoopRelease): LoopRelease => ({ ...r, hold: { ...r.hold } });

function cloneData(data: Data): Data {
  return {
    generations: new Map(data.generations),
    submissions: new Map([...data.submissions].map(([k, v]) => [k, copyRecord(v)])),
    ...(data.hold !== undefined ? { hold: { ...data.hold } } : {}),
    ...(data.lastRelease !== undefined ? { lastRelease: copyRelease(data.lastRelease) } : {}),
  };
}

const MAX_OUTCOME_CHARS = 256;
/** One line of text: non-empty, at most `max` characters, no control character. */
const oneLine = (value: unknown, max: number): value is string => typeof value === "string" && value !== "" && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);

function parseHold(value: unknown, what: string): LoopHold {
  const bad = (rule: string): never => { throw new LoopStoreError(`state.json is malformed: ${what} ${rule}`); };
  if (!plainObject(value)) bad("must be an object");
  const h = value as Record<string, unknown>;
  for (const field of ["subject", "key", "runId"] as const) if (typeof h[field] !== "string" || h[field] === "") bad(`needs a string ${field}`);
  if (h.submissionId !== undefined && typeof h.submissionId !== "string") bad("has a submissionId that is not a string");
  if (!oneLine(h.outcome, MAX_OUTCOME_CHARS)) bad("needs an outcome");
  if (!validInstant(h.at)) bad("needs an at that is a UTC instant ending in Z");
  return { subject: h.subject as string, key: h.key as string, runId: h.runId as string, ...(h.submissionId !== undefined ? { submissionId: h.submissionId as string } : {}), outcome: h.outcome as string, at: h.at as string };
}

/** The state as callers see it: copies, in null-prototype objects so a "__proto__" subject stays an ordinary own key. */
function view(data: Data): LoopState {
  const generations: Record<string, number> = Object.create(null);
  for (const [k, v] of data.generations) generations[k] = v;
  const submissions: Record<string, LoopSubmissionRecord> = Object.create(null);
  for (const [k, v] of data.submissions) submissions[k] = copyRecord(v);
  return {
    schema: LOOP_STATE_SCHEMA, generations, submissions,
    ...(data.hold !== undefined ? { hold: { ...data.hold } } : {}),
    ...(data.lastRelease !== undefined ? { lastRelease: copyRelease(data.lastRelease) } : {}),
  };
}

function parse(text: string): Data {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new LoopStoreError("state.json is not valid JSON"); }
  const schema = plainObject(value) ? value.schema : undefined;
  if (schema !== LOOP_STATE_SCHEMA) {
    const newer = typeof schema === "string" && /^graphloom-loop-v([2-9]|[1-9][0-9]+)$/.test(schema);
    throw new LoopStoreError(newer ? `state.json has schema ${schema}, newer than this graphloom understands (${LOOP_STATE_SCHEMA}); upgrade graphloom` : `state.json has an unknown schema ${JSON.stringify(schema)}`);
  }
  const { generations, submissions, hold, lastRelease } = value as Record<string, unknown>;
  if (!plainObject(generations) || !plainObject(submissions)) throw new LoopStoreError("state.json is malformed");
  const data = emptyData();
  if (hold !== undefined) data.hold = parseHold(hold, "hold");
  if (lastRelease !== undefined) {
    if (!plainObject(lastRelease) || !validInstant(lastRelease.at) || !oneLine(lastRelease.by, 128)) throw new LoopStoreError("state.json is malformed: lastRelease needs an at and a by");
    data.lastRelease = { at: lastRelease.at as string, by: lastRelease.by as string, hold: parseHold(lastRelease.hold, "lastRelease.hold") };
  }
  for (const [subject, generation] of Object.entries(generations)) {
    if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0) {
      throw new LoopStoreError(`state.json is malformed: generation of ${JSON.stringify(subject)} must be a non-negative integer`);
    }
    data.generations.set(subject, generation);
  }
  for (const [key, record] of Object.entries(submissions)) {
    const bad = (rule: string): never => { throw new LoopStoreError(`state.json is malformed: submission ${JSON.stringify(key)} ${rule}`); };
    if (!plainObject(record)) bad("must be an object");
    const r = record as Record<string, unknown>;
    if (typeof r.subject !== "string") bad("needs a string subject");
    if (typeof r.key !== "string" || r.key !== key) bad("needs a string key equal to its entry name");
    if (typeof r.generation !== "number" || !Number.isSafeInteger(r.generation) || r.generation < 0) bad("needs a non-negative integer generation");
    if (!validInstant(r.intentAt)) bad("needs an intentAt that is a UTC instant ending in Z");
    if (r.runId !== undefined && typeof r.runId !== "string") bad("has a runId that is not a string");
    if (r.group !== undefined && (typeof r.group !== "string" || r.group === "" || r.group.length > 200)) bad("has a group that is not a string of 1 to 200 characters");
    if (r.abandonedAt !== undefined && !validInstant(r.abandonedAt)) bad("needs an abandonedAt that is a UTC instant ending in Z");
    if (r.abandonedAt !== undefined && r.runId !== undefined) bad("is both abandoned and started");
    let settled: LoopSubmissionRecord["settled"];
    if (r.settled !== undefined) {
      const s = r.settled as Record<string, unknown>;
      if (!plainObject(s) || !oneLine(s.outcome, MAX_OUTCOME_CHARS) || typeof s.bad !== "boolean" || !validInstant(s.at)) bad("has a malformed settled record");
      if (r.runId === undefined) bad("is settled without a run");
      settled = { outcome: s.outcome as string, bad: s.bad as boolean, at: s.at as string };
    }
    data.submissions.set(key, {
      subject: r.subject as string,
      key,
      generation: r.generation as number,
      intentAt: r.intentAt as string,
      ...(r.runId === undefined ? {} : { runId: r.runId as string }),
      ...(r.group === undefined ? {} : { group: r.group as string }),
      ...(r.abandonedAt === undefined ? {} : { abandonedAt: r.abandonedAt as string }),
      ...(settled === undefined ? {} : { settled }),
    });
  }
  return data;
}

function serialise(data: Data): string {
  return `${JSON.stringify(view(data), null, 2)}\n`;
}

/**
 * The durable state of one loop. One kernel lock (flock, see lock.ts) is held for the
 * store's lifetime; every mutation runs in one promise chain against the current state
 * and is applied to memory only after it is durable.
 */
export class LoopStore {
  private chain: Promise<unknown> = Promise.resolve();
  private closing: Promise<void> | undefined;
  private broken: Error | undefined;

  private constructor(private readonly file: string, private readonly lock: FileLock, private data: Data, private readonly health: { lost: boolean }) {}

  static async open(directory: string): Promise<LoopStore> {
    const health = { lost: false };
    const lock = await acquireFileLock(directory, "state.lock", () => { health.lost = true; });
    try {
      const file = path.join(lock.directory, "state.json");
      const text = await readStateFile(file);
      return new LoopStore(file, lock, text === undefined ? emptyData() : parse(text), health);
    } catch (error) {
      await lock.release();
      throw error;
    }
  }

  /**
   * The state as last written, read without taking the lock and without keeping anything open: for status
   * views that must not contend with the loop's writer. A missing file is an empty state; a malformed one throws
   * LoopStoreError. The file is replaced by rename, so a read sees one whole write or the one before it.
   */
  static async peek(directory: string): Promise<LoopState> {
    const text = await readStateFile(path.join(directory, "state.json"));
    return view(text === undefined ? emptyData() : parse(text));
  }

  /**
   * Release the lock this instance holds, after the mutations already queued have been written.
   * Idempotent; mutations requested after close() was called are refused.
   */
  close(): Promise<void> {
    this.closing ??= (async () => {
      await this.chain.catch(() => undefined);
      await this.lock.release();
    })();
    return this.closing;
  }

  snapshot(): LoopState {
    return view(this.data);
  }

  generation(subject: string): number {
    return this.data.generations.get(subject) ?? 0;
  }

  /**
   * Run one mutation in the chain: `change` edits a copy of the current state and returns
   * the result; the copy replaces memory only after it is durable. If the write fails the
   * file is re-read, so memory equals what is durable (the rename may have landed before a
   * directory fsync failed); if that read fails too the store refuses all further use.
   */
  private mutate<T>(change: (next: Data) => T | "unchanged"): Promise<T | undefined> {
    if (this.closing) return Promise.reject(new LoopStoreError("loop store is closed"));
    const run = async (): Promise<T | undefined> => {
      if (this.health.lost) throw new LoopStoreError("loop store lock was lost: the lock helper exited, so another process may hold the store; reopen it");
      if (this.broken) throw new LoopStoreError(`loop store is unusable after a failed write: ${this.broken.message}`);
      const next = cloneData(this.data);
      const result = change(next);
      if (result === "unchanged") return undefined;
      try {
        await atomicWrite(this.file, serialise(next));
      } catch (error) {
        try {
          const text = await readStateFile(this.file); // undefined: nothing was ever durable
          this.data = text === undefined ? emptyData() : parse(text);
        } catch {
          this.broken = error as Error;
        }
        throw error;
      }
      this.data = next;
      return result;
    };
    const promise = this.chain.then(run, run);
    this.chain = promise.catch(() => undefined);
    return promise;
  }

  /**
   * Write-ahead: record that `key` is about to be submitted. Idempotent for the same key. An abandoned intent for the key
   * is a finished attempt: a new intent revives it (its time becomes `now`, the abandonment is cleared).
   */
  async intent(subject: string, key: string, now: string, group?: string): Promise<void> {
    requireInstant(now, "now");
    await this.mutate((next) => {
      const old = next.submissions.get(key);
      if (old?.abandonedAt !== undefined) {
        delete old.abandonedAt;
        old.intentAt = now;
        if (group !== undefined) old.group = group; else delete old.group;
        return true;
      }
      if (old) return "unchanged";
      next.submissions.set(key, { subject, key, generation: next.generations.get(subject) ?? 0, intentAt: now, ...(group !== undefined ? { group } : {}) });
      return true;
    });
  }

  /** Record that the submit for `key` landed as `runId`. */
  async started(key: string, runId: string): Promise<void> {
    await this.mutate((next) => {
      const record = next.submissions.get(key);
      if (!record) throw new LoopStoreError(`no intent recorded for ${key}`);
      if (record.abandonedAt !== undefined) throw new LoopStoreError(`${key} was abandoned at ${record.abandonedAt}; record a new intent first`);
      if (record.runId === runId) return "unchanged";
      if (record.runId !== undefined) throw new LoopStoreError(`${key} already started as ${record.runId}`);
      record.runId = runId;
      return true;
    });
  }

  /** Intents with no `started` and not abandoned: the caller asks the hub by key whether each submit landed. */
  recover(): LoopSubmissionRecord[] {
    return [...this.data.submissions.values()].filter((r) => r.runId === undefined && r.abandonedAt === undefined).map((r) => ({ ...r }));
  }

  /**
   * Finish an intent whose submit never landed: the record stays (it is the audit of the attempt) with `abandonedAt`, so it
   * is no longer unfinished (`recover` skips it, `unpark` is not blocked by it, and it is not a start of its day). The
   * caller must have asked the hub by key first. Idempotent; refuses an unknown key and a key that already has a run.
   */
  async abandon(key: string, now: string): Promise<void> {
    requireInstant(now, "now");
    await this.mutate((next) => {
      const record = next.submissions.get(key);
      if (!record) throw new LoopStoreError(`no intent recorded for ${key}`);
      if (record.runId !== undefined) throw new LoopStoreError(`${key} already started as ${record.runId}; it cannot be abandoned`);
      if (record.abandonedAt !== undefined) return "unchanged";
      record.abandonedAt = now;
      return true;
    });
  }

  /**
   * Bump the subject's generation so its next run key is new; returns the new generation.
   * Refuses while the subject has an intent with no runId (an unfinished submit the caller
   * must recover first). The store has no hub state: the caller (the CLI or hub path) must
   * also unpark only a subject whose current key is blocked, failed or refused.
   */
  async unpark(subject: string): Promise<number> {
    return (await this.mutate((next) => {
      for (const r of next.submissions.values()) {
        if (r.subject === subject && r.runId === undefined && r.abandonedAt === undefined) {
          throw new LoopStoreError(`cannot unpark ${JSON.stringify(subject)}: ${r.key} has an intent with no run id; recover it first`);
        }
      }
      const generation = (next.generations.get(subject) ?? 0) + 1;
      next.generations.set(subject, generation);
      return generation;
    }))!;
  }

  /**
   * Records what the loop saw its runs become (each key `settled` once; a key with no run, or one already settled, is left as
   * it is) and, when `hold` is given and the loop is not held already, holds the loop, in one durable write. Returns the hold
   * in force afterwards.
   */
  async observe(settled: ReadonlyArray<{ key: string; outcome: string; bad: boolean }>, at: string, hold?: Omit<LoopHold, "at">): Promise<LoopHold | undefined> {
    requireInstant(at, "at");
    await this.mutate((next) => {
      let changed = false;
      for (const item of settled) {
        if (!oneLine(item.outcome, MAX_OUTCOME_CHARS)) throw new LoopStoreError(`the outcome of ${item.key} must be one line of at most ${MAX_OUTCOME_CHARS} characters`);
        const record = next.submissions.get(item.key);
        if (record === undefined || record.runId === undefined || record.settled !== undefined) continue;
        record.settled = { outcome: item.outcome, bad: item.bad, at };
        changed = true;
      }
      if (hold !== undefined && next.hold === undefined) {
        if (!oneLine(hold.outcome, MAX_OUTCOME_CHARS)) throw new LoopStoreError(`the hold's outcome must be one line of at most ${MAX_OUTCOME_CHARS} characters`);
        next.hold = { ...hold, at };
        changed = true;
      }
      return changed ? true : "unchanged";
    });
    return this.data.hold === undefined ? undefined : { ...this.data.hold };
  }

  /**
   * The operator's release: lifts the recorded hold (or `found`, a hold the caller found that no tick recorded yet), records
   * who and when, and settles `settled` (every bad outcome the operator was shown) so none of them holds the loop again.
   * Refuses when there is nothing to release.
   */
  async release(by: string, at: string, settled: ReadonlyArray<{ key: string; outcome: string; bad: boolean }>, found?: Omit<LoopHold, "at">): Promise<LoopRelease> {
    requireInstant(at, "at");
    if (!oneLine(by, 128)) throw new LoopStoreError("by must be one line of at most 128 characters");
    return (await this.mutate((next) => {
      const hold = next.hold ?? (found !== undefined ? { ...found, at } : undefined);
      if (hold === undefined) throw new LoopStoreError("the loop is not held");
      for (const item of settled) {
        const record = next.submissions.get(item.key);
        if (record === undefined || record.runId === undefined || record.settled !== undefined) continue;
        record.settled = { outcome: oneLine(item.outcome, MAX_OUTCOME_CHARS) ? item.outcome : "ended", bad: item.bad, at };
      }
      delete next.hold;
      next.lastRelease = { at, by, hold };
      return copyRelease(next.lastRelease);
    }))!;
  }

  /** Submissions whose intent was written on the given UTC day ("YYYY-MM-DD", or a UTC instant ending in Z); an abandoned intent submitted nothing and is not counted. */
  startsOn(day: string): number {
    if (typeof day === "string" && INSTANT.test(day)) requireInstant(day, "now");
    else if (typeof day !== "string" || !DAY.test(day) || !realDay(day)) throw new LoopStoreError("startsOn needs a UTC day (YYYY-MM-DD) or a UTC instant ending in Z");
    const prefix = day.slice(0, 10);
    return [...this.data.submissions.values()].filter((r) => r.abandonedAt === undefined && r.intentAt.startsWith(prefix)).length;
  }
}
