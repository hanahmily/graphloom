// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import path from "node:path";
import type { ApprovalDeclaration, HubBlockMark, HubRunCost, HubStatus, HubStorage, HubSubmission, LoopNotice } from "@graphloom/sdk";
import { HUB_REHEARSAL_KEY_PREFIX, approvalCommands, stableHash } from "@graphloom/sdk";
import { describeStorage, olderReaderAdvice, submissionOutcome } from "@graphloom/hub";
import { boundedText, writePrivateJsonOrText } from "./hub-input.js";
import { compactTokens, formatDuration } from "./stats.js";

/** How much an event asks of the operator (docs/design-run-hub.md §8.1): `attention` waits in the inbox until acknowledged. */
export type HubEventSeverity = "attention" | "info";
/**
 * What an event records (docs/design-run-hub.md §8.1). Submission events come from the hub's own state changes; loop events from
 * a live tick's result and the operator's release. `hub.storage-high` is the hub's own; `submission.moved` and `hub.capacity`
 * are every other observed change.
 */
export const HUB_EVENT_TYPES = [
  "hub.capacity", "hub.storage-high", "submission.moved", "submission.blocked", "submission.plugin-defect", "submission.possible-defect", "submission.succeeded", "submission.failed", "submission.canceled", "submission.memory-killed", "submission.disk-low", "submission.long-blocked",
  "loop.started", "loop.blocked", "loop.held", "loop.subject-blocked", "loop.released", "loop.notice",
] as const;
export type HubEventType = typeof HUB_EVENT_TYPES[number];
/**
 * The attention events that report a condition, which can end (docs/design-run-hub.md §8.1): the hub resolves them when it does.
 * An end (`submission.succeeded`, `.failed`, `.canceled`) is a fact, not a condition: the hub never resolves it, and a success
 * to deliver waits for the operator's delivery.
 */
const CONDITION_TYPES: ReadonlySet<HubEventType> = new Set(["hub.storage-high", "submission.blocked", "submission.plugin-defect", "submission.possible-defect", "submission.memory-killed", "submission.disk-low", "submission.long-blocked", "loop.blocked", "loop.held", "loop.subject-blocked", "loop.notice"]);
/** The types `--until done` adds to attention: a submission's end, a skip included. */
const DONE_TYPES: ReadonlySet<HubEventType> = new Set(["submission.succeeded", "submission.failed", "submission.canceled"]);

export interface HubEvent {
  /** Stable for the life of the hub's event history: `e<sequence>`. */
  id: string;
  sequence: number;
  at: string;
  /** The older name of what changed: a scheduling state or `capacity` (kept for `hub watch --json` readers). */
  kind: string;
  type: HubEventType;
  severity: HubEventSeverity;
  submissionId?: string;
  runId?: string;
  /** The loop a loop event, or a loop's submission (its key `loop:<name>:...`), belongs to. */
  loop?: string;
  subject?: string;
  /** A succeeded submission's plugin-defined outcome label (`skipped`). */
  outcome?: string;
  rehearsal?: true;
  controllerRevision?: number;
  message: string;
  /** The exact commands the operator runs next, in order; empty for a move. */
  next: string[];
  /**
   * A blocked submission's pending approvals, as the graph declared them (id, description, each input's name,
   * pattern, description and required flag): what `--approve <id> --input <name>=<value>` takes.
   */
  approvals?: ApprovalDeclaration[];
  /** A `submission.blocked` or `.long-blocked` event: how many blocks of this submission carried this same blocker text (2 or more: blocked again). */
  repeat?: number;
  /** A `submission.long-blocked` event: when the block it reports began; the event is resolved when that block ends. */
  blockedSince?: string;
  /** A `loop.notice` event: the notice's id, as the loop's hook gave it. */
  notice?: string;
  /** When the operator acknowledged it (`hub inbox --ack`); hub-wide, not per session. */
  ackedAt?: string;
  /**
   * When the hub saw that the condition this attention event reported had ended (docs/design-run-hub.md §8.1): the submission is
   * no longer blocked, the loop no longer held, the disk hold cleared. Separate from `ackedAt`: acknowledgement stays the
   * operator's, and the hub never sets it. A resolved event leaves the inbox and is never handed out by a wait.
   */
  resolvedAt?: string;
  /** What showed the condition ended, in a few words (`submission s-1 is running`, `loop nightly is no longer held`). */
  resolvedReason?: string;
  /** The later event that ended it or took its place, when there is one (`e<sequence>`). */
  resolvedBy?: string;
}
export interface HubEventPage { cursor: number; gap: boolean; events: HubEvent[]; }
/** Which events a wait or the inbox looks at: all of them, or those of the named loops and submissions (ids or run ids). */
export type HubEventScope = { all: true } | { all?: false; loops: string[]; submissions: string[] };
export type HubWaitUntil = "attention" | "done" | "moves";
export const HUB_WAIT_UNTIL: readonly HubWaitUntil[] = ["attention", "done", "moves"];
export interface HubWaitReply {
  hubId: string;
  /** Where the next wait resumes: every event up to it that matched is in `events`. */
  cursor: number;
  /** Events after the cursor asked for were dropped by retention, or the cursor is not this history's. */
  gap: boolean;
  /** The cursor asked for belonged to another hub: the wait started at the current position. */
  hubChanged?: true;
  timedOut: boolean;
  events: HubEvent[];
}
export interface HubInboxReply {
  hubId: string; cursor: number; events: HubEvent[];
  /** Unacknowledged attention events in scope the hub resolved, left out of `events` (`resolved=1` lists them too). */
  resolvedHidden?: number;
}
export interface HubAckReply { acknowledged: string[]; already: string[]; unknown: string[]; }

