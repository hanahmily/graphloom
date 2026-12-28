// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Re-running a requirement's check on the current candidate
 * (docs/design-typescript-core.md §6, "Re-running a check"). `validate` only
 * re-reads recorded evidence, so after an environment fix (a raised host
 * limit, a restarted daemon) a failed check stays failed until something runs
 * it again. A recheck runs again, unchanged, the read-only command job of the
 * requirement's stage that produced its evidence, then validates the stage on
 * what that run records: a re-execution within the existing stage, charged as
 * a job, never a new node or edge. The supervisor asks with `validate` and
 * `rerun`; the operator with `resume --recheck <requirement>`.
 *
 * The controller reads no field of the job: it keeps the graph's own job as
 * admitted and dispatches it again. Which job belongs to a requirement is the
 * graph's declaration (the stage that names the requirement) and the run's
 * record (the newest read-only command job settled in that stage).
 */
import { BUILTIN_COMMAND_EXECUTOR_ID, BUILTIN_DIAGNOSE_EXECUTOR_ID, stableHash, type JobSpec, type RecheckableJob } from "@graphloom/sdk";
import { pluginDigest } from "./case-file.js";
import { noteOutcome } from "./settlement.js";
import {
  MAX_CHECK_JOB_RECORDS,
  MAX_RECHECK_RECORDS,
  recordRemedy,
  type CheckJobRecord,
  type DurableRunState,
  type PendingRecheck,
  type RecheckRecord,
  type RecheckRequest,
} from "./state.js";

/** A job a recheck may run again: a read-only command job without tools or a continuation, never a diagnostic one (by purpose or executor). */
export function isCheckJob(job: JobSpec): boolean {
  return (
    job.kind === "command" &&
    job.readOnly === true &&
    job.tools === undefined &&
    job.continueFrom === undefined &&
    job.purpose !== "diagnostic" &&
    job.executor?.id !== BUILTIN_DIAGNOSE_EXECUTOR_ID
  );
}

/** The job as a re-run dispatches it: its executor pin without the digest, which resolves again against the run's current pins. */
function replayable(job: JobSpec): JobSpec {
  if (job.executor === undefined) return structuredClone(job);
  const { digest: _digest, ...pin } = job.executor;
  void _digest;
  return { ...structuredClone(job), executor: pin };
}

/** Two rechecks run the same job when this is equal: the job as dispatched again (its executor digest left out). */
export function jobKeyOf(job: JobSpec): string {
  return stableHash(replayable(job));
}

/** Keep a settled check job for a later recheck; the newest MAX_CHECK_JOB_RECORDS stay. */
export function recordCheckJob(
  state: DurableRunState,
  args: { job: JobSpec; operationId: string; confined: boolean; candidateDigest?: string | undefined; evidenceRefs: string[] },
): DurableRunState {
  if (!isCheckJob(args.job)) return state;
  const record: CheckJobRecord = {
    operationId: args.operationId,
    stageId: args.job.stageId,
    job: replayable(args.job),
    confined: args.confined,
    settledAt: new Date().toISOString(),
    ...(args.candidateDigest !== undefined ? { candidateDigest: args.candidateDigest } : {}),
    evidenceRefs: [...args.evidenceRefs],
  };
  return { ...state, checkJobs: [...(state.checkJobs ?? []), record].slice(-MAX_CHECK_JOB_RECORDS) };
}

