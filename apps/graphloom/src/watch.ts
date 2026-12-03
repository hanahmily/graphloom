// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * `graphloom watch` (docs/design-agent-skills.md §2.1): the watching an agent
 * used to do by hand, made deterministic, so a model is woken only when there
 * is something to say. It reuses the wait --until progress machinery (the mark
 * in `<dir>/cursor`, progress.ts) and keeps its own bookkeeping (when it last
 * reported, when evidence last grew, which conditions it already raised) in
 * `<dir>/snapshot.json`, so nothing is reported twice across invocations.
 * Three kinds of report: `move` (important moves, batched over a window),
 * `heartbeat` (quiet for a while) and `attention` (a stop, a human is needed, a
 * stall, a budget over 80%, a repeated failure, a dead controller). Every rule
 * reads generic controller state; nothing here knows a plugin notion.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, mkdir, open, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { statusWithOutcome } from "@graphloom/sdk";
import { isClaimStale, loadRunState, readOwnerClaim, resolveStateDir, type DurableRunState } from "@graphloom/controller";
import { BUDGET_THRESHOLD, decodeCursor, encodeCursor, markOf, progressSince, progressSummary, type ProgressEvent, type ProgressSummary } from "./progress.js";
import { formatDuration, recordedVisits, runStats } from "./stats.js";
import { installRoot } from "./version.js";

export type WatchKind = "move" | "heartbeat" | "attention";

/** Moves seen within this window of the first one are one report. */
export const MOVE_BATCH_MS = 60_000;
export const DEFAULT_HEARTBEAT_MS = 15 * 60_000;
/** No new evidence for this long while running (and not in a quota wait) is a stall. */
export const STALL_MS = 45 * 60_000;
export const NOTIFY_TIMEOUT_MS = 60_000;
const MESSAGE_BYTES = 1_000;
const BLOCKER_CHARS = 450;

export const RELAY_LINE = "Relay this to the user in one or two lines. Make no tool calls.";
export const ATTENTION_LINE = "Report this to the user and ask what to do next. Do not resume, fix, or answer the run's questions.";

export interface WatchReport {
  kind: WatchKind;
  at: string;
  runId: string;
  status: string;
  stage: string;
  attempt: number;
  /** What `--notify` gets on stdin and what is printed. */
  message: string;
}

/** What the watch remembers between invocations. Its fields are not an interface. */
interface WatchSnapshot {
  v: 1;
  run: string;
  /** Times are epoch milliseconds of the watcher's clock. */
  startedAt: number;
  lastReportAt: number;
  evidenceCount: number;
  lastEvidenceAt: number;
  /** Moves seen and not yet reported; `at` is when the first was seen. */
  pending?: { at: number; lines: string[] };
  quotaUntil?: string;
  /** Receipts already counted as invalidated. */
  invSeen: string[];
  /**
   * Per stage, the requirements its latest invalidation named, how many times in a row, and why the controller's
   * records say it happened. An invalidation after a re-entry sent the run back is rework, not counted.
   */
  failures: Record<string, { sig: string; count: number; why?: string }>;
  /** Attention conditions that held at the last look; one is reported when it begins to hold. */
  active: string[];
  /** Each metered budget's use when something was last reported. */
  usedAtReport: Record<string, number>;
}

/** Where watches keep their files: each run's in its own subdirectory (`defaultWatchDir`). */
export const DEFAULT_WATCH_DIR = ".graphloom-watch";

/** A watch directory that holds another run's watch: the watch refuses rather than mix two runs' reports. */
export class WatchDirRefusal extends Error {
  constructor(message: string, readonly dir: string) {
    super(message);
    this.name = "WatchDirRefusal";
  }
}

export interface WatchOptions {
  stateRoot?: string;
  /** Holds `cursor`, `snapshot.json` and `watch.log`; default `defaultWatchDir` of the run. */
  dir?: string;
  until: "report" | "stop";
  timeoutMs?: number;
  heartbeatMs?: number;
  /** A shell command run for each report with the message on stdin. */
  notify?: string;
  pollMs?: number;
  /** Called for each report as it is raised. */
  onReport?: (report: WatchReport) => void | Promise<void>;
}