/** Retention (docs/design-run-hub.md §8.1): the newest moves and acknowledged events, and every unacknowledged attention event within its window. */
export const HUB_EVENTS_KEPT = 512;
export const HUB_ATTENTION_KEPT = 1024;
export const HUB_ATTENTION_WINDOW_MS = 30 * 24 * 3_600_000;
/** The most events one wait or inbox reply carries; the cursor then stops at the last one returned. */
const REPLY_EVENTS = 100;
/** Notices remembered at once, of a loop and of all loops (the log must stay under `MAX_FILE_BYTES`): past it a new one is raised when an older one is forgotten. */
export const LOOP_NOTICES_KEPT = 200;
export const HUB_NOTICES_KEPT = 2000;
/** A notice is forgotten, and its event resolved, by a tick that finds the hook has not reported it for this long: a tick that looked at only a part, or a failed read, does not raise it twice. */
export const LOOP_NOTICE_GONE_MS = 24 * 3_600_000;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
/** `hub.storage-high` (docs/design-run-hub.md §4.4) is raised at the first percentage and ends below the second: a hub that wavers around the mark raises one. */
export const STORAGE_HIGH_PERCENT = 80;
export const STORAGE_CLEAR_PERCENT = 75;

interface Seen {
  state: string; blocker?: string; oom?: string; disk?: string;
  /** While blocked: when the hub first saw this block (a new blocker text starts a new block), and whether its long-block event was raised. */
  blockedSince?: string; long?: true; generation?: number;
  /** How many blocks carried each blocker text (hash), kept across resumes so a repeat is known; the latest `MAX_BLOCKERS`. */
  blocks?: Record<string, number>;
}
const MAX_BLOCKERS = 16;
interface LoopMarks {
  blocked?: string; held?: string; subjects?: string;
  /** The notices raised, by id; `missingSince`: the first tick of those since the hook last reported it. */
  notices?: Array<{ id: string; missingSince?: string }>;
}
interface State {
  version: 2; hubId: string; sequence: number;
  /** Events with a sequence at or below it may have been dropped: a cursor below it has a gap. */
  floor: number;
  /** False until the first capture recorded each submission's state without raising old news as new. */
  seeded: boolean;
  marks: Record<string, string>; seen: Record<string, Seen>; loops: Record<string, LoopMarks>; events: HubEvent[];
  /** Set from the capture that raised `hub.storage-high` until one that finds the storage below the clearing mark. */
  storageHigh?: true;
}
type NewEvent = Omit<HubEvent, "id" | "sequence" | "at" | "kind" | "next"> & { kind?: string; next?: string[] };

/** What a submission's next step is, besides what the run's blocker names; the hub server knows whether its task has a repository. */
export interface CaptureHints {
  repository?(submission: HubSubmission): boolean | undefined;
  /** Milliseconds a block lasts before its `submission.long-blocked` event (docs/design-run-hub.md §8.1); 0 or absent: never. */
  longBlockedMs?: number;
}

/** `storage 82% full (2,310 finished and 12 live submissions retained, 8,000 archived; room for 190 more)`, with why it holds fewer when an older GraphLoom's runs are live. */
export function storageText(use: HubStorage): string {
  return [`storage ${use.usedPercent}% full (${describeStorage(use)}; room for ${Math.max(0, use.room).toLocaleString("en-US")} more)`, ...olderReaderAdvice(use)].join("; ");
}

/** `2nd`, `3rd`, `11th`. */
function ordinal(n: number): string {
  const tail = n % 100;
  return `${n}${tail >= 11 && tail <= 13 ? "th" : ({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[n % 10] ?? "th"}`;
}
/** `blocked again on the same blocker (2nd time)`: the mark of a submission that blocked on the same blocker text more than once. */
export function repeatedBlockText(occurrences: number): string { return `blocked again on the same blocker (${ordinal(occurrences)} time)`; }
/** The mark `hub list` and `hub inspect` show for a block: its length once long, and the repeat. Empty when neither. */
export function blockMarkText(mark: HubBlockMark | undefined, now: number = Date.now()): string[] {
  if (mark === undefined) return [];
  return [
    ...(mark.longBlocked === true ? [`blocked for ${formatDuration(Math.max(0, now - Date.parse(mark.since)))}`] : []),
    ...(mark.repeated === true ? [repeatedBlockText(mark.occurrences)] : []),
  ];
}
/** An open event the digest lists first under "needs you": a long block, a possible defect, or a block that repeats a blocker. */
export function needsYouFirst(event: HubEvent): boolean { return event.type === "submission.long-blocked" || event.type === "submission.possible-defect" || (event.repeat ?? 0) >= 2; }

/** The loop a submission key belongs to (`loop:<name>:<subject>:<generation>`, a rehearsal's under `rehearsal:`). */
export function loopOfKey(key: string | undefined): string | undefined {
  if (key === undefined) return undefined;
  const bare = key.startsWith(HUB_REHEARSAL_KEY_PREFIX) ? key.slice(HUB_REHEARSAL_KEY_PREFIX.length) : key;
  return /^loop:([A-Za-z0-9][A-Za-z0-9._-]{0,63}):/.exec(bare)?.[1];
}

/** Does `event` belong to `scope`? A hub-wide event (capacity) belongs only to the whole hub. */
export function inScope(event: HubEvent, scope: HubEventScope): boolean {
  if (scope.all === true) return true;
  if (event.loop !== undefined && scope.loops.includes(event.loop)) return true;
  return scope.submissions.some((id) => id === event.submissionId || id === event.runId);
}
/** Does `event` end a wait `--until <until>`? */
export function untilMatches(event: HubEvent, until: HubWaitUntil): boolean {
  if (until === "moves") return true;
  if (event.severity === "attention") return true;
  return until === "done" && DONE_TYPES.has(event.type);
}
function inboxMatches(event: HubEvent, done: boolean): boolean { return event.severity === "attention" || (done && DONE_TYPES.has(event.type)); }
/** An attention event that still waits for the operator: neither acknowledged nor resolved. */
export function isOpen(event: HubEvent): boolean { return event.severity === "attention" && event.ackedAt === undefined && event.resolvedAt === undefined; }

/**
 * The commands a blocker names (`graphloom hub resume <s> --answer q1 --text "<answer>"`, ...), a plain `graphloom resume <run>`
 * rewritten to the hub's resume of this submission: the hub resumes its runs. Read for display only; never acted on.
 */