/** The stage that declares the requirement and the check job a recheck of it would run, or why there is none. */
export function recheckTarget(state: DurableRunState, requirementId: string, operationId?: string): { stageId: string; record: CheckJobRecord } | { refusal: string } {
  if (!state.definition.requirements.some((r) => r.id === requirementId)) {
    const known = state.definition.requirements.map((r) => r.id).join(", ");
    return { refusal: `the graph declares no requirement ${requirementId} (requirements: ${known})` };
  }
  const stage = state.definition.stages.find((s) => s.requirementIds.includes(requirementId));
  if (stage === undefined) return { refusal: `no stage of the graph names requirement ${requirementId}` };
  const record = [...(state.checkJobs ?? [])].reverse().find((r) => r.stageId === stage.id && (operationId === undefined || r.operationId === operationId));
  if (record === undefined && operationId !== undefined && (state.checkJobs ?? []).some((r) => r.stageId === stage.id)) {
    const known = (state.checkJobs ?? []).filter((r) => r.stageId === stage.id).map((r) => r.operationId).join(", ");
    return { refusal: `no check job ${operationId} of stage ${stage.id} is recorded (recorded: ${known})` };
  }
  if (record === undefined) {
    return {
      refusal: `no read-only command job of stage ${stage.id} has settled in this run, so there is no check of ${requirementId} to run again; let the graph run it first`,
    };
  }
  return { stageId: stage.id, record };
}

/**
 * Why a recheck of `requirementId` cannot be queued now, or undefined. The
 * job itself is admitted again when it is dispatched (stage, executor pin,
 * budgets), like any other.
 */
export function recheckRefusal(state: DurableRunState, requirementId: string, by: RecheckRequest["by"], operationId?: string): string | undefined {
  const target = recheckTarget(state, requirementId, operationId);
  if ("refusal" in target) return target.refusal;
  if (state.environmentBlock !== undefined) {
    return `jobs are blocked until a qualified repair updates the environment declaration: ${state.environmentBlock.reason}`;
  }
  if (state.pendingRecheck !== undefined) {
    return `a recheck of ${state.pendingRecheck.requirementId} is already queued`;
  }
  // The supervisor dispatches for the stage it is recovering only (as any recovery dispatch).
  if (by === "supervisor" && target.stageId !== state.current.stageId) {
    return `recovery may only re-run a check of the current stage ${state.current.stageId}; ${requirementId} belongs to ${target.stageId}`;
  }
  if (state.budgets.jobs <= 0) return "the run's jobs budget is exhausted";
  if (by === "supervisor") return repeatedRecheckRefusal(state, requirementId, jobKeyOf(target.record.job));
  return undefined;
}

/** Most characters of one string of a job's input shown verbatim in the supervisor's view and context. */
export const MAX_RECHECK_INPUT_STRING = 600;

/**
 * Everything but the candidate that a check's outcome can depend on and that
 * changes only by a decision: the active plugin version and bundle bytes, the
 * run's generation (a resume starts one, where an operator may have fixed the
 * environment or updated executors, toolchains or the plugin), the host build,
 * the environment re-pins and the supervisor's host changes (`hostRepair`).
 */
export function recheckEpoch(state: DurableRunState): string {
  return stableHash([state.activeVersion, pluginDigest(state), state.generation, state.hostBuild ?? null, state.environmentRepins?.length ?? 0, state.hostChanges?.length ?? 0]);
}

/** What a recheck could produce again: the candidate and the epoch. */
export function recheckBasis(state: DurableRunState): string {
  return stableHash([state.candidateDigest ?? null, recheckEpoch(state)]);
}

/** The stage's recorded check jobs that settled after `record`, oldest first: evidence its outcome did not judge. */
function settledAfter(state: DurableRunState, record: RecheckRecord): string[] {
  return (state.checkJobs ?? []).filter((c) => c.stageId === record.stageId && c.operationId !== record.operationId && c.settledAt > record.settledAt).map((c) => c.operationId);
}

/** The requirement's line of a recheck's validation, or the stage's reason. */
function outcomeOf(record: RecheckRecord, requirementId: string): { status: string; reason: string } {
  const row = record.validation?.requirements?.find((r) => r.requirementId === requirementId);
  return row !== undefined ? { status: row.status, reason: row.reason } : { status: record.validation?.accepted === true ? "passed" : "not accepted", reason: record.validation?.reason ?? "" };
}

