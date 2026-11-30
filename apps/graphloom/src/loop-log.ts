// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { atomicWrite } from "@graphloom/loop";
import { readRegularFile } from "./safe-read.js";

/**
 * A loop's decision log and tick files (docs/design-loop.md section 6.1): `decisions.ndjson` is append-only, one line per
 * tick; `ticks/<tickId>.json` holds each tick's transcript. Everything here is bounded, private (0600/0700), and opened
 * without following links or blocking on a FIFO.
 */

export const DECISIONS_FILE = "decisions.ndjson";
/** One line of the log, newline included. */
export const MAX_LOG_LINE_BYTES = 64 * 1024;
/** The log is rotated before an append that finds it at least this large; one previous file is kept. */
export const MAX_LOG_BYTES = 4 * 1024 * 1024;
export const MAX_TICK_FILE_BYTES = 1024 * 1024;
export const KEPT_TICK_FILES = 50;
export const MAX_LOGGED_DECISIONS = 500;
export const MAX_LOGGED_REASON = 512;
const TICK_FILE = /^(t-\d{8}T\d{6}Z-[0-9a-f]{8})\.json$/;
export const TICK_ID = /^t-\d{8}T\d{6}Z-[0-9a-f]{8}$/;

const errno = (error: unknown) => (error as NodeJS.ErrnoException).code;

/** Text cut to `max` characters, with an ellipsis, for a log line. */
export function clip(text: string, max = MAX_LOGGED_REASON): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** Opens for append: never follows a link, never blocks on a FIFO, creates 0600, and must be a regular file. */
async function openAppend(file: string) {
  const handle = await open(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error(`${file} is not a regular file`);
    return { handle, size: stat.size };
  } catch (error) { await handle.close(); throw error; }
}

/**
 * Appends one JSON line (at most 64 KiB) with O_APPEND and a single bounded write. A log already at 4 MiB is first moved
 * to `decisions.ndjson.1`, replacing the previous one (so at most two files, about 8 MiB, exist).
 */
export async function appendDecisionLog(directory: string, entry: unknown): Promise<void> {
  const line = `${JSON.stringify(entry)}\n`;
  const bytes = Buffer.from(line);
  if (bytes.length > MAX_LOG_LINE_BYTES) throw new Error(`a decision log line is ${bytes.length} bytes, more than ${MAX_LOG_LINE_BYTES}`);
  const file = path.join(directory, DECISIONS_FILE);
  let opened = await openAppend(file);
  if (opened.size >= MAX_LOG_BYTES) {
    await opened.handle.close();
    await rename(file, `${file}.1`);
    opened = await openAppend(file);
  }
  try {
    let offset = 0;
    while (offset < bytes.length) offset += (await opened.handle.write(bytes, offset, bytes.length - offset)).bytesWritten;
  } finally { await opened.handle.close(); }
}

/** The last `maxBytes` of a log file as whole lines (a cut first line is dropped); empty when the file is absent. */
async function tailLines(file: string, maxBytes: number): Promise<string[]> {
  let handle;
  try { handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if (errno(error) === "ENOENT") return []; throw error; }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error(`${file} is not a regular file`);
    const length = Math.min(stat.size, maxBytes);
    const buffer = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const { bytesRead } = await handle.read(buffer, read, length - read, stat.size - length + read);
      if (bytesRead === 0) break;
      read += bytesRead;
    }
    const lines = buffer.toString("utf8", 0, read).split("\n");
    if (stat.size > length) lines.shift();
    return lines.filter((line) => line !== "");
  } finally { await handle.close(); }
}

/** The newest `limit` log entries, newest first, from the current log and then the previous one; unparseable lines are skipped. */
export async function readDecisionLog(directory: string, limit: number, maxBytes = limit * MAX_LOG_LINE_BYTES): Promise<unknown[]> {
  const entries: unknown[] = [];
  for (const name of [DECISIONS_FILE, `${DECISIONS_FILE}.1`]) {
    const lines = await tailLines(path.join(directory, name), Math.min(maxBytes, MAX_LOG_BYTES + MAX_LOG_LINE_BYTES));
    for (const line of lines.reverse()) {
      if (entries.length >= limit) return entries;
      try { entries.push(JSON.parse(line) as unknown); } catch { /* a torn or foreign line */ }
    }
  }
  return entries;
}