export function blockerCommands(blocker: string, submissionId: string): string[] {
  const found: string[] = [];
  const pattern = /graphloom (?:hub )?resume [^\s;`"'<>]+(?: --[a-z][a-z-]*(?: (?!--)(?:"[^"]*"|[^\s;`"]+))?)*/g;
  for (const match of blocker.matchAll(pattern)) {
    let command = match[0].replace(/[.,:)\]']+$/, "");
    command = command.replace(/^graphloom (?:hub )?resume [^\s]+/, `graphloom hub resume ${submissionId}`);
    if (!found.includes(command)) found.push(command);
  }
  return found.slice(0, 4);
}

/** Most characters of one next command: enough for an approval's approve with its 8 inputs and their patterns, whole. */
const MAX_NEXT_CHARS = 2_000;
function clip(text: string, max: number): string { return text.length > max ? `${text.slice(0, max - 1)}…` : text; }

/**
 * A success's message within 1,500 characters, ending with what the run cost when the run reported it
 * (`observation.cost`, docs/design-run-hub.md §8.3): ` · 1.2M tokens, 3 interventions`. Unknown figures are left out.
 */
export function withCost(message: string, cost: HubRunCost | undefined): string {
  const parts: string[] = [];
  if (cost?.tokens != null) parts.push(`${cost.tokensComplete ? "" : "at least "}${compactTokens(cost.tokens.total)} tokens`);
  if (cost?.interventions != null) parts.push(`${cost.interventions} ${cost.interventions === 1 ? "intervention" : "interventions"}`);
  const suffix = parts.length > 0 ? ` · ${parts.join(", ")}` : "";
  return `${clip(message, 1500 - suffix.length)}${suffix}`;
}
/** `text` within `max` characters, cut at a line boundary (a command on its own line is whole or absent), saying where the rest is. */
function clipAtLine(text: string, max: number, submissionId: string): string {
  if (text.length <= max) return text;
  const marker = `…(clipped; graphloom hub inspect ${submissionId} shows the whole blocker)`;
  const cut = text.lastIndexOf("\n", max - marker.length - 1);
  return cut > 0 ? `${text.slice(0, cut)}\n${marker}` : clip(text, max);
}
/** A word as a POSIX shell reads it: as is when plain, else single-quoted, so a path with spaces or metacharacters is one argument and runs nothing. */
export function shellQuote(word: string): string { return /^[A-Za-z0-9_\/.:@%+=,-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`; }

/** The typed event a submission's change raises, or a move. */
function submissionEvent(item: HubSubmission, previous: Seen | undefined, current: Seen, seeded: boolean, hints: CaptureHints): NewEvent {
  const outcome = submissionOutcome(item);
  const base = {
    kind: item.state, submissionId: item.id, runId: item.runId,
    ...(loopOfKey(item.key) !== undefined ? { loop: loopOfKey(item.key)! } : {}),
    ...(item.subject !== undefined ? { subject: item.subject } : {}),
    ...(item.input.rehearsal !== undefined ? { rehearsal: true as const } : {}),
    ...(item.observation !== undefined ? { controllerRevision: item.observation.stateRevision } : {}),
  };
  const line = `${item.id} · ${item.runId} · ${item.state}`;
  const moved: NewEvent = { ...base, type: "submission.moved", severity: "info", message: clip(`${line}${item.eligibleAt ? `; eligible ${item.eligibleAt}` : ""}${item.blocker ? `; ${item.blocker}` : ""}`, 1500) };
  const changed = previous === undefined || previous.state !== item.state || (item.state === "blocked" && previous.blocker !== current.blocker);
  if (!seeded || !changed) return moved;
  const inspect = `graphloom hub inspect ${item.id}`;
  if (item.state === "blocked" && item.observation?.continuation?.kind === "operator" && item.observation.continuation.cause === "plugin-defect") {
    // A final stop the controller classes as the plugin's defect: nothing the operator resumes with changes it until the plugin does.
    // The next commands: read the stop, then, once a fixed plugin version is installed, resume onto it; else cancel it.
    return { ...base, type: "submission.plugin-defect", severity: "attention",
      message: clipAtLine(`${line}: plugin defect: the graph acted outside what its plugin declares, the stop is final, and a resume stops the same way until the plugin is fixed${item.blocker ? `: ${item.blocker}` : ""}`, 3000, item.id),
      next: [inspect, `graphloom hub logs ${item.id}`, `graphloom hub resume ${item.id} --update-plugin`, `graphloom hub cancel ${item.id}`] };
  }
  if (item.state === "blocked" && item.observation?.continuation?.kind === "operator" && item.observation.continuation.cause === "possible-defect") {
    // A stop that names no decision (no approval, no question, no resource only the operator controls), or a loop: triage it as a bug first
    // (docs/design-run-hub.md §8.1). Not a question to answer: an answer or a bare resume routes the bug around instead of fixing it.
    return { ...base, type: "submission.possible-defect", severity: "attention",
      message: clipAtLine(`${line}: possible defect: the stop names no decision for the operator (no declared approval, no question to answer, no resource only the operator controls), or repeats a blocker already answered; triage it as a bug before answering or resuming${item.blocker ? `: ${item.blocker}` : ""}`, 3000, item.id),
      next: [inspect, `graphloom inspect ${item.runId}`, `graphloom hub logs ${item.id}`, `graphloom hub cancel ${item.id}`] };
  }
  if (item.state === "blocked") {
    // The run's pending approvals, as data: their commands are built from the declarations, never cut from the blocker's text.
    const approvals = item.observation?.approvals ?? [];
    const declared = approvals.flatMap((a) => { const c = approvalCommands(`graphloom hub resume ${item.id}`, a); return [c.approve, c.decline]; });
    const named = new Set(approvals.map((a) => a.id));
    const commands = blockerCommands(item.blocker ?? "", item.id).filter((c) => !named.has(/ --(?:approve|decline) ([a-z][a-z0-9-]*)/.exec(c)?.[1] ?? ""));
    const all = [...declared, ...commands];
    const repeat = current.blocker !== undefined ? current.blocks?.[current.blocker] : undefined;
    return { ...base, type: "submission.blocked", severity: "attention", message: clipAtLine(`${line}: waiting for the operator${repeat !== undefined && repeat >= 2 ? ` (${repeatedBlockText(repeat)})` : ""}${item.blocker ? `: ${item.blocker}` : ""}`, 3000, item.id),
      next: [inspect, ...(all.length > 0 ? all : [`graphloom hub logs ${item.id}`, `graphloom hub resume ${item.id}`])],
      ...(repeat !== undefined && repeat >= 2 ? { repeat } : {}),
      ...(approvals.length > 0 ? { approvals } : {}) };
  }
  if (item.state === "succeeded") {
    // A success its graph says leaves nothing to deliver (`StopSpec.nothingToDeliver`), and issue-fix's `skipped` of old.
    if (outcome?.label === "skipped" || outcome?.nothingToDeliver === true) {
      return { ...base, type: "submission.succeeded", severity: "info", outcome: outcome.label, message: withCost(`${line} (${outcome.label}): ${outcome.summary}${outcome.label === "skipped" ? "" : "; nothing to deliver"}`, item.observation?.cost), next: [inspect, `graphloom hub archive ${item.id}`] };
    }
    const repository = item.input.rehearsal === undefined && hints.repository?.(item) !== false;
    const branch = `graphloom/${item.runId}`;
    // Nothing to deliver (a graph with no repository, a rehearsal): news, not a call for the operator.
    if (!repository) {
      return { ...base, type: "submission.succeeded", severity: "info", ...(outcome !== undefined ? { outcome: outcome.label } : {}),
        message: withCost(`${line}${outcome !== undefined ? ` (${outcome.label}): ${outcome.summary}` : ""}; nothing to deliver`, item.observation?.cost), next: [inspect, `graphloom hub archive ${item.id}`] };
    }
    // What the run reported as delivered (`StopSpec.delivery`) is named as is; the run's own worktree branch only when it reported none.
    const delivery = outcome?.delivery;
    if (delivery !== undefined) {
      const repo = shellQuote(item.input.repoPath);
      return { ...base, type: "submission.succeeded", severity: "attention", outcome: outcome!.label,
        message: withCost(`${line} (${outcome!.label}): ${outcome!.summary}; delivered branch ${delivery.branch} at ${delivery.commit} of ${item.input.repoPath}${delivery.url !== undefined ? `; published: ${delivery.url}${delivery.number !== undefined ? ` (#${delivery.number})` : ""}` : ""}${delivery.bodyArtifact !== undefined ? `; report: ${delivery.bodyArtifact}` : ""}`, item.observation?.cost),
        next: [`graphloom inspect ${item.runId}`, `git -C ${repo} log --oneline ${item.observation?.runBase ?? item.input.baseCommit}..${shellQuote(delivery.branch)}`, `git -C ${repo} show --stat ${shellQuote(delivery.commit)}`, `graphloom hub archive ${item.id}`] };
    }
    return { ...base, type: "submission.succeeded", severity: "attention", ...(outcome !== undefined ? { outcome: outcome.label } : {}),
      message: withCost(`${line}${outcome !== undefined ? ` (${outcome.label}): ${outcome.summary}` : ""}; deliver branch ${branch} of ${item.input.repoPath}`, item.observation?.cost),
      next: [`graphloom inspect ${item.runId}`, `git -C ${shellQuote(item.input.repoPath)} log --oneline ${item.observation?.runBase ?? item.input.baseCommit}..${branch}`, `graphloom hub archive ${item.id}`] };
  }
  if (item.state === "failed" || item.state === "canceled") {
    return { ...base, type: `submission.${item.state}`, severity: "attention", message: clip(`${line}${item.blocker ? `: ${item.blocker}` : ""}`, 1500),
      next: [inspect, `graphloom hub logs ${item.id}`, `graphloom hub archive ${item.id}`] };
  }
  return moved;
}

/**
 * The hub's sequenced event history (docs/design-run-hub.md §8.1), independent from scheduling durability and authority: what
 * changed, how much it asks of the operator, and the commands that answer it. Waits resolve as events are appended.
 */
export class HubEvents {
  private serial: Promise<unknown> = Promise.resolve();
  private readonly waiters = new Set<() => void>();
  private constructor(private file: string | undefined, private state: State, private readonly now: () => number) {}
  get hubId(): string { return this.state.hubId; }
  static volatile(hubId: string, now: () => number = Date.now): HubEvents {
    // A new high watermark makes previous durable cursors request a fresh snapshot.
    const sequence = now();
    return new HubEvents(undefined, { version: 2, hubId, sequence, floor: sequence, seeded: false, marks: {}, seen: {}, loops: {}, events: [] }, now);
  }
  static async open(directory: string, hubId: string, now: () => number = Date.now): Promise<HubEvents> {
    const file = path.join(directory, "events.json");
    let state: State;
    try {
      state = upgrade(JSON.parse(await boundedText(file, MAX_FILE_BYTES)) as Record<string, unknown>, hubId);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      state = { version: 2, hubId, sequence: 0, floor: 0, seeded: false, marks: {}, seen: {}, loops: {}, events: [] };
    }
    return new HubEvents(file, state, now);
  }

  /** Records what changed in the hub's status since the last capture. */
  capture(status: HubStatus, hints: CaptureHints = {}): Promise<void> {
    return this.change((copy, add) => {
      const marks: Record<string, string> = {};
      const seen: Record<string, Seen> = {};
      marks.hub = stableHash({ limit: status.maxConcurrentRuns, occupied: status.occupiedSlots, fault: status.fault });
      if (marks.hub !== copy.marks.hub) add({ kind: "capacity", type: "hub.capacity", severity: "info", message: `Hub occupied ${status.occupiedSlots}/${status.maxConcurrentRuns}${status.fault ? `; ${status.fault}` : ""}` });
      const wasHigh = copy.storageHigh === true;
      if (status.storage !== undefined && status.storage.usedPercent >= STORAGE_HIGH_PERCENT && !wasHigh) {
        // A condition of now, not old news: raised on the first capture too.
        copy.storageHigh = true;
        const oldest = status.submissions.filter((item) => ["succeeded", "failed", "canceled"].includes(item.state) && !item.launch).sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt))[0];
        add({ kind: "storage", type: "hub.storage-high", severity: "attention", message: clip(`Hub ${storageText(status.storage)}. At 100% the hub refuses new submissions, a loop's too: archive finished submissions`, 1500),
          next: ["graphloom hub status", "graphloom hub list", ...(oldest !== undefined ? [`graphloom hub archive ${oldest.id}`] : [])] });
      } else if (wasHigh && status.storage !== undefined && status.storage.usedPercent < STORAGE_CLEAR_PERCENT) delete copy.storageHigh;
      for (const item of status.submissions) {
        const previous = copy.seen[item.id];
        const memory = item.lastLaunchMemory;
        const current: Seen = { state: item.state, ...(item.state === "blocked" ? { blocker: stableHash(item.blocker ?? "") } : {}), ...((memory?.oomKills ?? 0) > 0 ? { oom: memory!.launchId } : previous?.oom !== undefined ? { oom: previous.oom } : {}) };
        // A launch held for low disk (docs/design-run-hub.md §6.4): one attention event when the hold begins, none while it lasts.
        if (item.state === "queued" && item.diskHold !== undefined) current.disk = item.diskHold.since;
        // A block (docs/design-run-hub.md §8.1): continuous time in `blocked` on one blocker text. A resume or a new blocker text
        // starts another block; how many blocks carried each blocker text is kept so a repeat is known.
        const history = { ...previous?.blocks };
        if (item.state === "blocked") {
          const hash = current.blocker!;
          // A new launch (`generation`) between two captures is a resume even when the blocker text came back the same.
          const fresh = previous?.state !== "blocked" || previous.blocker !== hash || (previous.generation !== undefined && previous.generation !== item.generation);
          if (fresh || (history[hash] ?? 0) === 0) { const count = (history[hash] ?? 0) + 1; delete history[hash]; history[hash] = count; }
          current.generation = item.generation;
          // A block first seen now began now; one the hub finds on its first sight of the submission began when it last updated.
          current.blockedSince = fresh ? (previous === undefined ? item.updatedAt : new Date(this.now()).toISOString()) : previous.blockedSince ?? item.updatedAt;
          if (!fresh && previous.long === true) current.long = true;
        }
        const kept = Object.entries(history).slice(-MAX_BLOCKERS);
        if (kept.length > 0) current.blocks = Object.fromEntries(kept);
        seen[item.id] = current;
        const longMs = hints.longBlockedMs ?? 0;
        if (copy.seeded && longMs > 0 && current.blockedSince !== undefined && current.long !== true && this.now() - Date.parse(current.blockedSince) >= longMs) {
          // Once per block: `long` is kept with the log's seen-state, so a restart does not raise it twice.
          current.long = true;
          const repeat = current.blocks?.[current.blocker!];
          add({ kind: "long-blocked", type: "submission.long-blocked", severity: "attention", submissionId: item.id, runId: item.runId,
            ...(loopOfKey(item.key) !== undefined ? { loop: loopOfKey(item.key)! } : {}), ...(item.subject !== undefined ? { subject: item.subject } : {}),
            blockedSince: current.blockedSince, ...(repeat !== undefined && repeat >= 2 ? { repeat } : {}),
            message: clipAtLine(`${item.id} · ${item.runId} · blocked for ${formatDuration(this.now() - Date.parse(current.blockedSince))} (since ${current.blockedSince})${repeat !== undefined && repeat >= 2 ? `, ${repeatedBlockText(repeat)}` : ""}${item.blocker ? `: ${item.blocker}` : ""}`, 3000, item.id),
            next: [`graphloom hub inspect ${item.id}`, `graphloom hub logs ${item.id}`] });
        }
        if (copy.seeded && current.oom !== undefined && current.oom !== previous?.oom) {
          // Attention only when the submission is blocked (the operator resumes it); otherwise the hub retries the launch by itself
          // (`waiting`), or the submission's own end raises attention: nothing waits for the operator.
          add({ kind: "memory-killed", type: "submission.memory-killed", severity: item.state === "blocked" ? "attention" : "info", submissionId: item.id, runId: item.runId,
            ...(loopOfKey(item.key) !== undefined ? { loop: loopOfKey(item.key)! } : {}), ...(item.subject !== undefined ? { subject: item.subject } : {}),
            message: clip(`${item.id} · ${item.runId} · launch ${current.oom} was killed for memory; the submission is ${item.state}${item.blocker ? `: ${item.blocker}` : ""}`, 1500),
            next: [`graphloom hub inspect ${item.id}`, `graphloom hub status`, ...(item.state === "blocked" ? [`graphloom hub resume ${item.id}`] : [])] });
        }
        const summary = { state: item.state, desired: item.desiredAction, progress: item.progressRevision, controllerRevision: item.observation?.stateRevision, blocker: item.blocker, eligibleAt: item.eligibleAt, generation: item.generation };
        marks[item.id] = stableHash(summary);
        if (marks[item.id] === copy.marks[item.id]) continue;
        if (copy.seeded && current.disk !== undefined && current.disk !== previous?.disk) {
          add({ kind: "disk-low", type: "submission.disk-low", severity: "attention", submissionId: item.id, runId: item.runId,
            ...(loopOfKey(item.key) !== undefined ? { loop: loopOfKey(item.key)! } : {}), ...(item.subject !== undefined ? { subject: item.subject } : {}),
            message: clip(`${item.id} · ${item.runId} · launch held: ${item.blocker ?? "free disk is below minFreeDiskGiB"}`, 1500),
            next: [`graphloom hub status`, `graphloom hub doctor`, `graphloom hub inspect ${item.id}`] });
          continue;
        }
        add(submissionEvent(item, previous, current, copy.seeded, hints));
      }
      copy.marks = marks;
      copy.seen = seen;
      const wasSeeded = copy.seeded;
      copy.seeded = true;
      return !wasSeeded || wasHigh !== (copy.storageHigh === true);
    });
  }

  /** Each currently blocked submission's block by submission id, as the seen-state keeps it (`hub list`, `hub inspect`). */
  blockMarks(): Record<string, HubBlockMark> {
    const marks: Record<string, HubBlockMark> = {};
    for (const [id, seen] of Object.entries(this.state.seen)) {
      if (seen.state !== "blocked" || seen.blockedSince === undefined) continue;
      const occurrences = seen.blocks?.[seen.blocker!] ?? 1;
      marks[id] = { since: seen.blockedSince, occurrences, ...(occurrences >= 2 ? { repeated: true as const } : {}), ...(seen.long === true ? { longBlocked: true as const } : {}) };
    }
    return marks;
  }

  /** Records an event the hub observed elsewhere (a loop's tick, a release). */
  record(event: NewEvent): Promise<HubEvent | undefined> {
    let recorded: HubEvent | undefined;
    return this.change((_copy, add) => { recorded = add(event); return false; }).then(() => recorded);
  }

  /**
   * A loop tick's or release's events, raised only when the loop's condition changes: a loop blocked again for the same reason, or
   * still held by the same run, raises nothing new.
   */
  loopMark(loop: string, kind: "blocked" | "held" | "subjects", mark: string | undefined, event?: NewEvent): Promise<HubEvent | undefined> {
    let recorded: HubEvent | undefined;
    return this.change((copy, add) => {
      const marks = { ...copy.loops[loop] };
      const same = marks[kind] === mark;
      if (mark === undefined) delete marks[kind]; else marks[kind] = mark;
      if (Object.keys(marks).length > 0) copy.loops[loop] = marks; else delete copy.loops[loop];
      if (!same && mark !== undefined && event !== undefined) recorded = add(event);
      return !same;
    }).then(() => recorded);
  }

  /**
   * What a loop's hook reported in one complete answer (docs/design-run-hub.md §8.1): an event for each id not raised yet. The id is
   * remembered in the same durable write as its event, so neither is ever there without the other.
   */
  loopNotices(loop: string, reported: readonly LoopNotice[]): Promise<void> {
    return this.change((copy, add) => {
      const marks = { ...copy.loops[loop] };
      const old = marks.notices ?? [];
      const now = this.now();
      const ids = new Set(reported.map((notice) => notice.id));
      const kept = old.flatMap((mark) => ids.has(mark.id) ? [{ id: mark.id }]
        : mark.missingSince === undefined ? [{ id: mark.id, missingSince: new Date(now).toISOString() }]
          : now - Date.parse(mark.missingSince) >= LOOP_NOTICE_GONE_MS ? [] : [mark]);
      const room = Math.min(LOOP_NOTICES_KEPT, HUB_NOTICES_KEPT - Object.entries(copy.loops).reduce((sum, [name, other]) => sum + (name === loop ? 0 : other.notices?.length ?? 0), 0));
      for (const notice of reported) {
        if (kept.length >= room || kept.some((mark) => mark.id === notice.id)) continue;
        kept.push({ id: notice.id });
        const event = add({ type: "loop.notice", severity: "attention", loop, notice: notice.id, message: `loop ${loop}: ${notice.text}` });
        event.next = [`graphloom hub inbox --ack ${event.id}`];
      }
      if (JSON.stringify(kept) === JSON.stringify(old)) return false;
      if (kept.length > 0) marks.notices = kept; else delete marks.notices;
      if (Object.keys(marks).length > 0) copy.loops[loop] = marks; else delete copy.loops[loop];
      return true;
    });
  }

  /** The operator's (or a tick's) release of a loop's hold: the hold mark cleared and `event` recorded in one write, so the hold's event is resolved by it. */
  release(loop: string, event: NewEvent): Promise<HubEvent | undefined> {
    let recorded: HubEvent | undefined;
    return this.change((copy, add) => {
      const marks = { ...copy.loops[loop] };
      delete marks.held;
      if (Object.keys(marks).length > 0) copy.loops[loop] = marks; else delete copy.loops[loop];
      recorded = add(event);
      return true;
    }).then(() => recorded);
  }

  /**
   * The hold marks squared with the loops' own durable state (`loops`: each loop's name to whether it is held now, `unknown` for
   * one that could not be read): the mark of a loop that is not held, or no longer exists, is cleared and its open `loop.held`
   * resolved; the notices of a loop that no longer exists are resolved too. A loop that could not be read is left alone.
   */
  reconcileHolds(loops: ReadonlyMap<string, "held" | "free" | "unknown">): Promise<void> {
    return this.change((copy) => {
      let changed = false;
      for (const [loop, marks] of Object.entries(copy.loops)) {
        const now = loops.get(loop);
        if (now === "held" || now === "unknown" || (marks.held === undefined && (now === "free" || marks.notices === undefined))) continue;
        const rest = { ...marks };
        delete rest.held;
        if (now === undefined) delete rest.notices;
        if (Object.keys(rest).length > 0) copy.loops[loop] = rest; else delete copy.loops[loop];
        changed = true;
      }
      return changed;
    });
  }

  /** Acknowledges events by id, or every unacknowledged one in `scope` the inbox shows (a resolved one too). */
  acknowledge(request: { ids: string[] } | { scope: HubEventScope; done: boolean }): Promise<HubAckReply> {
    const reply: HubAckReply = { acknowledged: [], already: [], unknown: [] };
    return this.change((copy) => {
      const at = new Date(this.now()).toISOString();
      if ("ids" in request) {
        for (const id of request.ids) {
          const event = copy.events.find((item) => item.id === id);
          if (event === undefined) reply.unknown.push(id);
          else if (event.ackedAt !== undefined) reply.already.push(id);
          else { event.ackedAt = at; reply.acknowledged.push(id); }
        }
      } else {
        for (const event of copy.events) {
          if (event.ackedAt !== undefined || !inboxMatches(event, request.done) || !inScope(event, request.scope)) continue;
          event.ackedAt = at; reply.acknowledged.push(event.id);
        }
      }
      return reply.acknowledged.length > 0;
    }).then(() => reply);
  }

  read(since?: number, submissionId?: string): HubEventPage {
    const cursor = this.state.sequence;
    if (since !== undefined && (!Number.isSafeInteger(since) || since < 0)) throw new Error("event cursor must be a nonnegative integer");
    const gap = since !== undefined && (since > cursor || since < this.state.floor);
    return { cursor, gap, events: since === undefined || gap ? [] : this.state.events.filter((event) => event.sequence > since && (!submissionId || event.submissionId === submissionId || !event.submissionId)) };
  }

  /**
   * Every retained unacknowledged attention event in scope (and, with `done`, a submission's end that is info: a skip), oldest
   * first: at most what retention keeps. A resolved one only with `resolved`; otherwise counted in `resolvedHidden`.
   */
  inbox(scope: HubEventScope, done: boolean, resolved = false): HubInboxReply {
    const unacknowledged = this.state.events.filter((event) => event.ackedAt === undefined && inboxMatches(event, done) && inScope(event, scope));
    const events = resolved ? unacknowledged : unacknowledged.filter((event) => event.resolvedAt === undefined);
    const hidden = unacknowledged.length - events.length;
    return { hubId: this.state.hubId, cursor: this.state.sequence, events, ...(hidden > 0 ? { resolvedHidden: hidden } : {}) };
  }

  /** The retained events, oldest first, and the floor: every event above it is retained (the digest reads them; never mutate them). */
  history(): { events: readonly HubEvent[]; floor: number } { return { events: this.state.events, floor: this.state.floor }; }

  /** The matching events after `since` now, without waiting. */
  poll(request: { since?: number; hubId?: string; scope: HubEventScope; until: HubWaitUntil }): HubWaitReply {
    const cursor = this.state.sequence;
    const hubChanged = request.hubId !== undefined && request.hubId !== this.state.hubId;
    const since = request.since === undefined || hubChanged ? cursor : request.since;
    if (!Number.isSafeInteger(since) || since < 0) throw new Error("event cursor must be a nonnegative integer");
    // A cursor ahead of this history (an event file that was lost) or behind what retention kept: what is retained is returned, marked.
    const gap = since > cursor || since < this.state.floor;
    const from = since > cursor ? 0 : since;
    // A resolved event is never handed out: the condition it reported has already ended.
    const matching = this.state.events.filter((event) => event.sequence > from && event.resolvedAt === undefined && inScope(event, request.scope) && untilMatches(event, request.until));
    const events = matching.slice(0, REPLY_EVENTS);
    return { hubId: this.state.hubId, cursor: events.length < matching.length ? events.at(-1)!.sequence : cursor, gap, ...(hubChanged ? { hubChanged: true as const } : {}), timedOut: false, events };
  }

  /** Resolves with the first matching events after `since`, or with none when `timeoutMs` passes or `signal` aborts. Never polls. */
  async wait(request: { since?: number; hubId?: string; scope: HubEventScope; until: HubWaitUntil }, timeoutMs: number, signal?: AbortSignal): Promise<HubWaitReply> {
    const first = this.poll(request);
    if (first.events.length > 0 || signal?.aborted) return first;
    // Later checks start from where the first one stopped: nothing between is lost, and the hub change is reported once.
    const next = { ...request, since: first.cursor, hubId: this.state.hubId };
    return new Promise<HubWaitReply>((resolve) => {
      const finish = (reply: HubWaitReply) => { clearTimeout(timer); this.waiters.delete(check); signal?.removeEventListener("abort", stop); resolve(reply); };
      const merge = (reply: HubWaitReply): HubWaitReply => ({ ...reply, gap: reply.gap || first.gap, ...(first.hubChanged ? { hubChanged: true as const } : {}) });
      const check = () => { const reply = this.poll(next); if (reply.events.length > 0) finish(merge(reply)); };
      const stop = () => finish(merge({ ...this.poll(next), timedOut: true }));
      const timer = setTimeout(stop, Math.max(0, timeoutMs));
      timer.unref?.();
      signal?.addEventListener("abort", stop, { once: true });
      this.waiters.add(check);
    });
  }

  /** Applies `edit` to a copy, persists it when it changed, then wakes the waiters. `edit` returns true for a change that added no event. */
  private change(edit: (copy: State, add: (event: NewEvent) => HubEvent) => boolean): Promise<void> {
    const next = this.serial.then(async () => {
      const copy = structuredClone(this.state);
      const added: HubEvent[] = [];
      const add = (event: NewEvent): HubEvent => {
        const sequence = ++copy.sequence;
        const full: HubEvent = { ...event, id: `e${sequence}`, sequence, at: new Date(this.now()).toISOString(), kind: event.kind ?? event.type, next: (event.next ?? []).map((item) => clip(item, MAX_NEXT_CHARS)).slice(0, 6) };
        copy.events.push(full); added.push(full);
        return full;
      };
      const other = edit(copy, add);
      // Each change looks again at what the open conditions report, so a resolution is recorded in the same durable write.
      const resolved = resolveEnded(copy, added, new Date(this.now()).toISOString());
      if (added.length === 0 && !other && resolved === 0) return;
      retain(copy, this.now());
      if (this.file !== undefined) await writePrivateJsonOrText(this.file, JSON.stringify(copy));
      this.state = copy;
      for (const waiter of [...this.waiters]) waiter();
    });
    this.serial = next.catch(() => undefined);
    return next;
  }
}