/**
 * Why another supervisor recheck of `requirementId` (of the check job with
 * `jobKey`, when given) cannot change anything, or undefined
 * (docs/design-typescript-core.md §6, "Repeated rechecks"). Judged on the
 * requirement's recheck records of that job that ran and validated; the newest is P:
 *
 * - P was not accepted and ran on the same basis (candidate and epoch): running
 *   the same job on the same candidate again repeats P's outcome.
 * A candidate that changed is never refused: whether the edit fixed the cause is
 * what the recheck tells. What lifts the rule: a new candidate, a plugin or
 * validator repair, an operator resume (new generation), an environment re-pin or
 * a host change. The operator's `resume --recheck` is never refused by this.
 */
export function repeatedRecheckRefusal(state: DurableRunState, requirementId: string, jobKey?: string): string | undefined {
  const ran = (state.rechecks ?? []).filter(
    (r) => r.requirementId === requirementId && r.validation !== undefined && r.basis !== undefined && (jobKey === undefined || r.jobKey === jobKey),
  );
  const latest = ran[ran.length - 1];
  if (latest === undefined || latest.validation!.accepted) return undefined;
  const outcome = outcomeOf(latest, requirementId);
  const lifts = "what could change it: edit the candidate (dispatch work for the cause), repair the plugin or validator (qualify_repair), or stop for the operator, whose resume starts a new generation";
  if (latest.basis === recheckBasis(state)) {
    return `a recheck of ${requirementId} already ran on this candidate and returned ${outcome.status}: ${outcome.reason}; running ${latest.sourceOperationId} again cannot change that. ${lifts}`;
  }
  return undefined;
}

/** A job's input with every string over MAX_RECHECK_INPUT_STRING characters cut and marked with how much was left out. */
export function boundedInput(value: unknown): unknown {
  if (typeof value === "string") {
    return value.length > MAX_RECHECK_INPUT_STRING ? `${value.slice(0, MAX_RECHECK_INPUT_STRING)}…(+${value.length - MAX_RECHECK_INPUT_STRING} chars)` : value;
  }
  if (Array.isArray(value)) return value.map(boundedInput);
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, boundedInput(v)]));
  return value;
}

/** A recheck's outcome as the view shows it: when it settled, and the check jobs that settled after it, which it did not judge. */
function latestOutcome(state: DurableRunState, record: RecheckRecord, requirementId: string): NonNullable<RecheckableJob["latest"]> {
  const newer = settledAfter(state, record);
  return { ...outcomeOf(record, requirementId), at: record.settledAt, ...(newer.length > 0 ? { judgedBefore: newer } : {}) };
}

/**
 * Why a supervisor stop (or question) that cites a recheck's verdict is not admitted, or undefined
 * (docs/design-typescript-core.md §8.1). The cited verdict is stale when it is the requirement's latest validated recheck and
 * check jobs of its stage settled after it (`judgedBefore`): evidence it never saw, and nothing has validated since. The
 * supervisor then validates first (`validate` with `rerun` naming the newer operation), and the stop is allowed on the verdict
 * that follows. A verdict whose rerun is refused (nothing new to run) cannot be refreshed, so it never blocks a stop.
 * `named` is what the stop cites: evidence refs and operation ids, in its refs or its own text.
 */
export function staleVerdictRefusal(state: DurableRunState, named: readonly string[], text: string): string | undefined {
  if (state.mode !== "recovery") return undefined;
  const cites = (record: RecheckRecord): boolean =>
    record.evidenceRefs.some((ref) => named.includes(ref) || text.includes(ref)) || (record.operationId !== undefined && (named.includes(record.operationId) || text.includes(record.operationId)));
  for (const r of state.definition.requirements) {
    const last = [...(state.rechecks ?? [])].reverse().find((c) => c.requirementId === r.id && c.validation !== undefined);
    if (last === undefined || !cites(last)) continue;
    const newer = settledAfter(state, last);
    if (newer.length === 0) continue;
    // A refresh already tried since (its job failed or was not run, so it validated nothing) has had its chance: the stop is allowed.
    if ((state.rechecks ?? []).some((c) => c.requirementId === r.id && c.settledAt > last.settledAt)) continue;
    // Only a verdict the supervisor can refresh: a rerun of one of the newer check jobs is admitted now.
    const target = newer.find((operationId) => recheckRefusal(state, r.id, "supervisor", operationId) === undefined);
    if (target === undefined) continue;
    const outcome = outcomeOf(last, r.id);
    return `the cited verdict of ${r.id} (${outcome.status}: ${outcome.reason}) was judged at ${last.settledAt}, before check jobs of stage ${last.stageId} that settled after it (${newer.join(", ")}); nothing has validated that newer evidence. Validate first: validate with rerun {requirementId: "${r.id}", operationId: "${target}"}, then stop or ask on the verdict that returns`;
  }
  return undefined;
}