export interface WatchDeps {
  now(): number;
  sleep(ms: number): Promise<void>;
}

const realDeps: WatchDeps = { now: () => Date.now(), sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) };

export type WatchOutcome = "report" | "stopped" | "timeout" | "orphaned";

export interface WatchResult {
  runId: string;
  stateDir: string;
  outcome: WatchOutcome;
  reports: WatchReport[];
  summary: ProgressSummary;
}

const oneLine = (text: unknown, max = 200): string => {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
};

const stageOf = (state: DurableRunState): string => `${state.current?.stageId ?? "-"}#${state.current?.attempt ?? 0}`;

/** The trigger of each supervisor episode, in the order the episodes first appear (the open one last). */
function episodeTriggers(state: DurableRunState): Array<{ id: string; trigger: string }> {
  const out: Array<{ id: string; trigger: string }> = [];
  for (const r of state.supervisorEpisodes ?? []) {
    if (out.some((e) => e.id === r.episodeId)) continue;
    const t = r.input?.trigger;
    out.push({ id: r.episodeId, trigger: t !== undefined ? `${t.code}: ${t.message}` : "" });
  }
  const open = state.status === "running" && state.mode === "recovery" ? state.recoveryEpisodeId : undefined;
  if (open !== undefined && !out.some((e) => e.id === open)) {
    const t = state.recoveryTrigger;
    out.push({ id: open, trigger: t !== undefined ? `${t.code}: ${t.message}` : "" });
  }
  return out;
}

type Receipt = DurableRunState["receipts"][number];

/** The generation a receipt was accepted in, as its newest evidence records it; undefined when its evidence says none. */
function acceptedGeneration(state: DurableRunState, r: Receipt): number | undefined {
  const refs = new Set(r.evidenceRefs ?? []);
  let newest: number | undefined;
  for (const e of state.evidence ?? []) {
    if (refs.has(e.ref) && typeof e.generation === "number") newest = Math.max(newest ?? e.generation, e.generation);
  }
  return newest;
}

/**
 * Whether a re-entry (a graph's or the supervisor's `reenter`) sent the run back to the receipt's node, or a node
 * declared before it, after the receipt was accepted. The node then runs again and its accepted evidence is meant
 * to change, so the invalidation that follows is rework, not a failure.
 */
function invalidatedByReentry(state: DurableRunState, r: Receipt): boolean {
  const accepted = acceptedGeneration(state, r);
  if (accepted === undefined) return false;
  const order = (state.definition?.stages ?? []).map((s) => s.id);
  const at = order.indexOf(r.stageId);
  return recordedVisits(state).some((v) => {
    if (v.entered !== "reenter" || v.operation !== "reenter" || v.generation <= accepted) return false;
    const to = order.indexOf(v.stageId);
    return v.stageId === r.stageId || (at >= 0 && to >= 0 && to <= at);
  });
}

/**
 * Why a stage's receipts were invalidated with no re-entry, from what the controller records: a recheck under
 * updated validators keeps each failing requirement's reason in the version history; a resume that found the
 * accepted evidence changed sends the run back with a visit of its own; otherwise the evidence no longer matched.
 */
function invalidationWhy(state: DurableRunState, stageId: string, receipts: Receipt[]): string {
  // Only what happened since the oldest of these receipts was accepted.
  const since = Math.min(...receipts.map((r) => acceptedGeneration(state, r) ?? 0));
  const id = stageId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const marker = new RegExp(`; invalidated (?:from ${id}|${id} off the live path): (.*?)(?=; invalidated |$)`, "s");
  for (const h of [...(state.versionHistory ?? [])].reverse()) {
    if (h.generation < since) break;
    const m = marker.exec(h.reason ?? "");
    if (m !== null) return `the validator no longer passes it: ${m[1]!.trim()}`;
  }
  const latest = [...recordedVisits(state)].reverse().find((v) => v.stageId === stageId);
  if (latest?.operation === "resume" && latest.generation >= since) return "a resume found its accepted evidence changed and sent the run back to it";
  return "its accepted evidence no longer matched the run, with no re-entry since it was accepted";
}

