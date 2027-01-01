// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/** Input of a bundle's `loopCandidates` hook (one round). */
export interface LoopCandidatesInput {
  protocol: 1;
  /** The parsed profile JSON, unread by the loop. */
  profile: unknown;
  /** One UTC instant per tick, the same in every round. */
  now: string;
  /** 0 for the first round. */
  round: number;
  /** The previous round's reads, same order; empty at round 0. */
  results: LoopReadResult[];
  /** This GraphLoom takes `notices` beside the candidates. An older one leaves it out and refuses a reply that carries them, so a hook sends them only when this is set. */
  notices?: true;
}

export interface LoopRead { id: string; executor: string; input: Record<string, unknown> }
export interface LoopReadResult { id: string; ok: boolean; output?: unknown; error?: string }
export interface LoopCandidate {
  key: string;
  taskArgs: string[];
  observedState?: string;
  /**
   * An exclusivity group: at most one candidate of a group starts per tick, in candidate order, counting only candidates that
   * can actually start (a key the hub already knows or a held subject does not use the slot). The others are skipped as
   * deferred, not stopped, and are offered again next tick. The loop reads the name only to compare it.
   */
  exclusive?: string;
  /**
   * A group of subjects that share one resource (an opaque name such as `pr:<owner>/<repo>#<N>`). With the loop's
   * `limits.maxLivePerGroup`, the loop starts no candidate while that many runs of the group are live or queued for the loop
   * (checked across ticks, and within one tick); the candidate is skipped as `waiting` and offered again once an older run has
   * ended. The loop reads the name only to compare it.
   */
  group?: string;
}
/**
 * A subject the hook looked at and does not offer this tick, with its reason (docs/design-loop.md section 14.2). The loop
 * records it as a skip decision and never starts it; the bundle owns what the reason says.
 */
export interface LoopSkipped { key: string; reason: string }

/**
 * Something the operator should look at, with no run to start (docs/design-loop.md section 14.2): the hub shows `text` once per
 * loop and `id`. A hook repeats it on every tick for as long as it holds. The loop reads the id only to compare it, and never the text.
 */
export interface LoopNotice { id: string; text: string }

export type LoopCandidatesReply =
  | { refused: string }
  | { reads: LoopRead[] }
  | { candidates: LoopCandidate[]; skipped?: LoopSkipped[]; notices?: LoopNotice[] };

export interface LoopReplyLimits { maxReadsPerRound: number; maxCandidates: number }

export class LoopReplyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LoopReplyError";
  }
}