/** The graph's own jobs a supervisor can run again, per requirement, verbatim (`RunView.recheckJobs`). */
export function recheckJobsView(state: DurableRunState): RecheckableJob[] {
  return state.definition.requirements.flatMap((r) => {
    const target = recheckTarget(state, r.id);
    if ("refusal" in target) return [];
    const last = [...(state.rechecks ?? [])].reverse().find((c) => c.requirementId === r.id && c.validation !== undefined);
    const refused = repeatedRecheckRefusal(state, r.id, jobKeyOf(target.record.job));
    const seen = new Set([target.record.job.instruction]);
    const otherJobs: NonNullable<RecheckableJob["otherJobs"]> = [];
    for (const rec of [...(state.checkJobs ?? [])].reverse()) {
      if (rec.stageId !== target.stageId || seen.has(rec.job.instruction)) continue;
      seen.add(rec.job.instruction);
      otherJobs.push({ operationId: rec.operationId, instruction: rec.job.instruction, ...(rec.job.input !== undefined ? { input: boundedInput(rec.job.input) } : {}) });
    }
    return [
      {
        requirementId: r.id,
        stageId: target.stageId,
        operationId: target.record.operationId,
        instruction: target.record.job.instruction,
        ...(target.record.job.input !== undefined ? { input: boundedInput(target.record.job.input) } : {}),
        ...(otherJobs.length > 0 ? { otherJobs } : {}),
        ...(last !== undefined ? { latest: latestOutcome(state, last, r.id) } : {}),
        ...(refused !== undefined ? { refused } : {}),
      },
    ];
  });
}

/** The argv of every command a built-in command job runs; nothing for any other executor. */
function commandArgvs(job: JobSpec): Array<{ id: string; argv: string[] }> {
  if (job.executor?.id !== BUILTIN_COMMAND_EXECUTOR_ID) return [];
  const commands = (job.input as { commands?: unknown } | undefined)?.commands;
  if (!Array.isArray(commands)) return [];
  return commands.flatMap((c: unknown) => {
    const { id, argv } = (c ?? {}) as { id?: unknown; argv?: unknown };
    return typeof id === "string" && Array.isArray(argv) && argv.every((a) => typeof a === "string") && argv.length > 0 ? [{ id, argv: argv as string[] }] : [];
  });
}