/** Which condition an attention event reports: a later event of the same condition takes its place. */
function conditionOf(event: HubEvent): string | undefined {
  if (!CONDITION_TYPES.has(event.type)) return undefined;
  if (event.type === "hub.storage-high") return event.type;
  if (event.type.startsWith("loop.")) return event.loop === undefined ? undefined : `${event.type}\n${event.loop}${event.notice !== undefined ? `\n${event.notice}` : ""}`;
  if (event.submissionId === undefined) return undefined;
  const kind = event.type === "submission.memory-killed" ? "memory" : event.type === "submission.disk-low" ? "disk" : event.type === "submission.long-blocked" ? "long" : "blocked";
  return `${kind}\n${event.submissionId}`;
}

/**
 * Marks resolved every open condition event whose condition has ended (docs/design-run-hub.md §8.1), and returns how many:
 *
 * - `submission.blocked`, `.plugin-defect`, `.possible-defect` and a `.memory-killed` raised while blocked: the submission is no longer blocked
 *   (resumed, canceled, ended) or is archived;
 * - `submission.long-blocked`: the block it reports ended (the submission left `blocked`, or blocked on another blocker);
 * - `submission.disk-low`: the submission's launch is no longer held for disk, or it is archived;
 * - `loop.held`, `loop.blocked`, `loop.subject-blocked`: the loop's mark for it is cleared (a release, a tick that is not
 *   blocked, no subject blocked any more);
 * - `loop.notice`: the loop's hook no longer reports it (`LOOP_NOTICE_GONE_MS`), or the loop is gone;
 * - `hub.storage-high`: the hub's storage fell below the clearing mark;
 * - any of them: a later event of the same condition took its place (a new blocker, another hold, another set of subjects).
 *
 * Read from the state kept with the log (each submission's last seen state, each loop's marks), so it is restart-safe and also
 * resolves what an older hub left open. A submission's condition is read only once the history is seeded.
 */