/** The stage that spent most of a budget, where the stats attribute it per stage; undefined when they do not. */
function stageSpendingMost(state: DurableRunState, budget: string): string | undefined {
  if (budget !== "agentInvocations" && budget !== "jobs") return undefined;
  const spent = (s: ReturnType<typeof runStats>["stages"][number]): number => (budget === "jobs" ? s.jobs.total : s.agentInvocations);
  const top = [...runStats(state).stages].sort((a, b) => spent(b) - spent(a))[0];
  return top !== undefined && spent(top) > 0 ? top.stageId : undefined;
}

/** The message as it would be with every body line. */
function untrimmed(kind: WatchKind, state: DurableRunState, body: string[]): string {
  const head = `[graphloom watch] ${kind} · run ${state.runId} · ${state.status} · ${stageOf(state)}`;
  return [head, ...body.flatMap((l) => l.split("\n")), kind === "attention" ? ATTENTION_LINE : RELAY_LINE].join("\n");
}

/** The message: header, body lines, closing instruction; the body gives way when over the size cap. */
function compose(kind: WatchKind, state: DurableRunState, body: string[]): string {
  const head = `[graphloom watch] ${kind} · run ${state.runId} · ${state.status} · ${stageOf(state)}`;
  const tail = kind === "attention" ? ATTENTION_LINE : RELAY_LINE;
  const lines = body.flatMap((l) => l.split("\n"));
  const size = (ls: string[]): number => Buffer.byteLength([head, ...ls, tail].join("\n"));
  let kept = lines;
  while (kept.length > 1 && size(kept) > MESSAGE_BYTES) kept = kept.slice(0, -1);
  if (kept.length < lines.length) kept = [...kept, `… (${lines.length - kept.length} more lines; see graphloom inspect)`];
  return [head, ...kept, tail].join("\n");
}

function budgetText(b: ProgressSummary["budgets"][number]): string {
  return `${b.budget} ${b.used ?? "?"}${b.granted !== undefined ? `/${b.granted}` : ""}${b.percent !== undefined ? ` (${b.percent}%)` : ""}`;
}

/** The progress events that are moves. A stage's receipt is one only when it completes the stage. */
function moveLines(events: ProgressEvent[]): string[] {
  const lines: string[] = [];
  for (const e of events) {
    if (e.kind === "stage_entered") lines.push(`entered stage ${e.stage}, attempt ${e.attempt}${typeof e.entered === "string" ? `, by ${e.entered}` : ""}`);
    else if (e.kind === "node_entered_by_supervisor" || e.kind === "node_settled") lines.push(e.detail);
    else if (e.kind === "receipt_accepted" && e.stageComplete === true) lines.push(`stage ${e.stage} accepted`);
    else if (e.kind === "episode_started" || e.kind === "episode_ended" || e.kind === "run_resumed") lines.push(e.detail);
    else if (e.kind === "quota_pause") lines.push(`quota pause started${typeof e.resetAt === "string" ? `, resets ${e.resetAt}` : ""}`);
    else if (e.kind === "recheck") lines.push(e.detail);
  }
  return lines;
}

/** ` · path a#1 → b#2` (and an open side visit) for a graph that declares edges; nothing for a chain. */
const pathText = (s: ProgressSummary): string =>
  s.path !== undefined ? ` · path ${s.path.join(" → ")}${s.sideVisit !== undefined ? ` · side visit ${s.sideVisit}` : ""}` : "";

const spender = (stage: string | undefined): string => (stage !== undefined ? `spent mostly in stage ${stage}` : "spent across stages");