const PATH_TOKEN = /^[^\s$"'`*?]+$/;

/** The directory a path-like token names (`./api/...` is `api`, `./...` and `.` are the root), or undefined for a token that is no path. */
function scopeDir(token: string): string | undefined {
  if (!PATH_TOKEN.test(token) || token.startsWith("-")) return undefined;
  const pathLike = token === "." || token === "..." || token.startsWith("./") || token.includes("/");
  if (!pathLike) return undefined;
  const dir = token.replace(/\/?\.\.\.$/, "").replace(/^\.\//, "").replace(/\/+$/, "");
  return dir === "." ? "" : dir;
}

/** `token` names `other`'s directory or one above it, or they are the same token. */
function tokenCovers(token: string, other: string): boolean {
  if (token === other) return true;
  const base = scopeDir(token);
  const inner = scopeDir(other);
  if (base === undefined || inner === undefined) return false;
  return base === "" || inner === base || inner.startsWith(`${base}/`);
}

/**
 * Whether argv `wide` duplicates or broadens argv `recorded`: the same program,
 * and every other argument of `wide` is also one of `recorded`'s or names a path
 * at or above one of its paths. `make lint` against `make -C api lint`, or
 * `go test ./...` against `go test ./api/...`, is broader; `make lint` against
 * `make build` is not.
 */
export function commandBroadens(wide: string[], recorded: string[]): boolean {
  if (wide.length === 0 || wide[0] !== recorded[0]) return false;
  // An extra flag (`-v`, `--race`) neither narrows nor makes it another command.
  return wide.slice(1).every((t) => (t.startsWith("-") && t.length > 1 && !recorded.includes(t) ? true : recorded.slice(1).some((r) => tokenCovers(t, r))));
}

/**
 * Why a supervisor's command job is refused for re-composing a graph check, or
 * undefined: one of its commands duplicates or broadens a command of a graph
 * job recorded for its stage (`checkJobs`), and it gives no `justification`.
 * Only built-in command jobs are read, and diagnostic ones are exempt. Editing
 * work (an agent job, a command that writes) is not a check and is never matched
 * unless it is the same program at the same or a wider scope.
 */
export function composedCheckRefusal(state: DurableRunState, job: JobSpec): string | undefined {
  if (job.kind !== "command" || job.purpose === "diagnostic" || job.executor?.id === BUILTIN_DIAGNOSE_EXECUTOR_ID) return undefined;
  if (typeof job.justification === "string" && job.justification.trim() !== "") return undefined;
  const asked = commandArgvs(job);
  if (asked.length === 0) return undefined;
  for (const record of [...(state.checkJobs ?? [])].reverse()) {
    if (record.stageId !== job.stageId) continue;
    for (const graph of commandArgvs(record.job)) {
      const hit = asked.find((a) => commandBroadens(a.argv, graph.argv));
      if (hit === undefined) continue;
      const stage = state.definition.stages.find((st) => st.id === record.stageId);
      const requirementId = stage?.requirementIds[0];
      const newest = requirementId !== undefined ? recheckTarget(state, requirementId) : undefined;
      const how =
        requirementId === undefined
          ? `name why your command differs`
          : `run it as the graph recorded it with validate {"rerun": {"requirementId": "${requirementId}"${newest !== undefined && !("refusal" in newest) && newest.record.operationId === record.operationId ? "" : `, "operationId": "${record.operationId}"`}}}`;
      return `command ${JSON.stringify(hit.argv.map((a) => (a.length > 80 ? `${a.slice(0, 80)}…` : a)))} duplicates or broadens the graph's own check "${record.job.instruction}" (${record.operationId}, command ${graph.id}); ${how}. If you need something that command does not cover, set job.justification to say what, and dispatch again`;
    }
  }
  return undefined;
}

/**
 * The graph's own words for a supervisor's work job, appended to its
 * instruction verbatim: each requirement's statement and latest recheck
 * outcome, and the graph's recorded check jobs of the stage with their
 * commands, so the work targets what the validators read and the agent does not
 * run a wider check of its own. Undefined when the stage has none.
 */
export function graphReference(state: DurableRunState, stageId: string): string | undefined {
  const stage = state.definition.stages.find((s) => s.id === stageId);
  const jobs = [...(state.checkJobs ?? [])].filter((r) => r.stageId === stageId);
  if (stage === undefined || (stage.requirementIds.length === 0 && jobs.length === 0)) return undefined;
  const lines = ["", "--- The graph's own words for this stage (verbatim; the supervisor's instruction above is its summary) ---"];
  for (const id of stage.requirementIds) {
    const req = state.definition.requirements.find((r) => r.id === id);
    const last = [...(state.rechecks ?? [])].reverse().find((c) => c.requirementId === id && c.validation !== undefined);
    const newer = last !== undefined ? settledAfter(state, last) : [];
    const stale = newer.length > 0 ? ` (judged before ${newer.join(", ")} settled)` : "";
    lines.push(`Requirement ${id}: ${req?.statement ?? ""}${last !== undefined ? ` [latest check: ${outcomeOf(last, id).status}: ${outcomeOf(last, id).reason}${stale}]` : ""}`);
  }
  const shown = new Map<string, (typeof jobs)[number]>();
  for (const r of jobs) shown.set(r.job.instruction, r);
  for (const r of shown.values()) {
    const cmds = commandArgvs(r.job);
    lines.push(
      `Graph check "${r.job.instruction}" (${r.operationId})${cmds.length > 0 ? ":" : ""}`,
      ...cmds.map((c) => `  ${c.id}: ${JSON.stringify(boundedInput(c.argv))}`),
    );
  }
  lines.push("To run one of these checks, the supervisor reruns the graph's job; do not run a wider command (a whole-repository build, lint or test) in its place.");
  return lines.join("\n").slice(0, 6000);
}

/** Queue the recheck (refusal already checked): its job runs before the graph or the supervisor is asked anything. */
export function queueRecheck(state: DurableRunState, requirementId: string, by: RecheckRequest["by"], operationId?: string): DurableRunState {
  const target = recheckTarget(state, requirementId, operationId);
  if ("refusal" in target) throw new Error(target.refusal);
  const pending: PendingRecheck = {
    requirementId,
    stageId: target.stageId,
    by,
    sourceOperationId: target.record.operationId,
    jobKey: jobKeyOf(target.record.job),
    at: new Date().toISOString(),
    job: structuredClone(target.record.job),
    confined: target.record.confined,
  };
  return { ...state, pendingRecheck: pending, stateRevision: state.stateRevision + 1 };
}

/** Take the queued recheck off the run, returning it. */
export function takeRecheck(state: DurableRunState): { state: DurableRunState; pending?: PendingRecheck } {
  const pending = state.pendingRecheck;
  if (pending === undefined) return { state };
  const { pendingRecheck: _taken, ...rest } = state;
  void _taken;
  return { state: rest, pending };
}

/** The request a dispatched recheck carries on its pending dispatch. */
export function recheckRequest(pending: PendingRecheck): RecheckRequest {
  return {
    requirementId: pending.requirementId,
    stageId: pending.stageId,
    by: pending.by,
    sourceOperationId: pending.sourceOperationId,
    ...(pending.jobKey !== undefined ? { jobKey: pending.jobKey } : {}),
    at: pending.at,
  };
}

/** One line of what a recheck did, for remedies, the supervisor's settlement and inspect. */
export function describeRecheck(record: RecheckRecord): string {
  const ran =
    record.job === "not-run"
      ? `the job of ${record.sourceOperationId} was not run`
      : `ran the job of ${record.sourceOperationId} again on the current candidate as ${record.operationId ?? "a new operation"} (${record.job}${
          record.evidenceRefs.length > 0 ? `; evidence ${record.evidenceRefs.join(", ")}` : ""
        })`;
  const validated =
    record.validation === undefined
      ? ""
      : record.validation.accepted
        ? `; stage ${record.stageId} validated and accepted`
        : `; stage ${record.stageId} not accepted: ${record.validation.reason}`;
  return `${ran}${validated}`;
}

/** Record what a recheck did: in the run's recheck history, as a remedy, and for the supervisor's next settlement. */
export function recordRecheck(state: DurableRunState, raw: RecheckRecord, detail?: string): DurableRunState {
  const record: RecheckRecord =
    raw.validation !== undefined
      ? { ...raw, basis: recheckBasis(state), epoch: recheckEpoch(state) }
      : raw;
  const line = describeRecheck(record);
  const withRecord: DurableRunState = { ...state, rechecks: [...(state.rechecks ?? []), record].slice(-MAX_RECHECK_RECORDS) };
  const remedied = recordRemedy(withRecord, {
    condition: `recheck of ${record.requirementId} (${record.by})`,
    remedy: line,
    ...(detail !== undefined ? { detail: detail.slice(0, 500) } : {}),
    ...(state.recoveryEpisodeId !== undefined ? { episodeId: state.recoveryEpisodeId } : {}),
  });
  return noteOutcome(remedied, `recheck of ${record.requirementId}: ${line}${detail !== undefined ? ` (${detail.slice(0, 300)})` : ""}`);
}
