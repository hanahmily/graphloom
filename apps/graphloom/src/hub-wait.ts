// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * `graphloom hub wait` and `graphloom hub inbox` (docs/design-run-hub.md §8.1): a session listens for what needs the operator by
 * one blocking command that waits in code on the hub's event feed, and reads or acknowledges what is still open.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { HubHttpError, hubRequest } from "./hub-client.js";
import type { HubAckReply, HubEvent, HubInboxReply, HubWaitReply, HubWaitUntil } from "./hub-events.js";
import { HUB_WAIT_UNTIL } from "./hub-events.js";
import { describeApproval } from "@graphloom/sdk";

/** `hub wait`'s exit when `--timeout` passed with nothing matching: distinct from an event (0) and an error (1). */
export const HUB_WAIT_TIMEOUT_EXIT = 3;
/** How long a wait keeps reconnecting to a hub that went away mid-wait (a restart) before it gives up. */
export const HUB_WAIT_RECONNECT_MS = 120_000;
/** One request's wait on the hub; the hub holds a request at most 25 s, and the client asks again from the cursor it was given. */
const REQUEST_WAIT_MS = 25_000;

export interface WaitScope { all: boolean; loops: string[]; submissions: string[] }
export interface WaitOptions {
  scope: WaitScope;
  until: HubWaitUntil;
  since?: number;
  timeoutMs?: number;
  json: boolean;
  socket: string;
  /** Where the per-scope cursors are kept; default `$XDG_STATE_HOME/graphloom/hub-wait`. */
  cursorDir?: string;
  out?: (line: string) => void;
  err?: (line: string) => void;
  /** Test seams. */
  reconnectMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** The directory per-scope cursors are kept in: the CLI's own state, not the hub's. */
export function waitCursorDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(env.XDG_STATE_HOME || path.join(env.HOME ?? os.homedir(), ".local", "state"), "graphloom", "hub-wait");
}
/** The key a scope's cursor is kept under: what it watches and until when (another `--until` skips other events, so has its own). */
export function scopeKey(scope: WaitScope, until: HubWaitUntil): string {
  const parts = scope.all || scope.loops.length + scope.submissions.length === 0 ? ["all"] : [...scope.loops.map((name) => `loop:${name}`), ...scope.submissions.map((id) => `submission:${id}`)].sort();
  return `${[...new Set(parts)].join(",")}|${until}`;
}
/** One file per scope, so waits on different scopes never overwrite each other's cursor. */
export function cursorFile(directory: string, key: string): string {
  return path.join(directory, `${createHash("sha256").update(key).digest("hex").slice(0, 32)}.json`);
}
interface StoredCursor { version: 1; key: string; hubId: string; cursor: number; at: string }
/** Records a scope's cursor, owner-only and atomically (a temporary file renamed over it). */
export async function saveCursor(directory: string, key: string, hubId: string, cursor: number): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = cursorFile(directory, key);
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  const stored: StoredCursor = { version: 1, key, hubId, cursor, at: new Date().toISOString() };
  try {
    await writeFile(temporary, `${JSON.stringify(stored)}\n`, { mode: 0o600 });
    await rename(temporary, file);
  } finally { await unlink(temporary).catch(() => undefined); }
}
export async function loadCursor(directory: string, key: string): Promise<{ hubId: string; cursor: number } | undefined> {
  let found: Partial<StoredCursor>;
  try { found = JSON.parse(await readFile(cursorFile(directory, key), "utf8")) as Partial<StoredCursor>; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError) return undefined; throw error; }
  return found.version === 1 && found.key === key && typeof found.hubId === "string" && Number.isSafeInteger(found.cursor) ? { hubId: found.hubId, cursor: found.cursor! } : undefined;
}

function scopeQuery(scope: WaitScope): URLSearchParams {
  const query = new URLSearchParams();
  if (scope.all || scope.loops.length + scope.submissions.length === 0) query.set("all", "1");
  else {
    for (const name of scope.loops) query.append("loop", name);
    for (const id of scope.submissions) query.append("submission", id);
  }
  return query;
}
function safe(value: string): string { return stripVTControlCharacters(value).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, " "); }

/** An event as a person reads it: one line, then each next command. */
export function formatEvent(event: HubEvent): string {
  const resolved = event.resolvedAt !== undefined ? ` (resolved ${event.resolvedAt}: ${safe(event.resolvedReason ?? "its condition ended")}${event.resolvedBy !== undefined ? `, ${event.resolvedBy}` : ""})` : "";
  return [`[${event.severity}] ${event.id} ${event.at} ${event.type}: ${safe(event.message).replace(/\s+/g, " ").trim()}${resolved}${event.ackedAt !== undefined ? ` (acknowledged ${event.ackedAt})` : ""}`,
    ...(event.approvals ?? []).flatMap((approval) => describeApproval(approval).map((text) => `  ${safe(text)}`)),
    ...event.next.map((command) => `  next: ${safe(command)}`)].join("\n");
}