function resolveEnded(state: State, added: readonly HubEvent[], at: string): number {
  const latest = new Map<string, HubEvent>();
  for (const event of state.events) { const condition = conditionOf(event); if (condition !== undefined) latest.set(condition, event); }
  let count = 0;
  for (const event of state.events) {
    if (event.severity !== "attention" || event.resolvedAt !== undefined) continue;
    const condition = conditionOf(event);
    if (condition === undefined) continue;
    const newer = latest.get(condition);
    let reason: string | undefined;
    let by: string | undefined;
    if (newer !== undefined && newer.sequence > event.sequence) { reason = `superseded by ${newer.id}`; by = newer.id; }
    else if (event.type === "hub.storage-high") { if (state.storageHigh !== true) reason = `the hub's storage is below ${STORAGE_CLEAR_PERCENT}%`; }
    else if (event.type.startsWith("loop.")) {
      const marks = state.loops[event.loop!];
      if (event.type === "loop.held" && marks?.held === undefined) reason = `loop ${event.loop} is no longer held`;
      else if (event.type === "loop.blocked" && marks?.blocked === undefined) reason = `loop ${event.loop}'s ticks are no longer blocked`;
      else if (event.type === "loop.subject-blocked" && marks?.subjects === undefined) reason = `no subject of loop ${event.loop} is blocked`;
      else if (event.type === "loop.notice" && marks?.notices?.some((mark) => mark.id === event.notice) !== true) reason = `loop ${event.loop} no longer reports it`;
      if (reason !== undefined && event.type !== "loop.notice") by = added.filter((item) => item.loop === event.loop && item.id !== event.id).at(-1)?.id;
    } else if (state.seeded) {
      const seen = state.seen[event.submissionId!];
      if (seen === undefined) reason = `submission ${event.submissionId} was archived`;
      else if (event.type === "submission.disk-low") { if (seen.disk === undefined) reason = `the launch of ${event.submissionId} is no longer held for disk (${seen.state})`; }
      else if (seen.state !== "blocked") reason = `submission ${event.submissionId} is ${seen.state}`;
      else if (event.type === "submission.long-blocked" && seen.blockedSince !== event.blockedSince) reason = `the block of ${event.submissionId} that was long ended`;
      if (reason !== undefined) by = added.filter((item) => item.submissionId === event.submissionId && item.id !== event.id).at(-1)?.id;
    }
    if (reason === undefined) continue;
    event.resolvedAt = at;
    event.resolvedReason = reason;
    if (by !== undefined) event.resolvedBy = by;
    count++;
  }
  return count;
}