/** Most urgent first: the run is gone or stopped, a human is needed, then what is wrong while it runs. */
function attentionRank(key: string): number {
  const order = ["orphaned", "stop:", "reconcile:", "repeat-", "stall:", "budget:"];
  const i = order.findIndex((p) => key.startsWith(p));
  return i < 0 ? order.length : i;
}

/** Shortens the longest lines, on character boundaries and ending in "…", until the message fits; a line is cut, never omitted. */
function shrinkToFit(state: DurableRunState, lines: string[]): string[] {
  const out = lines.flatMap((l) => l.split("\n"));
  for (let i = 0; i < 10_000; i++) {
    const excess = Buffer.byteLength(untrimmed("attention", state, out)) - MESSAGE_BYTES;
    if (excess <= 0) break;
    let at = 0;
    for (let j = 1; j < out.length; j++) if (Buffer.byteLength(out[j]!) > Buffer.byteLength(out[at]!)) at = j;
    const chars = Array.from(out[at]!.replace(/…$/, ""));
    let bytes = Buffer.byteLength(chars.join("")) + 3 - Math.max(excess, 8);
    while (chars.length > 1 && Buffer.byteLength(chars.join("")) > bytes) chars.pop();
    out[at] = `${chars.join("")}…`;
  }
  return out;
}

/** Groups conditions, in order, into messages that each fit the size cap without trimming any. */
function packAttention(state: DurableRunState, groups: string[][]): string[][] {
  const packs: string[][] = [];
  const fits = (ls: string[]): boolean => {
    return Buffer.byteLength(untrimmed("attention", state, ls)) <= MESSAGE_BYTES;
  };
  for (const lines of groups) {
    const last = packs[packs.length - 1];
    if (last !== undefined && fits([...last, ...lines])) last.push(...lines);
    else packs.push(fits(lines) ? [...lines] : shrinkToFit(state, lines));
  }
  return packs;
}

interface Evaluation {
  reports: WatchReport[];
  orphaned: boolean;
}

/**
 * One look at the run: which moves, heartbeat and attention conditions are new
 * at `now`. Changes `snap` and returns the mark that includes what it saw.
 * `ownerLost` is a detail when the run is recorded running with no live controller.
 */