/** A directory this module writes into is a link or not a directory: the tick refuses rather than follow it. */
export class UnsafeLoopDirectoryError extends Error {
  constructor(message: string) {
    super(`loop directory is not safe: ${message}`);
    this.name = "UnsafeLoopDirectoryError";
  }
}

const STRAY_TICK_TEMPORARY = /^t-\d{8}T\d{6}Z-[0-9a-f]{8}\.json\.[0-9a-f-]{36}\.tmp$/;
const STRAY_AFTER_MS = 60_000;

/**
 * `<loop dir>/ticks`, checked with lstat: created 0700 when absent, refused when it is a link or not a directory. Also
 * removes this module's own stray temporaries (an atomic write that a crash left) older than a minute.
 */
export async function prepareTicksDirectory(directory: string, now = Date.now()): Promise<string> {
  const ticks = path.join(directory, "ticks");
  let stat = await lstat(ticks).catch((error: unknown) => { if (errno(error) === "ENOENT") return undefined; throw error; });
  if (stat === undefined) {
    await mkdir(ticks, { mode: 0o700 }).catch((error: unknown) => { if (errno(error) !== "EEXIST") throw error; });
    stat = await lstat(ticks);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new UnsafeLoopDirectoryError(`${ticks} is ${stat.isSymbolicLink() ? "a symbolic link" : "not a directory"}`);
  for (const name of await readdir(ticks)) {
    if (!STRAY_TICK_TEMPORARY.test(name)) continue;
    const entry = await lstat(path.join(ticks, name)).catch(() => undefined);
    if (entry?.isFile() === true && now - entry.mtimeMs > STRAY_AFTER_MS) await unlink(path.join(ticks, name)).catch(() => undefined);
  }
  return ticks;
}

/**
 * Writes a tick's file (atomic, 0600) and keeps the newest `KEPT_TICK_FILES` by file age (so a clock that stepped back
 * never makes pruning delete the file just written). Only regular files named like tick files are ever deleted.
 */
export async function writeTickFile(directory: string, tickId: string, value: unknown): Promise<void> {
  const ticks = await prepareTicksDirectory(directory);
  const text = `${JSON.stringify(value)}\n`;
  if (Buffer.byteLength(text) > MAX_TICK_FILE_BYTES) throw new Error(`a tick file is over ${MAX_TICK_FILE_BYTES} bytes`);
  const own = `${tickId}.json`;
  await atomicWrite(path.join(ticks, own), text);
  const others: Array<{ name: string; at: number }> = [];
  for (const name of await readdir(ticks)) {
    if (!TICK_FILE.test(name) || name === own) continue;
    const entry = await lstat(path.join(ticks, name)).catch(() => undefined);
    if (entry?.isFile() === true) others.push({ name, at: entry.mtimeMs });
  }
  others.sort((a, b) => a.at - b.at || a.name.localeCompare(b.name));
  for (const old of others.slice(0, Math.max(0, others.length - (KEPT_TICK_FILES - 1)))) await unlink(path.join(ticks, old.name)).catch(() => undefined);
}

/** Removes a tick's file (the log append that should have followed it failed). */
export async function removeTickFile(directory: string, tickId: string): Promise<void> {
  if (TICK_ID.test(tickId)) await unlink(path.join(directory, "ticks", `${tickId}.json`)).catch(() => undefined);
}

/** A tick's file, parsed; undefined when there is none or `ticks/` is not a plain directory. */
export async function readTickFile(directory: string, tickId: string): Promise<unknown | undefined> {
  if (!TICK_ID.test(tickId)) return undefined;
  const stat = await lstat(path.join(directory, "ticks")).catch(() => undefined);
  if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()) return undefined;
  try { return JSON.parse((await readRegularFile(path.join(directory, "ticks", `${tickId}.json`), MAX_TICK_FILE_BYTES, { follow: false, what: "tick file" })).toString("utf8")) as unknown; }
  catch (error) { if (errno(error) === "ENOENT") return undefined; throw error; }
}