/** Keeps every open attention event within the window (at most `HUB_ATTENTION_KEPT`) and the newest others; raises the floor past what it drops. */
function retain(state: State, now: number): void {
  const protectedIds = new Set(state.events.filter((event) => isOpen(event) && now - Date.parse(event.at) < HUB_ATTENTION_WINDOW_MS).slice(-HUB_ATTENTION_KEPT).map((event) => event.id));
  const others = state.events.filter((event) => !protectedIds.has(event.id)).slice(-HUB_EVENTS_KEPT);
  const kept = new Set([...protectedIds, ...others.map((event) => event.id)]);
  for (const event of state.events) if (!kept.has(event.id)) state.floor = Math.max(state.floor, event.sequence);
  state.events = state.events.filter((event) => kept.has(event.id));
}

/** A stored history, version 1 (moves only) read as version 2: its events are moves, and the next capture records states without raising them. */
function upgrade(raw: Record<string, unknown>, hubId: string): State {
  const fail = () => { throw new Error("invalid monitoring event history"); };
  if (raw.hubId !== hubId || !Number.isSafeInteger(raw.sequence) || !Array.isArray(raw.events) || !raw.marks || typeof raw.marks !== "object") fail();
  const events = raw.events as Array<Partial<HubEvent> & { sequence: number; at: string; kind: string; message: string }>;
  if (raw.version === 1) {
    if (events.length > 512) fail();
    return {
      version: 2, hubId, sequence: raw.sequence as number, floor: Math.max(0, (events[0]?.sequence ?? (raw.sequence as number) + 1) - 1), seeded: false,
      marks: raw.marks as Record<string, string>, seen: {}, loops: {},
      events: events.map((event) => ({ ...event, id: `e${event.sequence}`, type: event.kind === "capacity" ? "hub.capacity" : "submission.moved", severity: "info", next: [] })),
    };
  }
  if (raw.version !== 2 || events.length > HUB_EVENTS_KEPT + HUB_ATTENTION_KEPT || !Number.isSafeInteger(raw.floor) || typeof raw.seeded !== "boolean" || !raw.seen || typeof raw.seen !== "object" || !raw.loops || typeof raw.loops !== "object") fail();
  if (events.some((event) => typeof event.id !== "string" || !HUB_EVENT_TYPES.includes(event.type as HubEventType) || (event.severity !== "attention" && event.severity !== "info") || !Array.isArray(event.next))) fail();
  return raw as unknown as State;
}