/** The wait's own flags, for the resume hint a timeout prints. */
function waitCommand(scope: WaitScope, until: HubWaitUntil, cursor: number): string {
  const flags = scope.all || scope.loops.length + scope.submissions.length === 0 ? ["--all"] : [...scope.loops.map((name) => `--loop ${name}`), ...scope.submissions.map((id) => `--submission ${id}`)];
  return `graphloom hub wait ${flags.join(" ")}${until !== "attention" ? ` --until ${until}` : ""} --since ${cursor}`;
}

/**
 * Waits on the hub until an event in scope that `until` accepts arrives after the cursor, prints it and exits 0; at `--timeout`
 * prints that nothing came and the cursor to resume from, and exits 3. The default cursor is the one the last wait on this scope
 * reached, so nothing between two waits is missed; a first wait starts now (`hub inbox` lists what came before). A hub that goes
 * away mid-wait is reconnected to; one that cannot be reached at all is an error (exit 1).
 */
export async function hubWait(options: WaitOptions): Promise<number> {
  const out = options.out ?? ((line: string) => console.log(line));
  const err = options.err ?? ((line: string) => console.error(line));
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const directory = options.cursorDir ?? waitCursorDirectory();
  // Kept per hub socket too: alternating between two hubs keeps each one's position.
  const key = `${path.resolve(options.socket)}|${scopeKey(options.scope, options.until)}`;
  const stored = options.since === undefined ? await loadCursor(directory, key) : undefined;
  let cursor = options.since ?? stored?.cursor;
  let hubId = stored?.hubId;
  const deadline = options.timeoutMs === undefined ? Infinity : Date.now() + options.timeoutMs;
  let connected = false;
  let lostAt: number | undefined;
  let backoff = 500;
  const base = scopeQuery(options.scope);
  base.set("until", options.until);
  for (;;) {
    const remaining = deadline - Date.now();
    // The first request answers at once: once it has, the hub was reached, and a wait it then loses is reconnected to.
    const slice = connected ? Math.max(0, Math.min(REQUEST_WAIT_MS, remaining)) : 0;
    const query = new URLSearchParams(base);
    query.set("timeoutMs", String(Math.floor(slice)));
    if (cursor !== undefined) query.set("since", String(cursor));
    if (hubId !== undefined && cursor !== undefined) query.set("hubId", hubId);
    let reply: HubWaitReply;
    try {
      reply = await hubRequest<HubWaitReply>("GET", `/v1/events/wait?${query}`, undefined, options.socket, slice + 15_000);
    } catch (error) {
      // A request the hub refused is the caller's to fix; a hub shutting down or gone is reconnected to (a restart).
      if (error instanceof HubHttpError && error.status !== 503) throw error;
      const message = error instanceof Error ? error.message : String(error);
      if (!connected) throw new Error(`${message}; is the hub running? (graphloom hub status)`);
      lostAt ??= Date.now();
      if (Date.now() - lostAt >= (options.reconnectMs ?? HUB_WAIT_RECONNECT_MS)) {
        throw new Error(`lost the hub and could not reconnect for ${Math.round((options.reconnectMs ?? HUB_WAIT_RECONNECT_MS) / 1000)} s: ${message}${cursor !== undefined ? `; resume with ${waitCommand(options.scope, options.until, cursor)}` : ""}`);
      }
      if (backoff === 500) err(`graphloom hub wait: lost the hub (${message}); reconnecting`);
      if (Date.now() >= deadline) break;
      await sleep(Math.min(backoff, Math.max(0, deadline - Date.now())));
      backoff = Math.min(backoff * 2, 5000);
      continue;
    }
    if (connected && lostAt !== undefined) err("graphloom hub wait: reconnected");
    if (!connected && cursor === undefined) err(`graphloom hub wait: first wait on this scope starts at cursor ${reply.cursor}; graphloom hub inbox lists what came before`);
    if (reply.hubChanged) err(`graphloom hub wait: the saved cursor was another hub's; starting at cursor ${reply.cursor} of hub ${reply.hubId}`);
    if (reply.gap) err("graphloom hub wait: some events after the cursor were dropped by retention; graphloom hub inbox lists every unacknowledged one");
    connected = true; lostAt = undefined; backoff = 500;
    cursor = reply.cursor; hubId = reply.hubId;
    await saveCursor(directory, key, hubId, cursor);
    if (reply.events.length > 0) {
      if (options.json) out(JSON.stringify({ hubId, cursor, gap: reply.gap, timedOut: false, events: reply.events }));
      else { for (const event of reply.events) out(formatEvent(event)); out(`cursor ${cursor}`); }
      return 0;
    }
    if (Date.now() >= deadline) break;
  }
  if (options.json) out(JSON.stringify({ ...(hubId !== undefined ? { hubId } : {}), cursor: cursor ?? null, gap: false, timedOut: true, events: [] }));
  else out(`nothing yet${cursor !== undefined ? `; cursor ${cursor} (resume: ${waitCommand(options.scope, options.until, cursor)}, or the same wait without --since)` : ""}`);
  return HUB_WAIT_TIMEOUT_EXIT;
}