export function evaluate(
  state: DurableRunState,
  snap: WatchSnapshot,
  mark: ReturnType<typeof markOf>,
  now: number,
  heartbeatMs: number,
  ownerLost: string | undefined,
): Evaluation & { mark: ReturnType<typeof markOf> } {
  const summary = progressSummary(state);
  const running = state.status === "running";
  const reports: WatchReport[] = [];
  const report = (kind: WatchKind, body: string[]): void => {
    reports.push({ kind, at: new Date(now).toISOString(), runId: state.runId, status: state.status, stage: state.current?.stageId ?? "", attempt: state.current?.attempt ?? 0, message: compose(kind, state, body) });
    snap.lastReportAt = now;
    snap.usedAtReport = Object.fromEntries(summary.budgets.filter((b) => b.used !== undefined).map((b) => [b.budget, b.used!]));
  };

  // Evidence has no timestamp: its growth is observed.
  if (state.evidence.length > snap.evidenceCount) snap.lastEvidenceAt = now;
  snap.evidenceCount = state.evidence.length;

  // Moves.
  const progress = progressSince(mark, state);
  const moves = moveLines(progress.events);
  if (summary.waiting?.kind === "quota") snap.quotaUntil = summary.waiting.until;
  else if (snap.quotaUntil !== undefined) {
    moves.push("quota pause ended");
    delete snap.quotaUntil;
  }
  const quotaEvent = progress.events.find((e) => e.kind === "quota_pause");
  if (quotaEvent !== undefined && typeof quotaEvent.resetAt === "string" && summary.waiting?.kind !== "quota") snap.quotaUntil = quotaEvent.resetAt;
  if (moves.length > 0) snap.pending = { at: snap.pending?.at ?? now, lines: [...(snap.pending?.lines ?? []), ...moves] };

  // Repeated failure: the same stage invalidated again with the same requirements. A receipt invalidated after a
  // re-entry sent the run back to its node (or an earlier one) is the rework the re-entry asked for: not counted.
  const seen = new Set(snap.invSeen);
  const fresh = (state.receipts ?? []).filter((r) => !r.valid && !seen.has(r.id) && !invalidatedByReentry(state, r));
  for (const stageId of new Set(fresh.map((r) => r.stageId))) {
    const sig = [...new Set(fresh.filter((r) => r.stageId === stageId).map((r) => r.requirementId))].sort().join(",");
    const before = snap.failures[stageId];
    snap.failures[stageId] = { sig, count: before?.sig === sig ? before.count + 1 : 1, why: invalidationWhy(state, stageId, fresh.filter((r) => r.stageId === stageId)) };
  }
  snap.invSeen = (state.receipts ?? []).filter((r) => !r.valid).map((r) => r.id);
  // The history outlives a re-acceptance: invalidated, repaired, then invalidated the same way again is a repeat.

  // Attention: conditions that hold now; each is reported when it begins to hold.
  const attention = new Map<string, string[]>();
  if (!running) {
    const reason = state.stopReason ?? "";
    const retry = summary.stopRetryable === undefined ? "" : summary.stopRetryable ? " · retryable" : " · final";
    // A succeeded run with a plugin-defined outcome (a skip, say) names it, so it never reads as delivered work.
    const outcome = state.status === "succeeded" ? state.outcome : undefined;
    const lines = [`stopped: ${statusWithOutcome(state.status, outcome)}${reason !== "" ? ` (${oneLine(reason, 160)})` : ""}${retry}`];
    // A question the stop waits on (core §19) comes before the blocker, so a cut to fit shortens the blocker first.
    const question = summary.openQuestion;
    if (question !== undefined) {
      lines.push(`waiting for the operator's answer to question ${question.id}: "${oneLine(question.text, 300)}"`);
      lines.push(`answer: ${question.answerCommand}`, `or decline: ${question.declineCommand}`);
    }
    if (state.blocker !== undefined && state.blocker.trim() !== "") {
      const b = state.blocker.trim();
      lines.push(`${outcome !== undefined ? "result" : "blocker"}: "${b.length > BLOCKER_CHARS ? `${b.slice(0, BLOCKER_CHARS)}…` : b}"`);
    }
    attention.set(`stop:${state.status}@${state.stateRevision}`, lines);
  }
  if (summary.waiting?.kind === "reconcile") {
    attention.set(`reconcile:${summary.waiting.stage}`, [`waiting for a human: reconcile stage ${summary.waiting.stage} (${summary.waiting.reason})`]);
  }
  if (running && summary.waiting?.kind !== "quota" && now - snap.lastEvidenceAt >= STALL_MS) {
    attention.set(`stall:${snap.lastEvidenceAt}`, [`stalled: no new evidence for ${formatDuration(now - snap.lastEvidenceAt)} (not in a quota wait)`]);
  }
  for (const b of summary.budgets) {
    if (b.percent === undefined || b.used === undefined || b.granted === undefined || b.used / b.granted <= BUDGET_THRESHOLD) continue;
    attention.set(`budget:${b.budget}`, [`budget ${b.budget} at ${b.percent}% (${b.used} of ${b.granted}), ${spender(stageSpendingMost(state, b.budget))}`]);
  }
  for (const [stageId, f] of Object.entries(snap.failures)) {
    if (f.count >= 2) {
      attention.set(`repeat-stage:${stageId}:${f.count}`, [
        `repeated failure: stage ${stageId} invalidated ${f.count} times with the same requirements (${oneLine(f.sig, 120)}), not by a re-entry${f.why !== undefined ? `: ${oneLine(f.why, 300)}` : ""}`,
      ]);
    }
  }
  const eps = episodeTriggers(state);
  const [prev, last] = eps.slice(-2);
  if (prev !== undefined && last !== undefined && last.trigger !== "" && prev.trigger === last.trigger) {
    attention.set(`repeat-episode:${last.id}`, [`repeated failure: supervisor episodes ${prev.id} and ${last.id} had the same trigger (${oneLine(last.trigger, 160)})`]);
  }
  if (ownerLost !== undefined) attention.set("orphaned", [`controller died: the run is recorded as running but ${ownerLost}; graphloom resume takes it over`]);

  const raised = [...attention]
    .filter(([key]) => !snap.active.includes(key))
    .sort(([a], [b]) => attentionRank(a) - attentionRank(b));
  snap.active = [...attention.keys()];

  // Pending moves go out when their window closes, or at once before an attention report.
  if (snap.pending !== undefined && (raised.length > 0 || now - snap.pending.at >= MOVE_BATCH_MS)) {
    report("move", [...snap.pending.lines.map((l) => `- ${l}`), `${summary.stagesComplete}/${summary.stages} stages complete${pathText(summary)}`]);
    delete snap.pending;
  }
  // A condition is never dropped to fit: the ones that do not fit go in a follow-up report.
  for (const lines of packAttention(state, raised.map(([, l]) => l))) report("attention", lines);
  if (reports.length === 0 && running && now - snap.lastReportAt >= heartbeatMs) {
    const spend = summary.budgets.find((b) => b.budget === "agentInvocations");
    const moved = summary.budgets.filter((b) => b.budget !== "agentInvocations" && b.used !== undefined && b.used !== (snap.usedAtReport[b.budget] ?? 0));
    const from = runStats(state).span?.from;
    const started = from !== undefined ? Date.parse(from) : snap.startedAt;
    report("heartbeat", [
      `elapsed ${formatDuration(Math.max(0, now - started))} · ${summary.stagesComplete}/${summary.stages} stages complete${pathText(summary)}`,
      ...(spend !== undefined ? [`agentInvocations ${spend.used ?? "?"}${spend.granted !== undefined ? `/${spend.granted}` : ""}`] : []),
      ...(moved.length > 0 ? [`budgets moved: ${moved.map(budgetText).join(", ")}`] : []),
      `last evidence ${formatDuration(Math.max(0, now - snap.lastEvidenceAt))} ago`,
    ]);
  }
  return { reports, orphaned: ownerLost !== undefined, mark: progress.mark };
}

