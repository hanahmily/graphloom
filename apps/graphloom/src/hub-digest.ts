// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * `graphloom hub digest` (docs/design-run-hub.md §8.2): what happened in a window, per loop and for the submissions started
 * outside loops, read when the operator chooses. Built in the hub from the submission history (live submissions and the
 * archive index, which outlive the event log's retention), with the attention events that still wait for the operator.
 * A success's outcome label is the plugin's string, grouped verbatim and never read.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { submissionOutcome } from "@graphloom/hub";
import type { HubArchiveEntry, HubRunCost, HubSchedulingState, HubSubmission } from "@graphloom/sdk";
import { hubRequest } from "./hub-client.js";
import { inScope, isOpen, loopOfKey, needsYouFirst, type HubEvent, type HubEventScope } from "./hub-events.js";
import { cursorFile, formatEvent } from "./hub-wait.js";
import { compactTokens } from "./stats.js";

/** The window of a first digest on a scope, and of a request that names no `since`. */
export const HUB_DIGEST_DEFAULT_MS = 24 * 3_600_000;

/** One submission as the digest counts it, live or archived. */
export interface HubDigestRun {
  id: string;
  runId: string;
  loop?: string;
  subject?: string;
  state: HubSchedulingState;
  /** A succeeded run's plugin-defined outcome label, verbatim. */
  outcome?: string;
  acceptedAt: string;
  /** When it ended (succeeded, failed, canceled) or, for a blocked one, when it stopped for the operator: its record's last update. */
  settledAt?: string;
  archived: boolean;
  rehearsal: boolean;
  /** What the run cost, as its last observation (or its archive entry) carried it; absent when it carried none. */
  cost?: HubRunCost;
}

/**
 * A run's cost (docs/design-run-hub.md §8.3), else undefined (unknown, never zero). The hub reads the run's own
 * (`digestRunCost`); with no reader, a group carries no `cost`.
 */
export type HubDigestCostReader = (run: HubDigestRun) => HubRunCost | undefined;
/** The cost a run carries: its observation's, or its archive entry's copy. */
export const digestRunCost: HubDigestCostReader = (run) => run.cost;
/**
 * The summed cost of a group's ended runs. Tokens, reported dollars and interventions are summed separately, each over the
 * runs that know it; `runs` says how far the sums can be trusted.
 */
export interface HubDigestCost {
  /** Tokens (all four kinds) summed over the runs that know theirs. */
  tokens: number;
  /** Dollars the harnesses reported, summed over the runs that reported any (`runsWithCostUsd`); never an estimate. */
  costUsd: number;
  runsWithCostUsd: number;
  /** Operator interventions summed over the runs that recorded them. */
  interventions: number;
  /**
   * `complete`: the run's ledger covers it whole and every execution reported usage. `partial`: covers it whole, but some
   * executions reported no usage. `lowerBound`: the ledger began mid-run. `unknown`: no figure (a run older than the ledger).
   */
  runs: { complete: number; partial: number; lowerBound: number; unknown: number };
}

export interface HubDigestSucceeded {
  total: number;
  /** Successes by the plugin's outcome label, verbatim. */
  byOutcome: Record<string, number>;
  /** Successes whose run reported no outcome label. */
  withoutOutcome: number;
  /**
   * The subjects behind each outcome label (at most `DIGEST_SUBJECTS_PER_OUTCOME` per label, newest first), for the runs that
   * have one; absent when none does. A label's count above may exceed its list.
   */
  subjects?: Record<string, string[]>;
}
/** How many subjects the digest lists under one outcome label. */
export const DIGEST_SUBJECTS_PER_OUTCOME = 20;
export interface HubDigestGroup {
  /** The loop; absent for the submissions started outside loops. */
  loop?: string;
  /** Submissions accepted in the window. */
  started: number;
  /** Submissions that ended in the window, by how. */
  ended: { total: number; succeeded: HubDigestSucceeded; failed: number; canceled: number };
  /** Submissions that stopped for the operator in the window and are still blocked. */
  blocked: number;
  /** Live submissions now neither ended nor blocked (queued, running, waiting, paused...). */
  inFlight: number;
  /** The wall time of the submissions that ended in the window, each from its acceptance to its end, summed. */
  wallTimeMs: number;
  /** Rehearsal submissions, apart from the counts above. */
  rehearsals: { started: number; ended: number };
  /** The attention events still open (neither acknowledged nor resolved), whenever raised, each with its next commands. */
  needsYou: HubEvent[];
  /** Attention events the hub resolved in the window before the operator acknowledged them. */
  resolvedWithoutYou: number;
  /** Every other event in the window, counted by type, not listed. */
  otherEvents: Record<string, number>;
  /** Present only once a cost reader is wired (`HubDigestCostReader`). */
  cost?: HubDigestCost;
}
export interface HubDigestReply {
  hubId: string;
  since: string;
  until: string;
  scope: HubEventScope;
  groups: HubDigestGroup[];
  /** Totals over the groups. */
  needsYou: number;
  resolvedWithoutYou: number;
  /** Hub-wide events in the window (no loop, no submission: the capacity), counted by type. */
  hubEvents: Record<string, number>;
  /** The hub's own open attention events (its storage), counted in `needsYou`; absent when there is none. */
  hubNeedsYou?: HubEvent[];
  /** Set when the event log's retention dropped events in the window: event counts are complete only from this time on. */
  eventsCompleteFrom?: string;
}

export interface HubDigestInput {
  hubId: string;
  since: string;
  until: string;
  scope: HubEventScope;
  submissions: readonly HubSubmission[];
  archived: readonly HubArchiveEntry[];
  events: readonly HubEvent[];
  /** Every event above this sequence is retained. */
  floor: number;
  cost?: HubDigestCostReader;
}

const FINAL: ReadonlySet<string> = new Set(["succeeded", "failed", "canceled"]);

/** The digest's view of the history: live submissions, then archive entries whose submission is no longer live. */
export function digestRuns(submissions: readonly HubSubmission[], archived: readonly HubArchiveEntry[]): HubDigestRun[] {
  const live = submissions.map((item): HubDigestRun => {
    const loop = loopOfKey(item.key);
    const outcome = item.state === "succeeded" ? submissionOutcome(item)?.label : undefined;
    return {
      id: item.id, runId: item.runId, ...(loop !== undefined ? { loop } : {}), ...(item.subject !== undefined ? { subject: item.subject } : {}),
      state: item.state, ...(outcome !== undefined ? { outcome } : {}), acceptedAt: item.acceptedAt,
      ...(FINAL.has(item.state) || item.state === "blocked" ? { settledAt: item.updatedAt } : {}), archived: false, rehearsal: item.input.rehearsal !== undefined,
      ...(item.observation?.cost !== undefined ? { cost: item.observation.cost } : {}),
    };
  });
  const liveIds = new Set(submissions.map((item) => item.id));
  const gone = archived.filter((entry) => !liveIds.has(entry.id)).map((entry): HubDigestRun => {
    const loop = loopOfKey(entry.key);
    const outcome = entry.state === "succeeded" ? entry.outcome?.label : undefined;
    return {
      id: entry.id, runId: entry.runId, ...(loop !== undefined ? { loop } : {}), state: entry.state, ...(outcome !== undefined ? { outcome } : {}),
      acceptedAt: entry.acceptedAt, settledAt: entry.settledAt, archived: true, rehearsal: entry.rehearsal !== undefined,
      ...(entry.cost !== undefined ? { cost: entry.cost } : {}),
    };
  });
  return [...live, ...gone];
}

/**
 * A dictionary keyed by strings the hub does not choose (a plugin's outcome label, a cost unit): no prototype, so a label such as
 * `constructor` or `__proto__` is an ordinary key.
 */
function tally(): Record<string, number> { return Object.create(null) as Record<string, number>; }
/** Like `tally`, for lists. */
function tally2(): Record<string, string[]> { return Object.create(null) as Record<string, string[]>; }
function bump(record: Record<string, number>, key: string, by = 1): void { record[key] = (record[key] ?? 0) + by; }

function emptyGroup(loop: string | undefined): HubDigestGroup {
  return { ...(loop !== undefined ? { loop } : {}), started: 0, ended: { total: 0, succeeded: { total: 0, byOutcome: tally(), withoutOutcome: 0 }, failed: 0, canceled: 0 }, blocked: 0, inFlight: 0, wallTimeMs: 0, rehearsals: { started: 0, ended: 0 }, needsYou: [], resolvedWithoutYou: 0, otherEvents: tally() };
}
function busy(group: HubDigestGroup): boolean {
  return group.started + group.ended.total + group.blocked + group.inFlight + group.rehearsals.started + group.rehearsals.ended + group.needsYou.length + group.resolvedWithoutYou + Object.keys(group.otherEvents).length > 0;
}

/**
 * The digest of `(since, until]`: each run counted by when it was accepted and when it ended, from the history; the open
 * attention events whenever they were raised; the window's other events as counts. Scope: the named loops and submissions
 * (by id or run id), else everything.
 */
export function buildDigest(input: HubDigestInput): HubDigestReply {
  const from = Date.parse(input.since);
  const to = Date.parse(input.until);
  const inWindow = (at: string | undefined) => { if (at === undefined) return false; const t = Date.parse(at); return t > from && t <= to; };
  const groups = new Map<string, HubDigestGroup>();
  const groupOf = (loop: string | undefined) => {
    const key = loop ?? "";
    let group = groups.get(key);
    if (group === undefined) { group = emptyGroup(loop); groups.set(key, group); }
    return group;
  };
  const scope = input.scope;
  if (scope.all !== true) for (const loop of scope.loops) groupOf(loop);
  const runInScope = (run: HubDigestRun) => scope.all === true || (run.loop !== undefined && scope.loops.includes(run.loop)) || scope.submissions.some((id) => id === run.id || id === run.runId);
  const runs = digestRuns(input.submissions, input.archived).sort((a, b) => Date.parse(b.settledAt ?? b.acceptedAt) - Date.parse(a.settledAt ?? a.acceptedAt));
  for (const run of runs) {
    if (!runInScope(run)) continue;
    const group = groupOf(run.loop);
    const final = FINAL.has(run.state);
    const ended = final && inWindow(run.settledAt);
    if (run.rehearsal) {
      if (inWindow(run.acceptedAt)) group.rehearsals.started++;
      if (ended) group.rehearsals.ended++;
      continue;
    }
    if (inWindow(run.acceptedAt)) group.started++;
    if (!run.archived && !final) {
      if (run.state === "blocked") { if (inWindow(run.settledAt)) group.blocked++; }
      else group.inFlight++;
    }
    if (!ended) continue;
    group.ended.total++;
    if (run.state === "succeeded") {
      group.ended.succeeded.total++;
      if (run.outcome !== undefined) {
        bump(group.ended.succeeded.byOutcome, run.outcome);
        if (run.subject !== undefined) {
          const all = group.ended.succeeded.subjects ??= tally2();
          const list = (all[run.outcome] ??= []);
          if (list.length < DIGEST_SUBJECTS_PER_OUTCOME && !list.includes(run.subject)) list.push(run.subject);
        }
      }
      else group.ended.succeeded.withoutOutcome++;
    } else if (run.state === "failed") group.ended.failed++;
    else group.ended.canceled++;
    group.wallTimeMs += Math.max(0, Date.parse(run.settledAt!) - Date.parse(run.acceptedAt));
    if (input.cost !== undefined) {
      const cost = group.cost ??= { tokens: 0, costUsd: 0, runsWithCostUsd: 0, interventions: 0, runs: { complete: 0, partial: 0, lowerBound: 0, unknown: 0 } };
      const figure = input.cost(run);
      if (figure?.tokens == null) cost.runs.unknown++;
      else {
        cost.tokens += figure.tokens.total;
        if (figure.since !== "intake") cost.runs.lowerBound++;
        else if (figure.tokensComplete) cost.runs.complete++;
        else cost.runs.partial++;
      }
      if (figure?.costUsd != null && figure.costUsd > 0) { cost.costUsd += figure.costUsd; cost.runsWithCostUsd++; }
      if (figure?.interventions != null) cost.interventions += figure.interventions;
    }
  }
  const hubEvents = tally();
  const hubNeedsYou: HubEvent[] = [];
  for (const event of input.events) {
    if (!inScope(event, scope)) continue;
    if (event.loop === undefined && event.submissionId === undefined) {
      if (isOpen(event)) hubNeedsYou.push(event);
      else if (inWindow(event.at)) bump(hubEvents, event.type);
      continue;
    }
    // An event of a submission outside loops belongs to the outside group; a scope of named submissions groups by their loop.
    const group = groupOf(event.loop);
    if (isOpen(event)) { group.needsYou.push(event); continue; }
    if (event.resolvedAt !== undefined && inWindow(event.resolvedAt) && (event.ackedAt === undefined || Date.parse(event.ackedAt) > Date.parse(event.resolvedAt))) group.resolvedWithoutYou++;
    if (inWindow(event.at)) bump(group.otherEvents, event.type);
  }
  const named = scope.all === true ? new Set<string>() : new Set(scope.loops);
  // Long and repeated blocks come first (docs/design-run-hub.md §8.2): within a group's needs-you list, and the groups that hold one lead.
  for (const group of groups.values()) group.needsYou.sort((a, b) => Number(needsYouFirst(b)) - Number(needsYouFirst(a)));
  const kept = [...groups.values()].filter((group) => (group.loop !== undefined && named.has(group.loop)) || busy(group))
    .sort((a, b) => Number(b.needsYou.some(needsYouFirst)) - Number(a.needsYou.some(needsYouFirst)) || (a.loop === undefined ? 1 : 0) - (b.loop === undefined ? 1 : 0) || (a.loop ?? "").localeCompare(b.loop ?? ""));
  // Every event above the floor is retained; below it some were dropped. Counts are complete from the first event above it.
  const complete = input.floor > 0 ? input.events.find((event) => event.sequence > input.floor)?.at ?? input.until : undefined;
  return {
    hubId: input.hubId, since: input.since, until: input.until, scope, groups: kept,
    needsYou: kept.reduce((sum, group) => sum + group.needsYou.length, hubNeedsYou.length),
    resolvedWithoutYou: kept.reduce((sum, group) => sum + group.resolvedWithoutYou, 0),
    hubEvents, ...(hubNeedsYou.length > 0 ? { hubNeedsYou } : {}),
    ...(complete !== undefined && Date.parse(complete) > from ? { eventsCompleteFrom: complete } : {}),
  };
}

/** A group's cost line: `cost: 1.2M tokens, $3.40 reported by 2 runs, 5 interventions; runs: 3 complete, 1 partial, 2 unknown`. */
export function formatDigestCost(cost: HubDigestCost): string {
  const runs = [`${cost.runs.complete} complete`, cost.runs.partial > 0 ? `${cost.runs.partial} partial` : "", cost.runs.lowerBound > 0 ? `${cost.runs.lowerBound} lower bound` : "", cost.runs.unknown > 0 ? `${cost.runs.unknown} unknown` : ""].filter(Boolean).join(", ");
  const known = cost.runs.complete + cost.runs.partial + cost.runs.lowerBound;
  return `cost: ${known > 0 ? `${compactTokens(cost.tokens)} tokens` : "tokens unknown"}${cost.runsWithCostUsd > 0 ? `, $${cost.costUsd.toFixed(2)} reported by ${cost.runsWithCostUsd} run(s)` : ""}, ${cost.interventions} interventions; runs: ${runs}`;
}

/** `2d 3h`, `7h 12m`, `45m`, `30s`. */
export function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  const d = Math.floor(s / 86_400), h = Math.floor((s % 86_400) / 3600), m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m`;
  return `${s}s`;
}
function safe(value: string): string { return stripVTControlCharacters(value).replace(/[\u0000-\u001f\u007f-\u009f]/g, " "); }
function counts(record: Record<string, number>): string {
  return Object.entries(record).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([name, n]) => `${n} ${safe(name)}`).join(", ");
}

/** The digest as a person reads it: the window, what needs the operator, then a few lines per group. */
export function formatDigest(reply: HubDigestReply, note?: string): string {
  const scope = reply.scope.all === true ? "all" : [...reply.scope.loops.map((name) => `loop ${name}`), ...reply.scope.submissions.map((id) => `submission ${id}`)].join(", ");
  const lines = [
    `Hub ${reply.hubId} digest · ${reply.since} to ${reply.until} (${formatDuration(Date.parse(reply.until) - Date.parse(reply.since))}) · ${scope}${note !== undefined ? ` · ${note}` : ""}`,
    reply.needsYou > 0
      ? `Needs you: ${reply.needsYou} open (below, with the next commands; graphloom hub inbox --ack <event-id> once handled)${reply.resolvedWithoutYou > 0 ? `; ${reply.resolvedWithoutYou} resolved without you` : ""}`
      : `Needs you: nothing${reply.resolvedWithoutYou > 0 ? `; ${reply.resolvedWithoutYou} resolved without you` : ""}`,
  ];
  if (reply.hubNeedsYou !== undefined) lines.push("", `hub: needs you (${reply.hubNeedsYou.length}):`, ...reply.hubNeedsYou.flatMap((event) => formatEvent(event).split("\n").map((line) => `    ${line}`)));
  if (reply.groups.length === 0) lines.push("", "Nothing happened in the window.");
  for (const group of reply.groups) {
    const ended = group.ended;
    const succeeded = ended.succeeded.total > 0
      ? `${ended.succeeded.total} succeeded${Object.keys(ended.succeeded.byOutcome).length > 0 || ended.succeeded.withoutOutcome > 0 ? ` (${[counts(ended.succeeded.byOutcome), ended.succeeded.withoutOutcome > 0 ? `${ended.succeeded.withoutOutcome} without a label` : ""].filter(Boolean).join(", ")})` : ""}`
      : "";
    const how = [succeeded, ended.failed > 0 ? `${ended.failed} failed` : "", ended.canceled > 0 ? `${ended.canceled} canceled` : ""].filter(Boolean).join(", ");
    lines.push("", `${group.loop !== undefined ? `loop ${group.loop}` : "outside loops"}: ${group.started} started; ${ended.total} ended${how ? `: ${how}` : ""}${ended.total > 0 ? `; ${formatDuration(group.wallTimeMs)} wall time` : ""}`);
    const now = [group.blocked > 0 ? `${group.blocked} blocked in the window` : "", group.inFlight > 0 ? `${group.inFlight} in flight now` : "", group.rehearsals.started + group.rehearsals.ended > 0 ? `rehearsals: ${group.rehearsals.started} started, ${group.rehearsals.ended} ended` : ""].filter(Boolean);
    if (now.length > 0) lines.push(`  ${now.join(" · ")}`);
    if (group.cost !== undefined) lines.push(`  ${formatDigestCost(group.cost)}`);
    for (const [label, list] of Object.entries(ended.succeeded.subjects ?? {}).sort((a, b) => a[0].localeCompare(b[0]))) {
      const more = (ended.succeeded.byOutcome[label] ?? 0) - list.length;
      lines.push(`  ${safe(label)}: ${list.map(safe).join(", ")}${more > 0 ? ` (and ${more} more)` : ""}`);
    }
    if (group.needsYou.length > 0) {
      lines.push(`  needs you (${group.needsYou.length}):`);
      for (const event of group.needsYou) lines.push(...formatEvent(event).split("\n").map((line) => `    ${line}`));
    }
    if (group.resolvedWithoutYou > 0) lines.push(`  resolved without you: ${group.resolvedWithoutYou}`);
    if (Object.keys(group.otherEvents).length > 0) lines.push(`  other events: ${counts(group.otherEvents)}`);
  }
  if (Object.keys(reply.hubEvents).length > 0) lines.push("", `hub: ${counts(reply.hubEvents)}`);
  if (reply.eventsCompleteFrom !== undefined) lines.push("", `Event counts are complete from ${reply.eventsCompleteFrom} (older events were dropped by retention); run counts come from the submission history.`);
  return lines.join("\n");
}

/** Where the per-scope digest positions are kept: the CLI's own state, not the hub's. */
export function digestStateDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(env.XDG_STATE_HOME || path.join(env.HOME ?? os.homedir(), ".local", "state"), "graphloom", "hub-digest");
}
export interface DigestScope { all: boolean; loops: string[] }
/** The key a scope's position is kept under, with the hub socket: alternating between two hubs keeps each one's. */
export function digestKey(socket: string, scope: DigestScope): string {
  const parts = scope.all || scope.loops.length === 0 ? ["all"] : [...new Set(scope.loops)].sort().map((name) => `loop:${name}`);
  return `${path.resolve(socket)}|digest|${parts.join(",")}`;
}
interface StoredDigest { version: 1; key: string; hubId: string; until: string }
/** Records where a scope's last digest ended, owner-only and atomically (a temporary file renamed over it). */
export async function saveDigestPosition(directory: string, key: string, hubId: string, until: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = cursorFile(directory, key);
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  const stored: StoredDigest = { version: 1, key, hubId, until };
  try {
    await writeFile(temporary, `${JSON.stringify(stored)}\n`, { mode: 0o600 });
    await rename(temporary, file);
  } finally { await unlink(temporary).catch(() => undefined); }
}
export async function loadDigestPosition(directory: string, key: string): Promise<{ hubId: string; until: string } | undefined> {
  let found: Partial<StoredDigest>;
  try { found = JSON.parse(await readFile(cursorFile(directory, key), "utf8")) as Partial<StoredDigest>; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError) return undefined; throw error; }
  return found.version === 1 && found.key === key && typeof found.hubId === "string" && typeof found.until === "string" && Number.isFinite(Date.parse(found.until)) ? { hubId: found.hubId, until: found.until } : undefined;
}

export interface DigestOptions {
  scope: DigestScope;
  /** An ISO time the CLI resolved from `--since`; absent: since the last digest on this scope and hub, else the last 24 hours. */
  since?: string;
  json: boolean;
  socket: string;
  /** Default `$XDG_STATE_HOME/graphloom/hub-digest`. */
  stateDir?: string;
  now?: () => number;
  out?: (line: string) => void;
}

/** `hub digest`: asks the hub for the window's digest, prints it, and records where it ended for the next digest on the scope. */
export async function hubDigest(options: DigestOptions): Promise<number> {
  const out = options.out ?? ((line: string) => console.log(line));
  const directory = options.stateDir ?? digestStateDirectory();
  const key = digestKey(options.socket, options.scope);
  const stored = options.since === undefined ? await loadDigestPosition(directory, key) : undefined;
  const now = (options.now ?? Date.now)();
  const since = options.since ?? stored?.until ?? new Date(now - HUB_DIGEST_DEFAULT_MS).toISOString();
  const note = options.since !== undefined ? undefined : stored !== undefined ? "since the last digest on this scope" : "first digest on this scope: the last 24h";
  const query = new URLSearchParams({ since });
  if (options.scope.all || options.scope.loops.length === 0) query.set("all", "1");
  else for (const name of options.scope.loops) query.append("loop", name);
  const reply = await hubRequest<HubDigestReply>("GET", `/v1/digest?${query}`, undefined, options.socket);
  await saveDigestPosition(directory, key, reply.hubId, reply.until);
  out(options.json ? JSON.stringify(reply, null, 2) : formatDigest(reply, note));
  return 0;
}