/**
 * `hub inbox`: the unacknowledged attention events in scope (with `done`, a skip too), with their next commands; one the hub
 * resolved (its condition ended) only with `resolved`.
 */
export async function hubInbox(options: { scope: WaitScope; done: boolean; resolved?: boolean; json: boolean; socket: string; out?: (line: string) => void }): Promise<number> {
  const out = options.out ?? ((line: string) => console.log(line));
  const query = scopeQuery(options.scope);
  if (options.done) query.set("done", "1");
  if (options.resolved === true) query.set("resolved", "1");
  const reply = await hubRequest<HubInboxReply>("GET", `/v1/inbox?${query}`, undefined, options.socket);
  if (options.json) { out(JSON.stringify(reply, null, 2)); return 0; }
  const hidden = reply.resolvedHidden !== undefined && reply.resolvedHidden > 0 ? ` (${reply.resolvedHidden} more the hub resolved: --resolved lists them)` : "";
  if (reply.events.length === 0) { out(`Inbox empty: nothing waits for the operator.${hidden}`); return 0; }
  for (const event of reply.events) out(formatEvent(event));
  const resolved = reply.events.filter((event) => event.resolvedAt !== undefined).length;
  out(`${reply.events.length - resolved} open${resolved > 0 ? `, ${resolved} resolved by the hub` : ""}${hidden}; acknowledge with graphloom hub inbox --ack <event-id>... or --ack-all`);
  return 0;
}

/**
 * The event ids `--ack` names, as the hub records them: one argument may hold several (`--ack "$ids"`, or a shell that does not
 * split an unquoted variable, as zsh does not), separated by whitespace or commas, and an event's sequence number (`9220`) names
 * its id (`e9220`). Duplicates are named once.
 */
export function eventIds(values: string[]): string[] {
  return [...new Set(values.flatMap((value) => value.split(/[\s,]+/)).filter((id) => id.length > 0).map((id) => /^\d+$/.test(id) ? `e${id}` : id))];
}

/** `hub inbox --ack <id>...` and `--ack-all`: acknowledged for the hub (every session), durably. */
export async function hubAcknowledge(options: { ids?: string[]; scope?: WaitScope; done: boolean; json: boolean; socket: string; out?: (line: string) => void }): Promise<number> {
  const out = options.out ?? ((line: string) => console.log(line));
  const ids = options.ids === undefined ? undefined : eventIds(options.ids);
  if (ids !== undefined && ids.length === 0) throw new Error("--ack needs at least one event id");
  const body = ids !== undefined ? { ids } : {
    all: true, ...(options.done ? { done: true } : {}),
    ...(options.scope !== undefined && !options.scope.all ? { ...(options.scope.loops.length > 0 ? { loops: options.scope.loops } : {}), ...(options.scope.submissions.length > 0 ? { submissions: options.scope.submissions } : {}) } : {}),
  };
  const reply = await hubRequest<HubAckReply>("POST", "/v1/inbox/ack", body, options.socket);
  if (options.json) out(JSON.stringify(reply, null, 2));
  else {
    out(`acknowledged ${reply.acknowledged.length}${reply.acknowledged.length > 0 ? `: ${reply.acknowledged.join(" ")}` : ""}`);
    if (reply.already.length > 0) out(`already acknowledged: ${reply.already.join(" ")}`);
    if (reply.unknown.length > 0) out(`unknown (never recorded, or dropped by retention): ${reply.unknown.join(" ")}`);
  }
  return reply.unknown.length > 0 ? 1 : 0;
}

/** `--timeout`'s duration: `90s`, `10m`, `2h`, `1d`, or plain milliseconds. */
export function parseWaitDuration(value: string): number {
  const units = { ms: 1, s: 1e3, m: 6e4, h: 3.6e6, d: 8.64e7 };
  const found = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/.exec(value.trim());
  if (!found) throw new Error("--timeout must be a duration (30s, 10m, 2h, 1d) or milliseconds");
  const ms = Number(found[1]) * units[(found[2] ?? "ms") as keyof typeof units];
  if (!Number.isFinite(ms) || ms < 0 || ms > 7 * 8.64e7) throw new Error("--timeout must be at most 7d");
  return Math.round(ms);
}
export function parseUntil(value: string | undefined): HubWaitUntil {
  const until = (value ?? "attention") as HubWaitUntil;
  if (!HUB_WAIT_UNTIL.includes(until)) throw new Error(`--until must be one of ${HUB_WAIT_UNTIL.join(", ")}`);
  return until;
}