async function readJson<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function writeAtomic(file: string, text: string): Promise<void> {
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, text, "utf8");
  await rename(tmp, file);
}

/** Runs the notify command for one report. A failure goes to `<dir>/watch.log` and never stops the watch. */
async function notifyReport(command: string, report: WatchReport, dir: string, now: number): Promise<void> {
  const failure = await new Promise<string | undefined>((resolve) => {
    let stderr = "";
    let settled = false;
    const done = (why?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(why);
    };
    const child = spawn("/bin/sh", ["-c", command], {
      env: { ...process.env, GRAPHLOOM_WATCH_KIND: report.kind, GRAPHLOOM_RUN_ID: report.runId, GRAPHLOOM_STATUS: report.status },
      stdio: ["pipe", "ignore", "pipe"],
      detached: true,
    });
    const timer = setTimeout(() => {
      try { process.kill(-child.pid!, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      done(`timed out after ${NOTIFY_TIMEOUT_MS}ms and was killed`);
    }, NOTIFY_TIMEOUT_MS);
    child.stderr!.on("data", (d: Buffer) => { stderr = `${stderr}${d.toString()}`.slice(-400); });
    child.once("error", (err) => done(`failed to start: ${err.message}`));
    child.once("close", (code, signal) => done(code === 0 ? undefined : `exited ${code ?? signal}${stderr.trim() !== "" ? `: ${oneLine(stderr)}` : ""}`));
    child.stdin!.on("error", () => undefined); // a command that ignores stdin
    child.stdin!.end(`${report.message}\n`);
  });
  if (failure !== undefined) await appendFile(path.join(dir, "watch.log"), `${new Date(now).toISOString()} notify (${report.kind}) ${failure}\n`).catch(() => undefined);
}

/**
 * The directory a watch of `runId` keeps its files in when no `--dir` is
 * given: `.graphloom-watch/<runId>`, so a new run's watch never meets an old
 * run's. A watch an earlier version kept in `.graphloom-watch` itself, for
 * this run, carries on there.
 */
export async function defaultWatchDir(runId: string, base: string = DEFAULT_WATCH_DIR): Promise<string> {
  const shared = path.resolve(base);
  const own = path.join(shared, runId.replace(/[^A-Za-z0-9._-]/g, "_"));
  if (existsSync(path.join(own, "snapshot.json")) || existsSync(path.join(own, "cursor"))) return own;
  const legacy = await readJson<WatchSnapshot>(path.join(shared, "snapshot.json")).catch(() => undefined);
  return legacy?.run === runId ? shared : own;
}

/** The run, its watch directory, and what the directory already holds; refuses a directory holding another run's watch. */
export async function openWatch(
  runRef: string,
  options: Pick<WatchOptions, "stateRoot" | "dir">,
): Promise<{ stateDir: string; state: DurableRunState; dir: string; stored?: WatchSnapshot; cursor?: string }> {
  const stateDir = await resolveStateDir(runRef, options.stateRoot);
  const state = await loadRunState(stateDir);
  const dir = options.dir !== undefined ? path.resolve(options.dir) : await defaultWatchDir(state.runId);
  const stored = await readJson<WatchSnapshot>(path.join(dir, "snapshot.json"));
  if (stored !== undefined && stored.run !== state.runId) {
    throw new WatchDirRefusal(`${dir} holds the watch of run ${stored.run}, not ${state.runId}; use --dir for another directory`, dir);
  }
  const cursorFile = path.join(dir, "cursor");
  const cursor = (await readFile(cursorFile, "utf8").catch(() => "")).trim();
  const cursorRun = cursor !== "" ? decodeCursor(cursor).run : undefined;
  if (cursorRun !== undefined && cursorRun !== state.runId) {
    throw new WatchDirRefusal(`${cursorFile} is for run ${cursorRun}, not ${state.runId}; use --dir for another directory`, dir);
  }
  return { stateDir, state, dir, ...(stored !== undefined ? { stored } : {}), ...(cursor !== "" ? { cursor } : {}) };
}

/**
 * Watches a run until a report is due (`until: report`) or the run stops
 * (`until: stop`), or the timeout. Reads the run only through the controller's
 * public loaders; the only files it writes are in its watch directory.
 */
export async function watchRun(runRef: string, options: WatchOptions, deps: WatchDeps = realDeps): Promise<WatchResult> {
  const opened = await openWatch(runRef, options);
  const { stateDir, dir, stored } = opened;
  await mkdir(dir, { recursive: true });
  const cursorFile = path.join(dir, "cursor");
  const snapshotFile = path.join(dir, "snapshot.json");
  const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  const pollMs = options.pollMs ?? 1_000;
  const start = deps.now();
  const deadline = options.timeoutMs === undefined ? Infinity : start + options.timeoutMs;
  const file = path.join(stateDir, "state.json");
  const signature = async (): Promise<string> => {
    const st = await stat(file).catch(() => undefined);
    return st === undefined ? "" : `${st.mtimeMs}:${st.size}:${st.ino}`;
  };

  let seen = await signature();
  let state = await loadRunState(stateDir);
  let mark = opened.cursor !== undefined ? decodeCursor(opened.cursor) : markOf(state);
  const snap: WatchSnapshot = stored ?? {
    v: 1,
    run: state.runId,
    startedAt: start,
    lastReportAt: start,
    evidenceCount: state.evidence.length,
    lastEvidenceAt: start,
    invSeen: (state.receipts ?? []).filter((r) => !r.valid).map((r) => r.id),
    failures: {},
    active: [],
    usedAtReport: Object.fromEntries(progressSummary(state).budgets.filter((b) => b.used !== undefined).map((b) => [b.budget, b.used!])),
  };
  const all: WatchReport[] = [];
  const result = (outcome: WatchOutcome): WatchResult => ({ runId: state.runId, stateDir, outcome, reports: all, summary: progressSummary(state) });

  for (;;) {
    const key = await signature();
    if (key !== seen) state = await loadRunState(stateDir);
    seen = key;
    let ownerLost: string | undefined;
    if (state.status === "running") {
      const owner = await readOwnerClaim(stateDir).catch((err: unknown) => {
        throw new Error(`cannot read owner claim in ${stateDir}: ${err instanceof Error ? err.message : String(err)}`);
      });
      if (owner === undefined || isClaimStale(owner)) {
        // A second read separates a controller that just finished from one that died.
        state = await loadRunState(stateDir);
        if (state.status === "running") ownerLost = owner === undefined ? "no controller owns it" : `its controller (pid ${owner.controllerPid}) is no longer running`;
      }
    }
    const now = deps.now();
    const before = JSON.stringify(snap);
    const ev = evaluate(state, snap, mark, now, heartbeatMs, ownerLost);
    mark = ev.mark;
    // What was seen is kept before anything is sent: a report is at most lost, never repeated.
    await writeAtomic(cursorFile, `${encodeCursor(mark)}\n`);
    if (stored === undefined || JSON.stringify(snap) !== before) await writeAtomic(snapshotFile, `${JSON.stringify(snap, null, 2)}\n`);
    for (const r of ev.reports) {
      all.push(r);
      if (options.notify !== undefined) await notifyReport(options.notify, r, dir, now);
      await options.onReport?.(r);
    }
    if (ev.orphaned) return result("orphaned");
    if (state.status !== "running") return result("stopped");
    if (options.until === "report" && all.length > 0) return result("report");
    // Exit 2 is for a timeout with nothing reported; a report emitted during the call makes it a report.
    if (deps.now() >= deadline) return result(all.length > 0 ? "report" : "timeout");
    await deps.sleep(Math.min(pollMs, Math.max(1, deadline - deps.now())));
  }
}

/** Keeps a refusal in the refused directory's `watch.log`, when that directory exists, for a watch nobody saw start. */
export async function recordWatchRefusal(err: WatchDirRefusal, now: number = Date.now()): Promise<void> {
  if (!existsSync(err.dir)) return;
  await appendFile(path.join(err.dir, "watch.log"), `${new Date(now).toISOString()} refused: ${err.message}\n`).catch(() => undefined);
}

/**
 * Starts `graphloom watch <args>` in the background, in its own session, with
 * its output appended to `<dir>/watch.log`, and returns once it is started.
 * The caller has already opened the watch (`openWatch`), so what can refuse
 * has refused in the foreground.
 */
export async function detachWatch(dir: string, args: string[]): Promise<{ pid: number }> {
  await mkdir(dir, { recursive: true });
  const log = await open(path.join(dir, "watch.log"), "a");
  try {
    const child = spawn(process.execPath, [path.join(installRoot(), "apps", "graphloom", "dist", "main.js"), ...args], {
      cwd: process.cwd(),
      env: process.env,
      detached: true,
      stdio: ["ignore", log.fd, log.fd],
    });
    const pid = await new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("spawn", () => resolve(child.pid!));
    });
    child.unref();
    return { pid };
  } finally {
    await log.close();
  }
}

/** The text form: the messages, blank-line separated, or the one-line timeout. */
export function formatWatch(r: WatchResult): string {
  if (r.reports.length === 0 && r.outcome === "orphaned") return `run ${r.runId}: the controller died (already reported); graphloom resume takes it over`;
  if (r.reports.length === 0) return r.outcome === "stopped" ? `run ${r.runId} is ${r.summary.status}; nothing new to report` : `run ${r.runId} still running, nothing to report`;
  return r.reports.map((x) => x.message).join("\n\n");
}