const KEY = /^[A-Za-z0-9:._#/@-]{1,200}$/;
const MAX_TASK_ARGS = 16;
const MAX_TASK_ARG_LENGTH = 512;
/** The longest reason a skipped subject may carry. */
export const MAX_LOOP_SKIP_REASON = 512;
/** The most notices of one reply, and the longest text of one. */
export const MAX_LOOP_NOTICES = 20;
export const MAX_LOOP_NOTICE_TEXT = 1000;

function plain(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function extras(where: string, value: Record<string, unknown>, allowed: readonly string[]): void {
  for (const name of Object.keys(value)) {
    if (!allowed.includes(name)) throw new LoopReplyError(`${where}: unknown property ${JSON.stringify(name)}`);
  }
}

function noNul(where: string, name: string, value: string): void {
  if (value.includes("\0")) throw new LoopReplyError(`${where}: ${name} must not contain a NUL character`);
}

/**
 * Read ids are checked unique within one reply only; the evaluator must also enforce
 * uniqueness per tick (across rounds), because results are matched back by id.
 */
function validateRead(read: unknown, index: number, ids: Set<string>): void {
  const where = `reads[${index}]`;
  if (!plain(read)) throw new LoopReplyError(`${where}: must be an object`);
  extras(where, read, ["id", "executor", "input"]);
  if (typeof read.id !== "string" || read.id === "" || read.id.length > 200) throw new LoopReplyError(`${where}: id must be a string of 1 to 200 characters`);
  if (ids.has(read.id)) throw new LoopReplyError(`${where}: duplicate read id ${JSON.stringify(read.id)}`);
  noNul(where, "id", read.id);
  ids.add(read.id);
  if (typeof read.executor !== "string" || read.executor === "") throw new LoopReplyError(`${where}: executor must be a non-empty string`);
  noNul(where, "executor", read.executor);
  if (!plain(read.input)) throw new LoopReplyError(`${where}: input must be an object`);
}

function validateCandidate(candidate: unknown, index: number, keys: Set<string>): void {
  const where = `candidates[${index}]`;
  if (!plain(candidate)) throw new LoopReplyError(`${where}: must be an object`);
  extras(where, candidate, ["key", "taskArgs", "observedState", "exclusive", "group"]);
  if (typeof candidate.key !== "string" || !KEY.test(candidate.key)) throw new LoopReplyError(`${where}: key must be 1 to 200 characters from [A-Za-z0-9:._#/@-]`);
  if (keys.has(candidate.key)) throw new LoopReplyError(`${where}: duplicate candidate key ${JSON.stringify(candidate.key)}`);
  keys.add(candidate.key);
  const args = candidate.taskArgs;
  if (!Array.isArray(args) || args.some((a) => typeof a !== "string")) throw new LoopReplyError(`${where}: taskArgs must be an array of strings`);
  if (args.length > MAX_TASK_ARGS) throw new LoopReplyError(`${where}: taskArgs has more than ${MAX_TASK_ARGS} strings`);
  if (args.some((a: string) => a.length > MAX_TASK_ARG_LENGTH)) throw new LoopReplyError(`${where}: a taskArgs string is longer than ${MAX_TASK_ARG_LENGTH} characters`);
  if (candidate.observedState !== undefined && typeof candidate.observedState !== "string") throw new LoopReplyError(`${where}: observedState must be a string`);
  if (candidate.exclusive !== undefined && (typeof candidate.exclusive !== "string" || !KEY.test(candidate.exclusive))) throw new LoopReplyError(`${where}: exclusive must be 1 to 200 characters from [A-Za-z0-9:._#/@-]`);
  if (candidate.group !== undefined && (typeof candidate.group !== "string" || !KEY.test(candidate.group))) throw new LoopReplyError(`${where}: group must be 1 to 200 characters from [A-Za-z0-9:._#/@-]`);
}

function validateSkipped(skipped: unknown, index: number, keys: Set<string>, candidates: Set<string>): void {
  const where = `skipped[${index}]`;
  if (!plain(skipped)) throw new LoopReplyError(`${where}: must be an object`);
  extras(where, skipped, ["key", "reason"]);
  if (typeof skipped.key !== "string" || !KEY.test(skipped.key)) throw new LoopReplyError(`${where}: key must be 1 to 200 characters from [A-Za-z0-9:._#/@-]`);
  if (keys.has(skipped.key)) throw new LoopReplyError(`${where}: duplicate skipped key ${JSON.stringify(skipped.key)}`);
  if (candidates.has(skipped.key)) throw new LoopReplyError(`${where}: key ${JSON.stringify(skipped.key)} is also a candidate`);
  keys.add(skipped.key);
  if (typeof skipped.reason !== "string" || skipped.reason === "" || skipped.reason.length > MAX_LOOP_SKIP_REASON) throw new LoopReplyError(`${where}: reason must be a string of 1 to ${MAX_LOOP_SKIP_REASON} characters`);
  noNul(where, "reason", skipped.reason);
  if (/[\r\n]/.test(skipped.reason)) throw new LoopReplyError(`${where}: reason must be a single line`);
}

/**
 * Check a reply's `notices`; returns them typed, or throws a LoopReplyError naming the rule. The text reaches the operator's terminal
 * as it is, so a control or invisible formatting character (an escape, a line separator, a direction override) is refused.
 */
export function validateLoopNotices(value: unknown): LoopNotice[] {
  if (!Array.isArray(value)) throw new LoopReplyError("notices must be an array");
  if (value.length > MAX_LOOP_NOTICES) throw new LoopReplyError(`notices has more than ${MAX_LOOP_NOTICES} entries`);
  const ids = new Set<string>();
  return value.map((notice: unknown, index): LoopNotice => {
    const where = `notices[${index}]`;
    if (!plain(notice)) throw new LoopReplyError(`${where}: must be an object`);
    extras(where, notice, ["id", "text"]);
    const { id, text } = notice;
    if (typeof id !== "string" || !KEY.test(id)) throw new LoopReplyError(`${where}: id must be 1 to 200 characters from [A-Za-z0-9:._#/@-]`);
    if (ids.has(id)) throw new LoopReplyError(`${where}: duplicate notice id ${JSON.stringify(id)}`);
    ids.add(id);
    if (typeof text !== "string" || text.trim() === "" || text.length > MAX_LOOP_NOTICE_TEXT) throw new LoopReplyError(`${where}: text must be a string of 1 to ${MAX_LOOP_NOTICE_TEXT} characters`);
    if (/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(text)) throw new LoopReplyError(`${where}: text must be a single line with no control or formatting character`);
    return { id, text };
  });
}

/** Check a hook reply; returns it typed, or throws a LoopReplyError naming the rule. */
export function validateLoopReply(reply: unknown, limits: LoopReplyLimits): LoopCandidatesReply {
  if (!plain(reply)) throw new LoopReplyError("reply must be an object");
  extras("reply", reply, ["refused", "reads", "candidates", "skipped", "notices"]);
  const present = ["refused", "reads", "candidates"].filter((name) => reply[name] !== undefined);
  if (present.length > 1) throw new LoopReplyError(`reply must have exactly one of refused, reads, candidates; got ${present.join(", ")}`);
  if (present.length === 0) throw new LoopReplyError("reply must have one of refused, reads, candidates");
  if (reply.skipped !== undefined && reply.candidates === undefined) throw new LoopReplyError("skipped is allowed only beside candidates");
  if (reply.notices !== undefined && reply.candidates === undefined) throw new LoopReplyError("notices is allowed only beside candidates");
  if (reply.refused !== undefined) {
    if (typeof reply.refused !== "string" || reply.refused === "") throw new LoopReplyError("refused must be a non-empty string");
    if (reply.refused.includes("\0")) throw new LoopReplyError("refused must not contain a NUL character");
    if (/[\r\n]/.test(reply.refused)) throw new LoopReplyError("refused must be a single line");
  } else if (reply.reads !== undefined) {
    if (!Array.isArray(reply.reads)) throw new LoopReplyError("reads must be an array");
    if (reply.reads.length > limits.maxReadsPerRound) throw new LoopReplyError(`reads has more than ${limits.maxReadsPerRound} entries`);
    const ids = new Set<string>();
    reply.reads.forEach((read, i) => validateRead(read, i, ids));
  } else {
    if (!Array.isArray(reply.candidates)) throw new LoopReplyError("candidates must be an array");
    if (reply.candidates.length > limits.maxCandidates) throw new LoopReplyError(`candidates has more than ${limits.maxCandidates} entries`);
    const keys = new Set<string>();
    reply.candidates.forEach((c, i) => validateCandidate(c, i, keys));
    if (reply.skipped !== undefined) {
      if (!Array.isArray(reply.skipped)) throw new LoopReplyError("skipped must be an array");
      if (reply.skipped.length > limits.maxCandidates) throw new LoopReplyError(`skipped has more than ${limits.maxCandidates} entries`);
      const skippedKeys = new Set<string>();
      reply.skipped.forEach((s, i) => validateSkipped(s, i, skippedKeys, keys));
    }
    if (reply.notices !== undefined) validateLoopNotices(reply.notices);
  }
  return reply as LoopCandidatesReply;
}

/** A bundle's manifest `loop` key: the hook's protocol level and the executors its hook may ask to read. */
export interface LoopManifest { protocol: number; reads: string[] }

export const MAX_LOOP_MANIFEST_READS = 16;
const MAX_READ_EXECUTOR_LENGTH = 200;

/**
 * Check a manifest's `loop` value; returns it typed, or throws a LoopReplyError naming the rule.
 * A protocol level other than 1 is not refused here as malformed: the caller reads `protocol` and
 * says which levels it supports; this only checks the shape.
 */
export function validateLoopManifest(value: unknown): LoopManifest {
  if (!plain(value)) throw new LoopReplyError("manifest loop must be an object");
  extras("manifest loop", value, ["protocol", "reads"]);
  if (typeof value.protocol !== "number" || !Number.isInteger(value.protocol) || value.protocol < 1) throw new LoopReplyError("manifest loop.protocol must be a positive integer");
  if (!Array.isArray(value.reads)) throw new LoopReplyError("manifest loop.reads must be an array");
  if (value.reads.length > MAX_LOOP_MANIFEST_READS) throw new LoopReplyError(`manifest loop.reads has more than ${MAX_LOOP_MANIFEST_READS} entries`);
  const seen = new Set<string>();
  for (const [i, id] of value.reads.entries()) {
    if (typeof id !== "string" || id === "" || id.length > MAX_READ_EXECUTOR_LENGTH || /\s/.test(id)) throw new LoopReplyError(`manifest loop.reads[${i}] must be a string of 1 to ${MAX_READ_EXECUTOR_LENGTH} characters with no whitespace`);
    if (seen.has(id)) throw new LoopReplyError(`manifest loop.reads lists ${JSON.stringify(id)} twice`);
    seen.add(id);
  }
  return value as unknown as LoopManifest;
}
